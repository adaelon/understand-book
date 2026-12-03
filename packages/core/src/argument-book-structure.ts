import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildAutomaticBuildSnapshot, hasPreparedBookStructureInputs, prepareBookStructureInputs, resolveAutomaticBuildTarget, automaticBuildExtractorForWorkUnitKind,
  type AutomaticBuildTarget } from "./build-orchestrator";
import { buildBookStructureSidecar } from "./book-structure";
import { STRUCTURE_DISCOVERY_PROMPT } from "./book-structure-discovery";
import { renderBookStructureGenerationTaskInput, writeIssuedBookStructureCandidate,
  type BookStructureGenerationTaskV1 } from "./book-structure-generation";
import { STRUCTURE_ORGANIZATION_PROMPTS } from "./book-structure-organization-prompts";
import { requestStructureChapterSelectionContinuation } from "./book-structure-organization";
import { fitStructureThemeSession, checkpointStructureThemeAction } from "./book-structure-theme-session";
import { CODEX_BUILD_EXECUTION_PROFILE_V1 } from "./build-execution-profile";
import { createCandidateTransportContract } from "./executor-transport";
import { estimateTokens } from "./window";
import { collectAutomaticBuildStageQuality, writeAutomaticBuildStageQualityReport } from "./automatic-build-quality";
import { buildReproducibleProfileArtifactHeader } from "./profile-artifact";
import { BookStructureSidecarZ } from "./zod";
import type { ReadOnlyBase } from "./generated/ReadOnlyBase";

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
}

const waveDir = (workspace: string) => path.join(workspace, ".build", "argument-structure-wave");
const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));

function rolePrompt(task: BookStructureGenerationTaskV1): string {
  const kind = task.descriptor.kind;
  if (kind === "structure_fragment") return STRUCTURE_DISCOVERY_PROMPT;
  if (Object.hasOwn(STRUCTURE_ORGANIZATION_PROMPTS, kind))
    return STRUCTURE_ORGANIZATION_PROMPTS[kind as keyof typeof STRUCTURE_ORGANIZATION_PROMPTS];
  throw new Error(`unsupported technical book structure work unit: ${kind}`);
}

// The router shares the whole-book catalog, outline and excerpts among hundreds of chapter
// tasks. Store each shared field once, while keeping a single task independently readable.
interface IssuedStructureTask {
  id: string;
  task: BookStructureGenerationTaskV1;
  contextRefs: Record<string, number>;
}

/** A large chapter may legitimately select all of its candidate refs. Use the production staged
 * selection contract when that single answer would overflow, before issuing its first action. */
function planChapterSelectionParts(workspace: string, task: BookStructureGenerationTaskV1) {
  const packet = task.input;
  if (!("phase" in packet) || packet.phase !== "chapter" || task.descriptor.kind !== "structure_chapter"
    || !task.descriptor.work_unit_id.startsWith(`structure:chapter:${packet.work.unit_lid}:0-`)) return false;
  const refs = packet.context.catalog.candidates.filter(c => c.unit_lid === packet.work.unit_lid).map(c => c.ref);
  const chapterIndex = packet.context.outline.chapters.findIndex(c => c.unit_lid === packet.work.unit_lid);
  const chapter = packet.context.outline.chapters[chapterIndex];
  const possibleSelection = JSON.stringify({ kind: "select", selection: { unit_lid: packet.work.unit_lid, role: "foundation",
    summary: chapter.progression, accepted_stop_refs: refs, macro_stop_refs: refs.slice(0, 6) } });
  const contract = createCandidateTransportContract(CODEX_BUILD_EXECUTION_PROFILE_V1.transport_profile);
  if (Buffer.byteLength(possibleSelection) <= contract.candidate_value_max_bytes
    && estimateTokens(possibleSelection) <= task.descriptor.execution_budget_proof.max_candidate_tokens) return false;
  requestStructureChapterSelectionContinuation(workspace, { id: `chapter-parts-${chapterIndex}`, unit_lid: packet.work.unit_lid,
    from_action_ordinal: 0, issue: "The complete chapter selection can exceed one response. Stage the chosen references in parts." });
  return true;
}

function issueTask(directory: string, slot: number, target: AutomaticBuildTarget, task: BookStructureGenerationTaskV1,
  shared: Map<object, number>): ArgumentBookStructureTask {
  const prompt = rolePrompt(task);
  const theme = task.output_role === "organization_theme" ? fitStructureThemeSession(target, task, {
    semantic_prompt: prompt, policy_fingerprint: task.descriptor.policy_fingerprint,
  }, CODEX_BUILD_EXECUTION_PROFILE_V1.transport_profile) : undefined;
  const id = theme ? `${task.descriptor.work_unit_id}/action/${theme.ordinal}` : task.descriptor.work_unit_id;
  const issued: IssuedStructureTask = { id, task, contextRefs: {} };
  if ("phase" in task.input) {
    const context = { ...task.input.context };
    for (const [key, value] of Object.entries(context)) {
      if (value === null || typeof value !== "object") continue;
      let ref = shared.get(value);
      if (ref === undefined) {
        ref = shared.size;
        shared.set(value, ref);
        writeFileSync(path.join(directory, `context-${ref}.json`), JSON.stringify(value));
      }
      delete (context as Record<string, unknown>)[key];
      issued.contextRefs[key] = ref;
    }
    issued.task = { ...task, input: { ...task.input, context } as typeof task.input };
  }
  writeFileSync(path.join(directory, `task-${slot}.json`), JSON.stringify(issued));
  return { id, slot, policyGenerationId: task.policy_generation_id,
    extractor: automaticBuildExtractorForWorkUnitKind("book_structure", task.descriptor.kind, target.profile_id),
    prompt, input: theme?.rendered ?? renderBookStructureGenerationTaskInput(task) };
}

/** Call between waves. A wave contains only independent, currently ready generation inputs. */
export function nextArgumentBookStructure(input: ArgumentBookStructureInput): {
  complete: boolean; tasks: ArgumentBookStructureTask[];
} {
  const workspace = path.resolve(input.workspaceDir);
  const structureFile = path.join(workspace, "book_structure.json");
  const privateBuild = path.join(workspace, ".build");
  if (existsSync(structureFile) && !existsSync(privateBuild)) return { complete: true, tasks: [] };
  const target = resolveAutomaticBuildTarget(workspace, path.dirname(path.dirname(workspace)), { book_id: input.bookId });
  if (target.profile_id !== "technical_learning") throw new Error("argument-scoped structure requires a technical book");
  if (!hasPreparedBookStructureInputs(target)) prepareBookStructureInputs(target, "full");
  const route = () => buildAutomaticBuildSnapshot(target, { stage: "book_structure", quality_profile: "full" }).stages[0];
  let stage = route();
  let replanSelection = false;
  for (const id of stage.pending_tasks) {
    const generation = stage.generation_tasks?.[id];
    if (generation?.kind === "book_structure" && planChapterSelectionParts(workspace, generation.task)) replanSelection = true;
  }
  if (replanSelection) stage = route();
  if (stage.structure_blocked || stage.retrieval_preparation)
    throw new Error(stage.structure_blocked ?? "BookStructure requires a prepared retrieval input");
  if (stage.pending_tasks.length) {
    const directory = waveDir(workspace);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "target.json"), JSON.stringify(target));
    const shared = new Map<object, number>();
    const tasks = stage.pending_tasks.map((id, slot) => {
      const generation = stage.generation_tasks?.[id];
      if (generation?.kind !== "book_structure") throw new Error(`missing BookStructure generation input: ${id}`);
      return issueTask(directory, slot, target, generation.task, shared);
    });
    return { complete: false, tasks };
  }
  if (!stage.book_structure_materialized) throw new Error("BookStructure has no ready tasks and cannot be materialized");
  const report = collectAutomaticBuildStageQuality(target, stage, "full");
  writeAutomaticBuildStageQualityReport(target, report);
  if (report.gate_status !== "passed") throw new Error(`BookStructure ${report.gate_status}: ${report.integrity.violations.join(", ")}`);
  const base = read<ReadOnlyBase>(path.join(workspace, "base.json"));
  const header = buildReproducibleProfileArtifactHeader({ book_id: target.book_id, content_profile: target.profile_id });
  const result = buildBookStructureSidecar(header, stage.book_structure_materialized.output, base.lid_nodes);
  if (result.dropped.length) throw new Error(`invalid BookStructure public reference: ${result.dropped[0].id}`);
  BookStructureSidecarZ.parse(result.sidecar);
  writeFileSync(structureFile, JSON.stringify(result.sidecar, null, 2));
  // Keep this run's receipts and quality diagnostics outside the directory handed to Reader.
  renameSync(privateBuild, path.join(target.root_dir, "book-structure-build"));
  return { complete: true, tasks: [] };
}

/** Accept one item against exactly the input issued by this run; siblings can arrive out of order. */
export function acceptArgumentBookStructure(input: ArgumentBookStructureInput, item: ArgumentBookStructureTask,
  candidate: unknown): void {
  if (!Number.isSafeInteger(item.slot) || item.slot < 0) throw new Error("invalid BookStructure task slot");
  const directory = waveDir(input.workspaceDir);
  const target = read<AutomaticBuildTarget>(path.join(directory, "target.json"));
  const issued = read<IssuedStructureTask>(path.join(directory, `task-${item.slot}.json`));
  const task = issued.task;
  if (target.book_id !== input.bookId || issued.id !== item.id || task.policy_generation_id !== item.policyGenerationId)
    throw new Error("BookStructure submission belongs to another task");
  if ("phase" in task.input) {
    for (const [key, ref] of Object.entries(issued.contextRefs)) {
      (task.input.context as unknown as Record<string, unknown>)[key] = read(path.join(directory, `context-${ref}.json`));
    }
  }
  if (task.output_role === "organization_theme"
    && checkpointStructureThemeAction(target, task, item.id, item.input, candidate) === "continue") return;
  writeIssuedBookStructureCandidate({ target, task, candidate,
    provenance: { executor: "codex-argument-pack", attempt: 1, generated_at: new Date().toISOString() } });
}
