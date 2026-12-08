import { describe, expect, it } from "vitest";
import {
  diffArgumentBookSources,
  extractUnchangedLidMap,
  LidMigrationMapV1Z,
} from "../src/argument-book-diff";
import {
  disambiguateClaimIdCollisions,
  rebindBookStructureUnit,
  rebindDiscourseItem,
  rebindEmbeddedLidTokens,
  rebindFormulaSemantics,
  rebindKeyStopId,
  rebindMathStructureCandidate,
  rebindWindowPass1Graph,
} from "../src/argument-book-rebind";
import { loadBookSource } from "../src/book-source";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

function parseMarkdownBook(markdown: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "ub-diff-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "book.md");
  writeFileSync(file, markdown, "utf8");
  return loadBookSource(file);
}

function buildAnthologyArticle(id: number, title: string, formulaBody = `x_${id} + y_${id} = z_${id}`): string {
  return [
    `### ${title}`,
    "",
    `> 作者：苏剑林 · 发表于 2026-01-${String((id % 28) + 1).padStart(2, "0")} · [原文](https://spaces.ac.cn/archives/${id})`,
    "",
    `本文讨论第 ${id} 个专题的核心推导与位置编码不变量。`,
    "",
    `$$ ${formulaBody} $$`,
    "",
    `实验表明方法 ${id} 在长上下文基准上保持稳定收敛。`,
  ].join("\n");
}

describe("I1: diffArgumentBookSources two-level deterministic alignment", () => {
  it("① shifts 300+ trailing articles cleanly as unchanged when inserting 1 new article in the middle of Part 3", () => {
    const partsBefore: string[] = [
      "# 科学空间：大模型文章合集",
      "",
      "原文作者：苏剑林 · 来源：[科学空间](https://spaces.ac.cn/)",
      "",
      "## 怎么读这份合集",
      "",
      "先建立主干再深入专题。",
    ];
    const partsAfter = [...partsBefore];

    let articleId = 1000;
    for (let part = 1; part <= 6; part++) {
      const partHeader = `\n## 第${part}部分：专题分部 ${part}\n\n> 阅读提示：第 ${part} 部分导引。`;
      const oldArticles: string[] = [];
      const newArticles: string[] = [];
      const count = part >= 3 ? 80 : 20; // 40 before + 320 from Part 3..6 = 360 articles total
      for (let idx = 0; idx < count; idx++) {
        articleId++;
        const art = buildAnthologyArticle(articleId, `文章 ${articleId}：机制分析`);
        oldArticles.push(art);
        newArticles.push(art);
        if (part === 3 && idx === 10) {
          newArticles.push(buildAnthologyArticle(9999, "新增连载：流形约束超连接 mHC"));
        }
      }
      partsBefore.push(partHeader, ...oldArticles);
      partsAfter.push(partHeader, ...newArticles);
    }

    const oldBook = parseMarkdownBook(partsBefore.join("\n\n"));
    const newBook = parseMarkdownBook(partsAfter.join("\n\n"));

    const migration = diffArgumentBookSources({
      previousBookId: "spaces-llm",
      currentBookId: "spaces-llm-20261208",
      oldBook,
      newBook,
    });
    LidMigrationMapV1Z.parse(migration);

    // Every single old leaf across all 360 old articles is unchanged!
    const oldLeaves = oldBook.lidNodes.filter(n => n.children.length === 0);
    for (const leaf of oldLeaves) {
      expect(migration.old_to_new[leaf.lid]?.status).toBe("unchanged");
    }
    expect(migration.summary.removed).toBe(0);
    expect(migration.summary.unresolved).toBe(0);
    // Only the root container `1` and Part 3 container are `modified`; Parts 1, 2, 4, 5, 6 and all 360 old article containers are `unchanged`!
    expect(migration.summary.modified).toBe(2);

    // Verify an article in Part 3 after the insertion point shifted its LID coordinate by +1 at article index
    const findArticleContainer = (book: typeof oldBook, needle: string) =>
      book.lidNodes.find(
        n => n.children.length > 0 && book.source.slice(n.span.start, n.span.end).startsWith(`### ${needle}`),
      )!;
    const shiftedOld = findArticleContainer(oldBook, "文章 1060：机制分析");
    const shiftedNew = findArticleContainer(newBook, "文章 1060：机制分析");
    expect(shiftedNew.lid).not.toBe(shiftedOld.lid);
    expect(migration.old_to_new[shiftedOld.lid]).toEqual({
      status: "unchanged",
      new_lid: shiftedNew.lid,
      kind: shiftedOld.kind,
    });

    // Added nodes strictly equal the inserted article container + its 5 leaves
    expect(migration.summary.added).toBe(6);
  });

  it("② marks a relocated article moved across top-level topic parts as unchanged via strong URL signature", () => {
    const artA = buildAnthologyArticle(2001, "RoPE 旋转位置编码");
    const artMove = buildAnthologyArticle(2002, "NTK-aware 长度外推");
    const artB = buildAnthologyArticle(2003, "FlashAttention 分块推导");

    const oldMd = [
      "# 合集",
      "## 第1部分：位置编码",
      artA,
      artMove,
      "## 第2部分：高效注意力",
      artB,
    ].join("\n\n");

    const newMd = [
      "# 合集",
      "## 第1部分：位置编码",
      artA,
      "## 第2部分：高效注意力",
      artB,
      artMove,
    ].join("\n\n");

    const oldBook = parseMarkdownBook(oldMd);
    const newBook = parseMarkdownBook(newMd);
    const migration = diffArgumentBookSources({
      previousBookId: "v1",
      currentBookId: "v2",
      oldBook,
      newBook,
    });

    const findContainer = (book: typeof oldBook, title: string) =>
      book.lidNodes.find(
        n => n.children.length > 0 && book.source.slice(n.span.start, n.span.end).startsWith(title),
      )!;

    const oldMoved = findContainer(oldBook, "### NTK-aware 长度外推");
    const newMoved = findContainer(newBook, "### NTK-aware 长度外推");
    expect(oldMoved.lid).not.toBe(newMoved.lid);
    expect(migration.old_to_new[oldMoved.lid]).toEqual({
      status: "unchanged",
      new_lid: newMoved.lid,
      kind: "section",
    });
    for (const childLid of oldMoved.children) {
      expect(migration.old_to_new[childLid].status).toBe("unchanged");
    }

    // Both Part 1 and Part 2 containers detect structural child change (`modified`)
    const oldPart1 = findContainer(oldBook, "## 第1部分：位置编码");
    const oldPart2 = findContainer(oldBook, "## 第2部分：高效注意力");
    expect(migration.old_to_new[oldPart1.lid].status).toBe("modified");
    expect(migration.old_to_new[oldPart2.lid].status).toBe("modified");
    expect(migration.summary.added).toBe(0);
    expect(migration.summary.removed).toBe(0);
  });

  it("③ classifies a single edited formula symbol between unchanged paragraphs as modified", () => {
    const oldBook = parseMarkdownBook(
      [
        "# 相对论能量",
        "静止质量与光速决定静能。",
        "$$ E = m c^2 $$",
        "动量项在高速情形下不可忽略。",
      ].join("\n\n"),
    );
    const newBook = parseMarkdownBook(
      [
        "# 相对论能量",
        "静止质量与光速决定静能。",
        "$$ E = \\gamma m c^2 $$",
        "动量项在高速情形下不可忽略。",
      ].join("\n\n"),
    );

    const migration = diffArgumentBookSources({
      previousBookId: "e-v1",
      currentBookId: "e-v2",
      oldBook,
      newBook,
    });

    const oldFormula = oldBook.lidNodes.find(n => n.kind === "formula")!;
    const newFormula = newBook.lidNodes.find(n => n.kind === "formula")!;
    expect(migration.old_to_new[oldFormula.lid]).toEqual({
      status: "modified",
      new_lid: newFormula.lid,
      kind: "formula",
    });
    const unchangedMap = extractUnchangedLidMap(migration);
    expect(unchangedMap.has(oldFormula.lid)).toBe(false);
  });

  it("④ marks duplicate short sentences without unique bounding anchors as unresolved instead of guessing nearest neighbor", () => {
    const oldBook = parseMarkdownBook(
      [
        "# 证明草稿",
        "上式成立。",
        "旧版过渡说明甲。",
        "上式成立。",
      ].join("\n\n"),
    );
    const newBook = parseMarkdownBook(
      [
        "# 证明草稿",
        "新版重写前置假设一。",
        "上式成立。",
        "新版重写推论二。",
      ].join("\n\n"),
    );

    const migration = diffArgumentBookSources({
      previousBookId: "dup-v1",
      currentBookId: "dup-v2",
      oldBook,
      newBook,
    });

    const dupOldLids = oldBook.lidNodes
      .filter(n => n.children.length === 0 && oldBook.source.slice(n.span.start, n.span.end) === "上式成立。")
      .map(n => n.lid);
    expect(dupOldLids).toHaveLength(2);
    for (const lid of dupOldLids) {
      expect(migration.old_to_new[lid]).toEqual({
        status: "unresolved",
        kind: "paragraph",
      });
    }
  });

  it("⑤ rewrites claim & URL-encoded key_stop IDs without double-shifting and disambiguates cross-window claim collisions", () => {
    // Include simultaneous chain shift 1.9 -> 1.10 and 1.10 -> 1.11 to catch double-shift bugs
    const unchangedMap = new Map<string, string>([
      ["1.9", "1.10"],
      ["1.10", "1.11"],
      ["1.9.32.4", "1.10.33.4"],
      ["1.9.32.5", "1.10.33.5"],
      ["1.9.32.9.4.8", "1.10.33.9.4.8"],
      ["1.18", "1.19"],
      ["1.18.5.4.7", "1.19.5.4.7"],
    ]);

    expect(rebindEmbeddedLidTokens("claim:1.9.32.4:unigram", unchangedMap)).toBe("claim:1.10.33.4:unigram");
    // Must not double-shift 1.9 -> 1.10 -> 1.11
    expect(
      rebindKeyStopId("unit:1.9:fragment:0180#claim%3A1.9.32.9.4.8%3Aunigram_minimum_entropy", unchangedMap),
    ).toBe("unit:1.10:fragment:0180#claim%3A1.10.33.9.4.8%3Aunigram_minimum_entropy");
    expect(
      rebindKeyStopId("unit:1.18:fragment:0010#1.18.5.4.7%23maximum_entropy_principle", unchangedMap),
    ).toBe("unit:1.19:fragment:0010#1.19.5.4.7%23maximum_entropy_principle");

    // Rebind window Pass1 graph + preserve concept IDs + rewrite claim IDs & edges
    const reboundWin = rebindWindowPass1Graph({
      nodes: [
        {
          id: "concept:unigram",
          type: "concept",
          name: "Unigram",
          occurrences: ["1.9.32.4", "9.9.9"],
          source_lid: null,
        },
        {
          id: "claim:1.9.32.4:unigram",
          type: "claim",
          name: "一元分词使用最小熵准则。",
          occurrences: [],
          source_lid: "1.9.32.4",
        },
      ],
      edges: [
        {
          source: "claim:1.9.32.4:unigram",
          target: "concept:unigram",
          type: "defines",
          direction: "directed",
          scope: "local",
          weight: 0.9,
        },
      ],
      oldWindowLids: new Set(["1.9.32.4", "1.9.32.5"]),
      unchangedMap,
    });
    expect(reboundWin).not.toBeNull();
    expect(reboundWin!.output.nodes).toEqual([
      {
        id: "concept:unigram",
        type: "concept",
        name: "Unigram",
        occurrences: ["1.10.33.4"],
        source_lid: null,
      },
      {
        id: "claim:1.10.33.4:unigram",
        type: "claim",
        name: "一元分词使用最小熵准则。",
        occurrences: [],
        source_lid: "1.10.33.4",
      },
    ]);
    expect(reboundWin!.output.edges[0]).toMatchObject({
      source: "claim:1.10.33.4:unigram",
      target: "concept:unigram",
    });

    // Disambiguate异源 claim ID collision across windows while keeping edges intact
    const disambiguated = disambiguateClaimIdCollisions([
      { windowKey: "w0", output: reboundWin!.output },
      {
        windowKey: "w1",
        output: {
          nodes: [
            {
              id: "claim:1.10.33.4:unigram", // colliding ID emitted for another source_lid!
              type: "claim",
              name: "另一处同前缀断言。",
              occurrences: [],
              source_lid: "1.10.33.5",
            },
            {
              id: "concept:unigram",
              type: "concept",
              name: "Unigram",
              occurrences: ["1.10.33.5"],
              source_lid: null,
            },
          ],
          edges: [
            {
              source: "claim:1.10.33.4:unigram",
              target: "concept:unigram",
              type: "elaborates",
              direction: "directed",
              scope: "local",
              weight: 0.8,
            },
          ],
        },
      },
    ]);
    expect(disambiguated.windows[0].output.nodes.find(n => n.type === "claim")!.id).toBe("claim:1.10.33.4:unigram");
    const renamed = disambiguated.windows[1].output.nodes.find(n => n.type === "claim")!.id;
    expect(renamed).toBe("claim:1.10.33.4:unigram~1.10.33.5");
    expect(disambiguated.windows[1].output.edges[0].source).toBe(renamed);

    // Rebind BookStructure spine + stops + macro_stop_ids
    const reboundUnit = rebindBookStructureUnit({
      spineUnit: {
        lid: "1.9",
        role: "foundation",
        summary: { text: "分词基础。", evidence_lids: ["1.9.32.4"] },
        key_stop_ids: ["unit:1.9:fragment:0180#claim%3A1.9.32.9.4.8%3Aunigram_minimum_entropy"],
        depends_on: ["1.18"],
      },
      unitStops: [
        {
          id: "unit:1.9:fragment:0180#claim%3A1.9.32.9.4.8%3Aunigram_minimum_entropy",
          lid: "1.9.32.9.4.8",
          type: "claim",
          reason: { text: "最小熵分词目标。", evidence_lids: ["1.9.32.4", "1.9.32.9.4.8"] },
        },
      ],
      unchangedMap,
      allowedNewLids: new Set(["1.10.33.4", "1.10.33.5", "1.10.33.9.4.8"]),
    });
    expect(reboundUnit).not.toBeNull();
    expect(reboundUnit!.unitLid).toBe("1.10");
    expect(reboundUnit!.macroStopIds).toEqual([
      "unit:1.10:fragment:0180#claim%3A1.10.33.9.4.8%3Aunigram_minimum_entropy",
    ]);
    expect(reboundUnit!.keyStops[0].lid).toBe("1.10.33.9.4.8");

    // Rebind sidecar helpers (discourse, formula with synthesized context_lids, math stripping resolution/target_lid)
    const discourse = rebindDiscourseItem(
      {
        lid: "1.9.32.4",
        mode: "argumentative",
        relations: [
          {
            target_lid: "1.9.32.5",
            type: "supports",
            direction: "forward",
            confidence: 0.8,
            evidence_lids: ["1.9.32.4", "1.9.32.5"],
          },
        ],
      },
      unchangedMap,
      new Set(["1.9.32.4", "1.9.32.5"]),
    );
    expect(discourse?.lid).toBe("1.10.33.4");
    expect(discourse?.relations[0].target_lid).toBe("1.10.33.5");

    const formula = rebindFormulaSemantics(
      {
        formula_lid: "1.9.32.4",
        composition: {
          source_lid: "1.9.32.4",
          terms: ["H"],
          meaning: "熵。",
          evidence_lids: ["1.9.32.4", "1.9.32.5"],
        },
        parameters: [],
        context_links: [
          {
            target_lid: "1.9.32.5",
            relation: "explains",
            description: "解释。",
            evidence_lids: ["1.9.32.4", "1.9.32.5"],
          },
        ],
      },
      unchangedMap,
      new Set(["1.9.32.4", "1.9.32.5"]),
    );
    expect(formula?.formula_lid).toBe("1.10.33.4");
    expect(formula?.context_lids).toEqual(["1.10.33.5"]);

    const math = rebindMathStructureCandidate(
      {
        anchor_lid: "1.9.32.4",
        kind: "theorem",
        label: "定理 1",
        evidence_lids: ["1.9.32.4"],
        assumptions: [],
        references: [
          {
            relation: "uses",
            target_kind: "definition",
            target_label: "定义 1",
            scope: "local",
            quote: "由定义 1",
            evidence_lids: ["1.9.32.4"],
            resolution: "resolved",
            target_lid: "1.9.1.1",
          },
        ],
      },
      unchangedMap,
      new Set(["1.9.32.4"]),
    );
    expect(math?.anchor_lid).toBe("1.10.33.4");
    expect("resolution" in (math!.references[0] as Record<string, unknown>)).toBe(false);
    expect("target_lid" in (math!.references[0] as Record<string, unknown>)).toBe(false);
  });
});
