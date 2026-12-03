import type { AcceptedArgumentCandidate } from "./argument-book-candidates";
import { DEFAULT_ARGUMENT_BOOK_LIMITS, type ArgumentBookLimits, type ArgumentBookPlan } from "./argument-book-packets";
import type { GraphNode } from "./generated/GraphNode";
import type { LidNode } from "./generated/LidNode";
import {
  parsePass1LidStitchCandidate, PASS1_LID_STITCH_SCHEMA_VERSION, type Pass1LidStitchCandidateV1,
} from "./pass1-reduction";
import { estimateTokens, splitWindows, type Window } from "./window";

interface ProjectedNode {
  id: string;
  name: string;
  lid: string;
}

const MAX_PROJECTED_NODES_PER_SIDE = 8;

export interface ArgumentBoundaryTarget {
  id: string;
  left: ProjectedNode[];
  right: ProjectedNode[];
}

export interface ArgumentBoundaryPacket {
  id: string;
  targets: ArgumentBoundaryTarget[];
}

export function renderArgumentBoundaries(
  packet: ArgumentBoundaryPacket, source: string, byLid: ReadonlyMap<string, LidNode>,
): string {
  const lids = new Set(packet.targets.flatMap(target => [...target.left, ...target.right].map(node => node.lid)));
  const evidence = [...lids].map(lid => byLid.get(lid)!).sort((a, b) => a.span.start - b.span.start)
    .map(node => `[${node.lid}] ${source.slice(node.span.start, node.span.end)}`);
  return [
    `论证边界包 ${packet.id}`,
    '阅读每个目标两侧节点的原文。仅在原文明确支持时补充连接该目标左、右节点的局部语义边。相邻、相似或共用词汇不足以建立边。允许 edges 为空。',
    `提交 {"items":[{"id":"目标ID","candidate":{"version":"${PASS1_LID_STITCH_SCHEMA_VERSION}","edges":[]}}]}。每条边含 source,target（节点 id）,type（语义关系）,direction（directed 或 undirected）,scope（local）,weight（0 到 1）。`,
    JSON.stringify(packet.targets),
    ...evidence,
  ].join("\n");
}

/** An anthology byline identifies the enclosing article down through its subsections.
 * Without separate article provenance, follow the book's root chapters (or children of a single root). */
function publicationScopes(nodes: LidNode[], byLid: Map<string, LidNode>, source: string) {
  const roots = nodes.filter(node => node.children.length && node.path.length === 1);
  const scopes = new Set(roots.map(node => node.lid));
  if (roots.length === 1) {
    for (const child of roots[0].children) if (byLid.get(child)!.children.length) scopes.add(child);
  }
  for (const node of nodes) {
    if (node.children.length < 2) continue;
    const byline = byLid.get(node.children[1])!;
    if (byline.children.length) continue;
    const text = source.slice(byline.span.start, byline.span.end);
    if (/^\s*(?:>\s*)?(?:作者|authors?)\s*[：:].*\[(?:原文|original(?: article)?)\]\(https?:\/\//i.test(text)) {
      scopes.add(node.lid);
    }
  }
  return (lid: string) => {
    const path = byLid.get(lid)!.path.slice(0, -1);
    while (path.length) {
      const ancestor = path.join(".");
      if (scopes.has(ancestor)) return ancestor;
      path.pop();
    }
    return lid;
  };
}

function projection(
  nodes: GraphNode[], otherIds: Set<string>, window: Window, side: "left" | "right",
): ProjectedNode[] {
  const order = new Map(window.leafLids.map((lid, index) => [lid, index]));
  const sign = side === "left" ? -1 : 1;
  const result: ProjectedNode[] = [];
  for (const node of nodes) {
    // A node already present in the other accepted graph could have been linked there.
    if (otherIds.has(node.id)) continue;
    const anchors = node.source_lid ? [node.source_lid] : node.occurrences;
    const local = anchors.filter(lid => order.has(lid)).sort((a, b) => sign * (order.get(a)! - order.get(b)!));
    if (local.length) result.push({ id: node.id, name: node.name, lid: local[0] });
  }
  return result.sort((a, b) => sign * (order.get(a.lid)! - order.get(b.lid)!))
    .slice(0, MAX_PROJECTED_NODES_PER_SIDE);
}

/** Only new cuts inside an original Pass1 window can lose a previously observable local edge. */
export function planArgumentBoundaries(input: {
  book: { source: string; lidNodes: LidNode[] };
  plan: ArgumentBookPlan;
  accepted: ReadonlyMap<string, AcceptedArgumentCandidate>;
  limits?: Partial<ArgumentBookLimits>;
}): ArgumentBoundaryPacket[] {
  const { book, plan, accepted } = input;
  const limits = { ...DEFAULT_ARGUMENT_BOOK_LIMITS, ...input.limits };
  limits.maxOutputTokens = Math.min(limits.maxOutputTokens, DEFAULT_ARGUMENT_BOOK_LIMITS.maxOutputTokens);
  const byLid = new Map(book.lidNodes.map(node => [node.lid, node]));
  const scopeOf = publicationScopes(book.lidNodes, byLid, book.source);
  const originalOf = new Map<string, number>();
  for (const window of splitWindows(book.lidNodes, book.source)) {
    for (const lid of window.leafLids) originalOf.set(lid, window.id);
  }
  const graphs = new Map<number, GraphNode[]>();
  for (const packet of plan.packets) for (const target of packet.targets) {
    if (target.kind !== "pass1") continue;
    const result = accepted.get(target.id);
    if (result?.kind !== "pass1") throw new Error(`Boundary planning requires accepted ${target.id}`);
    graphs.set(target.windowId, result.candidate.nodes);
  }
  const packets: ArgumentBoundaryPacket[] = [];
  let current: ArgumentBoundaryPacket | undefined;
  let previousScope: string | undefined;
  let previousOriginal: number | undefined;
  const fits = (packet: ArgumentBoundaryPacket) => {
    const rendered = renderArgumentBoundaries(packet, book.source, byLid);
    // Reserve enough space for several fully identified edges per boundary.
    const output = packet.targets.reduce((sum, target) => sum + 192 + estimateTokens(target.id)
      + 4 * Math.max(...[...target.left, ...target.right].map(node => estimateTokens(node.id))), 8);
    return output <= limits.maxOutputTokens && estimateTokens(rendered) <= limits.maxInputTokens
      && Buffer.byteLength(rendered) <= limits.maxInputBytes;
  };
  for (let i = 1; i < plan.windows.length; i++) {
    const left = plan.windows[i - 1], right = plan.windows[i];
    const leftLid = left.leafLids.at(-1)!, rightLid = right.leafLids[0];
    const original = originalOf.get(leftLid), scope = scopeOf(leftLid);
    if (original !== originalOf.get(rightLid) || scope !== scopeOf(rightLid)) continue;
    const leftNodes = graphs.get(left.id)!, rightNodes = graphs.get(right.id)!;
    const leftPool = projection(leftNodes, new Set(rightNodes.map(node => node.id)), left, "left");
    const rightPool = projection(rightNodes, new Set(leftNodes.map(node => node.id)), right, "right");
    if (!leftPool.length || !rightPool.length) continue;
    const target: ArgumentBoundaryTarget = {
      id: `boundary-${left.id}-${right.id}`, left: [leftPool[0]], right: [rightPool[0]],
    };
    const singleton = { id: `stitch-${packets.length + 1}`, targets: [target] };
    if (!fits(singleton)) throw new Error(`Boundary ${target.id} exceeds packet limits at ${leftPool[0].lid} / ${rightPool[0].lid}`);
    // Show the nearest evidence first, increasing both sides while their complete LIDs fit.
    for (let index = 1; index < Math.max(leftPool.length, rightPool.length); index++) {
      for (const [side, pool] of [["left", leftPool], ["right", rightPool]] as const) {
        if (index >= pool.length) continue;
        target[side].push(pool[index]);
        if (!fits(singleton)) target[side].pop();
      }
    }
    if (current && previousScope === scope && previousOriginal === original &&
      fits({ id: current.id, targets: [...current.targets, target] })) {
      current.targets.push(target);
    } else {
      current = singleton;
      packets.push(current);
    }
    previousScope = scope;
    previousOriginal = original;
  }
  return packets;
}

export function validateArgumentBoundaries(targets: readonly ArgumentBoundaryTarget[], response: unknown): {
  accepted: { id: string; candidate: Pass1LidStitchCandidateV1 }[];
  rejected: { id: string; reason: string }[];
  unknownIds: string[];
} {
  const accepted: { id: string; candidate: Pass1LidStitchCandidateV1 }[] = [];
  const rejected: { id: string; reason: string }[] = [];
  if (typeof response === "string") {
    try { response = JSON.parse(response); } catch { response = undefined; }
  }
  const items = (response as { items?: unknown } | null)?.items;
  const rows = Array.isArray(items) ? items.filter(item => item && typeof item.id === "string") : [];
  const expected = new Set(targets.map(target => target.id));
  const unknownIds = [...new Set<string>(rows.map(item => item.id).filter(id => !expected.has(id)))];
  for (const target of targets) {
    try {
      const matches = rows.filter(item => item.id === target.id);
      if (matches.length !== 1) throw new Error(matches.length ? "duplicate boundary item" : "missing boundary item");
      const [row] = matches;
      if (!("candidate" in row) || Object.keys(row).length !== 2) throw new Error("expected {id,candidate}");
      const left = new Set(target.left.map(node => node.id)), right = new Set(target.right.map(node => node.id));
      const candidate = parsePass1LidStitchCandidate(row.candidate, [...left, ...right]);
      for (const edge of candidate.edges) {
        if (!(left.has(edge.source) && right.has(edge.target)) && !(right.has(edge.source) && left.has(edge.target))) {
          throw new Error(`Edge ${edge.source} → ${edge.target} must cross this boundary`);
        }
      }
      accepted.push({ id: target.id, candidate });
    } catch (error) {
      rejected.push({ id: target.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { accepted, rejected, unknownIds };
}
