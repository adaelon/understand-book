import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveAutomaticBuildExecutorRegistryRoot } from "../../packages/core/src/automatic-build-executor-session";
import type { ArgumentBookRunConfig } from "./argument-book-coordinator";
import { confirmedArgumentBookConfig, isArgumentBookManuscript, prepareArgumentBookPlan } from "./standard-book-plan";

function integer(value: string | undefined, label: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const result = Number(value);
  if (!value?.trim() || !Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return result;
}

export function standardBookPlan(args: string[]) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: {
      root: { type: "string" }, "book-id": { type: "string" }, "from-release": { type: "string" }, pass2: { type: "string" },
      course: { type: "boolean" }, tutor: { type: "boolean" },
      "course-goal": { type: "string" }, "course-route": { type: "string" },
      "max-generations": { type: "string" }, "max-estimated-total-tokens": { type: "string" },
      "max-wall-clock-minutes": { type: "string" },
    },
  });
  if (positionals.length !== 1) throw new Error("standard-plan requires one book source or workspace");
  const target = positionals[0]!;
  const root = path.resolve(values.root ?? process.cwd());
  if ((values.pass2 ?? "disabled") !== "disabled" || values.course || values.tutor ||
      values["course-goal"] || values["course-route"] || !isArgumentBookManuscript(target, root, values["book-id"])) {
    if (values["max-generations"] !== undefined) throw new Error("--max-generations requires argument-book extraction");
    if (values["from-release"] !== undefined) throw new Error("--from-release requires argument-book extraction");
    return undefined;
  }
  const minutes = values["max-wall-clock-minutes"] === undefined ? undefined : Number(values["max-wall-clock-minutes"]);
  if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 0 || !values["max-wall-clock-minutes"]?.trim())) {
    throw new Error("--max-wall-clock-minutes must be a nonnegative finite number");
  }
  return prepareArgumentBookPlan(target, root, {
    bookId: values["book-id"],
    ...(values["from-release"] !== undefined ? { fromRelease: values["from-release"] } : {}),
    budget: {
      on_exceed: "needs_user",
      ...(values["max-estimated-total-tokens"] !== undefined
        ? { max_total_tokens: integer(values["max-estimated-total-tokens"], "--max-estimated-total-tokens", 0) } : {}),
      ...(minutes === undefined ? {} : { max_wall_clock_minutes: minutes }),
    },
    ...(values["max-generations"] !== undefined
      ? { maxGenerations: integer(values["max-generations"], "--max-generations", 0) } : {}),
  });
}

export async function argumentBookCommand(args: string[]) {
  const [operation, ...rest] = args;
  if (operation === "plan") {
    const plan = standardBookPlan(rest);
    if (!plan) throw new Error("this target or scope requires the standard-plan workspace route");
    return plan;
  }
  const { startArgumentBookRun, serveArgumentBookRun, pollArgumentBookRun, cancelArgumentBookRun } = await import("./argument-book-run");
  if (operation === "serve" && rest.length === 1) return serveArgumentBookRun(rest[0]!);
  if (operation === "cancel" && rest.length === 1) return cancelArgumentBookRun(rest[0]!);
  const spawnCoordinator = (configPath: string) => {
    const engine = process.env.UNDERSTAND_BOOK_SIDECAR_SELF;
    const script = engine ? [] : [...process.execArgv, process.argv[1]!];
    const child = spawn(engine ?? process.execPath, [...script, "argument-book", "serve", configPath],
      { detached: true, windowsHide: true, stdio: "ignore" });
    child.unref();
    return child;
  };
  if (operation === "start") {
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: {
      confirm: { type: "string" }, "max-parallel": { type: "string" }, "available-agent-slots": { type: "string" },
      "resume-from": { type: "string" },
    } });
    if (positionals.length !== 1 || !values.confirm) throw new Error("start requires the issued plan path and --confirm <confirmation_ref>");
    const config = confirmedArgumentBookConfig(positionals[0]!, values.confirm);
    return startArgumentBookRun({
      ...config, registryRoot: resolveAutomaticBuildExecutorRegistryRoot(),
      maxParallel: integer(values["max-parallel"] ?? "8", "--max-parallel", 1, 8),
      availableSlots: integer(values["available-agent-slots"], "--available-agent-slots", 0, 8),
      ...(values["resume-from"] ? { resumedFrom: values["resume-from"] } : {}),
    }, spawnCoordinator);
  }
  if (operation === "resume") {
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: {
      "max-parallel": { type: "string" }, "available-agent-slots": { type: "string" },
      "max-generations": { type: "string" }, "max-estimated-total-tokens": { type: "string" },
      "max-wall-clock-minutes": { type: "string" },
    } });
    if (positionals.length !== 1) throw new Error("resume requires one prior runRoot");
    const priorRoot = path.resolve(positionals[0]!);
    const priorConfigFile = path.join(priorRoot, "config.json");
    if (!existsSync(priorConfigFile)) throw new Error("prior runRoot config.json not found: " + priorRoot);
    const prior = JSON.parse(readFileSync(priorConfigFile, "utf8")) as ArgumentBookRunConfig;
    const minutes = values["max-wall-clock-minutes"] === undefined ? undefined : Number(values["max-wall-clock-minutes"]);
    if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 0 || !values["max-wall-clock-minutes"]?.trim())) {
      throw new Error("--max-wall-clock-minutes must be a nonnegative finite number");
    }
    const budget = {
      ...prior.budget,
      ...(values["max-generations"] !== undefined
        ? { maxGenerations: integer(values["max-generations"], "--max-generations", 0) } : {}),
      ...(values["max-estimated-total-tokens"] !== undefined
        ? { maxEstimatedTokens: integer(values["max-estimated-total-tokens"], "--max-estimated-total-tokens", 0) } : {}),
      ...(minutes !== undefined ? { maxWallMs: minutes * 60_000 } : {}),
    };
    return startArgumentBookRun({
      sourcePath: prior.sourcePath,
      bookId: prior.bookId,
      releaseRoot: prior.releaseRoot,
      planId: prior.planId,
      ...(prior.fromReleaseDir ? { fromReleaseDir: prior.fromReleaseDir } : {}),
      budget,
      registryRoot: resolveAutomaticBuildExecutorRegistryRoot(),
      maxParallel: integer(values["max-parallel"] ?? String(prior.maxParallel ?? 8), "--max-parallel", 1, 8),
      availableSlots: integer(values["available-agent-slots"], "--available-agent-slots", 0, 8),
      resumedFrom: priorRoot,
    }, spawnCoordinator);
  }
  if (operation === "poll") {
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: {
      "available-agent-slots": { type: "string" }, "ended-handoff": { type: "string", multiple: true },
    } });
    if (positionals.length !== 1) throw new Error("poll requires one active runRoot");
    return pollArgumentBookRun(positionals[0]!, integer(values["available-agent-slots"], "--available-agent-slots", 0, 8),
      values["ended-handoff"] ?? []);
  }
  throw new Error("usage: argument-book <plan|start|resume|poll|cancel> ...");
}
