import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IncrementalProvenanceV1Z,
  loadPreviousPublishedRelease,
} from "../src/argument-book-incremental";
import {
  acceptArgumentBookStructure,
  nextArgumentBookStructure,
  seedArgumentBookStructureFromRelease,
  type ArgumentBookStructureTask,
} from "../src/argument-book-structure";
import type { BookStructureKeyStop, BookStructureSidecar, BookStructureSpineUnit } from "../src/book-structure";
import { loadBookSource } from "../src/book-source";
import { buildProfileMetadata, buildReproducibleProfileArtifactHeader } from "../src/profile-artifact";
import { buildSourceManifest } from "../src/source-manifest";
import { BookStructureSidecarZ } from "../src/zod";

const tempRoots: string[] = [];
afterEach(() => {
  for (const r of tempRoots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function createReleaseOrWorkspace(options: {
  root: string;
  subName: string;
  bookId: string;
  markdown: string;
  bookStructure?: BookStructureSidecar;
  writeEmptyProvenance?: boolean;
}) {
  const { root, subName, bookId, markdown } = options;
  const baseDir = path.join(root, subName);
  const workspaceDir = path.join(baseDir, ".understand-book", bookId);
  mkdirSync(workspaceDir, { recursive: true });
  const sourcePath = path.join(baseDir, `${bookId}.md`);
  writeFileSync(sourcePath, markdown, "utf8");
  const book = loadBookSource(sourcePath);
  writeFileSync(path.join(workspaceDir, "source.txt"), book.source, "utf8");

  const header = buildReproducibleProfileArtifactHeader({
    book_id: bookId,
    content_profile: "technical_learning",
  });
  const put = (file: string, value: unknown) =>
    writeFileSync(path.join(workspaceDir, file), JSON.stringify(value), "utf8");

  put("source_manifest.json", buildSourceManifest({ book_id: bookId, source_path: sourcePath }));
  put("asset_manifest.json", {
    version: "asset_manifest.v1",
    book_id: bookId,
    images: [],
  });
  put("base.json", {
    book_id: bookId,
    lid_nodes: book.lidNodes,
    graph_nodes: [],
    graph_edges: [],
  });
  put("profile_metadata.json", buildProfileMetadata(header));
  put("long_range_candidates.json", { candidates: [] });
  put("discourse_index.json", { header, items: [] });
  put("formula_semantics.json", { header, items: [] });
  put("math_structure.json", { version: "math_structure.v1", header, items: [] });

  if (options.writeEmptyProvenance) {
    put(
      "incremental_provenance.json",
      IncrementalProvenanceV1Z.parse({
        version: "incremental_provenance.v1",
        book_id: bookId,
        source_sha256: "0".repeat(64).replace(/^0+/, () => {
          // compute real sha256
          const { createHash } = require("node:crypto") as typeof import("node:crypto");
          return createHash("sha256").update(book.source, "utf8").digest("hex");
        }),
        pass1_windows: {},
        boundary_pairs: {},
        structure_slices: {},
      }),
    );
  }
  if (options.bookStructure) {
    put("book_structure.json", options.bookStructure);
  }

  return {
    baseDir,
    workspaceDir,
    sourcePath,
    bookId,
    book,
    header,
    input: { workspaceDir, sourcePath, bookId },
  };
}

function respondToStructureTask(task: ArgumentBookStructureTask): unknown {
  const payload = JSON.parse(task.input);
  if (payload.phase === "chapter_batch") {
    return {
      chapters: payload.units.map((u: { unit_lid: string; excerpts: Array<{ lid: string; text: string }> }) => {
        const lid = u.excerpts[0].lid;
        const text = u.excerpts[0].text.slice(0, 180);
        return {
          unit_lid: u.unit_lid,
          role: "method",
          summary: { text, evidence_lids: [lid] },
          key_stops: [{ id: "new_stop", lid, type: "claim", reason: { text, evidence_lids: [lid] } }],
          macro_stop_ids: ["new_stop"],
        };
      }),
    };
  }
  if (payload.phase === "chapter_slice") {
    const lid = payload.excerpts[0].lid;
    const text = payload.excerpts[0].text.slice(0, 180);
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
    const stops = payload.slice_observations
      .flatMap((s: { key_stops: Array<{ id: string; lid: string; type: string; reason: unknown }> }) =>
        s.key_stops.map(k => ({ id: k.id, lid: k.lid, type: k.type, reason: k.reason })),
      )
      .slice(0, 20);
    return {
      chapters: [
        {
          unit_lid: payload.unit_lid,
          role: "foundation",
          summary: firstSlice.summary,
          key_stops: stops,
          macro_stop_ids: stops.slice(0, 4).map((s: { id: string }) => s.id),
        },
      ],
    };
  }
  if (payload.phase === "theme_synthesis") {
    const [c0, c1] = payload.chapters;
    const lid0 = c0.allowed_evidence_lids[0];
    const lid1 = c1.allowed_evidence_lids[0];
    return {
      throughlines: [
        {
          id: "theme-cross",
          name: "跨专题核心机制演进",
          summary: { text: "串联前后两专题的不变量推导与约束条件。", evidence_lids: [lid0, lid1] },
          unit_lids: [c0.unit_lid, c1.unit_lid],
          key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
        },
      ],
      dependencies: [
        {
          unit_lid: c1.unit_lid,
          depends_on: c0.unit_lid,
          prerequisite: { text: c0.source_quotes[0].text.slice(0, 160), evidence_lids: [lid0] },
          application: { text: c1.source_quotes[0].text.slice(0, 160), evidence_lids: [lid1] },
          rationale: "后一专题直接沿用前一专题的基础定义。",
        },
      ],
    };
  }
  if (payload.phase === "theme_cluster_plan") {
    const cFirst = payload.chapters[0];
    const cLast = payload.chapters.at(-1)!;
    return {
      theme_drafts: [
        {
          id: `draft-${payload.cluster_id}`,
          name: "跨全书机制主线",
          question: "各专题如何逐步深化同一表示不变量？",
          unit_lids: payload.chapters.slice(0, 12).map((c: { unit_lid: string }) => c.unit_lid),
          key_stop_ids: [cFirst.key_stops[0].id, cLast.key_stops[0].id],
        },
      ],
    };
  }
  if (payload.phase === "theme_verify") {
    const chosen = payload.chapters.slice(0, 3);
    const evLids = chosen.map((c: { allowed_evidence_lids: string[] }) => c.allowed_evidence_lids[0]);
    const stopIds = chosen
      .map((c: { key_stops: Array<{ id: string }> }) => c.key_stops[0]?.id)
      .filter(Boolean);
    return {
      keep: true,
      throughline: {
        id: payload.candidate_theme.ref,
        name: payload.candidate_theme.name,
        summary: { text: "经核验的跨多专题机制主线。", evidence_lids: evLids },
        unit_lids: chosen.map((c: { unit_lid: string }) => c.unit_lid),
        key_stop_ids: stopIds,
      },
      dependencies: [],
    };
  }
  throw new Error(`Unexpected phase ${String(payload.phase)}`);
}

describe("I3: BookStructure layered reuse & high-density key_stops payload capping", () => {
  it("① & ② reuses 14 of 15 units with 0 Wave 1 tasks for them, caps 280+ legacy stops to <=24 in synthesis/verify packets (<52KB), and preserves all 280+ rebound stops in book_structure.json", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ub-inc-struct-1-"));
    tempRoots.push(root);

    // Build a 15-part anthology matching 34bd0efa's structure (`# 合集` -> `## 第1部分`..`## 第15部分`),
    // where Part 4 has 280 paragraphs & 280 historical key_stops!
    const buildFifteenPartMarkdown = (editPart10: boolean) => {
      const blocks: string[] = ["# 科学空间合集\n\n导言说明整体编排规则。"];
      for (let p = 1; p <= 15; p++) {
        const lines: string[] = [`## 第${p}部分：专题 ${p}`];
        const count = p === 4 ? 280 : 12;
        for (let k = 1; k <= count; k++) {
          const suffix = p === 10 && editPart10 && k === 6 ? "（本段新增流形约束修正推导）" : "";
          lines.push(
            `专题 ${p} 第 ${k} 段详细推导了位置编码、谱范数约束与注意力核函数的收敛边界条件${suffix}。`,
          );
        }
        blocks.push(lines.join("\n\n"));
      }
      return blocks.join("\n\n");
    };

    const v1Md = buildFifteenPartMarkdown(false);
    const v1Setup = createReleaseOrWorkspace({
      root,
      subName: "v1-prep",
      bookId: "anthology-v1",
      markdown: v1Md,
    });

    // Construct a 34bd0efa-isomorphic BookStructureSidecar where every unit has historical stops,
    // and unit #4 (`1.5`) has 280 URL-encoded historical stops + 1 cross-chapter throughline stop at index 199!
    const topUnits = v1Setup.book.lidNodes.filter(n => n.path.length === 2 && n.children.length > 0);
    expect(topUnits).toHaveLength(15);

    const spine: BookStructureSpineUnit[] = [];
    const allStops: BookStructureKeyStop[] = [];
    let specialPriorThroughlineOldStopId = "";

    for (const u of topUnits) {
      const leaves = v1Setup.book.lidNodes.filter(
        n => n.children.length === 0 && n.lid.startsWith(`${u.lid}.`) && n.lid !== u.children[0],
      );
      const unitStops: BookStructureKeyStop[] = leaves.map((leaf, idx) => {
        const id = `unit:${u.lid}:fragment:${String(idx).padStart(4, "0")}#claim%3A${leaf.lid}%3Astop_${idx}`;
        if (u === topUnits[3] && idx === 199) {
          specialPriorThroughlineOldStopId = id;
        }
        return {
          id,
          lid: leaf.lid,
          type: "claim",
          title: `路标 ${u.lid}-${idx}`,
          reason: {
            text: `阐明 ${leaf.lid} 处的局部推导条件与稳定性结论。`,
            evidence_lids: [leaf.lid],
          },
        };
      });
      allStops.push(...unitStops);
      spine.push({
        lid: u.lid,
        role: "foundation",
        summary: {
          text: `总结 ${u.lid} 专题的核心问题与收敛性质。`,
          evidence_lids: [leaves[0].lid],
        },
        key_stop_ids: unitStops.slice(0, 4).map(s => s.id), // 4 macro stops, while unit #4 has 279 total stops!
        depends_on: [],
      });
    }

    const otherLeafStop = allStops.find(s => s.lid.startsWith(`${topUnits[0].lid}.`))!;
    const v1Sidecar: BookStructureSidecar = BookStructureSidecarZ.parse({
      header: v1Setup.header,
      spine,
      key_stops: allStops,
      throughlines: [
        {
          id: "theme:prior-cross-topic",
          name: "既有跨专题主线",
          summary: {
            text: "连接第1部分与第4部分第199处深层路标的既有跨章论证。",
            evidence_lids: [otherLeafStop.lid, allStops.find(s => s.id === specialPriorThroughlineOldStopId)!.lid],
          },
          lids: [topUnits[0].lid, topUnits[3].lid],
          key_stop_ids: [otherLeafStop.id, specialPriorThroughlineOldStopId],
        },
      ],
    });
    writeFileSync(path.join(v1Setup.workspaceDir, "book_structure.json"), JSON.stringify(v1Sidecar));
    const prevRelease = loadPreviousPublishedRelease(v1Setup.workspaceDir);

    // Prepare v2 where ONLY Part 10 is edited (and add a new preamble paragraph so ALL 15 units shift LIDs +1: 1.2..1.16 -> 1.3..1.17!)
    const v2Md = v1Md
      .replace("导言说明整体编排规则。", "导言说明整体编排规则。\n\n新版补充编排修订说明。")
      .replace(
        "专题 10 第 6 段详细推导了位置编码、谱范数约束与注意力核函数的收敛边界条件。",
        "专题 10 第 6 段详细推导了位置编码、谱范数约束与注意力核函数的收敛边界条件（本段新增流形约束修正推导）。",
      );
    const v2Setup = createReleaseOrWorkspace({
      root,
      subName: "v2-work",
      bookId: "anthology-v2",
      markdown: v2Md,
    });

    const seeded = seedArgumentBookStructureFromRelease({
      ...v2Setup.input,
      previousRelease: prevRelease,
    });
    expect(seeded.totalUnitCount).toBe(15);
    expect(seeded.reusedUnitCount).toBe(14); // 14 unchanged units reused, only Part 10 pending!
    expect(seeded.reuseFallbackCounts).toEqual({});

    // Wave 1 MUST issue ONLY 1 chapter_batch task covering ONLY the 1 modified Part 10 unit!
    const wave1 = nextArgumentBookStructure(v2Setup.input);
    expect(wave1.complete).toBe(false);
    expect(wave1.tasks).toHaveLength(1);
    expect(wave1.tasks[0].extractor).toBe("book-structure-chapter-batch");
    expect(wave1.tasks[0].unitLids).toHaveLength(1);
    acceptArgumentBookStructure(v2Setup.input, wave1.tasks[0], respondToStructureTask(wave1.tasks[0]));

    // Wave 2+: Cross-chapter synthesis (or cluster_plan -> theme_verify). Every packet MUST be <= 52,000 bytes
    // and Part 4's delivered key_stops view in synthesis/verify MUST be capped at <= 24 while retaining the prior throughline stop!
    let guard = 0;
    let sawSynthesisOrVerify = false;
    for (;;) {
      guard++;
      expect(guard).toBeLessThan(10);
      const wave = nextArgumentBookStructure(v2Setup.input);
      if (wave.complete) break;
      for (const task of wave.tasks) {
        const bytes = Buffer.byteLength(task.input, "utf8");
        expect(bytes).toBeLessThanOrEqual(52_000);
        const parsed = JSON.parse(task.input);
        if (parsed.phase === "theme_synthesis" || parsed.phase === "theme_verify") {
          sawSynthesisOrVerify = true;
          for (const ch of parsed.chapters) {
            expect(ch.key_stops.length).toBeLessThanOrEqual(24);
          }
          // Part 4 shifted from 1.5 -> 1.6: verify the prior throughline stop #199 was prioritized into the <=24 view!
          const part4Entry = parsed.chapters.find((c: { title: string }) => c.title.includes("第4部分"));
          if (part4Entry) {
            expect(
              part4Entry.key_stops.some((s: { id: string }) => s.id.includes("stop_199")),
            ).toBe(true);
          }
        }
        acceptArgumentBookStructure(v2Setup.input, task, respondToStructureTask(task));
      }
    }
    expect(sawSynthesisOrVerify).toBe(true);

    // Final published book_structure.json MUST retain ALL 280+ rebound stops of Part 4 (and all other unchanged units)!
    const published = BookStructureSidecarZ.parse(
      JSON.parse(readFileSync(path.join(v2Setup.workspaceDir, "book_structure.json"), "utf8")),
    );
    expect(topUnits[3].lid).toBe("1.6");
    expect(published.spine).toHaveLength(15);
    const part4NewLid = published.spine[3].lid;
    expect(part4NewLid).toBe("1.7"); // Shifted from 1.6 -> 1.7!
    const part4PublishedStops = published.key_stops.filter(k => k.lid.startsWith(`${part4NewLid}.`));
    expect(part4PublishedStops.length).toBe(280);
  });

  it("③ reuses unchanged chapter_slice observations from incremental_provenance.json when appending a new article to an oversized chapter", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ub-inc-struct-3-"));
    tempRoots.push(root);

    const longPara =
      "Deterministic ownership verification checks every lifetime constraint, borrow scope, region outlives predicate, and drop order invariant across control-flow merges before accepting the program.";
    const buildOversizedMarkdown = (sectionCount: number) =>
      "# Oversized Topic\n\n" +
      Array.from(
        { length: sectionCount },
        (_, i) =>
          `## Article ${i}\n\n${longPara} Condition ${i} enforces alias exclusivity.\n\n${longPara} Cost ${i} bounds memory traffic.\n`,
      ).join("\n") +
      "\n# Second Topic\n\nStandalone second topic invariant explanation.";

    // 1) Build v2 WITH incremental_provenance.json (runs full slices + reduce + synthesis once, recording structure_slices!)
    const v2Setup = createReleaseOrWorkspace({
      root,
      subName: "v2-sliced",
      bookId: "sliced-v2",
      markdown: buildOversizedMarkdown(130),
      writeEmptyProvenance: true,
    });

    let v2SliceTaskCount = 0;
    for (;;) {
      const wave = nextArgumentBookStructure(v2Setup.input);
      if (wave.complete) break;
      for (const task of wave.tasks) {
        if (task.extractor === "book-structure-chapter-slice") v2SliceTaskCount++;
        acceptArgumentBookStructure(v2Setup.input, task, respondToStructureTask(task));
      }
    }
    expect(v2SliceTaskCount).toBeGreaterThanOrEqual(2);
    expect(existsSync(path.join(v2Setup.workspaceDir, "book_structure.json"))).toBe(true);
    const v2Prov = IncrementalProvenanceV1Z.parse(
      JSON.parse(readFileSync(path.join(v2Setup.workspaceDir, "incremental_provenance.json"), "utf8")),
    );
    expect(Object.keys(v2Prov.structure_slices).length).toBe(v2SliceTaskCount);

    // 2) Now create v3 appending 1 new article (`Article 130`) at the end of `# Oversized Topic`!
    const prevV2 = loadPreviousPublishedRelease(v2Setup.workspaceDir);
    const v3Setup = createReleaseOrWorkspace({
      root,
      subName: "v3-sliced",
      bookId: "sliced-v3",
      markdown: buildOversizedMarkdown(131),
      writeEmptyProvenance: true,
    });

    const seededV3 = seedArgumentBookStructureFromRelease({
      ...v3Setup.input,
      previousRelease: prevV2,
    });
    // `# Second Topic` is reused intact at Layer 1; `# Oversized Topic` is modified, so its prefix slices are reused at Layer 2!
    expect(seededV3.reusedUnitCount).toBe(1);
    expect(seededV3.reusedSliceCount).toBe(v2SliceTaskCount - 1);

    // Wave 1 in v3 MUST issue ONLY the 1 modified tail slice (NOT all v2SliceTaskCount slices, and 0 tasks for `# Second Topic`)!
    const v3Wave1 = nextArgumentBookStructure(v3Setup.input);
    expect(v3Wave1.complete).toBe(false);
    expect(v3Wave1.tasks.map(t => t.extractor)).toEqual(["book-structure-chapter-slice"]);
    acceptArgumentBookStructure(v3Setup.input, v3Wave1.tasks[0], respondToStructureTask(v3Wave1.tasks[0]));

    // Wave 2 in v3 runs 1 chapter_reduce for `# Oversized Topic`
    const v3Wave2 = nextArgumentBookStructure(v3Setup.input);
    expect(v3Wave2.tasks.map(t => t.extractor)).toEqual(["book-structure-chapter-reduce"]);
    acceptArgumentBookStructure(v3Setup.input, v3Wave2.tasks[0], respondToStructureTask(v3Wave2.tasks[0]));

    // Wave 3 in v3 runs cross-chapter synthesis
    const v3Wave3 = nextArgumentBookStructure(v3Setup.input);
    expect(v3Wave3.tasks.map(t => t.extractor)).toEqual(["book-structure-theme-synthesis"]);
    acceptArgumentBookStructure(v3Setup.input, v3Wave3.tasks[0], respondToStructureTask(v3Wave3.tasks[0]));

    expect(nextArgumentBookStructure(v3Setup.input)).toEqual({ complete: true, tasks: [], finalWave: true });
  });
});
