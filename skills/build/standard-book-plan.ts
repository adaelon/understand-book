import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeAssetsContentFingerprint,
  loadPreviousPublishedRelease,
  seedIncrementalBookStructure,
  seedIncrementalLocalTargets,
  type IncrementalLocalSeedResult,
} from "../../packages/core/src/argument-book-incremental";
import type { LidMigrationMapV1 } from "../../packages/core/src/argument-book-diff";
import { planArgumentBook, renderArgumentPacket } from "../../packages/core/src/argument-book-packets";
import { buildAssetManifest } from "../../packages/core/src/asset-manifest";
import { deriveBookId } from "../../packages/core/src/book-id";
import { loadBookSource } from "../../packages/core/src/book-source";
import { buildBookStructureUnitSources } from "../../packages/core/src/book-structure";
import { compileBuildMode } from "../../packages/core/src/build-capability";
import { attachBuildPlanDigest, validateBuildPlanV1, type BuildPlanV1 } from "../../packages/core/src/build-intent";
import { paperWorkspaceCandidates } from "../../packages/core/src/build-orchestrator";
import { TECHNICAL_LEARNING_PROFILE } from "../../packages/core/src/content-profile";
import { estimateTokens } from "../../packages/core/src/window";

const teachingStages = new Set(["formal_objects", "cognitive_materials", "teaching_publish"]);

export function withoutTutorStages(plan: BuildPlanV1): BuildPlanV1 {
  const excluded = plan.public_stage_closure.filter(stage => teachingStages.has(stage));
  return attachBuildPlanDigest({
    ...plan,
    public_stage_closure: plan.public_stage_closure.filter(stage => !teachingStages.has(stage)),
    create: plan.create.filter(name => !teachingStages.has(name.replace(/^public\./u, ""))),
    reuse: plan.reuse.filter(item => !teachingStages.has(item.artifact.replace(/^public\./u, ""))),
    excluded: [...plan.excluded, ...excluded.map(stage => ({
      artifact: `public.${stage}`, reason: "Tutor teaching assets were not selected",
    }))],
    estimate: { ...plan.estimate, unknown_stages: plan.estimate.unknown_stages.filter(stage => !teachingStages.has(stage)) },
  });
}

/** A previously imported paper keeps its calibrated Workbench source route. */
export function isArgumentBookManuscript(target: string, root: string, bookId?: string): boolean {
  const file = path.resolve(root, target);
  if (!/\.(md|markdown|epub)$/iu.test(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  if (file.split(path.sep).includes(".understand-book")) return false;
  if (!bookId) return paperWorkspaceCandidates(file, root).length === 0;
  const manifest = path.join(root, ".understand-book", deriveBookId(file, bookId), ".build", "input", "manifest.json");
  return !existsSync(manifest) || JSON.parse(readFileSync(manifest, "utf8")).profile_id !== "paper";
}

function sourceFingerprint(sourcePath: string): string {
  return createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
}

function textSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface ArgumentBookIncrementalPlanSummary {
  from_release_dir: string;
  previous_book_id: string;
  previous_source_sha256: string;
  previous_assets_fingerprint: string;
  diff_summary: LidMigrationMapV1["summary"];
  total_local_targets: number;
  reusable_local_targets: IncrementalLocalSeedResult["reusedTargetCounts"];
  total_local_packets: number;
  remaining_local_packets: number;
  total_structure_units: number;
  reusable_structure_units: number;
  reuse_fallback_counts: Record<string, number>;
  estimated_remaining_input_tokens: number;
}

interface ArgumentBookPlan {
  version: "argument_book_build_plan.v1";
  source_path: string;
  release_root: string;
  max_generations?: number;
  incremental?: ArgumentBookIncrementalPlanSummary;
  plan: BuildPlanV1;
}

export interface ArgumentBookNoChangePlanResult {
  version: "argument_book_build_plan.v1";
  status: "no_change";
  source_path: string;
  previous_book_id: string;
  previous_release_dir: string;
  previous_source_sha256: string;
}

function confirmationRef(record: ArgumentBookPlan): string {
  const { plan_id, book_id, plan_digest } = record.plan;
  const base = `${plan_id}/${book_id}/${plan_digest}/generations-${record.max_generations ?? "unlimited"}`;
  return record.incremental
    ? `${base}/from-${record.incremental.previous_source_sha256.slice(0, 16)}`
    : base;
}

function inspectManuscriptForIncremental(sourcePath: string, provisionalBookId: string) {
  const scratchDir = mkdtempSync(path.join(tmpdir(), "ub-inc-plan-"));
  try {
    const isEpub = /\.epub$/iu.test(sourcePath);
    const book = loadBookSource(sourcePath);
    const assets = buildAssetManifest({
      book_id: provisionalBookId,
      book_path: sourcePath,
      output_dir: scratchDir,
      source_blocks: book.blocks,
      lid_nodes: book.lidNodes,
    });
    return {
      isEpub,
      book,
      canonicalSourceSha256: textSha256(book.source),
      assetsFingerprint: computeAssetsContentFingerprint(assets, scratchDir),
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export function prepareArgumentBookPlan(sourcePath: string, root: string, options: {
  bookId?: string;
  fromRelease?: string;
  budget: BuildPlanV1["budget"];
  maxGenerations?: number;
}) {
  const file = path.resolve(root, sourcePath);
  const bookId = deriveBookId(file, options.bookId);

  let incremental: ArgumentBookIncrementalPlanSummary | undefined;
  if (options.fromRelease !== undefined) {
    const prevRelease = loadPreviousPublishedRelease(path.resolve(root, options.fromRelease));
    const inspected = inspectManuscriptForIncremental(file, bookId);
    if (
      inspected.canonicalSourceSha256 === prevRelease.sourceSha256 &&
      inspected.assetsFingerprint === prevRelease.assetsFingerprint
    ) {
      const noChange: ArgumentBookNoChangePlanResult = {
        version: "argument_book_build_plan.v1",
        status: "no_change",
        source_path: file,
        previous_book_id: prevRelease.bookId,
        previous_release_dir: prevRelease.releaseDir,
        previous_source_sha256: prevRelease.sourceSha256,
      };
      return noChange;
    }
    if (bookId === prevRelease.bookId) {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      throw new Error(
        `Manuscript or assets changed from previous release "${prevRelease.bookId}"; assign a new --book-id (for example "--book-id ${prevRelease.bookId}-${today}") instead of reusing "${bookId}"`,
      );
    }

    const newPlan = planArgumentBook(inspected.book);
    const seededLocal = seedIncrementalLocalTargets({
      previousRelease: prevRelease,
      newBookId: bookId,
      newBook: inspected.book,
      newPlan,
    });
    const previewUnits = buildBookStructureUnitSources({
      lidNodes: inspected.book.lidNodes,
      source: inspected.book.source,
      graphNodes: [],
      graphEdges: [],
      contentProfile: TECHNICAL_LEARNING_PROFILE,
    });
    const seededStruct = seedIncrementalBookStructure({
      previousRelease: prevRelease,
      migrationMap: seededLocal.migrationMap,
      newUnits: previewUnits.map(u => ({ unit_lid: u.unit_lid, leaf_lids: u.leaf_lids })),
    });
    const byLid = new Map(inspected.book.lidNodes.map(n => [n.lid, n]));
    const estimatedRemainingInputTokens = seededLocal.remainingPackets.reduce(
      (sum, pkt) => sum + estimateTokens(renderArgumentPacket(pkt, inspected.book.source, byLid)),
      0,
    );
    const combinedFallbacks: Record<string, number> = { ...seededLocal.reuseFallbackCounts };
    for (const [k, v] of Object.entries(seededStruct.reuseFallbackCounts)) {
      combinedFallbacks[k] = (combinedFallbacks[k] ?? 0) + v;
    }

    incremental = {
      from_release_dir: prevRelease.releaseDir,
      previous_book_id: prevRelease.bookId,
      previous_source_sha256: prevRelease.sourceSha256,
      previous_assets_fingerprint: prevRelease.assetsFingerprint,
      diff_summary: seededLocal.migrationMap.summary,
      total_local_targets: newPlan.packets.reduce((n, p) => n + p.targets.length, 0),
      reusable_local_targets: seededLocal.reusedTargetCounts,
      total_local_packets: newPlan.packets.length,
      remaining_local_packets: seededLocal.remainingPackets.length,
      total_structure_units: previewUnits.length,
      reusable_structure_units: seededStruct.reusedUnitCount,
      reuse_fallback_counts: combinedFallbacks,
      estimated_remaining_input_tokens: estimatedRemainingInputTokens,
    };
  }

  const plan = compileBuildMode({
    mode: "standard_deep", book_id: bookId,
    source_fingerprint: sourceFingerprint(file),
    content_profile: { id: "technical_learning", version: "technical_learning_v0" },
    plan_id: `argument-${randomUUID()}`, revision: 1, created_at: new Date().toISOString(),
    budget: options.budget, public_freshness: [], pass2: "disabled",
  }).plan!;
  const record: ArgumentBookPlan = {
    version: "argument_book_build_plan.v1", source_path: file,
    release_root: path.resolve(root, "book-releases", bookId),
    ...(options.maxGenerations === undefined ? {} : { max_generations: options.maxGenerations }),
    ...(incremental === undefined ? {} : { incremental }),
    plan: withoutTutorStages(plan),
  };
  const dir = path.join(record.release_root, ".plans");
  mkdirSync(dir, { recursive: true });
  const planPath = path.join(dir, plan.plan_id + ".json");
  writeFileSync(planPath, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
  return { ...record, build_plan_path: planPath, confirmation_ref: confirmationRef(record) };
}

export function confirmedArgumentBookConfig(planPath: string, confirmedRef: string) {
  const record: ArgumentBookPlan = JSON.parse(readFileSync(planPath, "utf8"));
  if (record.version !== "argument_book_build_plan.v1") throw new Error("expected an argument-book plan");
  const plan = validateBuildPlanV1(record.plan);
  if (confirmationRef(record) !== confirmedRef) throw new Error("the confirmation does not match this plan and generation budget");
  if (sourceFingerprint(record.source_path) !== plan.source_fingerprint) {
    throw new Error("the original manuscript changed after planning; prepare and confirm a fresh plan");
  }
  if (record.incremental) {
    const prevCheck = loadPreviousPublishedRelease(record.incremental.from_release_dir);
    if (
      prevCheck.bookId !== record.incremental.previous_book_id ||
      prevCheck.sourceSha256 !== record.incremental.previous_source_sha256 ||
      prevCheck.assetsFingerprint !== record.incremental.previous_assets_fingerprint
    ) {
      throw new Error("the previous release directory changed after planning; prepare and confirm a fresh plan");
    }
    if (prevCheck.bookId === plan.book_id) {
      throw new Error("incremental updates require a new book_id distinct from the previous release");
    }
  }
  if (plan.recipe_id !== "standard_deep" || plan.content_profile.id !== "technical_learning" ||
      plan.public_stage_closure.join(",") !== "pass1,profile_sidecar,book_structure" || plan.retrieval ||
      plan.reuse.length > 0 || plan.private_artifacts.length > 0) throw new Error("unsupported argument-book plan scope");
  return {
    sourcePath: record.source_path, bookId: plan.book_id, releaseRoot: record.release_root, planId: plan.plan_id,
    ...(record.incremental ? { fromReleaseDir: record.incremental.from_release_dir } : {}),
    budget: {
      maxGenerations: record.max_generations,
      maxEstimatedTokens: plan.budget.max_total_tokens,
      maxWallMs: plan.budget.max_wall_clock_minutes === undefined ? undefined : plan.budget.max_wall_clock_minutes * 60_000,
    },
  };
}
