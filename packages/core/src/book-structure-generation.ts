import { acceptStructureThemeCandidate, replayStructureThemeAcceptance, type StructureThemeAcceptance } from "./book-structure-theme-session";
import { isDeepStrictEqual } from "node:util";
import { renderStructureOrganizationInput, acceptStructureOrganizationAction, applyStructureOrganizationAction, type StructureOrganizationInput, type StructureOrganizationAcceptance, type StructureOrganizationState } from "./book-structure-organization";
import { readAutomaticBuildTaskStage } from "./build-orchestrator";
import { createHash } from "node:crypto";
import { relocateGenerationTask } from "./semantic-artifact";
import { renderBookStructureRelationInput, validateBookStructureRelationSelection, type BookStructureRelationSelectionInput, type BookStructureRelationSelection } from "./book-structure-relation-routing";
import { validateBookStructureRelationDelta, type BookStructureRelationInput, type BookStructureRelationDelta } from "./book-structure-relations";
import { bookStructureReferenceScope } from "./book-structure-evidence";
import { collectStructureCandidates, type StructureCandidateContribution, type StructureCandidateCatalog } from "./book-structure-candidates";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AutomaticBuildTarget, BuildTargetRefV2 } from "./build-orchestrator";
import {
  BOOK_STRUCTURE_FRAGMENT_SCHEMA_VERSION_V1,
  type AnchoredText,
  type BookStructureCandidate,
  type BookStructureFragmentInputV1,
  type BookStructureFragmentObservationV1,
  type BookStructureLeafRangeV1,
  type BookStructureReductionInputV1,
  type BookStructureSpineRole,
  type BookStructureStitchArtifact,
  type BookStructureStitchFragmentInputV1,
  type BookStructureStitchPacket,
  type BookStructureStitchReductionInputV1,
  type BookStructureUnitArtifact,
  type BookStructureUnitExtractionOutput,
  type BookStructureUnitSource,
} from "./book-structure";
import { CODEX_BUILD_EXECUTION_PROFILE_V1, type BuildExecutionProfileV1 } from "./build-execution-profile";
import { ExtractorContractError } from "./extractor-contract";
import {
  automaticBuildGenerationArtifactPath,
  assertPolicyGenerationId,
  buildSemanticArtifactEnvelopeV3,
  semanticContractFromExtractionPolicy,
  inspectSemanticArtifact,
  writeAutomaticBuildGenerationArtifact,
  type SemanticArtifactEnvelopeV3,
  type SemanticArtifactProvenanceV2,
} from "./semantic-artifact";
import {
  renderBookStructureFragmentModelInput,
  renderBookStructureModelInput,
  renderBookStructureReductionModelInput,
  renderBookStructureStitchFragmentModelInput,
  renderBookStructureStitchReductionModelInput,
} from "./model-input-renderer";
import {
  validateWorkUnitDescriptorV4,
  type WorkUnitDescriptorV4,
} from "./stage-work-unit";

export type BookStructureGenerationInputV1 =
  | StructureOrganizationInput
  | BookStructureRelationSelectionInput
  | BookStructureRelationInput
  | BookStructureUnitSource
  | BookStructureFragmentInputV1
  | BookStructureReductionInputV1
  | BookStructureStitchPacket
  | BookStructureStitchFragmentInputV1
  | BookStructureStitchReductionInputV1;

export type BookStructureGenerationOutputRoleV1 =
  | "organization_action"
  | "organization_theme"
  | "relation_selection"
  | "relation_delta"
  | "unit_artifact"
  | "unit_observation"
  | "stitch_artifact"
  | "stitch_candidate";

export interface BookStructureGenerationTaskV1 {
  version: "book_structure_generation_task.v1";
  target_ref: BuildTargetRefV2;
  policy_generation_id: string;
  descriptor: WorkUnitDescriptorV4;
  input: BookStructureGenerationInputV1;
  parent_unit_lid: string;
  parent_content_hash: string;
  source_range: BookStructureLeafRangeV1;
  allowed_evidence_lids: string[];
  output_role: BookStructureGenerationOutputRoleV1;
}

export type BookStructureGenerationPayloadV1 =
  | StructureOrganizationAcceptance
  | StructureThemeAcceptance
  | BookStructureRelationSelection
  | BookStructureRelationDelta
  | BookStructureUnitArtifact
  | BookStructureFragmentObservationV1
  | BookStructureStitchArtifact
  | BookStructureCandidate;

const SHA256 = /^[a-f0-9]{64}$/u;
const SPINE_ROLES = new Set<BookStructureSpineRole>([
  "setup",
  "foundation",
  "method",
  "application",
  "case",
  "synthesis",
]);
const KEY_STOP_TYPES = new Set([
  "definition",
  "formula",
  "claim",
  "example",
  "turning_point",
  "warning",
  "summary",
]);

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameTarget(left: BuildTargetRefV2, right: BuildTargetRefV2): boolean {
  return left.version === right.version
    && path.resolve(left.workspace_dir) === path.resolve(right.workspace_dir)
    && left.book_id === right.book_id
    && left.profile_id === right.profile_id
    && left.input_fingerprint === right.input_fingerprint;
}

function assertBoundedString(value: unknown, field: string, maxBytes = 512): string {
  if (typeof value !== "string" || !value
    || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(field + " must be a non-empty bounded string");
  }
  return value;
}

function normalizeRange(
  value: BookStructureLeafRangeV1,
  field: string,
): BookStructureLeafRangeV1 {
  if (!Number.isSafeInteger(value.start_ordinal) || value.start_ordinal < 0
    || !Number.isSafeInteger(value.end_ordinal_exclusive)
    || value.end_ordinal_exclusive <= value.start_ordinal) {
    throw new Error(field + " must be a non-empty ordinal range");
  }
  return {
    start_ordinal: value.start_ordinal,
    end_ordinal_exclusive: value.end_ordinal_exclusive,
  };
}

export function renderBookStructureGenerationTaskInput(
  task: Pick<BookStructureGenerationTaskV1, "descriptor" | "input">,
): string {
  if ("version" in task.input && task.input.version === "book_structure_organization_input.v1") return renderStructureOrganizationInput(task.input);
  switch (task.descriptor.kind) {
    case "structure_relation_select":
    case "structure_relation_delta":
      return renderBookStructureRelationInput(task.input as BookStructureRelationSelectionInput | BookStructureRelationInput);
    case "structure_unit":
      return renderBookStructureModelInput(task.input as BookStructureUnitSource);
    case "structure_fragment":
      return renderBookStructureFragmentModelInput(task.input as BookStructureFragmentInputV1);
    case "structure_reduce":
      return renderBookStructureReductionModelInput(task.input as BookStructureReductionInputV1);
    case "structure_stitch":
      return renderBookStructureModelInput(task.input as BookStructureStitchPacket);
    case "structure_stitch_fragment":
      return renderBookStructureStitchFragmentModelInput(
        task.input as BookStructureStitchFragmentInputV1,
      );
    case "structure_stitch_reduce":
      return renderBookStructureStitchReductionModelInput(
        task.input as BookStructureStitchReductionInputV1,
      );
    default:
      throw new Error("unsupported BookStructure generation work-unit kind");
  }
}

const unitTaskMemo = new WeakMap<object, Map<string, BookStructureGenerationTaskV1>>();

export function createBookStructureGenerationTask(input: {
  execution_profile?: BuildExecutionProfileV1;
  target_ref: BuildTargetRefV2;
  policy_generation_id: string;
  descriptor: WorkUnitDescriptorV4;
  generation_input: BookStructureGenerationInputV1;
  parent_unit_lid: string;
  parent_content_hash: string;
  source_range: BookStructureLeafRangeV1;
  allowed_evidence_lids: string[];
  output_role: BookStructureGenerationOutputRoleV1;
}): BookStructureGenerationTaskV1 {
  const canMemoUnitTask = (input.output_role === "unit_observation" || input.output_role === "unit_artifact")
    && typeof input.generation_input === "object" && input.generation_input !== null;
  let memoKey: string | undefined;
  if (canMemoUnitTask) {
    memoKey = JSON.stringify([
      (input.execution_profile ?? CODEX_BUILD_EXECUTION_PROFILE_V1).profile_id,
      input.target_ref,
      input.policy_generation_id,
      input.descriptor,
      input.parent_unit_lid,
      input.parent_content_hash,
      input.source_range,
      input.allowed_evidence_lids,
      input.output_role,
    ]);
    const hit = unitTaskMemo.get(input.generation_input)?.get(memoKey);
    if (hit) {
      return {
        ...hit,
        descriptor: structuredClone(hit.descriptor),
        source_range: { ...hit.source_range },
        allowed_evidence_lids: [...hit.allowed_evidence_lids],
      };
    }
  }
  assertPolicyGenerationId(input.policy_generation_id, "BookStructure task policy_generation_id");
  if (!SHA256.test(input.parent_content_hash)) {
    throw new Error("BookStructure task parent_content_hash must be a SHA-256 digest");
  }
  const descriptor = validateWorkUnitDescriptorV4(
    input.descriptor,
    (input.execution_profile ?? CODEX_BUILD_EXECUTION_PROFILE_V1).transport_profile,
  );
  if (!sameTarget(descriptor.target, input.target_ref)
    || descriptor.stage !== "book_structure") {
    throw new Error("BookStructure generation task descriptor target or stage changed");
  }
  const parentUnitLid = assertBoundedString(input.parent_unit_lid, "parent_unit_lid");
  const allowedEvidenceLids = [...new Set(input.allowed_evidence_lids.map((lid) => (
    assertBoundedString(lid, "allowed_evidence_lid", 256)
  )))].sort();
  if (!allowedEvidenceLids.length || !allowedEvidenceLids.includes(parentUnitLid)) {
    throw new Error("BookStructure generation task must bind its parent evidence identity");
  }
  const unsigned = {
    version: "book_structure_generation_task.v1" as const,
    target_ref: input.target_ref,
    policy_generation_id: input.policy_generation_id,
    descriptor,
    input: input.generation_input,
    parent_unit_lid: parentUnitLid,
    parent_content_hash: input.parent_content_hash,
    source_range: normalizeRange(input.source_range, "source_range"),
    allowed_evidence_lids: allowedEvidenceLids,
    output_role: input.output_role,
  };
  const rendered = renderBookStructureGenerationTaskInput(unsigned);
  if (sha256(rendered) !== descriptor.input_hash) {
    throw new Error("BookStructure generation task input does not match its descriptor proof");
  }
  if (canMemoUnitTask && memoKey) {
    let bucket = unitTaskMemo.get(input.generation_input);
    if (!bucket) { bucket = new Map(); unitTaskMemo.set(input.generation_input, bucket); }
    bucket.set(memoKey, unsigned);
  }
  return unsigned;
}

function generationTaskFileName(workUnitId: string): string {
  assertBoundedString(workUnitId, "work_unit_id");
  const encoded = encodeURIComponent(workUnitId);
  return Buffer.byteLength(encoded, "utf8") <= 220
    ? encoded + ".json"
    : sha256(workUnitId) + ".json";
}

export function bookStructureGenerationTaskPath(
  target: AutomaticBuildTarget,
  policyGenerationId: string,
  workUnitId: string,
): string {
  assertPolicyGenerationId(policyGenerationId, "BookStructure task policy_generation_id");
  return path.join(
    target.workspace_dir,
    ".build",
    "automatic-build",
    "v4",
    "tasks",
    "book_structure",
    policyGenerationId,
    generationTaskFileName(workUnitId),
  );
}

function validateBookStructureGenerationTask(
  target: AutomaticBuildTarget,
  value: BookStructureGenerationTaskV1,
): BookStructureGenerationTaskV1 {
  const canonical = createBookStructureGenerationTask({
    execution_profile: CODEX_BUILD_EXECUTION_PROFILE_V1,
    target_ref: value.target_ref,
    policy_generation_id: value.policy_generation_id,
    descriptor: value.descriptor,
    generation_input: value.input,
    parent_unit_lid: value.parent_unit_lid,
    parent_content_hash: value.parent_content_hash,
    source_range: value.source_range,
    allowed_evidence_lids: value.allowed_evidence_lids,
    output_role: value.output_role,
  });
  if (!sameTarget(canonical.target_ref, target.target_ref)
    // Canonicalization retains the exact input object. Structural comparison
    // checks normalized headers without serializing the whole book twice.
    || !isDeepStrictEqual(canonical, value)) {
    throw new Error("BookStructure generation task identity is invalid");
  }
  return canonical;
}

export function freezeBookStructureGenerationTask(
  target: AutomaticBuildTarget,
  taskValue: BookStructureGenerationTaskV1,
): string {
  const task = validateBookStructureGenerationTask(target, taskValue);
  const file = bookStructureGenerationTaskPath(
    target,
    task.policy_generation_id,
    task.descriptor.work_unit_id,
  );
  if ((task.output_role === "organization_action" || task.output_role === "organization_theme") && existsSync(file)) {
    const old = readBookStructureGenerationTask(target, task.policy_generation_id, task.descriptor.work_unit_id)!;
    if (!isDeepStrictEqual(old.descriptor, task.descriptor) || renderBookStructureGenerationTaskInput(old) !== renderBookStructureGenerationTaskInput(task))
      throw new Error("BookStructure frozen organization input changed");
    return file;
  }
  const bytes = JSON.stringify(task, null, 2) + "\n";
  mkdirSync(path.dirname(file), { recursive: true });
  let descriptor: number;
  try {
    descriptor = openSync(file, "wx");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    if (code !== "EEXIST" || JSON.stringify(readBookStructureGenerationTask(target, task.policy_generation_id, task.descriptor.work_unit_id), null, 2) + "\n" !== bytes) throw error;
    return file;
  }
  try {
    try {
      writeFileSync(descriptor, bytes, { encoding: "utf8" });
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    // Remove only the file created by this failed write so freezing can be retried.
    unlinkSync(file);
    throw error;
  }
  return file;
}

export function readBookStructureGenerationTask(
  target: AutomaticBuildTarget,
  policyGenerationId: string,
  workUnitId: string,
): BookStructureGenerationTaskV1 | undefined {
  const file = bookStructureGenerationTaskPath(target, policyGenerationId, workUnitId);
  if (!existsSync(file)) return undefined;
  return validateBookStructureGenerationTask(
    target,
    relocateGenerationTask(JSON.parse(readFileSync(file, "utf8")) as BookStructureGenerationTaskV1, target.target_ref),
  );
}

function recordValue(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    failCandidateValidation("schema_invalid", field, "object", value);
  }
  return value as Record<string, unknown>;
}

function candidateJsonPointer(field: string): string {
  if (!field || field === "/" || field.startsWith("BookStructure ")) return "/";
  const parts = field.replace(/\[(\d+)\]/gu, ".$1").split(".").filter(Boolean);
  return `/${parts.map((part) => part.replace(/~/gu, "~0").replace(/\//gu, "~1")).join("/")}`;
}

function boundedCandidateActual(value: unknown): unknown {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (typeof value === "string") {
    return { type: "string", utf8_bytes: Buffer.byteLength(value, "utf8") };
  }
  if (typeof value === "object") {
    return { type: "object", key_count: Object.keys(value).length };
  }
  return { type: typeof value };
}

function failCandidateValidation(
  code: "schema_invalid" | "evidence_out_of_scope",
  field: string,
  expected: string,
  actual: unknown,
): never {
  throw new ExtractorContractError({
    version: "automatic_build_extractor_diagnostic.v1",
    code,
    json_pointer: candidateJsonPointer(field),
    expected,
    actual: boundedCandidateActual(actual),
  });
}

function candidateBoundedString(value: unknown, field: string, maxBytes = 512): string {
  if (typeof value !== "string" || !value
    || Buffer.byteLength(value, "utf8") > maxBytes) {
    failCandidateValidation(
      "schema_invalid",
      field,
      `non-empty UTF-8 string no larger than ${maxBytes} bytes`,
      value,
    );
  }
  return value;
}

function exactKeys(
  value: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
  field = "/",
): void {
  const allowed = new Set([...required, ...optional]);
  const missing = required.filter(key => !(key in value));
  const unexpected = Object.keys(value).filter(key => !allowed.has(key));
  if (missing.length || unexpected.length) {
    failCandidateValidation(
      "schema_invalid",
      field,
      `exact proof-bound BookStructure candidate fields; missing: ${missing.join(", ") || "none"}; `
        + `unexpected: ${unexpected.join(", ") || "none"}; required: ${required.join(", ")}; `
        + `optional: ${optional.join(", ") || "none"}`,
      value,
    );
  }
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    failCandidateValidation("schema_invalid", field, "array", value);
  }
  return value.map((item, index) => candidateBoundedString(item, `${field}[${index}]`, 256));
}

function assertEvidence(
  lids: string[],
  allowed: ReadonlySet<string>,
  field: string,
): string[] {
  const normalized = [...new Set(lids)];
  if (normalized.some((lid) => !allowed.has(lid))) {
    failCandidateValidation(
      "evidence_out_of_scope",
      field,
      field.includes("depends_on") || field.includes("dependency_hints")
        ? "unit IDs from reference_scope.dependency_target_lids (chapter tasks defer dependencies to stitching)"
        : "paragraph LIDs from reference_scope.evidence_by_unit for this unit; graph node IDs and unit identities are not citations",
      lids,
    );
  }
  return normalized;
}

function anchoredText(
  value: unknown,
  allowed: ReadonlySet<string>,
  field: string,
): AnchoredText {
  const record = recordValue(value, field);
  exactKeys(record, ["text", "evidence_lids"], [], field);
  const evidence = stringArray(record.evidence_lids, field + ".evidence_lids");
  if (!evidence.length) {
    failCandidateValidation("evidence_out_of_scope", field + ".evidence_lids",
      "at least one delivered paragraph supporting this summary or reason", evidence);
  }
  return {
    text: candidateBoundedString(record.text, field + ".text", 65_536),
    evidence_lids: assertEvidence(
      evidence,
      allowed,
      field + ".evidence_lids",
    ),
  };
}

function keyStop(
  value: unknown,
  allowed: ReadonlySet<string>,
  field: string,
  discovery = false,
) {
  const record = recordValue(value, field);
  exactKeys(record, ["id", "lid", "type", "reason", ...(discovery ? ["meaning", "conditions"] : [])], ["title", ...(discovery ? ["aliases"] : [])], field);
  const lid = candidateBoundedString(record.lid, field + ".lid", 256);
  if (!allowed.has(lid)) {
    failCandidateValidation(
      "evidence_out_of_scope",
      field + ".lid",
      "LID from the proof-bound BookStructure input",
      lid,
    );
  }
  const type = candidateBoundedString(record.type, field + ".type", 64);
  if (!KEY_STOP_TYPES.has(type)) {
    failCandidateValidation(
      "schema_invalid",
      field + ".type",
      "definition | formula | claim | example | turning_point | warning | summary",
      type,
    );
  }
  return {
    id: candidateBoundedString(record.id, field + ".id", 256),
    lid,
    type: type as "definition" | "formula" | "claim" | "example" | "turning_point" | "warning" | "summary",
    ...(record.title === undefined
      ? {}
      : { title: candidateBoundedString(record.title, field + ".title", 1_024) }),
    reason: anchoredText(record.reason, allowed, field + ".reason"),
    ...(discovery ? { meaning: candidateBoundedString(record.meaning, field + ".meaning", 8192),
      conditions: stringArray(record.conditions, field + ".conditions"),
      ...(record.aliases === undefined ? {} : { aliases: stringArray(record.aliases, field + ".aliases") }) } : {}),
  };
}

function validateUnitOutput(
  value: unknown,
  task: BookStructureGenerationTaskV1,
): BookStructureUnitExtractionOutput {
  const scope = bookStructureReferenceScope(task.input);
  const allowed = new Set(scope.evidence_by_unit[task.parent_unit_lid] ?? []);
  const root = recordValue(value, "BookStructure unit output");
  exactKeys(root, ["unit_card"], [], "/");
  const card = recordValue(root.unit_card, "unit_card");
  exactKeys(card, [
    "unit_lid",
    "role",
    "summary",
    "candidate_key_stops",
    "depends_on",
    "evidence_lids",
  ], [], "unit_card");
  const unitLid = candidateBoundedString(card.unit_lid, "unit_card.unit_lid", 256);
  if (unitLid !== task.parent_unit_lid) {
    failCandidateValidation(
      "schema_invalid",
      "unit_card.unit_lid",
      "parent_unit_lid bound by the generation task",
      unitLid,
    );
  }
  const role = candidateBoundedString(card.role, "unit_card.role", 64);
  if (!SPINE_ROLES.has(role as BookStructureSpineRole)) {
    failCandidateValidation(
      "schema_invalid",
      "unit_card.role",
      "setup | foundation | method | application | case | synthesis",
      role,
    );
  }
  if (!Array.isArray(card.candidate_key_stops)) {
    failCandidateValidation(
      "schema_invalid",
      "unit_card.candidate_key_stops",
      "array",
      card.candidate_key_stops,
    );
  }
  return {
    unit_card: {
      unit_lid: unitLid,
      role: role as BookStructureSpineRole,
      summary: anchoredText(card.summary, allowed, "unit_card.summary"),
      candidate_key_stops: card.candidate_key_stops.map((stop, index) => (
        keyStop(stop, allowed, "unit_card.candidate_key_stops[" + index + "]")
      )),
      depends_on: assertEvidence(
        stringArray(card.depends_on, "unit_card.depends_on"),
        new Set(scope.dependency_target_lids.filter(lid => lid !== task.parent_unit_lid)),
        "unit_card.depends_on",
      ),
      evidence_lids: assertEvidence(
        stringArray(card.evidence_lids, "unit_card.evidence_lids"),
        allowed,
        "unit_card.evidence_lids",
      ),
    },
  };
}

function normalizeStructureHeadingTitle(value: string): string {
  return value.trim().replace(/^#{1,6}\s+/u, "").replace(/\s+#+\s*$/u, "").trim();
}

function hasDiscoveryBodyCore(
  input: BookStructureFragmentInputV1,
  allowed: ReadonlySet<string>,
): boolean {
  const headingTitles = new Set(
    [input.discovery?.section_title, input.title, ...input.title_path]
      .filter((item): item is string => typeof item === "string")
      .map(normalizeStructureHeadingTitle)
      .filter((item) => item.length > 0),
  );
  const excerptByLid = new Map(input.excerpts.map((excerpt) => [excerpt.lid, excerpt.text]));
  return input.core_leaf_lids.some((lid) => {
    if (!allowed.has(lid)) return false;
    const raw = excerptByLid.get(lid);
    if (typeof raw !== "string") return true;
    const trimmed = raw.trim();
    if (!trimmed || /^#{1,6}\s/u.test(trimmed)) return false;
    if (!/\r?\n/u.test(trimmed) && headingTitles.has(normalizeStructureHeadingTitle(trimmed))) {
      return false;
    }
    return true;
  });
}

function validateObservation(
  value: unknown,
  task: BookStructureGenerationTaskV1,
): BookStructureFragmentObservationV1 {
  const scope = bookStructureReferenceScope(task.input);
  const allowed = new Set(scope.evidence_by_unit[task.parent_unit_lid] ?? []);
  const discovery = "discovery" in task.input && Boolean(task.input.discovery);
  const record = recordValue(value, "BookStructure fragment observation");
  exactKeys(record, [
    "version",
    "parent_unit_lid",
    "summary_fragments",
    "candidate_key_stops",
    "role_hints",
    "dependency_hints",
    "evidence_lids",
  ], [], "/");
  if (record.version !== BOOK_STRUCTURE_FRAGMENT_SCHEMA_VERSION_V1
    || record.parent_unit_lid !== task.parent_unit_lid) {
    failCandidateValidation(
      "schema_invalid",
      "/",
      "fragment schema version and parent_unit_lid bound by the generation task",
      record,
    );
  }
  if (!Array.isArray(record.summary_fragments)
    || !Array.isArray(record.candidate_key_stops)
    || !Array.isArray(record.role_hints)) {
    failCandidateValidation(
      "schema_invalid",
      "/",
      "summary_fragments, candidate_key_stops, and role_hints arrays",
      record,
    );
  }
  const roleHints = record.role_hints.map((role, index) => {
    const field = `role_hints[${index}]`;
    const value = candidateBoundedString(role, field, 64) as BookStructureSpineRole;
    if (!SPINE_ROLES.has(value)) {
      failCandidateValidation(
        "schema_invalid",
        field,
        "setup | foundation | method | application | case | synthesis",
        value,
      );
    }
    return value;
  });
  const stops = record.candidate_key_stops.map((item, index) => keyStop(item, allowed, "candidate_key_stops[" + index + "]", discovery));
  if (discovery && new Set(stops.map(s => s.id)).size !== stops.length) throw new Error("duplicate discovery candidate ID");
  const coreHasBody = "core_leaf_lids" in task.input
    ? (discovery ? hasDiscoveryBodyCore(task.input, allowed) : task.input.core_leaf_lids.some(lid => allowed.has(lid)))
    : allowed.size > 0;
  if (discovery && coreHasBody && !record.summary_fragments.length) {
    failCandidateValidation("schema_invalid", "summary_fragments",
      "discovery body needs a grounded overview: at least one summary fragment with text and evidence_lids from this core",
      record.summary_fragments);
  }
  return {
    version: BOOK_STRUCTURE_FRAGMENT_SCHEMA_VERSION_V1,
    parent_unit_lid: task.parent_unit_lid,
    summary_fragments: record.summary_fragments.map((item, index) => (
      anchoredText(item, allowed, "summary_fragments[" + index + "]")
    )),
    candidate_key_stops: stops,
    role_hints: [...new Set(roleHints)],
    dependency_hints: assertEvidence(
      stringArray(record.dependency_hints, "dependency_hints"),
      new Set(scope.dependency_target_lids.filter(lid => lid !== task.parent_unit_lid)),
      "dependency_hints",
    ),
    evidence_lids: assertEvidence(
      stringArray(record.evidence_lids, "evidence_lids"),
      allowed,
      "evidence_lids",
    ),
  };
}

function validateCandidate(
  value: unknown,
  task: BookStructureGenerationTaskV1,
  stored = false,
): BookStructureCandidate {
  const scope = bookStructureReferenceScope(task.input);
  const allowed = new Set(Object.values(scope.evidence_by_unit).flat());
  const unitIds = new Set(scope.unit_lids);
  const record = recordValue(value, "BookStructure stitch candidate");
  exactKeys(record, [], ["spine", "throughlines", "key_stops", ...(stored ? ["reference_scope", "context_units", "unit_titles"] : [])], "/");
  const spineInput = record.spine ?? [];
  const throughlineInput = record.throughlines ?? [];
  const keyStopInput = record.key_stops ?? [];
  if (!Array.isArray(spineInput)
    || !Array.isArray(throughlineInput)
    || !Array.isArray(keyStopInput)) {
    failCandidateValidation(
      "schema_invalid",
      "/",
      "spine, throughlines, and key_stops arrays",
      record,
    );
  }
  const spine = spineInput.map((item, index) => {
    const unit = recordValue(item, "spine[" + index + "]");
    exactKeys(unit, ["lid", "role", "summary", "key_stop_ids", "depends_on"], [], `spine[${index}]`);
    const lid = candidateBoundedString(unit.lid, `spine[${index}].lid`, 256);
    if (!unitIds.has(lid)) {
      failCandidateValidation(
        "evidence_out_of_scope",
        `spine[${index}].lid`,
        "LID from the proof-bound BookStructure input",
        lid,
      );
    }
    const role = candidateBoundedString(
      unit.role,
      `spine[${index}].role`,
      64,
    ) as BookStructureSpineRole;
    if (!SPINE_ROLES.has(role)) {
      failCandidateValidation(
        "schema_invalid",
        `spine[${index}].role`,
        "setup | foundation | method | application | case | synthesis",
        role,
      );
    }
    return {
      lid,
      role,
      summary: anchoredText(unit.summary, new Set(scope.evidence_by_unit[lid]), `spine[${index}].summary`),
      key_stop_ids: stringArray(unit.key_stop_ids, "spine.key_stop_ids"),
      depends_on: assertEvidence(
        stringArray(unit.depends_on, "spine.depends_on"),
        new Set(scope.dependency_target_lids.filter(target => target !== lid)),
        "spine.depends_on",
      ),
    };
  });
  const throughlines = throughlineInput.map((item, index) => {
    const throughline = recordValue(item, "throughlines[" + index + "]");
    exactKeys(
      throughline,
      ["id", "name", "summary", "lids", "key_stop_ids"],
      [],
      `throughlines[${index}]`,
    );
    const summary = anchoredText(throughline.summary, allowed, `throughlines[${index}].summary`);
    const lids = assertEvidence(stringArray(throughline.lids, "throughline.lids"),
      new Set([...allowed, ...unitIds]), `throughlines[${index}].lids`);
    for (const lid of lids) {
      const evidence = scope.evidence_by_unit[lid] ?? [lid];
      if (!evidence.some(anchor => summary.evidence_lids.includes(anchor))) {
        failCandidateValidation("evidence_out_of_scope", `throughlines[${index}].summary.evidence_lids`,
          "summary evidence covering every declared throughline unit or paragraph", summary.evidence_lids);
      }
    }
    return {
      id: candidateBoundedString(throughline.id, `throughlines[${index}].id`, 256),
      name: candidateBoundedString(throughline.name, `throughlines[${index}].name`, 1_024),
      summary,
      lids,
      key_stop_ids: stringArray(throughline.key_stop_ids, "throughline.key_stop_ids"),
    };
  });
  const keyStops = keyStopInput.map((item, index) => (
    keyStop(item, allowed, "key_stops[" + index + "]")
  ));
  const keyStopIds = new Set(keyStops.map((stop) => stop.id));
  if (keyStopIds.size !== keyStops.length
    || [...spine, ...throughlines].some((item) => (
      item.key_stop_ids.some((id) => !keyStopIds.has(id))
    ))) {
    failCandidateValidation(
      "schema_invalid",
      "/",
      "unique key-stop ids referenced only by the candidate key-stop set",
      value,
    );
  }
  const spineIds = new Set(spine.map(unit => unit.lid));
  if ("core_coverage_requirement" in task.input && task.input.core_coverage_requirement) {
    const core = task.input.unit_cards.map(card => card.unit_lid);
    if (spine.length !== core.length || core.some(lid => spine.filter(unit => unit.lid === lid).length !== 1)) {
      failCandidateValidation("schema_invalid", "spine", "exactly one spine entry for each core unit card", spine);
    }
  }
  const neededContext = new Set(spine.flatMap(unit => unit.depends_on).filter(lid => !spineIds.has(lid)));
  const inputUnits = "unit_cards" in task.input
    ? [...task.input.unit_cards, ...(task.input.context_unit_cards ?? [])].map(card => ({
      lid: card.unit_lid, role: card.role, summary: card.summary, key_stop_ids: [] as string[], depends_on: [] as string[],
    }))
    : "children" in task.input && !("parent_unit_lid" in task.input)
      ? task.input.children.flatMap(child => [...(child.payload.spine ?? []), ...(child.payload.context_units ?? [])]) : [];
  const contextUnits = inputUnits.filter((unit, index, all) => neededContext.has(unit.lid)
    && all.findIndex(other => other.lid === unit.lid) === index);
  const cited = new Set([
    ...spine.flatMap(unit => unit.summary.evidence_lids),
    ...throughlines.flatMap(line => line.summary.evidence_lids),
    ...keyStops.flatMap(stop => [stop.lid, ...stop.reason.evidence_lids]),
    ...contextUnits.flatMap(unit => unit.summary.evidence_lids),
  ]);
  const titles = "unit_cards" in task.input
    ? Object.fromEntries([...task.input.unit_cards, ...(task.input.context_unit_cards ?? [])].filter(card => card.title).map(card => [card.unit_lid, card.title!]))
    : "children" in task.input && !("parent_unit_lid" in task.input)
      ? Object.assign({}, ...task.input.children.map(child => child.payload.unit_titles ?? {})) : {};
  return { spine, throughlines, key_stops: keyStops, context_units: contextUnits,
    ...(Object.keys(titles).length ? { unit_titles: titles } : {}), reference_scope: {
    ...scope,
    evidence_by_unit: Object.fromEntries(Object.entries(scope.evidence_by_unit)
      .map(([unit, lids]) => [unit, lids.filter(lid => cited.has(lid))])),
  } };
}

function payloadForCandidate(
  target: AutomaticBuildTarget,
  task: BookStructureGenerationTaskV1,
  candidate: unknown,
): BookStructureGenerationPayloadV1 {
  if (task.output_role === "organization_theme") return acceptStructureThemeCandidate(target, task, candidate);
  if (task.output_role === "organization_action") return acceptStructureOrganizationAction(task.input as StructureOrganizationInput, candidate);
  if (task.output_role === "relation_selection") return validateBookStructureRelationSelection(candidate, task.input as BookStructureRelationSelectionInput);
  if (task.output_role === "relation_delta") return validateBookStructureRelationDelta(candidate, task.input as BookStructureRelationInput);
  if (task.output_role === "unit_observation") {
    return validateObservation(candidate, task);
  }
  if (task.output_role === "unit_artifact") {
    return {
      content_hash: task.parent_content_hash,
      output: validateUnitOutput(candidate, task),
    };
  }
  const stitchCandidate = validateCandidate(candidate, task);
  if (task.output_role === "stitch_candidate") return stitchCandidate;
  return {
    content_hash: task.parent_content_hash,
    output: stitchCandidate,
  };
}

function validateStoredPayload(
  target: AutomaticBuildTarget,
  task: BookStructureGenerationTaskV1,
  payload: unknown,
): BookStructureGenerationPayloadV1 {
  if (task.output_role === "organization_theme") {
    replayStructureThemeAcceptance(target, task, payload);
    return payload as StructureThemeAcceptance;
  }
  if (task.output_role === "organization_action") {
    return acceptStructureOrganizationAction(task.input as StructureOrganizationInput, storedOrganizationAction(payload));
  }
  if (task.output_role === "relation_selection") return validateBookStructureRelationSelection(payload, task.input as BookStructureRelationSelectionInput);
  if (task.output_role === "relation_delta") return validateBookStructureRelationDelta(payload, task.input as BookStructureRelationInput);
  if (task.output_role === "unit_observation") {
    return validateObservation(payload, task);
  }
  if (task.output_role === "unit_artifact") {
    const artifact = recordValue(payload, "BookStructure unit artifact");
    exactKeys(artifact, ["content_hash", "output"]);
    if (artifact.content_hash !== task.parent_content_hash) {
      throw new Error("BookStructure unit artifact content hash changed");
    }
    return {
      content_hash: task.parent_content_hash,
      output: validateUnitOutput(artifact.output, task),
    };
  }
  if (task.output_role === "stitch_candidate") {
    return validateCandidate(payload, task, true);
  }
  const artifact = recordValue(payload, "BookStructure stitch artifact");
  exactKeys(artifact, ["content_hash", "output"]);
  if (artifact.content_hash !== task.parent_content_hash) {
    throw new Error("BookStructure stitch artifact content hash changed");
  }
  return {
    content_hash: task.parent_content_hash,
    output: validateCandidate(artifact.output, task, true),
  };
}

export function writeBookStructureGenerationCandidate(input: {
  target: AutomaticBuildTarget;
  task: BookStructureGenerationTaskV1;
  candidate: unknown;
  provenance: SemanticArtifactProvenanceV2;
}): SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1> {
  let task = validateBookStructureGenerationTask(input.target, input.task);
  if (task.output_role === "organization_action" || task.output_role === "organization_theme" || ("discovery" in task.input && task.input.discovery)) {
    const stage = readAutomaticBuildTaskStage(input.target, { stage: "book_structure", work_unit_id: task.descriptor.work_unit_id,
      ...(task.output_role === "unit_observation" ? { parent_lid: task.parent_unit_lid } : {}) }, task.descriptor.policy_fingerprint.quality_profile, "phase" in task.input ? { retrieval: task.input.retrieval_selection } : {});
    const current = stage?.generation_tasks?.[task.descriptor.work_unit_id];
    if (current?.kind !== "book_structure" || !isDeepStrictEqual(current.task.descriptor, task.descriptor))
      throw new Error("policy_generation_conflict: BookStructure current input changed");
    task = current.task;
  }
  return commitBookStructureCandidate(input.target, task, input.candidate, input.provenance);
}

/** An isolated build advances its plan only after every issued task in the wave has returned. */
export function writeIssuedBookStructureCandidate(input: {
  target: AutomaticBuildTarget;
  task: BookStructureGenerationTaskV1;
  candidate: unknown;
  provenance: SemanticArtifactProvenanceV2;
}): SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1> {
  const task = validateBookStructureGenerationTask(input.target, input.task);
  return commitBookStructureCandidate(input.target, task, input.candidate, input.provenance);
}

function commitBookStructureCandidate(target: AutomaticBuildTarget, task: BookStructureGenerationTaskV1,
  candidate: unknown, provenance: SemanticArtifactProvenanceV2) {
  const payload = payloadForCandidate(target, task, candidate);
  const envelope = buildSemanticArtifactEnvelopeV3({
    target: task.target_ref,
    stage: "book_structure",
    work_unit_id: task.descriptor.work_unit_id,
    input_hash: task.descriptor.input_hash,
    policy_generation_id: task.policy_generation_id,
    semantic_contract: semanticContractFromExtractionPolicy(task.descriptor.policy_fingerprint),
    provenance,
    payload,
  });
  writeAutomaticBuildGenerationArtifact(target, envelope);
  return envelope;
}

function storedOrganizationAction(payload: unknown): unknown {
  const action = recordValue(payload, "BookStructure action");
  exactKeys(action, ["version", "accepted_action"]);
  if (action.version !== "book_structure_action.v1") throw new Error("unsupported BookStructure action");
  return action.accepted_action;
}

function readBookStructureGenerationEnvelope(
  target: AutomaticBuildTarget,
  taskValue: BookStructureGenerationTaskV1,
): { task: BookStructureGenerationTaskV1; envelope: SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1> } | undefined {
  const task = validateBookStructureGenerationTask(target, taskValue);
  const file = automaticBuildGenerationArtifactPath(
    target,
    "book_structure",
    task.policy_generation_id,
    task.descriptor.work_unit_id,
  );
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const inspected = inspectSemanticArtifact<BookStructureGenerationPayloadV1>(
    value as BookStructureGenerationPayloadV1,
    {
    target: task.target_ref,
    stage: "book_structure",
    work_unit_id: task.descriptor.work_unit_id,
    input_hash: task.descriptor.input_hash,
    policy_generation_id: task.policy_generation_id,
    semantic_contract: semanticContractFromExtractionPolicy(task.descriptor.policy_fingerprint),
    },
  );
  if (inspected.format !== "v3" || !inspected.policy_fresh) {
    throw new Error("BookStructure generation artifact identity is stale");
  }
  return { task, envelope: value as SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1> };
}

const MAX_CACHED_UNIT_ARTIFACTS = 8192;
const validatedUnitArtifactCache = new Map<string, {
  mtimeMs: number;
  size: number;
  bindingKey: string;
  artifact: SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1>;
}>();

export function readBookStructureGenerationArtifact(
  target: AutomaticBuildTarget,
  taskValue: BookStructureGenerationTaskV1,
): SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1> | undefined {
  if (taskValue.output_role === "unit_observation" || taskValue.output_role === "unit_artifact") {
    const task = validateBookStructureGenerationTask(target, taskValue);
    const file = automaticBuildGenerationArtifactPath(
      target,
      "book_structure",
      task.policy_generation_id,
      task.descriptor.work_unit_id,
    );
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(file);
    } catch {
      validatedUnitArtifactCache.delete(file);
      return undefined;
    }
    const bindingKey = JSON.stringify([
      target.target_ref,
      task.policy_generation_id,
      task.descriptor.work_unit_id,
      task.descriptor.input_hash,
      task.parent_content_hash,
      task.descriptor.policy_fingerprint,
    ]);
    const mtimeMs = Number(stat.mtimeMs);
    const size = Number(stat.size);
    const hit = validatedUnitArtifactCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.bindingKey === bindingKey) {
      return hit.artifact;
    }
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const inspected = inspectSemanticArtifact<BookStructureGenerationPayloadV1>(
      value as BookStructureGenerationPayloadV1,
      {
        target: task.target_ref,
        stage: "book_structure",
        work_unit_id: task.descriptor.work_unit_id,
        input_hash: task.descriptor.input_hash,
        policy_generation_id: task.policy_generation_id,
        semantic_contract: semanticContractFromExtractionPolicy(task.descriptor.policy_fingerprint),
      },
    );
    if (inspected.format !== "v3" || !inspected.policy_fresh) {
      throw new Error("BookStructure generation artifact identity is stale");
    }
    const envelope = value as SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1>;
    const validated = { ...envelope, payload: validateStoredPayload(target, task, envelope.payload) };
    if (validatedUnitArtifactCache.size >= MAX_CACHED_UNIT_ARTIFACTS) {
      const oldest = validatedUnitArtifactCache.keys().next().value;
      if (oldest !== undefined) validatedUnitArtifactCache.delete(oldest);
    }
    validatedUnitArtifactCache.set(file, { mtimeMs, size, bindingKey, artifact: validated });
    return validated;
  }
  const read = readBookStructureGenerationEnvelope(target, taskValue);
  if (!read) return undefined;
  return { ...read.envelope, payload: validateStoredPayload(target, read.task, read.envelope.payload) };
}

/** Applying an organization action validates it and produces the next state.
 * The router consumes that state instead of validating and then applying twice. */
export function readBookStructureOrganizationState(
  target: AutomaticBuildTarget,
  taskValue: BookStructureGenerationTaskV1,
): StructureOrganizationState | undefined {
  if (taskValue.output_role === "organization_theme") {
    const read = readBookStructureGenerationEnvelope(target, taskValue);
    return read && replayStructureThemeAcceptance(target, read.task, read.envelope.payload);
  }
  if (taskValue.output_role !== "organization_action") throw new Error("BookStructure organization task required");
  const read = readBookStructureGenerationEnvelope(target, taskValue);
  return read && applyStructureOrganizationAction(read.task.input as StructureOrganizationInput,
    storedOrganizationAction(read.envelope.payload));
}

let candidateCatalogMemo: {
  digest: string;
  catalog: StructureCandidateCatalog;
} | undefined;

/** Reuse current tasks supplied by the router; historical task files alone are not freshness evidence. */
export function readStructureCandidateCatalog(target: AutomaticBuildTarget,
  currentTasks: BookStructureGenerationTaskV1[], sections: string[] = [],
  prevalidatedArtifacts?: ReadonlyMap<string, SemanticArtifactEnvelopeV3<BookStructureGenerationPayloadV1>>): StructureCandidateCatalog {
  const resolved = currentTasks.map(task => {
    if (task.output_role !== "unit_artifact" && task.output_role !== "unit_observation") throw new Error("candidate reuse requires a unit card or fragment contribution");
    const accepted = prevalidatedArtifacts?.get(task.descriptor.work_unit_id) ?? readBookStructureGenerationArtifact(target, task);
    if (!accepted) throw new Error(`missing accepted candidate contribution: ${task.descriptor.work_unit_id}`);
    return { task, accepted };
  });
  const digest = createHash("sha256")
    .update(JSON.stringify([
      target.target_ref,
      sections,
      resolved.map(r => [r.task.descriptor.work_unit_id, r.task.parent_unit_lid, r.accepted.artifact_hash]),
    ]))
    .digest("hex");
  if (candidateCatalogMemo?.digest === digest) return candidateCatalogMemo.catalog;
  const contributions: StructureCandidateContribution[] = resolved.map(({ task, accepted }) => {
    const payload = accepted.payload;
    const stops = task.output_role === "unit_artifact"
      ? (payload as BookStructureUnitArtifact).output.unit_card.candidate_key_stops
      : (payload as BookStructureFragmentObservationV1).candidate_key_stops;
    return { contribution_ref: task.descriptor.work_unit_id, unit_lid: task.parent_unit_lid,
      stops, reference_scope: bookStructureReferenceScope(task.input) };
  });
  const catalog = collectStructureCandidates(contributions, sections);
  candidateCatalogMemo = { digest, catalog };
  return catalog;
}
