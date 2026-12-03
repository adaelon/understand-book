import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deriveBookId } from "../../packages/core/src/book-id";
import { compileBuildMode } from "../../packages/core/src/build-capability";
import { attachBuildPlanDigest, validateBuildPlanV1, type BuildPlanV1 } from "../../packages/core/src/build-intent";
import { paperWorkspaceCandidates } from "../../packages/core/src/build-orchestrator";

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

interface ArgumentBookPlan {
  version: "argument_book_build_plan.v1";
  source_path: string;
  release_root: string;
  max_generations?: number;
  plan: BuildPlanV1;
}

function confirmationRef(record: ArgumentBookPlan): string {
  const { plan_id, book_id, plan_digest } = record.plan;
  return `${plan_id}/${book_id}/${plan_digest}/generations-${record.max_generations ?? "unlimited"}`;
}

export function prepareArgumentBookPlan(sourcePath: string, root: string, options: {
  bookId?: string;
  budget: BuildPlanV1["budget"];
  maxGenerations?: number;
}) {
  const file = path.resolve(root, sourcePath);
  const bookId = deriveBookId(file, options.bookId);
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
  if (plan.recipe_id !== "standard_deep" || plan.content_profile.id !== "technical_learning" ||
      plan.public_stage_closure.join(",") !== "pass1,profile_sidecar,book_structure" || plan.retrieval ||
      plan.reuse.length > 0 || plan.private_artifacts.length > 0) throw new Error("unsupported argument-book plan scope");
  return {
    sourcePath: record.source_path, bookId: plan.book_id, releaseRoot: record.release_root, planId: plan.plan_id,
    budget: {
      maxGenerations: record.max_generations,
      maxEstimatedTokens: plan.budget.max_total_tokens,
      maxWallMs: plan.budget.max_wall_clock_minutes === undefined ? undefined : plan.budget.max_wall_clock_minutes * 60_000,
    },
  };
}
