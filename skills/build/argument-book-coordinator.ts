import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { estimateTokens } from "../../packages/core/src/window";
import { planArgumentBook, renderArgumentPacket, type ArgumentBookPacket } from "../../packages/core/src/argument-book-packets";
import { validateArgumentCandidates, type AcceptedArgumentCandidate } from "../../packages/core/src/argument-book-candidates";
import { planArgumentBoundaries, renderArgumentBoundaries, validateArgumentBoundaries, type ArgumentBoundaryPacket } from "../../packages/core/src/argument-book-boundaries";
import { diffArgumentBookSources, type LidMigrationMapV1 } from "../../packages/core/src/argument-book-diff";
import {
  loadPreviousPublishedRelease,
  seedIncrementalBoundaries,
  seedIncrementalLocalTargets,
  type LoadedPublishedRelease,
  type ReusedPass1WindowMeta,
} from "../../packages/core/src/argument-book-incremental";
import { loadBookSource } from "../../packages/core/src/book-source";
import type { Pass1Output } from "../../packages/core/src/merge";
import { prepareArgumentBookSource, materializeArgumentBook, publishArgumentBook } from "../../packages/core/src/argument-book-publication";
import {
  nextArgumentBookStructure,
  acceptArgumentBookStructure,
  seedArgumentBookStructureFromRelease,
  splitArgumentBookStructureTask,
  type ArgumentBookStructureTask,
} from "../../packages/core/src/argument-book-structure";
import { AUTOMATIC_BUILD_WORKER_CONTEXT_BYTE_LIMIT, AUTOMATIC_BUILD_WORKER_NEXT_ASSIGNMENT_RESERVE } from "../../packages/core/src/automatic-build-worker";
import { argumentBookHandoffPath } from "./argument-book-worker-client";
import type { ArgumentBookWorkerQueue, ArgumentExecutorPacket } from "./argument-book-executor";

export const DEFAULT_UNOPENED_WORKER_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_WAVE_WAIT_TIMEOUT_MS = 20_000;

export interface ArgumentBookStartOptions {
  sourcePath: string;
  bookId: string;
  releaseRoot: string;
  registryRoot: string;
  maxParallel: number;
  availableSlots: number;
  budget?: { maxGenerations?: number; maxEstimatedTokens?: number; maxWallMs?: number };
  planId?: string;
  fromReleaseDir?: string;
  resumedFrom?: string;
  unopenedWorkerTimeoutMs?: number;
  waveWaitTimeoutMs?: number;
}
export interface ArgumentBookRunConfig extends ArgumentBookStartOptions {
  runId: string;
  runRoot: string;
  startedAt: number;
}
type Job = ({ local: ArgumentBookPacket } | { boundary: ArgumentBoundaryPacket } | { global: ArgumentBookStructureTask }) & { issue?: string };
function jobIds(job: Job): string[] {
  if ("global" in job) return [job.global.id];
  return ("local" in job ? job.local.targets : job.boundary.targets).map(target => target.id);
}
function subset(job: Job, ids: string[], issue: string): Job {
  const selected = new Set(ids);
  if ("global" in job) return { global: job.global, issue };
  if ("boundary" in job) return { boundary: { ...job.boundary, targets: job.boundary.targets.filter(t => selected.has(t.id)) }, issue };
  return { local: { ...job.local, targets: job.local.targets.filter(t => selected.has(t.id)) }, issue };
}
type Assignment = { packet: ArgumentExecutorPacket; job: Job; generationStarted?: boolean };
type Phase = "local" | "book_structure";
type Worker = { phase: Phase; active: boolean; issuedAt: number; opened?: boolean; assignment?: Assignment; lastSubmit?: string; bytes: number };
export type ArgumentBookState = "running" | "completed" | "failed" | "cancelled";
export type ArgumentBookRunStatus = ReturnType<ArgumentBookCoordinator["status"]>;

export class ArgumentBookCoordinator {
  port = 0;
  private readonly ctx;
  private readonly book;
  private readonly byLid;
  private readonly plan;
  private readonly total;
  private readonly accepted = new Map<string, AcceptedArgumentCandidate>();
  private readonly acceptedBoundaryIds = new Set<string>();
  private readonly preloadedBoundaries = new Map<string, Pass1Output["edges"]>();
  private readonly boundaryEdgesByPair = new Map<string, Pass1Output["edges"]>();
  private readonly boundaryEdges: Pass1Output["edges"] = [];
  private readonly previousRelease?: LoadedPublishedRelease;
  private migrationMap?: LidMigrationMapV1;
  private oldPlan?: ReturnType<typeof planArgumentBook>;
  private reusedWindowByNewId?: Map<number, ReusedPass1WindowMeta>;
  private reusedTargets = 0;
  private reusedBoundaries = 0;
  private reusedStructureUnits = 0;
  private reusedStructureSlices = 0;
  private readonly reuseFallbackCounts: Record<string, number> = {};
  private structureSeeded = false;
  private boundariesPlanned = false;
  private totalBoundaries = 0;
  private acceptedBoundaries = 0;
  private readonly failures = new Map<string, number>();
  private readonly rejectionCounts: Record<string, number> = {};
  private readonly workers = new Map<string, Worker>();
  private jobs: Job[];
  private active = 0;
  private inflight = 0;
  private stage: Phase = "local";
  state: ArgumentBookState = "running";
  private error?: string;
  private outputDir?: string;
  private scopedDispatches = 0;
  private retries = 0;
  private tokens = 0;
  private mcpCalls = 0;
  private submitted = 0;
  private peakInFlight = 0;
  private generationStarts = 0;
  private openedWorkers = 0;
  private contextRotations = 0;
  private structures = 0;
  private availableStructures = 0;
  private currentWaveFinal = false;
  private readonly unopenedWorkerTimeoutMs: number;
  private readonly waveWaitTimeoutMs: number;
  private readonly waiters: Array<{
    ref: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: (claim: Awaited<ReturnType<ArgumentBookWorkerQueue["claim"]>>) => void;
  }> = [];

  constructor(readonly config: ArgumentBookRunConfig) {
    const { sourcePath, bookId, runRoot } = config;
    this.unopenedWorkerTimeoutMs =
      config.unopenedWorkerTimeoutMs !== undefined && Number.isFinite(config.unopenedWorkerTimeoutMs) && config.unopenedWorkerTimeoutMs > 0
        ? config.unopenedWorkerTimeoutMs
        : DEFAULT_UNOPENED_WORKER_TIMEOUT_MS;
    this.waveWaitTimeoutMs =
      config.waveWaitTimeoutMs !== undefined && Number.isFinite(config.waveWaitTimeoutMs) && config.waveWaitTimeoutMs > 0
        ? config.waveWaitTimeoutMs
        : DEFAULT_WAVE_WAIT_TIMEOUT_MS;
    this.ctx = { workspaceDir: path.join(runRoot, "work", ".understand-book", bookId), sourcePath, bookId };
    if (config.fromReleaseDir) {
      this.previousRelease = loadPreviousPublishedRelease(config.fromReleaseDir);
      if (this.previousRelease.bookId === bookId) {
        throw new Error(`Incremental build requires a new bookId distinct from previous release "${bookId}"`);
      }
    }
    const materializedBase = path.join(this.ctx.workspaceDir, "base.json");
    if (existsSync(materializedBase)) {
      const snapshotFile = path.join(this.ctx.workspaceDir, /\.epub$/i.test(sourcePath) ? "source.epub" : "source.txt");
      this.book = loadBookSource(snapshotFile);
      this.byLid = new Map(this.book.lidNodes.map(node => [node.lid, node]));
      this.plan = planArgumentBook(this.book);
      this.total = this.plan.packets.reduce((n, packet) => n + packet.targets.length, 0);
      if (this.previousRelease) {
        this.migrationMap = diffArgumentBookSources({
          previousBookId: this.previousRelease.bookId,
          currentBookId: bookId,
          oldBook: { source: this.previousRelease.source, lidNodes: this.previousRelease.base.lid_nodes },
          newBook: this.book,
        });
      }
      for (const packet of this.plan.packets) {
        for (const target of packet.targets) {
          this.accepted.set(target.id, { id: target.id, kind: "pass1", candidate: { nodes: [], edges: [] } });
        }
      }
      this.boundariesPlanned = true;
      this.stage = "book_structure";
      this.jobs = [];
      if (!this.total) { this.fail("No local extraction targets in this manuscript"); return; }
      this.advance();
      return;
    }
    this.book = prepareArgumentBookSource(this.ctx);
    this.byLid = new Map(this.book.lidNodes.map(node => [node.lid, node]));
    this.plan = planArgumentBook(this.book);
    this.total = this.plan.packets.reduce((n, packet) => n + packet.targets.length, 0);
    if (this.previousRelease) {
      const seededLocal = seedIncrementalLocalTargets({
        previousRelease: this.previousRelease,
        newBookId: bookId,
        newBook: this.book,
        newPlan: this.plan,
      });
      this.migrationMap = seededLocal.migrationMap;
      this.oldPlan = seededLocal.oldPlan;
      this.reusedWindowByNewId = seededLocal.reusedWindowByNewId;
      this.mergeFallbacks(seededLocal.reuseFallbackCounts);
      for (const [id, item] of seededLocal.accepted) {
        this.accepted.set(id, item);
      }
      this.reusedTargets = seededLocal.accepted.size;
    }
    this.loadLocalCheckpoint();
    this.loadBoundaryCheckpoint();
    const remainingPackets: Job[] = [];
    for (const packet of this.plan.packets) {
      const remainingTargets = packet.targets.filter(t => !this.accepted.has(t.id));
      if (!remainingTargets.length) continue;
      remainingPackets.push({
        local: remainingTargets.length === packet.targets.length ? packet : { ...packet, targets: remainingTargets },
      });
    }
    this.jobs = remainingPackets.reverse();
    if (!this.total) { this.fail("No local extraction targets in this manuscript"); return; }
    if (!this.jobs.length) this.advance();
  }

  private loadLocalCheckpoint() {
    const file = path.join(this.config.runRoot, "accepted-local.ndjson");
    if (!existsSync(file)) return;
    const targetKinds = new Map<string, string>();
    for (const packet of this.plan.packets) {
      for (const target of packet.targets) targetKinds.set(target.id, target.kind);
    }
    for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
      if (!line.trim()) continue;
      let item: AcceptedArgumentCandidate;
      try { item = JSON.parse(line) as AcceptedArgumentCandidate; } catch { continue; }
      if (item && typeof item.id === "string" && targetKinds.get(item.id) === item.kind) {
        this.accepted.set(item.id, item);
      }
    }
  }

  private loadBoundaryCheckpoint() {
    const file = path.join(this.config.runRoot, "accepted-boundaries.ndjson");
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
      if (!line.trim()) continue;
      let item: { id?: string; edges?: Pass1Output["edges"] };
      try { item = JSON.parse(line); } catch { continue; }
      if (item && typeof item.id === "string" && Array.isArray(item.edges)) {
        this.preloadedBoundaries.set(item.id, item.edges);
      }
    }
  }

  private mergeFallbacks(counts: Record<string, number>) {
    for (const [reason, count] of Object.entries(counts)) {
      if (count > 0) this.reuseFallbackCounts[reason] = (this.reuseFallbackCounts[reason] ?? 0) + count;
    }
  }

  status(spawn: { opaque_handoff_ref: string }[] = []) {
    return { state: this.state, runRoot: this.config.runRoot, stage: this.stage, spawn,
      progress: { accepted: this.accepted.size, total: this.total, plannedPackets: this.plan.packets.length,
        reusedTargets: this.reusedTargets, generatedTargets: Math.max(0, this.accepted.size - this.reusedTargets),
        boundaryAccepted: this.acceptedBoundaries, boundaryTotal: this.totalBoundaries,
        reusedBoundaries: this.reusedBoundaries,
        structureAccepted: this.structures, structureIssued: this.availableStructures,
        reusedStructureUnits: this.reusedStructureUnits, reusedStructureSlices: this.reusedStructureSlices,
        reuseFallbackCounts: { ...this.reuseFallbackCounts },
        activeWorkers: this.state === "running" ? this.active : 0, handoffsIssued: this.workers.size, workerStarts: this.openedWorkers,
        contextRotations: this.contextRotations, inFlight: this.state === "running" ? this.inflight : 0, peakInFlight: this.peakInFlight, queued: this.jobs.length,
        packetDispatches: this.scopedDispatches, retryDispatches: this.retries, candidateSubmissions: this.submitted,
        generationStarts: this.generationStarts,
        rejectionCounts: { ...this.rejectionCounts },
        estimatedReservedTokens: this.tokens, mcpCallsThroughCandidateSubmits: this.mcpCalls,
        hostModelResponses: null, hostTokenUsage: null, elapsedMs: Date.now() - this.config.startedAt },
      ...(this.error ? { error: this.error } : {}), ...(this.outputDir ? { outputDir: this.outputDir } : {}) };
  }

  fail(reason: string) {
    if (this.state === "running") { this.state = "failed"; this.error = reason; this.notifyWaiters(); }
  }
  cancel() { if (this.state === "running") { this.state = "cancelled"; this.notifyWaiters(); } return this.status(); }
  checkWallBudget() {
    const max = this.config.budget?.maxWallMs;
    if (max !== undefined && Date.now() - this.config.startedAt >= max) this.fail("Wall-clock budget exhausted");
  }
  reapStaleUnopenedWorkers(now = Date.now()) {
    if (this.state !== "running") return;
    for (const worker of this.workers.values()) {
      if (worker.active && !worker.opened && !worker.assignment && now - worker.issuedAt >= this.unopenedWorkerTimeoutMs) {
        this.retire(worker);
      }
    }
  }

  poll(slots: number, ended: string[]) {
    const now = Date.now();
    this.checkWallBudget();
    this.reapStaleUnopenedWorkers(now);
    const unknown = ended.filter(ref => !this.workers.has(ref));
    if (unknown.length) {
      const activeRefs = [...this.workers.entries()].filter(([, w]) => w.active).map(([r]) => r);
      const hint = activeRefs.length ? ` (active handoffs: ${activeRefs.join(", ")})` : "";
      throw new Error(`Unknown --ended-handoff ref: ${unknown.join(", ")}${hint}`);
    }
    for (const ref of ended) {
      const worker = this.workers.get(ref);
      if (!worker?.active) continue;
      this.retire(worker);
      if (worker.assignment && this.state === "running") {
        const job = worker.assignment.job;
        this.release(worker);
        this.retry(job, "Executor ended before submitting its candidate", jobIds(job), "executor_ended");
      }
      if (this.state === "running" && !this.jobs.length && !this.inflight) this.advance();
    }
    this.notifyWaiters();
    const spawn = [];
    const idle = Math.max(0, this.active - this.inflight);
    const count = Math.min(slots, this.config.maxParallel - this.active, this.jobs.length - idle);
    for (let i = 0; this.state === "running" && i < count; i++) {
      const ref = "abhandoff1_" + randomBytes(6).toString("hex");
      const locator = argumentBookHandoffPath(this.config.registryRoot, ref);
      mkdirSync(path.dirname(locator), { recursive: true });
      writeFileSync(locator, JSON.stringify({ runRoot: this.config.runRoot, runId: this.config.runId, port: this.port }), { flag: "wx" });
      this.workers.set(ref, { phase: this.stage, active: true, issuedAt: now, bytes: 0 });
      this.active++;
      spawn.push({ opaque_handoff_ref: ref });
    }
    return this.status(spawn);
  }

  flushWaiters() {
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      try { waiter.resolve(this.claim(waiter.ref)); }
      catch { waiter.resolve({ kind: "done", status: "interrupted" }); }
    }
  }

  private notifyWaiters() {
    if (!this.waiters.length) return;
    const remaining: typeof this.waiters = [];
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      const worker = this.workers.get(waiter.ref);
      const canStayParked =
        this.state === "running" &&
        Boolean(worker?.active) &&
        worker!.phase === this.stage &&
        !this.jobs.length &&
        this.inflight > 0 &&
        !this.currentWaveFinal;
      if (canStayParked) {
        remaining.push(waiter);
        continue;
      }
      clearTimeout(waiter.timer);
      waiter.resolve(this.claim(waiter.ref));
    }
    this.waiters.push(...remaining);
  }

  claimAsync(ref: string): Promise<Awaited<ReturnType<ArgumentBookWorkerQueue["claim"]>>> {
    this.checkWallBudget();
    const worker = this.worker(ref);
    if (!worker.opened && worker.active) { this.openedWorkers++; worker.opened = true; }
    const rotate = worker.bytes + AUTOMATIC_BUILD_WORKER_NEXT_ASSIGNMENT_RESERVE >= AUTOMATIC_BUILD_WORKER_CONTEXT_BYTE_LIMIT;
    const shouldParkForNextWave =
      this.state === "running" &&
      worker.active &&
      worker.phase === this.stage &&
      !rotate &&
      !worker.assignment &&
      !this.jobs.length &&
      this.inflight > 0 &&
      !this.currentWaveFinal;
    if (!shouldParkForNextWave) {
      return Promise.resolve(this.claim(ref));
    }
    return new Promise(resolve => {
      const entry = {
        ref,
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          const live = this.workers.get(ref);
          if (this.state === "running" && live?.active && live.phase === this.stage && !this.jobs.length && this.inflight > 0 && !this.currentWaveFinal) {
            resolve({ kind: "wait", retryAfterMs: 1_000 });
          } else {
            resolve(this.claim(ref));
          }
        }, this.waveWaitTimeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  claim(ref: string): Awaited<ReturnType<ArgumentBookWorkerQueue["claim"]>> {
    this.checkWallBudget();
    const worker = this.worker(ref);
    if (!worker.opened && worker.active) { this.openedWorkers++; worker.opened = true; }
    const rotate = worker.bytes + AUTOMATIC_BUILD_WORKER_NEXT_ASSIGNMENT_RESERVE >= AUTOMATIC_BUILD_WORKER_CONTEXT_BYTE_LIMIT;
    if (this.state !== "running" || !worker.active || worker.phase !== this.stage || rotate) {
      if (rotate && worker.active && this.state === "running") this.contextRotations++;
      this.retire(worker);
      return { kind: "done", status: this.state === "running" || this.state === "completed" ? "committed" : "interrupted" };
    }
    if (worker.assignment) return worker.assignment.packet;
    const job = this.jobs.pop();
    if (!job) { this.retire(worker); return { kind: "done", status: "committed" }; }
    const body = "local" in job ? renderArgumentPacket(job.local, this.book.source, this.byLid)
      : "boundary" in job ? renderArgumentBoundaries(job.boundary, this.book.source, this.byLid)
      : [job.global.prompt, job.global.input].join("\n");
    const input = job.issue ? body + "\nCorrection required: " + job.issue : body;
    const budget = this.config.budget;
    const estimate = estimateTokens(input) + ("local" in job ? job.local.estimatedOutputTokens : 2048);
    if ((budget?.maxGenerations !== undefined && this.scopedDispatches >= budget.maxGenerations) ||
        (budget?.maxEstimatedTokens !== undefined && this.tokens + estimate > budget.maxEstimatedTokens)) {
      this.jobs.push(job);
      this.fail("Candidate-generation or estimated-token budget exhausted");
      return { kind: "done", status: "interrupted" };
    }
    this.scopedDispatches++;
    if (job.issue) this.retries++;
    this.tokens += estimate;
    const packet: ArgumentExecutorPacket = { kind: "packet", id: "dispatch-" + this.scopedDispatches,
      stage: "global" in job ? "book_structure" : "boundary" in job || job.local.targets.some(t => t.kind === "pass1") ? "pass1" : "profile_sidecar", input };
    worker.assignment = { packet, job };
    this.inflight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inflight);
    return packet;
  }

  generationStart(ref: string, packetId: string) {
    this.checkWallBudget();
    const assignment = this.worker(ref).assignment;
    if (this.state !== "running" || !assignment || assignment.packet.id !== packetId) throw new Error("Generation grant is no longer active");
    if (!assignment.generationStarted) { assignment.generationStarted = true; this.generationStarts++; }
  }

  submit(ref: string, packetId: string, candidate: unknown, mcpCallsSincePreviousSubmit?: number,
    transportFailure?: "input_transport_limit" | "candidate_transport_limit") {
    this.checkWallBudget();
    const worker = this.worker(ref);
    if (worker.lastSubmit === packetId) return;
    if (this.state !== "running") throw new Error("Argument book run has ended");
    const assignment = worker.assignment;
    if (!assignment || assignment.packet.id !== packetId) throw new Error("Candidate does not belong to the issued packet");
    const { job, packet } = assignment;
    worker.bytes += Buffer.byteLength(packet.input) + Buffer.byteLength(JSON.stringify(candidate) ?? "") + 2_048;
    this.release(worker);
    worker.lastSubmit = packetId;
    this.submitted++;
    if (Number.isSafeInteger(mcpCallsSincePreviousSubmit) && mcpCallsSincePreviousSubmit! > 0) this.mcpCalls += mcpCallsSincePreviousSubmit!;
    if (transportFailure) {
      const issue = transportFailure === "candidate_transport_limit"
        ? "Previous candidate exceeded the Codex response envelope. Keep the JSON compact, preserving all assigned IDs, required fields and evidence."
        : "The shared input exceeded the Codex transport envelope.";
      this.retry(job, issue, jobIds(job), transportFailure, true);
    } else if ("local" in job) {
      const result = validateArgumentCandidates({ targets: job.local.targets, response: candidate, source: this.book.source, byLid: this.byLid });
      const newlyAccepted = result.accepted.filter(item => !this.accepted.has(item.id));
      if (newlyAccepted.length) {
        appendFileSync(
          path.join(this.config.runRoot, "accepted-local.ndjson"),
          newlyAccepted.map(item => JSON.stringify(item) + "\n").join(""),
          "utf8",
        );
        for (const item of newlyAccepted) this.accepted.set(item.id, item);
      }
      this.retryRejected(job, result.rejected);
    } else if ("boundary" in job) {
      const result = validateArgumentBoundaries(job.boundary.targets, candidate);
      const newlyAccepted = result.accepted.filter(item => !this.acceptedBoundaryIds.has(item.id));
      if (newlyAccepted.length) {
        appendFileSync(
          path.join(this.config.runRoot, "accepted-boundaries.ndjson"),
          newlyAccepted.map(item => JSON.stringify({ id: item.id, edges: item.candidate.edges }) + "\n").join(""),
          "utf8",
        );
        for (const item of newlyAccepted) {
          this.acceptedBoundaryIds.add(item.id);
          this.boundaryEdgesByPair.set(item.id, item.candidate.edges);
          this.boundaryEdges.push(...item.candidate.edges);
          this.acceptedBoundaries++;
        }
      }
      this.retryRejected(job, result.rejected);
    } else {
      try { acceptArgumentBookStructure(this.ctx, job.global, candidate); this.structures++; }
      catch (error) { this.retry(job, String(error), jobIds(job), "candidate_validation", false); }
    }
    if (this.state === "running" && !this.jobs.length && !this.inflight) this.advance();
    this.notifyWaiters();
  }

  private worker(ref: string) {
    const worker = this.workers.get(ref);
    if (!worker) throw new Error("Unknown worker for this run");
    return worker;
  }
  private retire(worker: Worker) { if (worker.active) { worker.active = false; this.active--; } }
  private release(worker: Worker) { worker.assignment = undefined; this.inflight--; }
  private retryRejected(job: Job, rejected: {id: string; reason: string}[]) {
    if (!rejected.length) return;
    const unreadable = rejected.some(item => item.reason === "expected JSON object with items array");
    const reasonById = new Map(rejected.map(item => [item.id, item.id + ": " + item.reason]));
    this.retry(job, rejected.map(item => item.id + ": " + item.reason).join("\n"),
      rejected.map(item => item.id), "candidate_validation", unreadable, reasonById);
  }
  private retry(
    job: Job,
    reason: string,
    ids = jobIds(job),
    category = "candidate_validation",
    split = false,
    reasonById?: ReadonlyMap<string, string>,
  ) {
    this.rejectionCounts[category] = (this.rejectionCounts[category] ?? 0) + ids.length;
    appendFileSync(path.join(this.config.runRoot, "rejections.ndjson"),
      JSON.stringify({ stage: this.stage, category, ids, reason }) + "\n");
    for (const id of ids) {
      const attempt = (this.failures.get(id) ?? 0) + 1;
      this.failures.set(id, attempt);
      if (attempt >= 3) {
        const target = "local" in job ? job.local.targets.find(t => t.id === id) : undefined;
        const where = target ? " at LID " + target.visibleLids.join(", ") : "";
        this.fail("Three failed attempts for " + id + where + ": " + reason);
        return;
      }
    }
    const formatIssue = (sliceIds: string[]) => {
      const scoped = reasonById
        ? sliceIds.map(id => reasonById.get(id)).filter((line): line is string => Boolean(line)).join("\n")
        : reason;
      return (scoped || reason).slice(0, 2_000);
    };
    // A readable, correctable response keeps its shared context on the first repair.
    if ("global" in job && job.global.unitLids && job.global.unitLids.length > 1) {
      const splitStructure = split || ids.some(id => (this.failures.get(id) ?? 0) >= 2);
      const tasks = splitArgumentBookStructureTask(this.ctx, job.global, splitStructure);
      this.availableStructures += tasks.length - 1;
      for (let i = tasks.length - 1; i >= 0; i--) {
        this.jobs.push({ global: tasks[i], issue: reason.slice(0, 2_000) });
      }
      return;
    }
    const halfway = split || ids.some(id => (this.failures.get(id) ?? 0) >= 2) ? Math.ceil(ids.length / 2) : ids.length;
    if (halfway < ids.length) {
      const right = ids.slice(halfway);
      this.jobs.push(subset(job, right, formatIssue(right)));
    }
    const left = ids.slice(0, halfway);
    this.jobs.push(subset(job, left, formatIssue(left)));
  }

  private advance() {
    try {
      if (this.stage === "local") {
        if (!this.boundariesPlanned) {
          const boundaries = planArgumentBoundaries({ book: this.book, plan: this.plan, accepted: this.accepted });
          this.boundariesPlanned = true;
          this.totalBoundaries = boundaries.reduce((sum, packet) => sum + packet.targets.length, 0);
          if (this.previousRelease && this.oldPlan && this.reusedWindowByNewId && this.migrationMap) {
            const seededBounds = seedIncrementalBoundaries({
              previousRelease: this.previousRelease,
              oldPlan: this.oldPlan,
              reusedWindowByNewId: this.reusedWindowByNewId,
              migrationMap: this.migrationMap,
              boundaryPackets: boundaries,
            });
            this.mergeFallbacks(seededBounds.reuseFallbackCounts);
            for (const [id, edges] of seededBounds.reusedBoundaries) {
              if (!this.preloadedBoundaries.has(id)) {
                this.preloadedBoundaries.set(id, edges);
                this.reusedBoundaries++;
              }
            }
          }
          for (const boundary of boundaries) {
            for (const target of boundary.targets) {
              const savedEdges = this.preloadedBoundaries.get(target.id);
              if (savedEdges && !this.acceptedBoundaryIds.has(target.id)) {
                this.acceptedBoundaryIds.add(target.id);
                this.boundaryEdgesByPair.set(target.id, savedEdges);
                this.boundaryEdges.push(...savedEdges);
                this.acceptedBoundaries++;
              }
            }
          }
          const remainingBoundaries: Job[] = [];
          for (const boundary of boundaries) {
            const remainingTargets = boundary.targets.filter(t => !this.acceptedBoundaryIds.has(t.id));
            if (!remainingTargets.length) continue;
            remainingBoundaries.push({
              boundary: remainingTargets.length === boundary.targets.length ? boundary : { ...boundary, targets: remainingTargets },
            });
          }
          this.jobs = remainingBoundaries.reverse();
          this.currentWaveFinal = true;
          if (this.jobs.length) return;
        }
        materializeArgumentBook({
          ...this.ctx,
          book: this.book,
          plan: this.plan,
          accepted: this.accepted,
          boundaryEdges: this.boundaryEdges,
          boundaryEdgesByPair: this.boundaryEdgesByPair,
          lidMigrationMap: this.migrationMap,
          writeProvenance: true,
        });
        this.stage = "book_structure";
        for (const worker of this.workers.values()) this.retire(worker);
      }
      if (this.previousRelease && !this.structureSeeded) {
        const structSeed = seedArgumentBookStructureFromRelease({
          ...this.ctx,
          previousRelease: this.previousRelease,
          migrationMap: this.migrationMap,
        });
        this.reusedStructureUnits += structSeed.reusedUnitCount;
        this.reusedStructureSlices += structSeed.reusedSliceCount;
        this.mergeFallbacks(structSeed.reuseFallbackCounts);
        this.structureSeeded = true;
      }
      const wave = nextArgumentBookStructure(this.ctx);
      this.currentWaveFinal = Boolean(wave.finalWave);
      if (wave.complete) {
        this.outputDir = publishArgumentBook({ ...this.ctx, releaseRoot: path.join(this.config.releaseRoot, this.config.runId) });
        this.state = "completed";
      } else {
        this.availableStructures += wave.tasks.length;
        this.jobs = wave.tasks.map(global => ({ global })).reverse();
        if (!this.jobs.length) throw new Error("No ready BookStructure work");
      }
    } catch (error) { this.fail(String(error)); }
    finally { this.notifyWaiters(); }
  }
}
