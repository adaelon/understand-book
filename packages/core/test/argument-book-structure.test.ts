import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { acceptArgumentBookStructure, nextArgumentBookStructure } from "../src/argument-book-structure";
import { loadBookSource } from "../src/book-source";
import { buildAutomaticBuildSnapshot, resolveAutomaticBuildTarget } from "../src/build-orchestrator";
import { readStructureThemeSession } from "../src/book-structure-theme-session";
import { BookStructureSidecarZ } from "../src/zod";
import { structureProductionResponse } from "./helpers/book-structure-production";

function freshBook(source: string) {
  const root = mkdtempSync(path.join(tmpdir(), "ub-argument-structure-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bookId = "ownership";
  const workspaceDir = path.join(root, ".understand-book", bookId);
  mkdirSync(workspaceDir, { recursive: true });
  const sourcePath = path.join(root, "ownership.md");
  writeFileSync(sourcePath, source);
  writeFileSync(path.join(workspaceDir, "source.txt"), source);
  const put = (file: string, value: unknown) => writeFileSync(path.join(workspaceDir, file), JSON.stringify(value));
  const header = { book_id: bookId, profile_id: "technical_learning" };
  put("base.json", { book_id: bookId, lid_nodes: loadBookSource(sourcePath).lidNodes, graph_nodes: [], graph_edges: [] });
  put("source_manifest.json", { book_id: bookId, canonical_source: { kind: "markdown", path: sourcePath, truth_file: "source.txt" } });
  put("profile_metadata.json", { header });
  put("discourse_index.json", { header, items: [] });
  put("formula_semantics.json", { header, items: [] });
  const target = resolveAutomaticBuildTarget(workspaceDir, root);
  return { root, workspaceDir, target, input: { workspaceDir, sourcePath, bookId } };
}

it("gates full technical BookStructure from new local results, including both ends of a cross-chapter prerequisite", () => {
  const source = [1, 2].map(i => `# Chapter ${i}\n\nOwnership mechanism ${i} has explicit conditions.\n\nTransfer mechanism ${i} has a separate cost.\n`).join("\n");
  const { root, workspaceDir, target, input } = freshBook(source);
  const file = path.join(workspaceDir, "book_structure.json");
  const seen = new Set<string>();
  let themeActions = 0;
  for (let round = 0; round < 24; round++) {
    const result = nextArgumentBookStructure(input);
    if (result.complete) break;
    expect(existsSync(file)).toBe(false);
    const stage = buildAutomaticBuildSnapshot(target, { stage: "book_structure" }).stages[0];
    for (const item of result.tasks.reverse()) {
      expect(seen.has(item.id)).toBe(false);
      seen.add(item.id);
      const generation = stage.generation_tasks![stage.pending_tasks[item.slot]];
      if (generation.kind !== "book_structure") throw Error("expected technical structure");
      const task = generation.task;
      const responseTask = task.output_role === "organization_theme"
        ? { ...task, input: readStructureThemeSession(target, task).packet } : task;
      if (task.output_role === "organization_theme") themeActions++;
      const candidate = structureProductionResponse(responseTask);
      if (!round) expect(() => acceptArgumentBookStructure(input, item, { chapters: [], themes: [] })).toThrow();
      if (responseTask.input && "phase" in responseTask.input && responseTask.input.phase === "theme") {
        const action = candidate as { kind: string; result?: { dependencies: Array<{ prerequisite: unknown; application: unknown }> } };
        if (action.kind === "resolve") {
          const invalid = structuredClone(action);
          invalid.result!.dependencies[0].application = invalid.result!.dependencies[0].prerequisite;
          expect(() => acceptArgumentBookStructure(input, item, invalid)).toThrow();
        }
      }
      acceptArgumentBookStructure(input, item, candidate);
    }
  }
  const sidecar = BookStructureSidecarZ.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(sidecar.spine).toHaveLength(2);
  expect(sidecar.throughlines).toHaveLength(1);
  expect(sidecar.spine[1].depends_on).toContain(sidecar.spine[0].lid);
  expect(themeActions).toBe(3);
  expect(existsSync(path.join(workspaceDir, ".build"))).toBe(false);
  const report = JSON.parse(readFileSync(path.join(root, "book-structure-build", "automatic-build", "v2", "quality", "book_structure.json"), "utf8"));
  expect(report).toMatchObject({ gate_status: "passed", book_structure_leaf_coverage: { chapters: 2, gaps: 0, overlaps: 0 } });
  expect(nextArgumentBookStructure(input)).toEqual({ complete: true, tasks: [] });
});

it("dispatches the bounded selection contract when a chapter's independently accepted references exceed one answer", () => {
  const source = "# Ownership\n\n" + Array.from({ length: 24 }, (_, i) =>
    `## Condition ${i}\n\nOwnership has explicit transfer conditions under restriction ${i}.\n\nTransfer incurs an additional cost ${i}.\n`).join("\n") + "\n# Appendix\n\nAdditional rules.";
  const { target, input } = freshBook(source);
  for (let round = 0; round < 4; round++) {
    const batch = nextArgumentBookStructure(input);
      if (batch.tasks.some(t => t.extractor === "book-structure-chapter-selection")) {
      const parts = batch.tasks.find(t => t.extractor === "book-structure-chapter-selection")!;
      expect(parts.prompt).toContain("select_stops");
      expect(JSON.parse(parts.input).input.selection_submission.continuation.from_action_ordinal).toBe(0);
      expect(existsSync(path.join(input.workspaceDir, ".build", "automatic-build", "v4", "book-structure-inputs.json"))).toBe(true);
      return;
    }
    const stage = buildAutomaticBuildSnapshot(target, { stage: "book_structure" }).stages[0];
    for (const item of batch.tasks) {
      const generation = stage.generation_tasks![stage.pending_tasks[item.slot]];
      if (generation.kind !== "book_structure") throw Error("expected technical structure");
      const candidate = structureProductionResponse(generation.task);
      if (generation.task.output_role === "unit_observation") {
        const stops = (candidate as {candidate_key_stops: {id: string}[]}).candidate_key_stops;
        const examples = [...stops];
        for (let j = 0; j < 6 && examples.length; j++) {
          stops.push({ ...examples[j % examples.length], id: `variant-${j}-${"grounded-condition".repeat(8)}` });
        }
      }
      acceptArgumentBookStructure(input, item, candidate);
    }
  }
  throw Error("large chapter never received bounded selection");
});

it("relocates copied book-structure-inputs.json to the resumed workspace without invalidating accepted progress", () => {
  const source = [1, 2].map(i => `# Chapter ${i}\n\nMechanism ${i} defines explicit boundary conditions.\n\nCost ${i} constrains execution.\n`).join("\n");
  const prior = freshBook(source);
  // Run outline + discovery waves in prior workspace until book-structure-inputs.json is written with outline
  for (let round = 0; round < 3; round++) {
    const batch = nextArgumentBookStructure(prior.input);
    const stage = buildAutomaticBuildSnapshot(prior.target, { stage: "book_structure" }).stages[0];
    for (const item of batch.tasks) {
      const generation = stage.generation_tasks![stage.pending_tasks[item.slot]];
      if (generation.kind !== "book_structure") throw Error("expected technical structure");
      acceptArgumentBookStructure(prior.input, item, structureProductionResponse(generation.task));
    }
  }
  // Trigger preparation with accepted outline in prior workspace
  const priorNext = nextArgumentBookStructure(prior.input);
  expect(priorNext.complete).toBe(false);
  const priorPreparedPath = path.join(prior.workspaceDir, ".build", "automatic-build", "v4", "book-structure-inputs.json");
  const priorSaved = JSON.parse(readFileSync(priorPreparedPath, "utf8"));
  expect(path.resolve(priorSaved.context.target_ref.workspace_dir)).toBe(path.resolve(prior.workspaceDir));

  // Simulate argument-book resume: copy prior workspace into a new runRoot directory
  const resumedRoot = mkdtempSync(path.join(tmpdir(), "ub-argument-structure-resumed-"));
  onTestFinished(() => rmSync(resumedRoot, { recursive: true, force: true }));
  const resumedWorkspaceDir = path.join(resumedRoot, ".understand-book", "ownership");
  mkdirSync(path.dirname(resumedWorkspaceDir), { recursive: true });
  cpSync(prior.workspaceDir, resumedWorkspaceDir, { recursive: true });
  rmSync(path.join(resumedWorkspaceDir, ".build", "argument-structure-wave"), { recursive: true, force: true });

  const resumedInput = { workspaceDir: resumedWorkspaceDir, sourcePath: prior.input.sourcePath, bookId: "ownership" };
  const resumedBatch = nextArgumentBookStructure(resumedInput);
  expect(resumedBatch.tasks.map(t => t.id)).toEqual(priorNext.tasks.map(t => t.id));

  const resumedPreparedPath = path.join(resumedWorkspaceDir, ".build", "automatic-build", "v4", "book-structure-inputs.json");
  const resumedSaved = JSON.parse(readFileSync(resumedPreparedPath, "utf8"));
  expect(path.resolve(resumedSaved.context.target_ref.workspace_dir)).toBe(path.resolve(resumedWorkspaceDir));
  for (const unit of Object.values(resumedSaved.units) as Array<{ route: { work_units: Array<{ descriptor: { target: { workspace_dir: string } } }> } }>) {
    for (const workUnit of unit.route.work_units) {
      expect(path.resolve(workUnit.descriptor.target.workspace_dir)).toBe(path.resolve(resumedWorkspaceDir));
    }
  }
});
