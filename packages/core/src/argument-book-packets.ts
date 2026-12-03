import { renderArgumentCandidateInstructions } from "./argument-book-candidates";
import { TECHNICAL_LEARNING_PROFILE } from "./content-profile";
import { CODEX_EXECUTOR_TRANSPORT_PROFILE_V2, createCandidateTransportContract } from "./executor-transport";
import type { LidNode } from "./generated/LidNode";
import {
  analyzeProfileSidecarSemanticUnits,
  DEFAULT_DISCOURSE_GROUP_LIDS,
  type ProfileSidecarRoutingAccountingV1,
  type ProfileSidecarSemanticPacketV2,
} from "./profile-sidecar-router";
import { estimateTokens, splitWindows, type Window } from "./window";

interface TargetScope {
  id: string;
  windowId: number;
  visibleLids: string[];
}

type SidecarTarget<Kind extends string> = TargetScope & { kind: Kind; sidecar: Omit<ProfileSidecarSemanticPacketV2, "text"> };
export type ArgumentBookTarget = (TargetScope & { kind: "pass1" }) | SidecarTarget<"discourse"> | SidecarTarget<"formula">;

export interface ArgumentBookPacket {
  id: string;
  targets: ArgumentBookTarget[];
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
}

export interface ArgumentBookPlan {
  windows: Window[];
  packets: ArgumentBookPacket[];
  accounting: ProfileSidecarRoutingAccountingV1;
}

export interface ArgumentBookLimits {
  maxInputTokens: number;
  maxInputBytes: number;
  maxOutputTokens: number;
}

const transport = createCandidateTransportContract(CODEX_EXECUTOR_TRANSPORT_PROFILE_V2);
export const DEFAULT_ARGUMENT_BOOK_LIMITS: Readonly<ArgumentBookLimits> = {
  maxInputTokens: 12_000,
  maxInputBytes: 64 * 1024,
  maxOutputTokens: transport.candidate_value_max_estimated_tokens,
};

type PacketView = Pick<ArgumentBookPacket, "id" | "targets">;

/** Keep the evidence permissions per item even when sibling tasks share a source block. */
export function renderArgumentPacket(
  packet: PacketView,
  source: string,
  byLid: ReadonlyMap<string, LidNode>,
): string {
  const lids = new Set(packet.targets.flatMap(target => target.visibleLids));
  const nodes = [...lids].map(lid => {
    const node = byLid.get(lid);
    if (!node) throw new Error(`Argument packet ${packet.id} references unknown LID ${lid}`);
    return node;
  }).sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
  const scopes = packet.targets.map(target => ({
    id: target.id,
    kind: target.kind,
    visible_lids: target.visibleLids,
    ...(target.kind === "discourse" ? {
      discourse_lids: target.sidecar.discourse_lids,
      math_anchor_lids: target.sidecar.math_anchor_lids,
    } : target.kind === "formula" ? { formula_lids: target.sidecar.formula_lids } : {}),
  }));
  const sourceBlocks = nodes.map(node => `[${node.lid}] ${source.slice(node.span.start, node.span.end)}`);
  return [
    `Packet ${packet.id}`,
    renderArgumentCandidateInstructions(packet.targets),
    JSON.stringify(scopes),
    "Shared source in reading order",
    ...sourceBlocks,
  ].join("\n");
}

function pass1Target(windowId: number, visibleLids: string[]): ArgumentBookTarget {
  return { id: `pass1-window-${windowId}`, kind: "pass1", windowId, visibleLids };
}

/** Reserve room for a small graph, a discourse/math item per routed anchor, and a grounded formula explanation. */
function outputTokens(target: ArgumentBookTarget, textTokens: ReadonlyMap<string, number>): number {
  const envelope = 20 + estimateTokens(target.id);
  if (target.kind === "formula") return envelope + 320;
  if (target.kind === "discourse") {
    return envelope + 120 * target.sidecar.discourse_lids.length + 140 * target.sidecar.math_anchor_lids.length;
  }
  const bodyTokens = target.visibleLids.reduce((sum, lid) => sum + textTokens.get(lid)!, 0);
  return envelope + 96 + target.visibleLids.length * 24 + Math.ceil(bodyTokens / 8);
}

function packetWithinLimits(
  packet: ArgumentBookPacket, source: string, byLid: ReadonlyMap<string, LidNode>, limits: ArgumentBookLimits,
): boolean {
  if (packet.estimatedOutputTokens > limits.maxOutputTokens) return false;
  const rendered = renderArgumentPacket(packet, source, byLid);
  packet.estimatedInputTokens = estimateTokens(rendered);
  return packet.estimatedInputTokens <= limits.maxInputTokens && Buffer.byteLength(rendered, "utf8") <= limits.maxInputBytes;
}

function oversize(target: ArgumentBookTarget): Error {
  return new Error(`Argument item ${target.id} exceeds packet limits at LID(s) ${target.visibleLids.join(", ")}`);
}

/** Split at a real section or leaf boundary before routing. This gives every local graph one original scope. */
function argumentWindows(
  book: { source: string; lidNodes: LidNode[] },
  byLid: Map<string, LidNode>,
  textTokens: Map<string, number>,
  limits: ArgumentBookLimits,
): Window[] {
  const result: Window[] = [];
  const base = splitWindows(book.lidNodes, book.source);
  for (const window of base) {
    let leaves: string[] = [];
    let parent: string | undefined;
    const flush = () => {
      if (!leaves.length) return;
      const spans: Window["spans"] = [];
      for (const lid of leaves) {
        const span = byLid.get(lid)!.span;
        const previous = spans.at(-1);
        if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
        else spans.push({ ...span });
      }
      result.push({
        id: result.length, leafLids: leaves, tokens: leaves.reduce((sum, lid) => sum + textTokens.get(lid)!, 0),
        spans, overBudget: false,
      });
      leaves = [];
    };
    const fitsGraph = (lids: string[]) => {
      const target = pass1Target(result.length, lids);
      const packet = { id: `local-${3 * textTokens.size}`, targets: [target], estimatedInputTokens: 0, estimatedOutputTokens: 8 + outputTokens(target, textTokens) };
      return packetWithinLimits(packet, book.source, byLid, limits);
    };
    for (const lid of window.leafLids) {
      const nextParent = lid.slice(0, Math.max(0, lid.lastIndexOf(".")));
      if (leaves.length && (nextParent !== parent || !fitsGraph([...leaves, lid]))) flush();
      if (!leaves.length && !fitsGraph([lid])) throw oversize(pass1Target(result.length, [lid]));
      leaves.push(lid);
      parent = nextParent;
    }
    flush();
  }
  return result;
}

export function planArgumentBook(
  book: { source: string; lidNodes: LidNode[] },
  overrides: Partial<ArgumentBookLimits> = {},
): ArgumentBookPlan {
  const limits = { ...DEFAULT_ARGUMENT_BOOK_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive safe integer`);
  }
  limits.maxOutputTokens = Math.min(limits.maxOutputTokens, transport.candidate_value_max_estimated_tokens);
  const byLid = new Map(book.lidNodes.map(node => [node.lid, node]));
  const textTokens = new Map(book.lidNodes.filter(node => !node.children.length).map(node =>
    [node.lid, estimateTokens(book.source.slice(node.span.start, node.span.end))]));
  const windows = argumentWindows(book, byLid, textTokens, limits);
  if (!windows.length) throw new Error("Argument book source contains no readable LIDs");
  const windowOf = new Map<string, number>();
  const targets = windows.map(window => {
    for (const lid of window.leafLids) windowOf.set(lid, window.id);
    return [pass1Target(window.id, window.leafLids)];
  });
  const routingOptions = {
    windows, byLid, source: book.source, content_profile: TECHNICAL_LEARNING_PROFILE,
    max_discourse_group_lids: Math.min(DEFAULT_DISCOURSE_GROUP_LIDS, Math.max(1, Math.floor((limits.maxOutputTokens - 64) / 260))),
    max_discourse_input_tokens: Math.max(1, Math.min(6000, Math.floor(limits.maxInputTokens / 2), Math.floor(limits.maxInputBytes / 5))),
    allow_over_limit_packets: true,
  };
  const routed = analyzeProfileSidecarSemanticUnits(routingOptions);
  function sidecarTarget(item: ProfileSidecarSemanticPacketV2): ArgumentBookTarget {
    const { text: _text, ...sidecar } = item;
    const anchor = sidecar.discourse_lids[0] ?? sidecar.formula_lids[0];
    const windowId = windowOf.get(anchor)!;
    return {
      id: item.work_unit_id, windowId, visibleLids: sidecar.visible_lids,
      kind: item.unit_kind === "profile_sidecar_discourse" ? "discourse" : "formula", sidecar,
    };
  }
  for (const item of Object.values(routed.packets)) {
    const target = sidecarTarget(item);
    targets[target.windowId].push(target);
  }
  function start(target: ArgumentBookTarget): number {
    const lid = target.kind === "pass1" ? target.visibleLids[0] : target.sidecar.discourse_lids[0] ?? target.sidecar.formula_lids[0];
    return byLid.get(lid)!.span.start;
  }
  const packets: ArgumentBookPacket[] = [];
  for (const group of targets) {
    const pending = group.sort((a, b) => start(a) - start(b)).reverse();
    let current: ArgumentBookPacket | undefined;
    while (pending.length) {
      const target = pending.pop()!;
      const reserve = outputTokens(target, textTokens);
      const next = {
        id: `local-${packets.length + 1}`, targets: [...(current?.targets ?? []), target],
        estimatedInputTokens: 0, estimatedOutputTokens: (current?.estimatedOutputTokens ?? 8) + reserve,
      };
      if (packetWithinLimits(next, book.source, byLid, limits)) {
        current = next;
        continue;
      }
      if (current) {
        packets.push(current);
        current = undefined;
        pending.push(target);
        continue;
      }
      // The exact combined prompt can cost more than the router's original estimate.
      // Re-route the same anchors to derive their individual trusted evidence whitelists.
      if (target.kind === "discourse" && target.sidecar.discourse_lids.length > 1) {
        const anchors = target.sidecar.discourse_lids;
        const split = analyzeProfileSidecarSemanticUnits({
          ...routingOptions,
          windows: [{ ...windows[target.windowId], leafLids: anchors }],
          max_discourse_group_lids: Math.ceil(anchors.length / 2),
        });
        const parts = Object.values(split.packets).map(sidecarTarget);
        routed.accounting.discourse_groups += parts.length - 1;
        pending.push(...parts.reverse());
        continue;
      }
      throw oversize(target);
    }
    if (current) packets.push(current);
  }
  return { windows, packets, accounting: routed.accounting };
}
