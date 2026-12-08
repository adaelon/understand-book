import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { evaluateAutomaticBuildQualityFloor, lowInformationItems } from "./automatic-build-quality";
import {
  diffArgumentBookSources,
  type LidMigrationMapV1,
} from "./argument-book-diff";
import {
  IncrementalProvenanceV1Z,
  seedIncrementalBookStructure,
  type IncrementalProvenanceV1,
  type LoadedPublishedRelease,
} from "./argument-book-incremental";
import {
  bookStructureCanonicalTitle,
  buildBookStructureSidecar,
  buildBookStructureUnitSources,
  MAX_BOOK_STRUCTURE_TEXT_LEN,
  type AnchoredText,
  type BookStructureCandidate,
  type BookStructureKeyStop,
  type BookStructureKeyStopType,
  type BookStructureSpineRole,
  type BookStructureThroughline,
  type BookStructureUnitSource,
} from "./book-structure";
import { isStructureBodyExcerpt } from "./book-structure-discovery";
import { resolveAutomaticBuildTarget } from "./build-orchestrator";
import { TECHNICAL_LEARNING_PROFILE } from "./content-profile";
import type { TechnicalLearningDiscourseIndex } from "./discourse-index";
import type { FormulaSemantics } from "./generated/FormulaSemantics";
import type { ReadOnlyBase } from "./generated/ReadOnlyBase";
import { buildReproducibleProfileArtifactHeader } from "./profile-artifact";
import { estimateTokens } from "./window";
import { BookStructureSidecarZ } from "./zod";

/** workspaceDir is the materialized technical book in this run's private .understand-book directory. */
export interface ArgumentBookStructureInput {
  workspaceDir: string;
  sourcePath: string;
  bookId: string;
}

export interface ArgumentBookStructureTask {
  id: string;
  slot: number;
  policyGenerationId: string;
  extractor: string;
  prompt: string;
  input: string;
  unitLids?: string[];
  maxCandidateBytes?: number;
}

const POLICY_GENERATION_ID = "argument-book-structure.push.v1";
const MAX_CHAPTER_BATCH_UNITS = 6;
const MAX_CHAPTER_BATCH_INPUT_TOKENS = 12_000;
const MAX_CHAPTER_BATCH_INPUT_BYTES = 56_000;
const MAX_SINGLE_UNIT_DIGEST_TOKENS = 11_500;
const MAX_SINGLE_UNIT_DIGEST_BYTES = 52_000;
const MAX_SLICE_LEAVES = 220;
const MAX_SLICE_TOKENS = 9_500;
const MAX_SLICE_BYTES = 44_000;
const MAX_SLICE_STOPS = 12;
const MAX_CHAPTER_STOPS = 24;
const MAX_DIRECT_SYNTHESIS_UNITS = 40;
const MAX_DIRECT_SYNTHESIS_TOKENS = 13_500;
const MAX_DIRECT_SYNTHESIS_BYTES = 52_000;
const CLUSTER_WINDOW_UNITS = 28;
const CLUSTER_WINDOW_STRIDE = 23;
const MAX_AFFINITY_CLUSTERS = 4;
const MAX_THROUGHLINES = 16;

const SPINE_ROLE_ENUM = z.enum(["setup", "foundation", "method", "application", "case", "synthesis"]);
const KEY_STOP_TYPE_ENUM = z.enum([
  "definition",
  "formula",
  "claim",
  "example",
  "turning_point",
  "warning",
  "summary",
]);

const anchoredTextSchema = z.object({
  text: z.string().trim().min(1).max(MAX_BOOK_STRUCTURE_TEXT_LEN),
  evidence_lids: z.array(z.string().trim().min(1)).min(1).max(32),
}).strict();

const localKeyStopSchema = z.object({
  id: z.string().trim().min(1).max(120),
  lid: z.string().trim().min(1).max(120),
  type: KEY_STOP_TYPE_ENUM,
  title: z.string().trim().min(1).max(240).optional(),
  reason: anchoredTextSchema,
}).strict();

const chapterCardSchema = z.object({
  unit_lid: z.string().trim().min(1),
  role: SPINE_ROLE_ENUM,
  summary: anchoredTextSchema,
  key_stops: z.array(localKeyStopSchema).max(MAX_CHAPTER_STOPS),
  macro_stop_ids: z.array(z.string().trim().min(1)).max(8).optional(),
}).strict();

const chapterBatchResponseSchema = z.object({
  chapters: z.array(chapterCardSchema).min(1),
}).strict();

const chapterSliceResponseSchema = z.object({
  unit_lid: z.string().trim().min(1),
  slice_index: z.number().int().nonnegative(),
  role_hint: SPINE_ROLE_ENUM,
  summary: anchoredTextSchema,
  key_stops: z.array(localKeyStopSchema).max(MAX_SLICE_STOPS),
}).strict();

const dependencySchema = z.object({
  unit_lid: z.string().trim().min(1),
  depends_on: z.string().trim().min(1),
  prerequisite: anchoredTextSchema,
  application: anchoredTextSchema,
  rationale: z.string().trim().min(1).max(MAX_BOOK_STRUCTURE_TEXT_LEN),
}).strict();

const throughlineSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  summary: anchoredTextSchema,
  unit_lids: z.array(z.string().trim().min(1)).min(2).max(64),
  key_stop_ids: z.array(z.string().trim().min(1)).max(64),
}).strict();

const themeSynthesisResponseSchema = z.object({
  throughlines: z.array(throughlineSchema).max(MAX_THROUGHLINES),
  dependencies: z.array(dependencySchema).max(128),
}).strict();

const themeDraftSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  question: z.string().trim().min(1).max(400),
  unit_lids: z.array(z.string().trim().min(1)).min(2).max(24),
  key_stop_ids: z.array(z.string().trim().min(1)).max(32),
}).strict();

const themeClusterPlanResponseSchema = z.object({
  theme_drafts: z.array(themeDraftSchema).max(6),
}).strict();

const themeVerifyResponseSchema = z.object({
  keep: z.boolean(),
  throughline: throughlineSchema.optional(),
  dependencies: z.array(dependencySchema).max(32).default([]),
}).strict();

export interface AcceptedChapterCard {
  unit_lid: string;
  role: BookStructureSpineRole;
  summary: AnchoredText;
  key_stops: BookStructureKeyStop[];
  macro_stop_ids: string[];
  delivered_evidence_lids: string[];
}

interface AcceptedSliceObservation {
  unit_lid: string;
  slice_index: number;
  role_hint: BookStructureSpineRole;
  summary: AnchoredText;
  key_stops: BookStructureKeyStop[];
  delivered_evidence_lids: string[];
}

interface SelectedThemeDraft {
  ref: string;
  name: string;
  question: string;
  unit_lids: string[];
  key_stop_ids: string[];
}

interface VerifiedThemeOutcome {
  ref: string;
  keep: boolean;
  throughline?: z.infer<typeof throughlineSchema>;
  dependencies: Array<z.infer<typeof dependencySchema>>;
}

interface PersistedStructureState {
  version: "argument_book_structure_state.v1";
  source_digest: string;
  slices: Record<string, AcceptedSliceObservation>;
  chapters: Record<string, AcceptedChapterCard>;
  prior_throughline_stop_ids_by_unit?: Record<string, string[]>;
  direct_synthesis?: z.infer<typeof themeSynthesisResponseSchema>;
  cluster_plans: Record<string, Array<z.infer<typeof themeDraftSchema>>>;
  selected_drafts?: SelectedThemeDraft[];
  verified_themes: Record<string, VerifiedThemeOutcome>;
}

interface UnitDigest {
  unit_index: number;
  unit_lid: string;
  title: string;
  sections: Array<{ lid: string; title: string }>;
  allowed_evidence_lids: string[];
  semantic_highlights?: {
    claims?: Array<{ lid: string; name: string }>;
    formulas?: Array<{ lid: string; meaning: string }>;
  };
  excerpts: Array<{ lid: string; text: string }>;
  digest_tokens: number;
  digest_bytes: number;
  needs_slicing: boolean;
  slice_source_excerpts: Array<{ lid: string; text: string }>;
}

interface IssuedWaveRecord {
  id: string;
  slot: number;
  phase: "chapter_batch" | "chapter_slice" | "chapter_reduce" | "theme_synthesis" | "theme_cluster_plan" | "theme_verify";
  unit_lids?: string[];
  unit_lid?: string;
  slice_index?: number;
  cluster_id?: string;
  theme_ref?: string;
  allowed_by_unit: Record<string, string[]>;
}

const CHAPTER_BATCH_PROMPT = [
  "# BookStructure Grounded Chapter Selection (Batched)",
  "Read the supplied units once and return strict JSON only: {\"chapters\":[...]}.",
  "Match the manuscript's primary language (use Simplified Chinese when the manuscript is Chinese).",
  "Emit exactly one chapter entry per supplied unit in `units`, preserving `unit_lid`.",
  "Schema per chapter:",
  '{"unit_lid":string,"role":"setup"|"foundation"|"method"|"application"|"case"|"synthesis","summary":{"text":string,"evidence_lids":string[]},"key_stops":[{"id":string,"lid":string,"type":"definition"|"formula"|"claim"|"example"|"turning_point"|"warning"|"summary","title"?:string,"reason":{"text":string,"evidence_lids":string[]}}],"macro_stop_ids":string[]}',
  "Rules:",
  "1. `summary.evidence_lids`, `key_stop.lid`, and `key_stop.reason.evidence_lids` MUST come strictly from the `lid` values present in that unit's `excerpts` (`excerpts[].lid`). Never cite section headings (`sections[].lid`) or another unit's LIDs.",
  "2. Keep every `text` concise (<= 500 characters) and concrete: state the mechanism, applicable conditions/assumptions, and why it matters. Never write generic filler.",
  "3. Select at most 16 high-value `key_stops` per unit (empty array `[]` is valid for pure front-matter/orientation). `macro_stop_ids` selects 1 to 6 of this unit's `key_stops[].id` that anchor cross-chapter progression (`[]` when `key_stops` is empty).",
].join("\n");

const CHAPTER_SLICE_PROMPT = [
  "# BookStructure Large-Chapter Slice Observation",
  "Read this bounded slice of a large chapter and return strict JSON only:",
  '{"unit_lid":string,"slice_index":number,"role_hint":"setup"|"foundation"|"method"|"application"|"case"|"synthesis","summary":{"text":string,"evidence_lids":string[]},"key_stops":[{"id":string,"lid":string,"type":"definition"|"formula"|"claim"|"example"|"turning_point"|"warning"|"summary","title"?:string,"reason":{"text":string,"evidence_lids":string[]}}]}',
  "Match the manuscript's primary language. Cite ONLY `lid` values delivered in this slice's `excerpts` (`excerpts[].lid`). Select at most 12 grounded `key_stops` (`[]` if none). Keep every `text` <= 500 characters.",
].join("\n");

const CHAPTER_REDUCE_PROMPT = [
  "# BookStructure Large-Chapter Reduction",
  "Combine the accepted slice observations of this chapter into one final chapter card. Return strict JSON only:",
  '{"chapters":[{"unit_lid":string,"role":"setup"|"foundation"|"method"|"application"|"case"|"synthesis","summary":{"text":string,"evidence_lids":string[]},"key_stops":[{"id":string,"lid":string,"type":"definition"|"formula"|"claim"|"example"|"turning_point"|"warning"|"summary","title"?:string,"reason":{"text":string,"evidence_lids":string[]}}],"macro_stop_ids":string[]}]}',
  "Match the manuscript's primary language. Deduplicate overlapping stops (keep at most 24 `key_stops` and 1 to 6 `macro_stop_ids`) and cite ONLY `lid` and `evidence_lids` values that already appear inside `slice_observations`. Keep every `text` <= 500 characters.",
].join("\n");

const THEME_SYNTHESIS_PROMPT = [
  "# BookStructure Cross-Chapter Synthesis & Prerequisite Verification",
  "Given all chapters' grounded summaries, key stops, and verbatim source quotes, identify genuine cross-chapter throughlines (0 to 16) and verified chapter-level prerequisites. Return strict JSON only:",
  '{"throughlines":[{"id":string,"name":string,"summary":{"text":string,"evidence_lids":string[]},"unit_lids":string[],"key_stop_ids":string[]}],"dependencies":[{"unit_lid":string,"depends_on":string,"prerequisite":{"text":string,"evidence_lids":string[]},"application":{"text":string,"evidence_lids":string[]},"rationale":string}]}',
  "Rules:",
  "1. Match the manuscript's primary language. Do NOT connect chapters merely because they share a broad field. Standalone chapters with no real shared mechanism or evolving argument MUST NOT be forced into throughlines (`throughlines: []` and `dependencies: []` are valid).",
  "2. Every `throughline` requires at least 2 distinct `unit_lids`; `key_stop_ids` must copy exact global stop IDs (`<unit_lid>#<id>`) belonging to those `unit_lids`; `summary.evidence_lids` MUST include at least one delivered LID from EVERY `unit_lid` in `unit_lids`.",
  "3. Emit a `dependencies` item ONLY when `unit_lid` explicitly builds on, applies, or critiques a specific definition, formula, or conclusion from `depends_on`. `prerequisite.evidence_lids` MUST belong to `depends_on`'s `allowed_evidence_lids`, `application.evidence_lids` MUST belong to `unit_lid`'s `allowed_evidence_lids`, and `prerequisite` and `application` must describe their respective distinct endpoints (never copy identical text/LIDs). `depends_on` edges must not form cycles.",
  "4. Keep every `text` and `rationale` <= 500 characters.",
].join("\n");

const THEME_CLUSTER_PLAN_PROMPT = [
  "# BookStructure Multi-Chapter Theme Discovery",
  "Inspect this group of chapters and propose 0 to 6 genuine cross-chapter theme drafts where multiple chapters develop the same underlying mechanism, representation, or question. Return strict JSON only:",
  '{"theme_drafts":[{"id":string,"name":string,"question":string,"unit_lids":string[],"key_stop_ids":string[]}]}',
  "Match the manuscript's primary language. Each draft requires at least 2 distinct known `unit_lids` from this packet and exact stop IDs (`<unit_lid>#<id>`) from those chapters. Do not connect chapters on superficial topic similarity; `{\"theme_drafts\":[]}` is valid.",
].join("\n");

const THEME_VERIFY_PROMPT = [
  "# BookStructure Cross-Chapter Theme & Dependency Verification",
  "Verify one candidate cross-chapter theme against the delivered chapter cards and verbatim source quotes. Return strict JSON only:",
  '{"keep":boolean,"throughline"?:{"id":string,"name":string,"summary":{"text":string,"evidence_lids":string[]},"unit_lids":string[],"key_stop_ids":string[]},"dependencies":[{"unit_lid":string,"depends_on":string,"prerequisite":{"text":string,"evidence_lids":string[]},"application":{"text":string,"evidence_lids":string[]},"rationale":string}]}',
  "If the delivered quotes do not support a genuine shared mechanism across at least 2 chapters, return `{\"keep\":false,\"dependencies\":[]}`.",
  "When `keep` is true: `throughline.id` must equal `candidate_theme.ref`, `unit_lids` (>= 2) must be a subset of delivered chapters, `key_stop_ids` must belong to `unit_lids`, and `summary.evidence_lids` MUST cite at least one delivered LID from EVERY chapter in `unit_lids`. Verify `dependencies` with distinct `prerequisite` (`depends_on` LIDs) and `application` (`unit_lid` LIDs).",
].join("\n");

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
const waveDir = (workspace: string) => path.join(workspace, ".build", "argument-structure-wave");
const statePath = (workspace: string) => path.join(workspace, ".build", "argument-book-structure-state.json");

function writeJsonAtomic(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

interface CachedWorkspaceData {
  stamp: string;
  workspace: string;
  target: ReturnType<typeof resolveAutomaticBuildTarget>;
  source: string;
  base: ReadOnlyBase;
  units: BookStructureUnitSource[];
  allDigests: UnitDigest[];
  longRange: Array<{ concept_id?: string; lids?: string[] }>;
  sourceDigest: string;
  stateCache?: { size: number; mtimeMs: number; value: PersistedStructureState };
}

const workspaceDataCache = new Map<string, CachedWorkspaceData>();

function buildSectionLookup(base: ReadOnlyBase, source: string): Map<string, { lid: string; title: string }> {
  const byLid = new Map(base.lid_nodes.map(n => [n.lid, n]));
  const sectionByLid = new Map<string, { lid: string; title: string }>();
  for (const n of base.lid_nodes) {
    if (n.kind === "section" || n.kind === "chapter") {
      sectionByLid.set(n.lid, { lid: n.lid, title: bookStructureCanonicalTitle(n, byLid, source) });
    }
  }
  return sectionByLid;
}

function deepestEnclosingSection(
  leafLid: string,
  unitLid: string,
  unitTitle: string | undefined,
  sectionByLid: ReadonlyMap<string, { lid: string; title: string }>,
): { lid: string; title: string } {
  let cur = leafLid;
  while (cur.length >= unitLid.length) {
    if (cur === unitLid || cur.startsWith(unitLid + ".")) {
      const hit = sectionByLid.get(cur);
      if (hit) return hit;
    }
    const dot = cur.lastIndexOf(".");
    if (dot < 0) break;
    cur = cur.slice(0, dot);
  }
  return sectionByLid.get(unitLid) ?? { lid: unitLid, title: unitTitle ?? unitLid };
}

function loadWorkspaceData(input: ArgumentBookStructureInput): CachedWorkspaceData {
  const workspace = path.resolve(input.workspaceDir);
  const sourceFile = path.join(workspace, "source.txt");
  const baseFile = path.join(workspace, "base.json");
  const sStat = statSync(sourceFile);
  const bStat = statSync(baseFile);
  const stamp = `${input.bookId}:${sStat.size}:${sStat.mtimeMs}:${bStat.size}:${bStat.mtimeMs}`;
  const hit = workspaceDataCache.get(workspace);
  if (hit && hit.stamp === stamp) return hit;

  const target = resolveAutomaticBuildTarget(workspace, path.dirname(path.dirname(workspace)), { book_id: input.bookId });
  if (target.profile_id !== "technical_learning") throw new Error("argument-scoped structure requires a technical book");
  const source = readFileSync(sourceFile, "utf8");
  const base = readJson<ReadOnlyBase>(baseFile);
  const discoursePath = path.join(workspace, "discourse_index.json");
  const formulaPath = path.join(workspace, "formula_semantics.json");
  const longRangePath = path.join(workspace, "long_range_candidates.json");
  const discourseIndex = existsSync(discoursePath) ? readJson<TechnicalLearningDiscourseIndex>(discoursePath) : undefined;
  const formulaSidecar = existsSync(formulaPath) ? readJson<{ items: FormulaSemantics[] }>(formulaPath) : undefined;
  const longRange = existsSync(longRangePath)
    ? readJson<{ candidates?: Array<{ concept_id?: string; lids?: string[] }> }>(longRangePath).candidates ?? []
    : [];
  const units = buildBookStructureUnitSources({
    lidNodes: base.lid_nodes,
    source,
    graphNodes: base.graph_nodes,
    graphEdges: base.graph_edges,
    discourseIndex,
    formulaSemantics: formulaSidecar?.items,
    contentProfile: TECHNICAL_LEARNING_PROFILE,
  });
  const sectionByLid = buildSectionLookup(base, source);
  const allDigests = units.map((u, idx) => buildUnitDigest(u, idx, sectionByLid));
  const sourceDigest = sha256(
    JSON.stringify({
      book_id: input.bookId,
      source_sha: sha256(source),
      units: units.map(u => [u.unit_lid, u.leaf_lids]),
    }),
  );
  if (workspaceDataCache.size >= 8) {
    const oldest = workspaceDataCache.keys().next().value;
    if (oldest) workspaceDataCache.delete(oldest);
  }
  const entry: CachedWorkspaceData = { stamp, workspace, target, source, base, units, allDigests, longRange, sourceDigest };
  workspaceDataCache.set(workspace, entry);
  return entry;
}

function loadOrInitState(cached: CachedWorkspaceData): PersistedStructureState {
  const file = statePath(cached.workspace);
  if (existsSync(file)) {
    const st = statSync(file);
    if (
      cached.stateCache &&
      cached.stateCache.size === st.size &&
      cached.stateCache.mtimeMs === st.mtimeMs &&
      cached.stateCache.value.source_digest === cached.sourceDigest
    ) {
      return cached.stateCache.value;
    }
    const saved = readJson<PersistedStructureState>(file);
    if (saved.version === "argument_book_structure_state.v1" && saved.source_digest === cached.sourceDigest) {
      cached.stateCache = { size: st.size, mtimeMs: st.mtimeMs, value: saved };
      return saved;
    }
  }
  const fresh: PersistedStructureState = {
    version: "argument_book_structure_state.v1",
    source_digest: cached.sourceDigest,
    slices: {},
    chapters: {},
    cluster_plans: {},
    verified_themes: {},
  };
  cached.stateCache = undefined;
  return fresh;
}

function saveState(cached: CachedWorkspaceData, state: PersistedStructureState) {
  const file = statePath(cached.workspace);
  writeJsonAtomic(file, state);
  const st = statSync(file);
  cached.stateCache = { size: st.size, mtimeMs: st.mtimeMs, value: state };
}

function buildUnitDigest(
  unit: BookStructureUnitSource,
  unitIndex: number,
  sectionByLid: ReadonlyMap<string, { lid: string; title: string }>,
): UnitDigest {
  const sectionByLeaf = new Map<string, { lid: string; title: string }>();
  const uniqueSections = new Map<string, { lid: string; title: string }>();
  for (const lid of unit.leaf_lids) {
    const sec = deepestEnclosingSection(lid, unit.unit_lid, unit.title, sectionByLid);
    sectionByLeaf.set(lid, sec);
    if (!uniqueSections.has(sec.lid)) uniqueSections.set(sec.lid, sec);
  }
  const sections = [...uniqueSections.values()];
  const bodyExcerpts = unit.excerpts.filter(e => isStructureBodyExcerpt(e.text));
  const usableExcerpts = bodyExcerpts.length > 0
    ? bodyExcerpts
    : unit.excerpts.filter(e => e.text.trim().length > 0);
  const fallbackExcerpts = usableExcerpts.length > 0
    ? usableExcerpts
    : unit.leaf_lids.slice(0, 1).map(lid => ({ lid, text: unit.title ?? lid }));

  const hasSidecarSignals =
    unit.discourse_items.length > 0 || unit.formula_semantics.length > 0 || unit.graph_nodes.length > 0;
  const rawSerialized = JSON.stringify(fallbackExcerpts);
  const rawRenderedBytes = Buffer.byteLength(rawSerialized, "utf8");
  const rawTokens = estimateTokens(rawSerialized);

  const claims = unit.graph_nodes
    .filter(n => n.type === "claim" && n.source_lid)
    .slice(0, 24)
    .map(n => ({ lid: n.source_lid!, name: n.name.slice(0, 160) }));
  const formulas = unit.formula_semantics
    .slice(0, 20)
    .map(f => ({ lid: f.formula_lid, meaning: f.composition.meaning.slice(0, 200) }));

  // Compress long chapters when Stage 1 semantic signals already anchor every paragraph/formula
  let selectedExcerpts = fallbackExcerpts;
  let sliceSourceExcerpts = fallbackExcerpts;
  if (hasSidecarSignals && (rawTokens > 3_000 || rawRenderedBytes > 12_000)) {
    const priorityLids = new Set<string>();
    for (const e of fallbackExcerpts.slice(0, 2)) priorityLids.add(e.lid);
    for (const e of fallbackExcerpts.slice(-2)) priorityLids.add(e.lid);
    const seenSections = new Set<string>();
    for (const e of fallbackExcerpts) {
      if (seenSections.size >= 48) break;
      const sec = sectionByLeaf.get(e.lid)?.lid;
      if (sec && !seenSections.has(sec)) {
        seenSections.add(sec);
        priorityLids.add(e.lid);
      }
    }
    for (const c of claims) priorityLids.add(c.lid);
    for (const f of unit.formula_semantics) {
      priorityLids.add(f.formula_lid);
      for (const clid of f.composition.evidence_lids.slice(0, 2)) priorityLids.add(clid);
    }
    const discourseByLid = new Map(unit.discourse_items.map(d => [d.lid, d]));
    for (const d of unit.discourse_items) {
      if (priorityLids.size >= 64) break;
      if (d.relations.length > 0) priorityLids.add(d.lid);
    }
    const condensedAll = fallbackExcerpts.map(e => {
      if (priorityLids.has(e.lid)) {
        return e.text.length <= 360 ? e : { lid: e.lid, text: `${e.text.slice(0, 340)} …` };
      }
      if (e.text.length <= 160) return e;
      const d = discourseByLid.get(e.lid);
      const summary = d?.local_summary ?? d?.local_function;
      const condensed = summary ? `${e.text.slice(0, 140)} … [${summary}]` : `${e.text.slice(0, 160)} …`;
      return { lid: e.lid, text: condensed };
    });
    sliceSourceExcerpts = condensedAll;
    // For moderate multi-section chapters (<= ~350 raw leaves), retain priority anchors + strided body context in 1 shot;
    // truly massive Part-level chapters (> 350 body leaves, e.g. 30+ sub-articles) keep full condensedAll so needs_slicing slices them cleanly.
    if (condensedAll.length > 96 && fallbackExcerpts.length <= 360) {
      const keep = new Set<string>(priorityLids);
      const targetTotal = Math.min(110, Math.max(96, priorityLids.size + 24));
      const nonPriority = condensedAll.filter(e => !keep.has(e.lid));
      const budget = Math.max(0, targetTotal - keep.size);
      if (budget > 0 && nonPriority.length > 0) {
        const step = Math.max(1, nonPriority.length / budget);
        for (let i = 0; i < budget && Math.floor(i * step) < nonPriority.length; i++) {
          keep.add(nonPriority[Math.floor(i * step)].lid);
        }
      }
      selectedExcerpts = condensedAll.filter(e => keep.has(e.lid));
    } else {
      selectedExcerpts = condensedAll;
    }
  }

  const boundedSections = sections.slice(0, 64);
  const digestPayload = JSON.stringify({
    unit_lid: unit.unit_lid,
    title: unit.title,
    sections: boundedSections,
    claims,
    formulas,
    excerpts: selectedExcerpts,
  });
  const digestTokens = estimateTokens(digestPayload);
  const digestBytes = Buffer.byteLength(digestPayload, "utf8");
  const needsSlicing =
    digestTokens > MAX_SINGLE_UNIT_DIGEST_TOKENS ||
    digestBytes > MAX_SINGLE_UNIT_DIGEST_BYTES;

  return {
    unit_index: unitIndex,
    unit_lid: unit.unit_lid,
    title: unit.title ?? "未命名单元",
    sections: boundedSections,
    allowed_evidence_lids: selectedExcerpts.map(e => e.lid),
    ...((claims.length || formulas.length) ? {
      semantic_highlights: {
        ...(claims.length ? { claims } : {}),
        ...(formulas.length ? { formulas } : {}),
      },
    } : {}),
    excerpts: selectedExcerpts,
    digest_tokens: digestTokens,
    digest_bytes: digestBytes,
    needs_slicing: needsSlicing,
    slice_source_excerpts: sliceSourceExcerpts,
  };
}

function sliceOversizedUnit(digest: UnitDigest): Array<{ slice_index: number; excerpts: Array<{ lid: string; text: string }> }> {
  const slices: Array<{ slice_index: number; excerpts: Array<{ lid: string; text: string }> }> = [];
  let current: Array<{ lid: string; text: string }> = [];
  let currentTokens = 0;
  let currentBytes = 0;
  for (const excerpt of digest.slice_source_excerpts) {
    const t = estimateTokens(excerpt.text) + 12;
    const b = Buffer.byteLength(excerpt.text, "utf8") + 40;
    if (
      current.length > 0 &&
      (current.length >= MAX_SLICE_LEAVES || currentTokens + t > MAX_SLICE_TOKENS || currentBytes + b > MAX_SLICE_BYTES)
    ) {
      slices.push({ slice_index: slices.length, excerpts: current });
      current = [];
      currentTokens = 0;
      currentBytes = 0;
    }
    current.push(excerpt);
    currentTokens += t;
    currentBytes += b;
  }
  if (current.length > 0) slices.push({ slice_index: slices.length, excerpts: current });
  return slices;
}

function outlineWindowForUnits(allUnits: UnitDigest[], batchUnits: UnitDigest[]) {
  if (allUnits.length <= 60) {
    return allUnits.map(u => ({ unit_lid: u.unit_lid, title: u.title }));
  }
  const indices = batchUnits.map(u => u.unit_index);
  const minIdx = Math.max(0, Math.min(...indices) - 10);
  const maxIdx = Math.min(allUnits.length, Math.max(...indices) + 11);
  return allUnits.slice(minIdx, maxIdx).map(u => ({ unit_lid: u.unit_lid, title: u.title }));
}

function renderChapterBatchPayload(allUnits: UnitDigest[], batchUnits: UnitDigest[]): string {
  return JSON.stringify({
    phase: "chapter_batch",
    book_outline: outlineWindowForUnits(allUnits, batchUnits),
    units: batchUnits.map(u => ({
      unit_lid: u.unit_lid,
      title: u.title,
      sections: u.sections,
      ...(u.semantic_highlights ? { semantic_highlights: u.semantic_highlights } : {}),
      excerpts: u.excerpts,
    })),
  }) + "\n";
}

function globalStopId(unitLid: string, localId: string): string {
  const prefix = `${unitLid}#`;
  return localId.startsWith(prefix) ? localId : `${prefix}${localId}`;
}

function validateCardAgainstAllowed(
  card: z.infer<typeof chapterCardSchema>,
  expectedUnitLid: string,
  allowedLids: ReadonlySet<string>,
): AcceptedChapterCard {
  if (card.unit_lid !== expectedUnitLid) {
    throw new Error(`chapter unit_lid ${card.unit_lid} does not match expected ${expectedUnitLid}`);
  }
  if (card.summary.evidence_lids.some(lid => !allowedLids.has(lid))) {
    const invalid = card.summary.evidence_lids.filter(lid => !allowedLids.has(lid));
    throw new Error(`chapter ${expectedUnitLid} summary cites undelivered/heading LID(s): ${invalid.join(", ")}`);
  }
  const stopIds = new Set<string>();
  const deliveredUnion = new Set<string>(card.summary.evidence_lids);
  const keyStops: BookStructureKeyStop[] = card.key_stops.map(stop => {
    const gid = globalStopId(expectedUnitLid, stop.id);
    if (stopIds.has(gid)) throw new Error(`duplicate key_stop id ${stop.id} in chapter ${expectedUnitLid}`);
    if (!allowedLids.has(stop.lid)) {
      throw new Error(`key_stop ${stop.id} in chapter ${expectedUnitLid} cites invalid lid ${stop.lid}`);
    }
    if (stop.reason.evidence_lids.some(lid => !allowedLids.has(lid))) {
      const invalid = stop.reason.evidence_lids.filter(lid => !allowedLids.has(lid));
      throw new Error(`key_stop ${stop.id} in chapter ${expectedUnitLid} cites undelivered LID(s): ${invalid.join(", ")}`);
    }
    stopIds.add(gid);
    const mergedEvidence = [...new Set([stop.lid, ...stop.reason.evidence_lids])];
    for (const lid of mergedEvidence) deliveredUnion.add(lid);
    return {
      id: gid,
      lid: stop.lid,
      type: stop.type as BookStructureKeyStopType,
      ...(stop.title ? { title: stop.title } : {}),
      reason: { text: stop.reason.text, evidence_lids: mergedEvidence },
    };
  });

  const requestedMacro = (card.macro_stop_ids ?? []).map(id => globalStopId(expectedUnitLid, id));
  if (new Set(requestedMacro).size !== requestedMacro.length) {
    throw new Error(`duplicate macro_stop_ids in chapter ${expectedUnitLid}`);
  }
  if (requestedMacro.some(id => !stopIds.has(id))) {
    throw new Error(`macro_stop_ids in chapter ${expectedUnitLid} must reference its own key_stops`);
  }
  const macroStopIds = requestedMacro.length > 0
    ? requestedMacro
    : keyStops.slice(0, Math.min(4, keyStops.length)).map(s => s.id);

  return {
    unit_lid: expectedUnitLid,
    role: card.role,
    summary: {
      text: card.summary.text,
      evidence_lids: [...new Set(card.summary.evidence_lids)],
    },
    key_stops: keyStops,
    macro_stop_ids: macroStopIds,
    delivered_evidence_lids: [...allowedLids].sort(),
  };
}

function selectRepresentativeStops(
  card: AcceptedChapterCard,
  priorThroughlineStopIds: readonly string[],
  limit: number,
): BookStructureKeyStop[] {
  if (card.key_stops.length <= limit) return card.key_stops;
  const byId = new Map(card.key_stops.map(s => [s.id, s] as const));
  const selected: BookStructureKeyStop[] = [];
  const chosenIds = new Set<string>();
  const pushId = (id: string) => {
    if (selected.length >= limit || chosenIds.has(id)) return;
    const hit = byId.get(id);
    if (hit) {
      chosenIds.add(id);
      selected.push(hit);
    }
  };

  // Priority ①: macro_stop_ids
  for (const id of card.macro_stop_ids) pushId(id);
  // Priority ②: stops previously cited in cross-chapter throughlines
  for (const id of priorThroughlineStopIds) pushId(id);
  // Priority ③: uniform distribution across subsections / remaining stops
  if (selected.length < limit) {
    const remaining = card.key_stops.filter(s => !chosenIds.has(s.id));
    // First pick up to 1 stop per distinct sub-article prefix (e.g. "1.12.5") evenly spaced
    const bySubsection = new Map<string, BookStructureKeyStop[]>();
    for (const stop of remaining) {
      const subKey = stop.lid.split(".").slice(0, 3).join(".");
      let bucket = bySubsection.get(subKey);
      if (!bucket) {
        bucket = [];
        bySubsection.set(subKey, bucket);
      }
      bucket.push(stop);
    }
    const subFirsts = [...bySubsection.values()].map(b => b[0]);
    const budget1 = limit - selected.length;
    if (subFirsts.length > 0 && budget1 > 0) {
      const step = Math.max(1, subFirsts.length / budget1);
      for (let i = 0; i < budget1 && Math.floor(i * step) < subFirsts.length; i++) {
        pushId(subFirsts[Math.floor(i * step)].id);
      }
    }
    // Fill any remaining slots with uniform stride over left-over stops
    if (selected.length < limit) {
      const stillLeft = remaining.filter(s => !chosenIds.has(s.id));
      const budget2 = limit - selected.length;
      if (stillLeft.length > 0 && budget2 > 0) {
        const step = Math.max(1, stillLeft.length / budget2);
        for (let i = 0; i < budget2 && Math.floor(i * step) < stillLeft.length; i++) {
          pushId(stillLeft[Math.floor(i * step)].id);
        }
      }
    }
  }

  // Preserve reading order within card.key_stops
  const orderMap = new Map(card.key_stops.map((s, idx) => [s.id, idx] as const));
  return selected.sort((a, b) => orderMap.get(a.id)! - orderMap.get(b.id)!);
}

function buildChapterExcerptsForSynthesis(
  card: AcceptedChapterCard,
  unitByLid: ReadonlyMap<string, BookStructureUnitSource>,
  priorThroughlineStopIds: readonly string[] = [],
  maxStops = MAX_CHAPTER_STOPS,
  maxQuoteItems = 24,
  maxQuoteChars = 480,
) {
  const unit = unitByLid.get(card.unit_lid)!;
  const excerptMap = new Map(unit.excerpts.map(e => [e.lid, e.text]));
  const cappedStops = selectRepresentativeStops(card, priorThroughlineStopIds, maxStops);
  const cappedStopIds = new Set(cappedStops.map(s => s.id));

  const focusStopSet = new Set<string>();
  for (const id of card.macro_stop_ids) {
    if (cappedStopIds.has(id)) focusStopSet.add(id);
  }
  for (const id of priorThroughlineStopIds) {
    if (cappedStopIds.has(id)) focusStopSet.add(id);
  }
  for (const s of cappedStops) {
    if (focusStopSet.size >= Math.min(cappedStops.length, maxStops)) break;
    focusStopSet.add(s.id);
  }
  if (focusStopSet.size === 0) {
    for (const s of cappedStops.slice(0, 6)) focusStopSet.add(s.id);
  }

  const shownStops = cappedStops.filter(s => focusStopSet.has(s.id));
  const citedLids = new Set<string>(card.summary.evidence_lids);
  // First ensure primary stop.lid for every focus stop is cited within maxQuoteItems
  for (const s of shownStops) {
    if (citedLids.size >= maxQuoteItems) break;
    citedLids.add(s.lid);
  }
  for (const s of shownStops) {
    for (const lid of s.reason.evidence_lids) {
      if (citedLids.size >= maxQuoteItems) break;
      citedLids.add(lid);
    }
  }
  // Always ensure at least the opening body leaf is available if summary/stops were sparse
  for (const e of unit.excerpts) {
    if (citedLids.size >= Math.min(8, maxQuoteItems)) break;
    if (isStructureBodyExcerpt(e.text)) citedLids.add(e.lid);
  }
  const quotes = [...citedLids]
    .filter(lid => excerptMap.has(lid))
    .map(lid => ({ lid, text: excerptMap.get(lid)!.slice(0, maxQuoteChars) }));
  const allowedEvidenceLids = quotes.map(q => q.lid);
  return {
    unit_lid: card.unit_lid,
    title: unit.title ?? "未命名单元",
    role: card.role,
    summary: card.summary,
    key_stops: cappedStops.map(s => ({
      id: s.id,
      lid: s.lid,
      type: s.type,
      ...(s.title ? { title: s.title } : {}),
      reason: {
        text: s.reason.text.length > 320 ? `${s.reason.text.slice(0, 316)} …` : s.reason.text,
        evidence_lids: s.reason.evidence_lids,
      },
    })),
    allowed_evidence_lids: allowedEvidenceLids,
    source_quotes: quotes,
  };
}

function fitThemeVerifyPayload(
  draft: SelectedThemeDraft,
  unitByLid: ReadonlyMap<string, BookStructureUnitSource>,
  cards: Record<string, AcceptedChapterCard>,
  priorByUnit: Record<string, string[]>,
  defaultEntryByLid: ReadonlyMap<string, ReturnType<typeof buildChapterExcerptsForSynthesis>>,
) {
  let chaptersForDraft = draft.unit_lids.map(lid => defaultEntryByLid.get(lid)!);
  let payload = JSON.stringify({ phase: "theme_verify", candidate_theme: draft, chapters: chaptersForDraft }) + "\n";
  if (Buffer.byteLength(payload, "utf8") <= MAX_DIRECT_SYNTHESIS_BYTES) {
    return { chaptersForDraft, payload };
  }
  const draftStopsSet = new Set(draft.key_stop_ids);
  for (const [maxStops, maxQuotes, maxChars] of [
    [12, 10, 320],
    [8, 6, 240],
    [4, 4, 180],
  ] as const) {
    chaptersForDraft = draft.unit_lids.map(lid => {
      const card = cards[lid];
      const priority = [
        ...card.key_stops.filter(s => draftStopsSet.has(s.id)).map(s => s.id),
        ...(priorByUnit[lid] ?? []),
      ];
      return buildChapterExcerptsForSynthesis(card, unitByLid, priority, maxStops, maxQuotes, maxChars);
    });
    payload = JSON.stringify({ phase: "theme_verify", candidate_theme: draft, chapters: chaptersForDraft }) + "\n";
    if (Buffer.byteLength(payload, "utf8") <= MAX_DIRECT_SYNTHESIS_BYTES) {
      return { chaptersForDraft, payload };
    }
  }
  return { chaptersForDraft, payload };
}

function tokenizeForAffinity(text: string): string[] {
  const lower = text.toLowerCase();
  const latin = lower.match(/[a-z0-9_]{3,}/gu) ?? [];
  const cjk = lower.match(/[\u4e00-\u9fff]{2,4}/gu) ?? [];
  return [...latin, ...cjk];
}

function buildClusterUnitsList(
  unitOrder: string[],
  cards: Record<string, AcceptedChapterCard>,
  unitByLid: ReadonlyMap<string, BookStructureUnitSource>,
  longRange: Array<{ concept_id?: string; lids?: string[] }>,
): Array<{ id: string; unit_lids: string[] }> {
  const clusters: Array<{ id: string; unit_lids: string[] }> = [];
  for (let start = 0; start < unitOrder.length; start += CLUSTER_WINDOW_STRIDE) {
    const slice = unitOrder.slice(start, start + CLUSTER_WINDOW_UNITS);
    if (slice.length >= 2) {
      clusters.push({ id: `window-${clusters.length}`, unit_lids: slice });
    }
    if (start + CLUSTER_WINDOW_UNITS >= unitOrder.length) break;
  }

  // Add up to MAX_AFFINITY_CLUSTERS cross-window clusters using shared long-range concepts & title/stop tokens
  const leafToUnit = new Map<string, string>();
  for (const lid of unitOrder) {
    const u = unitByLid.get(lid);
    if (u) for (const leaf of u.leaf_lids) leafToUnit.set(leaf, lid);
  }
  const bucketUnits = new Map<string, Set<string>>();
  for (const item of longRange) {
    if (!item.concept_id || !Array.isArray(item.lids)) continue;
    const touched = new Set<string>();
    for (const l of item.lids) {
      const u = leafToUnit.get(l);
      if (u) touched.add(u);
    }
    if (touched.size >= 2 && touched.size <= 24) {
      bucketUnits.set(`concept:${item.concept_id}`, touched);
    }
  }
  const inverted = new Map<string, Set<string>>();
  for (const lid of unitOrder) {
    const card = cards[lid];
    const title = unitByLid.get(lid)?.title ?? "";
    const toks = new Set(tokenizeForAffinity(`${title} ${card.summary.text}`));
    for (const tok of toks) {
      let set = inverted.get(tok);
      if (!set) { set = new Set(); inverted.set(tok, set); }
      set.add(lid);
    }
  }
  for (const [tok, set] of inverted) {
    if (set.size >= 3 && set.size <= 20) {
      bucketUnits.set(`term:${tok}`, set);
    }
  }
  const unitIndexByLid = new Map(unitOrder.map((u, idx) => [u, idx]));
  const rankedBuckets = [...bucketUnits.entries()]
    .map(([key, set]) => {
      const ordered = [...set]
        .filter(u => unitIndexByLid.has(u))
        .sort((a, b) => unitIndexByLid.get(a)! - unitIndexByLid.get(b)!);
      const span = ordered.length >= 2
        ? unitIndexByLid.get(ordered.at(-1)!)! - unitIndexByLid.get(ordered[0])!
        : 0;
      return { key, ordered, score: span * Math.min(ordered.length, 10) };
    })
    .filter(b => b.score > CLUSTER_WINDOW_UNITS)
    .sort((a, b) => b.score - a.score);

  const chosenAffinity: Array<{ id: string; unit_lids: string[] }> = [];
  for (const b of rankedBuckets) {
    if (chosenAffinity.length >= MAX_AFFINITY_CLUSTERS) break;
    const overlap = chosenAffinity.some(prev => {
      const prevSet = new Set(prev.unit_lids);
      const shared = b.ordered.filter(u => prevSet.has(u)).length;
      return shared / Math.min(prev.unit_lids.length, b.ordered.length) > 0.6;
    });
    if (!overlap) {
      chosenAffinity.push({ id: `affinity-${chosenAffinity.length}`, unit_lids: b.ordered });
    }
  }
  return [...clusters, ...chosenAffinity];
}

function selectTopThemeDrafts(
  unitOrder: string[],
  cards: Record<string, AcceptedChapterCard>,
  clusterPlans: Record<string, Array<z.infer<typeof themeDraftSchema>>>,
): SelectedThemeDraft[] {
  const unitSet = new Set(unitOrder);
  const stopOwner = new Map<string, string>();
  for (const lid of unitOrder) {
    for (const s of cards[lid].key_stops) stopOwner.set(s.id, lid);
  }
  const raw = Object.entries(clusterPlans)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([clusterId, drafts]) => drafts.map((d, idx) => ({ clusterId, idx, d })));

  const merged: SelectedThemeDraft[] = [];
  for (const { clusterId, idx, d } of raw) {
    const cleanUnits = unitOrder.filter(u => unitSet.has(u) && d.unit_lids.includes(u));
    if (cleanUnits.length < 2) continue;
    const cleanStops = [...new Set(d.key_stop_ids.filter(id => cleanUnits.includes(stopOwner.get(id) ?? "")))];
    // Merge drafts with >= 70% chapter overlap
    const existing = merged.find(m => {
      const mSet = new Set(m.unit_lids);
      const inter = cleanUnits.filter(u => mSet.has(u)).length;
      return inter / Math.min(m.unit_lids.length, cleanUnits.length) >= 0.7;
    });
    if (existing) {
      existing.unit_lids = unitOrder.filter(u => existing.unit_lids.includes(u) || cleanUnits.includes(u)).slice(0, 24);
      existing.key_stop_ids = [...new Set([...existing.key_stop_ids, ...cleanStops])].slice(0, 32);
    } else {
      merged.push({
        ref: `theme-${merged.length}-${clusterId}-${idx}`,
        name: d.name,
        question: d.question,
        unit_lids: cleanUnits.slice(0, 24),
        key_stop_ids: cleanStops,
      });
    }
  }
  return merged
    .sort((a, b) => b.unit_lids.length - a.unit_lids.length || a.ref.localeCompare(b.ref))
    .slice(0, MAX_THROUGHLINES)
    .map((m, i) => ({ ...m, ref: `theme-${i}` }));
}

function hasDependencyCycle(unitOrder: string[], edges: Array<{ unit_lid: string; depends_on: string }>): boolean {
  const adj = new Map<string, string[]>(unitOrder.map(u => [u, []]));
  for (const e of edges) {
    adj.get(e.unit_lid)?.push(e.depends_on);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const dfs = (u: string): boolean => {
    color.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) return true;
      if (c === 0 && dfs(v)) return true;
    }
    color.set(u, 2);
    return false;
  };
  for (const u of unitOrder) {
    if ((color.get(u) ?? 0) === 0 && dfs(u)) return true;
  }
  return false;
}

function validateThroughlineAndDependencies(
  throughlines: Array<z.infer<typeof throughlineSchema>>,
  dependencies: Array<z.infer<typeof dependencySchema>>,
  allowedByUnit: Record<string, string[]>,
  cards: Record<string, AcceptedChapterCard>,
  unitOrder: string[],
) {
  const allowedSets = new Map(Object.entries(allowedByUnit).map(([u, lids]) => [u, new Set(lids)]));
  const stopOwner = new Map<string, string>();
  for (const [u, card] of Object.entries(cards)) {
    for (const s of card.key_stops) stopOwner.set(s.id, u);
  }

  const seenThemeIds = new Set<string>();
  for (const t of throughlines) {
    if (seenThemeIds.has(t.id)) throw new Error(`duplicate throughline id: ${t.id}`);
    seenThemeIds.add(t.id);
    const distinctUnits = [...new Set(t.unit_lids)];
    if (distinctUnits.length !== t.unit_lids.length || distinctUnits.length < 2) {
      throw new Error(`throughline ${t.id} requires at least 2 distinct unit_lids`);
    }
    for (const u of distinctUnits) {
      if (!allowedSets.has(u)) throw new Error(`throughline ${t.id} references unknown/undelivered unit ${u}`);
    }
    for (const stopId of t.key_stop_ids) {
      const owner = stopOwner.get(stopId);
      if (!owner || !distinctUnits.includes(owner)) {
        throw new Error(`throughline ${t.id} references stop ${stopId} outside its unit_lids`);
      }
    }
    const unionAllowed = new Set(distinctUnits.flatMap(u => [...(allowedSets.get(u) ?? [])]));
    if (t.summary.evidence_lids.some(lid => !unionAllowed.has(lid))) {
      throw new Error(`throughline ${t.id} summary cites undelivered evidence LID`);
    }
    for (const u of distinctUnits) {
      const uAllowed = allowedSets.get(u)!;
      if (!t.summary.evidence_lids.some(lid => uAllowed.has(lid))) {
        throw new Error(`throughline ${t.id} summary must cite delivered evidence from every member chapter (${u})`);
      }
    }
  }

  for (const d of dependencies) {
    if (d.unit_lid === d.depends_on) throw new Error(`self-dependency on ${d.unit_lid}`);
    const targetSet = allowedSets.get(d.unit_lid);
    const depSet = allowedSets.get(d.depends_on);
    if (!targetSet || !depSet) {
      throw new Error(`dependency ${d.unit_lid} -> ${d.depends_on} references undelivered unit`);
    }
    if (isDeepStrictEqual(d.prerequisite, d.application) || d.prerequisite.text.trim() === d.application.text.trim()) {
      throw new Error(`dependency ${d.unit_lid} -> ${d.depends_on} must distinguish prerequisite and application`);
    }
    if (d.prerequisite.evidence_lids.some(lid => !depSet.has(lid))) {
      throw new Error(`dependency prerequisite for ${d.depends_on} cites undelivered/foreign LID`);
    }
    if (d.application.evidence_lids.some(lid => !targetSet.has(lid))) {
      throw new Error(`dependency application for ${d.unit_lid} cites undelivered/foreign LID`);
    }
  }

  if (hasDependencyCycle(unitOrder, dependencies)) {
    throw new Error("cross-chapter dependencies must form a directed acyclic graph (cycle detected)");
  }
}

function finalizeAndPublishStructure(
  workspace: string,
  rootDir: string,
  bookId: string,
  base: ReadOnlyBase,
  units: BookStructureUnitSource[],
  state: PersistedStructureState,
  throughlinesRaw: Array<z.infer<typeof throughlineSchema>>,
  dependenciesRaw: Array<z.infer<typeof dependencySchema>>,
) {
  const unitOrder = units.map(u => u.unit_lid);
  const stopIdMap = new Map<string, string>();
  const keyStops: BookStructureKeyStop[] = [];
  for (const uLid of unitOrder) {
    const card = state.chapters[uLid];
    if (!card) throw new Error(`missing accepted chapter card for ${uLid}`);
    for (const stop of card.key_stops) {
      if (stopIdMap.has(stop.id)) continue;
      const pubId = `stop-${keyStops.length}`;
      stopIdMap.set(stop.id, pubId);
      keyStops.push({
        id: pubId,
        lid: stop.lid,
        type: stop.type,
        ...(stop.title ? { title: stop.title } : {}),
        reason: structuredClone(stop.reason),
      });
    }
  }

  // Keep DAG-safe deduplicated dependencies
  const acceptedDeps: Array<{ unit_lid: string; depends_on: string }> = [];
  for (const d of dependenciesRaw) {
    if (acceptedDeps.some(x => x.unit_lid === d.unit_lid && x.depends_on === d.depends_on)) continue;
    const trial = [...acceptedDeps, { unit_lid: d.unit_lid, depends_on: d.depends_on }];
    if (!hasDependencyCycle(unitOrder, trial)) {
      acceptedDeps.push({ unit_lid: d.unit_lid, depends_on: d.depends_on });
    }
  }

  const spine = unitOrder.map(uLid => {
    const card = state.chapters[uLid];
    const deps = acceptedDeps.filter(d => d.unit_lid === uLid).map(d => d.depends_on);
    const chosenIds = (card.macro_stop_ids.length ? card.macro_stop_ids : card.key_stops.map(s => s.id))
      .map(id => stopIdMap.get(id))
      .filter((id): id is string => Boolean(id));
    return {
      lid: uLid,
      role: card.role,
      summary: structuredClone(card.summary),
      key_stop_ids: [...new Set(chosenIds)],
      depends_on: deps,
    };
  });

  const throughlines: BookStructureThroughline[] = throughlinesRaw.slice(0, MAX_THROUGHLINES).map((t, idx) => ({
    id: `line-${idx}`,
    name: t.name,
    summary: structuredClone(t.summary),
    lids: unitOrder.filter(u => t.unit_lids.includes(u)),
    key_stop_ids: [...new Set(t.key_stop_ids.map(id => stopIdMap.get(id)).filter((id): id is string => Boolean(id)))],
  }));

  const candidate: BookStructureCandidate = { spine, throughlines, key_stops: keyStops };
  const allItems = [...spine.map(s => s.summary), ...keyStops.map(k => k.reason), ...throughlines.map(t => t.summary)];
  const qualityDecision = evaluateAutomaticBuildQualityFloor({
    stage: "book_structure",
    quality_profile: "full",
    eligible_units: unitOrder.length,
    grounded_units: spine.filter(s => s.summary.evidence_lids.length > 0).length,
    total_items: allItems.length,
    low_information_items: allItems.reduce((sum, item) => sum + lowInformationItems(item), 0),
  });
  if (qualityDecision.status !== "passed") {
    throw new Error(`BookStructure quality_below_floor: ${qualityDecision.violations.join(", ")}`);
  }

  const header = buildReproducibleProfileArtifactHeader({ book_id: bookId, content_profile: "technical_learning" });
  const built = buildBookStructureSidecar(header, candidate, base.lid_nodes);
  if (built.dropped.length) {
    throw new Error(`invalid BookStructure public reference: ${built.dropped[0].id} (${built.dropped[0].reason})`);
  }
  BookStructureSidecarZ.parse(built.sidecar);

  const totalLeaves = units.reduce((sum, u) => sum + u.leaf_lids.length, 0);
  const qualityReportPath = path.join(workspace, ".build", "automatic-build", "v2", "quality", "book_structure.json");
  writeJsonAtomic(qualityReportPath, {
    version: "automatic_build_stage_quality_report.v2",
    stage: "book_structure",
    quality_profile: "full",
    gate_status: "passed",
    book_structure_publication: "published",
    book_structure_leaf_coverage: {
      chapters: unitOrder.length,
      expected: totalLeaves,
      covered: totalLeaves,
      gaps: 0,
      overlaps: 0,
    },
    accounting: {
      total_units: unitOrder.length,
      eligible_units: unitOrder.length,
      skipped_units: 0,
      committed_units: unitOrder.length,
    },
    integrity: { status: "passed", violations: [] },
    quality: qualityDecision,
  });

  const provenanceFile = path.join(workspace, "incremental_provenance.json");
  if (existsSync(provenanceFile)) {
    const provenance = IncrementalProvenanceV1Z.parse(readJson<IncrementalProvenanceV1>(provenanceFile));
    const sectionByLid = buildSectionLookup(base, readFileSync(path.join(workspace, "source.txt"), "utf8"));
    const allDigests = units.map((u, idx) => buildUnitDigest(u, idx, sectionByLid));
    const nextSlices: IncrementalProvenanceV1["structure_slices"] = {};
    for (const digest of allDigests) {
      if (!digest.needs_slicing) continue;
      for (const s of sliceOversizedUnit(digest)) {
        const key = `${digest.unit_lid}:${s.slice_index}`;
        const obs = state.slices[key];
        if (!obs) continue;
        nextSlices[key] = {
          slice_leaf_lids: s.excerpts.map(e => e.lid),
          role_hint: obs.role_hint,
          summary: structuredClone(obs.summary),
          key_stops: structuredClone(obs.key_stops),
          delivered_evidence_lids: [...obs.delivered_evidence_lids],
        };
      }
    }
    provenance.structure_slices = nextSlices;
    writeJsonAtomic(provenanceFile, IncrementalProvenanceV1Z.parse(provenance));
  }

  writeFileSync(path.join(workspace, "book_structure.json"), JSON.stringify(built.sidecar, null, 2));
  const privateBuild = path.join(workspace, ".build");
  const archiveBuild = path.join(rootDir, "book-structure-build");
  workspaceDataCache.delete(workspace);
  if (existsSync(privateBuild)) {
    renameSync(privateBuild, archiveBuild);
  }
}

/**
 * Pre-populate PersistedStructureState with unchanged chapter cards (Layer 1) and unchanged
 * oversized-unit slice observations (Layer 2) from a previous published release.
 */
export function seedArgumentBookStructureFromRelease(
  input: ArgumentBookStructureInput & {
    previousRelease: LoadedPublishedRelease;
    migrationMap?: LidMigrationMapV1;
  },
): {
  reusedUnitCount: number;
  reusedSliceCount: number;
  totalUnitCount: number;
  reuseFallbackCounts: Record<string, number>;
} {
  const cached = loadWorkspaceData(input);
  const state = loadOrInitState(cached);
  const unitByLid = new Map(cached.units.map(u => [u.unit_lid, u]));
  const migrationMap =
    input.migrationMap ??
    diffArgumentBookSources({
      previousBookId: input.previousRelease.bookId,
      currentBookId: input.bookId,
      oldBook: { source: input.previousRelease.source, lidNodes: input.previousRelease.base.lid_nodes },
      newBook: { source: cached.source, lidNodes: cached.base.lid_nodes },
    });

  const newUnits = cached.allDigests.map(digest => ({
    unit_lid: digest.unit_lid,
    leaf_lids: unitByLid.get(digest.unit_lid)!.leaf_lids,
    ...(digest.needs_slicing
      ? {
          slices: sliceOversizedUnit(digest).map(s => ({
            slice_index: s.slice_index,
            leaf_lids: s.excerpts.map(e => e.lid),
          })),
        }
      : {}),
  }));

  const seeded = seedIncrementalBookStructure({
    previousRelease: input.previousRelease,
    migrationMap,
    newUnits,
  });

  let reusedUnitCount = 0;
  for (const [unitLid, card] of Object.entries(seeded.reusedChapters)) {
    if (!state.chapters[unitLid]) {
      state.chapters[unitLid] = card;
      reusedUnitCount++;
    }
  }
  let reusedSliceCount = 0;
  for (const [sliceKey, obs] of Object.entries(seeded.reusedSlices)) {
    if (!state.slices[sliceKey]) {
      state.slices[sliceKey] = obs;
      reusedSliceCount++;
    }
  }
  state.prior_throughline_stop_ids_by_unit = {
    ...(state.prior_throughline_stop_ids_by_unit ?? {}),
    ...seeded.priorThroughlineStopIdsByUnit,
  };
  saveState(cached, state);

  return {
    reusedUnitCount,
    reusedSliceCount,
    totalUnitCount: cached.units.length,
    reuseFallbackCounts: seeded.reuseFallbackCounts,
  };
}

/** Shrink or split a multi-unit chapter_batch task when a subset succeeded or response truncated. */
export function splitArgumentBookStructureTask(
  input: ArgumentBookStructureInput,
  task: ArgumentBookStructureTask,
  splitInHalf: boolean,
): ArgumentBookStructureTask[] {
  if (!task.unitLids || task.unitLids.length <= 1) return [task];
  const cached = loadWorkspaceData(input);
  const { workspace, allDigests } = cached;
  const state = loadOrInitState(cached);
  const remaining = task.unitLids.filter(lid => !state.chapters[lid]);
  if (!remaining.length) return [];
  const digestByLid = new Map(allDigests.map(d => [d.unit_lid, d]));

  const groups = splitInHalf && remaining.length > 1
    ? [remaining.slice(0, Math.ceil(remaining.length / 2)), remaining.slice(Math.ceil(remaining.length / 2))]
    : [remaining];

  const dir = waveDir(workspace);
  mkdirSync(dir, { recursive: true });
  return groups.map((groupLids, idx) => {
    const groupDigests = groupLids.map(lid => digestByLid.get(lid)!);
    const id = `${task.id}:retry:${groupLids.join("+")}`;
    const slot = task.slot * 100 + 50 + idx;
    const record: IssuedWaveRecord = {
      id,
      slot,
      phase: "chapter_batch",
      unit_lids: groupLids,
      allowed_by_unit: Object.fromEntries(groupDigests.map(d => [d.unit_lid, d.allowed_evidence_lids])),
    };
    writeJsonAtomic(path.join(dir, `task-${slot}.json`), record);
    return {
      id,
      slot,
      policyGenerationId: POLICY_GENERATION_ID,
      extractor: "book-structure-chapter-batch",
      prompt: CHAPTER_BATCH_PROMPT,
      input: renderChapterBatchPayload(allDigests, groupDigests),
      unitLids: groupLids,
    };
  });
}

/** Call between waves. Each wave contains all independent, currently ready structure packets. */
export function nextArgumentBookStructure(input: ArgumentBookStructureInput): {
  complete: boolean;
  tasks: ArgumentBookStructureTask[];
  finalWave?: boolean;
} {
  const workspace = path.resolve(input.workspaceDir);
  const structureFile = path.join(workspace, "book_structure.json");
  const privateBuild = path.join(workspace, ".build");
  if (existsSync(structureFile) && !existsSync(privateBuild)) return { complete: true, tasks: [], finalWave: true };

  const cached = loadWorkspaceData(input);
  const { target, base, units, allDigests, longRange } = cached;
  const state = loadOrInitState(cached);
  saveState(cached, state);

  const unitOrder = units.map(u => u.unit_lid);
  const unitByLid = new Map(units.map(u => [u.unit_lid, u]));
  const dir = waveDir(workspace);
  mkdirSync(dir, { recursive: true });

  // Wave 1: Chapter cards (batched for normal units; slice -> reduce for oversized units)
  const pendingDigests = allDigests.filter(d => !state.chapters[d.unit_lid]);
  if (pendingDigests.length > 0) {
    const tasks: ArgumentBookStructureTask[] = [];
    const issue = (
      record: Omit<IssuedWaveRecord, "slot">,
      extractor: string,
      prompt: string,
      renderedInput: string,
      unitLids?: string[],
    ) => {
      const slot = tasks.length;
      const fullRecord: IssuedWaveRecord = { ...record, slot };
      writeJsonAtomic(path.join(dir, `task-${slot}.json`), fullRecord);
      tasks.push({
        id: record.id,
        slot,
        policyGenerationId: POLICY_GENERATION_ID,
        extractor,
        prompt,
        input: renderedInput,
        ...(unitLids ? { unitLids } : {}),
      });
    };

    // 1a. Oversized units: issue missing slices or final unit reduction
    for (const digest of pendingDigests.filter(d => d.needs_slicing)) {
      const slices = sliceOversizedUnit(digest);
      const missingSlices = slices.filter(s => !state.slices[`${digest.unit_lid}:${s.slice_index}`]);
      if (missingSlices.length > 0) {
        for (const s of missingSlices) {
          const allowed = s.excerpts.map(e => e.lid);
          const payload = JSON.stringify({
            phase: "chapter_slice",
            unit_lid: digest.unit_lid,
            title: digest.title,
            slice_index: s.slice_index,
            total_slices: slices.length,
            sections: digest.sections.slice(0, 48),
            excerpts: s.excerpts,
          }) + "\n";
          issue(
            {
              id: `structure:slice:${digest.unit_lid}:${s.slice_index}`,
              phase: "chapter_slice",
              unit_lid: digest.unit_lid,
              slice_index: s.slice_index,
              allowed_by_unit: { [digest.unit_lid]: allowed },
            },
            "book-structure-chapter-slice",
            CHAPTER_SLICE_PROMPT,
            payload,
          );
        }
      } else {
        const acceptedSlices = slices.map(s => state.slices[`${digest.unit_lid}:${s.slice_index}`]);
        const citedAllowed = [
          ...new Set(
            acceptedSlices.flatMap(s => [
              ...s.summary.evidence_lids,
              ...s.key_stops.flatMap(k => [k.lid, ...k.reason.evidence_lids]),
            ]),
          ),
        ];
        const unionAllowed = citedAllowed.length > 0
          ? citedAllowed
          : [...new Set(acceptedSlices.flatMap(s => s.delivered_evidence_lids.slice(0, 4)))];
        const payload = JSON.stringify({
          phase: "chapter_reduce",
          unit_lid: digest.unit_lid,
          title: digest.title,
          sections: digest.sections.slice(0, 48),
          slice_observations: acceptedSlices.map(s => ({
            slice_index: s.slice_index,
            role_hint: s.role_hint,
            summary: s.summary,
            key_stops: s.key_stops,
          })),
        }) + "\n";
        issue(
          {
            id: `structure:reduce:${digest.unit_lid}`,
            phase: "chapter_reduce",
            unit_lids: [digest.unit_lid],
            allowed_by_unit: { [digest.unit_lid]: unionAllowed },
          },
          "book-structure-chapter-reduce",
          CHAPTER_REDUCE_PROMPT,
          payload,
          [digest.unit_lid],
        );
      }
    }

    // 1b. Normal units: pack consecutive chapters into bounded chapter_batch packets
    const normalPending = pendingDigests.filter(d => !d.needs_slicing);
    const outlineOverheadTokens = Math.min(allDigests.length, 32) * 18 + 64;
    const outlineOverheadBytes = Math.min(allDigests.length, 32) * 64 + 256;
    let currentBatch: UnitDigest[] = [];
    let batchTokens = outlineOverheadTokens;
    let batchBytes = outlineOverheadBytes;
    for (const digest of normalPending) {
      const nextTokens = batchTokens + digest.digest_tokens + 24;
      const nextBytes = batchBytes + digest.digest_bytes + 64;
      if (
        currentBatch.length > 0 &&
        (currentBatch.length + 1 > MAX_CHAPTER_BATCH_UNITS ||
          nextTokens > MAX_CHAPTER_BATCH_INPUT_TOKENS ||
          nextBytes > MAX_CHAPTER_BATCH_INPUT_BYTES)
      ) {
        const lids = currentBatch.map(u => u.unit_lid);
        issue(
          {
            id: `structure:chapter-batch:${lids[0]}..${lids.at(-1)!}`,
            phase: "chapter_batch",
            unit_lids: lids,
            allowed_by_unit: Object.fromEntries(currentBatch.map(u => [u.unit_lid, u.allowed_evidence_lids])),
          },
          "book-structure-chapter-batch",
          CHAPTER_BATCH_PROMPT,
          renderChapterBatchPayload(allDigests, currentBatch),
          lids,
        );
        currentBatch = [digest];
        batchTokens = outlineOverheadTokens + digest.digest_tokens + 24;
        batchBytes = outlineOverheadBytes + digest.digest_bytes + 64;
      } else {
        currentBatch.push(digest);
        batchTokens = nextTokens;
        batchBytes = nextBytes;
      }
    }
    if (currentBatch.length > 0) {
      const lids = currentBatch.map(u => u.unit_lid);
      issue(
        {
          id: `structure:chapter-batch:${lids[0]}..${lids.at(-1)!}`,
          phase: "chapter_batch",
          unit_lids: lids,
          allowed_by_unit: Object.fromEntries(currentBatch.map(u => [u.unit_lid, u.allowed_evidence_lids])),
        },
        "book-structure-chapter-batch",
        CHAPTER_BATCH_PROMPT,
        renderChapterBatchPayload(allDigests, currentBatch),
        lids,
      );
    }
    const hasPendingSlices = pendingDigests.some(
      d => d.needs_slicing && sliceOversizedUnit(d).some(s => !state.slices[`${d.unit_lid}:${s.slice_index}`]),
    );
    return { complete: false, tasks, finalWave: unitOrder.length <= 1 && !hasPendingSlices };
  }

  // Single-unit book needs no cross-chapter synthesis wave
  if (unitOrder.length <= 1) {
    finalizeAndPublishStructure(workspace, target.root_dir, input.bookId, base, units, state, [], []);
    return { complete: true, tasks: [], finalWave: true };
  }

  // Wave 2: Cross-chapter synthesis (single-shot for <= 40 chapters; 2-step cluster -> verify for giant anthologies)
  const priorByUnit = state.prior_throughline_stop_ids_by_unit ?? {};
  const chapterEntries = unitOrder.map(lid =>
    buildChapterExcerptsForSynthesis(state.chapters[lid], unitByLid, priorByUnit[lid] ?? []),
  );
  const directPayload = JSON.stringify({ phase: "theme_synthesis", chapters: chapterEntries }) + "\n";
  const canDirectSynthesize =
    unitOrder.length <= MAX_DIRECT_SYNTHESIS_UNITS &&
    estimateTokens(directPayload) <= MAX_DIRECT_SYNTHESIS_TOKENS &&
    Buffer.byteLength(directPayload, "utf8") <= MAX_DIRECT_SYNTHESIS_BYTES;

  if (canDirectSynthesize) {
    if (state.direct_synthesis) {
      finalizeAndPublishStructure(
        workspace,
        target.root_dir,
        input.bookId,
        base,
        units,
        state,
        state.direct_synthesis.throughlines,
        state.direct_synthesis.dependencies,
      );
      return { complete: true, tasks: [], finalWave: true };
    }
    const record: IssuedWaveRecord = {
      id: "structure:themes:synthesis",
      slot: 0,
      phase: "theme_synthesis",
      allowed_by_unit: Object.fromEntries(chapterEntries.map(c => [c.unit_lid, c.allowed_evidence_lids])),
    };
    writeJsonAtomic(path.join(dir, "task-0.json"), record);
    return {
      complete: false,
      finalWave: true,
      tasks: [{
        id: record.id,
        slot: 0,
        policyGenerationId: POLICY_GENERATION_ID,
        extractor: "book-structure-theme-synthesis",
        prompt: THEME_SYNTHESIS_PROMPT,
        input: directPayload,
      }],
    };
  }

  // Giant anthology path (> 40 units or > 13.5k tokens): Wave 2a cluster planning -> Wave 2b parallel theme verification
  const clusters = buildClusterUnitsList(unitOrder, state.chapters, unitByLid, longRange);
  const missingClusters = clusters.filter(c => !state.cluster_plans[c.id]);
  if (missingClusters.length > 0) {
    const tasks: ArgumentBookStructureTask[] = missingClusters.map((c, slot) => {
      const clusterEntries = c.unit_lids.map(lid => {
        const card = state.chapters[lid];
        const repStops = selectRepresentativeStops(card, priorByUnit[lid] ?? [], 6);
        return {
          unit_lid: lid,
          title: unitByLid.get(lid)?.title ?? "未命名单元",
          role: card.role,
          summary: card.summary.text,
          key_stops: repStops.map(s => ({ id: s.id, type: s.type, title: s.title, reason: s.reason.text.slice(0, 200) })),
        };
      });
      const payload = JSON.stringify({ phase: "theme_cluster_plan", cluster_id: c.id, chapters: clusterEntries }) + "\n";
      const record: IssuedWaveRecord = {
        id: `structure:themes:cluster:${c.id}`,
        slot,
        phase: "theme_cluster_plan",
        cluster_id: c.id,
        unit_lids: c.unit_lids,
        allowed_by_unit: {},
      };
      writeJsonAtomic(path.join(dir, `task-${slot}.json`), record);
      return {
        id: record.id,
        slot,
        policyGenerationId: POLICY_GENERATION_ID,
        extractor: "book-structure-theme-cluster-plan",
        prompt: THEME_CLUSTER_PLAN_PROMPT,
        input: payload,
      };
    });
    return { complete: false, finalWave: false, tasks };
  }

  if (!state.selected_drafts) {
    state.selected_drafts = selectTopThemeDrafts(unitOrder, state.chapters, state.cluster_plans);
    saveState(cached, state);
  }

  const entryByLid = new Map(chapterEntries.map(e => [e.unit_lid, e]));
  const unverified = state.selected_drafts.filter(d => !state.verified_themes[d.ref]);
  if (unverified.length > 0) {
    const tasks: ArgumentBookStructureTask[] = unverified.map((draft, slot) => {
      const { chaptersForDraft, payload } = fitThemeVerifyPayload(
        draft,
        unitByLid,
        state.chapters,
        priorByUnit,
        entryByLid,
      );
      const record: IssuedWaveRecord = {
        id: `structure:themes:verify:${draft.ref}`,
        slot,
        phase: "theme_verify",
        theme_ref: draft.ref,
        unit_lids: draft.unit_lids,
        allowed_by_unit: Object.fromEntries(chaptersForDraft.map(c => [c.unit_lid, c.allowed_evidence_lids])),
      };
      writeJsonAtomic(path.join(dir, `task-${slot}.json`), record);
      return {
        id: record.id,
        slot,
        policyGenerationId: POLICY_GENERATION_ID,
        extractor: "book-structure-theme-verify",
        prompt: THEME_VERIFY_PROMPT,
        input: payload,
      };
    });
    return { complete: false, finalWave: true, tasks };
  }

  const keptThroughlines = state.selected_drafts
    .map(d => state.verified_themes[d.ref])
    .filter(v => v?.keep && v.throughline)
    .map(v => v.throughline!);
  const allDependencies = state.selected_drafts.flatMap(d => state.verified_themes[d.ref]?.dependencies ?? []);
  finalizeAndPublishStructure(workspace, target.root_dir, input.bookId, base, units, state, keptThroughlines, allDependencies);
  return { complete: true, finalWave: true, tasks: [] };
}

/** Accept one item against the issued structure packet; partial multi-chapter progress is durably preserved. */
export function acceptArgumentBookStructure(
  input: ArgumentBookStructureInput,
  item: ArgumentBookStructureTask,
  candidate: unknown,
): void {
  if (!Number.isSafeInteger(item.slot) || item.slot < 0) throw new Error("invalid BookStructure task slot");
  const cached = loadWorkspaceData(input);
  const { workspace, base, units } = cached;
  const recordFile = path.join(waveDir(workspace), `task-${item.slot}.json`);
  if (!existsSync(recordFile)) throw new Error("BookStructure task record not found");
  const record = readJson<IssuedWaveRecord>(recordFile);
  if (record.id !== item.id || item.policyGenerationId !== POLICY_GENERATION_ID) {
    throw new Error("BookStructure submission belongs to another task");
  }
  const state = loadOrInitState(cached);
  const unitOrder = units.map(u => u.unit_lid);

  if (record.phase === "chapter_slice") {
    const parsed = chapterSliceResponseSchema.parse(candidate);
    if (parsed.unit_lid !== record.unit_lid || parsed.slice_index !== record.slice_index) {
      throw new Error(`slice identity mismatch: expected ${record.unit_lid}:${record.slice_index}`);
    }
    const allowedSet = new Set(record.allowed_by_unit[record.unit_lid!] ?? []);
    const asCard = validateCardAgainstAllowed(
      {
        unit_lid: parsed.unit_lid,
        role: parsed.role_hint,
        summary: parsed.summary,
        key_stops: parsed.key_stops,
      },
      parsed.unit_lid,
      allowedSet,
    );
    state.slices[`${parsed.unit_lid}:${parsed.slice_index}`] = {
      unit_lid: parsed.unit_lid,
      slice_index: parsed.slice_index,
      role_hint: parsed.role_hint,
      summary: asCard.summary,
      key_stops: asCard.key_stops.map(s => ({
        ...s,
        id: `s${parsed.slice_index}_${s.id.slice(`${parsed.unit_lid}#`.length)}`,
      })),
      delivered_evidence_lids: asCard.delivered_evidence_lids,
    };
    saveState(cached, state);
    return;
  }

  if (record.phase === "chapter_batch" || record.phase === "chapter_reduce") {
    const parsed = chapterBatchResponseSchema.parse(candidate);
    const byUnit = new Map<string, z.infer<typeof chapterCardSchema>>();
    for (const c of parsed.chapters) {
      if (byUnit.has(c.unit_lid)) throw new Error(`duplicate chapter entry for ${c.unit_lid}`);
      byUnit.set(c.unit_lid, c);
    }
    const requiredUnits = (record.unit_lids ?? []).filter(lid => !state.chapters[lid]);
    const errors: string[] = [];
    let newlySaved = false;
    for (const uLid of requiredUnits) {
      const entry = byUnit.get(uLid);
      if (!entry) {
        errors.push(`missing chapter card for ${uLid}`);
        continue;
      }
      try {
        const allowedSet = new Set(record.allowed_by_unit[uLid] ?? []);
        state.chapters[uLid] = validateCardAgainstAllowed(entry, uLid, allowedSet);
        newlySaved = true;
      } catch (err) {
        errors.push(`${uLid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (newlySaved) saveState(cached, state);
    if (errors.length > 0) throw new Error(errors.join("; "));
    void base;
    return;
  }

  if (record.phase === "theme_synthesis") {
    const parsed = themeSynthesisResponseSchema.parse(candidate);
    validateThroughlineAndDependencies(parsed.throughlines, parsed.dependencies, record.allowed_by_unit, state.chapters, unitOrder);
    state.direct_synthesis = parsed;
    saveState(cached, state);
    return;
  }

  if (record.phase === "theme_cluster_plan") {
    const parsed = themeClusterPlanResponseSchema.parse(candidate);
    const allowedUnits = new Set(record.unit_lids ?? []);
    const validStops = new Set(
      (record.unit_lids ?? []).flatMap(lid => (state.chapters[lid]?.key_stops ?? []).map(s => s.id)),
    );
    for (const d of parsed.theme_drafts) {
      if (new Set(d.unit_lids).size < 2 || d.unit_lids.some(u => !allowedUnits.has(u))) {
        throw new Error(`theme_draft ${d.id} must span at least 2 chapters within this cluster`);
      }
      if (d.key_stop_ids.some(id => !validStops.has(id))) {
        throw new Error(`theme_draft ${d.id} references unknown stop ID outside cluster`);
      }
    }
    state.cluster_plans[record.cluster_id!] = parsed.theme_drafts;
    saveState(cached, state);
    return;
  }

  if (record.phase === "theme_verify") {
    const parsed = themeVerifyResponseSchema.parse(candidate);
    const ref = record.theme_ref!;
    if (!parsed.keep) {
      state.verified_themes[ref] = { ref, keep: false, dependencies: [] };
      saveState(cached, state);
      return;
    }
    if (!parsed.throughline || parsed.throughline.id !== ref) {
      throw new Error(`verified theme must include throughline with id === "${ref}" when keep is true`);
    }
    validateThroughlineAndDependencies([parsed.throughline], parsed.dependencies, record.allowed_by_unit, state.chapters, unitOrder);
    state.verified_themes[ref] = {
      ref,
      keep: true,
      throughline: parsed.throughline,
      dependencies: parsed.dependencies,
    };
    saveState(cached, state);
    return;
  }

  throw new Error(`Unsupported BookStructure phase: ${String(record.phase)}`);
}
