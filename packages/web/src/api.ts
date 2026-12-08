import { network } from './reader-context';
import type { PublishedBookRef } from './reader-context';
import { getLocale } from './i18n';
import { hostFetch, readerRequest as http, publishedUrl, workspaceAction } from './reader-host';
import { ApiError } from './api-error';
export { ApiError } from './api-error';
import { createReadingAction, recoverReadingAction, type PendingReadingAction } from './local-reading-action';
import type { RunDescriptor, RunSnapshot, RunActivity } from "./agent-run-state";
// 类型化命令面 REST 客户端 `[ADR-0028]`:前端经 `/api` dev proxy 打到 tiny_http。
// 端点名 = 命令名;book.*→GET、reader.*/memory.*/book.query→POST;错误透传 §4.4 信封。
import type { ReaderManifest as Manifest } from './reader-outline';
import type { NoteData } from "./generated/NoteData";
import type { NoteCreateRequest } from "./generated/NoteCreateRequest";
export type { NoteData, NoteCreateRequest };
import type { WorkspaceNote } from './generated/WorkspaceNote';
import type { WorkspaceNotebook } from './generated/WorkspaceNotebook';
import type { WorkspaceNoteRelation } from './generated/WorkspaceNoteRelation';
export type { WorkspaceNote, WorkspaceNotebook, WorkspaceNoteRelation };
export type WorkspaceNoteImportSource = { kind: 'answer'; session_id: string; turn_id: string } | { kind: 'reading_note'; mem_id: string };
export interface WorkspaceNoteSourceRequest { note_id: string; source_ref_id: string }
import type { BoardDocument } from './generated/BoardDocument';
import type { BoardView } from './generated/BoardView';
import type { BoardSummary } from './generated/BoardSummary';
import type { BoardImportSource } from './generated/BoardImportSource';
import type { BoardFollowUp } from './generated/BoardFollowUp';
import type { BoardDelivery } from './generated/BoardDelivery';
import type { BoardSearchHit } from './generated/BoardSearchHit';
export type { BoardDocument, BoardView, BoardSummary, BoardImportSource, BoardFollowUp, BoardDelivery, BoardSearchHit };
export type BoardPrebuildCategory = 'all' | 'pass1' | 'discourse' | 'book_structure' | 'teaching';
export interface BoardCatalogItem { kind: BoardImportSource['kind']; category?: Exclude<BoardPrebuildCategory, 'all'>; title: string; summary: string; source: BoardImportSource }
export interface BoardSourceRequest { board_id: string; item_id: string; source_ref_id: string }
export interface SourceWindowRequest {
  anchor_lid?: string;
  direction?: 'around' | 'before' | 'after';
  include_outline?: boolean;
}
export interface BoardSourceReadRequest extends BoardSourceRequest, SourceWindowRequest {}
export type SourceWindowLoader = (options: SourceWindowRequest) => Promise<BoardSourceReadResponse>;
export interface BoardSourceReadResponse {
  source_ref_id: string;
  published_book_ref?: PublishedBookRef;
  source_lid: string;
  focus_lid: string;
  segments: { lid: string; kind: string; text: string; start?: number; highlights: { start: number; end: number }[] }[];
  // Cursors identify the included edge leaf; before/after exclude that anchor.
  previous_lid: string | null;
  next_lid: string | null;
  outline?: Pick<import('./reader-outline').OutlineItem, 'lid' | 'title' | 'depth' | 'span'>[];
  raw_outline?: BoardSourceReadResponse['outline'];
}
export interface BoardUpdateRequest {
  note_refs?: import('./generated/NoteRef').NoteRef[];
  board_id: string; expected_revision: number; title?: string;
  positions?: { item_id: string; position: { x: number; y: number }; size?: { width: number; height: number } }[];
  remove_item_ids?: string[];
}
import type { BookQueryRequest } from "./generated/BookQueryRequest";
import type { QueryOutcome } from "./generated/QueryOutcome";
import type { ToolError } from "./generated/ToolError";
import type { OuterOutcome } from "./generated/OuterOutcome";
import type { AgentAnswerPart } from "./generated/AgentAnswerPart";
import type { AgentAnswerSource } from "./generated/AgentAnswerSource";
import type { AgentAnswerView } from "./generated/AgentAnswerView";
import type { AgentEffect } from "./generated/AgentEffect";
import type { TraceStep } from "./generated/TraceStep";
import type { QueryAudit } from "./generated/QueryAudit";
import type { HistoricalBackfillJobRequest } from "./generated/HistoricalBackfillJobRequest";
import type { HistoricalBackfillStartRequest } from "./generated/HistoricalBackfillStartRequest";
import type { HistoricalBackfillStateView } from "./generated/HistoricalBackfillStateView";
import type { ProfileManifest } from "./generated/ProfileManifest";
import type { ProfileInfluence } from "./generated/ProfileInfluence";
import type { ProfileCollectionRuleMatcherView } from "./generated/ProfileCollectionRuleMatcherView";
import type { ProfileCollectionRuleView } from "./generated/ProfileCollectionRuleView";
import type { ProfileFactDraftView } from "./generated/ProfileFactDraftView";
import type { ProfileGovernanceActionRequest } from "./generated/ProfileGovernanceActionRequest";
import type { ProfileGovernanceMutationRequest } from "./generated/ProfileGovernanceMutationRequest";
import type { ProfileGovernanceOutcomeView } from "./generated/ProfileGovernanceOutcomeView";
import type { ProfileGovernanceResponseView } from "./generated/ProfileGovernanceResponseView";
import type { ProfileMemoryState } from "./generated/ProfileMemoryState";
import type { ProfileMemoryUpdate } from "./generated/ProfileMemoryUpdate";
import type { ProfileMemoryUpdateKind } from "./generated/ProfileMemoryUpdateKind";
import type { ProfileSummary } from "./generated/ProfileSummary";
import type { ProfileUsageTrace } from "./generated/ProfileUsageTrace";
import type { ReaderLayoutAction } from "./generated/ReaderLayoutAction";
import type { ReaderLayoutApplyOutcome } from "./generated/ReaderLayoutApplyOutcome";
import type { ReaderLayoutProposal } from "./generated/ReaderLayoutProposal";
import type { ReaderLayoutState } from "./generated/ReaderLayoutState";
import type { PaperReadingGuide } from "./generated/PaperReadingGuide";
import type { PaperReadingMode } from "./generated/PaperReadingMode";
import type { PaperReadingStage } from "./generated/PaperReadingStage";
import type { PaperMetadataProjection } from "./generated/PaperMetadataProjection";
import type { PaperLexiconProjection } from "./generated/PaperLexiconProjection";
import type { StructureProjection } from "./generated/StructureProjection";
import type { PaperMinimapBase } from "./generated/PaperMinimapBase";
import type { ReaderPaperMinimapState } from "./generated/ReaderPaperMinimapState";
import type { PaperMinimapLensProjection } from "./generated/PaperMinimapLensProjection";
import type { PaperMinimapApplyOutcome } from "./generated/PaperMinimapApplyOutcome";
import type { PaperMinimapCommand } from "./generated/PaperMinimapCommand";
import type { PaperViewportPosition } from "./generated/PaperViewportPosition";
import type { PaperMinimapEffect } from "./generated/PaperMinimapEffect";

export type {
  Manifest,
  BookQueryRequest,
  QueryOutcome,
  OuterOutcome,
  AgentAnswerPart,
  AgentAnswerSource,
  AgentAnswerView,
  AgentEffect,
  TraceStep,
  QueryAudit,
  HistoricalBackfillJobRequest,
  HistoricalBackfillStartRequest,
  HistoricalBackfillStateView,
  ProfileManifest,
  ProfileInfluence,
  ProfileCollectionRuleMatcherView,
  ProfileCollectionRuleView,
  ProfileFactDraftView,
  ProfileGovernanceActionRequest,
  ProfileGovernanceMutationRequest,
  ProfileGovernanceOutcomeView,
  ProfileGovernanceResponseView,
  ProfileMemoryState,
  ProfileMemoryUpdate,
  ProfileMemoryUpdateKind,
  ProfileSummary,
  ProfileUsageTrace,
  ReaderLayoutAction,
  ReaderLayoutApplyOutcome,
  ReaderLayoutProposal,
  ReaderLayoutState,
  PaperReadingGuide,
  PaperReadingMode,
  PaperReadingStage,
  PaperMetadataProjection,
  PaperLexiconProjection,
  StructureProjection,
  PaperMinimapBase,
  ReaderPaperMinimapState,
  PaperMinimapLensProjection,
  PaperMinimapApplyOutcome,
  PaperMinimapCommand,
  PaperViewportPosition,
  PaperMinimapEffect,
};

const BASE = "/api";
export interface McpCredential {
  credential_id: string; label: string; created_at: number; revoked_at: number | null; active: boolean;
}
export interface McpUsage {
  month_hk: string; free_granted: number; free_used: number; free_remaining: number; free_resets_at: string;
  paid_remaining: number; paid_next_expires_at: string | null;
  call_packs: Array<{ pack_id: string; pack_count: number; total_units: number; adjusted_units: number;
    used_units: number; remaining_units: number; available_units: number; opened_at: string; expires_at: string }>;
  top_up_url: string; top_up_instruction: string;
}
export interface AccountMcpState { credentials: McpCredential[]; usage: McpUsage; mcp_url: string }
export const agentRunEventsUrl = (turnId: string, cursor?: string) => `${BASE}/agent/runs/${encodeURIComponent(turnId)}/events${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`;

/** reader.* 会话态(符 V3 §4.2),与 Rust `Viewport`/`ReaderState` 对齐(memory 类型未走 ts-rs,在此手定)。 */
export interface Viewport {
  anchor_lid: string;
  top_lid: string;
  bottom_lid: string;
  width: number;
  visible_lids: string[];
}
export interface ViewportEffect {
  ok: boolean;
  viewport: Viewport;
}
export interface ReaderState {
  visible_position?: VisibleReadingPosition | null;
  book_id: string;
  revision: number;
  viewport: Viewport;
  open_panels: string[];
  selection: string | null;
  layout: ReaderLayoutState;
  profile: ProfileSummary;
}
export interface VisibleReadingPosition {
  lid: string;
  text_position?: { start: number; end: number; text: string };
  ranges: { lid: string; start: number; end: number }[];
}
export interface PaperMinimapStateResponse {
  base: PaperMinimapBase;
  state: ReaderPaperMinimapState;
  lens: PaperMinimapLensProjection | null;
  lens_error?: ToolError;
}
export interface PaperMinimapLocalization {
  book_id: string;
  book_version: string;
  base_map_rev: string;
  locale: "zh-CN";
  source: "llm" | "cache" | "fallback";
  region_labels: Record<string, string>;
  landmark_labels: Record<string, string>;
  warning: string | null;
}
export interface HighlightEffect {
  ok: boolean;
  highlight_id: string;
}
export interface NoteEffect {
  ok: boolean;
  note_id: string;
  status: NoteSaveStatus;
}
/** 段内字符区间(高亮选区,UTF-16 偏移,相对该 LID 文本)`[ADR-0031]`。 */
export interface TextRange {
  start: number;
  end: number;
}
export type SelectionResolution = "resolved" | "partial";
export type SelectionResolutionBasis = "exact" | "recovered";
export type PdfSelectionRecoveryDifference =
  | "layout_whitespace"
  | "hyphen_representation"
  | "formula_representation";

export type PdfSelectionRecoveryPolicyVersion =
  | "pdf_selection_recovery.v1"
  | "pdf_selection_recovery.v2";
export type PdfSelectionDiagnostic =
  | "material_or_ambiguous"
  | "insufficient_visible_evidence"
  | "no_source_glyph";
export interface SelectedRange {
  lid: string;
  range: TextRange;
}
export interface SelectionContext {
  status: SelectionResolution;
  resolution_basis?: SelectionResolutionBasis;
  raw_quote: string;
  resolved_quote: string;
  ranges: SelectedRange[];
}
export type { NoteBodyPlacement } from "./generated/NoteBodyPlacement";
import type { NoteBodyPlacement } from "./generated/NoteBodyPlacement";
export type NoteSaveStatus = "CREATED" | "EXISTING";
/** memory 记录(符 V3 §4.3;JSON 字段 `type` = Rust mem_type 的 serde rename)。 */
export interface MemoryRecord {
  mem_id: string;
  type: string;
  layer: string;
  book_id: string;
  anchor: { lid?: string | null; concept?: string | null };
  content: string;
  range?: TextRange | null; // 高亮段内区间;note / 整段高亮为空 `[ADR-0031]`
  selection_context?: SelectionContext | null;
  note_placement?: NoteBodyPlacement | null;
  note?: NoteData | null;
  generated_at?: string;
  source_session_id?: string | null;
}
export interface NoteSaveOutcome {
  status: NoteSaveStatus;
  record: MemoryRecord;
}
export interface SourceFingerprintResponse {
  book_id: string;
  source_fingerprint: string;
}
export interface BookText {
  lid: string;
  text: string;
}
export interface ImageAssetManifestEntry {
  kind: "image";
  lid: string;
  alt: string;
  original_src: string;
  source: "markdown" | "epub" | "data_uri";
  status: "available" | "missing" | "external" | "unsupported";
  stored_path: string | null;
  url_path: string | null;
  mime: string | null;
  sha256: string | null;
  size_bytes: number | null;
  warning: string | null;
}
export interface AssetManifest {
  version: "asset_manifest.v1";
  book_id: string;
  images: ImageAssetManifestEntry[];
}
export interface BookCoverSource { kind: 'image' | 'pdf'; url: string }
export interface BookLibraryEntry {
  title?: string | null;
  name: string;
  book_id: string;
  dir: string;
  route: "reader" | "workbench";
  has_course?: boolean;
  cover?: BookCoverSource | null;
}
export interface BookLibraryResponse {
  root: string;
  books: BookLibraryEntry[];
}

export interface DesktopStatus {
  desktop_host: boolean;
  reader_only?: boolean;
  active_book: boolean;
  book_dir: string | null;
  library_root: string;
  library_root_available: boolean;
}
export type PdfCapabilityStatus = "unavailable" | "available" | "degraded" | "stale" | "failed";
export interface PdfCapability {
  status: PdfCapabilityStatus;
  reason?: string;
  artifact_path?: string;
  report_path?: string;
  config_hash?: string;
}
export interface PdfAlignmentQuality {
  policy_version: "hybrid_quality_policy.v1";
  tier: "full" | "degraded";
  unit_location_ratio: number;
  exact_text_span_ratio: number;
  exact_formula_ratio: number;
  heading_location_ratio: number;
  report_path: string;
}
export interface SourceManifestV2 {
  version: "source_manifest.v2";
  book_id: string;
  canonical_source: {
    kind: "reconciled_markdown" | "pdf_text";
    path: "source.txt";
    citation_anchor: "lid";
    sha256: string;
  };
  original_pdf?: {
    path: string;
    sha256: string;
    fingerprint?: string;
    citation_anchor: false;
  };
  capabilities: {
    view_pdf: PdfCapability;
    project_lid_to_pdf: PdfCapability;
    resolve_pdf_selection: PdfCapability;
    project_ranges_to_pdf: PdfCapability;
  };
  alignment_quality?: PdfAlignmentQuality;
}

const PDF_CAPABILITY_STATUSES = new Set<PdfCapabilityStatus>([
  "unavailable",
  "available",
  "degraded",
  "stale",
  "failed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPdfCapability(value: unknown): value is PdfCapability {
  if (!isRecord(value) || !PDF_CAPABILITY_STATUSES.has(value.status as PdfCapabilityStatus)) {
    return false;
  }
  return ["reason", "artifact_path", "report_path", "config_hash"]
    .every((key) => value[key] === undefined || typeof value[key] === "string");
}

function parseSourceManifestV2(value: unknown): SourceManifestV2 | null {
  if (!isRecord(value) || value.version !== "source_manifest.v2" || typeof value.book_id !== "string") {
    return null;
  }
  const source = value.canonical_source;
  if (
    !isRecord(source)
    || (source.kind !== "reconciled_markdown" && source.kind !== "pdf_text")
    || source.path !== "source.txt"
    || source.citation_anchor !== "lid"
    || typeof source.sha256 !== "string"
  ) {
    return null;
  }
  const capabilities = value.capabilities;
  if (
    !isRecord(capabilities)
    || !isPdfCapability(capabilities.view_pdf)
    || !isPdfCapability(capabilities.project_lid_to_pdf)
    || !isPdfCapability(capabilities.resolve_pdf_selection)
    || !isPdfCapability(capabilities.project_ranges_to_pdf)
  ) {
    return null;
  }
  const originalPdf = value.original_pdf;
  if (
    originalPdf !== undefined
    && (
      !isRecord(originalPdf)
      || typeof originalPdf.path !== "string"
      || typeof originalPdf.sha256 !== "string"
      || originalPdf.citation_anchor !== false
      || (originalPdf.fingerprint !== undefined && typeof originalPdf.fingerprint !== "string")
    )
  ) {
    return null;
  }
  return value as unknown as SourceManifestV2;
}
export interface PdfPageRect {
  pageIndex: number;
  bbox: [number, number, number, number];
}
export interface PdfRegion extends PdfPageRect {
  region_id: string;
}
export interface PdfSourceMapEntryV1 {
  lid: string;
  source_span: TextRange;
  status: "word_mapped" | "line_fallback" | "block_fallback" | "unmapped" | "excluded";
  regions: PdfRegion[];
  primary_region?: PdfRegion;
  alignment: { confidence: number; reason?: string; trace_id?: string };
}
export interface PdfSourceMapEntryV2 {
  lid: string;
  source_span: TextRange;
  precision: "char_exact" | "region_exact" | "partial" | "unmapped";
  regions: PdfRegion[];
  exact_source_spans: TextRange[];
  primary_region?: PdfRegion;
  alignment: { unit_id: string; reason: string; trace_id?: string };
}
export type PdfSourceMapEntry = PdfSourceMapEntryV1 | PdfSourceMapEntryV2;

interface PdfSourceMapBase {
  book_id: string;
  coordinate_system: {
    space: "pdf_user_space";
    origin: "bottom_left";
    unit: "pt";
    rotation_applied: false;
  };
  pages: Array<{
    ocr_lines?: import("../../core/src/pdf-ocr").PdfOcrLine[];
    pageIndex: number;
    page_label?: string;
    width: number;
    height: number;
    rotate: 0 | 90 | 180 | 270;
    view: [number, number, number, number];
  }>;
  page_region_index: Record<string, string[]>;
  config_hash: string;
}
export interface PdfSourceMapV1 extends PdfSourceMapBase {
  version: "pdf_source_map.v1";
  entries: PdfSourceMapEntryV1[];
  excluded_regions: PdfRegion[];
  page_excluded_index: Record<string, string[]>;
}
export interface PdfSourceMapV2 extends PdfSourceMapBase {
  version: "pdf_source_map.v2";
  entries: PdfSourceMapEntryV2[];
}
export type PdfSourceMap = PdfSourceMapV1 | PdfSourceMapV2;
export interface PdfSelectionResolveResponse {
  status: "resolved" | "partial" | "unresolved";
  diagnostic?: PdfSelectionDiagnostic;
  resolution_basis?: SelectionResolutionBasis;
  recovery_policy_version?: PdfSelectionRecoveryPolicyVersion;
  recovered_differences?: PdfSelectionRecoveryDifference[];
  recovered_difference_counts?: Partial<Record<PdfSelectionRecoveryDifference, number>>;
  ranges: Array<{
    lid: string;
    range: TextRange;
    source_span: TextRange;
    quote_markdown: string;
  }>;
  quote_markdown: string;
}
export type SelectionTranslationRequest = SelectionContext & { target_locale?: 'zh-CN' | 'en' };
export interface SelectionTranslationResponse {
  translation_markdown: string;
  target_locale: "zh-CN" | "en";
}
export interface PdfRangesProjectResponse {
  projections: Array<{
    lid: string;
    range: TextRange;
    status: "exact" | "partial" | "unmapped";
    diagnostic?: PdfSelectionDiagnostic;
    resolution_basis?: SelectionResolutionBasis;
    recovery_policy_version?: PdfSelectionRecoveryPolicyVersion;
    recovered_differences?: PdfSelectionRecoveryDifference[];
    recovered_difference_counts?: Partial<Record<PdfSelectionRecoveryDifference, number>>;
    rects: Array<{
      pageIndex: number;
      bbox: [number, number, number, number];
      source_span: TextRange;
    }>;
    covered_range?: TextRange;
    terminal_rect?: {
      pageIndex: number;
      bbox: [number, number, number, number];
      source_span: TextRange;
    };
  }>;
}
export type BuildIntentMode = "read_now" | "standard_deep" | "goal_directed";
export type BuildPlanningSource = "reader_provider" | "codex" | "deterministic" | "stored_plan";
export type IntentArtifactType = "timeline" | "concept_map" | "comparison_table" | "argument_map";
export interface BuildIntentPlannerCandidateV1 {
  version: "build_intent_planner_candidate.v1";
  goal_kind: "learn" | "analyze" | "compare" | "write" | "reference" | "other";
  source_scope: { whole_book: boolean; lids: string[]; sections: string[] };
  desired_artifacts: IntentArtifactType[];
  usage_horizon: "one_off" | "project" | "long_term";
}
export interface BuildIntentV1 extends Omit<BuildIntentPlannerCandidateV1, "version"> {
  version: "build_intent.v1";
  intent_id: string;
  revision: number;
  book_id: string;
  source_fingerprint: string;
  content_profile: { id: "technical_learning"; version: "technical_learning_v0" } | { id: "paper"; version: "paper_v0" };
  user_goal: string;
  privacy: "reader_private";
  status: "draft" | "confirmed" | "superseded" | "stale_source" | "deleted";
  created_at: string;
  confirmed_at?: string;
  supersedes_intent_id?: string;
}
export type ArtifactBlueprintOrigin = "system" | "user_private" | "one_off";
export type ArtifactBlueprintShape = "collection" | "table" | "graph" | "sequence" | "document";
export interface ArtifactBlueprintV1 {
  version: "artifact_blueprint.v1";
  blueprint_id: string;
  blueprint_version: string;
  origin: ArtifactBlueprintOrigin;
  title: string;
  purpose: string;
  shape: ArtifactBlueprintShape;
  record_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additional_properties: false;
    max_properties: number;
  };
  relation_schema?: unknown;
  routing: { use_when: string[]; avoid_when: string[]; covered_topics: string[]; scope_label: string };
  search_fields: Array<{ path: string; weight: number; analyzer: "text" | "keyword" }>;
  summary_fields: string[];
  evidence_policy: { required_per_record: true; anchor: "lid" };
  limits: { max_records: number; max_relations: number; max_text_chars: number };
}
export interface BuildIntentPlannerCandidateV2 {
  version: "build_intent_planner_candidate.v2";
  goal_kind: BuildIntentPlannerCandidateV1["goal_kind"];
  source_scope: BuildIntentPlannerCandidateV1["source_scope"];
  artifacts: Array<{
    source: ArtifactBlueprintOrigin;
    blueprint_id: string;
    blueprint_version: string;
    blueprint?: ArtifactBlueprintV1;
  }>;
  usage_horizon: BuildIntentPlannerCandidateV1["usage_horizon"];
}
export interface BuildIntentV2 extends Omit<BuildIntentPlannerCandidateV2, "version" | "artifacts"> {
  version: "build_intent.v2";
  intent_id: string;
  revision: number;
  book_id: string;
  source_fingerprint: string;
  content_profile: BuildIntentV1["content_profile"];
  user_goal: string;
  privacy: "reader_private";
  status: BuildIntentV1["status"];
  created_at: string;
  confirmed_at?: string;
  supersedes_intent_id?: string;
}
export interface BuildPlanEstimateV1 {
  input_tokens: { lower: number; upper: number; coverage: number };
  output_tokens: { lower: number; upper: number; coverage: number };
  wall_clock_minutes: { p50?: number; p95?: number; confidence: "none" | "low" | "medium" | "high" };
  unknown_stages: string[];
  historical_match: { stage: boolean; policy: boolean; model: boolean; harness: boolean; sample_count: number };
}
export interface BuildDecisionRequestV2 {
  version: "build_decision_request.v2";
  decision_id: string;
  job_id?: string;
  scope: { kind: "stage"; stage: BuildStageId } | { kind: "build_plan"; plan_id: string; plan_digest: string };
  kind: "build_intent_plan" | BuildDecisionRequest["kind"];
  options: Array<{ id: string; label: string; description?: string }>;
  status: "pending" | "answered";
}
export interface BuildPlanV1 {
  version: "build_plan.v1";
  plan_id: string;
  revision: number;
  book_id: string;
  source_fingerprint: string;
  content_profile: BuildIntentV1["content_profile"];
  recipe_id: "standard_deep" | "goal_directed";
  intent_id?: string;
  intent_digest?: string;
  public_stage_closure: string[];
  private_artifacts: Array<{
    artifact_id: string;
    artifact_type: IntentArtifactType;
    source_scope: BuildIntentPlannerCandidateV1["source_scope"];
    required_public_capabilities: string[];
    evidence_policy: "lid_required";
  }>;
  reuse: Array<{ artifact: string; freshness_digest: string }>;
  create: string[];
  excluded: Array<{ artifact: string; reason: string }>;
  estimate: BuildPlanEstimateV1;
  budget: { max_total_tokens?: number; max_wall_clock_minutes?: number; on_exceed: "needs_user" };
  status: "draft" | "confirmed" | "superseded" | "stale_source" | "completed";
  plan_digest: string;
  confirmation_source?: "reader_ui" | "codex_conversation" | "explicit_legacy_command";
  created_at: string;
  confirmed_at?: string;
}
export interface BuildPlanV2 extends Omit<BuildPlanV1, "version" | "private_artifacts"> {
  version: "build_plan.v2";
  private_artifacts: Array<{
    artifact_id: string;
    source_scope: BuildIntentPlannerCandidateV1["source_scope"];
    blueprint: ArtifactBlueprintV1;
    blueprint_digest: string;
    required_public_capabilities: string[];
  }>;
}
export interface BuildIntentSelectionV1 {
  version: "build_intent_selection.v1";
  mode: BuildIntentMode;
  intent: BuildIntentV1 | null;
  intent_digest: string | null;
  plan: BuildPlanV1 | null;
  estimate_input: unknown | null;
  decision_request: BuildDecisionRequestV2 | null;
}
export interface BuildIntentSelectionV2 {
  version: "build_intent_selection.v2";
  mode: BuildIntentMode;
  intent: BuildIntentV2 | null;
  intent_digest: string | null;
  plan: BuildPlanV2 | null;
  estimate_input: unknown | null;
  decision_request: BuildDecisionRequestV2 | null;
}
export type BuildIntentSelection = BuildIntentSelectionV1 | BuildIntentSelectionV2;
export interface IntentBuildInspectionV1 {
  version: "intent_build_inspection.v1";
  book_id: string;
  store_revision: number;
  intents: Array<{ intent_id: string; revision: number; status: BuildIntentV1["status"]; source_fingerprint: string }>;
  plans: Array<{ plan_id: string; revision: number; status: BuildPlanV1["status"]; plan_digest: string; intent_id?: string }>;
  active_overlay?: { intent_id: string; plan_id: string };
}
export interface BuildIntentResponseV1 {
  version: "build_intent_response.v1";
  planning_source: BuildPlanningSource;
  selection: BuildIntentSelection;
  inspection: IntentBuildInspectionV1;
}
export interface BuildIntentStatusResponseV1 {
  version: "build_intent_status_response.v1";
  inspection: IntentBuildInspectionV1;
}
export interface IntentTimelinePayloadV1 {
  items: Array<{ id: string; label: string; order_hint?: string; evidence_lids: string[] }>;
}
export interface IntentConceptMapPayloadV1 {
  nodes: Array<{ id: string; label: string; evidence_lids: string[] }>;
  links: Array<{ source: string; target: string; relation: string; evidence_lids: string[] }>;
}
export interface IntentComparisonTablePayloadV1 {
  rows: Array<{ subject: string; dimensions: Record<string, unknown>; evidence_lids: string[] }>;
}
export type IntentArgumentRole = "problem" | "method" | "evidence" | "result" | "limitation" | "future_work";
export interface IntentArgumentMapPayloadV1 {
  claims: Array<{ id: string; claim: string; role: IntentArgumentRole; evidence_lids: string[] }>;
  relations: Array<{ source: string; target: string; relation: string; evidence_lids: string[] }>;
}
export type IntentArtifactCompatibilityType = IntentArtifactType | "custom";
export interface IntentArtifactDisplayBlueprintV1 {
  title: string;
  purpose: string;
  shape: ArtifactBlueprintShape;
  summary_fields: string[];
}
export interface IntentArtifactInstanceRecordV2 {
  record_id: string;
  data: Record<string, unknown>;
  evidence_lids: string[];
}
export interface IntentArtifactInstanceRelationV2 {
  relation_id: string;
  source: string;
  target: string;
  data: Record<string, unknown>;
  evidence_lids: string[];
}
export interface IntentArtifactInstanceV2 {
  version: "artifact_instance.v2";
  blueprint_digest?: string;
  records: IntentArtifactInstanceRecordV2[];
  relations?: IntentArtifactInstanceRelationV2[];
}
export interface IntentArtifactInstanceV3 {
  version: "artifact_instance.v3";
  blueprint_id: string;
  blueprint_version: string;
  records: IntentArtifactInstanceRecordV2[];
  relations?: IntentArtifactInstanceRelationV2[];
}
export type IntentArtifactPayload =
  | IntentTimelinePayloadV1
  | IntentConceptMapPayloadV1
  | IntentComparisonTablePayloadV1
  | IntentArgumentMapPayloadV1
  | IntentArtifactInstanceV2
  | IntentArtifactInstanceV3;
type PendingIntentArtifactProjectionV1 = {
  artifact_id: string;
  artifact_type: IntentArtifactCompatibilityType;
  state: "pending";
  blueprint?: IntentArtifactDisplayBlueprintV1;
  payload?: never;
  payload_digest?: never;
  accepted_at?: never;
};
type AcceptedIntentArtifactProjectionV1 = {
  artifact_id: string;
  artifact_type: IntentArtifactCompatibilityType;
  state: "accepted";
  blueprint?: IntentArtifactDisplayBlueprintV1;
  payload: IntentArtifactPayload;
  payload_digest: string;
  accepted_at: string;
};
export type IntentArtifactProjectionV1 =
  | PendingIntentArtifactProjectionV1
  | AcceptedIntentArtifactProjectionV1;
export interface IntentArtifactOverlayV1 {
  version: "intent_artifact_overlay.v1";
  book_id: string;
  intent_id: string;
  plan_id: string;
  plan_digest: string;
  artifacts: IntentArtifactProjectionV1[];
}
export interface IntentArtifactOverlayResponseV1 {
  version: "intent_artifact_overlay_response.v1";
  overlay: IntentArtifactOverlayV1;
}
export type IntentBuildReaderUsageKind = "reader_ready" | "artifact_opened" | "artifact_cited";
export interface IntentBuildUsageAppendResultV1 {
  version: "intent_build_usage_append_result.v1";
  event_id: string;
  disposition: "created" | "existing";
}
export interface IntentBuildAblationReportV1 {
  version: "intent_build_ablation_report.v1";
  book_id: string;
  as_of: string;
  window_days: number;
  event_count: number;
  modes: Array<{
    mode: BuildIntentMode;
    selection_count: number;
    plan_revisions: Array<{
      plan_id: string;
      revision: number;
      plan_digest: string;
      confirmation_source: "reader_ui" | "codex_conversation" | "explicit_legacy_command";
      intent_id?: string;
    }>;
    estimate: { token_lower: number; token_upper: number; unknown_item_count: number };
    actual: {
      attempt_count: number;
      outcome_counts: Record<"committed" | "retryable_failure" | "needs_user" | "cancelled", number>;
      known_usage_attempts: number;
      unavailable_usage_attempts: number;
      known_usage_coverage: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      estimated_input_tokens: number;
      estimated_output_tokens: number;
      wall_clock_ms: number;
    };
    timing: { first_readable_ms: number | null; first_goal_artifact_ms: number | null };
    consumption_7d: {
      accepted_artifacts: number;
      opened_artifacts: number;
      cited_artifacts: number;
      open_rate: number | null;
      citation_rate: number | null;
      open_events: number;
      citation_events: number;
    };
    artifact_costs: Array<{
      artifact_type: IntentArtifactType;
      attempt_count: number;
      committed_attempts: number;
      failed_or_cancelled_attempts: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      wall_clock_ms: number;
    }>;
  }>;
  privacy: { raw_goal: false; artifact_body: false; lid_or_quote: false; user_profile: false };
}
export type BuildRoute = "reader" | "workbench";
export type BuildReadinessStatus = "trusted_book" | "missing" | "incomplete" | "needs_review" | "stale_input";
export type BuildStageStatus = "blocked" | "missing" | "done" | "needs_review" | "stale" | "incomplete";
export type BuildJobStatus = "ready" | "running" | "needs_user" | "failed" | "done" | "stale_input" | "interrupted";
export type SourceReviewDecisionKind = "accept_markdown" | "accept_pdf" | "use_candidate" | "manual_edit" | "keep_blocked";
export type BuildStageId =
  | "source_reconciliation"
  | "hybrid_foundation"
  | "pass1"
  | "paper_metadata"
  | "paper_lexicon"
  | "profile_sidecar"
  | "pass2"
  | "book_structure"
  | "paper_reading_guide"
  | "formal_objects"
  | "cognitive_materials"
  | "teaching_publish";
export type ExecutorId = "codex" | "opencode" | "claude" | "manual";
export type WorkbenchAdapterMode = "builtin" | "contract_only" | "fake_success" | "fake_failure" | "fake_permission";
export interface BuildStageReadiness {
  stage: BuildStageId;
  status: BuildStageStatus;
  reason?: string;
}
export interface BuildWorkbenchReadiness {
  route: BuildRoute;
  status: BuildReadinessStatus;
  reasons: string[];
  stages: Record<BuildStageId, BuildStageReadiness>;
}
export interface BuildDecisionRequest {
  decision_id: string;
  job_id: string;
  stage: BuildStageId;
  kind:
    | "source_reconciliation_mode"
    | "hybrid_source_strategy"
    | "alignment_repair_strategy"
    | "executor_selection"
    | "review_acceptance"
    | "artifact_conflict_resolution"
    | "continue_or_restart"
    | "sidecar_plan";
  prompt: string;
  options: Array<{ id: string; label: string; description?: string }>;
  status: "pending" | "answered";
  answer?: string;
  created_at: string;
  resolved_at?: string;
}
export interface ExecutorPermissionRequest {
  request_id: string;
  run_id: string;
  executor: ExecutorId;
  category:
    | "sandbox_escalation"
    | "network"
    | "filesystem"
    | "mcp_tool"
    | "skill_script"
    | "shell_command"
    | "destructive_action"
    | "other";
  action_summary: string;
  scope_hint: "once" | "stage" | "job" | "profile";
  native?: unknown;
  status: "pending" | "granted" | "denied";
  created_at: string;
  resolved_at?: string;
}
export interface BuildJobEvent {
  event_id: string;
  job_id: string;
  created_at: string;
  type:
    | "job_created"
    | "job_reused"
    | "job_marked_stale"
    | "job_resumed"
    | "job_event_appended"
    | "executor_started"
    | "stage_runner_spawned"
    | "stage_started"
    | "stage_completed"
    | "stage_blocked"
    | "stage_failed"
    | "readiness_recomputed"
    | "run_interrupted"
    | "job_recovered"
    | "executor_contract_written"
    | "executor_completed"
    | "executor_failed"
    | "source_review_decision_recorded"
    | "decision_requested"
    | "decision_resolved"
    | "permission_requested"
    | "permission_resolved";
  stage?: BuildStageId;
  message?: string;
  payload?: unknown;
}
export interface ActiveExecutorRun {
  run_id: string;
  stage: BuildStageId;
  unit_id?: string;
  executor: ExecutorId;
  telemetry?: {
    pid?: number;
    command?: string;
    started_at?: string;
    last_heartbeat_at?: string;
    tokens_used?: number;
    cost_usd?: number;
    stdout_path?: string;
    stderr_path?: string;
  };
}
export interface BuildJobState {
  version: "build_job_state.v1";
  job_id: string;
  book_id: string;
  input_fingerprint: {
    paper_md_sha256: string;
    paper_pdf_sha256: string;
    config_hash: string;
  };
  status: BuildJobStatus;
  active_run?: ActiveExecutorRun;
  events: BuildJobEvent[];
  decision_requests: BuildDecisionRequest[];
  permission_requests: ExecutorPermissionRequest[];
  failure_summary?: {
    stage?: BuildStageId;
    run_id?: string;
    message: string;
    failed_at: string;
    exit_code?: number;
    stdout_path?: string;
    stderr_path?: string;
    recoverable?: boolean;
  };
  created_at: string;
  updated_at: string;
}
export interface WorkbenchInputFingerprint {
  paper_md_sha256: string;
  paper_pdf_sha256: string;
  config_hash: string;
}
export interface WorkbenchInputManifest {
  version: "workbench_input_manifest.v1";
  book_id: string;
  profile_id: "paper";
  display_title: string;
  created_at: string;
  updated_at: string;
  inputs: {
    paper_md?: {
      path: string;
      sha256: string;
      size_bytes: number;
      source: "uploaded_text" | "selected_path";
      original_path?: string | null;
    };
    paper_pdf: {
      path: string;
      sha256: string;
      size_bytes: number;
      source: "uploaded_base64" | "selected_path";
      original_path?: string | null;
    };
  };
  config_hash: string;
  fingerprint: WorkbenchInputFingerprint;
  trusted: false;
}
export interface SidecarFormDraft {
  version: "sidecar_form_draft.v1";
  fields: Array<{
    id: string;
    label: string;
    value: unknown;
    editable: boolean;
  }>;
  default_options?: Array<{
    target_view: string;
    label: string;
    description: string;
    output_contract?: unknown;
    validation_rules?: string[];
  }>;
}
export interface SidecarPlan {
  version: "sidecar_plan.v1";
  book_id?: string;
  plan_id?: string;
  status: "draft" | "confirmed" | "rejected";
  stage: "custom_sidecar";
  confirmation_required?: true;
  selected_option?: string;
  sidecar_generation_allowed: boolean;
  intent?: unknown;
  form_draft?: SidecarFormDraft;
  validation_rules?: string[];
  created_at?: string;
  confirmed_at?: string;
}
export interface SourceReviewBlock {
  id: string;
  status: string;
  reason: string;
  md_excerpt?: string;
  pdf_excerpt?: string;
  candidate_text?: string;
  review_question?: string;
  md_context?: string;
  pdf_context?: string;
  pdf_page_index?: number;
  pdf_page_label?: string;
  pdf_line_start?: number;
  pdf_line_end?: number;
  comparison_score?: number;
  difference?: { markdown: string; pdf: string };
  evidence?: unknown;
}
export type SourceReviewLlmDifferenceKind =
  | "formatting"
  | "wording"
  | "number"
  | "symbol"
  | "missing_in_markdown"
  | "extra_in_markdown"
  | "order"
  | "extraction_noise"
  | "uncertain";
export type SourceReviewLlmRecommendation = "keep_markdown" | "use_pdf" | "manual_edit" | "uncertain";
export interface SourceReviewLlmDifference {
  kind: SourceReviewLlmDifferenceKind;
  markdown: string;
  pdf: string;
  explanation: string;
}
export interface SourceReviewLlmSuggestion {
  version: "source_review_llm_suggestion.v1";
  block_id: string;
  basis: "markdown_and_pdf_extracted_text";
  summary: string;
  differences: SourceReviewLlmDifference[];
  recommendation: SourceReviewLlmRecommendation;
  replacement_text: string;
  confidence: number;
  warnings: string[];
}
export interface SourceReviewDecision {
  block_id: string;
  decision: SourceReviewDecisionKind;
  replacement_text?: string;
  note?: string | null;
  block_status?: string | null;
  block_reason?: string | null;
  resolved_at: string;
}
export interface SourceReviewSnapshot {
  report: unknown | null;
  unresolved: SourceReviewBlock[];
  review_draft_markdown: string | null;
  decisions: {
    version: "source_review_decisions.v1";
    book_id?: string;
    stage?: "source_reconciliation";
    input_fingerprint?: unknown;
    decisions: SourceReviewDecision[];
    created_at?: string;
    updated_at?: string;
  } | null;
  ready_for_rerun: boolean;
}
export interface BuildWorkbenchSnapshot {
  version: "build_workbench_snapshot.v1";
  book_id: string;
  readiness: BuildWorkbenchReadiness;
  input: {
    manifest: WorkbenchInputManifest | null;
    fingerprint: WorkbenchInputFingerprint | null;
    ready: boolean;
  };
  jobs: BuildJobState[];
  source_review: SourceReviewSnapshot;
  operations: {
    warnings: Array<{ code: string; message: string; job_id?: string | null; stage?: BuildStageId | null }>;
    permission_audit: Array<{
      audit_id: string;
      job_id: string;
      request_id: string;
      run_id?: string | null;
      executor?: ExecutorId | null;
      category?: ExecutorPermissionRequest["category"] | null;
      action_summary?: string | null;
      scope_hint?: ExecutorPermissionRequest["scope_hint"] | null;
      granted: boolean;
      resolved_at: string;
    }>;
    retention: {
      max_jobs: number;
      max_events_per_job: number;
      max_permission_audit_entries: number;
    };
  };
  sidecar_plan: {
    plan: SidecarPlan | null;
    form_draft: SidecarFormDraft | null;
    build_spec: unknown | null;
  };
}
export interface FormulaParameter {
  symbol: string;
  label: string | null;
  meaning: string;
  unit: string | null;
  domain: string | null;
  evidence_lids: string[];
}
export interface FormulaComposition {
  source_lid: string;
  meaning: string;
  terms: string[];
  evidence_lids: string[];
}
export interface FormulaContextLink {
  target_lid: string;
  relation: string;
  description: string;
  evidence_lids: string[];
}
export interface FormulaSemantics {
  formula_lid: string;
  parameters: FormulaParameter[];
  composition: FormulaComposition;
  context_links: FormulaContextLink[];
}
export interface AskQuote {
  lid: string;
  quote: string;
  ranges?: SelectedRange[];
  status?: SelectionResolution;
  resolution_basis?: SelectionResolutionBasis;
  raw_quote?: string;
  resolved_quote?: string;
}
export interface AgentQuestionQuoteView {
  label: string;
  quote: string;
  status?: SelectionResolution;
  evidence_ranges?: EvidenceRange[];
}
export interface PendingBoardEdit {
  candidate_id?: string; candidate_revision: number; current_board_revision: number; item_ids: string[]; message: string; summary: string;
  requires_confirmation?: boolean; session_id?: string; turn_id?: string;
}
export interface BoardCandidateRequest { board_id: string; session_id: string; turn_id: string; candidate_id: string; candidate_revision: number }
export interface AgentChatTurn {
  can_explain_back?: boolean;
  board_commits?: BoardDelivery[];
  board_follow_up?: BoardFollowUp | null;
  board_delivery?: BoardDelivery | null;
  board_delivery_error?: { error_code: string; category: string; message: string } | null;
  music_question?: import('./music-api').MusicQuestionContext | null;
  video_question?: import("../../core/src/generated/VideoQuestionContext").VideoQuestionContext | null;
  published_book_ref?: import('./reader-context').PublishedBookRef | null;
  domain?: {
    presentation_requested?: boolean;
    presentation_source_turn_id?: string;
    course_retry_context?: AgentChatMeta['course_context'];
    teach_back_attempts?: { operation_id: string; expression_id: string }[];
    local_agent?: { id: string; name: string };
    personal_notes?: { references: import("./generated/NoteRef").NoteRef[]; adopted_references?: import("./generated/NoteRef").NoteRef[] } | null; workspace_goal_update?: import('./reader-context').WorkspaceGoal | null; teaching?: { session_id: string; revision: number; receipt_ids: string[] }[]; interaction?: import("./generated/ResolvedInteraction").ResolvedInteraction; effects: { effect_id: string; effect: { kind: "reader"; effect: AgentEffect } | { kind: "presentation"; reference: { presentation_id: string; revision: number } }; disposition: import("./effect-disposition").EffectDisposition | null }[];
  };
  teaching_ref?: string | null;
  pending_board_edit?: PendingBoardEdit | null;
  presentation_follow_up?: import('./generated/PresentationFollowUp').PresentationFollowUp | null;
  goal_ref?: { id: string; revision: number } | null;
  turn_id: string;
  user_turn_ordinal: number;
  user: string;
  status: "pending_assistant" | "completed" | "failed" | "cancelled";
  run_summary?: { effects: OuterOutcome["effects"]; trace: OuterOutcome["trace"]; activities?: RunActivity[] | null; last_seq?: number | null } | null;
  outcome?: OuterOutcome | null;
  error?: { error_code: string; category: string; message: string } | null;
  question_source_label: string | null;
  question_quote: AgentQuestionQuoteView | null;
  effect_labels: string[];
}
export interface BoardConversationSession {
  session_id: string;
  title: string;
  turns: AgentChatTurn[];
}
export interface BoardConversationResponse { board_id: string; sessions: BoardConversationSession[] }
export interface GoalWorkItem {
  id: string;
  description: string;
  status: "pending" | "in_progress" | "completed";
}
export interface ResidentGoal {
  id: string;
  revision: number;
  interpretation: string;
  requirements: { id: string; description: string; basis_turn_id: string; verification: "content" | "presentation_delivery" | "reader_action" }[];
  working: { focus: string; open_questions: string[]; next_move: string; items: GoalWorkItem[] };
  result_refs: string[];
  status: "open" | "completed" | "cancelled" | "superseded";
  last_stop_reason?: string | null;
}
export interface AgentChatTurnSummary {
  user: string;
  question_source_label: string | null;
  question_quote: AgentQuestionQuoteView | null;
}
export interface AgentChatSessionSummary {
  id: string;
  learning_workspace_id?: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  turn_count: number;
  turns: AgentChatTurnSummary[];
}
export interface AgentChatSession {
  id: string;
  learning_workspace_id?: string | null;
  book_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  turns: AgentChatTurn[];
  goals: ResidentGoal[];
}
export interface AgentHistoryResponse {
  active_session_id: string;
  sessions: AgentChatSessionSummary[];
  current: AgentChatSession;
}
export type QuestionInput = { kind: 'single_choice' | 'multiple_choice'; options: { id: string; text: string }[] } | { kind: 'worked_solution' };
export interface QuestionAttempt { action_ref: string; number: number; answer: string; reasoning?: string | null }
export interface QuestionStep { step_ref: string; text: string; selected: string[]; reply: string | null; help_ref: string | null }
export interface TutorActivity {
  continuation?: import('./generated/TutorContinuationView').TutorContinuationView | null;
  delivery_ref: string; move: { move_id: string; prompt: string; actions: string[];
    answer_input?: QuestionInput;
    presentation?: import('./generated/PresentationRef').PresentationRef | null;
    response_expectation?: import('./generated/ResponseExpectation').ResponseExpectation | null;
    block_refs?: string[];
    /** Public practice view: hint texts stay private until requested. */
    practice?: { entry: string; mode: string; distance?: string | null; hint_count: number; revisit_note?: import('./generated/NoteRef').NoteRef | null;
      /** Board assembly: card texts only; which are premises stays private. */
      cards?: { id: string; text: string }[] } | null;
  }; status: string; attempted: boolean; help_seen: unknown[];
  steps?: QuestionStep[]; attempts?: QuestionAttempt[];
  /** Latest released help; unreleased hints and solutions remain private. */
  help?: TutorHelp | null;
  /** After-delivery soundness verdict for a practice problem; null while unchecked. */
  practice_check?: 'sound' | 'questionable' | null;
  response_invitation_status?: 'open' | 'addressed' | 'deferred' | null;
  assessment?: { action_ref?: string; status: string; attempt?: number; assistance_count?: number; items?: { id: string; reason: string; retry?: boolean; verdict?: string; response_quote?: string }[] } | null;
}
/** Released activity help. Practice hints point back to an exact note or source passage. */
export interface TutorHelp {
  event_id: string; text: string;
  hint_kind?: 'in_problem' | 'structure' | 'own_note' | 'source' | 'worked_step';
  hint_index?: number;
  /** 'concluded': the committed solution released by a correct practice answer. */
  reason?: string;
  note_ref?: import('./generated/NoteRef').NoteRef | null;
  source_lids?: string[];
}
export interface TeachingResponseOrigin {
  kind: 'user_text' | 'interface_request' | 'presentation_prefill';
  prefill_text?: string;
  presentation?: import('./generated/PresentationRef').PresentationRef;
}
export interface UnderstandingRow {
  object_id: string; object_revision: number; label: string; capability: string; state: string; historical: boolean;
  independent_support: number; assisted_support: number; revised_support: number; partial: number; difficulty: number; uncertain: number;
  evidence_refs: string[]; evidence_count: number;
}
export interface UnderstandingView { rows: UnderstandingRow[]; current_understanding?: import('./note-thinking').UnderstandingSummary[]; interpretations?: LearningEvidenceView[]; imported_records?: import('./learning-records').ImportedLearningRecord[]; next: number | null; stale: boolean; evidence_watermark: number; projection_watermark: number | null }
export interface LearningEvidenceView {
  activity_turn_request?: string | null;
  choice_answer?: import('./note-thinking').UnderstandingChoiceAnswer | null;
  evidence_id: string; label: string; capability: string; prompt: string; learner_quote: string; interpretation: string;
  correction: string | null; status: string; assistance_count: number; attempt: number; feedback_hidden: boolean;
  assessment_ref?: string | null;
  nature?: 'hypothesis' | 'performance';
  teaching_implication?: string;
  fact_refs?: string[];
  support_delivery_refs?: string[];
  object_id?: string | null;
  occurred_at?: string | null;
  fact_sequence?: number | null;
  source_session_id?: string | null;
  source_turn_id?: string | null;
  source_session_title?: string | null;
  supersedes?: string | null;
  superseded?: boolean;
  expressions?: { fact_ref: string; text: string; occurred_at: string | null; fact_sequence: number | null; source_session_id: string | null; source_turn_id: string | null; assistance_refs: string[]; support_delivery_refs: string[] }[];
  assistance?: { fact_ref: string; kind: string; occurred_at: string | null; text: string }[];
  source_quotes: { reason?: string; quote?: string; response_quote?: string; sources?: { lid?: string; source_ref_id?: string; quote?: string; observation?: string }[] }[] | null;
}
export interface UnderstandingTimeline { entries: LearningEvidenceView[]; next: number | null; order: 'oldest_first' }
export interface AgentChatMeta {
  teach_back_reply?: import("./generated/TeachBackReply").TeachBackReply;
  expression_id?: string;
  operation_id?: string;
  retry_of?: string;
  course_context?: { run_id: string; revision: number; surface: 'course' | 'source' | 'experiment'; exploration?: import('./generated/CourseResourceState').CourseResourceState };
  knowledge_focus?: {reference:import('./generated/KnowledgeReference').KnowledgeReference;node_id:string};
  understanding_ref?: import('./note-thinking').UnderstandingReference;
  note_refs?: import('./generated/NoteRef').NoteRef[];
  /** entry_action=revisit_note: the exact saved idea to practice from. */
  note_ref?: import('./generated/NoteRef').NoteRef;
  note_reply_to?: string;
  personal_chat_ref?: {session_id:string;turn_id:string};
  board_follow_up?: BoardFollowUp;
  music_question?: import('./music-api').MusicQuestionContext;
  video_window_id?: string;
  video_draft_id?: string;
  session_id?: string;
  client_request_id?: string;
  source_id?: string;
  source_revision?: string;
  entry_action?: import("./generated/EntryAction").EntryAction;
  learning_purpose?: import("./generated/LearningPurpose").LearningPurpose;
  chapter_lid?: string;
  answer_ref?: import("./generated/AnswerRef").AnswerRef;
  teaching_choice?: import("./generated/TeachingChoice").TeachingChoice;
  expected_chat_head?: string | null;
  note_mem_id?: string;
  teaching_ref?: string;
  teaching_response_origin?: TeachingResponseOrigin;
  goal_id?: string;
  goal_action?: "cancel" | "replace";
  presentation_requested?: boolean;
  presentation_source_turn_id?: string;
  presentation_follow_up?: import("./generated/PresentationFollowUp").PresentationFollowUp;
  display_user?: string;
  question_anchor_lid?: string | null;
  question_quote?: AskQuote | null;
}
export interface AudioReviewSnapshot {
  review_result_ref: string;
  location: import('../../core/src/generated/MediaLocation').MediaLocation;
  question: string;
  reviewed_text: string;
  uncertainties: string[];
}
export interface MediaSourceSnapshot {
  audio_reviews?: AudioReviewSnapshot[];
  target: import('../../core/src/generated/EvidenceTarget').EvidenceTarget;
  publication: import('../../core/src/generated/PublishedBookRef').PublishedBookRef;
  duration_ms: number;
  transcript: import('../../core/src/generated/TranscriptSegment').TranscriptSegment[];
  translations: import('../../core/src/generated/TranscriptTranslation').TranscriptTranslation[];
}
export function mediaSourceStart(media: MediaSourceSnapshot): number {
  const targets = media.target.kind === 'joint' ? media.target.members.map(m => m.target) : [media.target];
  const starts = targets.flatMap(t => t.kind === 'visual' ? [...t.frames, ...t.regions.map(r => r.frame)].map(f => f.actual_pts_ms)
    : t.kind === 'audio' ? [t.location.start_ms] : t.kind === 'text' ? media.transcript.filter(s => s.text_range.lid === t.text_range.lid).map(s => s.location.start_ms) : []);
  return Math.min(...starts);
}
export interface SourcePopupView {
  music?: import('./music-api').MusicSourceSnapshot;
  music_score_pages?: { page_id: string; url: string }[];
  source_url?: string;
  media?: MediaSourceSnapshot;
  media_url?: string | null;
  unavailable_reason?: string;
  frames?: { frame: import('../../core/src/generated/FrameLocation').FrameLocation; region?: import('../../core/src/generated/FrameRegion').FrameRegion | null; url: string }[];
  source_ref_id: string;
  label: string;
  material_title?: string | null;
  highlighted_quote: string;
  context_before: string;
  context_after: string;
  stale: boolean;
  can_open_in_reader: boolean;
  excerpt?: { text: string; highlight: { start: number; end: number } } | null;
  heading_path?: string[];
}
export interface EvidenceRange { start_lid: string; end_lid: string; ranges?: SelectedRange[] }
export interface SourceOpenView {
  source_url?: string;
  source_ref_id: string;
  opened: boolean;
  evidence_range?: EvidenceRange;
}

function qs(params: Record<string, string | undefined>): string {
  const pairs = Object.entries(params)
    .filter((kv): kv is [string, string] => kv[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return pairs.length ? `?${pairs.join("&")}` : "";
}

function notebookRequest<T>(operation: string, body: unknown, learningWorkspaceId?: string | null): Promise<T> {
  return network.value.enabled && learningWorkspaceId
    ? hostFetch<T>('POST', `/learning-workspaces/${encodeURIComponent(learningWorkspaceId)}/notes/${operation}`, body)
    : http<T>('POST', `/notes/${operation}`, body);
}

export const api = {
  workspaceNotes: (scope?: string | null) => notebookRequest<WorkspaceNotebook>('list', {}, scope),
  workspaceNote: (note_id: string, scope?: string | null) => notebookRequest<WorkspaceNote>('read', { note_id }, scope),
  workspaceNoteCreate: (body: { title: string; content: string }, scope?: string | null) => notebookRequest<WorkspaceNote>('create', body, scope),
  workspaceNoteUpdate: ({ expected_revision, ...body }: { note_id: string; expected_revision: number; title: string; content: string }, scope?: string | null) => notebookRequest<WorkspaceNote>('update', { ...body, note_revision: expected_revision }, scope),
  workspaceNoteDelete: ({ expected_revision, ...body }: { note_id: string; expected_revision: number }, scope?: string | null) => notebookRequest<{ deleted: boolean }>('delete', { ...body, note_revision: expected_revision }, scope),
  workspaceNoteRelationSave: ({ expected_revision, ...body }: { relation_id?: string; expected_revision?: number; from_note_id: string; to_note_id: string; label: string; reason: string }, scope?: string | null) => notebookRequest<WorkspaceNoteRelation>('relation_save', { ...body, relation_revision: expected_revision }, scope),
  workspaceNoteRelationDelete: ({ expected_revision, ...body }: { relation_id: string; expected_revision: number }, scope?: string | null) => notebookRequest<{ deleted: boolean }>('relation_delete', { ...body, relation_revision: expected_revision }, scope),
  workspaceNoteImport: (body: { source: WorkspaceNoteImportSource; title?: string; content?: string }) => http<WorkspaceNote>('POST', '/notes/import', body),
  workspaceNoteSourceResolve: (body: WorkspaceNoteSourceRequest, scope?: string) => notebookRequest<SourcePopupView>('source.resolve', body, scope),
  workspaceNoteSourceRead: (body: WorkspaceNoteSourceRequest & SourceWindowRequest, scope?: string) => notebookRequest<BoardSourceReadResponse>('source.read', body, scope),
  workspaceNoteSourceOpen: (body: WorkspaceNoteSourceRequest) => http<SourceOpenView>('POST', '/notes/source.open', body),
  prepareNote: (value: unknown) => http<import('./generated/NoteContent').NoteContent>('POST', '/memory/prepare_note', value),
  videoPlayback: () => http<import("./video-api").VideoPlayback | null>("GET", "/book/video_playback"),
  videoContext: () => http<import("./video-api").PublishedVideo | null>("GET", "/book/video_context"),
  musicContext: () => http<import('./music-api').MusicContext | null>('GET', '/book/music_context'),
  adoptMusicPublication: (publication_id: string) => http<{ status: 'busy' | 'current' | 'adopted' | 'selection_required'; music?: import('./music-api').MusicContext }>('POST', '/reader/adopt_same_source_publication', { publication_id }),
  musicCalibrationContext: () => http<import('./music-calibration').MusicCalibrationContext | null>('GET', '/build_workbench/music/context'),
  musicCalibrate: (revision: import('./music-calibration').MusicAlignmentRevision) => http<import('./music-calibration').MusicCalibrationContext>('POST', '/build_workbench/music/calibrate', revision),
  musicRespond: (body: Record<string, unknown>) => http<{ claimed?: boolean; accepted?: boolean; receipt?: import('./music-api').MusicPlaybackReceipt }>('POST', '/agent/music/respond', body),
  adoptVideoPublication: (publication_id: string) => http<import('./video-adoption').VideoAdoption>('POST', '/reader/adopt_same_source_publication', { publication_id }),
  videoDraft: (input: import("./video-question").DraftCommand) => http<{ draft: import("./video-question").VideoDraft | null }>("POST", "/reader/video_draft", input),
  desktopStatus: () => http<DesktopStatus>("GET", "/desktop/status"),
  // ── book.*(只读 GET)──
  manifest: () => http<Manifest>("GET", "/book/manifest"),
  bookLibrary: () => http<BookLibraryResponse>("GET", "/book/library"),
  assetManifest: (reference?: import('./reader-context').PublishedBookRef) => reference
    ? hostFetch<AssetManifest>('GET', `/books/${encodeURIComponent(reference.book_id)}/publications/${encodeURIComponent(reference.publication_id)}/asset_manifest`)
    : http<AssetManifest>("GET", "/book/asset_manifest"),
  buildWorkbench: () => http<BuildWorkbenchSnapshot>("GET", "/book/build_workbench"),
  sourceManifest: async () => parseSourceManifestV2(
    await http<unknown>("GET", "/book/source_manifest"),
  ),
  sourceFingerprint: () => http<SourceFingerprintResponse>("GET", "/book/source_fingerprint"),
  pdfSourceMap: () => http<PdfSourceMap>("GET", "/book/pdf_source_map"),
  paperMinimap: () => http<PaperMinimapBase>("GET", "/book/paper_minimap"),
  pdfOriginalUrl: () => network.value.enabled ? BASE + publishedUrl("pdf/original") : `${BASE}/book/pdf/original`,
  profileManifest: (profile_id?: "technical_learning" | "paper") =>
    http<ProfileManifest>("GET", `/profile/manifest${qs({ profile_id })}`),
  profileMemory: () => http<ProfileMemoryState>("GET", "/profile/memory"),
  profileMemoryApply: (mutation: ProfileGovernanceMutationRequest) =>
    http<ProfileGovernanceResponseView>("POST", "/profile/memory/apply", mutation),
  profileBackfill: () => http<HistoricalBackfillStateView>("GET", "/profile/backfill"),
  profileBackfillStart: (request: HistoricalBackfillStartRequest) =>
    http<HistoricalBackfillStateView>("POST", "/profile/backfill/start", request),
  profileBackfillCancel: (request: HistoricalBackfillJobRequest) =>
    http<HistoricalBackfillStateView>("POST", "/profile/backfill/cancel", request),
  profileBackfillRetry: (request: HistoricalBackfillJobRequest) =>
    http<HistoricalBackfillStateView>("POST", "/profile/backfill/retry", request),
  profileBackfillClear: (request: HistoricalBackfillJobRequest) =>
    http<HistoricalBackfillStateView>("POST", "/profile/backfill/clear", request),
  buildIntentStatus: () =>
    http<BuildIntentStatusResponseV1>("GET", "/build_intent/status"),
  buildIntentDraft: (payload: {
    mode: BuildIntentMode;
    user_goal?: string;
    budget?: BuildPlanV1["budget"];
  }) => http<BuildIntentResponseV1>("POST", "/build_intent/draft", payload),
  buildIntentEdit: (payload: {
    plan_id: string;
    user_goal?: string;
    budget?: BuildPlanV1["budget"];
  }) => http<BuildIntentResponseV1>("POST", "/build_intent/edit", payload),
  buildIntentEstimate: (plan_id: string) =>
    http<{ version: "build_plan_estimate_response.v1"; plan_id: string; plan_digest: string; estimate: BuildPlanEstimateV1 }>(
      "POST",
      "/build_intent/estimate",
      { plan_id },
    ),
  buildIntentConfirm: (plan_id: string, plan_digest: string) =>
    http<BuildIntentResponseV1>("POST", "/build_intent/confirm", { plan_id, plan_digest }),
  buildIntentReject: (plan_id: string) =>
    http<BuildIntentResponseV1>("POST", "/build_intent/reject", { plan_id }),
  intentArtifacts: () =>
    http<IntentArtifactOverlayResponseV1>("GET", "/build_intent/artifacts"),
  intentUsage: () =>
    http<IntentBuildAblationReportV1>("GET", "/build_intent/usage"),
  intentUsageEvent: (payload: {
    event_id: string;
    occurred_at: string;
    kind: IntentBuildReaderUsageKind;
    artifact_id?: string;
  }) => http<IntentBuildUsageAppendResultV1>("POST", "/build_intent/usage.event", payload),
  text: (lid: string, end?: string, signal?: AbortSignal) =>
    http<BookText>("GET", `/book/text${qs({ lid, end })}`, undefined, signal),
  structure: (at?: string) => http<StructureProjection>("GET", `/book/structure${qs({ at })}`),
  paperReadingGuide: (mode?: PaperReadingMode, stage?: PaperReadingStage) =>
    http<PaperReadingGuide>("GET", `/book/paper_reading_guide${qs({ mode, stage })}`),
  paperMetadata: () => http<PaperMetadataProjection>("GET", "/book/paper_metadata"),
  paperLexicon: () => http<PaperLexiconProjection>("GET", "/book/paper_lexicon"),
  formulaSemantics: (lid: string) =>
    http<FormulaSemantics>("GET", `/book/formula_semantics${qs({ lid })}`),
  openBook: async (dir: string) => {
    const result = await http<{ ok: boolean; book_id: string }>("POST", "/book/open", { dir });
    if (!network.value.enabled) window.dispatchEvent(new Event('local-workspace-opened'));
    return result;
  },
  createBook: (payload: {
    book_id: string;
    display_title: string;
    paper_md_text?: string;
    paper_pdf_base64: string;
  }) => http<BuildWorkbenchSnapshot>("POST", "/book/create", payload),

  // ── book.query(LLM 命令,POST)──
  query: (request: BookQueryRequest) =>
    http<QueryOutcome>("POST", "/book/query", request),
  workbenchInputImport: (payload: {
    target_dir?: string;
    book_id?: string;
    display_title?: string;
    paper_md_path?: string;
    paper_pdf_path?: string;
    paper_md_text?: string;
    paper_pdf_base64?: string;
  }) => http<BuildWorkbenchSnapshot>("POST", "/build_workbench/input.import", payload),
  workbenchJobCreate: () => http<BuildWorkbenchSnapshot>("POST", "/build_workbench/job.create", {}),
  workbenchJobStart: (payload: {
    job_id?: string;
    stage?: BuildStageId;
    executor?: ExecutorId;
    run_id?: string;
    adapter_mode?: WorkbenchAdapterMode;
  }) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/job.start", payload),
  workbenchJobResume: (job_id: string) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/job.resume", { job_id }),
  workbenchJobEventAppend: (payload: { job_id: string; stage?: BuildStageId; message?: string; payload?: unknown }) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/job.event.append", payload),
  workbenchDecisionResolve: (payload: { job_id: string; decision_id: string; answer: string }) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/decision.resolve", payload),
  workbenchPermissionResolve: (payload: { job_id: string; request_id: string; granted: boolean }) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/permission.resolve", payload),
  workbenchSourceReviewResolve: (payload: {
    job_id?: string;
    block_id: string;
    decision: SourceReviewDecisionKind;
    replacement_text?: string;
    note?: string;
  }) => http<BuildWorkbenchSnapshot>("POST", "/build_workbench/source_review.resolve", payload),
  workbenchSourceReviewAnalyze: (block_id: string) =>
    http<SourceReviewLlmSuggestion>("POST", "/build_workbench/source_review.analyze", { block_id }),
  sidecarPlanDraft: (payload: {
    request: string;
    target_view?: "timeline" | "concept_map" | "comparison_table" | "argument_map" | "custom";
    lids?: string[];
    sections?: string[];
  }) => http<BuildWorkbenchSnapshot>("POST", "/build_workbench/sidecar_plan.draft", payload),
  sidecarPlanConfirm: (fields: Record<string, unknown>) =>
    http<BuildWorkbenchSnapshot>("POST", "/build_workbench/sidecar_plan.confirm", { fields }),

  // ── reader.*(可变 POST,返 effect)──
  goto: (lid: string, includeText = false) => http<ViewportEffect & { texts?: BookText[] }>("POST", "/reader/goto", { lid, ...(includeText ? { include_text: true } : {}) }),
  confirmReadingPosition: (position: VisibleReadingPosition) => http<ViewportEffect>("POST", "/reader/position", position),
  scroll: (delta: number) => http<ViewportEffect>("POST", "/reader/scroll", { delta }),
  // range?:段内自由高亮 {start,end}(UTF-16 偏移);缺省=整段高亮 `[ADR-0031]`。
  highlight: (lid: string, range?: TextRange, sourceSessionId?: string) =>
    http<HighlightEffect>("POST", "/reader/highlight", { lid, range, source_session_id: sourceSessionId }),
  note: (lid: string, text: string) => http<NoteEffect>("POST", "/reader/note", { lid, text }),
  pdfSelectionResolve: (body: { pageIndex?: number; raw_quote?: string; rects: Array<{ pageIndex?: number; bbox: [number, number, number, number] }> }) =>
    http<PdfSelectionResolveResponse>("POST", "/reader/pdf_selection.resolve", body),
  pdfSelectionTranslate: (body: SelectionTranslationRequest) =>
    http<SelectionTranslationResponse>("POST", "/reader/selection.translate", body),
  readingGuidance: (body: import('./reading-guidance').ReadingGuidanceRequest) =>
    http<import('./reading-guidance').ReadingGuidance | null>("POST", "/reader/guidance", body),
  voiceStatus: () => http<{available:boolean;max_seconds:number;runtime_available?:boolean;can_download?:boolean}>('GET','/reader/voice-status'),
  voiceModelStatus: () => http<VoiceModelStatus>('GET', '/reader/voice-model'),
  voiceModelDownload: (body?: {target_dir?: string; source?: string; base_url?: string}) =>
    http<VoiceModelStatus>('POST', '/reader/voice-model/download', body ?? {}),
  voiceModelSelect: (dir: string) =>
    http<VoiceModelStatus>('POST', '/reader/voice-model/select', { dir }),
  voiceModelCancel: () => http<VoiceModelStatus>('POST', '/reader/voice-model/cancel', {}),
  voiceModelRemove: (deleteFiles = true) =>
    http<VoiceModelStatus>('POST', '/reader/voice-model/remove', { delete_files: deleteFiles }),
  voiceTranscribe: (body: {audio:string; mime_type:string; locale:string}, signal?:AbortSignal) =>
    http<{text:string;duration_ms:number}>('POST','/reader/voice-transcribe',body,signal),
  pdfRangesProject: (ranges: Array<{ lid: string; range: TextRange }>) =>
    http<PdfRangesProjectResponse>("POST", "/reader/pdf_ranges.project", { ranges }),
  layoutApply: (body: {
    actions?: ReaderLayoutAction[];
    proposal_id?: string;
    base_layout_rev?: number;
  }) => http<ReaderLayoutApplyOutcome>("POST", "/reader/layout.apply", body),
  paperMinimapState: () => http<PaperMinimapStateResponse>("POST", "/reader/paper_minimap.state", {}),
  paperMinimapLocalize: () => http<PaperMinimapLocalization>("POST", "/reader/paper_minimap.localize", {}),
  paperMinimapApply: (body: {
    base_state_rev: number;
    commands?: PaperMinimapCommand[];
    proposal_id?: string;
    dismiss_proposal_id?: string;
    undo_effect_id?: string;
    base_map_rev?: string;
    actor?: "user" | "agent";
    reason?: string;
    evidence_lids?: string[];
    trigger_turn_id?: string;
  }) => http<PaperMinimapApplyOutcome>("POST", "/reader/paper_minimap.apply", body),
  state: () => http<ReaderState>("POST", "/reader/state", {}),

  // ── memory.*(POST)──
  recall: (q: { book_id?: string; lid?: string; type?: string; layer?: string; text?: string } = {}) =>
    http<MemoryRecord[]>("POST", "/memory/recall", q),
  save: (r: {
    type: string;
    anchor_lid?: string;
    content: string;
    layer?: string;
    selection_context?: SelectionContext;
    note_placement?: NoteBodyPlacement;
    note?: NoteCreateRequest;
    source_session_id?: string;
  }) => http<MemoryRecord | NoteSaveOutcome>("POST", "/memory/save", r),
  reanchor: (mem_id: string, note_placement: NoteBodyPlacement) =>
    http<MemoryRecord>("POST", "/memory/reanchor", { mem_id, note_placement }),
  promote: (mem_id: string, from = "session", to = "long_term") =>
    http<MemoryRecord>("POST", "/memory/promote", { mem_id, from, to }),
  replace: (r: { mem_id: string; content: string; selection_context?: SelectionContext }) =>
    http<MemoryRecord>("POST", "/memory/replace", r),
  delete: (mem_id: string) => http<{ ok: boolean }>("POST", "/memory/delete", { mem_id }),

  // ── agent.*(外层 E agent,POST)`[ADR-0030]` ──
  agentRunCreate: (message: string, meta: AgentChatMeta = {}) => {
    type Result = RunDescriptor | OuterOutcome | { kind: 'activity_help'; delivery_refs: string[]; activity?: { session_id: string; turn_id: string } };
    const body = { message, ...meta, response_language: getLocale() };
    return !network.value.enabled && (meta.entry_action || meta.teaching_choice || meta.board_follow_up)
      ? createReadingAction<Result>(http, body) : http<Result>('POST', '/agent/runs', body);
  },
  recoverReadingAction: (item: PendingReadingAction, retry = false) => recoverReadingAction(http, item, retry),
  agentRun: (turn_id: string) => http<RunSnapshot>("GET", `/agent/runs/${encodeURIComponent(turn_id)}`),
  agentRunRetrySave: (turn_id: string) => http<RunSnapshot>("POST", `/agent/runs/${encodeURIComponent(turn_id)}/retry-save`, {}),
  agentRunCancel: (turn_id: string) => http<RunSnapshot>("POST", `/agent/runs/${encodeURIComponent(turn_id)}/cancel`, {}),
  agentChat: (message: string, meta: AgentChatMeta = {}) =>
    http<OuterOutcome>("POST", "/agent/chat", { message, ...meta, response_language: getLocale() }),
  agentNew: () => http<{ ok: boolean; history: AgentHistoryResponse }>("POST", "/agent/new", {}),
  disposeEffect: (body: { session_id: string; turn_id: string; effect_id: string; action: "keep" | "undo" | "dismiss" }) =>
    http<import("./effect-disposition").EffectDisposition>("POST", "/agent/effect/dispose", body),
  agentHistory: () => http<AgentHistoryResponse>("GET", "/agent/history"),
  followUpPath: (sessionId: string) =>
    http<{nodes: import('./follow-up-conversations').FollowUpNode[]}>('GET', `/agent/follow-ups?session_id=${encodeURIComponent(sessionId)}`),
  createFollowUp: (request: import('./follow-up-conversations').FollowUpStart) =>
    http<{session_id: string}>('POST', '/agent/follow-ups', request),
  sessionRecap: (session_id: string, through_seq?: number) =>
    http<import('./session-recap').SessionRecap>('GET', `/agent/history/recap?session_id=${encodeURIComponent(session_id)}${through_seq === undefined ? '' : `&through_seq=${through_seq}`}`),
  agentGoalCancel: (goal_id: string) =>
    http<AgentHistoryResponse>("POST", "/agent/goals/cancel", { goal_id }),
  agentHistorySelect: (session_id: string) =>
    http<AgentHistoryResponse>("POST", "/agent/history/select", { session_id }),
  agentHistoryDelete: (session_id: string) =>
    http<AgentHistoryResponse>("POST", "/agent/history/delete", { session_id }),
  agentSourceResolve: (turn_id: string, source_ref_id: string, note_mem_id?: string) =>
    http<SourcePopupView>("POST", "/agent/source.resolve", { turn_id, source_ref_id, note_mem_id }),
  agentSourceRead: (turn_id: string, source_ref_id: string, options: SourceWindowRequest, note_mem_id?: string) =>
    http<BoardSourceReadResponse>("POST", "/agent/source.read", { source: { turn_id, source_ref_id, note_mem_id }, ...options }),
  closedBook: (request: { action: string; chat_session_id: string; operation_id?: string; revision?: number; target?: string; course_run_id?: string; answer_turn_id?: string; draft?: string }) => http<import('./generated/ClosedBookPractice').ClosedBookPractice | null>('POST', '/tutor/closed-book', request),
  thinkingCoach: (request: ThinkingCoachControlRequest) => http<ThinkingCoachEnvelope>('POST', '/tutor/thinking-coach', { ...request, locale: request.locale ?? getLocale() }),
  thinkingCoachStep: (request: ThinkingCoachStepRequest, signal?: AbortSignal) => http<ThinkingCoachEnvelope>('POST', '/tutor/coach-step', { ...request, locale: request.locale ?? getLocale() }, signal),
  learningTasks: () => http<{tasks: import('./learning-tasks').LearningTaskView[]}>('GET', '/learning-task'),
  selectLearningTask: (request: import('./learning-tasks').LearningTaskSelection) => http('POST', '/learning-task', request),
  tutorState: () => http<import('./generated/TutorState').TutorState>('GET', '/tutor/state'),
  knowledgeTree: (request: import('./knowledge-tree').KnowledgeTreeRequest = {}, signal?: AbortSignal) => http<import('./knowledge-tree').KnowledgeTreeView>('POST', '/knowledge/tree', request, signal),
  knowledgeResume: (request: import('./note-thinking').UnderstandingReference) => http<Omit<import('./note-thinking').UnderstandingAction, 'mode'>>('POST', '/knowledge/resume', request),
  knowledgeRetry: (job_ref: string) => http<{status:string}>('POST', '/knowledge/retry', {job_ref}),
  tutorUnderstanding: (after = 0, rebuild = false, signal?: AbortSignal) => http<UnderstandingView>('POST', '/tutor/understanding', { after, rebuild }, signal),
  tutorEvidence: (evidence_ref: string) => http<LearningEvidenceView>('POST', '/tutor/evidence', { evidence_ref }),
  tutorTimeline: (evidence_ref: string, after = 0) => http<UnderstandingTimeline>('POST', '/tutor/timeline', { evidence_ref, after }),
  tutorFeedbackDisplayed: (action_ref: string) => http('POST', '/tutor/feedback-displayed', { action_ref }),
  tutorEvidenceList: (row: Pick<UnderstandingRow,'object_id'|'object_revision'|'capability'>, before?: number) => http<{ refs: string[]; next: number | null }>('POST', '/tutor/evidence-list', { object_id:row.object_id, object_revision:row.object_revision, capability:row.capability, before }),
  tutorCorrect: (request: { evidence_ref: string; operation_id: string; text: string }) => http<{ evidence_ref: string }>('POST', '/tutor/correct', request),
  tutorStart: () => http<{ started: boolean; message?: string; reason?: string }>("POST", "/tutor/start", {}),
  tutorActivities: (session_id: string, turn_id: string, reference?: import("./generated/PresentationRef").PresentationRef) => http<{ activities: TutorActivity[] }>("POST", "/tutor/activities", { session_id, turn_id, reference }),
  tutorContinuationDisplayed: (input: import('./generated/ContinuationDisplayed').ContinuationDisplayed) => http<{ event_id: string }>('POST', '/tutor/continuation-displayed', input),
  tutorDisplay: (delivery_ref: string, scene?: import("./generated/PresentationFollowUp").PresentationFollowUp) => http("POST", "/tutor/display", { delivery_ref, scene }),
  teachBackDisplayed: (chat_session_id: string, turn_id: string, round_id: string) =>
    http<{ event_id: string; support_delivery_refs?: string[] }>('POST', '/tutor/display', { chat_session_id, turn_id, round_id }),
  tutorAction: (request: { operation_id: string; delivery_ref: string; action: string; response?: string | null; reasoning?: string; response_origin?: TeachingResponseOrigin; scene?: import("./generated/PresentationFollowUp").PresentationFollowUp }) => http<{ event_id: string; assessment: string; help: TutorHelp | null }>("POST", "/tutor/action", request),
  tutorAskStep: (request: { operation_id: string; delivery_ref: string; text: string; selected: string[]; locale: string }) => http<{ help_ref: string; text: string }>("POST", "/tutor/ask-step", request),
  tutorGrade: (action_ref: string, locale: string) => http<{ assessment: string }>("POST", "/tutor/grade", { action_ref, locale }),
  tutorPageHelp: (request: { delivery_ref: string; kind: 'hint' | 'explanation'; text: string; presentation_follow_up: import('./generated/PresentationFollowUp').PresentationFollowUp }) => http<{ event_id: string }>('POST', '/tutor/page-help', request),
  tutorHelpDisplayed: (help_ref: string) => http("POST", "/tutor/help-displayed", { help_ref }),
  tutorReadiness: () => http<{ status: 'preparing' | 'ready'; source_id: string; source_revision: string; limitations: string[]; reason: string;
    teaching_assets: { status: 'preparing' | 'ready' | 'stale'; teaching_map_revision: string | null; limitations: string[]; reason: string } }>('GET', '/tutor/readiness'),
  tutorMutate: (request: import('./generated/TutorMutation').TutorMutation) => http<import('./generated/TutorState').TutorState>('POST', '/tutor/mutate', request),
  boardList: () => http<{ items: BoardSummary[] }>('POST', '/boards/list', {}),
  boardSearch: (query: string) => http<{ items: BoardSearchHit[] }>('POST', '/boards/search', { query }),
  boardRelated: (source: BoardImportSource) => http<{ items: BoardSearchHit[] }>('POST', '/boards/related', { source }),
  boardCreate: (title: string) => http<BoardDocument>('POST', '/boards/create', { title }),
  boardRead: (board_id: string, revision?: number) => http<{ document: BoardDocument; view: BoardView }>('POST', '/boards/read', { board_id, revision }),
  boardConversation: (board_id: string) => http<BoardConversationResponse>('POST', '/boards/conversation', { board_id }),
  boardUpdate: ({ expected_revision, ...request }: BoardUpdateRequest) =>
    http<BoardDocument>('POST', '/boards/update', { ...request, board_revision: expected_revision }),
  boardEdit: ({ expected_revision, ...request }: { board_id: string; expected_revision: number; operations: import('./generated/BoardEditOperation').BoardEditOperation[]; action: string }) =>
    http<BoardDocument>('POST', '/boards/edit', { ...request, board_revision: expected_revision }),
  boardUndo: (board_id: string, expected_revision: number) =>
    http<BoardDocument>('POST', '/boards/undo', { board_id, board_revision: expected_revision }),
  boardRedo: (board_id: string, expected_revision: number) =>
    http<BoardDocument>('POST', '/boards/redo', { board_id, board_revision: expected_revision }),
  boardCandidatePreview: (request: BoardCandidateRequest) => http<{ document: BoardDocument }>('POST', '/boards/candidate.preview', request),
  boardCandidateAccept: ({ expected_revision, ...request }: BoardCandidateRequest & { expected_revision: number }) => http<BoardDocument>('POST', '/boards/candidate.accept', { ...request, board_revision: expected_revision }),
  boardCandidateDismiss: (request: BoardCandidateRequest) => http<{ dismissed: boolean }>('POST', '/boards/candidate.dismiss', request),
  boardImport: ({ expected_revision, ...request }: { board_id: string; expected_revision: number; source: BoardImportSource }) =>
    http<BoardDocument>('POST', '/boards/import', { ...request, board_revision: expected_revision }),
  boardDelete: (board_id: string, expected_revision: number) =>
    http<{ deleted: boolean }>('POST', '/boards/delete', { board_id, board_revision: expected_revision }),
  boardCatalog: (kind: BoardImportSource['kind'], after?: number, options?: { category: BoardPrebuildCategory; query: string }) => http<{ items: BoardCatalogItem[]; next?: number | null; total?: number }>('POST', '/boards/catalog', { kind, ...(after != null ? { after } : {}), ...options }),
  boardViewSave: (board_id: string, view: BoardView) => http<{ saved: boolean }>('POST', '/boards/view.save', { board_id, view }),
  boardPresentationRead: (board_id: string, item_id: string, restore = true) =>
    http<import('./generated/PresentationView').PresentationView>('POST', '/boards/presentation.read', { board_id, item_id, restore }),
  boardPresentationSaveState: (board_id: string, item_id: string, state: import('./generated/PresentationState').PresentationState, teacher_interaction?: Record<string, unknown>) =>
    http<import('./generated/PresentationFollowUp').PresentationFollowUp>('POST', '/boards/presentation.state', { board_id, item_id, state, ...(teacher_interaction ? { teacher_interaction } : {}) }),
  boardPresentationRestoreState: (board_id: string, item_id: string, receipt: import('./generated/PresentationFollowUp').PresentationFollowUp) =>
    http<import('./generated/PresentationState').PresentationState>('POST', '/boards/presentation.restore', { board_id, item_id, receipt }),
  boardPresentationObserve: (board_id: string, item_id: string, text: string, source_ref_ids: string[]) =>
    http<{ accepted: boolean }>('POST', '/boards/presentation.observe', { board_id, item_id, text, source_ref_ids }),
  boardSourceResolve: (request: BoardSourceRequest) => http<SourcePopupView>('POST', '/boards/source.resolve', request),
  boardSourceRead: (request: BoardSourceReadRequest) => http<BoardSourceReadResponse>('POST', '/boards/source.read', request),
  boardSourceOpen: (request: BoardSourceRequest & { lid?: string }) => http<SourceOpenView>('POST', '/boards/source.open', request),
  notePresentationRead: (mem_id: string, restore = false) =>
    http<import("./generated/PresentationView").PresentationView>("POST", "/memory/presentation.read", { mem_id, restore }),
  notePresentationObserve: (mem_id: string, text: string, source_ref_ids: string[]) =>
    http<{ accepted: boolean }>("POST", "/memory/presentation.observe", { mem_id, text, source_ref_ids }),
  presentationRead: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef, saved_state?: import("./generated/PresentationFollowUp").PresentationFollowUp) =>
    http<import("./generated/PresentationView").PresentationView>("POST", "/agent/presentation.read", { session_id, turn_id, reference, saved_state }),
  presentationRestore: async (receipt: import("./generated/PresentationFollowUp").PresentationFollowUp): Promise<import("./generated/PresentationView").PresentationView> => {
    if (network.value.enabled) await workspaceAction('presentation/restore', { saved_state: receipt });
    return api.presentationRead(receipt.session_id, receipt.turn_id, receipt.reference, receipt);
  },
  presentationFeedbackRead: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef) =>
    http<import("./generated/PresentationFeedback").PresentationFeedback>("POST", "/agent/presentation.feedback.read", { session_id, turn_id, reference }),
  presentationFeedbackSet: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef, selection: import("./generated/PresentationFeedbackSelection").PresentationFeedbackSelection) =>
    http<import("./generated/PresentationFeedback").PresentationFeedback>("POST", "/agent/presentation.feedback.set", { session_id, turn_id, reference, selection }),
  presentationFeedbackClear: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef) =>
    http<import("./generated/PresentationFeedback").PresentationFeedback>("POST", "/agent/presentation.feedback.clear", { session_id, turn_id, reference }),
  presentationFeedbackAttachState: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef, feedback_revision: number, saved_state: import("./generated/PresentationFollowUp").PresentationFollowUp) =>
    http<import("./generated/PresentationFeedback").PresentationFeedback>("POST", "/agent/presentation.feedback.attach_state", { session_id, turn_id, reference, feedback_revision, saved_state }),
  presentationInteraction: (body: Record<string, unknown>) => http<{ claimed?: boolean; accepted?: boolean }>("POST", "/agent/presentation.interaction", body),
  presentationSaveState: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef, state: import("./generated/PresentationState").PresentationState, teacher_interaction?: Record<string, unknown>) =>
    http<import("./generated/PresentationFollowUp").PresentationFollowUp>("POST", "/agent/presentation.state.save", { session_id, turn_id, reference, state, ...(teacher_interaction ? { teacher_interaction } : {}) }),
  presentationObserve: (session_id: string, turn_id: string, reference: import("./generated/PresentationRef").PresentationRef, text: string, source_ref_ids: string[]) =>
    http<{ accepted: boolean }>("POST", "/agent/presentation.observe", { session_id, turn_id, reference, text, source_ref_ids }),
  agentSourceOpen: (turn_id: string, source_ref_id: string, note_mem_id?: string) =>
    http<SourceOpenView>("POST", "/agent/source.open", { turn_id, source_ref_id, note_mem_id }),
};

export interface VoiceModelDownloadProgress {
  state: 'idle' | 'downloading' | 'verifying' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | string;
  current_file: string | null;
  downloaded_bytes: number;
  total_bytes: number;
  target_dir: string | null;
  source: string | null;
  error: string | null;
}

export interface VoiceModelStatus {
  runtime_available: boolean;
  available: boolean;
  can_download: boolean;
  source: 'none' | 'env' | 'configured' | 'default' | 'bundled' | string;
  model_dir: string | null;
  default_model_dir: string | null;
  configured_model_dir: string | null;
  model_name: string;
  model_size_bytes: number;
  download: VoiceModelDownloadProgress;
}

export interface ThinkingCoachMessage {
  id: string;
  user: string;
  answer: string;
  explain_direct: boolean;
  scaffold_first_step?: boolean;
  status: import('./generated/CoachSessionStatus').CoachSessionStatus;
}

export interface ThinkingCoachEnvelope {
  session: import('./generated/CoachSessionView').CoachSessionView | null;
  messages: ThinkingCoachMessage[];
  readiness: import('./generated/CoachChallengeReadiness').CoachChallengeReadiness;
  patterns: import('./generated/ThinkingPatternEntry').ThinkingPatternEntry[];
}

export interface ThinkingCoachControlRequest {
  action: 'state' | 'set_mode' | 'reset_task' | 'pause' | 'resume' | 'abort' | 'draft' | 'submit_reflection';
  chat_session_id?: string;
  operation_id?: string;
  revision?: number;
  mode?: import('./generated/ReadingInteractionMode').ReadingInteractionMode;
  choice?: import('./generated/SelfAttributionChoice').SelfAttributionChoice;
  draft?: string;
  top_lid?: string;
  anchor_lids?: string[];
  locale?: 'zh-CN' | 'en';
}

export interface ThinkingCoachStepRequest {
  step_kind: 'start_book_challenge' | 'start_external_case' | 'respond' | 'explain_direct' | 'scaffold_first_step';
  chat_session_id?: string;
  operation_id: string;
  revision: number;
  text?: string;
  top_lid?: string;
  anchor_lids?: string[];
  timestamp_ms?: number;
  locale?: 'zh-CN' | 'en';
}
