import { createReadStream, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { validateArgumentCandidates, type AcceptedArgumentCandidate } from "../../packages/core/src/argument-book-candidates";
import { planArgumentBook, type ArgumentBookTarget } from "../../packages/core/src/argument-book-packets";
import { loadBookSource } from "../../packages/core/src/book-source";
import { CODEX_BUILD_EXECUTION_PROFILE_V1 } from "../../packages/core/src/build-execution-profile";
import { createCandidateTransportContract, measureExecutorCandidateRequest } from "../../packages/core/src/executor-transport";

const { values } = parseArgs({
  options: {
    "run-root": { type: "string" },
    "sessions-dir": { type: "string" },
    "parent-thread-id": { type: "string" },
  },
});

if (!values["run-root"] || !values["sessions-dir"] || !values["parent-thread-id"]) {
  console.error(
    "usage: node --import tsx scripts/plugin/recover-argument-book-rollout.ts --run-root <runRoot> --sessions-dir <codexSessionsDateDir> --parent-thread-id <threadUuid>",
  );
  process.exit(2);
}

const runRoot = path.resolve(values["run-root"]);
const sessionsDir = path.resolve(values["sessions-dir"]);
const parentThreadId = values["parent-thread-id"];

const config = JSON.parse(readFileSync(path.join(runRoot, "config.json"), "utf8")) as {
  sourcePath: string;
  bookId: string;
};
const snapshotPath = path.join(
  runRoot,
  "work",
  ".understand-book",
  config.bookId,
  /\.epub$/i.test(config.sourcePath) ? "source.epub" : "source.txt",
);
const book = loadBookSource(existsSync(snapshotPath) ? snapshotPath : config.sourcePath);
const byLid = new Map(book.lidNodes.map((node) => [node.lid, node]));
const plan = planArgumentBook(book);
const targetById = new Map<string, ArgumentBookTarget>();
for (const packet of plan.packets) {
  for (const target of packet.targets) {
    targetById.set(target.id, target);
  }
}

const transport = createCandidateTransportContract(CODEX_BUILD_EXECUTION_PROFILE_V1.transport_profile);

interface RecordedSubmit {
  timestamp: string;
  arguments: Record<string, unknown>;
}

const rolloutFiles = readdirSync(sessionsDir)
  .filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"))
  .sort();

let ownedChildren = 0;
const submits: RecordedSubmit[] = [];

for (const fileName of rolloutFiles) {
  const fullPath = path.join(sessionsDir, fileName);
  const stream = createReadStream(fullPath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let owned = false;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.type === "session_meta") {
        if (row.payload?.parent_thread_id === parentThreadId) {
          owned = true;
          ownedChildren++;
        } else {
          break;
        }
        continue;
      }
      if (
        !owned ||
        row.type !== "event_msg" ||
        row.payload?.type !== "item_completed" ||
        row.payload?.item?.type !== "McpToolCall" ||
        row.payload.item.tool !== "executor.submit_candidate"
      ) {
        continue;
      }
      if (row.payload.item.result?.isError === true) continue;
      const args = row.payload.item.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) continue;
      submits.push({
        timestamp: typeof row.timestamp === "string" ? row.timestamp : "",
        arguments: args as Record<string, unknown>,
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

submits.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

const accepted = new Map<string, AcceptedArgumentCandidate>();
let transportFitsCount = 0;
let rejectedItemsCount = 0;

for (const entry of submits) {
  const call = entry.arguments;
  const candidate = call.candidate as { items?: unknown[] } | undefined;
  const fits =
    measureExecutorCandidateRequest(call, CODEX_BUILD_EXECUTION_PROFILE_V1.transport_profile).blocking_reasons.length === 0 &&
    Buffer.byteLength(JSON.stringify(call.candidate) ?? "", "utf8") <= transport.candidate_value_max_bytes;
  if (!fits) continue;
  transportFitsCount++;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || !Array.isArray(candidate.items)) {
    continue;
  }
  const seenInBatch = new Set<string>();
  const duplicateInBatch = new Set<string>();
  for (const rawItem of candidate.items) {
    if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem) && typeof (rawItem as any).id === "string") {
      const id = (rawItem as any).id as string;
      if (seenInBatch.has(id)) duplicateInBatch.add(id);
      seenInBatch.add(id);
    }
  }
  for (const rawItem of candidate.items) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const id = (rawItem as { id?: unknown }).id;
    if (typeof id !== "string" || duplicateInBatch.has(id) || accepted.has(id)) continue;
    const target = targetById.get(id);
    if (!target) continue;
    const validation = validateArgumentCandidates({
      targets: [target],
      response: { items: [rawItem] },
      source: book.source,
      byLid,
    });
    if (validation.accepted.length === 1) {
      accepted.set(id, validation.accepted[0]!);
    } else {
      rejectedItemsCount += validation.rejected.length;
    }
  }
}

const outPath = path.join(runRoot, "accepted-local.ndjson");
const tmpPath = `${outPath}.tmp-${process.pid}`;
const lines = [...accepted.values()].map((item) => `${JSON.stringify(item)}\n`).join("");
writeFileSync(tmpPath, lines, "utf8");
renameSync(tmpPath, outPath);

const remainingPackets = plan.packets.filter((p) => p.targets.some((t) => !accepted.has(t.id))).length;

console.log(
  JSON.stringify(
    {
      status: "recovered",
      runRoot,
      ownedChildren,
      mcpSubmitCalls: submits.length,
      transportAcceptedCalls: transportFitsCount,
      recoveredAcceptedItems: accepted.size,
      totalTargets: targetById.size,
      totalPlannedPackets: plan.packets.length,
      remainingPackets,
      rejectedItemsDuringReplay: rejectedItemsCount,
      checkpointPath: outPath,
      checkpointBytes: Buffer.byteLength(lines, "utf8"),
    },
    null,
    2,
  ),
);
