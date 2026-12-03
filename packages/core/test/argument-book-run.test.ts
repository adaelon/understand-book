import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { cancelArgumentBookRun, pollArgumentBookRun, serveArgumentBookRun } from "../../../skills/build/argument-book-run";
import { resolveArgumentBookWorker } from "../../../skills/build/argument-book-worker-client";

const exec = promisify(execFile);
const repo = path.resolve(__dirname, "../../..");
interface RunStatus {
  state: "running" | "completed" | "cancelled" | "failed";
  runRoot: string;
  spawn: { opaque_handoff_ref: string }[];
  progress: { accepted: number; activeWorkers: number; packetDispatches: number };
}
interface Plan { build_plan_path: string; confirmation_ref: string }

function fixture(chapters = 12) {
  const root = mkdtempSync(path.join(tmpdir(), "argument-run-"));
  const file = path.join(root, "book.md");
  const registry = path.join(root, "driver");
  const text = Array.from({ length: chapters }, (_, i) =>
    `# 第${i + 1}章\n\n本章说明第${i + 1}个独立实验。固定样本数量时，重复测量可以比较各组的均值。\n`).join("\n");
  writeFileSync(file, text);
  const active = new Set<string>();
  const env = { ...process.env, UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT: registry,
    TMP: root, TEMP: root, TMPDIR: root };
  delete (env as NodeJS.ProcessEnv).UNDERSTAND_BOOK_SIDECAR_SELF;

  async function cli<T>(...args: string[]): Promise<T> {
    const { stdout } = await exec(process.execPath, ["--import", "tsx", "skills/build/automatic-build.ts", ...args], {
      cwd: repo, timeout: 60_000, windowsHide: true,
      env,
    });
    return JSON.parse(stdout) as T;
  }
  const plan = (...budget: string[]) => cli<Plan>("standard-plan", file, "--root", root, ...budget);
  async function start(prepared: Plan, slots: number) {
    const status = await cli<RunStatus>("argument-book", "start", prepared.build_plan_path, "--confirm", prepared.confirmation_ref,
      "--max-parallel", "8", "--available-agent-slots", String(slots));
    if (status.state === "running") active.add(status.runRoot);
    return status;
  }
  async function resume(priorRunRoot: string, slots: number) {
    const status = await cli<RunStatus>("argument-book", "resume", priorRunRoot, "--available-agent-slots", String(slots));
    if (status.state === "running") active.add(status.runRoot);
    return status;
  }
  const poll = (runRoot: string, slots: number, ended: string[] = []) =>
    cli<RunStatus>("argument-book", "poll", runRoot, "--available-agent-slots", String(slots),
      ...ended.flatMap(ref => ["--ended-handoff", ref]));
  async function cancel(runRoot: string) {
    const status = await cli<RunStatus>("argument-book", "cancel", runRoot);
    active.delete(runRoot);
    return status;
  }
  async function close() {
    for (const runRoot of active) await cancel(runRoot);
    rmSync(root, { recursive: true, force: true });
  }
  function kill(runRoot: string) {
    if (!active.has(runRoot)) throw new Error("The fixture can only stop its own active coordinator");
    const { pid } = JSON.parse(readFileSync(path.join(runRoot, "ready.json"), "utf8"));
    process.kill(pid, "SIGKILL");
    active.delete(runRoot);
  }
  return { plan, start, resume, poll, cancel, kill, close, registry, file };
}

function packetTargets(input: string): { id: string; kind: string; visible_lids: string[] }[] {
  return JSON.parse(input.split("\n").find(line => line.startsWith('[{"id":'))!);
}

describe("argument book CLI with a separate live coordinator", () => {
  it("allocates eight distinct handoffs across simultaneous polls, cancels, and starts fresh from the same plan", async () => {
    const book = fixture();
    try {
      const plan = await book.plan();
      const first = await book.start(plan, 0);
      expect(first).toMatchObject({ state: "running", spawn: [] });
      const polls = await Promise.all([book.poll(first.runRoot, 8), book.poll(first.runRoot, 8)]);
      const refs = polls.flatMap(status => status.spawn.map(spawn => spawn.opaque_handoff_ref));
      expect(refs).toHaveLength(8);
      expect(new Set(refs).size).toBe(8);
      const queues = refs.map(ref => resolveArgumentBookWorker(book.registry, ref)!);
      const claims = await Promise.all(queues.map(queue => queue.claim()));
      expect(claims.every(claim => claim.kind === "packet")).toBe(true);
      const packets = claims.flatMap(claim => claim.kind === "packet" ? [claim] : []);
      expect(new Set(packets.map(packet => packet.id)).size).toBe(8);
      expect(new Set(packets.map(packet => packet.input.split("\n", 1)[0])).size).toBe(8);
      expect(await book.poll(first.runRoot, 8)).toMatchObject({
        state: "running", spawn: [], progress: { activeWorkers: 8, packetDispatches: 8 },
      });
      expect(await book.cancel(first.runRoot)).toMatchObject({ state: "cancelled" });
      expect(await book.poll(first.runRoot, 8)).toMatchObject({ state: "cancelled", spawn: [] });
      expect(await queues[0].claim()).toMatchObject({ kind: "done", status: "interrupted" });

      const second = await book.start(plan, 1);
      expect(second.runRoot).not.toBe(first.runRoot);
      expect(second).toMatchObject({ state: "running", progress: { accepted: 0, packetDispatches: 0 } });
      expect(second.spawn).toHaveLength(1);
      expect(refs).not.toContain(second.spawn[0].opaque_handoff_ref);
      const fresh = await resolveArgumentBookWorker(book.registry, second.spawn[0].opaque_handoff_ref)!.claim();
      expect(fresh).toMatchObject({ kind: "packet", id: "dispatch-1", input: packets.find(packet => packet.id === "dispatch-1")!.input });
    } finally {
      await book.close();
    }
  }, 180_000);

  it("keeps a partially accepted packet local to one run and starts from the manuscript after process loss", async () => {
    const book = fixture(1);
    try {
      const plan = await book.plan();
      const first = await book.start(plan, 1);
      const worker = resolveArgumentBookWorker(book.registry, first.spawn[0].opaque_handoff_ref)!;
      const original = await worker.claim();
      if (original.kind !== "packet") throw new Error("expected an initial packet");
      const scopes = packetTargets(original.input);
      expect(scopes.map(item => item.kind).sort()).toEqual(["discourse", "pass1"]);
      const graph = scopes.find(target => target.kind === "pass1")!;
      const lid = graph.visible_lids[0];
      await worker.submit(original.id, { items: [{ id: graph.id, candidate: { nodes: [{
        id: `claim:${lid}:mean`, type: "claim", name: "固定样本数量时，重复测量可以比较各组的均值。", occurrences: [], source_lid: lid,
      }], edges: [] } }] }, 4);
      const retry = await worker.claim();
      if (retry.kind !== "packet") throw new Error("expected a repair packet");
      expect(packetTargets(retry.input).map(item => item.id)).toEqual(scopes.filter(item => item.kind === "discourse").map(item => item.id));
      expect(await book.poll(first.runRoot, 0)).toMatchObject({ progress: { accepted: 1, retryDispatches: 1 } });
      book.kill(first.runRoot);
      await expect(book.poll(first.runRoot, 1)).rejects.toThrow(/Cannot contact the live book build.*fresh run/i);

      const second = await book.start(plan, 1);
      expect(second.runRoot).not.toBe(first.runRoot);
      expect(second.progress.accepted).toBe(0);
      const fresh = await resolveArgumentBookWorker(book.registry, second.spawn[0].opaque_handoff_ref)!.claim();
      expect(fresh).toMatchObject({ kind: "packet", id: original.id, input: original.input });
    } finally {
      await book.close();
    }
  }, 150_000);

  it("keeps repairable siblings together and narrows a repeated omission", async () => {
    const book = fixture(1);
    try {
      const run = await book.start(await book.plan(), 1);
      const worker = resolveArgumentBookWorker(book.registry, run.spawn[0].opaque_handoff_ref)!;
      const first = await worker.claim();
      if (first.kind !== "packet") throw new Error("expected first packet");
      const original = packetTargets(first.input).map(t => t.id);
      expect(original.length).toBeGreaterThan(1);
      await worker.submit(first.id, { items: [] });
      const second = await worker.claim();
      if (second.kind !== "packet") throw new Error("expected a grouped correction");
      expect(packetTargets(second.input).map(t => t.id)).toEqual(original);
      await worker.submit(second.id, { items: [] });
      const last = await worker.claim();
      if (last.kind !== "packet") throw new Error("expected narrowed correction");
      expect(packetTargets(last.input).length).toBeLessThan(original.length);
    } finally { await book.close(); }
  }, 150_000);

  it("never delivers a packet or counts a generation when the confirmed generation budget is zero", async () => {
    const book = fixture();
    try {
      const plan = await book.plan("--max-generations", "0");
      const run = await book.start(plan, 8);
      for (const { opaque_handoff_ref } of run.spawn) {
        const queue = resolveArgumentBookWorker(book.registry, opaque_handoff_ref)!;
        expect(await queue.claim()).toMatchObject({ kind: "done" });
      }
      expect(await book.poll(run.runRoot, 8)).toMatchObject({
        state: "failed", spawn: [], progress: { packetDispatches: 0, accepted: 0 },
      });
    } finally {
      await book.close();
    }
  }, 150_000);

  it("persists accepted targets incrementally and resumes only unaccepted work via argument-book resume", async () => {
    const book = fixture(2);
    try {
      const plan = await book.plan();
      const first = await book.start(plan, 1);
      await expect(book.resume(first.runRoot, 1)).rejects.toThrow(/still active/i);
      const worker = resolveArgumentBookWorker(book.registry, first.spawn[0].opaque_handoff_ref)!;
      const packet1 = await worker.claim();
      if (packet1.kind !== "packet") throw new Error("expected first packet");
      const scopes = packetTargets(packet1.input);
      const graph = scopes.find(target => target.kind === "pass1")!;
      const lid = graph.visible_lids[0];
      await worker.submit(packet1.id, { items: [{ id: graph.id, candidate: { nodes: [{
        id: `claim:${lid}:mean`, type: "claim", name: "固定样本数量时，重复测量可以比较各组的均值。", occurrences: [], source_lid: lid,
      }], edges: [] } }] }, 4);
      expect(await book.poll(first.runRoot, 0)).toMatchObject({ progress: { accepted: 1 } });
      book.kill(first.runRoot);

      const resumed = await book.resume(first.runRoot, 1);
      expect(resumed.runRoot).not.toBe(first.runRoot);
      expect(resumed.progress.accepted).toBe(1);
      const resumedWorker = resolveArgumentBookWorker(book.registry, resumed.spawn[0].opaque_handoff_ref)!;
      const nextClaim = await resumedWorker.claim();
      if (nextClaim.kind !== "packet") throw new Error("expected resumed packet");
      const nextIds = packetTargets(nextClaim.input).map(t => t.id);
      expect(nextIds).not.toContain(graph.id);

      await book.cancel(resumed.runRoot);
      writeFileSync(book.file, "# Changed manuscript\n\nDifferent text.\n");
      await expect(book.resume(resumed.runRoot, 1)).rejects.toThrow(/manuscript changed/i);
    } finally {
      await book.close();
    }
  }, 150_000);

  it("rejects truncated or unknown --ended-handoff refs with active handoff hints while keeping retired refs idempotent", async () => {
    const book = fixture(1);
    try {
      const run = await book.start(await book.plan(), 1);
      const ref = run.spawn[0]!.opaque_handoff_ref;
      const truncated = ref.slice(0, -1);

      const err = await book.poll(run.runRoot, 1, [truncated]).catch((e: unknown) => String(e));
      expect(err).toMatch(/Unknown --ended-handoff/i);
      expect(err).toContain(ref);
      expect(err).not.toMatch(/Cannot contact the live book build/i);

      const recovered = await book.poll(run.runRoot, 1, [ref]);
      expect(recovered.spawn).toHaveLength(1);
      const replacement = recovered.spawn[0]!.opaque_handoff_ref;
      expect(replacement).not.toBe(ref);

      const idempotent = await book.poll(run.runRoot, 0, [ref]);
      expect(idempotent.progress.activeWorkers).toBe(1);
    } finally {
      await book.close();
    }
  }, 150_000);

  it("reaps stale unopened handoffs after unopenedWorkerTimeoutMs so queued work cannot deadlock", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "argument-ghost-"));
    const runRoot = path.join(root, "runs", "ghost-run");
    const registryRoot = path.join(root, "registry");
    const sourcePath = path.join(root, "book.md");
    mkdirSync(runRoot, { recursive: true });
    writeFileSync(sourcePath, "# 第1章\n\n固定样本数量时，重复测量可以比较各组的均值。\n");
    const configPath = path.join(runRoot, "config.json");
    writeFileSync(configPath, JSON.stringify({
      sourcePath,
      registryRoot,
      bookId: "ghost-book",
      releaseRoot: root,
      runId: "ghost-run",
      runRoot,
      startedAt: Date.now(),
      availableSlots: 1,
      maxParallel: 8,
      unopenedWorkerTimeoutMs: 120,
    }));
    const serverDone = serveArgumentBookRun(configPath);
    try {
      await expect.poll(() => existsSync(path.join(runRoot, "ready.json"))).toBe(true);
      const first = await pollArgumentBookRun(runRoot, 1);
      expect(first.spawn).toHaveLength(1);
      const ghostRef = first.spawn[0]!.opaque_handoff_ref;

      const blocked = await pollArgumentBookRun(runRoot, 1);
      expect(blocked.spawn).toHaveLength(0);
      expect(blocked.progress.activeWorkers).toBe(1);

      await delay(160);
      const reaped = await pollArgumentBookRun(runRoot, 1);
      expect(reaped.spawn).toHaveLength(1);
      const liveRef = reaped.spawn[0]!.opaque_handoff_ref;
      expect(liveRef).not.toBe(ghostRef);
      expect(reaped.progress.activeWorkers).toBe(1);

      const staleWorker = resolveArgumentBookWorker(registryRoot, ghostRef)!;
      expect(await staleWorker.claim()).toEqual({ kind: "done", status: "committed" });
      const afterStaleClaim = await pollArgumentBookRun(runRoot, 0);
      expect(afterStaleClaim.progress).toMatchObject({ activeWorkers: 1, workerStarts: 0 });
    } finally {
      await cancelArgumentBookRun(runRoot).catch(() => undefined);
      await serverDone.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
