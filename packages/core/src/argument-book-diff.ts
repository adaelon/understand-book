import { createHash } from "node:crypto";
import { z } from "zod";
import type { LidNode } from "./generated/LidNode";
import type { NodeKind } from "./generated/NodeKind";

export const LID_MIGRATION_MAP_VERSION = "lid_migration_map.v1" as const;

export type LidCorrespondenceStatus = "unchanged" | "modified" | "removed" | "unresolved";

export interface LidCorrespondenceEntry {
  status: LidCorrespondenceStatus;
  /** Required when status is unchanged or modified; omitted for removed or unresolved. */
  new_lid?: string;
  kind: LidNode["kind"];
}

export interface LidMigrationMapV1 {
  version: typeof LID_MIGRATION_MAP_VERSION;
  previous_book_id: string;
  previous_source_sha256: string;
  current_book_id: string;
  current_source_sha256: string;
  summary: {
    old_total: number;
    new_total: number;
    unchanged: number;
    modified: number;
    removed: number;
    unresolved: number;
    added: number;
  };
  /** Covers every container and leaf LID in the previous edition. */
  old_to_new: Record<string, LidCorrespondenceEntry>;
  /** New LIDs not pointed to by any unchanged or modified old node, in depth-first reading order. */
  added: string[];
}

const NodeKindZ = z.enum(["chapter", "section", "paragraph", "code", "table", "image", "formula"]);

export const LidCorrespondenceEntryZ = z
  .object({
    status: z.enum(["unchanged", "modified", "removed", "unresolved"]),
    new_lid: z.string().trim().min(1).optional(),
    kind: NodeKindZ,
  })
  .strict()
  .superRefine((entry, ctx) => {
    const expectsTarget = entry.status === "unchanged" || entry.status === "modified";
    if (expectsTarget && !entry.new_lid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `new_lid is required when status is ${entry.status}`,
      });
    }
    if (!expectsTarget && entry.new_lid !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `new_lid must be omitted when status is ${entry.status}`,
      });
    }
  });

export const LidMigrationMapV1Z = z
  .object({
    version: z.literal(LID_MIGRATION_MAP_VERSION),
    previous_book_id: z.string().trim().min(1),
    previous_source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    current_book_id: z.string().trim().min(1),
    current_source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    summary: z
      .object({
        old_total: z.number().int().nonnegative(),
        new_total: z.number().int().nonnegative(),
        unchanged: z.number().int().nonnegative(),
        modified: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
        unresolved: z.number().int().nonnegative(),
        added: z.number().int().nonnegative(),
      })
      .strict(),
    old_to_new: z.record(z.string().min(1), LidCorrespondenceEntryZ),
    added: z.array(z.string().trim().min(1)),
  })
  .strict();

export interface ArgumentBookDiffInput {
  previousBookId: string;
  currentBookId: string;
  oldBook: { source: string; lidNodes: readonly LidNode[] };
  newBook: { source: string; lidNodes: readonly LidNode[] };
}

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const BYLINE_URL_RE =
  /^\s*(?:>\s*)?(?:作者|authors?)\s*[：:][\s\S]*?\[(?:原文|original(?: article)?)\]\((https?:\/\/[^)\s]+)\)/iu;

const HTML_ANCHOR_ONLY_RE = /^\s*<a\s+id=["'][^"']+["']\s*>\s*<\/a>\s*$/iu;

function normalizeHeadingTitle(raw: string): string {
  return raw
    .replace(/^\s*#{1,6}\s*/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeBylineUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

interface IndexedTree {
  source: string;
  nodes: readonly LidNode[];
  byLid: Map<string, LidNode>;
  parentOf: Map<string, string>;
  roots: string[];
  leafText: Map<string, string>;
  leafKey: Map<string, string>;
  subtreeHash: Map<string, string>;
  containerTitle: Map<string, string>;
  externalUrl: Map<string, string>;
  uniqueLeafKeysInSubtree: Map<string, Set<string>>;
}

function indexBookTree(book: { source: string; lidNodes: readonly LidNode[] }): IndexedTree {
  const byLid = new Map<string, LidNode>();
  const parentOf = new Map<string, string>();
  for (const node of book.lidNodes) {
    byLid.set(node.lid, node);
  }
  for (const node of book.lidNodes) {
    for (const childLid of node.children) {
      parentOf.set(childLid, node.lid);
    }
  }
  const roots = book.lidNodes.filter(node => !parentOf.has(node.lid)).map(node => node.lid);

  const leafText = new Map<string, string>();
  const leafKey = new Map<string, string>();
  for (const node of book.lidNodes) {
    if (node.children.length === 0) {
      const text = book.source.slice(node.span.start, node.span.end);
      leafText.set(node.lid, text);
      leafKey.set(node.lid, `${node.kind}\0${text}`);
    }
  }

  const subtreeHash = new Map<string, string>();
  const containerTitle = new Map<string, string>();
  const externalUrl = new Map<string, string>();
  const uniqueLeafKeysInSubtree = new Map<string, Set<string>>();

  function compute(lid: string): { hash: string; leafCounts: Map<string, number> } {
    const node = byLid.get(lid)!;
    if (node.children.length === 0) {
      const text = leafText.get(lid)!;
      const hash = sha256(`L:${node.kind}:${text}`);
      subtreeHash.set(lid, hash);
      const counts = new Map<string, number>();
      if (!HTML_ANCHOR_ONLY_RE.test(text) && text.trim().length > 0) {
        counts.set(leafKey.get(lid)!, 1);
      }
      return { hash, leafCounts: counts };
    }

    const childHashes: string[] = [];
    const mergedCounts = new Map<string, number>();
    for (const childLid of node.children) {
      const childRes = compute(childLid);
      childHashes.push(childRes.hash);
      for (const [k, count] of childRes.leafCounts) {
        mergedCounts.set(k, (mergedCounts.get(k) ?? 0) + count);
      }
    }
    const hash = sha256(`C:${node.kind}:${childHashes.join(",")}`);
    subtreeHash.set(lid, hash);

    const firstChild = byLid.get(node.children[0]);
    if (firstChild && firstChild.children.length === 0) {
      containerTitle.set(lid, normalizeHeadingTitle(leafText.get(firstChild.lid)!));
    } else {
      containerTitle.set(lid, "");
    }

    const probeCount = Math.min(4, node.children.length);
    for (let i = 0; i < probeCount; i++) {
      const child = byLid.get(node.children[i]);
      if (!child || child.children.length > 0) continue;
      const match = BYLINE_URL_RE.exec(leafText.get(child.lid)!);
      if (match?.[1]) {
        externalUrl.set(lid, normalizeBylineUrl(match[1]));
        break;
      }
    }

    const uniqueKeys = new Set<string>();
    for (const [k, count] of mergedCounts) {
      if (count === 1) uniqueKeys.add(k);
    }
    uniqueLeafKeysInSubtree.set(lid, uniqueKeys);
    return { hash, leafCounts: mergedCounts };
  }

  for (const rootLid of roots) compute(rootLid);

  return {
    source: book.source,
    nodes: book.lidNodes,
    byLid,
    parentOf,
    roots,
    leafText,
    leafKey,
    subtreeHash,
    containerTitle,
    externalUrl,
    uniqueLeafKeysInSubtree,
  };
}

function uniqueMapFromEntries(entries: Iterable<[string, string]>): Map<string, string> {
  const counts = new Map<string, number>();
  const first = new Map<string, string>();
  for (const [lid, sig] of entries) {
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
    if (!first.has(sig)) first.set(sig, lid);
  }
  const unique = new Map<string, string>();
  for (const [sig, count] of counts) {
    if (count === 1) unique.set(sig, first.get(sig)!);
  }
  return unique;
}

/** Longest Increasing Subsequence over strictly increasing target indices. */
function longestIncreasingPairs(pairs: ReadonlyArray<{ oldIndex: number; newIndex: number }>): Array<{
  oldIndex: number;
  newIndex: number;
}> {
  if (pairs.length === 0) return [];
  const tails: number[] = [];
  const tailPairIdx: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);

  for (let i = 0; i < pairs.length; i++) {
    const val = pairs[i].newIndex;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = val;
    tailPairIdx[lo] = i;
    if (lo > 0) prev[i] = tailPairIdx[lo - 1];
  }

  const out: Array<{ oldIndex: number; newIndex: number }> = [];
  let cur = tailPairIdx[tails.length - 1];
  while (cur >= 0) {
    out.push(pairs[cur]);
    cur = prev[cur];
  }
  out.reverse();
  return out;
}

interface LeafItem {
  lid: string;
  kind: NodeKind;
  key: string;
}

type DirectSeqItem =
  | { type: "leaf"; leaf: LeafItem }
  | { type: "paired_container"; pairToken: string; oldLid: string; newLid: string };

function isCompatibleModifiedKind(oldKind: NodeKind, newKind: NodeKind): boolean {
  if (oldKind === newKind) return true;
  const headingKinds = new Set<NodeKind>(["chapter", "section"]);
  return headingKinds.has(oldKind) && headingKinds.has(newKind);
}

/**
 * Recursive Patience LCS over direct leaf items (plus in-order paired sub-containers as positional barriers).
 * Never guesses nearest-neighbor matches for unanchored duplicate leaves or multi-leaf rewrites.
 */
function alignDirectSequence(
  oldSeq: readonly DirectSeqItem[],
  newSeq: readonly DirectSeqItem[],
  recordLeaf: (oldLid: string, status: LidCorrespondenceStatus, newLid?: string) => void,
): void {
  if (oldSeq.length === 0) return;
  if (newSeq.length === 0) {
    for (const item of oldSeq) {
      if (item.type === "leaf") recordLeaf(item.leaf.lid, "removed");
    }
    return;
  }

  const tokenOf = (item: DirectSeqItem): string =>
    item.type === "paired_container" ? `C\0${item.pairToken}` : `L\0${item.leaf.key}`;

  const oldCounts = new Map<string, number>();
  const oldPos = new Map<string, number>();
  for (let i = 0; i < oldSeq.length; i++) {
    const tok = tokenOf(oldSeq[i]);
    oldCounts.set(tok, (oldCounts.get(tok) ?? 0) + 1);
    oldPos.set(tok, i);
  }
  const newCounts = new Map<string, number>();
  const newPos = new Map<string, number>();
  for (let j = 0; j < newSeq.length; j++) {
    const tok = tokenOf(newSeq[j]);
    newCounts.set(tok, (newCounts.get(tok) ?? 0) + 1);
    newPos.set(tok, j);
  }

  const candidatePairs: Array<{ oldIndex: number; newIndex: number }> = [];
  for (let i = 0; i < oldSeq.length; i++) {
    const tok = tokenOf(oldSeq[i]);
    if (oldCounts.get(tok) === 1 && newCounts.get(tok) === 1) {
      candidatePairs.push({ oldIndex: i, newIndex: newPos.get(tok)! });
    }
  }

  const anchors = longestIncreasingPairs(candidatePairs);
  if (anchors.length > 0) {
    let prevOld = 0;
    let prevNew = 0;
    for (const anchor of anchors) {
      alignDirectSequence(
        oldSeq.slice(prevOld, anchor.oldIndex),
        newSeq.slice(prevNew, anchor.newIndex),
        recordLeaf,
      );
      const oldAnchor = oldSeq[anchor.oldIndex];
      const newAnchor = newSeq[anchor.newIndex];
      if (oldAnchor.type === "leaf" && newAnchor.type === "leaf") {
        recordLeaf(oldAnchor.leaf.lid, "unchanged", newAnchor.leaf.lid);
      }
      prevOld = anchor.oldIndex + 1;
      prevNew = anchor.newIndex + 1;
    }
    alignDirectSequence(oldSeq.slice(prevOld), newSeq.slice(prevNew), recordLeaf);
    return;
  }

  // Base case: no unique anchors exist in (oldSeq, newSeq). Strip any out-of-order paired_container markers.
  const oldLeaves = oldSeq.filter((x): x is { type: "leaf"; leaf: LeafItem } => x.type === "leaf").map(x => x.leaf);
  const newLeaves = newSeq.filter((x): x is { type: "leaf"; leaf: LeafItem } => x.type === "leaf").map(x => x.leaf);
  if (oldLeaves.length === 0) return;
  if (newLeaves.length === 0) {
    for (const leaf of oldLeaves) recordLeaf(leaf.lid, "removed");
    return;
  }

  // Exact byte-for-byte sequence equality across the entire bounded interval
  if (
    oldLeaves.length === newLeaves.length &&
    oldLeaves.every((leaf, idx) => leaf.key === newLeaves[idx].key)
  ) {
    for (let idx = 0; idx < oldLeaves.length; idx++) {
      recordLeaf(oldLeaves[idx].lid, "unchanged", newLeaves[idx].lid);
    }
    return;
  }

  // Single-leaf replacement between tight anchors
  if (oldLeaves.length === 1 && newLeaves.length === 1) {
    if (isCompatibleModifiedKind(oldLeaves[0].kind, newLeaves[0].kind)) {
      recordLeaf(oldLeaves[0].lid, "modified", newLeaves[0].lid);
    } else {
      recordLeaf(oldLeaves[0].lid, "removed");
    }
    return;
  }

  // Multi-to-multi rewrite or duplicate leaves without unique bounding anchors -> unresolved (no guessing)
  for (const leaf of oldLeaves) {
    recordLeaf(leaf.lid, "unresolved");
  }
}

export function extractUnchangedLidMap(migration: LidMigrationMapV1): Map<string, string> {
  const map = new Map<string, string>();
  for (const [oldLid, entry] of Object.entries(migration.old_to_new)) {
    if (entry.status === "unchanged" && entry.new_lid) {
      map.set(oldLid, entry.new_lid);
    }
  }
  return map;
}

export function diffArgumentBookSources(input: ArgumentBookDiffInput): LidMigrationMapV1 {
  const oldTree = indexBookTree(input.oldBook);
  const newTree = indexBookTree(input.newBook);

  const oldToNewContainer = new Map<string, string>();
  const newToOldContainer = new Map<string, string>();
  const ambiguousUnpairedOldContainers = new Set<string>();

  const hasHierarchyConflict = (oldLid: string, newLid: string): boolean => {
    // Prevent pairing an ancestor of an already-paired node with a non-ancestor (or vice versa)
    // unless the child was explicitly relocated across sections (which is allowed at sibling/article level,
    // provided we never pair an ancestor with its own paired child's descendant!).
    let curNew: string | undefined = newTree.parentOf.get(newLid);
    while (curNew) {
      const pairedOld = newToOldContainer.get(curNew);
      if (pairedOld) {
        // If newLid's ancestor is paired to pairedOld, oldLid cannot be an ancestor of pairedOld.
        let ancOld: string | undefined = oldTree.parentOf.get(pairedOld);
        while (ancOld) {
          if (ancOld === oldLid) return true;
          ancOld = oldTree.parentOf.get(ancOld);
        }
      }
      curNew = newTree.parentOf.get(curNew);
    }
    let curOld: string | undefined = oldTree.parentOf.get(oldLid);
    while (curOld) {
      const pairedNew = oldToNewContainer.get(curOld);
      if (pairedNew) {
        let ancNew: string | undefined = newTree.parentOf.get(pairedNew);
        while (ancNew) {
          if (ancNew === newLid) return true;
          ancNew = newTree.parentOf.get(ancNew);
        }
      }
      curOld = oldTree.parentOf.get(curOld);
    }
    return false;
  };

  const pairContainers = (oldLid: string, newLid: string): boolean => {
    if (oldToNewContainer.has(oldLid) || newToOldContainer.has(newLid)) return false;
    const oldNode = oldTree.byLid.get(oldLid);
    const newNode = newTree.byLid.get(newLid);
    if (!oldNode || !newNode || oldNode.children.length === 0 || newNode.children.length === 0) return false;
    if (hasHierarchyConflict(oldLid, newLid)) return false;
    oldToNewContainer.set(oldLid, newLid);
    newToOldContainer.set(newLid, oldLid);
    if (oldTree.subtreeHash.get(oldLid) === newTree.subtreeHash.get(newLid)) {
      pairIdenticalSubtreeContainers(oldLid, newLid);
    }
    return true;
  };

  function pairIdenticalSubtreeContainers(oldLid: string, newLid: string): void {
    const oldNode = oldTree.byLid.get(oldLid)!;
    const newNode = newTree.byLid.get(newLid)!;
    if (oldNode.children.length !== newNode.children.length) return;
    for (let i = 0; i < oldNode.children.length; i++) {
      const oc = oldTree.byLid.get(oldNode.children[i])!;
      const nc = newTree.byLid.get(newNode.children[i])!;
      if (oc.children.length > 0 && nc.children.length > 0) {
        if (!oldToNewContainer.has(oc.lid) && !newToOldContainer.has(nc.lid)) {
          oldToNewContainer.set(oc.lid, nc.lid);
          newToOldContainer.set(nc.lid, oc.lid);
        }
        if (oldToNewContainer.get(oc.lid) === nc.lid) {
          pairIdenticalSubtreeContainers(oc.lid, nc.lid);
        }
      }
    }
  }

  const oldContainers = oldTree.nodes.filter(n => n.children.length > 0).sort((a, b) => a.path.length - b.path.length);
  const newContainers = newTree.nodes.filter(n => n.children.length > 0).sort((a, b) => a.path.length - b.path.length);

  // Pass 1a: Strong external signature (anthology original article URL)
  const uniqueOldUrls = uniqueMapFromEntries(oldTree.externalUrl.entries());
  const uniqueNewUrls = uniqueMapFromEntries(newTree.externalUrl.entries());
  for (const [url, oldLid] of uniqueOldUrls) {
    const newLid = uniqueNewUrls.get(url);
    if (newLid) pairContainers(oldLid, newLid);
  }

  // Pass 1b: Global unique subtree Merkle hash (top-down so large unchanged Parts match in one step)
  const uniqueOldHashes = uniqueMapFromEntries(
    oldContainers.map(n => [n.lid, oldTree.subtreeHash.get(n.lid)!]),
  );
  const uniqueNewHashes = uniqueMapFromEntries(
    newContainers.map(n => [n.lid, newTree.subtreeHash.get(n.lid)!]),
  );
  for (const oldNode of oldContainers) {
    if (oldToNewContainer.has(oldNode.lid)) continue;
    const h = oldTree.subtreeHash.get(oldNode.lid)!;
    if (uniqueOldHashes.get(h) !== oldNode.lid) continue;
    const newLid = uniqueNewHashes.get(h);
    if (newLid && !newToOldContainer.has(newLid)) {
      pairContainers(oldNode.lid, newLid);
    }
  }

  // Pass 1c: Single top-level root container pairing + top-down scoped container matching
  const oldRootContainers = oldTree.roots.filter(lid => oldTree.byLid.get(lid)!.children.length > 0);
  const newRootContainers = newTree.roots.filter(lid => newTree.byLid.get(lid)!.children.length > 0);
  if (oldRootContainers.length === 1 && newRootContainers.length === 1) {
    pairContainers(oldRootContainers[0], newRootContainers[0]);
  }

  const pairChildContainersWithinScope = (oldChildContainers: string[], newChildContainers: string[]): string[] => {
    const newlyPairedOld: string[] = [];

    // 1) Scoped unique subtree_sha256
    const remOld1 = oldChildContainers.filter(lid => !oldToNewContainer.has(lid));
    const remNew1 = newChildContainers.filter(lid => !newToOldContainer.has(lid));
    const scopedOldHash = uniqueMapFromEntries(remOld1.map(lid => [lid, oldTree.subtreeHash.get(lid)!]));
    const scopedNewHash = uniqueMapFromEntries(remNew1.map(lid => [lid, newTree.subtreeHash.get(lid)!]));
    for (const [h, oLid] of scopedOldHash) {
      const nLid = scopedNewHash.get(h);
      if (nLid && pairContainers(oLid, nLid)) newlyPairedOld.push(oLid);
    }

    // 2) Scoped unique non-empty normalized heading title (provided neither has a conflicting distinct external URL)
    const remOld2 = oldChildContainers.filter(lid => !oldToNewContainer.has(lid));
    const remNew2 = newChildContainers.filter(lid => !newToOldContainer.has(lid));
    const scopedOldTitle = uniqueMapFromEntries(
      remOld2
        .map(lid => [lid, oldTree.containerTitle.get(lid) ?? ""] as [string, string])
        .filter(([, t]) => t.length > 0),
    );
    const scopedNewTitle = uniqueMapFromEntries(
      remNew2
        .map(lid => [lid, newTree.containerTitle.get(lid) ?? ""] as [string, string])
        .filter(([, t]) => t.length > 0),
    );
    for (const [title, oLid] of scopedOldTitle) {
      const nLid = scopedNewTitle.get(title);
      if (!nLid) continue;
      const oUrl = oldTree.externalUrl.get(oLid);
      const nUrl = newTree.externalUrl.get(nLid);
      if (oUrl && nUrl && oUrl !== nUrl) continue;
      if (pairContainers(oLid, nLid)) newlyPairedOld.push(oLid);
    }

    // 3) Leaf-overlap & heading similarity matching (strictly greater than second-best candidate)
    const remOld3 = oldChildContainers.filter(lid => !oldToNewContainer.has(lid));
    const remNew3 = newChildContainers.filter(lid => !newToOldContainer.has(lid));
    if (remOld3.length > 0 && remNew3.length > 0) {
      interface ScoredCandidate {
        oldLid: string;
        newLid: string;
        score: number;
      }
      const candidates: ScoredCandidate[] = [];
      const bestForOld = new Map<string, { best: number; second: number }>();
      const bestForNew = new Map<string, { best: number; second: number }>();

      const recordScore = (map: Map<string, { best: number; second: number }>, key: string, score: number) => {
        const cur = map.get(key);
        if (!cur) map.set(key, { best: score, second: -1 });
        else if (score > cur.best) map.set(key, { best: score, second: cur.best });
        else if (score > cur.second) cur.second = score;
      };

      for (const oLid of remOld3) {
        const oUrl = oldTree.externalUrl.get(oLid);
        const oTitle = oldTree.containerTitle.get(oLid) ?? "";
        const oLeaves = oldTree.uniqueLeafKeysInSubtree.get(oLid)!;
        for (const nLid of remNew3) {
          const nUrl = newTree.externalUrl.get(nLid);
          if (oUrl && nUrl && oUrl !== nUrl) continue;
          const nTitle = newTree.containerTitle.get(nLid) ?? "";
          const nLeaves = newTree.uniqueLeafKeysInSubtree.get(nLid)!;

          let shared = 0;
          const smaller = oLeaves.size <= nLeaves.size ? oLeaves : nLeaves;
          const larger = oLeaves.size <= nLeaves.size ? nLeaves : oLeaves;
          for (const k of smaller) if (larger.has(k)) shared++;

          const minSize = Math.min(oLeaves.size, nLeaves.size);
          const maxSize = Math.max(oLeaves.size, nLeaves.size);
          const overlapRatio = minSize > 0 ? shared / minSize : 0;
          const jaccard = maxSize > 0 ? shared / maxSize : 0;
          const exactTitle = oTitle.length > 0 && oTitle === nTitle;

          const qualifies =
            (exactTitle && shared >= 1) ||
            (shared >= 2 && overlapRatio >= 0.5) ||
            (minSize === 1 && maxSize <= 2 && shared === 1 && overlapRatio === 1);
          if (!qualifies) continue;

          const score = overlapRatio * 0.6 + jaccard * 0.3 + (exactTitle ? 0.25 : 0);
          candidates.push({ oldLid: oLid, newLid: nLid, score });
          recordScore(bestForOld, oLid, score);
          recordScore(bestForNew, nLid, score);
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (oldToNewContainer.has(cand.oldLid) || newToOldContainer.has(cand.newLid)) continue;
        const oStats = bestForOld.get(cand.oldLid)!;
        const nStats = bestForNew.get(cand.newLid)!;
        if (cand.score <= oStats.second + 1e-9 || cand.score <= nStats.second + 1e-9) {
          ambiguousUnpairedOldContainers.add(cand.oldLid);
          continue;
        }
        if (pairContainers(cand.oldLid, cand.newLid)) newlyPairedOld.push(cand.oldLid);
      }
    }

    return newlyPairedOld;
  };

  // Seed top-level virtual root scope, then BFS down all paired containers
  pairChildContainersWithinScope(oldRootContainers, newRootContainers);
  const queue: string[] = [...oldToNewContainer.keys()].sort(
    (a, b) => oldTree.byLid.get(a)!.path.length - oldTree.byLid.get(b)!.path.length,
  );
  const visitedQueue = new Set<string>();
  while (queue.length > 0) {
    const oLid = queue.shift()!;
    if (visitedQueue.has(oLid)) continue;
    visitedQueue.add(oLid);
    const nLid = oldToNewContainer.get(oLid);
    if (!nLid) continue;
    const oSub = oldTree.byLid.get(oLid)!.children.filter(c => oldTree.byLid.get(c)!.children.length > 0);
    const nSub = newTree.byLid.get(nLid)!.children.filter(c => newTree.byLid.get(c)!.children.length > 0);
    if (oSub.length > 0 && nSub.length > 0) {
      const addedPairs = pairChildContainersWithinScope(oSub, nSub);
      for (const childOld of addedPairs) queue.push(childOld);
    }
    for (const childOld of oSub) {
      if (oldToNewContainer.has(childOld) && !visitedQueue.has(childOld)) queue.push(childOld);
    }
  }

  // Stage 2: Align direct leaves inside virtual root and inside every paired container
  const oldToNew: Record<string, LidCorrespondenceEntry> = {};
  const recordLeaf = (oldLid: string, status: LidCorrespondenceStatus, newLid?: string) => {
    const node = oldTree.byLid.get(oldLid)!;
    oldToNew[oldLid] = newLid ? { status, new_lid: newLid, kind: node.kind } : { status, kind: node.kind };
  };

  const alignChildrenOfPairedScope = (oldChildren: readonly string[], newChildren: readonly string[]) => {
    const newChildSet = new Set(newChildren);
    const buildSeq = (children: readonly string[], isOld: boolean): DirectSeqItem[] => {
      const tree = isOld ? oldTree : newTree;
      const seq: DirectSeqItem[] = [];
      for (const childLid of children) {
        const node = tree.byLid.get(childLid)!;
        if (node.children.length === 0) {
          seq.push({
            type: "leaf",
            leaf: { lid: childLid, kind: node.kind, key: tree.leafKey.get(childLid)! },
          });
        } else {
          const counterpart = isOld ? oldToNewContainer.get(childLid) : newToOldContainer.get(childLid);
          const oldSide = isOld ? childLid : counterpart;
          const newSide = isOld ? counterpart : childLid;
          // Only include sub-containers paired within THIS same parent scope as positional barriers
          if (oldSide && newSide && newChildSet.has(newSide) && oldChildren.includes(oldSide)) {
            seq.push({ type: "paired_container", pairToken: `${oldSide}->${newSide}`, oldLid: oldSide, newLid: newSide });
          }
        }
      }
      return seq;
    };

    alignDirectSequence(buildSeq(oldChildren, true), buildSeq(newChildren, false), recordLeaf);
  };

  // Virtual root direct leaves (e.g., preamble paragraphs outside any heading)
  alignChildrenOfPairedScope(oldTree.roots, newTree.roots);

  // Every paired container: fast-path identical subtrees, otherwise align direct children
  for (const [oldLid, newLid] of oldToNewContainer) {
    const oldNode = oldTree.byLid.get(oldLid)!;
    const newNode = newTree.byLid.get(newLid)!;
    if (
      oldTree.subtreeHash.get(oldLid) === newTree.subtreeHash.get(newLid) &&
      oldNode.children.length === newNode.children.length
    ) {
      for (let i = 0; i < oldNode.children.length; i++) {
        const oc = oldTree.byLid.get(oldNode.children[i])!;
        const nc = newTree.byLid.get(newNode.children[i])!;
        if (oc.children.length === 0 && nc.children.length === 0 && !oldToNew[oc.lid]) {
          recordLeaf(oc.lid, "unchanged", nc.lid);
        }
      }
    } else {
      alignChildrenOfPairedScope(oldNode.children, newNode.children);
    }
  }

  // Mark descendants of unpaired old containers as removed (or unresolved if container match was ambiguous)
  function markUnpairedSubtree(lid: string, inheritedAmbiguous: boolean): void {
    const node = oldTree.byLid.get(lid)!;
    const isAmbig = inheritedAmbiguous || ambiguousUnpairedOldContainers.has(lid);
    if (node.children.length === 0) {
      if (!oldToNew[lid]) {
        recordLeaf(lid, isAmbig ? "unresolved" : "removed");
      }
      return;
    }
    if (!oldToNewContainer.has(lid)) {
      for (const childLid of node.children) markUnpairedSubtree(childLid, isAmbig);
      oldToNew[lid] = { status: isAmbig ? "unresolved" : "removed", kind: node.kind };
    } else {
      for (const childLid of node.children) {
        const child = oldTree.byLid.get(childLid)!;
        if (child.children.length > 0 && !oldToNewContainer.has(childLid)) {
          markUnpairedSubtree(childLid, false);
        }
      }
    }
  }

  for (const rootLid of oldTree.roots) {
    markUnpairedSubtree(rootLid, false);
  }

  // Bottom-up container status resolution for all paired containers
  const pairedBottomUp = [...oldToNewContainer.keys()].sort(
    (a, b) => oldTree.byLid.get(b)!.path.length - oldTree.byLid.get(a)!.path.length,
  );
  for (const oldLid of pairedBottomUp) {
    const newLid = oldToNewContainer.get(oldLid)!;
    const oldNode = oldTree.byLid.get(oldLid)!;
    const newNode = newTree.byLid.get(newLid)!;
    const allChildrenUnchangedInOrder =
      oldNode.kind === newNode.kind &&
      oldNode.children.length === newNode.children.length &&
      oldNode.children.every((childOldLid, idx) => {
        const entry = oldToNew[childOldLid];
        return entry?.status === "unchanged" && entry.new_lid === newNode.children[idx];
      });
    oldToNew[oldLid] = {
      status: allChildrenUnchangedInOrder ? "unchanged" : "modified",
      new_lid: newLid,
      kind: oldNode.kind,
    };
  }

  // Assemble ordered old_to_new, added list, and summary counts
  const orderedOldToNew: Record<string, LidCorrespondenceEntry> = {};
  const claimedNewLids = new Set<string>();
  let unchanged = 0;
  let modified = 0;
  let removed = 0;
  let unresolved = 0;

  for (const oldNode of oldTree.nodes) {
    const entry = oldToNew[oldNode.lid] ?? { status: "removed" as const, kind: oldNode.kind };
    orderedOldToNew[oldNode.lid] = entry;
    if (entry.status === "unchanged") {
      unchanged++;
      claimedNewLids.add(entry.new_lid!);
    } else if (entry.status === "modified") {
      modified++;
      claimedNewLids.add(entry.new_lid!);
    } else if (entry.status === "removed") {
      removed++;
    } else {
      unresolved++;
    }
  }

  const added: string[] = [];
  for (const newNode of newTree.nodes) {
    if (!claimedNewLids.has(newNode.lid)) added.push(newNode.lid);
  }

  const result: LidMigrationMapV1 = {
    version: LID_MIGRATION_MAP_VERSION,
    previous_book_id: input.previousBookId,
    previous_source_sha256: sha256(input.oldBook.source),
    current_book_id: input.currentBookId,
    current_source_sha256: sha256(input.newBook.source),
    summary: {
      old_total: oldTree.nodes.length,
      new_total: newTree.nodes.length,
      unchanged,
      modified,
      removed,
      unresolved,
      added: added.length,
    },
    old_to_new: orderedOldToNew,
    added,
  };

  return LidMigrationMapV1Z.parse(result);
}
