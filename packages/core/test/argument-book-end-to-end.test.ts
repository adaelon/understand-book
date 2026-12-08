import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { serveArgumentBookRun, pollArgumentBookRun, cancelArgumentBookRun } from "../../../skills/build/argument-book-run";
import { createBuildExecutorMcpSession } from "../../../skills/build/build-executor-mcp";
import { BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3 } from "../src/build-executor-connection-capability";
import type { AutomaticBuildExecutorSessionResponseV3 } from "../src/automatic-build-executor-session";
import { IncrementalProvenanceV1Z } from "../src/argument-book-incremental";
import { LidMigrationMapV1Z } from "../src/argument-book-diff";
import { loadBookSource } from "../src/book-source";
import { BookStructureSidecarZ, FormulaSemanticsSidecarZ, ReadOnlyBaseZ } from "../src/zod";

interface LocalScope {
  id: string; kind: "pass1" | "discourse" | "formula"; visible_lids: string[]; discourse_lids?: string[]; formula_lids?: string[];
}

/** The fixed responder can see only the text that the installed executor contract delivers. */
function localResponse(input: string) {
  const scopes = JSON.parse(input.split("\nShared source in reading order\n")[0].split("\n").at(-1)!) as LocalScope[];
  return { items: scopes.map(scope => {
    const lid = scope.visible_lids[0];
    if (scope.kind === "pass1") return { id: scope.id, candidate: { nodes: [{ id: "concept:energy", type: "concept",
      name: "Energy", occurrences: [lid], source_lid: null }], edges: [] } };
    if (scope.kind === "discourse") return { id: scope.id, candidate: {
      discourse_items: scope.discourse_lids!.map(lid => ({ lid, mode: "informative", relations: [] })),
    } };
    return { id: scope.id, candidate: { formula_semantics: scope.formula_lids!.map(lid => ({ formula_lid: lid,
      composition: { source_lid: lid, terms: ["mass"], meaning: "Rest energy is proportional to mass.", evidence_lids: [lid] } })) } };
  }) };
}

function structureResponse(text: string, phases: Set<string>): unknown {
  const start = text.lastIndexOf('\n{"phase":');
  const packet = JSON.parse(text.slice(start + 1));
  phases.add(packet.phase);
  switch (packet.phase) {
    case "chapter_batch":
      return {
        chapters: packet.units.map((u: { unit_lid: string; excerpts: Array<{ lid: string; text: string }> }) => {
          const lid = u.excerpts[0].lid;
          const exactText = u.excerpts[0].text;
          return {
            unit_lid: u.unit_lid,
            role: "foundation",
            summary: { text: exactText, evidence_lids: [lid] },
            key_stops: [{ id: "energy", lid, type: "claim", reason: { text: exactText, evidence_lids: [lid] } }],
            macro_stop_ids: ["energy"],
          };
        }),
      };
    case "theme_synthesis": {
      const [c0, c1] = packet.chapters;
      const lid0 = c0.allowed_evidence_lids[0];
      const lid1 = c1.allowed_evidence_lids[0];
      return {
        throughlines: [{
          id: "theme-energy",
          name: "Mass and energy",
          summary: { text: "Both chapters use rest energy to relate mass to energy.", evidence_lids: [lid0, lid1] },
          unit_lids: [c0.unit_lid, c1.unit_lid],
          key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
        }],
        dependencies: [{
          unit_lid: c1.unit_lid,
          depends_on: c0.unit_lid,
          prerequisite: { text: c0.source_quotes[0].text, evidence_lids: [lid0] },
          application: { text: c1.source_quotes[0].text, evidence_lids: [lid1] },
          rationale: "The second chapter applies the first relation.",
        }],
      };
    }
    default:
      throw new Error(`Unexpected stage ${String(packet.phase)}`);
  }
}

async function work(ref: string, registry: string, phase: "local" | "book_structure", phases: Set<string>) {
  const session = createBuildExecutorMcpSession({ bootstrap_version: BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3.version,
    protocol_generation: BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3.session_protocol, session_private_root: registry });
  let ordinal = 0;
  const call = async (name: string, args: unknown) => {
    const raw = await session.handle_message({ jsonrpc: "2.0", id: ++ordinal, method: "tools/call", params: { name, arguments: args } }) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    expect(raw.result.isError, raw.result.content[0].text).not.toBe(true);
    return (JSON.parse(raw.result.content[0].text) as AutomaticBuildExecutorSessionResponseV3).action;
  };
  let action = await call("executor.open", { version: "automatic_build_executor_open_request.v3", opaque_handoff_ref: ref });
  while (action.kind === "DELIVER_INPUT" || action.kind === "WAIT") {
    if (action.kind === "WAIT") {
      action = await call("executor.open", { version: "automatic_build_executor_open_request.v3", opaque_handoff_ref: ref });
      continue;
    }
    let next = action.next_request;
    let input = "";
    for (;;) {
      const chunk = await call("executor.input.next", next);
      if (chunk.kind !== "INPUT_BATCH") throw new Error("Expected packet input");
      input += chunk.batch.chunks.filter(c => c.segment === "semantic_input").map(c => c.payload_utf8).join("");
      if (chunk.batch.final_for_generation) {
        const grant = await call("executor.generation.start", { version: "automatic_build_executor_generation_start_request.v3",
          opaque_session_ref: next.opaque_session_ref, generation_input_ref: next.generation_input_ref,
          confirmed_through_ordinal: chunk.batch.last_ordinal });
        if (grant.kind !== "GENERATE" || !("stage" in grant.output_contract)) throw new Error("Expected semantic generation grant");
        expect(grant.output_contract.stage === "book_structure").toBe(phase === "book_structure");
        const candidate = phase === "local" ? localResponse(input) : structureResponse(input, phases);
        action = await call("executor.submit_candidate", { version: "automatic_build_executor_candidate_submit.v3",
          opaque_session_ref: grant.opaque_session_ref, candidate_sink_ref: grant.candidate_sink_ref, candidate });
        break;
      }
      next = { ...next, ack_through_ordinal: chunk.batch.last_ordinal };
    }
  }
  expect(action).toEqual({ kind: "DONE", status: "committed" });
}

it("publishes one grounded spine entry per source chapter through two real MCP workers and the live coordinator", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "argument-queue-e2e-"));
  const runRoot = path.join(root, "runs", "test-run");
  const registryRoot = path.join(root, "registry");
  const sourcePath = path.join(root, "energy.md");
  const source = "# Rest energy\n\nRest energy depends on the mass of the object.\n\n$$ E = m c^2 $$\n\n# Energy difference\n\nThe rest energy difference is proportional to the mass difference.\n";
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(sourcePath, source);
  const config = path.join(runRoot, "config.json");
  writeFileSync(config, JSON.stringify({ sourcePath, registryRoot, bookId: "energy", releaseRoot: root,
    runId: "test-run", runRoot, startedAt: Date.now(), availableSlots: 1, maxParallel: 1, budget: { maxGenerations: 40 } }));
  const done = serveArgumentBookRun(config);
  try {
    const ready = path.join(runRoot, "ready.json");
    await expect.poll(() => existsSync(ready)).toBe(true);
    const phases = new Set<string>();
    const local = await pollArgumentBookRun(runRoot, 1);
    expect(local.stage).toBe("local");
    await work(local.spawn[0].opaque_handoff_ref, registryRoot, "local", phases);
    const global = await pollArgumentBookRun(runRoot, 1);
    expect(global, global.error).toMatchObject({ stage: "book_structure", state: "running" });
    expect(global.spawn[0].opaque_handoff_ref).not.toBe(local.spawn[0].opaque_handoff_ref);
    await work(global.spawn[0].opaque_handoff_ref, registryRoot, "book_structure", phases);
    const result = await pollArgumentBookRun(runRoot, 0);
    expect(result, result.error).toMatchObject({ state: "completed", progress: { workerStarts: 2, retryDispatches: 0 } });
    expect(result.progress.accepted).toBe(result.progress.total);
    expect(result.progress.structureAccepted).toBe(result.progress.structureIssued);
    expect(result.progress.structureIssued).toBe(2);
    expect([...phases].sort()).toEqual(["chapter_batch", "theme_synthesis"]);
    const output = result.outputDir!;
    const json = (name: string) => JSON.parse(readFileSync(path.join(output, name), "utf8"));
    const actual = loadBookSource(path.join(output, "source.txt"));
    expect(actual.source).toBe(source);
    const base = ReadOnlyBaseZ.parse(json("base.json"));
    expect(base.lid_nodes).toEqual(actual.lidNodes);
    expect(base.graph_nodes.some(n => n.id === "concept:energy")).toBe(true);
    const structure = BookStructureSidecarZ.parse(json("book_structure.json"));
    const chapters = base.lid_nodes.filter(n => n.kind === "chapter");
    expect(chapters).toHaveLength(2);
    expect(structure.spine.map(c => c.lid)).toEqual(chapters.map(n => n.lid));
    expect(structure.spine[1].depends_on).toEqual([chapters[0].lid]);
    const excerpt = (lid: string) => {
      const { span } = base.lid_nodes.find(n => n.lid === lid)!;
      return actual.source.slice(span.start, span.end);
    };
    for (const chapter of structure.spine) expect(excerpt(chapter.summary.evidence_lids[0])).toBe(chapter.summary.text);
    const [formula] = FormulaSemanticsSidecarZ.parse(json("formula_semantics.json")).items;
    expect(excerpt(formula.formula_lid)).toContain("E = m c^2");
    expect(existsSync(path.join(output, ".build"))).toBe(false);
  } finally {
    if (existsSync(path.join(runRoot, "ready.json"))) await cancelArgumentBookRun(runRoot);
    await done;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("keeps concurrent book_structure workers alive across wave barriers without respawning", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "argument-queue-multi-"));
  const runRoot = path.join(root, "runs", "multi-run");
  const registryRoot = path.join(root, "registry");
  const sourcePath = path.join(root, "chapters.md");
  // 8 chapters > MAX_CHAPTER_BATCH_UNITS (6) => Wave 1 issues 2 chapter_batch tasks across 2 concurrent workers,
  // then seamlessly hands Wave 2's theme_synthesis task to the parked worker without respawning!
  const source = Array.from({ length: 8 }, (_, i) =>
    `# Chapter ${i + 1}\n\nMechanism ${i + 1} establishes invariant state ${i + 1}.\n`,
  ).join("\n");
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(sourcePath, source);
  const config = path.join(runRoot, "config.json");
  writeFileSync(config, JSON.stringify({
    sourcePath, registryRoot, bookId: "chapters", releaseRoot: root,
    runId: "multi-run", runRoot, startedAt: Date.now(), availableSlots: 2, maxParallel: 2, waveWaitTimeoutMs: 5_000,
  }));
  const done = serveArgumentBookRun(config);
  try {
    await expect.poll(() => existsSync(path.join(runRoot, "ready.json"))).toBe(true);
    const phases = new Set<string>();
    const local = await pollArgumentBookRun(runRoot, 2);
    await Promise.all(local.spawn.map(s => work(s.opaque_handoff_ref, registryRoot, "local", phases)));

    const global = await pollArgumentBookRun(runRoot, 2, local.spawn.map(s => s.opaque_handoff_ref));
    expect(global.stage).toBe("book_structure");
    expect(global.spawn).toHaveLength(2);
    // Both workers run concurrently: one parks across Wave 1 -> Wave 2 and executes theme_synthesis,
    // while the surplus worker cleanly exits once the final wave has no remaining tasks!
    await Promise.all(global.spawn.map(s => work(s.opaque_handoff_ref, registryRoot, "book_structure", phases)));

    const result = await pollArgumentBookRun(runRoot, 2, global.spawn.map(s => s.opaque_handoff_ref));
    expect(result.state).toBe("completed");
    expect(result.progress.structureIssued).toBe(3); // 2 chapter_batch + 1 theme_synthesis
    expect(result.progress.structureAccepted).toBe(3);
  } finally {
    if (existsSync(path.join(runRoot, "ready.json"))) await cancelArgumentBookRun(runRoot);
    await done;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("incrementally builds v2 from published v1 via live coordinator, dispatching only added/modified chapters and writing migration & provenance files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "argument-inc-e2e-"));
  const registryRoot = path.join(root, "registry");
  const v1RunRoot = path.join(root, "runs", "v1-run");
  const v2RunRoot = path.join(root, "runs", "v2-run");
  const v1SourcePath = path.join(root, "v1.md");
  const v2SourcePath = path.join(root, "v2.md");

  const chA = "# Chapter Alpha\n\nRest energy depends on the mass of the object.\n\n$$ E = m c^2 $$\n";
  const chB = "# Chapter Beta\n\nMomentum flux couples linearly with transport velocity.\n\n$$ p = m v $$\n";
  const v1Source = `${chA}\n${chB}`;
  mkdirSync(v1RunRoot, { recursive: true });
  writeFileSync(v1SourcePath, v1Source, "utf8");

  // 1. Build and publish v1 (`energy-v1`)
  const v1Config = path.join(v1RunRoot, "config.json");
  writeFileSync(
    v1Config,
    JSON.stringify({
      sourcePath: v1SourcePath,
      registryRoot,
      bookId: "energy-v1",
      releaseRoot: root,
      runId: "v1-run",
      runRoot: v1RunRoot,
      startedAt: Date.now(),
      availableSlots: 1,
      maxParallel: 1,
    }),
  );
  const v1Done = serveArgumentBookRun(v1Config);
  let v1OutputDir = "";
  try {
    await expect.poll(() => existsSync(path.join(v1RunRoot, "ready.json"))).toBe(true);
    const v1Phases = new Set<string>();
    const l1 = await pollArgumentBookRun(v1RunRoot, 1);
    await work(l1.spawn[0].opaque_handoff_ref, registryRoot, "local", v1Phases);
    const g1 = await pollArgumentBookRun(v1RunRoot, 1, [l1.spawn[0].opaque_handoff_ref]);
    await work(g1.spawn[0].opaque_handoff_ref, registryRoot, "book_structure", v1Phases);
    const r1 = await pollArgumentBookRun(v1RunRoot, 0, [g1.spawn[0].opaque_handoff_ref]);
    expect(r1.state).toBe("completed");
    v1OutputDir = r1.outputDir!;
  } finally {
    if (existsSync(path.join(v1RunRoot, "ready.json"))) await cancelArgumentBookRun(v1RunRoot);
    await v1Done;
  }

  const v1BaseBefore = readFileSync(path.join(v1OutputDir, "base.json"), "utf8");

  // 2. Construct v2: insert a new middle chapter (`Chapter New`) BEFORE Chapter Beta (shifting Chapter Beta's LIDs from 2.* to 3.*!)
  const chInserted = "# Chapter Inserted\n\nRelativistic dispersion combines momentum and rest energy.\n\n$$ E^2 = p^2 c^2 + m^2 c^4 $$\n";
  const v2Source = `${chA}\n${chInserted}\n${chB}`;
  mkdirSync(v2RunRoot, { recursive: true });
  writeFileSync(v2SourcePath, v2Source, "utf8");

  // Budget maxGenerations = 3 proves reused targets do NOT consume generation budget (1 local packet + 1 chapter_batch + 1 theme_synthesis = 3 dispatches total!)
  const v2Config = path.join(v2RunRoot, "config.json");
  writeFileSync(
    v2Config,
    JSON.stringify({
      sourcePath: v2SourcePath,
      registryRoot,
      bookId: "energy-v2",
      releaseRoot: root,
      fromReleaseDir: v1OutputDir,
      runId: "v2-run",
      runRoot: v2RunRoot,
      startedAt: Date.now(),
      availableSlots: 1,
      maxParallel: 1,
      budget: { maxGenerations: 3 },
    }),
  );

  const v2Done = serveArgumentBookRun(v2Config);
  try {
    await expect.poll(() => existsSync(path.join(v2RunRoot, "ready.json"))).toBe(true);
    const v2Phases = new Set<string>();
    const l2 = await pollArgumentBookRun(v2RunRoot, 1);
    expect(l2.stage).toBe("local");
    // Chapters Alpha & Beta (6 targets) already reused at startup!
    expect(l2.progress.reusedTargets).toBe(6);
    await work(l2.spawn[0].opaque_handoff_ref, registryRoot, "local", v2Phases);

    const g2 = await pollArgumentBookRun(v2RunRoot, 1, [l2.spawn[0].opaque_handoff_ref]);
    expect(g2.stage).toBe("book_structure");
    expect(g2.progress.reusedStructureUnits).toBe(2);
    await work(g2.spawn[0].opaque_handoff_ref, registryRoot, "book_structure", v2Phases);

    const r2 = await pollArgumentBookRun(v2RunRoot, 0, [g2.spawn[0].opaque_handoff_ref]);
    expect(r2, r2.error).toMatchObject({
      state: "completed",
      progress: {
        reusedTargets: 6,
        generatedTargets: 3,
        reusedStructureUnits: 2,
        packetDispatches: 3, // 1 local packet for Chapter Inserted + 1 chapter_batch for Chapter Inserted + 1 theme_synthesis!
        structureIssued: 2,
        structureAccepted: 2,
      },
    });

    const v2Out = r2.outputDir!;
    const migration = LidMigrationMapV1Z.parse(
      JSON.parse(readFileSync(path.join(v2Out, "lid_migration_map.json"), "utf8")),
    );
    expect(migration.previous_book_id).toBe("energy-v1");
    expect(migration.current_book_id).toBe("energy-v2");
    expect(migration.old_to_new["2"]?.status).toBe("unchanged");
    expect(migration.old_to_new["2"]?.new_lid).toBe("3");

    const prov = IncrementalProvenanceV1Z.parse(
      JSON.parse(readFileSync(path.join(v2Out, "incremental_provenance.json"), "utf8")),
    );
    expect(prov.book_id).toBe("energy-v2");
    expect(Object.keys(prov.pass1_windows)).toHaveLength(3);

    const v2Structure = BookStructureSidecarZ.parse(
      JSON.parse(readFileSync(path.join(v2Out, "book_structure.json"), "utf8")),
    );
    expect(v2Structure.spine.map(s => s.lid)).toEqual(["1", "2", "3"]);

    // v1 release directory remained 100% untouched
    expect(readFileSync(path.join(v1OutputDir, "base.json"), "utf8")).toBe(v1BaseBefore);
  } finally {
    if (existsSync(path.join(v2RunRoot, "ready.json"))) await cancelArgumentBookRun(v2RunRoot);
    await v2Done;
    rmSync(root, { recursive: true, force: true });
  }
}, 40_000);
