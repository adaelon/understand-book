import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_ARGUMENT_BOOK_LIMITS, planArgumentBook, renderArgumentPacket } from "../src/argument-book-packets";
import { TECHNICAL_LEARNING_PROFILE } from "../src/content-profile";
import { markdownToBlocks } from "../src/md-adapter";
import { analyzeProfileSidecarSemanticUnits } from "../src/profile-sidecar-router";
import { segment } from "../src/segment";
import { estimateTokens } from "../src/window";

function bookFrom(source: string) {
  const lidNodes = segment(markdownToBlocks(source));
  return { source, lidNodes, byLid: new Map(lidNodes.map(node => [node.lid, node])) };
}

const book = bookFrom(readFileSync(path.join(__dirname, "fixtures", "profile-sidecar-semantic-units.md"), "utf8"));

describe("fresh local argument packets", () => {
  it("covers each original leaf and each router-eligible discourse/formula anchor exactly once", () => {
    const plan = planArgumentBook(book);
    expect(planArgumentBook(book)).toEqual(plan);
    const items = plan.packets.flatMap(packet => packet.targets);
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
    expect(items.flatMap(item => item.kind === "pass1" ? item.visibleLids : [])).toEqual(
      book.lidNodes.filter(node => !node.children.length).map(node => node.lid),
    );
    const baseline = analyzeProfileSidecarSemanticUnits({
      ...book, windows: plan.windows, content_profile: TECHNICAL_LEARNING_PROFILE,
    });
    for (const kind of ["discourse", "formula"] as const) {
      const anchorKey = kind === "formula" ? "formula_lids" : "discourse_lids";
      expect(items.flatMap(item => item.kind === kind ? item.sidecar[anchorKey] : []).sort()).toEqual(
        Object.values(baseline.packets).flatMap(packet => packet[anchorKey]).sort(),
      );
    }
    expect(plan.accounting.formula_skipped).toBeGreaterThan(0);
    expect(plan.accounting.formula_eligible).toBe(3);
  });

  it("sends shared formula explanations once, with each item's original evidence scope and anchor", () => {
    const plan = planArgumentBook(book);
    const packet = plan.packets.find(packet => packet.targets.filter(target => target.kind === "formula").length === 2)!;
    expect(packet.targets.map(target => target.kind)).toEqual(expect.arrayContaining(["pass1", "discourse", "formula"]));
    const rendered = renderArgumentPacket(packet, book.source, book.byLid);
    expect(rendered.split("The preceding equations share the same state variable and explanatory context.")).toHaveLength(2);
    expect(estimateTokens(rendered)).toBe(packet.estimatedInputTokens);
    const formulas = packet.targets.filter(target => target.kind === "formula");
    for (const target of formulas) {
      expect(rendered).toContain(JSON.stringify({
        id: target.id, kind: target.kind, visible_lids: target.visibleLids, formula_lids: target.sidecar.formula_lids,
      }));
    }
    const retry = renderArgumentPacket({ id: packet.id, targets: [formulas[1]] }, book.source, book.byLid);
    expect(retry).toContain(formulas[1].id);
    expect(retry).not.toContain(formulas[0].id);
  });

  it("splits on original heading/paragraph boundaries under output limits without losing anchors", () => {
    const limits = { maxOutputTokens: 750 };
    const normal = planArgumentBook(book);
    const narrow = planArgumentBook(book, limits);
    expect(narrow.packets.length).toBeGreaterThan(normal.packets.length);
    expect(narrow.accounting.formula_eligible).toBe(normal.accounting.formula_eligible);
    expect(narrow.accounting.discourse_eligible_lids).toBe(normal.accounting.discourse_eligible_lids);
    for (const packet of narrow.packets) {
      expect(new Set(packet.targets.map(target => target.windowId)).size).toBe(1);
      expect(packet.estimatedOutputTokens).toBeLessThanOrEqual(limits.maxOutputTokens);
      expect(Buffer.byteLength(renderArgumentPacket(packet, book.source, book.byLid))).toBeLessThanOrEqual(DEFAULT_ARGUMENT_BOOK_LIMITS.maxInputBytes);
    }
    const nested = bookFrom("# Collection\n\n## First\n\nAlpha.\n\n## Second\n\nBeta.\n");
    for (const window of planArgumentBook(nested).windows) {
      expect(new Set(window.leafLids.map(lid => lid.slice(0, lid.lastIndexOf(".")))).size).toBe(1);
    }
  });

  it("names the exact item and original LID if one indivisible citation cannot fit", () => {
    const long = bookFrom("# Chapter\n\n" + "证".repeat(10000));
    const leaf = long.lidNodes.at(-1)!;
    expect(() => planArgumentBook(long, { maxInputBytes: 4000 })).toThrow(
      new RegExp(`pass1-window-\\d+ exceeds packet limits at LID\\(s\\) ${leaf.lid}`),
    );
  });

  it("reports an empty manuscript before opening an executor queue", () => {
    expect(() => planArgumentBook(bookFrom("  \n\n"))).toThrow("no readable LIDs");
  });
});
