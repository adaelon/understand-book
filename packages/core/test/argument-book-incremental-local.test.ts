import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planArgumentBoundaries } from "../src/argument-book-boundaries";
import { validateArgumentCandidates, type AcceptedArgumentCandidate } from "../src/argument-book-candidates";
import {
  IncrementalProvenanceV1Z,
  loadPreviousPublishedRelease,
  seedIncrementalBoundaries,
  seedIncrementalLocalTargets,
} from "../src/argument-book-incremental";
import { planArgumentBook, type ArgumentBookPlan, type ArgumentBookTarget } from "../src/argument-book-packets";
import {
  materializeArgumentBook,
  prepareArgumentBookSource,
  publishArgumentBook,
} from "../src/argument-book-publication";
import type { GraphEdge } from "../src/generated/GraphEdge";
import type { GraphNode } from "../src/generated/GraphNode";

const tempRoots: string[] = [];
afterEach(() => {
  for (const r of tempRoots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function fillTargetsDeterministically(
  targets: readonly ArgumentBookTarget[],
  book: { source: string; lidNodes: ReturnType<typeof prepareArgumentBookSource>["lidNodes"] },
  customPass1?: (target: Extract<ArgumentBookTarget, { kind: "pass1" }>) => { nodes: GraphNode[]; edges: GraphEdge[] },
): Map<string, AcceptedArgumentCandidate> {
  const responseItems = targets.map(target => {
    if (target.kind === "pass1") {
      if (customPass1) {
        return { id: target.id, candidate: customPass1(target) };
      }
      const lid = target.visibleLids[0];
      return {
        id: target.id,
        candidate: {
          nodes: [
            {
              id: "concept:transformer",
              type: "concept",
              name: "Transformer",
              occurrences: [lid],
              source_lid: null,
            },
            {
              id: `claim:${lid}:core`,
              type: "claim",
              name: "局部注意力与位置编码共同决定表示能力。",
              occurrences: [],
              source_lid: lid,
            },
          ],
          edges: [
            {
              source: `claim:${lid}:core`,
              target: "concept:transformer",
              type: "elaborates",
              direction: "directed",
              scope: "local",
              weight: 0.85,
            },
          ],
        },
      };
    }
    if (target.kind === "discourse") {
      return {
        id: target.id,
        candidate: {
          discourse_items: target.sidecar.discourse_lids.map(lid => ({
            lid,
            mode: "informative",
            local_function: "explanation",
            local_summary: "解释该段的核心推导步骤与适用条件。",
            relations: [],
          })),
        },
      };
    }
    return {
      id: target.id,
      candidate: {
        formula_semantics: target.sidecar.formula_lids.map(fLid => {
          const ctxLid = target.visibleLids.find(l => l !== fLid) ?? fLid;
          return {
            formula_lid: fLid,
            context_lids: ctxLid !== fLid ? [ctxLid] : [],
            parameters: [
              {
                symbol: "x",
                label: "输入向量",
                meaning: "表示当前位置的输入状态向量。",
                unit: null,
                domain: null,
                evidence_lids: [fLid],
              },
            ],
            composition: {
              source_lid: fLid,
              terms: ["x", "W"],
              meaning: "输入向量经旋转位置矩阵线性变换得到位置感知表示。",
              evidence_lids: ctxLid !== fLid ? [fLid, ctxLid] : [fLid],
            },
            context_links:
              ctxLid !== fLid
                ? [
                    {
                      target_lid: ctxLid,
                      relation: "explains",
                      description: "正文段落说明该公式的变量定义与几何含义。",
                      evidence_lids: [fLid, ctxLid],
                    },
                  ]
                : [],
          };
        }),
      },
    };
  });

  const validated = validateArgumentCandidates({
    targets,
    source: book.source,
    lidNodes: book.lidNodes,
    response: { items: responseItems },
  });
  expect(validated.rejected).toEqual([]);
  return new Map(validated.accepted.map(a => [a.id, a]));
}

function publishSyntheticEdition(options: {
  root: string;
  bookId: string;
  markdown: string;
  writeProvenance?: boolean;
  customPass1?: (
    target: Extract<ArgumentBookTarget, { kind: "pass1" }>,
    book: ReturnType<typeof prepareArgumentBookSource>,
    plan: ArgumentBookPlan,
  ) => { nodes: GraphNode[]; edges: GraphEdge[] };
  boundaryEdgesByPair?: Map<string, GraphEdge[]>;
}): string {
  const { root, bookId, markdown } = options;
  const sourcePath = path.join(root, `${bookId}.md`);
  writeFileSync(sourcePath, markdown, "utf8");
  const workspaceDir = path.join(root, `work-${bookId}`);
  const releaseRoot = path.join(root, `release-${bookId}`);
  const book = prepareArgumentBookSource({ workspaceDir, sourcePath, bookId });
  const plan = planArgumentBook(book);
  const targets = plan.packets.flatMap(p => p.targets);
  const accepted = fillTargetsDeterministically(
    targets,
    book,
    options.customPass1 ? t => options.customPass1!(t, book, plan) : undefined,
  );
  materializeArgumentBook({
    workspaceDir,
    bookId,
    book,
    plan,
    accepted,
    boundaryEdgesByPair: options.boundaryEdgesByPair,
    writeProvenance: options.writeProvenance ?? false,
  });

  const chapters = book.lidNodes.filter(n => n.kind === "chapter");
  const { header } = JSON.parse(readFileSync(path.join(workspaceDir, "profile_metadata.json"), "utf8"));
  const spine = chapters.map(ch => {
    const firstLeaf = book.lidNodes.find(
      n => n.children.length === 0 && (n.lid === ch.lid || n.lid.startsWith(`${ch.lid}.`)),
    )!;
    return {
      lid: ch.lid,
      role: "foundation",
      summary: { text: "本章阐述位置编码与注意力推导的核心机制。", evidence_lids: [firstLeaf.lid] },
      key_stop_ids: [],
      depends_on: [],
    };
  });
  writeFileSync(
    path.join(workspaceDir, "book_structure.json"),
    JSON.stringify({ header, spine, throughlines: [], key_stops: [] }),
  );
  return publishArgumentBook({ workspaceDir, releaseRoot, bookId });
}

const THREE_CHAPTER_MD = [
  "# 第一章：旋转位置编码 RoPE",
  "旋转位置编码通过复数旋转将相对位置注入内积运算。",
  "$$ f(q, m) = R_m q $$",
  "由此内积只依赖相对距离 m - n。",
  "# 第二章：RoPE 与分块注意力结合",
  "在分块注意力内核中，RoPE 旋转在片上寄存器内在线完成。",
  "$$ o_i = \\sum_j P_{ij} V_j $$",
  "该融合避免了额外显存读写。",
  "# 第三章：高效分块注意力 SRAM 调度",
  "分块注意力将键值块驻留在高速 SRAM 中以减少 HBM 访问。",
  "$$ M_{sram} = B_r d + B_c d $$",
  "在线 softmax 保证数值稳定与精确等价。",
].join("\n\n");

describe("I2: incremental local target stripping, ghost-edge pruning, fallback gating & provenance closure", () => {
  it("① yields 0 remaining local packets and 0 remaining boundary packets when re-planning an unchanged book", () => {
    const root = makeTempDir("ub-inc-local-1-");
    const v1Dir = publishSyntheticEdition({
      root,
      bookId: "llm-v1",
      markdown: THREE_CHAPTER_MD,
      writeProvenance: false, // Even without provenance (like 34bd0efa)
    });

    const prev = loadPreviousPublishedRelease(v1Dir);
    const v2SourcePath = path.join(root, "llm-v2.md");
    writeFileSync(v2SourcePath, THREE_CHAPTER_MD, "utf8");
    const v2Work = path.join(root, "work-v2");
    const newBook = prepareArgumentBookSource({ workspaceDir: v2Work, sourcePath: v2SourcePath, bookId: "llm-v2" });
    const newPlan = planArgumentBook(newBook);

    const seeded = seedIncrementalLocalTargets({
      previousRelease: prev,
      newBookId: "llm-v2",
      newBook,
      newPlan,
    });

    expect(seeded.remainingPackets).toEqual([]);
    expect(seeded.reuseFallbackCounts).toEqual({});
    expect(seeded.reusedTargetCounts.total).toBe(newPlan.packets.reduce((n, p) => n + p.targets.length, 0));

    const boundaries = planArgumentBoundaries({ book: newBook, plan: newPlan, accepted: seeded.accepted });
    const seededBoundaries = seedIncrementalBoundaries({
      previousRelease: prev,
      oldPlan: seeded.oldPlan,
      reusedWindowByNewId: seeded.reusedWindowByNewId,
      migrationMap: seeded.migrationMap,
      boundaryPackets: boundaries,
    });
    expect(seededBoundaries.remainingBoundaryPackets).toEqual([]);
  });

  it("② prunes ghost edges from a deleted/edited co-occurrence chapter while preserving concept:rope in unchanged chapters with zero cascade re-extraction", () => {
    const root = makeTempDir("ub-inc-local-2-");
    // Build provenance-less v1 (like 34bd0efa) where:
    // - Chapter 1 has concept:rope + concept:relative_pos and edge rope -> relative_pos
    // - Chapter 2 has concept:rope + concept:flash_attention and edge rope -> flash_attention
    // - Chapter 3 has concept:flash_attention + concept:sram and edge flash_attention -> sram
    const v1Dir = publishSyntheticEdition({
      root,
      bookId: "rope-v1",
      markdown: THREE_CHAPTER_MD,
      writeProvenance: false,
      customPass1: (target, book) => {
        const text = target.visibleLids
          .map(lid => {
            const n = book.lidNodes.find(x => x.lid === lid)!;
            return book.source.slice(n.span.start, n.span.end);
          })
          .join("\n");
        const anchor = target.visibleLids[0];
        if (text.includes("旋转位置编码 RoPE")) {
          return {
            nodes: [
              { id: "concept:rope", type: "concept", name: "RoPE", occurrences: [anchor], source_lid: null },
              {
                id: "concept:relative_pos",
                type: "concept",
                name: "相对位置",
                occurrences: [anchor],
                source_lid: null,
              },
            ],
            edges: [
              {
                source: "concept:rope",
                target: "concept:relative_pos",
                type: "implements",
                direction: "directed",
                scope: "local",
                weight: 0.9,
              },
            ],
          };
        }
        if (text.includes("RoPE 与分块注意力结合")) {
          return {
            nodes: [
              { id: "concept:rope", type: "concept", name: "RoPE", occurrences: [anchor], source_lid: null },
              {
                id: "concept:flash_attention",
                type: "concept",
                name: "FlashAttention",
                occurrences: [anchor],
                source_lid: null,
              },
            ],
            edges: [
              {
                source: "concept:rope",
                target: "concept:flash_attention",
                type: "integrates_with",
                direction: "undirected",
                scope: "local",
                weight: 0.88,
              },
            ],
          };
        }
        return {
          nodes: [
            {
              id: "concept:flash_attention",
              type: "concept",
              name: "FlashAttention",
              occurrences: [anchor],
              source_lid: null,
            },
            { id: "concept:sram", type: "concept", name: "SRAM", occurrences: [anchor], source_lid: null },
          ],
          edges: [
            {
              source: "concept:flash_attention",
              target: "concept:sram",
              type: "uses",
              direction: "directed",
              scope: "local",
              weight: 0.92,
            },
          ],
        };
      },
    });

    const prev = loadPreviousPublishedRelease(v1Dir);
    // Verify merged v1 base.json indeed merged concept:rope across Chapters 1 & 2 and holds all 3 edges
    expect(prev.base.graph_nodes.find(n => n.id === "concept:rope")!.occurrences).toHaveLength(2);
    expect(prev.base.graph_edges).toHaveLength(3);

    // In v2, replace Chapter 2's discussion so it no longer connects RoPE with FlashAttention!
    // Also insert a new Chapter 0 at the top so Chapters 1 & 3 shift all their LID coordinates!
    const v2Markdown = [
      "# 序章：大模型推理概览",
      "推理延迟受访存带宽与计算密度共同制约。",
      "$$ T = \\frac{N}{BW} $$",
      "下面分专题展开。",
      "# 第一章：旋转位置编码 RoPE",
      "旋转位置编码通过复数旋转将相对位置注入内积运算。",
      "$$ f(q, m) = R_m q $$",
      "由此内积只依赖相对距离 m - n。",
      "# 第二章：线性注意力近似",
      "核函数特征映射把二次复杂度降为线性递推状态。",
      "$$ S_t = S_{t-1} + \\phi(k_t) v_t^\\top $$",
      "递推状态省去了完整历史键值缓存。",
      "# 第三章：高效分块注意力 SRAM 调度",
      "分块注意力将键值块驻留在高速 SRAM 中以减少 HBM 访问。",
      "$$ M_{sram} = B_r d + B_c d $$",
      "在线 softmax 保证数值稳定与精确等价。",
    ].join("\n\n");

    const v2SourcePath = path.join(root, "rope-v2.md");
    writeFileSync(v2SourcePath, v2Markdown, "utf8");
    const v2Work = path.join(root, "work-rope-v2");
    const newBook = prepareArgumentBookSource({ workspaceDir: v2Work, sourcePath: v2SourcePath, bookId: "rope-v2" });
    const newPlan = planArgumentBook(newBook);

    const seeded = seedIncrementalLocalTargets({
      previousRelease: prev,
      newBookId: "rope-v2",
      newBook,
      newPlan,
    });

    // Chapters 1 and 3 (all 6 targets: 2 pass1 + 2 discourse + 2 formula) MUST be reused despite LID shift and shared concepts!
    expect(seeded.reusedTargetCounts).toEqual({ pass1: 2, discourse: 2, formula: 2, total: 6 });
    // Only Chapter 0 (new) and Chapter 2 (rewritten) remain in queue!
    expect(seeded.remainingPackets).toHaveLength(2);

    // Complete remaining targets for Chapter 0 & Chapter 2 and materialize v2
    const remainingTargets = seeded.remainingPackets.flatMap(p => p.targets);
    const newlyGenerated = fillTargetsDeterministically(remainingTargets, newBook);
    const mergedAccepted = new Map([...seeded.accepted, ...newlyGenerated]);

    materializeArgumentBook({
      workspaceDir: v2Work,
      bookId: "rope-v2",
      book: newBook,
      plan: newPlan,
      accepted: mergedAccepted,
      lidMigrationMap: seeded.migrationMap,
      writeProvenance: true,
    });

    const v2Base = JSON.parse(readFileSync(path.join(v2Work, "base.json"), "utf8"));
    const ropeNode = v2Base.graph_nodes.find((n: GraphNode) => n.id === "concept:rope")!;
    const flashNode = v2Base.graph_nodes.find((n: GraphNode) => n.id === "concept:flash_attention")!;
    expect(ropeNode.occurrences).toEqual(["2.1"]); // Shifted from 1.1 -> 2.1, and deleted Ch2 occurrence pruned!
    expect(flashNode.occurrences).toEqual(["4.1"]); // Shifted from 3.1 -> 4.1!

    // Both concepts still exist in v2, yet the ghost edge rope <-> flash_attention from old Ch2 is GONE!
    const edgeTriples = v2Base.graph_edges.map((e: GraphEdge) => `${e.source}->${e.target}:${e.type}`);
    expect(edgeTriples).toContain("concept:rope->concept:relative_pos:implements");
    expect(edgeTriples).toContain("concept:flash_attention->concept:sram:uses");
    expect(edgeTriples.some((s: string) => s.includes("integrates_with"))).toBe(false);
  });

  it("③ & ④ splits a partially reusable packet when 1 formula fails/changes, and soft-fallbacks corrupted legacy formulas via reuseFallbackCounts", () => {
    const root = makeTempDir("ub-inc-local-3-");
    const twoFormulaChapter = [
      "# 单章双公式推导",
      "能量方程给出静止质量对应的能量项。",
      "$$ E_0 = m c^2 $$",
      "总能量进一步耦合相对论动量项，满足色散关系。",
      "$$ E^2 = (p c)^2 + (m c^2)^2 $$",
      "低速近似下泰勒展开回到经典动能表达式。",
    ].join("\n\n");

    const v1Dir = publishSyntheticEdition({
      root,
      bookId: "dual-v1",
      markdown: twoFormulaChapter,
    });

    // Tamper with the 2nd formula in v1's published formula_semantics.json:
    // Case A: composition.source_lid points to an in-scope non-formula paragraph -> caught by formula_gate_failed!
    const fsFile = path.join(v1Dir, "formula_semantics.json");
    const fsJson = JSON.parse(readFileSync(fsFile, "utf8"));
    expect(fsJson.items).toHaveLength(2);
    const inScopeParagraphLid = fsJson.items[1].context_links[0].target_lid;
    fsJson.items[1].composition.source_lid = inScopeParagraphLid;
    writeFileSync(fsFile, JSON.stringify(fsJson));

    const prev = loadPreviousPublishedRelease(v1Dir);
    const v2SourcePath = path.join(root, "dual-v2.md");
    writeFileSync(v2SourcePath, twoFormulaChapter, "utf8");
    const v2Work = path.join(root, "work-dual-v2");
    const newBook = prepareArgumentBookSource({ workspaceDir: v2Work, sourcePath: v2SourcePath, bookId: "dual-v2" });
    const newPlan = planArgumentBook(newBook);

    // Originally packed into 1 single packet with 4 targets (1 pass1 + 1 discourse + 2 formula)
    expect(newPlan.packets).toHaveLength(1);
    expect(newPlan.packets[0].targets).toHaveLength(4);

    const seeded = seedIncrementalLocalTargets({
      previousRelease: prev,
      newBookId: "dual-v2",
      newBook,
      newPlan,
    });

    // pass1, discourse, and formula #1 are reused; ONLY formula #2 remains in the slimmed packet!
    expect(seeded.reusedTargetCounts).toEqual({ pass1: 1, discourse: 1, formula: 1, total: 3 });
    expect(seeded.reuseFallbackCounts).toEqual({ formula_gate_failed: 1 });
    expect(seeded.remainingPackets).toHaveLength(1);
    expect(seeded.remainingPackets[0].targets).toHaveLength(1);
    expect(seeded.remainingPackets[0].targets[0].kind).toBe("formula");

    // Case B: out-of-scope reference on formula #2 -> caught by formula_out_of_scope_reference!
    fsJson.items[1].composition.source_lid = fsJson.items[0].formula_lid;
    writeFileSync(fsFile, JSON.stringify(fsJson));
    const seededOutOfScope = seedIncrementalLocalTargets({
      previousRelease: loadPreviousPublishedRelease(v1Dir),
      newBookId: "dual-v2",
      newBook,
      newPlan,
    });
    expect(seededOutOfScope.reuseFallbackCounts).toEqual({ formula_out_of_scope_reference: 1 });

    // Case C: completely empty legacy formula_semantics.json falls back via formula_missing_in_previous!
    fsJson.items = [];
    writeFileSync(fsFile, JSON.stringify(fsJson));
    const seededEmptyLegacy = seedIncrementalLocalTargets({
      previousRelease: loadPreviousPublishedRelease(v1Dir),
      newBookId: "dual-v2",
      newBook,
      newPlan,
    });
    expect(seededEmptyLegacy.reuseFallbackCounts).toEqual({ formula_missing_in_previous: 2 });
  });

  it("⑤ closes multi-generation edge provenance (v2 -> v3): exact window edge_keys eliminate co-occurring non-edge ambiguity", () => {
    const root = makeTempDir("ub-inc-local-5-");
    // In v2 (built WITH incremental_provenance.json):
    // BOTH concept:rope AND concept:flash_attention co-occur in Chapter 1 (WITHOUT any edge between them!),
    // AND both co-occur in Chapter 2 (WITH an edge rope -> flash_attention!).
    const v2Dir = publishSyntheticEdition({
      root,
      bookId: "prov-v2",
      markdown: THREE_CHAPTER_MD,
      writeProvenance: true,
      customPass1: (target, book) => {
        const anchor = target.visibleLids[0];
        const text = target.visibleLids
          .map(lid => {
            const n = book.lidNodes.find(x => x.lid === lid)!;
            return book.source.slice(n.span.start, n.span.end);
          })
          .join("\n");
        if (text.includes("第一章")) {
          // Co-occurrence ONLY, NO edge between rope and flash_attention in Chapter 1!
          return {
            nodes: [
              { id: "concept:rope", type: "concept", name: "RoPE", occurrences: [anchor], source_lid: null },
              {
                id: "concept:flash_attention",
                type: "concept",
                name: "FlashAttention",
                occurrences: [anchor],
                source_lid: null,
              },
            ],
            edges: [],
          };
        }
        if (text.includes("第二章")) {
          // Edge exists ONLY in Chapter 2!
          return {
            nodes: [
              { id: "concept:rope", type: "concept", name: "RoPE", occurrences: [anchor], source_lid: null },
              {
                id: "concept:flash_attention",
                type: "concept",
                name: "FlashAttention",
                occurrences: [anchor],
                source_lid: null,
              },
            ],
            edges: [
              {
                source: "concept:rope",
                target: "concept:flash_attention",
                type: "fused_in_kernel",
                direction: "directed",
                scope: "local",
                weight: 0.95,
              },
            ],
          };
        }
        return {
          nodes: [{ id: "concept:sram", type: "concept", name: "SRAM", occurrences: [anchor], source_lid: null }],
          edges: [],
        };
      },
    });

    expect(existsSync(path.join(v2Dir, "incremental_provenance.json"))).toBe(true);
    const prevV2 = loadPreviousPublishedRelease(v2Dir);
    expect(prevV2.provenance).toBeDefined();
    IncrementalProvenanceV1Z.parse(prevV2.provenance);

    // Now in v3, Chapter 2 is deleted! Chapters 1 and 3 remain unchanged.
    const v3Markdown = [
      "# 第一章：旋转位置编码 RoPE",
      "旋转位置编码通过复数旋转将相对位置注入内积运算。",
      "$$ f(q, m) = R_m q $$",
      "由此内积只依赖相对距离 m - n。",
      "# 第三章：高效分块注意力 SRAM 调度",
      "分块注意力将键值块驻留在高速 SRAM 中以减少 HBM 访问。",
      "$$ M_{sram} = B_r d + B_c d $$",
      "在线 softmax 保证数值稳定与精确等价。",
    ].join("\n\n");

    const v3SourcePath = path.join(root, "prov-v3.md");
    writeFileSync(v3SourcePath, v3Markdown, "utf8");
    const v3Work = path.join(root, "work-prov-v3");
    const v3Book = prepareArgumentBookSource({ workspaceDir: v3Work, sourcePath: v3SourcePath, bookId: "prov-v3" });
    const v3Plan = planArgumentBook(v3Book);

    const seededV3 = seedIncrementalLocalTargets({
      previousRelease: prevV2,
      newBookId: "prov-v3",
      newBook: v3Book,
      newPlan: v3Plan,
    });
    expect(seededV3.remainingPackets).toEqual([]);

    materializeArgumentBook({
      workspaceDir: v3Work,
      bookId: "prov-v3",
      book: v3Book,
      plan: v3Plan,
      accepted: seededV3.accepted,
      lidMigrationMap: seededV3.migrationMap,
      writeProvenance: true,
    });

    const v3Base = JSON.parse(readFileSync(path.join(v3Work, "base.json"), "utf8"));
    // Even though BOTH concept:rope AND concept:flash_attention co-occurred in Chapter 1,
    // provenance edge_keys knew `fused_in_kernel` came strictly from deleted Chapter 2, so v3 has 0 edges!
    expect(v3Base.graph_edges).toEqual([]);
  });
});
