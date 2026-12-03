import { expect, it, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { structureProductionFixture, structureProductionResponse } from "./helpers/book-structure-production";
import { BOOK_STRUCTURE_EXECUTION_PROMPTS_V2, createBookStructureExecutionContractsV2, routeBookStructureUnitWorkUnitsV2,
  type BookStructureUnitSource, type BookStructureFragmentInputV1 } from "../src/book-structure";
import { STRUCTURE_DISCOVERY_PROMPT, structureDiscoverySources } from "../src/book-structure-discovery";
import { freezeBookStructureGenerationTask, writeBookStructureGenerationCandidate } from "../src/book-structure-generation";
import { collectStructureCandidates } from "../src/book-structure-candidates";
import { bookStructureReferenceScope } from "../src/book-structure-evidence";
import { resolveContentProfile } from "../src/content-profile";
import type { LidNode } from "../src/generated/LidNode";
import { buildAutomaticBuildSnapshot, readAutomaticBuildTaskStage, resolveAutomaticBuildTarget } from "../src/build-orchestrator";
import { freezeAutomaticBuildStagePolicySet } from "../src/automatic-build-policy-generation";
import { freezePass1ShadowTask } from "../src/pass1-reduction";
import { writePass1ProductionTaskArtifact } from "./helpers/model-input-routability-fixture";
import { freezeProfileSidecarSemanticFastPathTask, writeProfileSidecarSemanticFastPathCandidate } from "../src/profile-sidecar-reduction";
import { runAutomaticBuildCloseStage, automaticBuildNext, automaticBuildPlan } from "../../../skills/build/automatic-build";
import { automaticBuildCandidateCorrection, automaticBuildFailureDiagnosticFromWriterError } from "../src/extractor-contract";
import { confirmedStandardBuildPlan } from "./helpers/confirmed-build-plan";
import { nextAutomaticBuildExecutorInput, openAutomaticBuildExecutorSessionV3, startAutomaticBuildExecutorGeneration } from "../src/automatic-build-executor-session";

it("covers every complete leaf exactly once, splitting long natural sections without crossing their boundaries", () => {
  const excerpts = Array.from({ length: 25 }, (_, i) => ({ lid: `1.${i < 20 ? 1 : 2}.${i + 1}`, text: `Mechanism ${i}. ` + "condition and consequence ".repeat(80) + "END" }));
  let canonical = "";
  const nodes: LidNode[] = excerpts.map(e => {
    const start = canonical.length; canonical += e.text + "\n";
    return { lid: e.lid, path: e.lid.split(".").map(Number), kind: "paragraph", span: { start, end: canonical.length - 1 }, children: [] };
  });
  const source: BookStructureUnitSource = { job_id: "unit:1", unit_lid: "1", unit_kind: "chapter", title_path: [],
    leaf_lids: excerpts.map(e => e.lid), excerpts: excerpts.map(e => ({ ...e, text: e.text.slice(0, 1200) })),
    graph_nodes: [], graph_edges: [], discourse_items: [], formula_semantics: [], pass2_edges: [] };
  const full = structureDiscoverySources([source], nodes, canonical)[0];
  expect(full.excerpts).toEqual(excerpts);
  const result = routeBookStructureUnitWorkUnitsV2({ source: full, lid_nodes: nodes,
    target: { version: "build_target_ref.v2", workspace_dir: "C:/test", book_id: "test", profile_id: "technical_learning", input_fingerprint: "a".repeat(64) },
    source_fingerprint: "a".repeat(64), contracts: createBookStructureExecutionContractsV2({ profile: resolveContentProfile("technical_learning"), quality_profile: "full",
      prompts: { ...BOOK_STRUCTURE_EXECUTION_PROMPTS_V2, fragment: STRUCTURE_DISCOVERY_PROMPT } }),
    discovery: { outline: { chapters: [], themes: [] }, section_by_leaf: Object.fromEntries(excerpts.map(e => [e.lid, { lid: e.lid.split(".").slice(0, 2).join("."), title: "Natural section" }])) } });
  expect(result.status).toBe("ready"); if (result.status !== "ready") throw Error(JSON.stringify(result));
  expect(result.mode).toBe("fragmented"); expect(result.work_units.length).toBeGreaterThan(2);
  expect(result.coverage).toMatchObject({ covered_leaf_count: 25, expected_leaf_count: 25, gap_count: 0, core_overlap_count: 0 });
  expect(result.coverage.core_ranges.flatMap(r => r.leaf_lids)).toEqual(source.leaf_lids);
  for (const work of result.work_units) {
    const p = work.input as BookStructureFragmentInputV1;
    expect(p.core_leaf_lids.every(lid => lid.startsWith(p.discovery!.section_lid + "."))).toBe(true);
    expect(p.excerpts.every(e => e.text.endsWith("END"))).toBe(true);
  }
});

it("starts with source outline, persists distinct same-LID candidates and rejects heading evidence", () => {
  const f = structureProductionFixture(1);
  const tasks = () => f.get().pending_tasks.map(id => { const g = f.get().generation_tasks![id]; if (g.kind !== "book_structure") throw Error("structure"); return g.task; });
  expect(tasks().map(t => t.descriptor.kind)).toEqual(["structure_outline"]);
  const outline = tasks()[0];
  expect("phase" in outline.input && outline.input.phase === "outline" && outline.input.context.chapters[0].overview.text).toContain("Ownership mechanism");
  f.submit(outline);
  const task = tasks()[0];
  expect(task.descriptor.kind).toBe("structure_fragment");
  const candidate = structureProductionResponse(task) as any;
  const evidence = bookStructureReferenceScope(task.input).evidence_by_unit[task.parent_unit_lid];
  candidate.candidate_key_stops[1].lid = evidence[0];
  candidate.candidate_key_stops[1].reason.evidence_lids = [evidence[0]];
  candidate.candidate_key_stops[1].meaning = "Different mechanism with a separate condition";
  candidate.candidate_key_stops[1].conditions = ["A transfer is in progress"];
  const bad = structuredClone(candidate); bad.candidate_key_stops[0].reason.evidence_lids = [`${task.parent_unit_lid}.1`];
  expect(() => f.submit(task, bad)).toThrow(/evidence/);
  f.submit(task, candidate);
  const next = tasks()[0]; if (!("phase" in next.input) || next.input.phase !== "chapter") throw Error("chapter expected");
  const catalog = next.input.context.catalog;
  expect(catalog.candidates).toHaveLength(2);
  expect(new Set(catalog.candidates.map(c => c.lid)).size).toBe(1);
  expect(new Set(catalog.candidates.map(c => c.ref)).size).toBe(2);
  expect(catalog.candidates[1].conditions).toEqual(["A transfer is in progress"]);
  const contribution = { contribution_ref: task.descriptor.work_unit_id, unit_lid: task.parent_unit_lid,
    stops: candidate.candidate_key_stops, reference_scope: bookStructureReferenceScope(task.input) };
  expect(collectStructureCandidates([contribution, contribution])).toEqual(catalog);
  expect(f.get().work_units!.some(w => w.kind === "structure_reduce" || w.kind === "structure_unit")).toBe(false);
  expect(f.get().book_structure_progress?.discovery).toMatchObject({ fragments: { done: 1, total: 1 }, core_leaves: { done: 3, total: 3 }, candidates: 2 });
  expect(readFileSync(new URL("../../../agents/book-structure-discovery-extractor.md", import.meta.url), "utf8")).toBe(STRUCTURE_DISCOVERY_PROMPT);
}, 120000);

it("registers auxiliary discovery contributors with their delivered evidence rather than their source position", () => {
  const f = structureProductionFixture(1);
  // Shared concepts are positioned at the heading but deliver the supporting
  // body excerpt. Enough concepts force the supported auxiliary-shard route.
  f.write("base.json", { graph_edges: [], graph_nodes: Array.from({ length: 180 }, (_, i) => ({
    id: `concept:shared-${i}`, type: "concept", name: "A local ownership concept ".repeat(40),
    occurrences: ["1.1", "1.2"], source_lid: null,
  })) });
  const outline = Object.values(f.get().generation_tasks!).find(g => g.kind === "book_structure"
    && g.task.descriptor.kind === "structure_outline");
  if (!outline || outline.kind !== "book_structure") throw Error("outline expected");
  f.submit(outline.task);
  const discovery = f.get();
  const tasks = discovery.pending_tasks.map(id => discovery.generation_tasks![id])
    .filter(g => g.kind === "book_structure" && g.task.output_role === "unit_observation");
  const auxiliary = tasks.filter(g => g.kind === "book_structure" && "shard_kind" in g.task.input
    && g.task.input.shard_kind !== "leaf_core");
  expect(auxiliary.length).toBeGreaterThan(0);
  expect(auxiliary.some(g => g.kind === "book_structure" && !g.task.descriptor.evidence_lids.includes("1.1"))).toBe(true);
  for (const generation of tasks) {
    if (generation.kind === "book_structure") f.submit(generation.task);
  }
  const accepted = f.get();
  const descriptors = new Map(accepted.work_units!.map(d => [d.work_unit_id, d]));
  for (const contributor of accepted.quality_routing!.public_contributors) {
    expect(contributor.parent_lids.length).toBeGreaterThan(0);
    expect(contributor.parent_lids.every(lid => descriptors.get(contributor.work_unit_id)!.evidence_lids.includes(lid))).toBe(true);
  }
  expect(accepted.quality_routing!.book_structure_coverage![0]).toMatchObject({
    expected_leaf_count: 3, covered_leaf_count: 3, gap_count: 0, core_overlap_count: 0,
  });
}, 120000);

it("identifies missing and unexpected observation fields in the next-generation correction", () => {
  const f = structureProductionFixture(1);
  const outline = Object.values(f.get().generation_tasks!)[0];
  if (outline.kind !== "book_structure") throw Error("outline");
  f.submit(outline.task);
  const generation = Object.values(f.get().generation_tasks!).find(g => g.kind === "book_structure"
    && g.task.descriptor.kind === "structure_fragment");
  if (!generation || generation.kind !== "book_structure") throw Error("fragment");
  const candidate = structureProductionResponse(generation.task) as any;
  const invalid = structuredClone(candidate);
  delete invalid.evidence_lids;
  invalid.notes = "extra field";
  let error: unknown;
  try { f.submit(generation.task, invalid); } catch (caught) { error = caught; }
  const diagnostic = automaticBuildFailureDiagnosticFromWriterError(error, { writer_started: true });
  const correction = automaticBuildCandidateCorrection(diagnostic);
  expect(correction).toMatchObject({ code: "schema_invalid", json_pointer: "/" });
  expect(correction!.expected).toContain("missing: evidence_lids");
  expect(correction!.expected).toContain("unexpected: notes");
  expect(() => f.submit(generation.task, candidate)).not.toThrow();
}, 120000);

it("points invalid role values at their role_hints array item", () => {
  const f = structureProductionFixture(1);
  const outline = Object.values(f.get().generation_tasks!)[0];
  if (outline.kind !== "book_structure") throw Error("outline");
  f.submit(outline.task);
  const generation = Object.values(f.get().generation_tasks!).find(g => g.kind === "book_structure"
    && g.task.descriptor.kind === "structure_fragment");
  if (!generation || generation.kind !== "book_structure") throw Error("fragment");
  const candidate = structureProductionResponse(generation.task) as any;
  candidate.role_hints = ["foundation", "overview"];
  let error: unknown;
  try { f.submit(generation.task, candidate); } catch (caught) { error = caught; }
  const diagnostic = automaticBuildFailureDiagnosticFromWriterError(error, { writer_started: true });
  expect(automaticBuildCandidateCorrection(diagnostic)).toEqual({ code: "schema_invalid",
    json_pointer: "/role_hints/1", expected: "setup | foundation | method | application | case | synthesis" });
}, 120000);

it("focused discovery keeps the whole source outline and exactly the same chapter delivery", () => {
  const f = structureProductionFixture(2), first = Object.values(f.get().generation_tasks!)[0];
  if (first.kind !== "book_structure") throw Error("outline");
  f.submit(first.task);
  const full = f.get(), work = Object.values(full.generation_tasks!).find(g => g.kind === "book_structure" && g.task.parent_unit_lid === "1")!;
  if (work.kind !== "book_structure") throw Error("discovery");
  const focused = readAutomaticBuildTaskStage(f.target, { stage: "book_structure", work_unit_id: work.task.descriptor.work_unit_id, parent_lid: "1" }, "full")!;
  expect(focused.generation_tasks![work.task.descriptor.work_unit_id]).toEqual(work);
  expect(Object.values(focused.generation_tasks!).some(g => g.kind === "book_structure" && g.task.parent_unit_lid === "2")).toBe(false);
  const outline = Object.values(focused.generation_tasks!).find(g => g.kind === "book_structure" && g.task.descriptor.kind === "structure_outline")!;
  if (outline.kind !== "book_structure" || !("phase" in outline.task.input) || outline.task.input.phase !== "outline") throw Error("outline");
  expect(outline.task.input.context.chapters).toHaveLength(2);
}, 120000);

it("accepts an empty heading-only core even when a graph edge delivers body context, while body cores still require an overview", () => {
  const f = structureProductionFixture(1, undefined, "# Chapter\n\n## Container\n\n### Mechanism\n\nOwnership has an explicit transfer cost.\n");
  const tasks = () => Object.values(f.get().generation_tasks!).flatMap(g => g.kind === "book_structure"
    && g.task.descriptor.kind === "structure_fragment" ? [g.task] : []);
  const outline = Object.values(f.get().generation_tasks!)[0];
  if (outline.kind !== "book_structure") throw Error("outline");
  f.submit(outline.task);
  const excerpts = tasks().flatMap(t => "excerpts" in t.input ? t.input.excerpts : []);
  const heading = excerpts.find(e => e.text.trim() === "## Container")!;
  const body = excerpts.find(e => e.text.startsWith("Ownership"))!;
  expect(heading).toBeDefined(); expect(body).toBeDefined();
  f.write("base.json", { graph_nodes: [
    { id: "concept:container", type: "concept", name: "Container", occurrences: [heading.lid], source_lid: null },
    { id: "claim:cost", type: "claim", name: "Transfer cost", occurrences: [], source_lid: body.lid },
  ], graph_edges: [{ source: "claim:cost", target: "concept:container", type: "defines", direction: "directed", scope: "local", weight: 1 }] });
  const headingTask = tasks().find(t => "core_leaf_lids" in t.input && t.input.core_leaf_lids.length === 1
    && t.input.core_leaf_lids[0] === heading.lid)!;
  expect(bookStructureReferenceScope(headingTask.input).evidence_by_unit[headingTask.parent_unit_lid]).toContain(body.lid);
  const empty = { version: "book_structure_fragment_observation.v1", parent_unit_lid: headingTask.parent_unit_lid,
    summary_fragments: [], candidate_key_stops: [], role_hints: [], dependency_hints: [], evidence_lids: [] };
  expect(() => f.submit(headingTask, empty)).not.toThrow();
  const bodyTask = tasks().find(t => "core_leaf_lids" in t.input && t.input.core_leaf_lids.includes(body.lid))!;
  let bodyError: unknown;
  try { f.submit(bodyTask, empty); } catch (error) { bodyError = error; }
  expect(bodyError).toBeDefined();
  const diagnostic = automaticBuildFailureDiagnosticFromWriterError(bodyError, { writer_started: true });
  expect(diagnostic).toMatchObject({ category: "schema", code: "schema_invalid", phase: "artifact_writer",
    json_pointer: "/summary_fragments" });
  expect(automaticBuildCandidateCorrection(diagnostic)).toEqual({ code: "schema_invalid",
    json_pointer: "/summary_fragments", expected: "discovery body needs a grounded overview: at least one summary fragment with text and evidence_lids from this core" });
}, 120000);

it("accepts empty or cited summary_fragments on EPUB plain-text heading-only cores without changing input_hash, while enforcing body overviews", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ub-bs-epub-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, ".understand-book", "epub-book");
  mkdirSync(workspaceDir, { recursive: true });
  const sourceTxtPath = path.join(workspaceDir, "source.txt");
  const p1 = "食用方法";
  const p2Heading = "背景说明";
  const p2Body = "本仓库包含一些 latex 公式，查看文档最简便的方法是访问网页版。";
  const p3 = "6.10 双向循环神经网络";
  const canonical = `${p1}\n\n${p2Heading}\n\n${p2Body}\n\n${p3}\n`;
  const s1 = 0, e1 = p1.length;
  const s2h = e1 + 2, e2h = s2h + p2Heading.length;
  const s2b = e2h + 2, e2b = s2b + p2Body.length;
  const s3 = e2b + 2, e3 = s3 + p3.length;
  writeFileSync(sourceTxtPath, canonical, "utf8");
  writeFileSync(path.join(workspaceDir, "source_manifest.json"), JSON.stringify({
    book_id: "epub-book",
    canonical_source: {
      kind: "epub", path: "book.epub", snapshot_path: "source.epub",
      truth_file: "source.txt", participates_in_lid: true, citation_anchor: "lid",
    },
    attachments: [],
  }));
  writeFileSync(path.join(workspaceDir, "profile_metadata.json"), JSON.stringify({
    header: {
      book_id: "epub-book", book_version: "v1", profile_id: "technical_learning",
      profile_version: "technical_learning_v0", core_schema_version: "core_v0", generated_at: "1970-01-01T00:00:00.000Z",
    },
  }));
  const lidNodes: LidNode[] = [
    { lid: "1", path: [1], kind: "chapter", span: { start: s1, end: e2b }, children: ["1.1", "1.2"] },
    { lid: "1.1", path: [1, 1], kind: "section", span: { start: s1, end: e1 }, children: ["1.1.1"] },
    { lid: "1.1.1", path: [1, 1, 1], kind: "paragraph", span: { start: s1, end: e1 }, children: [] },
    { lid: "1.2", path: [1, 2], kind: "section", span: { start: s2h, end: e2b }, children: ["1.2.1", "1.2.2"] },
    { lid: "1.2.1", path: [1, 2, 1], kind: "paragraph", span: { start: s2h, end: e2h }, children: [] },
    { lid: "1.2.2", path: [1, 2, 2], kind: "paragraph", span: { start: s2b, end: e2b }, children: [] },
    { lid: "2", path: [2], kind: "chapter", span: { start: s3, end: e3 }, children: ["2.1"] },
    { lid: "2.1", path: [2, 1], kind: "paragraph", span: { start: s3, end: e3 }, children: [] },
  ];
  writeFileSync(path.join(workspaceDir, "base.json"), JSON.stringify({
    book_id: "epub-book", lid_nodes: lidNodes, graph_nodes: [], graph_edges: [],
  }));
  const header = { book_id: "epub-book", profile_id: "technical_learning" };
  writeFileSync(path.join(workspaceDir, "discourse_index.json"), JSON.stringify({ header, items: [] }));
  writeFileSync(path.join(workspaceDir, "formula_semantics.json"), JSON.stringify({ header, items: [] }));

  const target = resolveAutomaticBuildTarget(workspaceDir, root);
  for (const prerequisite of ["pass1", "profile_sidecar"] as const) {
    for (let round = 0; round < 8; round++) {
      const state = buildAutomaticBuildSnapshot(target).stages.find(item => item.stage === prerequisite)!;
      if (!state.pending_tasks.length) break;
      freezeAutomaticBuildStagePolicySet(target, state.policy_set!);
      for (const id of state.pending_tasks) {
        const generation = state.generation_tasks![id];
        if (generation.kind === "pass1") {
          freezePass1ShadowTask(target, generation.task);
          writePass1ProductionTaskArtifact({ target, policy_generation_id: generation.task.policy_generation_id, work_unit_id: id, marker: "EPUB claim" });
        } else if (generation.kind === "profile_sidecar_fast_path") {
          freezeProfileSidecarSemanticFastPathTask(target, generation.task);
          writeProfileSidecarSemanticFastPathCandidate({
            target, source: canonical, task: generation.task,
            candidate: { discourse_items: [{ lid: generation.task.packet.visible_lids[0], mode: "informative", relations: [] }] },
            provenance: { executor: "epub-fixture", attempt: 1, generated_at: "2026-10-01T00:00:00.000Z" },
          });
        } else throw new Error("unexpected prerequisite task");
      }
    }
    expect(runAutomaticBuildCloseStage(workspaceDir, root, prerequisite, { quality_profile: "full" })).toMatchObject({ status: "closed" });
  }

  const getStage = () => buildAutomaticBuildSnapshot(target).stages.find(s => s.stage === "book_structure")!;
  freezeAutomaticBuildStagePolicySet(target, getStage().policy_set!);
  const outlineGen = Object.values(getStage().generation_tasks!)[0];
  if (outlineGen.kind !== "book_structure") throw new Error("expected outline");
  freezeBookStructureGenerationTask(target, outlineGen.task);
  writeBookStructureGenerationCandidate({
    target, task: outlineGen.task, candidate: structureProductionResponse(outlineGen.task),
    provenance: { executor: "epub-fixture", attempt: 1, generated_at: "2026-10-01T00:00:01.000Z" },
  });

  const fragments = Object.values(getStage().generation_tasks!).flatMap(g =>
    g.kind === "book_structure" && g.task.descriptor.kind === "structure_fragment" ? [g.task] : []);
  const epubHeadingTask = fragments.find(t => "core_leaf_lids" in t.input && t.input.core_leaf_lids.includes("1.1.1"))!;
  const epubBodyTask = fragments.find(t => "core_leaf_lids" in t.input && t.input.core_leaf_lids.includes("1.2.2"))!;
  const epubHeadingChapterTask = fragments.find(t => "core_leaf_lids" in t.input && t.input.core_leaf_lids.includes("2.1"))!;
  expect(bookStructureReferenceScope(epubHeadingTask.input).evidence_by_unit["1"]).toContain("1.1.1");

  freezeBookStructureGenerationTask(target, epubHeadingTask);
  expect(() => writeBookStructureGenerationCandidate({
    target, task: epubHeadingTask,
    candidate: {
      version: "book_structure_fragment_observation.v1", parent_unit_lid: "1",
      summary_fragments: [], candidate_key_stops: [], role_hints: [], dependency_hints: [], evidence_lids: [],
    },
    provenance: { executor: "epub-heading-empty", attempt: 1, generated_at: "2026-12-02T08:00:00.000Z" },
  })).not.toThrow();

  freezeBookStructureGenerationTask(target, epubHeadingChapterTask);
  expect(() => writeBookStructureGenerationCandidate({
    target, task: epubHeadingChapterTask,
    candidate: {
      version: "book_structure_fragment_observation.v1", parent_unit_lid: "2",
      summary_fragments: [{ text: "本章标题页。", evidence_lids: ["2.1"] }],
      candidate_key_stops: [], role_hints: ["setup"], dependency_hints: [], evidence_lids: ["2.1"],
    },
    provenance: { executor: "epub-heading-cited", attempt: 1, generated_at: "2026-12-02T08:00:01.000Z" },
  })).not.toThrow();

  freezeBookStructureGenerationTask(target, epubBodyTask);
  expect(() => writeBookStructureGenerationCandidate({
    target, task: epubBodyTask,
    candidate: {
      version: "book_structure_fragment_observation.v1", parent_unit_lid: "1",
      summary_fragments: [], candidate_key_stops: [], role_hints: [], dependency_hints: [], evidence_lids: [],
    },
    provenance: { executor: "epub-body-empty", attempt: 1, generated_at: "2026-12-02T08:00:02.000Z" },
  })).toThrow(/discovery body needs a grounded overview/);
}, 120000);

it("surfaces explicit version requirement in executor V3 output_contract for structure_fragment without altering prompt_sha256", () => {
  expect(createHash("sha256").update(STRUCTURE_DISCOVERY_PROMPT, "utf8").digest("hex"))
    .toBe("e095216021f2a48716fd105ec618f6b2732916813b8d21c5cb870e6c7d95f139");

  const registryRoot = mkdtempSync(path.join(tmpdir(), "ub-bs-contract-"));
  const priorRegistry = process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT;
  process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT = registryRoot;
  try {
    const f = structureProductionFixture(1);
    const outline = Object.values(f.get().generation_tasks!)[0];
    if (outline.kind !== "book_structure") throw Error("outline");
    f.submit(outline.task);

    const buildPlan = confirmedStandardBuildPlan(f.source, f.root);
    const plan = automaticBuildPlan(f.source, f.root, {
      requested_workers: 1, available_agent_slots: 1, build_plan: buildPlan,
    });
    const next = automaticBuildNext(f.source, f.root, 1, {
      now: "2026-12-02T08:00:00.000Z",
      accepted_plan_digest: plan.preflight!.descriptor_plan_digest,
      available_agent_slots: 1,
      executor_dispatches: true,
      build_plan: buildPlan,
    });
    if (!("dispatches" in next.action) || !next.action.dispatches?.length) {
      throw new Error("expected structure_fragment dispatch");
    }
    let session = openAutomaticBuildExecutorSessionV3(next.action.dispatches[0].opaque_handoff_ref, {
      now: "2026-12-02T08:00:01.000Z",
    });
    if (session.action.kind === "DELIVER_INPUT") {
      let batch = nextAutomaticBuildExecutorInput(session.action.next_request);
      while (batch.action.kind === "INPUT_BATCH" && !batch.action.batch.final_for_generation) {
        batch = nextAutomaticBuildExecutorInput({
          version: "automatic_build_executor_input_next_request.v4",
          opaque_session_ref: batch.action.batch.opaque_session_ref,
          generation_input_ref: batch.action.batch.generation_input_ref,
          ack_through_ordinal: batch.action.batch.last_ordinal,
        });
      }
      if (batch.action.kind !== "INPUT_BATCH") throw new Error("expected final INPUT_BATCH");
      session = startAutomaticBuildExecutorGeneration({
        version: "automatic_build_executor_generation_start_request.v3",
        opaque_session_ref: batch.action.batch.opaque_session_ref,
        generation_input_ref: batch.action.batch.generation_input_ref,
        confirmed_through_ordinal: batch.action.batch.last_ordinal,
      }, { now: "2026-12-02T08:00:02.000Z" });
    }
    expect(session.action.kind).toBe("GENERATE");
    if (session.action.kind !== "GENERATE") throw new Error("expected GENERATE");
    expect(session.action.output_contract).toMatchObject({
      version: "automatic_build_semantic_candidate_contract.v3",
      stage: "book_structure",
      work_unit_kind: "structure_fragment",
    });
    expect((session.action.output_contract as { candidate_schema_requirement?: string }).candidate_schema_requirement)
      .toContain('"version": "book_structure_fragment_observation.v1"');
  } finally {
    if (priorRegistry === undefined) delete process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT;
    else process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT = priorRegistry;
    rmSync(registryRoot, { recursive: true, force: true });
  }
}, 120000);
