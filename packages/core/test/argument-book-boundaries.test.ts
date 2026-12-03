import { describe, expect, it } from "vitest";
import { planArgumentBoundaries, renderArgumentBoundaries, validateArgumentBoundaries } from "../src/argument-book-boundaries";
import type { AcceptedArgumentCandidate } from "../src/argument-book-candidates";
import { planArgumentBook, type ArgumentBookLimits } from "../src/argument-book-packets";
import { markdownToBlocks } from "../src/md-adapter";
import { PASS1_LID_STITCH_SCHEMA_VERSION } from "../src/pass1-reduction";
import { segment } from "../src/segment";
import { splitWindows } from "../src/window";

function fixture(source: string, limits: Partial<ArgumentBookLimits> = {}) {
  const book = { source, lidNodes: segment(markdownToBlocks(source)) };
  const byLid = new Map(book.lidNodes.map(node => [node.lid, node]));
  const plan = planArgumentBook(book, limits);
  const accepted = new Map<string, AcceptedArgumentCandidate>();
  for (const target of plan.packets.flatMap(packet => packet.targets)) {
    if (target.kind !== "pass1") continue;
    const nodes = target.visibleLids.map(lid => ({
      id: `claim:${lid}:step`, type: "claim" as const, name: `Step ${lid}`, source_lid: lid, occurrences: [],
    }));
    accepted.set(target.id, { id: target.id, kind: "pass1", candidate: { nodes, edges: [] } });
  }
  return { book, plan, accepted, byLid };
}

const paragraphs = Array.from({length: 56}, (_, i) => `Paragraph ${i + 1} explains the dependence of the next conclusion on this result.`).join("\n\n");
const long = fixture("# Proof\n\n" + paragraphs, { maxOutputTokens: 510 });

describe("local Pass1 boundaries after argument packing", () => {
  it("batches real cuts within an old window and sends each quoted LID once", () => {
    expect(splitWindows(long.book.lidNodes, long.book.source)).toHaveLength(1);
    const packets = planArgumentBoundaries(long);
    expect(packets).toHaveLength(1);
    const [packet] = packets;
    expect(packet.targets.length).toBe(long.plan.windows.length - 1);
    expect(packet.targets.length).toBeGreaterThan(1);
    const text = renderArgumentBoundaries(packet, long.book.source, long.byLid);
    const lids = new Set(packet.targets.flatMap(target => [...target.left, ...target.right].map(node => node.lid)));
    for (const lid of lids) expect(text.split(`[${lid}] `)).toHaveLength(2);
    for (const target of packet.targets) {
      expect(target.left.length).toBeLessThanOrEqual(8);
      expect(target.right.length).toBeLessThanOrEqual(8);
    }
  });

  it("accepts cross-side edges and an explicit empty result; retries just the invalid or missing boundary", () => {
    const [packet] = planArgumentBoundaries(long);
    const [first, second, third] = packet.targets;
    const edge = { source: first.right[0].id, target: first.left[0].id, type: "uses", direction: "directed", scope: "local", weight: 0.9 };
    const candidate = (edges: unknown[]) => ({ version: PASS1_LID_STITCH_SCHEMA_VERSION, edges });
    const result = validateArgumentBoundaries(packet.targets, { items: [
      { id: first.id, candidate: candidate([edge]) },
      { id: second.id, candidate: candidate([{ ...edge, source: second.left[0].id, target: second.left[1].id }]) },
      { id: third.id, candidate: candidate([]) },
      { id: "unplanned", candidate: candidate([]) },
    ] });
    expect(result.accepted.map(item => item.id)).toEqual([first.id, third.id]);
    expect(result.rejected.find(item => item.id === second.id)?.reason).toMatch(/cross this boundary/);
    expect(result.rejected.length).toBe(packet.targets.length - 2);
    expect(result.unknownIds).toEqual(["unplanned"]);
    expect(validateArgumentBoundaries([second], JSON.stringify({ items: [{ id: second.id, candidate: candidate([]) }] })).accepted).toHaveLength(1);
  });

  it("skips already shared identities and never invents a stitch across an original window or article", () => {
    const shared = new Map<string, AcceptedArgumentCandidate>();
    for (const [id, result] of long.accepted) {
      if (result.kind !== "pass1") continue;
      shared.set(id, { id, kind: "pass1", candidate: { nodes: [{
        id: "concept:shared", type: "concept", name: "Shared", source_lid: null,
        occurrences: result.candidate.nodes.map(node => node.source_lid!),
      }], edges: [] } });
    }
    expect(planArgumentBoundaries({ ...long, accepted: shared })).toEqual([]);
    expect(planArgumentBoundaries(fixture("# A\n\nFirst.\n\n# B\n\nSecond."))).toEqual([]);
    const anthology = fixture(["# Collection", "## Part", "### Article A",
      "> 作者：Li · [原文](https://example.org/a)", "#### Lemma A", "First result.",
      "### Article B", "> 作者：Qi · [原文](https://example.org/b)", "#### Lemma B", "Second result."].join("\n\n"));
    const packets = planArgumentBoundaries(anthology);
    expect(packets).toHaveLength(2);
    for (const packet of packets) {
      const text = renderArgumentBoundaries(packet, anthology.book.source, anthology.byLid);
      expect(text.includes("Lemma A") && text.includes("Lemma B")).toBe(false);
    }
  });
});
