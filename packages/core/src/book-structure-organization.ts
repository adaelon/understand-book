import { readStructureThemeSession, StructureThemeRetrievalRequired } from "./book-structure-theme-session";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BookStructureCandidate, BookStructureExecutionContractV2 } from "./book-structure";
import { evaluateBookStructureExecution, proofBoundBookStructureDescriptor } from "./book-structure";
import type { BookStructureReferenceScope } from "./book-structure-evidence";
import type { AutomaticBuildTarget } from "./build-orchestrator";
import type { BuildExecutionProfileV1 } from "./build-execution-profile";
import type { BuildRetrievalSelection } from "./build-intent";
import { retrievalScopeIncludes } from "./build-intent";
import { automaticBuildGenerationArtifactPath } from "./semantic-artifact";
import { createBookStructureGenerationTask, readBookStructureOrganizationState, type BookStructureGenerationTaskV1 } from "./book-structure-generation";
import { acceptStructureOutline, acceptStructureOutlineChapters, structureOutlineChapterBatchSchema, applyStructureOutlineThemeAction, newStructureChapterWork, structureChapterInput, applyStructureChapterAction,
  reviseStructureChapterWork, structureChapterRevisionRequestSchema, type StructureChapterRevisionRequest,
  continueStructureChapterSelection, structureChapterSelectionContinuationSchema, type StructureChapterSelectionContinuation,
  chapterActionBudget, chapterCandidatesForUnit,
  type StructureOutlineInput, type StructureOutline, type StructureOutlineThemeWork, type StructureChapterWork, type StructureChapterContext } from "./book-structure-planning";
import { planStructureThemes, structureThemePlanningInput, structureThemeInput, applyStructureThemeAction,
  reconcileStructureThemes, materializeStructureThemes, reopenStructureTheme, type StructureThemeDirectory, type StructureThemeContext } from "./book-structure-themes";
import { materializeStructureChapterSelections } from "./book-structure-materialization";
import { projectStructureRetrieval, STRUCTURE_RETRIEVAL, STRUCTURE_RETRIEVAL_POLICY } from "./book-structure-retrieval";
import { retrievalDependencies, retrievalPreparationMatches } from "./semantic-retrieval-preparation";
import { readBuildRetrievalState, retrievalRemainingWork, type TeachingRetrievalRequest } from "./automatic-build-retrieval";
import { createCandidateTransportContract } from "./executor-transport";
import { STRUCTURE_ORGANIZATION_PROMPTS } from "./book-structure-organization-prompts";
import type { ModelExecutionBudgetBlockedV3 } from "./model-input-budget";
import { estimateTokens } from "./window";
import { throwExtractorSchemaError } from "./extractor-contract";
import {
  structureOutlineChapterBook, structureOutlineThemePageInput, applyStructureOutlineThemePageAction,
  type StructureOutlineThemePageContext, type StructureOutlineThemePageWork,
} from "./book-structure-outline-pages";
import { structureThemePlanPageInput, applyStructureThemePlanPageAction, finishStructureThemePlanPages,
  type StructureThemePlanPageContext, type StructureThemePlanPageWork } from "./book-structure-theme-plan-pages";

const STRUCTURE_ORGANIZATION_BODY_LIMIT_TOKENS = 20000;
const STRUCTURE_OUTLINE_CHAPTER_BATCH_SIZE = 4;
const CHAPTER_SEEN_LEDGER_COMPACT_TOKENS = 14000;
const CHAPTER_SEEN_LEDGER_RECENT_WINDOWS = [128, 64, 32, 16] as const;

interface CachedChapterOrganizationStep {
  artifactFile: string;
  mtimeMs: number;
  size: number;
  catalogLength: number;
  excerptsLength: number;
  task: BookStructureGenerationTaskV1;
  nextWork: StructureChapterWork;
  inspectedDelta: string[];
}
const chapterStepReplayCache = new WeakMap<StructureChapterContext["catalog"], Map<string, CachedChapterOrganizationStep>>();

export type StructureOrganizationKind = "structure_outline" | "structure_outline_chapters" | "structure_outline_themes" | "structure_outline_theme_page" | "structure_chapter" | "structure_chapter_selection" | "structure_theme_plan" | "structure_theme_plan_page" | "structure_theme" | "structure_theme_reconcile";
export type StructureOrganizationState = StructureOutline | StructureOutlineThemeWork | StructureOutlineThemePageWork | StructureChapterWork | StructureThemeDirectory | StructureThemePlanPageWork;
/** Only body is delivered. context/work are the current Core ledger, never a model-authored snapshot. */
export type StructureOrganizationInput = {
  version: "book_structure_organization_input.v1";
  body: unknown;
  retrieval_selection?: BuildRetrievalSelection;
  reference_scope: BookStructureReferenceScope;
} & (
  | { phase: "outline"; context: StructureOutlineInput }
  | { phase: "outline_chapters"; context: StructureOutlineInput }
  | { phase: "outline_themes"; context: StructureOutlineInput; work: StructureOutlineThemeWork }
  | { phase: "outline_theme_page"; context: StructureOutlineThemePageContext; work: StructureOutlineThemePageWork }
  | { phase: "chapter"; context: StructureChapterContext; work: StructureChapterWork }
  | { phase: "plan"; context: StructureThemeContext }
  | { phase: "plan_page"; context: StructureThemePlanPageContext; work: StructureThemePlanPageWork }
  | { phase: "theme"; context: StructureThemeContext; directory: StructureThemeDirectory; ref: string; revision_request?: StructureThemeRevisionRequest }
  | { phase: "reconcile"; context: StructureThemeContext; directory: StructureThemeDirectory }
);
export interface StructureOrganizationAcceptance { version: "book_structure_action.v1"; accepted_action: unknown }
export function renderStructureOrganizationInput(input: StructureOrganizationInput): string {
  const compact = input.phase === "outline_theme_page" || input.phase === "plan_page" || (input.phase === "plan" && input.context.planning_candidate_refs);
  const indent = compact ? undefined : 2;
  const delivery = { phase: input.phase, input: input.body, reference_scope: input.reference_scope };
  const rendered = JSON.stringify(delivery, null, indent) + "\n";
  // Keep fitting inputs byte-stable; compact oversized organization bodies without dropping content.
  // Theme planning retains its existing compact/legacy rendering contract above.
  return input.phase !== "plan" && estimateTokens(rendered) > STRUCTURE_ORGANIZATION_BODY_LIMIT_TOKENS
    ? JSON.stringify(delivery) + "\n" : rendered;
}
export type ChapterLedgerCompactionMode = "full" | "seen_only" | "none";

function sampleAcceptedStopRefs(refs: readonly string[], limit: number): { shown: string[]; tailCount: number } {
  if (refs.length <= limit) return { shown: [...refs], tailCount: refs.length };
  if (limit <= 1) return { shown: refs.length ? [refs[refs.length - 1]] : [], tailCount: refs.length ? 1 : 0 };
  const tailCount = Math.max(1, Math.floor(limit / 2));
  const prefixLen = refs.length - tailCount;
  const prefixCount = Math.min(limit - tailCount, prefixLen);
  const sampled: string[] = [];
  for (let i = 0; i < prefixCount; i++) {
    const idx = prefixCount === 1 ? 0 : Math.floor((i * (prefixLen - 1)) / (prefixCount - 1));
    sampled.push(refs[idx]);
  }
  sampled.push(...refs.slice(refs.length - tailCount));
  return { shown: sampled, tailCount };
}

function compactChapterBrowsingLedger(
  body: ReturnType<typeof structureChapterInput>,
  work: StructureChapterWork,
  chapterTotal: number,
  options: { recentLimit: number; compactAcceptedStops: boolean },
) {
  const { recentLimit, compactAcceptedStops } = options;
  const allBrowsed = chapterTotal > 0 ? work.seen_refs.length >= chapterTotal : true;
  const shownCount = Math.min(recentLimit, work.seen_refs.length);
  const compactedSelectionSubmission = compactAcceptedStops
    && body.selection_submission
    && work.selection_draft
    && work.selection_draft.accepted_stop_refs.length > recentLimit
    ? (() => {
        const allAccepted = work.selection_draft!.accepted_stop_refs;
        const { shown, tailCount } = sampleAcceptedStopRefs(allAccepted, recentLimit);
        return {
          ...body.selection_submission,
          accepted_stop_refs: shown,
          accepted_stop_refs_summary: {
            total_accepted: allAccepted.length,
            shown_count: shown.length,
            recent_tail_count: tailCount,
            omitted_count: allAccepted.length - shown.length,
            note: `Core retains all ${allAccepted.length} staged accepted_stop_refs in canonical order and injects the complete list on final select. selection_submission.accepted_stop_refs shows ${shown.length - tailCount} evenly spaced earlier staged refs plus the ${tailCount} most recently staged refs; do not re-stage already selected candidates, and choose macro_stop_refs from staged stops.`,
          },
        };
      })()
    : body.selection_submission;
  const compactedRevision = compactAcceptedStops
    && body.revision
    && (body.revision.previous_selection.accepted_stop_refs.length > recentLimit
      || body.revision.previously_inspected_refs.length > recentLimit)
    ? {
        ...body.revision,
        previous_selection: body.revision.previous_selection.accepted_stop_refs.length > recentLimit
          ? {
              ...body.revision.previous_selection,
              accepted_stop_refs: sampleAcceptedStopRefs(body.revision.previous_selection.accepted_stop_refs, recentLimit).shown,
            }
          : body.revision.previous_selection,
        previously_inspected_refs: body.revision.previously_inspected_refs.slice(-recentLimit),
      }
    : body.revision;
  return {
    ...body,
    ...(compactedRevision ? { revision: compactedRevision } : {}),
    ...(compactedSelectionSubmission ? { selection_submission: compactedSelectionSubmission } : {}),
    seen_refs: work.seen_refs.slice(-recentLimit),
    seen_refs_summary: {
      total_seen: work.seen_refs.length,
      chapter_total: chapterTotal,
      all_candidates_browsed: allBrowsed,
      omitted_earlier_seen_count: Math.max(0, work.seen_refs.length - shownCount),
      note: allBrowsed
        ? `All ${chapterTotal} chapter candidates are already recorded in Core's seen_refs ledger; do not re-browse earlier offsets unless inspecting specific candidates.`
        : `Core retains all ${work.seen_refs.length} seen_refs; only the ${shownCount} most recent seen_refs are listed in seen_refs to preserve full index pages. Continue browsing from index.next_offset until all_candidates_browsed is true.`,
    },
  };
}

function fitChapterPacket(
  input: Omit<Parameters<typeof evaluateBookStructureExecution>[0], "rendered_input">,
  basePacket: Extract<StructureOrganizationInput, { phase: "chapter" }>,
  compactOptions?: { recentLimit: number; compactAcceptedStops: boolean },
  allowPageShrink = true,
) {
  const chapterTotal = chapterCandidatesForUnit(basePacket.context.catalog, basePacket.work.unit_lid).length;
  const buildBody = (context: StructureChapterContext) => {
    const raw = structureChapterInput(basePacket.work, context);
    return compactOptions === undefined
      ? raw
      : compactChapterBrowsingLedger(raw, basePacket.work, chapterTotal, compactOptions);
  };
  let packet: Extract<StructureOrganizationInput, { phase: "chapter" }> = compactOptions === undefined
    ? basePacket
    : { ...basePacket, body: buildBody(basePacket.context) };
  let rendered = renderStructureOrganizationInput(packet);
  let evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  let pageShrunk = false;
  // Browsing ledgers grow across actions. Reduce only a blocked navigation page,
  // and bind acceptance to that exact delivery so unseen candidates stay unseen.
  while (allowPageShrink && evaluation.status !== "within_limit" && (packet.context.candidate_index_page_size ?? 0) > 1) {
    if ((packet.body as ReturnType<typeof structureChapterInput>).index.items.length <= 1) break;
    const context: StructureChapterContext = {
      ...packet.context,
      candidate_index_page_size: Math.max(1, Math.floor(packet.context.candidate_index_page_size! / 2)),
    };
    pageShrunk = true;
    packet = { ...packet, context, body: buildBody(context) };
    rendered = renderStructureOrganizationInput(packet);
    evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  }
  if (evaluation.status !== "within_limit") {
    const body = packet.body as ReturnType<typeof structureChapterInput>;
    // The other chapters orient this read. The current chapter and its complete
    // requested excerpts remain available for the grounded selection.
    const outline = body.outline.map(chapter => chapter.unit_lid === body.unit_lid
      ? chapter : { unit_lid: chapter.unit_lid, title: chapter.title });
    packet = { ...packet, body: { ...body, outline } };
    rendered = renderStructureOrganizationInput(packet);
    evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  }
  return {
    packet: packet as StructureOrganizationInput,
    rendered,
    evaluation,
    ledger_compacted: compactOptions !== undefined,
    page_shrunk: pageShrunk,
  };
}

export function fitStructureOrganizationExecution(input: Omit<Parameters<typeof evaluateBookStructureExecution>[0], "rendered_input"> & {
  packet: StructureOrganizationInput;
  allow_ledger_compaction?: boolean;
  chapter_ledger_compaction?: ChapterLedgerCompactionMode;
}) {
  if (input.packet.phase === "chapter") {
    const chapterPacket = input.packet;
    const mode: ChapterLedgerCompactionMode = input.chapter_ledger_compaction
      ?? (input.allow_ledger_compaction === false ? "none" : "full");
    if (mode === "none") {
      return fitChapterPacket(input, chapterPacket);
    }
    if (mode === "seen_only") {
      const ledgerTokens = chapterPacket.work.seen_refs.length > CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0]
        ? estimateTokens(JSON.stringify(chapterPacket.work.seen_refs))
          + (chapterPacket.work.selection_draft ? estimateTokens(JSON.stringify(chapterPacket.work.selection_draft.accepted_stop_refs)) : 0)
        : 0;
      const preferCompact = chapterPacket.work.seen_refs.length > CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0]
        && ledgerTokens > CHAPTER_SEEN_LEDGER_COMPACT_TOKENS;
      if (!preferCompact) {
        const standard = fitChapterPacket(input, chapterPacket);
        if (standard.evaluation.status === "within_limit"
          || chapterPacket.work.seen_refs.length <= CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0]) {
          return standard;
        }
      }
      let lastCompact = fitChapterPacket(input, chapterPacket, { recentLimit: CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0], compactAcceptedStops: false });
      if (lastCompact.evaluation.status === "within_limit") return lastCompact;
      for (const windowSize of CHAPTER_SEEN_LEDGER_RECENT_WINDOWS.slice(1)) {
        lastCompact = fitChapterPacket(input, chapterPacket, { recentLimit: windowSize, compactAcceptedStops: false });
        if (lastCompact.evaluation.status === "within_limit") return lastCompact;
      }
      return lastCompact;
    }
    const minWindowTrigger = CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0];
    const seenCount = chapterPacket.work.seen_refs.length;
    const acceptedCount = chapterPacket.work.selection_draft?.accepted_stop_refs.length ?? 0;
    const prevAcceptedCount = chapterPacket.work.revision?.previous_selection.accepted_stop_refs.length ?? 0;
    const canCompact = seenCount > minWindowTrigger || acceptedCount > minWindowTrigger || prevAcceptedCount > minWindowTrigger;
    const ledgerTokens = canCompact
      ? estimateTokens(JSON.stringify(chapterPacket.work.seen_refs))
        + (chapterPacket.work.selection_draft ? estimateTokens(JSON.stringify(chapterPacket.work.selection_draft.accepted_stop_refs)) : 0)
        + (chapterPacket.work.revision ? estimateTokens(JSON.stringify(chapterPacket.work.revision.previous_selection.accepted_stop_refs)) : 0)
      : 0;
    const preferCompact = canCompact && ledgerTokens > CHAPTER_SEEN_LEDGER_COMPACT_TOKENS;
    if (!preferCompact) {
      const standard = fitChapterPacket(input, chapterPacket);
      if (standard.evaluation.status === "within_limit" || !canCompact) {
        return standard;
      }
    }
    const maxUncompactedAcceptedStops = 256;
    if (seenCount > minWindowTrigger && acceptedCount <= maxUncompactedAcceptedStops && prevAcceptedCount <= maxUncompactedAcceptedStops) {
      for (const windowSize of CHAPTER_SEEN_LEDGER_RECENT_WINDOWS) {
        const seenOnlyFullPage = fitChapterPacket(input, chapterPacket, { recentLimit: windowSize, compactAcceptedStops: false }, false);
        if (seenOnlyFullPage.evaluation.status === "within_limit") return seenOnlyFullPage;
      }
    }
    for (const windowSize of CHAPTER_SEEN_LEDGER_RECENT_WINDOWS) {
      const bothCompactFullPage = fitChapterPacket(input, chapterPacket, { recentLimit: windowSize, compactAcceptedStops: true }, false);
      if (bothCompactFullPage.evaluation.status === "within_limit") return bothCompactFullPage;
    }
    let lastCompact = fitChapterPacket(input, chapterPacket, { recentLimit: CHAPTER_SEEN_LEDGER_RECENT_WINDOWS[0], compactAcceptedStops: true }, true);
    if (lastCompact.evaluation.status === "within_limit") return lastCompact;
    for (const windowSize of CHAPTER_SEEN_LEDGER_RECENT_WINDOWS.slice(1)) {
      lastCompact = fitChapterPacket(input, chapterPacket, { recentLimit: windowSize, compactAcceptedStops: true }, true);
      if (lastCompact.evaluation.status === "within_limit") return lastCompact;
    }
    return lastCompact;
  }
  let packet = input.packet;
  let rendered = renderStructureOrganizationInput(packet);
  let evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  if (evaluation.status !== "within_limit" && packet.phase === "outline_chapters") {
    const body = packet.body as { book: StructureOutlineInput; requested_unit_lids: string[] };
    packet = { ...packet, body: { ...body, book: structureOutlineChapterBook(body.book, body.requested_unit_lids) } };
    rendered = renderStructureOrganizationInput(packet);
    evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  }
  while (evaluation.status !== "within_limit" && packet.phase === "outline_theme_page") {
    const body = structureOutlineThemePageInput(packet.work, packet.context);
    const chapterTokens = estimateTokens(JSON.stringify(body.chapters.items));
    const themeTokens = estimateTokens(JSON.stringify(body.themes.items));
    const shrinkChapters = body.chapters.items.length > 1
      && (body.themes.items.length <= 1 || chapterTokens >= themeTokens);
    if (!shrinkChapters && body.themes.items.length <= 1) break;
    const context = { ...packet.context };
    if (shrinkChapters) context.chapter_page_size = Math.max(1, Math.floor(context.chapter_page_size / 2));
    else context.theme_page_size = Math.max(1, Math.floor(context.theme_page_size / 2));
    packet = { ...packet, context, body: structureOutlineThemePageInput(packet.work, context) };
    rendered = renderStructureOrganizationInput(packet);
    evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  }
  while (evaluation.status !== "within_limit" && packet.phase === "plan_page") {
    const body = packet.body as ReturnType<typeof structureThemePlanPageInput>;
    const chapterTokens = estimateTokens(JSON.stringify(body.chapters.items));
    const seedTokens = estimateTokens(JSON.stringify(body.seeds.items));
    const context: StructureThemePlanPageContext = { ...packet.context };
    if (body.chapters.items.length > 1 && (body.seeds.items.length <= 1 || chapterTokens >= seedTokens)) {
      context.chapter_page_size = Math.max(1, Math.floor(body.chapters.items.length / 2));
    } else if (body.seeds.items.length > 1) {
      context.seed_page_size = Math.max(1, Math.floor(body.seeds.items.length / 2));
    } else break;
    packet = { ...packet, context, body: structureThemePlanPageInput(packet.work, context) };
    rendered = renderStructureOrganizationInput(packet);
    evaluation = evaluateBookStructureExecution({ ...input, rendered_input: rendered });
  }
  return { packet, rendered, evaluation, ledger_compacted: false };
}
export function applyStructureOrganizationAction(input: StructureOrganizationInput, action: unknown): StructureOrganizationState {
  switch (input.phase) {
    case "outline": return acceptStructureOutline(action, input.context);
    case "outline_chapters": return { chapters: acceptStructureOutlineChapters(structureOutlineChapterBatchSchema.parse(action).chapters, input.context), themes: [] };
    case "outline_themes": return applyStructureOutlineThemeAction(input.work, action, input.context);
    case "outline_theme_page": return applyStructureOutlineThemePageAction(input.work, action, input.context);
    case "chapter": return applyStructureChapterAction(input.work, action, input.context);
    case "plan": return planStructureThemes(action, input.context);
    case "plan_page": return applyStructureThemePlanPageAction(input.work, action, input.context);
    case "theme": return applyStructureThemeAction(input.directory, input.ref, action, input.context);
    case "reconcile": return reconcileStructureThemes(input.directory, action, input.context);
  }
}
export function acceptStructureOrganizationAction(input: StructureOrganizationInput, action: unknown): StructureOrganizationAcceptance {
  try { applyStructureOrganizationAction(input, action); }
  catch (error) {
    if (error instanceof z.ZodError) throwExtractorSchemaError(error, action);
    throw error;
  }
  return { version: "book_structure_action.v1", accepted_action: structuredClone(action) };
}
export function structureOrganizationContracts(base: BookStructureExecutionContractV2) {
  return Object.fromEntries(Object.entries(STRUCTURE_ORGANIZATION_PROMPTS).map(([kind, semantic_prompt]) => [kind, {
    semantic_prompt, policy_fingerprint: { ...base.policy_fingerprint,
      stage_policy_version: `${kind}.v1`, schema_version: `${kind}.v1`,
      prompt_sha256: createHash("sha256").update(semantic_prompt).digest("hex") },
  }])) as Record<StructureOrganizationKind, Pick<BookStructureExecutionContractV2, "semantic_prompt" | "policy_fingerprint">>;
}
export const structureOrganizationGeneration = (kind: StructureOrganizationKind, quality: string) => `${kind.replaceAll("_", "-")}.${quality}.${kind === "structure_chapter" || kind.startsWith("structure_theme") ? "v2" : "v1"}`;
export class StructureOrganizationBlocked extends Error {
  constructor(message: string, readonly budget?: ModelExecutionBudgetBlockedV3) { super(message); }
}

const structureThemeRevisionRequestSchema = z.object({
  id: z.string().min(1).max(120).regex(/^[A-Za-z0-9_-]+$/),
  theme_ref: z.string().min(1), issue: z.string().trim().min(1).max(4000),
}).strict();
export type StructureThemeRevisionRequest = z.infer<typeof structureThemeRevisionRequestSchema>;
const themeRevisionPath = (workspace: string) => path.join(workspace, ".build", "automatic-build", "book-structure-theme-revisions.json");
export function readStructureThemeRevisionRequests(workspace: string): StructureThemeRevisionRequest[] {
  const file = themeRevisionPath(workspace);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]).map(value => structureThemeRevisionRequestSchema.parse(value)) : [];
}
/** Reopen one accepted theme after the original directory pass; its writer remains the acceptance gate. */
export function requestStructureThemeRevision(workspace: string, value: unknown): StructureThemeRevisionRequest {
  const request = structureThemeRevisionRequestSchema.parse(value), requests = readStructureThemeRevisionRequests(workspace);
  if (requests.some(r => r.id === request.id)) throw new Error("theme revision id already requested");
  const file = themeRevisionPath(workspace);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify([...requests, request], null, 2) + "\n"); renameSync(file + ".tmp", file);
  return request;
}

const chapterRevisionPath = (workspace: string) => path.join(workspace, ".build", "automatic-build", "book-structure-chapter-revisions.json");
export function readStructureChapterRevisionRequests(workspace: string): StructureChapterRevisionRequest[] {
  const file = chapterRevisionPath(workspace);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]).map(value => structureChapterRevisionRequestSchema.parse(value)) : [];
}
/** Requests are editorial inputs, not semantic answers; acceptance still goes through the chapter writer. */
export function requestStructureChapterRevision(workspace: string, value: unknown): StructureChapterRevisionRequest {
  const request = structureChapterRevisionRequestSchema.parse(value), requests = readStructureChapterRevisionRequests(workspace);
  if (requests.some(r => r.id === request.id)) throw new Error("chapter revision id already requested");
  const file = chapterRevisionPath(workspace);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify([...requests, request], null, 2) + "\n"); renameSync(file + ".tmp", file);
  return request;
}
const chapterSelectionContinuationPath = (workspace: string) => path.join(workspace, ".build", "automatic-build", "book-structure-chapter-selection-continuations.json");
export function readStructureChapterSelectionContinuations(workspace: string): StructureChapterSelectionContinuation[] {
  const file = chapterSelectionContinuationPath(workspace);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]).map(value => structureChapterSelectionContinuationSchema.parse(value)) : [];
}
export function requestStructureChapterSelectionContinuation(workspace: string, value: unknown): StructureChapterSelectionContinuation {
  const request = structureChapterSelectionContinuationSchema.parse(value), requests = readStructureChapterSelectionContinuations(workspace);
  if (requests.some(r => r.id === request.id || r.unit_lid === request.unit_lid)) throw new Error("chapter selection continuation already requested");
  const file = chapterSelectionContinuationPath(workspace);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify([...requests, request], null, 2) + "\n"); renameSync(file + ".tmp", file);
  return request;
}

export function routeStructureOrganization(input: {
  target: AutomaticBuildTarget; execution_profile: BuildExecutionProfileV1;
  contracts: ReturnType<typeof structureOrganizationContracts>;
  outline: StructureOutlineInput; context: Omit<StructureChapterContext, "outline">;
  retrieval?: BuildRetrievalSelection;
  stop_after_outline?: boolean;
  chapter_overviews?: StructureOutlineInput["chapters"];
  legacy_uncompacted_chapter_ledger?: boolean;
  chapter_ledger_compaction?: ChapterLedgerCompactionMode;
}) {
  const state = readBuildRetrievalState(input.target.workspace_dir);
  const selection = input.retrieval ?? state.selection;
  const tasks: BookStructureGenerationTaskV1[] = [], pending: string[] = [];
  const progress = { candidates: input.context.catalog.candidates.length, outline: { done: 0, total: 1 },
    chapters: { done: 0, total: input.outline.chapters.length }, themes: { done: 0, total: 0, planned: false },
    reconciliation: "pending" as "pending" | "complete" | "unresolved" };
  let candidate: BookStructureCandidate | undefined;
  let preparation: TeachingRetrievalRequest | undefined;
  let remaining: ReturnType<typeof retrievalRemainingWork> | undefined;
  let blocked: string | undefined;
  let budgetBlocked: ModelExecutionBudgetBlockedV3 | undefined;
  const scope: BookStructureReferenceScope = { unit_lids: input.outline.chapters.map(c => c.unit_lid), dependency_target_lids: [], evidence_by_unit: {} };
  // Descriptors bind the actual rendered input. Core dependencies live in the current
  // context and are rechecked by applying the saved action, including unshown candidates.
  const primaryChapterCompactionMode: ChapterLedgerCompactionMode = input.chapter_ledger_compaction
    ?? (input.legacy_uncompacted_chapter_ledger ? "none" : "full");
  const fit = (kind: StructureOrganizationKind, packet: StructureOrganizationInput, chapterCompactionMode = primaryChapterCompactionMode) => {
    const contract = input.contracts[kind];
    const reserve = kind.startsWith("structure_outline") ? 5000 : kind === "structure_chapter" || kind === "structure_chapter_selection" ? 3500 : 6500;
    return fitStructureOrganizationExecution({ packet, contract,
      allow_ledger_compaction: chapterCompactionMode !== "none",
      chapter_ledger_compaction: chapterCompactionMode,
      transport_profile: input.execution_profile.transport_profile,
      budget: { stage_body_limit_tokens: STRUCTURE_ORGANIZATION_BODY_LIMIT_TOKENS, executor_context_floor_tokens: 32768,
        output_reserve_tokens: reserve, max_candidate_tokens: Math.min(reserve, createCandidateTransportContract(input.execution_profile.transport_profile).candidate_value_max_estimated_tokens), safety_margin_tokens: 512 } });
  };
  const buildStepTask = (
    kind: StructureOrganizationKind,
    id: string,
    fittedPacket: StructureOrganizationInput,
    rendered: string,
    evaluated: Extract<ReturnType<typeof evaluateBookStructureExecution>, { status: "within_limit" }>,
    options: { whole_theme?: boolean },
  ) => {
    const contract = input.contracts[kind];
    const descriptor = proofBoundBookStructureDescriptor({ target: input.target.target_ref,
      work_unit_id: `${id}-${evaluated.proof.rendered_input_sha256.slice(0, 16)}`, kind, rendered_input: rendered, proof: evaluated.proof,
      policy_fingerprint: contract.policy_fingerprint, input_basis: { kind: "semantic_projection", projection_kind: "book_structure",
        source_fingerprint: input.target.target_ref.input_fingerprint, projection_sha256: evaluated.proof.rendered_input_sha256, parent_lids: ["stitch"] },
      evidence_lids: ["stitch"], transport_profile: input.execution_profile.transport_profile });
    const task = createBookStructureGenerationTask({ execution_profile: input.execution_profile, target_ref: input.target.target_ref,
      descriptor, generation_input: fittedPacket, parent_unit_lid: "stitch", parent_content_hash: descriptor.input_hash,
      source_range: { start_ordinal: 0, end_ordinal_exclusive: input.outline.chapters.length }, allowed_evidence_lids: descriptor.evidence_lids,
      policy_generation_id: structureOrganizationGeneration(kind, contract.policy_fingerprint.quality_profile), output_role: options.whole_theme ? "organization_theme" : "organization_action" });
    return { descriptor, task };
  };
  const readAcceptedStepState = (descriptor: ReturnType<typeof proofBoundBookStructureDescriptor>, task: BookStructureGenerationTaskV1) => {
    let result: StructureOrganizationState | undefined;
    for (;;) {
      try {
        result = readBookStructureOrganizationState(input.target, task);
      } catch { /* The old receipt remains; a failed current gate needs a replacement action. */ }
      if (result || !existsSync(automaticBuildGenerationArtifactPath(input.target, "book_structure", task.policy_generation_id, descriptor.work_unit_id))) break;
      descriptor.work_unit_id += "-replay";
    }
    return result;
  };
  const step = (kind: StructureOrganizationKind, id: string, rawPacket: StructureOrganizationInput,
    options: { probe?: boolean; whole_theme?: boolean } = {}) => {
    const fitted = fit(kind, rawPacket);
    const packet = fitted.packet;
    const { rendered, evaluation: evaluated } = fitted;
    if (evaluated.status !== "within_limit" && kind === "structure_outline" && options.probe) return undefined;
    if (evaluated.status !== "within_limit") throw new StructureOrganizationBlocked(`BookStructure ${id} input exceeds its execution budget; reduce the requested material before resuming`, evaluated);
    let { descriptor, task } = buildStepTask(kind, id, packet, rendered, evaluated, options);
    let result = readAcceptedStepState(descriptor, task);
    if (!result && rawPacket.phase === "chapter" && primaryChapterCompactionMode !== "none") {
      const fallbackModes: ChapterLedgerCompactionMode[] = primaryChapterCompactionMode === "full"
        ? ["seen_only", "none"]
        : ["none"];
      const policyGenId = structureOrganizationGeneration(kind, input.contracts[kind].policy_fingerprint.quality_profile);
      for (const fallbackMode of fallbackModes) {
        const fallback = fit(kind, rawPacket, fallbackMode);
        if (fallback.evaluation.status !== "within_limit") continue;
        if (fallback.evaluation.proof.rendered_input_sha256 === evaluated.proof.rendered_input_sha256) continue;
        const fallbackId = `${id}-${fallback.evaluation.proof.rendered_input_sha256.slice(0, 16)}`;
        if (!existsSync(automaticBuildGenerationArtifactPath(input.target, "book_structure", policyGenId, fallbackId))) continue;
        const fallbackBuilt = buildStepTask(kind, id, fallback.packet, fallback.rendered, fallback.evaluation, options);
        const fallbackResult = readAcceptedStepState(fallbackBuilt.descriptor, fallbackBuilt.task);
        if (fallbackResult) {
          descriptor = fallbackBuilt.descriptor;
          task = fallbackBuilt.task;
          result = fallbackResult;
          break;
        }
      }
    }
    if (options.probe && !result) return undefined;
    tasks.push(task);
    if (!result) pending.push(descriptor.work_unit_id);
    return result;
  };
  const packet = { version: "book_structure_organization_input.v1" as const, reference_scope: scope, retrieval_selection: selection };
  try {
    const wholeOutlinePacket: StructureOrganizationInput = { ...packet, phase: "outline", context: input.outline, body: input.outline };
    const boundedOutline = input.outline.chapters.length > STRUCTURE_OUTLINE_CHAPTER_BATCH_SIZE
      || fit("structure_outline", wholeOutlinePacket).evaluation.status !== "within_limit";
    // Keep an already accepted whole-book outline. New large outlines use separately accepted parts.
    let outline = step("structure_outline", "structure:outline", wholeOutlinePacket,
      { probe: boundedOutline }) as StructureOutline | undefined;
    if (!outline && boundedOutline) {
      const chapters: StructureOutline["chapters"] = [];
      for (let start = 0; start < input.outline.chapters.length;) {
        let size = Math.min(STRUCTURE_OUTLINE_CHAPTER_BATCH_SIZE, input.outline.chapters.length - start);
        const chapterPacket = (): StructureOrganizationInput => {
          const batch = input.outline.chapters.slice(start, start + size);
          return { ...packet, phase: "outline_chapters", context: { ...input.outline, chapters: batch },
            body: { book: input.outline, requested_unit_lids: batch.map(chapter => chapter.unit_lid) } };
        };
        let fitted = fit("structure_outline_chapters", chapterPacket());
        while (fitted.evaluation.status !== "within_limit" && size > 1) {
          size = Math.max(1, Math.floor(size / 2));
          fitted = fit("structure_outline_chapters", chapterPacket());
        }
        const part = step("structure_outline_chapters", `structure:outline:chapters:${start}`, fitted.packet) as StructureOutline | undefined;
        if (part) chapters.push(...part.chapters);
        start += size;
      }
      if (pending.length) return { tasks, pending, progress };
      let work: StructureOutlineThemeWork = { themes: [], complete: false };
      for (let ordinal = 0; !work.complete; ordinal++) {
        if (ordinal >= 128) throw new StructureOrganizationBlocked("Outline theme action budget exhausted; accepted work retained");
        const themePacket: StructureOrganizationInput = {
          ...packet, phase: "outline_themes", context: input.outline, work,
          body: { book: input.outline, accepted_themes: work.themes.map((theme, theme_index) => ({
            theme_index, question: theme.question.text, unit_lids: theme.unit_lids,
          })) },
        };
        if (fit("structure_outline_themes", themePacket).evaluation.status !== "within_limit") break;
        const next = step("structure_outline_themes", `structure:outline:themes:${ordinal}`, themePacket) as StructureOutlineThemeWork | undefined;
        if (!next) return { tasks, pending, progress };
        work = next;
      }
      if (!work.complete) {
        const context: StructureOutlineThemePageContext = {
          source: input.outline, chapters, chapter_page_size: 16, theme_page_size: 16,
        };
        let paged: StructureOutlineThemePageWork = {
          ...work, chapter_offset: 0, theme_offset: 0, covered_unit_lids: [], reading: [],
        };
        for (let ordinal = 0; !paged.complete; ordinal++) {
          if (ordinal >= 128 + chapters.length) throw new StructureOrganizationBlocked("Outline theme page action budget exhausted; accepted work retained");
          const next = step("structure_outline_theme_page", `structure:outline:theme-page:${ordinal}`, {
            ...packet, phase: "outline_theme_page", context, work: paged,
            body: structureOutlineThemePageInput(paged, context),
          }) as StructureOutlineThemePageWork | undefined;
          if (!next) return { tasks, pending, progress };
          paged = next;
        }
        work = paged;
      }
      outline = acceptStructureOutline({ chapters, themes: work.themes }, input.outline);
    }
    if (!outline) return { tasks, pending, progress };
    progress.outline.done = 1;
    if (input.stop_after_outline) return { tasks, pending, progress, outline_result: outline };
    const context: StructureChapterContext = { ...input.context, outline, source_index_page_size: 64, candidate_index_page_size: 64 };
    const selected: import("./book-structure-candidates").AcceptedStructureChapterSelection[] = [];
    const acceptedWork = new Map<string, { work: StructureChapterWork; inspected_refs: string[] }>();
    const continuations = readStructureChapterSelectionContinuations(input.target.workspace_dir);
    let replayMap = chapterStepReplayCache.get(context.catalog);
    if (!replayMap) { replayMap = new Map(); chapterStepReplayCache.set(context.catalog, replayMap); }
    const replayBaseSeed = createHash("sha256").update(JSON.stringify({
      target: input.target.target_ref,
      profile: input.execution_profile.profile_id,
      legacy: primaryChapterCompactionMode,
      chapterPolicy: input.contracts.structure_chapter.policy_fingerprint,
      selectionPolicy: input.contracts.structure_chapter_selection.policy_fingerprint,
      outline,
      titles: context.titles,
    })).digest("hex");
    const runChapterStep = (kind: "structure_chapter" | "structure_chapter_selection", id: string, work: StructureChapterWork, chainState: string) => {
      const stepKey = `${chainState}:${kind}:${id}`;
      const hit = replayMap!.get(stepKey);
      if (hit
        && hit.catalogLength === context.catalog.candidates.length
        && hit.excerptsLength === context.excerpts.length) {
        let stat: { mtimeMs: number; size: number } | undefined;
        try {
          const raw = statSync(hit.artifactFile);
          stat = { mtimeMs: Number(raw.mtimeMs), size: Number(raw.size) };
        } catch { replayMap!.delete(stepKey); }
        if (stat && stat.mtimeMs === hit.mtimeMs && stat.size === hit.size) {
          tasks.push({
            ...hit.task,
            descriptor: structuredClone(hit.task.descriptor),
            source_range: { ...hit.task.source_range },
            allowed_evidence_lids: [...hit.task.allowed_evidence_lids],
          });
          const nextChain = createHash("sha256").update(`${stepKey}:${hit.artifactFile}:${stat.mtimeMs}:${stat.size}`).digest("hex");
          return { next: hit.nextWork, inspectedDelta: hit.inspectedDelta, chainState: nextChain };
        }
      }
      const inspectedDelta = [...work.inspecting];
      const next = step(kind, id, {
        ...packet, phase: "chapter", context, work, body: structureChapterInput(work, context),
      }) as StructureChapterWork | undefined;
      if (!next) return undefined;
      const acceptedTask = tasks.at(-1)!;
      const artifactFile = automaticBuildGenerationArtifactPath(
        input.target,
        "book_structure",
        acceptedTask.policy_generation_id,
        acceptedTask.descriptor.work_unit_id,
      );
      try {
        const raw = statSync(artifactFile);
        const mtimeMs = Number(raw.mtimeMs);
        const size = Number(raw.size);
        if (replayMap!.size >= 8192) {
          const oldest = replayMap!.keys().next().value;
          if (oldest !== undefined) replayMap!.delete(oldest);
        }
        replayMap!.set(stepKey, {
          artifactFile,
          mtimeMs,
          size,
          catalogLength: context.catalog.candidates.length,
          excerptsLength: context.excerpts.length,
          task: acceptedTask,
          nextWork: next,
          inspectedDelta,
        });
        const nextChain = createHash("sha256").update(`${stepKey}:${artifactFile}:${mtimeMs}:${size}`).digest("hex");
        return { next, inspectedDelta, chainState: nextChain };
      } catch {
        const nextChain = createHash("sha256").update(`${stepKey}:${acceptedTask.descriptor.work_unit_id}`).digest("hex");
        return { next, inspectedDelta, chainState: nextChain };
      }
    };
    for (const chapter of input.outline.chapters) {
      let work = newStructureChapterWork(chapter.unit_lid);
      const continuation = continuations.find(r => r.unit_lid === chapter.unit_lid);
      const inspectedRefs: string[] = [];
      const maxChapterActions = chapterActionBudget(chapterCandidatesForUnit(context.catalog, chapter.unit_lid).length);
      let chainState = createHash("sha256").update(JSON.stringify([replayBaseSeed, "initial", chapter.unit_lid, continuation ?? null])).digest("hex");
      for (let ordinal = 0; !work.result; ordinal++) {
        if (ordinal >= maxChapterActions) throw new StructureOrganizationBlocked(`Chapter ${chapter.unit_lid} action budget exhausted; accepted work retained`);
        if (continuation && ordinal === continuation.from_action_ordinal) {
          work = continueStructureChapterSelection(work, continuation);
          chainState = createHash("sha256").update(`${chainState}:cont:${ordinal}`).digest("hex");
        }
        const kind = work.selection_draft ? "structure_chapter_selection" : "structure_chapter";
        const id = work.selection_draft ? `structure:chapter:${chapter.unit_lid}:selection:${continuation!.id}:${ordinal}` : `structure:chapter:${chapter.unit_lid}:${ordinal}`;
        const stepped = runChapterStep(kind, id, work, chainState);
        if (!stepped) break;
        inspectedRefs.push(...stepped.inspectedDelta);
        work = stepped.next;
        chainState = stepped.chainState;
      }
      if (work.result) { selected.push(work.result); progress.chapters.done++;
        acceptedWork.set(chapter.unit_lid, { work, inspected_refs: [...new Set(inspectedRefs)] }); }
    }
    const revisionPending: string[] = [];
    for (const request of readStructureChapterRevisionRequests(input.target.workspace_dir)) {
      const prior = acceptedWork.get(request.unit_lid);
      if (!prior) throw new StructureOrganizationBlocked(`Chapter ${request.unit_lid} revision requires its accepted initial selection`);
      let work = reviseStructureChapterWork(prior.work, request, prior.inspected_refs);
      const maxRevisionActions = chapterActionBudget(chapterCandidatesForUnit(context.catalog, request.unit_lid).length);
      let chainState = createHash("sha256").update(JSON.stringify([
        replayBaseSeed,
        "revision",
        request,
        prior.work.result?.selection,
        prior.inspected_refs,
      ])).digest("hex");
      for (let ordinal = 0; !work.result; ordinal++) {
        if (ordinal >= maxRevisionActions) throw new StructureOrganizationBlocked(`Chapter ${request.unit_lid} revision action budget exhausted; accepted work retained`);
        const kind = work.selection_draft ? "structure_chapter_selection" : "structure_chapter";
        const id = `structure:chapter:${request.unit_lid}:revision:${request.id}:${ordinal}`;
        const stepped = runChapterStep(kind, id, work, chainState);
        if (!stepped) { revisionPending.push(pending.pop()!); break; }
        work = stepped.next;
        chainState = stepped.chainState;
      }
      if (!work.result) break;
      selected[selected.findIndex(s => s.selection.unit_lid === request.unit_lid)] = work.result;
      acceptedWork.set(request.unit_lid, { work, inspected_refs: work.revision!.previously_inspected_refs });
    }
    pending.unshift(...revisionPending);
    if (pending.length) return { tasks, pending, progress };
    const themeContext: StructureThemeContext = { catalog: context.catalog, excerpts: context.excerpts,
      planning_candidate_refs: selected.flatMap(s => s.selection.macro_stop_refs), source_index_page_size: 64,
      chapters: (input.chapter_overviews ?? input.outline.chapters).map(c => ({ ...c,
        overview: selected.find(s => s.selection.unit_lid === c.unit_lid)?.selection.summary ?? c.overview,
        question: outline.chapters.find(o => o.unit_lid === c.unit_lid)!.question.text })),
      mode: selection && retrievalScopeIncludes(selection.data_scope, "book_structure") ? selection.retrieval_mode : "lexical_only" };
    const wholePlan: StructureOrganizationInput = { ...packet, phase: "plan", context: themeContext,
      body: structureThemePlanningInput(themeContext) };
    let directory: StructureThemeDirectory | undefined;
    if (fit("structure_theme_plan", wholePlan).evaluation.status === "within_limit") {
      directory = step("structure_theme_plan", "structure:themes:plan", wholePlan) as StructureThemeDirectory | undefined;
    } else {
      const context = { theme: themeContext, chapter_page_size: 24, seed_page_size: 96 };
      let work: StructureThemePlanPageWork = { chapter_offset: 0, seed_offset: 0, themes: [], complete: false };
      while (!work.complete) {
        const id = `structure:themes:plan-page:${work.chapter_offset}:${work.seed_offset}`;
        const next = step("structure_theme_plan_page", id, { ...packet, phase: "plan_page", context, work,
          body: structureThemePlanPageInput(work, context) }) as StructureThemePlanPageWork | undefined;
        if (!next) return { tasks, pending, progress };
        work = next;
      }
      directory = finishStructureThemePlanPages(work, themeContext);
    }
    if (!directory) return { tasks, pending, progress };
    progress.themes.planned = true; progress.themes.total = directory.works.length;
    // Replay the accepted legacy prefix without allocating another action-sized dispatch.
    legacy: for (const ref of directory.works.map(w => w.plan.ref)) {
      for (let ordinal = 0; !directory.works.find(w => w.plan.ref === ref)!.result; ordinal++) {
        if (ordinal >= 128) throw new StructureOrganizationBlocked(`Theme ${ref} action budget exhausted; accepted work retained`);
        if (themeContext.mode === "semantic_required") {
          const work = directory.works.find(w => w.plan.ref === ref)!;
          const index = projectStructureRetrieval(themeContext.catalog, themeContext.chapters);
          const dependencies = retrievalDependencies(index.records, { kind: "search", query: work.query }, themeContext.mode,
            selection!.provider!.identity, STRUCTURE_RETRIEVAL_POLICY, STRUCTURE_RETRIEVAL.projection_version);
          themeContext.prepared = Object.values(state.prepared).find(p => retrievalPreparationMatches(p, dependencies));
          if (!themeContext.prepared) {
            preparation = { slot: `book-structure/${ref}/${ordinal}`, dependencies };
            remaining = retrievalRemainingWork(input.target.workspace_dir, preparation, state.prepared[preparation.slot]);
            return { tasks, pending, progress, preparation, remaining };
          }
        }
        const next = step("structure_theme", `structure:theme:${directory.works.findIndex(w => w.plan.ref === ref)}:${ordinal}`, {
          // Catalog, chapters and source excerpts are immutable during this route.
          // Only the prepared retrieval changes between actions.
          ...packet, phase: "theme", context: { ...themeContext }, directory, ref,
          body: structureThemeInput(directory, ref, themeContext),
        }, { probe: true }) as StructureThemeDirectory | undefined;
        if (!next) break legacy;
        directory = next;
      }

    }
    const themeBaseline = directory;
    for (const ref of themeBaseline.works.map(w => w.plan.ref)) {
      const index = themeBaseline.works.findIndex(w => w.plan.ref === ref);
      if (themeBaseline.works[index].result) { progress.themes.done++; continue; }
      const context = { ...themeContext };
      if (context.mode === "semantic_required") {
        const dependencies = retrievalDependencies(projectStructureRetrieval(context.catalog, context.chapters).records,
          { kind: "search", query: themeBaseline.works[index].query }, context.mode,
          selection!.provider!.identity, STRUCTURE_RETRIEVAL_POLICY, STRUCTURE_RETRIEVAL.projection_version);
        context.prepared = Object.values(state.prepared).find(p => retrievalPreparationMatches(p, dependencies));
        if (!context.prepared) {
          preparation = { slot: `book-structure/${ref}/start`, dependencies };
          remaining = retrievalRemainingWork(input.target.workspace_dir, preparation, state.prepared[preparation.slot]);
          return { tasks, pending, progress, preparation, remaining };
        }
      }
      const next = step("structure_theme", `structure:theme:${index}:work`, {
        ...packet, phase: "theme", context, directory: themeBaseline, ref,
        body: { ...structureThemeInput(themeBaseline, ref, context), action_ordinal: 0 },
      }, { whole_theme: true }) as StructureThemeDirectory | undefined;
      if (!next) {
        try { readStructureThemeSession(input.target, tasks.at(-1)!); }
        catch (error) {
          if (!(error instanceof StructureThemeRetrievalRequired)) throw error;
          preparation ??= error.request;
          remaining = retrievalRemainingWork(input.target.workspace_dir, preparation, state.prepared[preparation.slot]);
        }
      }
      if (next) {
        directory = { ...directory, works: directory.works.map(w => w.plan.ref === ref ? next.works[index] : w) };
        progress.themes.done++;
      }
    }
    if (pending.length) return { tasks, pending, progress, preparation, remaining };
    directory = step("structure_theme_reconcile", "structure:themes:reconcile", { ...packet, phase: "reconcile", context: themeContext,
      directory, body: { themes: directory.works.map(w => ({ plan: w.plan, result: w.result,
        evidence_by_unit: w.evidence_by_unit, inspected_refs: w.inspected_refs })) } }) as StructureThemeDirectory | undefined;
    if (!directory) return { tasks, pending, progress };
    progress.reconciliation = directory.unresolved.length ? "unresolved" : "complete";
    if (directory.unresolved.length) throw new StructureOrganizationBlocked(directory.unresolved.join("; "));
    for (const request of readStructureThemeRevisionRequests(input.target.workspace_dir)) {
      try { directory = reopenStructureTheme(directory, request.theme_ref, request.issue); }
      catch (error) { throw new StructureOrganizationBlocked(`Theme revision ${request.id}: ${(error as Error).message}`); }
      for (let ordinal = 0; !directory.works.find(w => w.plan.ref === request.theme_ref)!.result; ordinal++) {
        if (ordinal >= 128) throw new StructureOrganizationBlocked(`Theme revision ${request.id} action budget exhausted; accepted work retained`);
        if (themeContext.mode === "semantic_required") {
          const work = directory.works.find(w => w.plan.ref === request.theme_ref)!;
          const index = projectStructureRetrieval(themeContext.catalog, themeContext.chapters);
          const dependencies = retrievalDependencies(index.records, { kind: "search", query: work.query }, themeContext.mode,
            selection!.provider!.identity, STRUCTURE_RETRIEVAL_POLICY, STRUCTURE_RETRIEVAL.projection_version);
          themeContext.prepared = Object.values(state.prepared).find(p => retrievalPreparationMatches(p, dependencies));
          if (!themeContext.prepared) {
            preparation = { slot: `book-structure/revision/${request.id}/${ordinal}`, dependencies };
            remaining = retrievalRemainingWork(input.target.workspace_dir, preparation, state.prepared[preparation.slot]);
            return { tasks, pending, progress, preparation, remaining };
          }
        }
        const next = step("structure_theme", `structure:theme:revision:${request.id}:${ordinal}`, {
          ...packet, phase: "theme", context: { ...themeContext }, directory, ref: request.theme_ref,
          revision_request: request, body: structureThemeInput(directory, request.theme_ref, themeContext),
        }, { probe: true }) as StructureThemeDirectory | undefined;
        if (!next) break;
        directory = next;
      }
      if (!directory.works.find(w => w.plan.ref === request.theme_ref)!.result) {
        directory = step("structure_theme", `structure:theme:revision:${request.id}:work`, {
          ...packet, phase: "theme", context: { ...themeContext }, directory, ref: request.theme_ref,
          revision_request: request, body: { ...structureThemeInput(directory, request.theme_ref, themeContext), action_ordinal: 0 },
        }, { whole_theme: true }) as StructureThemeDirectory | undefined;
        if (!directory) return { tasks, pending, progress };
      }
    }
    const base = materializeStructureChapterSelections(context.catalog, selected, input.outline.chapters.map(c => c.unit_lid), context.titles);
    candidate = materializeStructureThemes(base, directory, themeContext);
  } catch (error) {
    if (!(error instanceof StructureOrganizationBlocked)) throw error;
    blocked = error.message;
    budgetBlocked = error.budget;
  }
  return { tasks, pending, progress, candidate, preparation, remaining, blocked, budget_blocked: budgetBlocked };
}
