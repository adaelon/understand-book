import { z } from "zod";
import type { AnchoredText } from "./book-structure";
import { acceptStructureChapterSelection, structureAnchoredTextSchema,
  type AcceptedStructureChapterSelection, type StructureCandidateCatalog, type StructureStopCandidate } from "./book-structure-candidates";
import { ExtractorContractError } from "./extractor-contract";

export interface StructureSourceExcerpt { unit_lid: string; lids: string[]; text: string }
export interface StructureOutlineInput {
  version: "book_structure_outline_input.v1";
  chapters: Array<{ unit_lid: string; title: string; overview: AnchoredText; sections?: Array<{ lid: string; title: string }> }>;
  preface: StructureSourceExcerpt[];
}
const outlineChapterSchema = z.object({ unit_lid: z.string(), question: structureAnchoredTextSchema, progression: structureAnchoredTextSchema }).strict();
const outlineThemeSchema = z.object({ question: structureAnchoredTextSchema, unit_lids: z.array(z.string()).min(1) }).strict();
const outlineSchema = z.object({ chapters: z.array(outlineChapterSchema), themes: z.array(outlineThemeSchema) }).strict();
export const structureOutlineChapterBatchSchema = outlineSchema.omit({ themes: true });
export type StructureOutline = z.infer<typeof outlineSchema>;

function outlineEvidence(input: StructureOutlineInput) {
  const evidence = new Map(input.chapters.map(c => [c.unit_lid, new Set(c.overview.evidence_lids)]));
  for (const excerpt of input.preface) if (excerpt.text.trim()) {
    const set = evidence.get(excerpt.unit_lid) ?? new Set<string>();
    excerpt.lids.forEach(lid => set.add(lid)); evidence.set(excerpt.unit_lid, set);
  }
  return evidence;
}
export function acceptStructureOutlineChapters(value: unknown, input: StructureOutlineInput): StructureOutline["chapters"] {
  const chapters = z.array(outlineChapterSchema).parse(value), order = input.chapters.map(c => c.unit_lid);
  if (chapters.length !== order.length || chapters.some((c, i) => c.unit_lid !== order[i])) {
    throw new Error("outline must preserve the canonical chapter order and identities");
  }
  const evidence = outlineEvidence(input);
  for (const chapter of chapters) for (const text of [chapter.question, chapter.progression]) {
    if (text.evidence_lids.some(lid => !evidence.get(chapter.unit_lid)?.has(lid))) throw new Error("outline chapter cites undelivered evidence");
  }
  return chapters;
}
function acceptStructureOutlineThemes(value: unknown, input: StructureOutlineInput): StructureOutline["themes"] {
  const themes = z.array(outlineThemeSchema).parse(value), order = input.chapters.map(c => c.unit_lid), evidence = outlineEvidence(input);
  for (const theme of themes) {
    if (theme.unit_lids.some(unit => !order.includes(unit))) throw new Error("outline theme references an unknown unit");
    const allowed = new Set(theme.unit_lids.flatMap(unit => [...evidence.get(unit)!]));
    if (theme.question.evidence_lids.some(lid => !allowed.has(lid))
      || theme.unit_lids.some(unit => !theme.question.evidence_lids.some(lid => evidence.get(unit)?.has(lid)))) {
      throw new Error("outline theme needs delivered evidence for each member");
    }
  }
  return themes;
}
export function acceptStructureOutline(value: unknown, input: StructureOutlineInput): StructureOutline {
  const outline = outlineSchema.parse(value);
  return { chapters: acceptStructureOutlineChapters(outline.chapters, input), themes: acceptStructureOutlineThemes(outline.themes, input) };
}

/** Provisional themes can span many source units; their member/evidence lists grow through bounded actions. */
export interface StructureOutlineThemeWork { themes: StructureOutline["themes"]; complete: boolean }
export const outlineThemeActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("append"), themes: z.array(outlineThemeSchema).min(1) }).strict(),
  z.object({ kind: z.literal("extend"), theme_index: z.number().int().nonnegative(),
    unit_lids: z.array(z.string()).min(1), evidence_lids: z.array(z.string()).min(1) }).strict(),
  z.object({ kind: z.literal("finish") }).strict(),
]);
export function applyStructureOutlineThemeAction(work: StructureOutlineThemeWork, value: unknown,
  input: StructureOutlineInput): StructureOutlineThemeWork {
  if (work.complete) throw new Error("outline themes are already complete");
  const action = outlineThemeActionSchema.parse(value);
  if (action.kind === "finish") return { themes: work.themes, complete: true };
  const themes = structuredClone(work.themes);
  if (action.kind === "append") themes.push(...action.themes);
  else {
    const theme = themes[action.theme_index];
    if (!theme) throw new Error("outline theme index is unknown");
    if (action.unit_lids.some(lid => theme.unit_lids.includes(lid))) throw new Error("outline theme extension repeats a member");
    theme.unit_lids.push(...action.unit_lids);
    theme.question.evidence_lids = [...new Set([...theme.question.evidence_lids, ...action.evidence_lids])];
  }
  return { themes: acceptStructureOutlineThemes(themes, input), complete: false };
}

export const STRUCTURE_CHAPTER_PAGE_SIZE = 24;
export const structureChapterRevisionRequestSchema = z.object({
  id: z.string().min(1).max(120).regex(/^[A-Za-z0-9_-]+$/),
  unit_lid: z.string().min(1), issue: z.string().min(1).max(4000),
  candidate_refs: z.array(z.string()).min(1).max(6),
}).strict();
export type StructureChapterRevisionRequest = z.infer<typeof structureChapterRevisionRequestSchema>;
export const structureChapterSelectionContinuationSchema = z.object({
  id: z.string().min(1).max(120).regex(/^[A-Za-z0-9_-]+$/), unit_lid: z.string().min(1),
  from_action_ordinal: z.number().int().nonnegative().max(4095), issue: z.string().min(1).max(4000),
}).strict();
export type StructureChapterSelectionContinuation = z.infer<typeof structureChapterSelectionContinuationSchema>;
export const STRUCTURE_CHAPTER_SELECTION_PART_SIZE = 48;
export function chapterActionBudget(candidateCount: number): number {
  return Math.max(128, 128 + Math.ceil(Math.max(0, candidateCount) / 16) * 2);
}
export interface StructureChapterWork {
  version: "book_structure_chapter_work.v1";
  unit_lid: string;
  offset: number;
  seen_refs: string[];
  evidence_lids: string[];
  notes: string;
  inspecting: string[];
  reading: number[];
  source_offset?: number;
  result?: AcceptedStructureChapterSelection;
  revision?: StructureChapterRevisionRequest & {
    previous_selection: AcceptedStructureChapterSelection["selection"];
    previously_inspected_refs: string[];
  };
  selection_draft?: { continuation: StructureChapterSelectionContinuation; accepted_stop_refs: string[]; show_index?: boolean };
}
export function newStructureChapterWork(unitLid: string): StructureChapterWork {
  return { version: "book_structure_chapter_work.v1", unit_lid: unitLid, offset: 0,
    seen_refs: [], evidence_lids: [], notes: "", inspecting: [], reading: [] };
}
/** Reopen only the selection; retain the completed chapter's delivery and evidence ledgers. */
export function reviseStructureChapterWork(work: StructureChapterWork, request: StructureChapterRevisionRequest,
  inspectedRefs: string[] = []): StructureChapterWork {
  const revision = structureChapterRevisionRequestSchema.parse(request);
  if (!work.result || revision.unit_lid !== work.unit_lid) throw new Error("chapter revision requires an accepted selection for its unit");
  if (revision.candidate_refs.some(ref => !work.seen_refs.includes(ref))) throw new Error("chapter revision locator must be a seen chapter candidate");
  const next = structuredClone(work);
  next.revision = { ...revision, previous_selection: work.result.selection,
    previously_inspected_refs: [...new Set(inspectedRefs)] };
  delete next.result;
  next.notes = ""; next.inspecting = []; next.reading = [];
  return next;
}
export function continueStructureChapterSelection(work: StructureChapterWork,
  value: StructureChapterSelectionContinuation): StructureChapterWork {
  const continuation = structureChapterSelectionContinuationSchema.parse(value);
  if (work.result || work.unit_lid !== continuation.unit_lid) throw new Error("chapter selection continuation requires its unfinished chapter");
  const next = structuredClone(work);
  next.selection_draft = { continuation, accepted_stop_refs: [] };
  next.notes = "";
  // Last inspect/read was requested by the preceding action. Its payload must still be delivered
  // before the first selection part can add that source evidence to the ledger.
  return next;
}
export interface StructureChapterContext {
  catalog: StructureCandidateCatalog;
  outline: StructureOutline;
  titles: Record<string, string>;
  excerpts: StructureSourceExcerpt[];
  source_index_page_size?: number;
  candidate_index_page_size?: number;
}

const candidatesByUnitCache = new WeakMap<StructureCandidateCatalog, {
  length: number;
  byUnit: Map<string, StructureStopCandidate[]>;
}>();
export function chapterCandidatesForUnit(catalog: StructureCandidateCatalog, unitLid: string): StructureStopCandidate[] {
  let cached = candidatesByUnitCache.get(catalog);
  if (!cached || cached.length !== catalog.candidates.length) {
    const byUnit = new Map<string, StructureStopCandidate[]>();
    for (const candidate of catalog.candidates) {
      let list = byUnit.get(candidate.unit_lid);
      if (!list) { list = []; byUnit.set(candidate.unit_lid, list); }
      list.push(candidate);
    }
    cached = { length: catalog.candidates.length, byUnit };
    candidatesByUnitCache.set(catalog, cached);
  }
  return cached.byUnit.get(unitLid) ?? [];
}

const sourceIndexByUnitCache = new WeakMap<StructureSourceExcerpt[], {
  length: number;
  byUnit: Map<string, Array<{ index: number; lids: string[] }>>;
}>();
function chapterSourceIndexForUnit(excerpts: StructureSourceExcerpt[], unitLid: string): Array<{ index: number; lids: string[] }> {
  let cached = sourceIndexByUnitCache.get(excerpts);
  if (!cached || cached.length !== excerpts.length) {
    const byUnit = new Map<string, Array<{ index: number; lids: string[] }>>();
    for (let index = 0; index < excerpts.length; index++) {
      const e = excerpts[index];
      let list = byUnit.get(e.unit_lid);
      if (!list) { list = []; byUnit.set(e.unit_lid, list); }
      list.push({ index, lids: e.lids });
    }
    cached = { length: excerpts.length, byUnit };
    sourceIndexByUnitCache.set(excerpts, cached);
  }
  return cached.byUnit.get(unitLid) ?? [];
}

/** The compact index offers complete browsing; only inspect/read payloads grant evidence. */
export function structureChapterInput(work: StructureChapterWork, context: StructureChapterContext) {
  const candidates = chapterCandidatesForUnit(context.catalog, work.unit_lid);
  const page = candidates.slice(work.offset, work.offset + (context.candidate_index_page_size ?? STRUCTURE_CHAPTER_PAGE_SIZE));
  const selectionSeen = work.selection_draft ? new Set(work.seen_refs) : undefined;
  const expanded = Boolean(context.candidate_index_page_size && (work.revision && !work.selection_draft?.show_index
    || selectionSeen && !work.selection_draft!.show_index && candidates.every(c => selectionSeen.has(c.ref)) || work.inspecting.length || work.reading.length));
  const sourceIndex = chapterSourceIndexForUnit(context.excerpts, work.unit_lid);
  const inspected = work.inspecting.map(ref => {
    const candidate = candidates.find(c => c.ref === ref);
    if (!candidate) throw new Error(`unknown inspected candidate: ${ref}`);
    if (!context.source_index_page_size) return candidate;
    const evidenceSet = new Set(candidate.evidence_lids);
    const source_indices = sourceIndex.flatMap(entry => entry.lids.some(lid => evidenceSet.has(lid)) ? [entry.index] : []);
    return { ...candidate, source_indices };
  });
  const excerpts = work.reading.map(index => {
    const excerpt = context.excerpts[index];
    if (!excerpt || excerpt.unit_lid !== work.unit_lid || !excerpt.text.trim()) throw new Error("unknown chapter excerpt");
    return { index, ...excerpt };
  });
  const sourceOffset = work.source_offset ?? 0;
  const sourcePage = context.source_index_page_size ? sourceIndex.slice(sourceOffset, sourceOffset + context.source_index_page_size) : sourceIndex;
  return {
    version: "book_structure_chapter_input.v1" as const, unit_lid: work.unit_lid, title: context.titles[work.unit_lid] ?? "未命名单元",
    outline: context.outline.chapters.map(c => ({ ...c, title: context.titles[c.unit_lid] ?? "未命名单元" })),
    themes: context.outline.themes, notes: work.notes,
    ...(work.revision ? { revision: work.revision } : {}),
    ...(work.selection_draft ? { selection_submission: { version: "book_structure_chapter_selection_parts.v1" as const,
      continuation: work.selection_draft.continuation, max_refs_per_part: STRUCTURE_CHAPTER_SELECTION_PART_SIZE,
      accepted_stop_refs: work.selection_draft.accepted_stop_refs } } : {}),
    index: { offset: work.offset, total: candidates.length,
      next_offset: work.offset + page.length < candidates.length ? work.offset + page.length : null,
      items: (expanded ? [] : page).map(c => ({ ref: c.ref, section_lid: c.section_lid, lid: c.lid, type: c.type,
        meaning: c.meaning.slice(0, 240), conditions: c.conditions.join("; ").slice(0, 240) })),
      ...(expanded ? { preview_already_delivered: true } : {}) },
    seen_refs: work.seen_refs,
    source_index: sourcePage,
    ...(context.source_index_page_size ? { source_page: { offset: sourceOffset, total: sourceIndex.length,
      next_offset: sourceOffset + sourcePage.length < sourceIndex.length ? sourceOffset + sourcePage.length : null } } : {}),
    inspected, excerpts, previously_delivered_evidence_lids: work.evidence_lids,
  };
}
const actionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("browse"), offset: z.number().int().nonnegative(), notes: z.string().max(4000).optional() }).strict(),
  z.object({ kind: z.literal("source_browse"), offset: z.number().int().nonnegative(), notes: z.string().max(4000).optional() }).strict(),
  z.object({ kind: z.literal("inspect"), refs: z.array(z.string()).min(1).max(6), notes: z.string().max(4000).optional() }).strict(),
  z.object({ kind: z.literal("read"), indices: z.array(z.number().int().nonnegative()).min(1).max(3), notes: z.string().max(4000).optional() }).strict(),
  z.object({ kind: z.literal("select_stops"), refs: z.array(z.string()).min(1).max(STRUCTURE_CHAPTER_SELECTION_PART_SIZE) }).strict(),
  z.object({ kind: z.literal("select"), selection: z.unknown() }).strict(),
]);

/** Called only after structureChapterInput was delivered. It records that delivery before applying the action. */
export function applyStructureChapterAction(work: StructureChapterWork, value: unknown, context: StructureChapterContext): StructureChapterWork {
  if (work.result) throw new Error("chapter selection already accepted");
  const action = actionSchema.parse(value);
  const delivered = structureChapterInput(work, context);
  const next = structuredClone(work);
  if (next.selection_draft) next.selection_draft.show_index = action.kind === "browse";
  next.seen_refs = [...new Set([...next.seen_refs, ...delivered.index.items.map(c => c.ref)])];
  next.evidence_lids = [...new Set([...next.evidence_lids,
    ...delivered.inspected.flatMap(c => c.evidence_lids), ...delivered.excerpts.flatMap(e => e.lids)])];
  if (next.revision) next.revision.previously_inspected_refs = [...new Set([
    ...next.revision.previously_inspected_refs, ...delivered.inspected.map(c => c.ref),
  ])];
  if ("notes" in action && action.notes !== undefined) next.notes = action.notes;
  if (action.kind === "browse") {
    if (action.offset >= delivered.index.total && action.offset !== 0) throw new Error("chapter index offset outside catalog");
    next.offset = action.offset; next.inspecting = []; next.reading = [];
  } else if (action.kind === "source_browse") {
    if (!context.source_index_page_size || action.offset >= delivered.source_page!.total && action.offset !== 0)
      throw new Error("chapter source index offset outside catalog");
    next.source_offset = action.offset; next.inspecting = []; next.reading = [];
  } else if (action.kind === "inspect") {
    if (action.refs.some(ref => !next.seen_refs.includes(ref))) throw new ExtractorContractError({
      version: "automatic_build_extractor_diagnostic.v1", code: "schema_invalid", json_pointer: "/refs",
      expected: "inspect requires a browsed chapter candidate. Copy each exact canonical ref from seen_refs or the currently delivered index.items; browse the index before inspecting any unseen candidate. Do not infer or rewrite refs.",
      actual: { type: "array", length: action.refs.length },
    });
    next.inspecting = [...new Set(action.refs)]; next.reading = [];
  } else if (action.kind === "read") {
    if (action.indices.some(index => context.excerpts[index]?.unit_lid !== work.unit_lid)) throw new Error("read outside chapter source");
    next.reading = [...new Set(action.indices)]; next.inspecting = [];
  } else if (action.kind === "select_stops") {
    if (!next.selection_draft) throw new Error("select_stops requires the bounded chapter selection contract");
    const unitCandidateRefs = new Set(chapterCandidatesForUnit(context.catalog, work.unit_lid).map(c => c.ref));
    const seenSet = new Set(next.seen_refs);
    if (action.refs.some(ref => !seenSet.has(ref) || !unitCandidateRefs.has(ref)))
      throw new Error("selection part requires seen candidates from this chapter");
    if (new Set(action.refs).size !== action.refs.length || action.refs.some(ref => next.selection_draft!.accepted_stop_refs.includes(ref)))
      throw new Error("duplicate chapter selection part reference");
    next.selection_draft.accepted_stop_refs.push(...action.refs);
    next.inspecting = []; next.reading = [];
  } else {
    const all = chapterCandidatesForUnit(context.catalog, work.unit_lid);
    const seenSet = new Set(next.seen_refs);
    if (all.some(c => !seenSet.has(c.ref))) throw new Error("browse the complete chapter index before selecting");
    const selection = next.selection_draft ? { ...z.object({ unit_lid: z.string().min(1),
      role: z.enum(["setup", "foundation", "method", "application", "case", "synthesis"]), summary: structureAnchoredTextSchema,
      macro_stop_refs: z.array(z.string()) }).strict().parse(action.selection), accepted_stop_refs: next.selection_draft.accepted_stop_refs } : action.selection;
    next.result = acceptStructureChapterSelection(selection, context.catalog, work.unit_lid,
      { unit_lids: [work.unit_lid], dependency_target_lids: [], evidence_by_unit: { [work.unit_lid]: next.evidence_lids } });
  }
  return next;
}
