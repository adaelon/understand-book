import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { serveArgumentBookRun, pollArgumentBookRun, cancelArgumentBookRun } from "../../../skills/build/argument-book-run";
import { createBuildExecutorMcpSession } from "../../../skills/build/build-executor-mcp";
import { BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3 } from "../src/build-executor-connection-capability";
import type { AutomaticBuildExecutorSessionResponseV3 } from "../src/automatic-build-executor-session";
import type { BookStructureFragmentInputV1 } from "../src/book-structure";
import type { BookStructureReferenceScope } from "../src/book-structure-evidence";
import type { structureChapterInput, StructureOutlineInput } from "../src/book-structure-planning";
import type { structureThemePlanningInput, structureThemeInput } from "../src/book-structure-themes";
import type { StructureStopCandidate } from "../src/book-structure-candidates";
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
  // Unindented JSON follows the role instructions. Large plan inputs can be compact.
  const start = Math.max(text.lastIndexOf("\n{\n"), text.lastIndexOf('\n{"phase":'));
  const packet = JSON.parse(text.slice(start + 1));
  phases.add(packet.phase ?? "discovery");
  switch (packet.phase) {
    case undefined: {
      const fragment = packet as BookStructureFragmentInputV1 & { reference_scope: BookStructureReferenceScope };
      const unit = fragment.parent_unit_lid;
      const evidence = fragment.reference_scope.evidence_by_unit[unit];
      const lid = evidence[0];
      const reason = { text: fragment.excerpts.find(e => e.lid === lid)!.text, evidence_lids: [lid] };
      return { version: "book_structure_fragment_observation.v1", parent_unit_lid: unit,
        summary_fragments: [reason], candidate_key_stops: [{ id: "energy", lid, type: "claim", meaning: reason.text, conditions: [], reason }],
        role_hints: ["foundation"], dependency_hints: [], evidence_lids: [lid] };
    }
    case "outline": {
      const outline = packet.input as StructureOutlineInput;
      return { chapters: outline.chapters.map(c => ({ unit_lid: c.unit_lid, question: c.overview, progression: c.overview })), themes: [] };
    }
    case "chapter": {
      const chapter = packet.input as ReturnType<typeof structureChapterInput>;
      if (!chapter.inspected.length) return { kind: "inspect", refs: [chapter.index.items[0].ref] };
      const stop = chapter.inspected[0];
      return { kind: "select", selection: { unit_lid: chapter.unit_lid, role: "foundation",
        summary: stop.reason, accepted_stop_refs: [stop.ref], macro_stop_refs: [stop.ref] } };
    }
    case "plan": {
      const plan = packet.input as ReturnType<typeof structureThemePlanningInput>;
      return { themes: [{ ref: "theme:energy", question: "How does mass determine rest energy?",
        distinction: "Energy and a change in mass", unit_lids: plan.chapters.map(c => c.unit_lid),
        member_refs: plan.candidate_index.map(c => c.ref) }] };
    }
    case "theme": {
      const theme = packet.input as ReturnType<typeof structureThemeInput>;
      if (!theme.inspected.length) return { kind: "inspect", refs: theme.theme.member_refs };
      const stops = theme.inspected.map(s => s.material as StructureStopCandidate);
      return { kind: "resolve", result: { ref: theme.theme.ref, name: "Mass and energy",
        summary: { text: "Both chapters use rest energy to relate mass to energy.", evidence_lids: stops.flatMap(s => s.evidence_lids) },
        stages: stops.map(s => ({ unit_lid: s.unit_lid, development: s.reason, member_refs: [s.ref] })),
        dependencies: [{ unit_lid: stops[1].unit_lid, depends_on: stops[0].unit_lid,
          prerequisite: stops[0].reason, application: stops[1].reason, rationale: "The second chapter applies the first relation." }] } };
    }
    case "reconcile": return { edits: [], merges: [], unresolved: [] };
    default: throw new Error(`Unexpected stage ${packet.phase}`);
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
  while (action.kind === "DELIVER_INPUT") {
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
    expect([...phases].sort()).toEqual(["chapter", "discovery", "outline", "plan", "reconcile", "theme"]);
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
