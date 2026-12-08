import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  acceptArgumentBookStructure,
  nextArgumentBookStructure,
  splitArgumentBookStructureTask,
  type ArgumentBookStructureTask,
} from "../src/argument-book-structure";
import { loadBookSource } from "../src/book-source";
import { BookStructureSidecarZ } from "../src/zod";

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
  return { root, workspaceDir, input: { workspaceDir, sourcePath, bookId } };
}

function respondToStructureTask(task: ArgumentBookStructureTask): unknown {
  const payload = JSON.parse(task.input);
  if (payload.phase === "chapter_batch") {
    return {
      chapters: payload.units.map((u: { unit_lid: string; excerpts: Array<{ lid: string; text: string }> }) => {
        const lid = u.excerpts[0].lid;
        const text = u.excerpts[0].text.slice(0, 200);
        return {
          unit_lid: u.unit_lid,
          role: "foundation",
          summary: { text, evidence_lids: [lid] },
          key_stops: [{ id: "s1", lid, type: "claim", reason: { text, evidence_lids: [lid] } }],
          macro_stop_ids: ["s1"],
        };
      }),
    };
  }
  if (payload.phase === "chapter_slice") {
    const lid = payload.excerpts[0].lid;
    const text = payload.excerpts[0].text.slice(0, 200);
    return {
      unit_lid: payload.unit_lid,
      slice_index: payload.slice_index,
      role_hint: "foundation",
      summary: { text, evidence_lids: [lid] },
      key_stops: [{ id: `sl${payload.slice_index}`, lid, type: "claim", reason: { text, evidence_lids: [lid] } }],
    };
  }
  if (payload.phase === "chapter_reduce") {
    const firstSlice = payload.slice_observations[0];
    const stops = payload.slice_observations.flatMap((s: { key_stops: Array<{ id: string; lid: string; type: string; reason: unknown }> }) =>
      s.key_stops.map(k => ({ id: k.id, lid: k.lid, type: k.type, reason: k.reason })),
    ).slice(0, 16);
    return {
      chapters: [{
        unit_lid: payload.unit_lid,
        role: "foundation",
        summary: firstSlice.summary,
        key_stops: stops,
        macro_stop_ids: stops.slice(0, 4).map((s: { id: string }) => s.id),
      }],
    };
  }
  if (payload.phase === "theme_synthesis") {
    const [c0, c1] = payload.chapters;
    const lid0 = c0.allowed_evidence_lids[0];
    const lid1 = c1.allowed_evidence_lids[0];
    const quote0 = c0.source_quotes[0].text.slice(0, 200);
    const quote1 = c1.source_quotes[0].text.slice(0, 200);
    return {
      throughlines: [{
        id: "theme-ownership",
        name: "Ownership transfer conditions",
        summary: { text: "Connects foundational ownership rules to transfer cost constraints.", evidence_lids: [lid0, lid1] },
        unit_lids: [c0.unit_lid, c1.unit_lid],
        key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
      }],
      dependencies: [{
        unit_lid: c1.unit_lid,
        depends_on: c0.unit_lid,
        prerequisite: { text: quote0, evidence_lids: [lid0] },
        application: { text: quote1, evidence_lids: [lid1] },
        rationale: "Chapter 2 applies Chapter 1's ownership condition.",
      }],
    };
  }
  if (payload.phase === "theme_cluster_plan") {
    const [c0, c1] = payload.chapters;
    return {
      theme_drafts: [{
        id: `draft-${payload.cluster_id}`,
        name: "Cross-chapter mechanism",
        question: "How do mechanism constraints propagate?",
        unit_lids: [c0.unit_lid, c1.unit_lid],
        key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
      }],
    };
  }
  if (payload.phase === "theme_verify") {
    const [c0, c1] = payload.chapters;
    const lid0 = c0.allowed_evidence_lids[0];
    const lid1 = c1.allowed_evidence_lids[0];
    return {
      keep: true,
      throughline: {
        id: payload.candidate_theme.ref,
        name: payload.candidate_theme.name,
        summary: { text: "Verified cross-chapter mechanism progression.", evidence_lids: [lid0, lid1] },
        unit_lids: [c0.unit_lid, c1.unit_lid],
        key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
      },
      dependencies: [{
        unit_lid: c1.unit_lid,
        depends_on: c0.unit_lid,
        prerequisite: { text: c0.source_quotes[0].text.slice(0, 200), evidence_lids: [lid0] },
        application: { text: c1.source_quotes[0].text.slice(0, 200), evidence_lids: [lid1] },
        rationale: "Applies earlier chapter definition.",
      }],
    };
  }
  throw new Error(`Unexpected phase: ${String(payload.phase)}`);
}

it("completes a 2-chapter technical BookStructure in 2 waves (2 tasks) while gating both ends of prerequisites", () => {
  const source = [1, 2].map(i => `# Chapter ${i}\n\nOwnership mechanism ${i} has explicit conditions.\n\nTransfer mechanism ${i} has a separate cost.\n`).join("\n");
  const { root, workspaceDir, input } = freshBook(source);
  const file = path.join(workspaceDir, "book_structure.json");

  // Wave 1: single batched chapter packet covering both short chapters
  const wave1 = nextArgumentBookStructure(input);
  expect(wave1.complete).toBe(false);
  expect(wave1.tasks).toHaveLength(1);
  expect(wave1.tasks[0].extractor).toBe("book-structure-chapter-batch");
  expect(() => acceptArgumentBookStructure(input, wave1.tasks[0], { chapters: [] })).toThrow();
  acceptArgumentBookStructure(input, wave1.tasks[0], respondToStructureTask(wave1.tasks[0]));
  expect(existsSync(file)).toBe(false);

  // Wave 2: single cross-chapter synthesis & verification packet
  const wave2 = nextArgumentBookStructure(input);
  expect(wave2.complete).toBe(false);
  expect(wave2.finalWave).toBe(true);
  expect(wave2.tasks).toHaveLength(1);
  expect(wave2.tasks[0].extractor).toBe("book-structure-theme-synthesis");

  const validSynthesis = respondToStructureTask(wave2.tasks[0]) as {
    throughlines: unknown[];
    dependencies: Array<{ unit_lid: string; depends_on: string; prerequisite: unknown; application: unknown; rationale: string }>;
  };
  // Reject lazy copy-paste where application copies prerequisite
  const copiedEndpoint = structuredClone(validSynthesis);
  copiedEndpoint.dependencies[0].application = copiedEndpoint.dependencies[0].prerequisite;
  expect(() => acceptArgumentBookStructure(input, wave2.tasks[0], copiedEndpoint)).toThrow(/distinguish prerequisite and application/);

  // Reject dependency cycle
  const cyclic = structuredClone(validSynthesis);
  cyclic.dependencies.push({
    unit_lid: cyclic.dependencies[0].depends_on,
    depends_on: cyclic.dependencies[0].unit_lid,
    prerequisite: cyclic.dependencies[0].application,
    application: cyclic.dependencies[0].prerequisite,
    rationale: "Reverse cycle.",
  });
  expect(() => acceptArgumentBookStructure(input, wave2.tasks[0], cyclic)).toThrow(/cycle/);

  acceptArgumentBookStructure(input, wave2.tasks[0], validSynthesis);

  // Finalization
  const done = nextArgumentBookStructure(input);
  expect(done).toEqual({ complete: true, tasks: [], finalWave: true });

  const sidecar = BookStructureSidecarZ.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(sidecar.spine).toHaveLength(2);
  expect(sidecar.throughlines).toHaveLength(1);
  expect(sidecar.spine[1].depends_on).toContain(sidecar.spine[0].lid);
  expect(existsSync(path.join(workspaceDir, ".build"))).toBe(false);
  const report = JSON.parse(readFileSync(path.join(root, "book-structure-build", "automatic-build", "v2", "quality", "book_structure.json"), "utf8"));
  expect(report).toMatchObject({ gate_status: "passed", book_structure_leaf_coverage: { chapters: 2, gaps: 0, overlaps: 0 } });
  expect(nextArgumentBookStructure(input)).toEqual({ complete: true, tasks: [], finalWave: true });
});

it("slices oversized chapters into bounded parallel slice observations followed by one chapter reduction", () => {
  const longParagraph = "Deterministic ownership verification checks every lifetime constraint, borrow scope, region outlives predicate, and drop order invariant across control-flow merges before accepting the program.";
  const source = "# Ownership\n\n" + Array.from({ length: 120 }, (_, i) =>
    `## Condition ${i}\n\n${longParagraph} Restriction ${i} governs mutable alias exclusivity.\n\n${longParagraph} Transfer incurs cost ${i}.\n`).join("\n") + "\n# Appendix\n\nAdditional rules.";
  const { input } = freshBook(source);

  const wave1 = nextArgumentBookStructure(input);
  expect(wave1.complete).toBe(false);
  const sliceTasks = wave1.tasks.filter(t => t.extractor === "book-structure-chapter-slice");
  expect(sliceTasks.length).toBeGreaterThanOrEqual(2);
  for (const task of wave1.tasks) {
    acceptArgumentBookStructure(input, task, respondToStructureTask(task));
  }

  const wave2 = nextArgumentBookStructure(input);
  expect(wave2.complete).toBe(false);
  expect(wave2.tasks.some(t => t.extractor === "book-structure-chapter-reduce")).toBe(true);
  for (const task of wave2.tasks) {
    acceptArgumentBookStructure(input, task, respondToStructureTask(task));
  }

  const wave3 = nextArgumentBookStructure(input);
  expect(wave3.tasks.map(t => t.extractor)).toEqual(["book-structure-theme-synthesis"]);
});

it("preserves accepted progress across workspace relocation (argument-book resume) and shrinks partial chapter batches", () => {
  const source = [1, 2, 3].map(i => `# Chapter ${i}\n\nMechanism ${i} defines explicit boundary conditions.\n\nCost ${i} constrains execution.\n`).join("\n");
  const prior = freshBook(source);
  const batch = nextArgumentBookStructure(prior.input);
  expect(batch.tasks).toHaveLength(1);
  const fullResp = respondToStructureTask(batch.tasks[0]) as { chapters: Array<{ unit_lid: string; summary: { text: string; evidence_lids: string[] } }> };

  // Corrupt only the 3rd chapter's citation: chapters 1 and 2 must be durably rescued
  const partialBad = structuredClone(fullResp);
  partialBad.chapters[2].summary.evidence_lids = ["999.999"];
  expect(() => acceptArgumentBookStructure(prior.input, batch.tasks[0], partialBad)).toThrow();

  const shrunk = splitArgumentBookStructureTask(prior.input, batch.tasks[0], false);
  expect(shrunk).toHaveLength(1);
  expect(shrunk[0].unitLids).toEqual([fullResp.chapters[2].unit_lid]);
  acceptArgumentBookStructure(prior.input, shrunk[0], respondToStructureTask(shrunk[0]));

  const priorWave2 = nextArgumentBookStructure(prior.input);
  expect(priorWave2.tasks.map(t => t.id)).toEqual(["structure:themes:synthesis"]);

  // Simulate argument-book resume: copy prior workspace into a new runRoot directory
  const resumedRoot = mkdtempSync(path.join(tmpdir(), "ub-argument-structure-resumed-"));
  onTestFinished(() => rmSync(resumedRoot, { recursive: true, force: true }));
  const resumedWorkspaceDir = path.join(resumedRoot, ".understand-book", "ownership");
  mkdirSync(path.dirname(resumedWorkspaceDir), { recursive: true });
  cpSync(prior.workspaceDir, resumedWorkspaceDir, { recursive: true });
  rmSync(path.join(resumedWorkspaceDir, ".build", "argument-structure-wave"), { recursive: true, force: true });

  const resumedInput = { workspaceDir: resumedWorkspaceDir, sourcePath: prior.input.sourcePath, bookId: "ownership" };
  const resumedBatch = nextArgumentBookStructure(resumedInput);
  expect(resumedBatch.tasks.map(t => t.id)).toEqual(priorWave2.tasks.map(t => t.id));
});

it("scales a 50-chapter anthology in 3 bounded waves (chapter_batch -> theme_cluster_plan -> theme_verify)", () => {
  const source = Array.from({ length: 50 }, (_, i) =>
    `# Article ${i + 1}\n\nPositional encoding mechanism ${i + 1} preserves relative token distance.\n\nExtrapolation bound ${i + 1} limits high-frequency drift.\n`,
  ).join("\n");
  const { workspaceDir, input } = freshBook(source);

  const wave1 = nextArgumentBookStructure(input);
  expect(wave1.tasks.every(t => t.extractor === "book-structure-chapter-batch")).toBe(true);
  expect(wave1.tasks.length).toBeLessThanOrEqual(12);
  for (const t of wave1.tasks) acceptArgumentBookStructure(input, t, respondToStructureTask(t));

  const wave2a = nextArgumentBookStructure(input);
  expect(wave2a.tasks.every(t => t.extractor === "book-structure-theme-cluster-plan")).toBe(true);
  expect(wave2a.tasks.length).toBeLessThanOrEqual(6);
  for (const t of wave2a.tasks) acceptArgumentBookStructure(input, t, respondToStructureTask(t));

  const wave2b = nextArgumentBookStructure(input);
  expect(wave2b.finalWave).toBe(true);
  expect(wave2b.tasks.every(t => t.extractor === "book-structure-theme-verify")).toBe(true);
  expect(wave2b.tasks.length).toBeLessThanOrEqual(16);
  for (const t of wave2b.tasks) acceptArgumentBookStructure(input, t, respondToStructureTask(t));

  expect(nextArgumentBookStructure(input).complete).toBe(true);
  const sidecar = BookStructureSidecarZ.parse(JSON.parse(readFileSync(path.join(workspaceDir, "book_structure.json"), "utf8")));
  expect(sidecar.spine).toHaveLength(50);
  expect(sidecar.throughlines.length).toBeGreaterThanOrEqual(1);
});
