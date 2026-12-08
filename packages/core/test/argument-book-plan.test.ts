import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { standardBookPlan } from "../../../skills/build/argument-book-cli";
import { confirmedArgumentBookConfig } from "../../../skills/build/standard-book-plan";
import { validateArgumentCandidates } from "../src/argument-book-candidates";
import { planArgumentBook } from "../src/argument-book-packets";
import {
  materializeArgumentBook,
  prepareArgumentBookSource,
  publishArgumentBook,
} from "../src/argument-book-publication";

const cleanupRoots: string[] = [];
afterEach(() => {
  for (const r of cleanupRoots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function manuscript() {
  const root = mkdtempSync(path.join(tmpdir(), "argument-plan-"));
  cleanupRoots.push(root);
  const file = path.join(root, "guide.md");
  writeFileSync(file, "# Guide\n\nThe original text.\n");
  return { root, file, args: [file, "--root", root] };
}

function buildMiniPublishedRelease(root: string, bookId: string, mdText: string): string {
  const srcFile = path.join(root, `${bookId}-src.md`);
  writeFileSync(srcFile, mdText, "utf8");
  const workDir = path.join(root, `work-${bookId}`);
  const relRoot = path.join(root, `rel-${bookId}`);
  const book = prepareArgumentBookSource({ workspaceDir: workDir, sourcePath: srcFile, bookId });
  const plan = planArgumentBook(book);
  const targets = plan.packets.flatMap(p => p.targets);
  const validated = validateArgumentCandidates({
    targets,
    source: book.source,
    lidNodes: book.lidNodes,
    response: {
      items: targets.map(t => {
        if (t.kind === "pass1") {
          return {
            id: t.id,
            candidate: {
              nodes: [{ id: "concept:guide", type: "concept", name: "Guide", occurrences: [t.visibleLids[0]], source_lid: null }],
              edges: [],
            },
          };
        }
        if (t.kind === "discourse") {
          return {
            id: t.id,
            candidate: {
              discourse_items: t.sidecar.discourse_lids.map(lid => ({ lid, mode: "informative", relations: [] })),
            },
          };
        }
        return {
          id: t.id,
          candidate: {
            formula_semantics: t.sidecar.formula_lids.map(lid => ({
              formula_lid: lid,
              composition: { source_lid: lid, terms: ["x"], meaning: "Identity relation.", evidence_lids: [lid] },
            })),
          },
        };
      }),
    },
  });
  const accepted = new Map(validated.accepted.map(a => [a.id, a]));
  materializeArgumentBook({ workspaceDir: workDir, bookId, book, plan, accepted });
  const { header } = JSON.parse(readFileSync(path.join(workDir, "profile_metadata.json"), "utf8"));
  const chapters = book.lidNodes.filter(n => n.kind === "chapter");
  writeFileSync(
    path.join(workDir, "book_structure.json"),
    JSON.stringify({
      header,
      throughlines: [],
      key_stops: [],
      spine: chapters.map(ch => {
        const leaf = book.lidNodes.find(n => !n.children.length && n.lid.startsWith(`${ch.lid}.`))!;
        return {
          lid: ch.lid,
          role: "foundation",
          summary: { text: "Chapter summary.", evidence_lids: [leaf.lid] },
          key_stop_ids: [],
          depends_on: [],
        };
      }),
    }),
  );
  return publishArgumentBook({ workspaceDir: workDir, releaseRoot: relRoot, bookId });
}

describe("Codex standard manuscript planning", () => {
  it("uses original bytes, starts the full scope anew and binds the confirmed budget", () => {
    const { root, file, args } = manuscript();
    const prior = path.join(root, ".understand-book", "guide");
    mkdirSync(prior, { recursive: true });
    writeFileSync(path.join(prior, "base.json"), "old incomplete graph");
    const first = standardBookPlan([...args, "--max-generations", "4", "--max-wall-clock-minutes", "1.5",
      "--max-estimated-total-tokens", "2000"])!;
    const second = standardBookPlan(args)!;
    if ("status" in first || "status" in second) throw new Error("expected fresh build plans");
    expect(first.version).toBe("argument_book_build_plan.v1");
    expect(first.plan.public_stage_closure).toEqual(["pass1", "profile_sidecar", "book_structure"]);
    expect(first.plan.reuse).toEqual([]);
    expect(first.plan.plan_id).not.toBe(second.plan.plan_id);
    expect(confirmedArgumentBookConfig(first.build_plan_path, first.confirmation_ref)).toMatchObject({
      sourcePath: file, releaseRoot: path.join(root, "book-releases", "guide"),
      budget: { maxGenerations: 4, maxEstimatedTokens: 2000, maxWallMs: 90000 },
    });
    expect(() => confirmedArgumentBookConfig(first.build_plan_path, second.confirmation_ref)).toThrow(/confirmation/);
    const saved = JSON.parse(readFileSync(first.build_plan_path, "utf8"));
    writeFileSync(first.build_plan_path, JSON.stringify({ ...saved, max_generations: 400 }));
    expect(() => confirmedArgumentBookConfig(first.build_plan_path, first.confirmation_ref)).toThrow(/generation budget/);
    writeFileSync(first.build_plan_path, JSON.stringify(saved));
    writeFileSync(file, "# Guide\n\nAn updated original.\n");
    expect(() => confirmedArgumentBookConfig(first.build_plan_path, first.confirmation_ref)).toThrow(/changed/);
    expect(readFileSync(path.join(prior, "base.json"), "utf8")).toBe("old incomplete graph");
  });

  it("preserves extra stages, workspace inputs and calibrated paper routing", () => {
    const { root, file, args } = manuscript();
    for (const extra of [["--pass2", "enabled"], ["--course"], ["--tutor"]]) {
      expect(standardBookPlan([...args, ...extra])).toBeUndefined();
    }
    expect(standardBookPlan([root])).toBeUndefined();
    const input = path.join(root, ".understand-book", "calibrated", ".build", "input");
    mkdirSync(input, { recursive: true });
    writeFileSync(path.join(input, "manifest.json"), JSON.stringify({
      profile_id: "paper", inputs: { paper_md: { original_path: file } },
    }));
    expect(standardBookPlan(args)).toBeUndefined();
    expect(standardBookPlan([...args, "--book-id", "calibrated"])).toBeUndefined();
  });

  it("supports --from-release zero-change short-circuit, enforces a new --book-id on edits, and binds confirmation to previous_source_sha256", () => {
    const { root } = manuscript();
    const v1Text = "# Chapter 1\n\nFoundational invariant statement.\n\n# Chapter 2\n\nSecondary invariance proof.\n";
    const v1ReleaseDir = buildMiniPublishedRelease(root, "guide", v1Text);

    const nextFile = path.join(root, "guide.md");
    writeFileSync(nextFile, v1Text, "utf8");

    // 1. Zero-change short-circuit
    const unchangedPlan = standardBookPlan([nextFile, "--root", root, "--from-release", v1ReleaseDir, "--book-id", "guide-v2"])!;
    expect(unchangedPlan).toMatchObject({
      version: "argument_book_build_plan.v1",
      status: "no_change",
      previous_book_id: "guide",
      previous_release_dir: v1ReleaseDir,
    });

    // 2. Modified manuscript with SAME book-id is rejected immediately
    const v2Text = "# Chapter 0\n\nInserted preface chapter.\n\n" + v1Text;
    writeFileSync(nextFile, v2Text, "utf8");
    expect(() =>
      standardBookPlan([nextFile, "--root", root, "--from-release", v1ReleaseDir, "--book-id", "guide"]),
    ).toThrow(/new --book-id/i);

    // 3. Modified manuscript with NEW book-id produces deterministic incremental reuse summary
    const incPlan = standardBookPlan([
      nextFile,
      "--root",
      root,
      "--from-release",
      v1ReleaseDir,
      "--book-id",
      "guide-v2",
    ])!;
    if ("status" in incPlan) throw new Error("expected actionable incremental plan");
    expect(incPlan.incremental).toMatchObject({
      previous_book_id: "guide",
      from_release_dir: v1ReleaseDir,
      total_local_packets: 3,
      remaining_local_packets: 1,
      total_structure_units: 3,
      reusable_structure_units: 2,
    });
    expect(incPlan.confirmation_ref).toContain("/from-");

    const confirmed = confirmedArgumentBookConfig(incPlan.build_plan_path, incPlan.confirmation_ref);
    expect(confirmed).toMatchObject({
      bookId: "guide-v2",
      fromReleaseDir: v1ReleaseDir,
    });

    // 4. Tampering with previous release source after planning invalidates confirmation
    writeFileSync(path.join(v1ReleaseDir, "source.txt"), v1Text + "\nmutated", "utf8");
    expect(() => confirmedArgumentBookConfig(incPlan.build_plan_path, incPlan.confirmation_ref)).toThrow(
      /previous release directory changed/i,
    );
  });
});
