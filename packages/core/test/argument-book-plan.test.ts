import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { standardBookPlan } from "../../../skills/build/argument-book-cli";
import { confirmedArgumentBookConfig } from "../../../skills/build/standard-book-plan";

function manuscript() {
  const root = mkdtempSync(path.join(tmpdir(), "argument-plan-"));
  const file = path.join(root, "guide.md");
  writeFileSync(file, "# Guide\n\nThe original text.\n");
  return { root, file, args: [file, "--root", root] };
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
});
