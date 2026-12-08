import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ArgumentBookCoordinator, type ArgumentBookRunConfig, type ArgumentBookRunStatus, type ArgumentBookStartOptions } from "./argument-book-coordinator";
import { ArgumentBookRequestError, callArgumentBookRun } from "./argument-book-worker-client";

export type { ArgumentBookRunStatus };
function read<T>(file: string): T { return JSON.parse(readFileSync(file, "utf8")); }
function write(file: string, data: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2));
  renameSync(file + ".tmp", file);
}
function finalStatus(root: string) {
  const file = path.join(root, "result.json");
  return existsSync(file) ? read<ArgumentBookRunStatus>(file) : undefined;
}
function checkedSlots(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 8) throw new Error("Available Codex slots must be between 0 and 8");
  return value;
}

async function seedResumedRun(priorRootInput: string, newRunRoot: string, options: ArgumentBookStartOptions): Promise<string> {
  const priorRoot = path.resolve(priorRootInput);
  const priorConfigPath = path.join(priorRoot, "config.json");
  if (!existsSync(priorConfigPath)) throw new Error("Prior run config.json not found: " + priorRoot);
  const priorConfig = read<ArgumentBookRunConfig>(priorConfigPath);
  if (priorConfig.bookId !== options.bookId || path.resolve(priorConfig.sourcePath) !== path.resolve(options.sourcePath)) {
    throw new Error("Prior run belongs to a different bookId or manuscript path");
  }
  const priorResult = finalStatus(priorRoot);
  if (priorResult?.state === "completed") {
    throw new Error("Prior run already completed: " + (priorResult.outputDir ?? priorRoot));
  }
  if (!priorResult && existsSync(path.join(priorRoot, "ready.json"))) {
    const ready = read<{ port: number; runId: string }>(path.join(priorRoot, "ready.json"));
    const alive = await callArgumentBookRun(ready.port, { op: "poll", slots: 0, ended: [], runId: ready.runId })
      .then((s) => (s as ArgumentBookRunStatus)?.state === "running")
      .catch(() => false);
    if (alive) throw new Error("Prior run is still active; use argument-book poll or cancel it first: " + priorRoot);
  }
  if (priorConfig.planId) {
    const planFile = path.join(path.resolve(priorConfig.releaseRoot), ".plans", `${priorConfig.planId}.json`);
    if (existsSync(planFile)) {
      const planRecord = read<{ plan?: { source_fingerprint?: string } }>(planFile);
      const currentFingerprint = createHash("sha256").update(readFileSync(options.sourcePath)).digest("hex");
      if (planRecord.plan?.source_fingerprint && planRecord.plan.source_fingerprint !== currentFingerprint) {
        throw new Error("The original manuscript changed since the prior run; start a fresh build instead");
      }
    }
  }
  const priorWorkspace = path.join(priorRoot, "work", ".understand-book", options.bookId);
  if (existsSync(path.join(priorWorkspace, "base.json"))) {
    const targetWorkspace = path.join(newRunRoot, "work", ".understand-book", options.bookId);
    mkdirSync(path.dirname(targetWorkspace), { recursive: true });
    cpSync(priorWorkspace, targetWorkspace, { recursive: true });
    rmSync(path.join(targetWorkspace, ".build", "argument-structure-wave"), { recursive: true, force: true });
  } else {
    for (const checkpointName of ["accepted-local.ndjson", "accepted-boundaries.ndjson"]) {
      const src = path.join(priorRoot, checkpointName);
      if (existsSync(src)) copyFileSync(src, path.join(newRunRoot, checkpointName));
    }
  }
  return priorRoot;
}

export async function startArgumentBookRun(options: ArgumentBookStartOptions, launch: (configPath: string) => ChildProcess) {
  checkedSlots(options.availableSlots);
  if (!Number.isInteger(options.maxParallel) || options.maxParallel < 1 || options.maxParallel > 8) throw new Error("Expected 1 to 8 Codex workers");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.bookId)) throw new Error("Invalid book ID");
  if (!/\.(?:md|markdown|epub)$/i.test(options.sourcePath)) throw new Error("Expected original Markdown or EPUB manuscript");
  for (const value of Object.values(options.budget ?? {})) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error("Invalid run budget");
  }
  const runId = randomUUID();
  const runRoot = path.resolve(options.releaseRoot, ".runs", runId);
  mkdirSync(runRoot, { recursive: true });
  const resumedFrom = options.resumedFrom ? await seedResumedRun(options.resumedFrom, runRoot, options) : undefined;
  const config: ArgumentBookRunConfig = { ...options, sourcePath: path.resolve(options.sourcePath),
    releaseRoot: path.resolve(options.releaseRoot), registryRoot: path.resolve(options.registryRoot),
    ...(resumedFrom ? { resumedFrom } : {}),
    runId, runRoot, startedAt: Date.now() };
  const file = path.join(runRoot, "config.json");
  write(file, config);
  const child = launch(file);
  let startupError: Error | undefined;
  const onError = (err: Error) => { startupError = err; };
  child.once("error", onError);
  try {
    while (!existsSync(path.join(runRoot, "ready.json"))) {
      const result = finalStatus(runRoot);
      if (result) return result;
      if (startupError || child.exitCode !== null || child.signalCode != null) {
        throw startupError ?? new Error("Argument book coordinator exited during startup: " + runRoot);
      }
      await delay(75);
    }
  } finally { child.off("error", onError); child.unref(); }
  return pollArgumentBookRun(runRoot, options.availableSlots);
}

async function control(runRoot: string, message: object): Promise<ArgumentBookRunStatus> {
  const terminal = finalStatus(runRoot);
  if (terminal) return terminal;
  const address = read<{ port: number; runId: string }>(path.join(runRoot, "ready.json"));
  try { return await callArgumentBookRun(address.port, { ...message, runId: address.runId }); }
  catch (error) {
    if (error instanceof ArgumentBookRequestError) throw error;
    const result = finalStatus(runRoot);
    if (result) return result;
    throw new Error("Cannot contact the live book build. Start a fresh run from the original manuscript. " + String(error));
  }
}
export function pollArgumentBookRun(runRoot: string, availableSlots: number, endedHandoffs: string[] = []) {
  return control(runRoot, { op: "poll", slots: checkedSlots(availableSlots), ended: endedHandoffs });
}
export function cancelArgumentBookRun(runRoot: string) { return control(runRoot, { op: "cancel" }); }

export async function serveArgumentBookRun(file: string): Promise<void> {
  const config = read<ArgumentBookRunConfig>(file);
  const resultFile = path.join(config.runRoot, "result.json");
  if (existsSync(resultFile) || existsSync(path.join(config.runRoot, "ready.json"))) throw new Error("This run has already started");
  let engine: ArgumentBookCoordinator;
  try { engine = new ArgumentBookCoordinator(config); }
  catch (error) {
    write(resultFile, { state: "failed", runRoot: config.runRoot, stage: "planning", spawn: [], progress: {}, error: String(error) });
    return;
  }
  let lastContact = Date.now();
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/run" || req.headers["content-type"] !== "application/json") throw new Error("Unknown operation");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (message.runId !== config.runId) throw new Error("This endpoint belongs to another run");
      lastContact = Date.now();
      // Dispatch and mutate synchronously, including each structure-wave transition.
      let answer: unknown;
      switch (message.op) {
        case "poll": answer = engine.poll(checkedSlots(message.slots), message.ended ?? []); break;
        case "cancel": answer = engine.cancel(); break;
        case "claim": answer = await engine.claimAsync(message.ref); break;
        case "generationStart": engine.generationStart(message.ref, message.packetId); answer = {}; break;
        case "submit": engine.submit(message.ref, message.packetId, message.candidate, message.mcpCallsSincePreviousSubmit, message.transportFailure); answer = {}; break;
        default: throw new Error("Unknown run operation");
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(answer));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: String(error) }));
    } finally { finish(); }
  });
  let closing = false;
  function finish() {
    if (closing || engine.state === "running") return;
    closing = true;
    engine.flushWaiters();
    write(resultFile, engine.status());
    server.close();
  }
  const stop = () => { engine.cancel(); finish(); };
  // Detached CLI invocations must not leave a whole manuscript resident after the host disappears.
  const budgetTimer = setInterval(() => {
    engine.checkWallBudget();
    engine.reapStaleUnopenedWorkers();
    if (Date.now() - lastContact >= 30 * 60_000) engine.fail("No contact from the Codex host or its executors for 30 minutes");
    finish();
  }, config.budget?.maxWallMs === undefined ? 60_000 : 1000);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("close", resolve);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { reject(new Error("Missing local coordinator port")); return; }
        engine.port = address.port;
        write(path.join(config.runRoot, "ready.json"), { pid: process.pid, port: address.port, runId: config.runId });
        engine.checkWallBudget();
        finish();
      });
    });
  } catch (error) {
    engine.fail(String(error));
    write(resultFile, engine.status());
    throw error;
  } finally {
    clearInterval(budgetTimer);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
