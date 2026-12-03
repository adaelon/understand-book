import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { type AcceptedArgumentCandidate, validateArgumentCandidates } from "../src/argument-book-candidates";
import { planArgumentBook, type ArgumentBookTarget } from "../src/argument-book-packets";
import { materializeArgumentBook, prepareArgumentBookSource, publishArgumentBook } from "../src/argument-book-publication";
import { loadBookSource } from "../src/book-source";
import { projectCatalog } from "../src/catalog";
import type { GraphEdge } from "../src/generated/GraphEdge";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(epub = false) {
  const root = mkdtempSync(path.join(tmpdir(), "argument-publication-"));
  roots.push(root);
  const bookId = "energy";
  const sourcePath = path.join(root, epub ? "energy.epub" : "energy.md");
  const intro = "Rest energy depends on the mass of the object and the speed of light.";
  const massIntro = "The measured rest mass supplies the mass term in the preceding equation.";
  const bytes = Buffer.from("figure payload");
  if (epub) {
    writeFileSync(sourcePath, zipSync({
      "META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
      "content.opf": strToU8('<package><manifest><item id="chapter" href="chapter.xhtml"/></manifest><spine><itemref idref="chapter"/></spine></package>'),
      "chapter.xhtml": strToU8(`<html><body><h1>Energy</h1><p>${intro}</p><p><img src="figure.png"/></p></body></html>`),
      "figure.png": bytes,
    }));
  } else {
    writeFileSync(path.join(root, "figure.png"), bytes);
    writeFileSync(sourcePath, ["# Energy", intro, "$$ E = m c^2 $$", "Mass determines rest energy.", "![Energy diagram](figure.png)", "## Measuring mass", massIntro].join("\n\n"));
  }
  const workspaceDir = path.join(root, "staging");
  const book = prepareArgumentBookSource({ workspaceDir, sourcePath, bookId });
  const plan = planArgumentBook(book);
  const targets = plan.packets.flatMap(packet => packet.targets);
  const lidOf = (text: string) => book.lidNodes.find(node => book.source.slice(node.span.start, node.span.end) === text)?.lid;
  const evidenceLid = lidOf(intro)!;
  const massLid = lidOf(massIntro);
  const candidate = (target: ArgumentBookTarget) => {
    if (target.kind === "pass1") {
      const massWindow = massLid && target.visibleLids.includes(massLid);
      const lid = massWindow ? massLid : evidenceLid;
      const name = massWindow ? "Mass" : "Energy";
      return { nodes: [{ id: `concept:${name.toLowerCase()}`, type: "concept", name, occurrences: [lid], source_lid: null }], edges: [] };
    }
    if (target.kind === "discourse") return { discourse_items: target.sidecar.discourse_lids.map(lid => ({ lid, mode: "informative", relations: [] })) };
    return { formula_semantics: target.sidecar.formula_lids.map(lid => ({
      formula_lid: lid, context_lids: [evidenceLid],
      parameters: [{ symbol: "m", label: "质量", meaning: "物体的质量", unit: null, domain: null, evidence_lids: [lid, evidenceLid] }],
      context_links: [{ target_lid: evidenceLid, relation: "explained_by", description: "原文说明静能取决于物体质量和光速。", evidence_lids: [lid, evidenceLid] }],
      composition: { source_lid: lid, meaning: "Rest energy scales linearly with mass.", evidence_lids: [lid], terms: ["mass"] },
    })) };
  };
  const validated = validateArgumentCandidates({
    targets, source: book.source, lidNodes: book.lidNodes,
    response: { items: targets.map(target => ({ id: target.id, candidate: candidate(target) })) },
  });
  expect(validated.rejected).toEqual([]);
  const accepted = new Map<string, AcceptedArgumentCandidate>(validated.accepted.reverse().map(item => [item.id, item]));
  const releaseRoot = path.join(root, "versions", "new");
  const spineLid = book.lidNodes.find(node => node.kind === "chapter")!.lid;
  function writeStructure(lid = evidenceLid, text = "Mass determines the rest energy.") {
    const { header } = JSON.parse(readFileSync(path.join(workspaceDir, "profile_metadata.json"), "utf8"));
    writeFileSync(path.join(workspaceDir, "book_structure.json"), JSON.stringify({
      header, throughlines: [], key_stops: [], spine: [{ lid: spineLid, role: "foundation",
        summary: { text, evidence_lids: [lid] }, key_stop_ids: [], depends_on: [] }],
    }));
  }
  return { workspaceDir, releaseRoot, sourcePath, bookId, book, plan, accepted, writeStructure, spineLid, evidenceLid, massLid, bytes };
}

const boundaryEdge: GraphEdge = { source: "concept:energy", target: "concept:mass", type: "explains", direction: "directed", scope: "local", weight: 0.9 };

it.each([false, true])("publishes the initially captured source, LIDs and assets even if the author replaces the original (epub=%s)", epub => {
  const f = fixture(epub);
  const originalBytes = readFileSync(f.sourcePath);
  writeFileSync(f.sourcePath, "An updated manuscript that the running extraction has never seen.");
  if (!epub) writeFileSync(path.join(path.dirname(f.sourcePath), "figure.png"), "new figure");
  expect(() => prepareArgumentBookSource(f)).toThrow("fresh private directory");
  materializeArgumentBook({ ...f, boundaryEdges: epub ? [] : [boundaryEdge] });
  f.writeStructure();
  const dir = publishArgumentBook(f);
  expect(dir).toBe(path.join(f.releaseRoot, ".understand-book", f.bookId));
  expect(existsSync(f.workspaceDir)).toBe(false);
  const json = (file: string) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));
  expect(readFileSync(path.join(dir, "source.txt"), "utf8")).toBe(f.book.source);
  expect(json("base.json").lid_nodes).toEqual(f.book.lidNodes);
  expect(json("source_manifest.json").canonical_source.path).toBe(f.sourcePath);
  const base = json("base.json");
  expect(projectCatalog(base.graph_nodes)).toHaveLength(epub ? 1 : 2);
  if (!epub) {
    expect(json("formula_semantics.json").items).toMatchObject([{
      parameters: [{ symbol: "m", meaning: "物体的质量", evidence_lids: expect.arrayContaining([f.evidenceLid]) }],
      context_links: [{ target_lid: f.evidenceLid, relation: "explained_by", evidence_lids: expect.arrayContaining([f.evidenceLid]) }],
    }]);
    const windows = f.plan.windows.filter(window => window.leafLids.includes(f.evidenceLid) || window.leafLids.includes(f.massLid!));
    expect(windows).toHaveLength(2);
    expect(base.graph_edges).toEqual([boundaryEdge]);
  }
  expect(json("discourse_index.json").items.some((item: { lid: string }) => item.lid === f.evidenceLid)).toBe(true);
  expect(readFileSync(path.join(dir, json("asset_manifest.json").images[0].stored_path))).toEqual(f.bytes);
  if (epub) {
    expect(readFileSync(path.join(dir, "source.epub"))).toEqual(originalBytes);
    expect(loadBookSource(path.join(dir, "source.epub")).lidNodes).toEqual(f.book.lidNodes);
  } else {
    expect(json("formula_semantics.json").items[0].composition.meaning).toContain("mass");
  }
});

it("keeps previous versions readable through missing targets, low coverage, missing artifacts and invalid references", () => {
  const f = fixture();
  materializeArgumentBook(f);
  f.writeStructure();
  const previous = publishArgumentBook(f);
  const original = readFileSync(path.join(previous, "base.json"));
  const newRoot = path.join(f.releaseRoot, "..", "next");
  const expected = path.join(newRoot, ".understand-book", f.bookId);
  const retry = { ...f, book: prepareArgumentBookSource(f), releaseRoot: newRoot };
  expect(() => materializeArgumentBook({ ...retry, boundaryEdges: [{ ...boundaryEdge, target: "concept:missing" }] })).toThrow("invalid public references");
  expect(() => materializeArgumentBook({ ...retry, accepted: new Map() })).toThrow("accepted target");
  const empty = new Map(f.accepted);
  for (const [id, result] of empty) if (result.kind === "pass1") empty.set(id, { id, kind: "pass1", candidate: { nodes: [], edges: [] } });
  expect(() => materializeArgumentBook({ ...retry, accepted: empty })).toThrow("pass1 below full quality floor");
  materializeArgumentBook(retry);
  expect(() => publishArgumentBook(retry)).toThrow("book_structure.json");
  f.writeStructure("unknown-lid");
  expect(() => publishArgumentBook(retry)).toThrow("invalid public references");
  f.writeStructure();
  rmSync(path.join(f.workspaceDir, "math_structure.json"));
  expect(() => publishArgumentBook(retry)).toThrow("math_structure.json");
  expect(existsSync(expected)).toBe(false);
  expect(() => publishArgumentBook(f)).toThrow("Release already exists");
  expect(readFileSync(path.join(previous, "base.json"))).toEqual(original);
});

it.skipIf(!process.env.SEMANTIC_EVAL_SERVER)("opens the published result via the Rust Reader and follows graph, formula and structure evidence back to text", async () => {
  const f = fixture();
  materializeArgumentBook(f);
  f.writeStructure(f.evidenceLid, "Earlier edition");
  const previous = publishArgumentBook(f);
  const repo = path.resolve(__dirname, "../../..");
  const { startServer } = await import(new URL("../../../evals/semantic/server.mjs", import.meta.url).href);
  const local = path.dirname(f.workspaceDir);
  const reader = await startServer(previous, path.join(local, "memory"), repo, { UNDERSTAND_BOOK_PRIVATE_DIR: path.join(local, "private") });
  try {
    const next = { ...f, book: prepareArgumentBookSource(f), releaseRoot: path.join(local, "versions", "second") };
    materializeArgumentBook({ ...next, boundaryEdges: [boundaryEdge] });
    const guideAtSpine = () => reader.api("book/structure", { at: f.spineLid });
    expect((await guideAtSpine()).spine_unit.summary.text).toBe("Earlier edition");
    f.writeStructure();
    const dir = publishArgumentBook(next);
    expect((await guideAtSpine()).spine_unit.summary.text).toBe("Earlier edition");
    expect((await reader.api("book/open", { dir }, "POST")).ok).toBe(true);
    const lid = f.book.lidNodes.find(node => node.kind === "formula")!.lid;
    const concept = await reader.api("book/concept", { query: "Energy" });
    const formula = await reader.api("book/formula_semantics", { lid });
    const guide = await guideAtSpine();
    expect(guide.spine_unit.summary.text).toBe("Mass determines the rest energy.");
    expect(JSON.stringify(concept)).toContain("concept:energy");
    const context = await reader.api("book/context", { lid: f.evidenceLid, granularity: "near" });
    expect(context.items).toContainEqual(expect.objectContaining({
      lid: f.massLid, via: expect.objectContaining({ scope: "local", type: "explains" }),
    }));
    expect(formula.composition.meaning).toContain("mass");
    expect((await reader.api("book/text", { lid: formula.composition.evidence_lids[0] })).text).toContain("m c^2");
    expect((await reader.api("book/text", { lid: guide.spine_unit.summary.evidence_lids[0] })).text).toContain("speed of light");
    expect(readFileSync(path.join(previous, "book_structure.json"), "utf8")).toContain("Earlier edition");
  } finally {
    await reader.stop();
  }
}, 45_000);
