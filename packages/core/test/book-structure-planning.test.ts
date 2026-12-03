import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { acceptStructureOutline, applyStructureOutlineThemeAction, applyStructureChapterAction, newStructureChapterWork, structureChapterInput, reviseStructureChapterWork, continueStructureChapterSelection,
  type StructureOutlineInput, type StructureChapterContext, type StructureChapterWork } from "../src/book-structure-planning";
import { collectStructureCandidates } from "../src/book-structure-candidates";
import { renderStructurePlanningInput } from "../src/model-input-renderer";
import { estimateTokens } from "../src/window";
import { createCandidateTransportContract, CODEX_EXECUTOR_TRANSPORT_PROFILE_V2 } from "../src/executor-transport";
import { acceptStructureOrganizationAction, fitStructureOrganizationExecution, requestStructureChapterSelectionContinuation, routeStructureOrganization, structureOrganizationContracts } from "../src/book-structure-organization";
import { CODEX_BUILD_EXECUTION_PROFILE_V1 } from "../src/build-execution-profile";
import { readBookStructureOrganizationState, writeIssuedBookStructureCandidate } from "../src/book-structure-generation";
import { createBookStructureExecutionContractsV2, BOOK_STRUCTURE_EXECUTION_PROMPTS_V2 } from "../src/book-structure";
import { resolveContentProfile } from "../src/content-profile";
import { ExtractorContractError, automaticBuildFailureDiagnosticFromWriterError, isAutomaticBuildCorrectableCandidateFailure } from "../src/extractor-contract";
// Also typechecks the real experiment entry point without executing it or calling a provider.
import { prepareChapterExperiment, chapterExperimentCli } from "../../../evals/book-structure/chapter";

const chapter = JSON.parse(readFileSync(new URL("../testdata/book-structure/chapter-8.input.json", import.meta.url), "utf8"));
function fixture(count = 9): { context: StructureChapterContext; outlineInput: StructureOutlineInput } {
  const scope = { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: { "10": chapter.chapter.card.evidence_lids } };
  const catalog = collectStructureCandidates([{ unit_lid: "10", contribution_ref: chapter.chapter.contribution_ref,
    stops: Array.from({ length: count }, (_, i) => ({ ...chapter.chapter.card.candidate_key_stops[i % 9], id: `candidate-${i}` })), reference_scope: scope }]);
  const summary = chapter.chapter.card.summary;
  const outlineInput: StructureOutlineInput = { version: "book_structure_outline_input.v1",
    chapters: [{ unit_lid: "10", title: chapter.chapter.title, overview: summary }], preface: [] };
  const outline = acceptStructureOutline({ chapters: [{ unit_lid: "10", question: summary, progression: summary }], themes: [] }, outlineInput);
  return { outlineInput, context: { catalog, outline, titles: { "10": chapter.chapter.title },
    excerpts: chapter.evidence.map((e: any) => ({ unit_lid: "10", lids: e.lids, text: e.text })) } };
}
describe("BSR2 outline and chapter selection", () => {
  it.each(["question", "progression"] as const)("reports the complete chapter batch path for missing %s evidence", field => {
    const { outlineInput, context } = fixture();
    const packet = { version: "book_structure_organization_input.v1" as const, phase: "outline_chapters" as const,
      context: outlineInput, body: { book: outlineInput, requested_unit_lids: ["10"] },
      reference_scope: { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: {} } };
    const candidate = { chapters: structuredClone(context.outline.chapters) };
    candidate.chapters[0][field].evidence_lids = [];
    let caught: unknown;
    try { acceptStructureOrganizationAction(packet, candidate); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ExtractorContractError);
    const diagnostic = automaticBuildFailureDiagnosticFromWriterError(caught, { writer_started: true });
    expect(diagnostic).toMatchObject({ code: "schema_invalid", phase: "artifact_writer",
      json_pointer: `/chapters/0/${field}/evidence_lids` });
    expect(diagnostic.expected).toContain("at least 1");
    candidate.chapters[0][field].evidence_lids = context.outline.chapters[0][field].evidence_lids;
    expect(acceptStructureOrganizationAction(packet, candidate).version).toBe("book_structure_action.v1");
  });
  it("retains provisional theme evidence across parts and rejects ungrounded member extensions", () => {
    const input: StructureOutlineInput = { version: "book_structure_outline_input.v1", preface: [],
      chapters: ["1", "2"].map(unit_lid => ({ unit_lid, title: unit_lid,
        overview: { text: "Grounded overview.", evidence_lids: [unit_lid + ".1"] } })) };
    const work = applyStructureOutlineThemeAction({ themes: [], complete: false }, { kind: "append", themes: [{
      question: { text: "How do the mechanisms develop?", evidence_lids: ["1.1"] }, unit_lids: ["1"],
    }] }, input);
    expect(() => applyStructureOutlineThemeAction(work, { kind: "extend", theme_index: 0,
      unit_lids: ["2"], evidence_lids: ["1.1"] }, input)).toThrow(/each member/);
    expect(() => applyStructureOutlineThemeAction(work, { kind: "extend", theme_index: 0,
      unit_lids: ["1"], evidence_lids: ["1.1"] }, input)).toThrow(/repeats/);
    expect(() => applyStructureOutlineThemeAction(work, { kind: "extend", theme_index: 1,
      unit_lids: ["2"], evidence_lids: ["2.1"] }, input)).toThrow(/unknown/);
    const extended = applyStructureOutlineThemeAction(work, { kind: "extend", theme_index: 0,
      unit_lids: ["2"], evidence_lids: ["2.1"] }, input);
    expect(work.themes[0].unit_lids).toEqual(["1"]);
    expect(extended.themes[0]).toEqual({ question: { text: "How do the mechanisms develop?", evidence_lids: ["1.1", "2.1"] }, unit_lids: ["1", "2"] });
    expect(applyStructureOutlineThemeAction(extended, { kind: "finish" }, input)).toEqual({ ...extended, complete: true });
  });
  it("classifies an overlong chapter note as a correctable candidate schema failure", () => {
    const { context } = fixture();
    const work = newStructureChapterWork("10");
    const packet = { version: "book_structure_organization_input.v1" as const, phase: "chapter" as const,
      work, context, body: structureChapterInput(work, context),
      reference_scope: { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: {} } };
    expect(acceptStructureOrganizationAction(packet, { kind: "browse", offset: 0, notes: "n".repeat(4000) }).version)
      .toBe("book_structure_action.v1");
    let caught: unknown;
    try { acceptStructureOrganizationAction(packet, { kind: "browse", offset: 0, notes: "n".repeat(4001) }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ExtractorContractError);
    const failure = automaticBuildFailureDiagnosticFromWriterError(caught, { writer_started: true });
    expect(failure).toMatchObject({ category: "schema", code: "schema_invalid", phase: "artifact_writer", json_pointer: "/notes" });
    expect(failure.expected).toContain("4000");
    expect(isAutomaticBuildCorrectableCandidateFailure(failure)).toBe(true);
    expect(work.notes).toBe("");
  });
  it("reports unseen chapter inspection refs as a correctable failure without granting evidence", () => {
    const { context } = fixture(25);
    const work = newStructureChapterWork("10"), original = structuredClone(work);
    const packet = { version: "book_structure_organization_input.v1" as const, phase: "chapter" as const,
      work, context, body: structureChapterInput(work, context),
      reference_scope: { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: {} } };
    for (const ref of [context.catalog.candidates[24].ref, "unknown-candidate-ref"]) {
      let caught: unknown;
      try { acceptStructureOrganizationAction(packet, { kind: "inspect", refs: [ref] }); }
      catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(ExtractorContractError);
      const failure = automaticBuildFailureDiagnosticFromWriterError(caught, { writer_started: true });
      expect(failure).toMatchObject({ category: "schema", code: "schema_invalid", phase: "artifact_writer", json_pointer: "/refs" });
      expect(failure.expected).toContain("exact");
      expect(failure.expected).toContain("seen_refs");
      expect(isAutomaticBuildCorrectableCandidateFailure(failure)).toBe(true);
      expect(work).toEqual(original);
    }
    const ref = context.catalog.candidates[0].ref;
    expect(acceptStructureOrganizationAction(packet, { kind: "inspect", refs: [ref] }).version).toBe("book_structure_action.v1");
    const next = applyStructureChapterAction(work, { kind: "inspect", refs: [ref] }, context);
    expect(next.inspecting).toEqual([ref]);
    expect(next.evidence_lids).toEqual([]);
    expect(structureChapterInput(next, context).inspected[0].ref).toBe(ref);
  });
  it("shrinks only an oversized chapter preview while retaining its complete browsing ledger", () => {
    const { context } = fixture(1024);
    context.candidate_index_page_size = 64; context.source_index_page_size = 64;
    context.catalog.candidates.forEach((c, i) => { c.ref = `unit:10:fragment:${String(i).padStart(4, "0")}#grounded-candidate-reference`; c.meaning = "候选机制的完整含义及其适用条件。".repeat(20); });
    let work = newStructureChapterWork("10");
    const refs = context.catalog.candidates.map(c => c.ref);
    work.offset = 960; work.seen_refs = refs.slice(0, 960); work.notes = "已浏览的候选机制及适用条件。".repeat(50);
    expect(estimateTokens(JSON.stringify(work.seen_refs))).toBeGreaterThan(10000);
    expect(estimateTokens(JSON.stringify(structureChapterInput(work, context)))).toBeGreaterThan(20000);
    const originalWork = structuredClone(work), originalContext = structuredClone(context);
    const contract = structureOrganizationContracts(createBookStructureExecutionContractsV2({
      profile: resolveContentProfile("technical_learning"), quality_profile: "full", prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
    }).stitch_fragment).structure_chapter;
    const fit = () => fitStructureOrganizationExecution({ contract, transport_profile: CODEX_EXECUTOR_TRANSPORT_PROFILE_V2,
      budget: { stage_body_limit_tokens: 20000, executor_context_floor_tokens: 32768, output_reserve_tokens: 3500,
        max_candidate_tokens: Math.min(3500, createCandidateTransportContract(CODEX_EXECUTOR_TRANSPORT_PROFILE_V2).candidate_value_max_estimated_tokens), safety_margin_tokens: 512 },
      packet: { version: "book_structure_organization_input.v1", phase: "chapter", work, context,
        body: structureChapterInput(work, context), reference_scope: { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: {} } } });
    const initial = fit();
    const fieldTokens = Object.fromEntries(Object.entries(initial.packet.body as Record<string, unknown>)
      .map(([key, value]) => [key, estimateTokens(JSON.stringify(value))]));
    expect(initial.evaluation.status, JSON.stringify(fieldTokens)).toBe("within_limit");
    const delivered = JSON.parse(initial.rendered).input;
    expect(delivered.index.items.length).toBeLessThan(64);
    expect(delivered.seen_refs).toEqual(originalWork.seen_refs);
    expect(context).toEqual(originalContext); expect(work).toEqual(originalWork);
    let pages = 0;
    while (work.seen_refs.length < refs.length) {
      if (++pages > 64) throw new Error("chapter browsing stopped advancing");
      const fitted = fit();
      expect(fitted.evaluation.status).toBe("within_limit");
      if (fitted.packet.phase !== "chapter") throw new Error("expected chapter packet");
      const page = JSON.parse(fitted.rendered).input.index;
      const expected = [...new Set([...work.seen_refs, ...page.items.map((c: { ref: string }) => c.ref)])];
      work = applyStructureChapterAction(work, { kind: "browse", offset: page.next_offset ?? work.offset }, fitted.packet.context);
      expect(work.seen_refs).toEqual(expected); expect(work.evidence_lids).toEqual([]);
    }
    expect(work.seen_refs).toEqual(refs);
    work.reading = [0]; context.excerpts[0].text = "超大原文内容".repeat(5000);
    const oversized = fit();
    expect(oversized.evaluation.status).toBe("blocked");
    expect(JSON.parse(oversized.rendered).input.excerpts[0].text).toBe(context.excerpts[0].text);
  });
  it("fits a chapter read by reducing the book outline to navigation outside the current chapter", () => {
    const { context } = fixture();
    context.candidate_index_page_size = 64;
    context.source_index_page_size = 64;
    const ownChapter = context.outline.chapters[0];
    const foreignChapters = Array.from({ length: 146 }, (_, i) => {
      const unit_lid = String(100 + i);
      const anchored = { text: "解释该章节怎样引入不同的适用条件。".repeat(5), evidence_lids: [unit_lid + ".1"] };
      context.titles[unit_lid] = `章节 ${i + 1}`;
      return { unit_lid, question: anchored, progression: anchored };
    });
    context.outline.chapters.push(...foreignChapters);
    const work = { ...newStructureChapterWork("10"), reading: [0] };
    context.excerpts[0].text = "保留原文中完整的判断过程。".repeat(400);
    const body = structureChapterInput(work, context);
    expect(estimateTokens(JSON.stringify(body))).toBeGreaterThan(20000);
    const fitted = fitStructureOrganizationExecution({
      contract: structureOrganizationContracts(createBookStructureExecutionContractsV2({
        profile: resolveContentProfile("technical_learning"), quality_profile: "full", prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
      }).stitch_fragment).structure_chapter,
      transport_profile: CODEX_EXECUTOR_TRANSPORT_PROFILE_V2,
      budget: { stage_body_limit_tokens: 20000, executor_context_floor_tokens: 32768, output_reserve_tokens: 3500,
        max_candidate_tokens: Math.min(3500, createCandidateTransportContract(CODEX_EXECUTOR_TRANSPORT_PROFILE_V2).candidate_value_max_estimated_tokens), safety_margin_tokens: 512 },
      packet: { version: "book_structure_organization_input.v1", phase: "chapter", work, context, body,
        reference_scope: { unit_lids: body.outline.map(c => c.unit_lid), dependency_target_lids: [], evidence_by_unit: {} } },
    });
    expect(fitted.evaluation.status).toBe("within_limit");
    const delivered = JSON.parse(fitted.rendered).input;
    expect(delivered.outline[0]).toEqual({ ...ownChapter, title: context.titles["10"] });
    expect(delivered.outline.slice(1)).toEqual(foreignChapters.map(c => ({ unit_lid: c.unit_lid, title: context.titles[c.unit_lid] })));
    expect(delivered.excerpts).toEqual(body.excerpts);
    expect(delivered.source_page).toEqual(body.source_page);
    expect(fitted.packet.phase).toBe("chapter");
    if (fitted.packet.phase !== "chapter") throw new Error("expected chapter packet");
    const next = applyStructureChapterAction(work, { kind: "browse", offset: 0 }, fitted.packet.context);
    expect(next.evidence_lids).toEqual(context.excerpts[0].lids);
  });
  it("keeps a long 114-stop/44-macro choice through bounded parts without enlarging its transport contract", () => {
    const { context } = fixture(114);
    context.catalog.candidates.forEach(c => c.ref += "-" + "long-reference-".repeat(6));
    let work = newStructureChapterWork("10");
    for (const offset of [24, 48, 72, 96, 0]) work = applyStructureChapterAction(work, { kind: "browse", offset }, context);
    const refs = context.catalog.candidates.map(c => c.ref), summary = context.catalog.candidates[0].reason;
    work = applyStructureChapterAction(work, { kind: "inspect", refs: [refs[0]] }, context);
    const selection = { unit_lid: "10", role: "application", summary, accepted_stop_refs: refs, macro_stop_refs: refs.slice(0, 44) };
    const cap = createCandidateTransportContract(CODEX_EXECUTOR_TRANSPORT_PROFILE_V2).candidate_value_max_estimated_tokens;
    expect(estimateTokens(JSON.stringify({ kind: "select", selection }))).toBeGreaterThan(cap);
    expect(() => applyStructureChapterAction(work, { kind: "select_stops", refs: [refs[0]] }, context)).toThrow(/bounded/);
    work = continueStructureChapterSelection(work, { id: "long-selection", unit_lid: "10", from_action_ordinal: 6, issue: "Keep the complete selection" });
    expect(() => applyStructureChapterAction(work, { kind: "select_stops", refs: ["other:chapter"] }, context)).toThrow(/seen/);
    for (let offset = 0; offset < refs.length; offset += 48) {
      const action = { kind: "select_stops", refs: refs.slice(offset, offset + 48) };
      expect(estimateTokens(JSON.stringify(action))).toBeLessThan(cap);
      work = applyStructureChapterAction(work, action, context);
      expect(work.result).toBeUndefined();
    }
    expect(() => applyStructureChapterAction(work, { kind: "select_stops", refs: [refs[0]] }, context)).toThrow(/duplicate/);
    context.candidate_index_page_size = 64;
    expect(structureChapterInput(work, context).index.items).toEqual([]);
    const browsing = applyStructureChapterAction(work, { kind: "browse", offset: 64 }, context);
    expect(structureChapterInput(browsing, context).index.items.map(c => c.ref)).toEqual(refs.slice(64));
    const inspected = applyStructureChapterAction(browsing, { kind: "inspect", refs: refs.slice(0, 1) }, context);
    expect(structureChapterInput(inspected, context).index.items).toEqual([]);
    expect(structureChapterInput(inspected, context).inspected[0].ref).toBe(refs[0]);
    const { accepted_stop_refs: _refs, ...finalSelection } = selection;
    const final = { kind: "select", selection: finalSelection };
    expect(estimateTokens(JSON.stringify(final))).toBeLessThan(cap);
    expect(() => applyStructureChapterAction(work, { kind: "select", selection: { ...finalSelection, macro_stop_refs: ["unknown"] } }, context)).toThrow(/subset/);
    expect(() => applyStructureChapterAction(work, { kind: "select", selection: { ...finalSelection, summary: { text: "Unsupported", evidence_lids: ["not-delivered"] } } }, context)).toThrow(/undelivered/);
    const result = applyStructureChapterAction(work, final, context).result!;
    expect(result.selection).toEqual(selection);
  });
  it("reopens an accepted chapter with its prior choice and ledgers, requiring delivery of new revision evidence", () => {
    const { context } = fixture();
    context.source_index_page_size = 64; context.candidate_index_page_size = 64;
    const [first, second] = context.catalog.candidates;
    let work = applyStructureChapterAction(newStructureChapterWork("10"), { kind: "inspect", refs: [first.ref], notes: "original notes" }, context);
    work = applyStructureChapterAction(work, { kind: "select", selection: { unit_lid: "10", role: "application", summary: first.reason,
      accepted_stop_refs: [first.ref], macro_stop_refs: [first.ref] } }, context);
    const original = structuredClone(work);
    const revised = reviseStructureChapterWork(work, { id: "source-omission", unit_lid: "10", issue: "Review the omitted mechanism", candidate_refs: [second.ref] }, [first.ref]);
    expect(revised.seen_refs).toEqual(work.seen_refs); expect(revised.evidence_lids).toEqual(work.evidence_lids);
    expect(revised.notes).toBe(""); expect(revised.inspecting).toEqual([]); expect(revised.result).toBeUndefined();
    expect(structureChapterInput(revised, context).revision?.previous_selection).toEqual(work.result!.selection);
    expect(structureChapterInput(revised, context).index.items).toEqual([]);
    const action = { kind: "select", selection: { ...work.result!.selection, summary: second.reason,
      accepted_stop_refs: [first.ref, second.ref], macro_stop_refs: [first.ref, second.ref] } };
    expect(() => applyStructureChapterAction(revised, action, context)).toThrow(/undelivered/);
    const inspected = applyStructureChapterAction(revised, { kind: "inspect", refs: [second.ref] }, context);
    const accepted = applyStructureChapterAction(inspected, action, context);
    expect(accepted.result!.selection).toEqual(action.selection);
    expect(accepted.revision!.previously_inspected_refs).toEqual([first.ref, second.ref]);
    expect(work).toEqual(original);
  });
  it("pages a full chapter source directory, retains global read indices and grants no browsing evidence", () => {
    const { context } = fixture(242);
    context.excerpts = [{ unit_lid: "9", lids: ["9.1"], text: "other chapter" },
      ...Array.from({ length: 900 }, (_, i) => ({ unit_lid: "10", lids: [`10.8.3.${i}`], text: `Source paragraph ${i}` }))];
    let work = newStructureChapterWork("10");
    const legacy = structureChapterInput(work, context);
    expect(legacy.source_index).toHaveLength(900);
    context.source_index_page_size = 64;
    context.candidate_index_page_size = 64;
    const first = structureChapterInput(work, context);
    expect(first.index.items).toHaveLength(64);
    expect(first.index.next_offset).toBe(64);
    expect(first.source_index).toHaveLength(64);
    expect(first.source_index[0].index).toBe(1);
    expect(first.source_page).toEqual({ offset: 0, total: 900, next_offset: 64 });
    expect(estimateTokens(JSON.stringify(first))).toBeLessThan(estimateTokens(JSON.stringify(legacy)));
    work = applyStructureChapterAction(work, { kind: "source_browse", offset: 896 }, context);
    expect(work.evidence_lids).toEqual([]);
    expect(structureChapterInput(work, context).source_index.map(e => e.index)).toEqual([897, 898, 899, 900]);
    expect(() => applyStructureChapterAction(work, { kind: "source_browse", offset: 900 }, context)).toThrow(/outside catalog/);
    work = applyStructureChapterAction(work, { kind: "read", indices: [900] }, context);
    expect(structureChapterInput(work, context).excerpts[0].lids).toEqual(["10.8.3.899"]);
    work = applyStructureChapterAction(work, { kind: "browse", offset: 64 }, context);
    expect(work.evidence_lids).toEqual(["10.8.3.899"]);
    work = applyStructureChapterAction(work, { kind: "inspect", refs: [context.catalog.candidates[0].ref] }, context);
    expect(structureChapterInput(work, context).inspected[0]).toHaveProperty("source_indices");
  });
  it("preserves canonical identities/order and requires delivered chapter/theme evidence", () => {
    const { context, outlineInput } = fixture();
    expect(context.outline.chapters[0].unit_lid).toBe("10");
    expect(() => acceptStructureOutline({ ...context.outline, chapters: [] }, outlineInput)).toThrow(/order/);
    const invalid = structuredClone(context.outline); invalid.chapters[0].question.evidence_lids = ["11.2"];
    expect(() => acceptStructureOutline(invalid, outlineInput)).toThrow(/undelivered/);
    expect(() => acceptStructureOutline({ ...context.outline, themes: [{ question: invalid.chapters[0].question, unit_lids: ["10"] }] }, outlineInput)).toThrow(/each member/);
  });
  it("preview and outline evidence cannot support a new chapter summary; an inspected candidate can", () => {
    const { context } = fixture();
    let work = newStructureChapterWork("10");
    const candidate = context.catalog.candidates[0];
    const action = { kind: "select", selection: { unit_lid: "10", role: "application", summary: candidate.reason,
      accepted_stop_refs: [candidate.ref], macro_stop_refs: [] } };
    expect(() => applyStructureChapterAction(work, action, context)).toThrow(/undelivered/);
    expect(work.seen_refs).toEqual([]);
    work = applyStructureChapterAction(work, { kind: "inspect", refs: [candidate.ref] }, context);
    const input = structureChapterInput(work, context);
    expect(input.inspected[0].reason).toEqual(candidate.reason);
    const accepted = applyStructureChapterAction(work, action, context);
    expect(accepted.result!.selection.accepted_stop_refs).toEqual([candidate.ref]);
    expect(() => applyStructureChapterAction(accepted, action, context)).toThrow(/already accepted/);
  });
  it("requires complete index browsing and rejects wrong-unit or unknown reads", () => {
    const { context } = fixture(30);
    let work = newStructureChapterWork("10");
    expect(structureChapterInput(work, context).index.next_offset).toBe(24);
    const c = context.catalog.candidates[0];
    work = applyStructureChapterAction(work, { kind: "inspect", refs: [c.ref] }, context);
    const select = { kind: "select", selection: { unit_lid: "10", role: "application", summary: c.reason, accepted_stop_refs: [c.ref], macro_stop_refs: [c.ref] } };
    expect(() => applyStructureChapterAction(work, select, context)).toThrow(/complete chapter index/);
    work = applyStructureChapterAction(work, { kind: "browse", offset: 24, notes: "保留显存容量机制" }, context);
    expect(applyStructureChapterAction(work, select, context).result).toBeDefined();
    expect(() => applyStructureChapterAction(work, { kind: "inspect", refs: ["other:11"] }, context)).toThrow(/browsed/);
    expect(() => applyStructureChapterAction(work, { kind: "read", indices: [999] }, context)).toThrow(/outside chapter/);
  });
  it("omits an already-delivered preview during expansion and preserves full browsing and citation state", () => {
    const { context } = fixture(130);
    context.candidate_index_page_size = 64; context.source_index_page_size = 64;
    let work = newStructureChapterWork("10");
    const c = context.catalog.candidates[0];
    work = applyStructureChapterAction(work, { kind: "inspect", refs: [c.ref] }, context);
    const expanded = structureChapterInput(work, context);
    expect(expanded.index.items).toEqual([]);
    expect(expanded.index.preview_already_delivered).toBe(true);
    expect(expanded.index).toMatchObject({ offset: 0, total: 130, next_offset: 64 });
    expect(work.seen_refs).toHaveLength(64);
    expect(expanded.inspected[0].ref).toBe(c.ref);
    const select = { kind: "select", selection: { unit_lid: "10", role: "application", summary: c.reason,
      accepted_stop_refs: [c.ref, context.catalog.candidates[129].ref], macro_stop_refs: [c.ref] } };
    expect(() => applyStructureChapterAction(work, select, context)).toThrow(/complete chapter index/);
    work = applyStructureChapterAction(work, { kind: "browse", offset: 64 }, context);
    expect(structureChapterInput(work, context).index.items).toHaveLength(64);
    expect(work.evidence_lids).toEqual(c.evidence_lids);
    work = applyStructureChapterAction(work, { kind: "browse", offset: 128 }, context);
    expect(applyStructureChapterAction(work, select, context).result!.selection.accepted_stop_refs).toEqual(select.selection.accepted_stop_refs);
  });
  it("source expansion grants only the actual excerpt and keeps bounded model input", () => {
    const { context } = fixture();
    let work = newStructureChapterWork("10");
    work = applyStructureChapterAction(work, { kind: "read", indices: [0] }, context);
    expect(structureChapterInput(work, context).excerpts).toHaveLength(1);
    work = applyStructureChapterAction(work, { kind: "browse", offset: 0 }, context);
    expect(new Set(work.evidence_lids)).toEqual(new Set(context.excerpts[0].lids));
    const rendered = renderStructurePlanningInput(structureChapterInput(work, context));
    expect(rendered).toContain("第 8 章 推理优化");
    expect(rendered).not.toContain('"expected"');
    expect(() => renderStructurePlanningInput(structureChapterInput(work, context), 1)).toThrow(/exceeds budget/);
    expect(typeof prepareChapterExperiment).toBe("function");
    expect(typeof chapterExperimentCli).toBe("function");
  });
  it("compacts oversized browsing ledgers on multi-thousand-candidate chapters while keeping full 64-item pages and scaling action budget past 128", () => {
    const { outlineInput, context } = fixture(2500);
    context.candidate_index_page_size = 64;
    context.source_index_page_size = 64;
    context.catalog.candidates.forEach((c, i) => {
      c.ref = `10:fragment:${String(i).padStart(4, "0")}:core-slice:0001#grounded-stop-mechanism-${i}`;
    });
    const refs = context.catalog.candidates.map(c => c.ref);
    let work = continueStructureChapterSelection(newStructureChapterWork("10"), {
      id: "chapter-parts-0",
      unit_lid: "10",
      from_action_ordinal: 0,
      issue: "Stage references in bounded parts",
    });
    work.offset = 896;
    work.seen_refs = refs.slice(0, 896);
    work.selection_draft!.accepted_stop_refs = refs.slice(0, 200);
    work.selection_draft!.show_index = true;
    const contract = structureOrganizationContracts(createBookStructureExecutionContractsV2({
      profile: resolveContentProfile("technical_learning"),
      quality_profile: "full",
      prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
    }).stitch_fragment).structure_chapter_selection;
    const fitted = fitStructureOrganizationExecution({
      contract,
      transport_profile: CODEX_EXECUTOR_TRANSPORT_PROFILE_V2,
      budget: {
        stage_body_limit_tokens: 20000,
        executor_context_floor_tokens: 32768,
        output_reserve_tokens: 3500,
        max_candidate_tokens: Math.min(3500, createCandidateTransportContract(CODEX_EXECUTOR_TRANSPORT_PROFILE_V2).candidate_value_max_estimated_tokens),
        safety_margin_tokens: 512,
      },
      packet: {
        version: "book_structure_organization_input.v1",
        phase: "chapter",
        work,
        context,
        body: structureChapterInput(work, context),
        reference_scope: { unit_lids: ["10"], dependency_target_lids: [], evidence_by_unit: {} },
      },
    });
    expect(fitted.evaluation.status).toBe("within_limit");
    const delivered = JSON.parse(fitted.rendered).input;
    expect(delivered.index.items).toHaveLength(64);
    expect(delivered.seen_refs).toEqual(refs.slice(896 - 128, 896));
    expect(delivered.seen_refs_summary).toMatchObject({
      total_seen: 896,
      chapter_total: 2500,
      all_candidates_browsed: false,
      omitted_earlier_seen_count: 768,
    });
    expect(delivered.selection_submission.accepted_stop_refs).toEqual(refs.slice(0, 200));

    // Also verify routeStructureOrganization allows >128 actions on a 2500-candidate chapter
    // and replays legacy non-compacted shrunk-page receipts seamlessly before issuing compact full pages.
    const root = mkdtempSync(path.join(tmpdir(), "ub-large-chapter-org-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = {
      kind: "source_file" as const,
      book_id: "large-book",
      profile_id: "technical_learning" as const,
      root_dir: root,
      workspace_dir: root,
      source_path: path.join(root, "source.txt"),
      target_ref: {
        version: "build_target_ref.v2" as const,
        workspace_dir: root,
        book_id: "large-book",
        profile_id: "technical_learning" as const,
        input_fingerprint: "a".repeat(64),
      },
    };
    const contracts = structureOrganizationContracts(createBookStructureExecutionContractsV2({
      profile: resolveContentProfile("technical_learning"),
      quality_profile: "full",
      prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
    }).stitch_fragment);
    const provenance = {
      executor: "bsr5-fixture",
      attempt: 1,
      generated_at: "2026-12-02T00:00:00.000Z",
    };
    requestStructureChapterSelectionContinuation(root, {
      id: "chapter-parts-0",
      unit_lid: "10",
      from_action_ordinal: 0,
      issue: "Stage references in bounded parts",
    });
    const routeOnce = () => routeStructureOrganization({
      target,
      execution_profile: CODEX_BUILD_EXECUTION_PROFILE_V1,
      contracts,
      outline: outlineInput,
      context: { catalog: context.catalog, titles: context.titles, excerpts: context.excerpts },
    });
    // Commit outline first
    let routed = routeOnce();
    writeIssuedBookStructureCandidate({
      target,
      task: routed.tasks.find(t => t.descriptor.work_unit_id === routed.pending[0])!,
      candidate: context.outline,
      provenance,
    });
    // Drive >135 chapter actions (browse + periodic select_stops + inspect + select)
    let totalChapterActions = 0;
    for (let stepIdx = 0; stepIdx < 240; stepIdx++) {
      routed = routeOnce();
      expect(routed.blocked).toBeUndefined();
      const pendingId = routed.pending[0];
      if (!pendingId || !pendingId.startsWith("structure:chapter:10:")) break;
      const task = routed.tasks.find(t => t.descriptor.work_unit_id === pendingId)!;
      const body = JSON.parse(JSON.stringify((task.input as { body: any }).body));
      let action: unknown;
      if (body.index.next_offset !== null) {
        // Interleave 3 select_stops actions per browse page across the first 35 pages so total actions > 135 (> 128)
        if (stepIdx < 140 && stepIdx % 4 !== 0) {
          const candidatePool = (task.input as { work: { seen_refs: string[] } }).work.seen_refs
            .filter(r => !body.selection_submission.accepted_stop_refs.includes(r));
          const pick = candidatePool[0] ?? body.index.items?.[0]?.ref;
          if (pick && !body.selection_submission.accepted_stop_refs.includes(pick)
            && (task.input as { work: { seen_refs: string[] } }).work.seen_refs.includes(pick)) {
            action = { kind: "select_stops", refs: [pick] };
          } else {
            action = { kind: "browse", offset: body.index.next_offset };
          }
        } else {
          expect(body.index.items.length).toBe(Math.min(64, 2500 - body.index.offset));
          action = { kind: "browse", offset: body.index.next_offset };
        }
      } else if (!body.previously_delivered_evidence_lids.length && !body.inspected.length) {
        action = { kind: "inspect", refs: [refs[0]] };
      } else if (!body.selection_submission.accepted_stop_refs.length) {
        action = { kind: "select_stops", refs: [refs[0]] };
      } else {
        action = {
          kind: "select",
          selection: {
            unit_lid: "10",
            role: "application",
            summary: context.catalog.candidates[0].reason,
            macro_stop_refs: [body.selection_submission.accepted_stop_refs[0]],
          },
        };
      }
      writeIssuedBookStructureCandidate({ target, task, candidate: action, provenance });
      totalChapterActions++;
    }
    expect(totalChapterActions).toBeGreaterThan(130);
    routed = routeOnce();
    expect(routed.blocked).toBeUndefined();
    expect(routed.progress.chapters.done).toBe(1);
  }, 60000);
  it("replays accepted legacy shrunk-page chapter receipts before switching pending steps to compact-ledger full pages", () => {
    const { outlineInput, context } = fixture(1200);
    context.catalog.candidates.forEach((c, i) => {
      c.ref = `10:fragment:${String(i).padStart(4, "0")}:core-slice:0001#grounded-stop-mechanism-${i}`;
    });
    const refs = context.catalog.candidates.map(c => c.ref);
    const root = mkdtempSync(path.join(tmpdir(), "ub-legacy-replay-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = {
      kind: "source_file" as const,
      book_id: "legacy-replay",
      profile_id: "technical_learning" as const,
      root_dir: root,
      workspace_dir: root,
      source_path: path.join(root, "source.txt"),
      target_ref: {
        version: "build_target_ref.v2" as const,
        workspace_dir: root,
        book_id: "legacy-replay",
        profile_id: "technical_learning" as const,
        input_fingerprint: "c".repeat(64),
      },
    };
    const contracts = structureOrganizationContracts(createBookStructureExecutionContractsV2({
      profile: resolveContentProfile("technical_learning"),
      quality_profile: "full",
      prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
    }).stitch_fragment);
    const provenance = {
      executor: "bsr5-fixture",
      attempt: 1,
      generated_at: "2026-12-02T00:00:00.000Z",
    };
    requestStructureChapterSelectionContinuation(root, {
      id: "chapter-parts-0",
      unit_lid: "10",
      from_action_ordinal: 0,
      issue: "Stage references in bounded parts",
    });
    const routeWith = (allowLedgerCompaction?: boolean) => routeStructureOrganization({
      target,
      execution_profile: CODEX_BUILD_EXECUTION_PROFILE_V1,
      contracts,
      outline: outlineInput,
      context: { catalog: context.catalog, titles: context.titles, excerpts: context.excerpts },
      ...(allowLedgerCompaction === false ? { legacy_uncompacted_chapter_ledger: true } : {}),
    } as Parameters<typeof routeStructureOrganization>[0]);
    let routed = routeWith(false);
    writeIssuedBookStructureCandidate({
      target,
      task: routed.tasks.find(t => t.descriptor.work_unit_id === routed.pending[0])!,
      candidate: context.outline,
      provenance,
    });
    // Advance under legacy uncompacted fitting until page size shrinks well below 64 (seen_refs > 800)
    let legacyShrunkAccepted = false;
    for (let i = 0; i < 40; i++) {
      routed = routeWith(false);
      const pendingId = routed.pending[0]!;
      const task = routed.tasks.find(t => t.descriptor.work_unit_id === pendingId)!;
      const body = (task.input as { body: any }).body;
      if (body.seen_refs.length >= 800 && body.index.items.length < 32) {
        writeIssuedBookStructureCandidate({
          target,
          task,
          candidate: { kind: "browse", offset: body.index.next_offset },
          provenance,
        });
        legacyShrunkAccepted = true;
        break;
      }
      const candidateRefs = refs.slice(i * 4, i * 4 + 4).filter(r => body.seen_refs.includes(r) && !body.selection_submission.accepted_stop_refs.includes(r));
      const nextAction = i % 3 === 1 && candidateRefs.length
        ? { kind: "select_stops", refs: candidateRefs }
        : { kind: "browse", offset: body.index.next_offset };
      writeIssuedBookStructureCandidate({
        target,
        task,
        candidate: nextAction,
        provenance,
      });
    }
    expect(legacyShrunkAccepted).toBe(true);
    const acceptedCountBefore = routed.tasks.length;
    // Now switch to default (compact-enabled) router: all accepted legacy steps must replay cleanly,
    // and the next pending step must immediately restore a full 64-item page!
    const resumed = routeWith(true);
    expect(resumed.tasks.length).toBe(acceptedCountBefore + 1);
    const nextPending = resumed.tasks.find(t => t.descriptor.work_unit_id === resumed.pending[0])!;
    const resumedBody = (nextPending.input as { body: any }).body;
    expect(resumedBody.index.items.length).toBe(64);
    expect(resumedBody.seen_refs_summary.total_seen).toBeGreaterThanOrEqual(800);
  }, 60000);
  it("compacts oversized staged accepted_stop_refs while keeping 64-item pages, seen_only replay, and full final selection", () => {
    const { outlineInput, context } = fixture(2500);
    context.catalog.candidates.forEach((c, i) => {
      c.ref = `10:fragment:${String(i).padStart(4, "0")}:core-slice:0001#grounded-stop-mechanism-condition-${i}`;
    });
    const refs = context.catalog.candidates.map(c => c.ref);
    const root = mkdtempSync(path.join(tmpdir(), "ub-accepted-stops-scale-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = {
      kind: "source_file" as const,
      book_id: "accepted-stops-scale",
      profile_id: "technical_learning" as const,
      root_dir: root,
      workspace_dir: root,
      source_path: path.join(root, "source.txt"),
      target_ref: {
        version: "build_target_ref.v2" as const,
        workspace_dir: root,
        book_id: "accepted-stops-scale",
        profile_id: "technical_learning" as const,
        input_fingerprint: "d".repeat(64),
      },
    };
    const contracts = structureOrganizationContracts(createBookStructureExecutionContractsV2({
      profile: resolveContentProfile("technical_learning"),
      quality_profile: "full",
      prompts: BOOK_STRUCTURE_EXECUTION_PROMPTS_V2,
    }).stitch_fragment);
    const provenance = {
      executor: "bsr5-fixture",
      attempt: 1,
      generated_at: "2026-12-03T00:00:00.000Z",
    };
    requestStructureChapterSelectionContinuation(root, {
      id: "chapter-parts-0",
      unit_lid: "10",
      from_action_ordinal: 0,
      issue: "Stage references in bounded parts",
    });
    const routeMode = (mode?: "full" | "seen_only" | "none") => routeStructureOrganization({
      target,
      execution_profile: CODEX_BUILD_EXECUTION_PROFILE_V1,
      contracts,
      outline: outlineInput,
      context: { catalog: context.catalog, titles: context.titles, excerpts: context.excerpts },
      ...(mode ? { chapter_ledger_compaction: mode } : {}),
    } as Parameters<typeof routeStructureOrganization>[0]);

    let routed = routeMode("seen_only");
    writeIssuedBookStructureCandidate({
      target,
      task: routed.tasks.find(t => t.descriptor.work_unit_id === routed.pending[0])!,
      candidate: context.outline,
      provenance,
    });

    // Simulate 3e3c1a56: under seen_only compaction, accumulate >750 accepted_stop_refs until page size shrinks < 64
    let seenOnlyShrunk = false;
    let stagedTotal = 0;
    for (let step = 0; step < 90; step++) {
      routed = routeMode("seen_only");
      const pendingId = routed.pending[0]!;
      const task = routed.tasks.find(t => t.descriptor.work_unit_id === pendingId)!;
      const work = (task.input as { work: { seen_refs: string[]; selection_draft?: { accepted_stop_refs: string[] } } }).work;
      const body = (task.input as { body: any }).body;
      const acceptedSet = new Set(work.selection_draft?.accepted_stop_refs ?? []);
      const unstagedSeen = work.seen_refs.filter(r => !acceptedSet.has(r));
      if (stagedTotal >= 750 && body.index.items.length > 0 && body.index.items.length < 64 && body.index.next_offset !== null) {
        writeIssuedBookStructureCandidate({
          target,
          task,
          candidate: { kind: "browse", offset: body.index.next_offset },
          provenance,
        });
        seenOnlyShrunk = true;
        break;
      }
      if (unstagedSeen.length >= 44 && stagedTotal < 960) {
        const batch = unstagedSeen.slice(0, 44);
        writeIssuedBookStructureCandidate({
          target,
          task,
          candidate: { kind: "select_stops", refs: batch },
          provenance,
        });
        stagedTotal += batch.length;
      } else if (body.index.next_offset !== null) {
        writeIssuedBookStructureCandidate({
          target,
          task,
          candidate: { kind: "browse", offset: body.index.next_offset },
          provenance,
        });
      } else {
        break;
      }
    }
    expect(seenOnlyShrunk).toBe(true);
    const acceptedSeenOnlyTasks = routed.tasks.length;

    // Switch to default ("full") mode: all seen_only receipts must replay cleanly AND pending step restores 64 items/page!
    routed = routeMode();
    expect(routed.blocked).toBeUndefined();
    expect(routed.tasks.length).toBe(acceptedSeenOnlyTasks + 1);
    const resumedTask = routed.tasks.find(t => t.descriptor.work_unit_id === routed.pending[0])!;
    const resumedBody = (resumedTask.input as { body: any }).body;
    expect(resumedBody.index.items.length).toBe(64);
    expect(resumedBody.selection_submission.accepted_stop_refs.length).toBeLessThanOrEqual(128);
    expect(resumedBody.selection_submission.accepted_stop_refs_summary.total_accepted).toBe(stagedTotal);

    // Continue staging up to >1,250 accepted_stop_refs (which alone would exceed 20,000 tokens uncompacted) and finish chapter!
    for (let step = 0; step < 120; step++) {
      routed = routeMode();
      expect(routed.blocked).toBeUndefined();
      const pendingId = routed.pending[0];
      if (!pendingId || !pendingId.startsWith("structure:chapter:10:")) break;
      const task = routed.tasks.find(t => t.descriptor.work_unit_id === pendingId)!;
      const work = (task.input as { work: { seen_refs: string[]; selection_draft?: { accepted_stop_refs: string[] } } }).work;
      const body = (task.input as { body: any }).body;
      const acceptedSet = new Set(work.selection_draft?.accepted_stop_refs ?? []);
      const unstagedSeen = work.seen_refs.filter(r => !acceptedSet.has(r));
      let action: unknown;
      if (stagedTotal < 1260 && unstagedSeen.length >= 40) {
        const batch = unstagedSeen.slice(0, 40);
        action = { kind: "select_stops", refs: batch };
        stagedTotal += batch.length;
      } else if (body.index.next_offset !== null) {
        expect(body.index.items.length).toBe(Math.min(64, 2500 - body.index.offset));
        action = { kind: "browse", offset: body.index.next_offset };
      } else if (!body.previously_delivered_evidence_lids.length && !body.inspected.length) {
        action = { kind: "inspect", refs: [refs[0]] };
      } else {
        const shownAccepted: string[] = body.selection_submission.accepted_stop_refs;
        expect(shownAccepted.length).toBeLessThanOrEqual(128);
        action = {
          kind: "select",
          selection: {
            unit_lid: "10",
            role: "application",
            summary: context.catalog.candidates[0].reason,
            macro_stop_refs: [shownAccepted[0], shownAccepted[Math.floor(shownAccepted.length / 2)], shownAccepted[shownAccepted.length - 1]],
          },
        };
      }
      writeIssuedBookStructureCandidate({ target, task, candidate: action, provenance });
    }
    expect(stagedTotal).toBeGreaterThanOrEqual(1260);
    routed = routeMode();
    expect(routed.blocked).toBeUndefined();
    expect(routed.progress.chapters.done).toBe(1);
    const finalChapterTask = [...routed.tasks].reverse().find(t => t.descriptor.work_unit_id.startsWith("structure:chapter:10:"))!;
    const finalState = readBookStructureOrganizationState(target, finalChapterTask) as StructureChapterWork;
    expect(finalState.result?.selection.accepted_stop_refs.length).toBe(stagedTotal);
  }, 60000);
});
