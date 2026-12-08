import type {
  AnchoredText,
  BookStructureKeyStop,
  BookStructureSpineRole,
  BookStructureSpineUnit,
} from "./book-structure";
import type { TechnicalLearningDiscourseItem } from "./discourse-index";
import type { FormulaSemanticsBuildCandidate } from "./formula-semantics";
import type { EvidenceTarget } from "./generated/EvidenceTarget";
import type { FormulaSemantics } from "./generated/FormulaSemantics";
import type { GraphEdge } from "./generated/GraphEdge";
import type { GraphNode } from "./generated/GraphNode";
import type { JointEvidenceMember } from "./generated/JointEvidenceMember";
import type { MathStructureCandidate, MathStructureItem } from "./math-structure";
import type { Pass1Output } from "./merge";

/** Canonical edge deduplication key matching merge.ts (undirected endpoints sorted). */
export function graphEdgeKey(edge: Pick<GraphEdge, "source" | "target" | "type" | "direction">): string {
  let s = edge.source;
  let t = edge.target;
  if (edge.direction === "undirected" && s > t) [s, t] = [t, s];
  return `${s} ${t} ${edge.type} ${edge.direction}`;
}

/**
 * Single-pass replacement of exact LID tokens inside structured IDs (such as `claim:1.9.32.4:slug`
 * or `unit:1.9:fragment:0180`). Never matches a prefix/suffix of a longer dotted LID and never double-shifts.
 */
export function rebindEmbeddedLidTokens(raw: string, lidMap: ReadonlyMap<string, string>): string {
  // Match maximal dotted numeric runs not adjacent to digits or dots.
  return raw.replace(/(?<![\d.])([1-9]\d*(?:\.[1-9]\d*)*)(?![\d.])/g, (token, _g1, offset: number, full: string) => {
    const prev = offset > 0 ? full[offset - 1] : "";
    const nextIdx = offset + token.length;
    const next = nextIdx < full.length ? full[nextIdx] : "";
    const isDotted = token.includes(".");
    const allowedBoundary = isDotted ? /^$|^[:#/_~-]$/ : /^$|^[:#/]$/;
    if (!allowedBoundary.test(prev) || !allowedBoundary.test(next)) return token;
    return lidMap.get(token) ?? token;
  });
}

/**
 * Rewrite embedded LID coordinates in a BookStructureKeyStop ID, handling both plaintext segments
 * (e.g. `unit:1.9:fragment:0180`) and URL-encoded `#` fragments (e.g. `#claim%3A1.9.32.9.4.8%3Aslug`).
 */
export function rebindKeyStopId(stopId: string, lidMap: ReadonlyMap<string, string>): string {
  const parts = stopId.split("#");
  return parts
    .map(part => {
      if (part.includes("%")) {
        try {
          const decoded = decodeURIComponent(part);
          const rebound = rebindEmbeddedLidTokens(decoded, lidMap);
          return rebound === decoded ? part : encodeURIComponent(rebound);
        } catch {
          return rebindEmbeddedLidTokens(part, lidMap);
        }
      }
      return rebindEmbeddedLidTokens(part, lidMap);
    })
    .join("#");
}

function mapLidList(
  lids: readonly string[],
  lidMap: ReadonlyMap<string, string>,
  allowedOldLids?: ReadonlySet<string>,
): string[] | null {
  const out: string[] = [];
  for (const lid of lids) {
    if (allowedOldLids && !allowedOldLids.has(lid)) return null;
    const mapped = lidMap.get(lid);
    if (!mapped) return null;
    out.push(mapped);
  }
  return out;
}

function rebindEvidenceTarget(
  target: EvidenceTarget,
  lidMap: ReadonlyMap<string, string>,
  newBookId?: string,
): EvidenceTarget | null {
  if (target.kind === "text") {
    const newLid = lidMap.get(target.text_range.lid);
    if (!newLid) return null;
    return {
      ...target,
      publication: newBookId ? { ...target.publication, book_id: newBookId } : target.publication,
      text_range: { ...target.text_range, lid: newLid },
    };
  }
  if (target.kind === "joint") {
    const members = rebindJointEvidenceMembers(target.members, lidMap, newBookId);
    if (!members) return null;
    return { kind: "joint", members };
  }
  return newBookId
    ? { ...target, publication: { ...target.publication, book_id: newBookId } }
    : target;
}

export function rebindJointEvidenceMembers(
  members: readonly JointEvidenceMember[] | undefined,
  lidMap: ReadonlyMap<string, string>,
  newBookId?: string,
): JointEvidenceMember[] | undefined | null {
  if (members === undefined) return undefined;
  const out: JointEvidenceMember[] = [];
  for (const member of members) {
    const target = rebindEvidenceTarget(member.target, lidMap, newBookId);
    if (!target) return null;
    out.push({ ...member, target });
  }
  return out;
}

export interface RebindWindowPass1Input {
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
  oldWindowLids: ReadonlySet<string>;
  unchangedMap: ReadonlyMap<string, string>;
  /** Exact edge keys belonging to this window when incremental_provenance.json is available. */
  allowedEdgeKeys?: ReadonlySet<string>;
  /** Optional edge keys to exclude (e.g. pure cross-window boundary edges in provenance-less v1). */
  excludedEdgeKeys?: ReadonlySet<string>;
  newBookId?: string;
}

export interface ReboundWindowPass1Result {
  output: Pass1Output;
  nodeIdMap: Map<string, string>;
  selectedOldEdgeKeys: string[];
}

/**
 * Strip and rebind a single unchanged Pass1 window from a merged base.json graph.
 * - `entity` / `concept` nodes keep their semantic `id` and retain only occurrences inside `oldWindowLids`.
 * - `claim` nodes inside `oldWindowLids` have `source_lid` and embedded LID tokens in `id` rebound.
 * - Local edges are retained iff both endpoints belong to this window's extracted node set (or `allowedEdgeKeys`).
 */
export function rebindWindowPass1Graph(input: RebindWindowPass1Input): ReboundWindowPass1Result | null {
  const { nodes, edges, oldWindowLids, unchangedMap, allowedEdgeKeys, excludedEdgeKeys, newBookId } = input;
  const reboundNodes: GraphNode[] = [];
  const nodeIdMap = new Map<string, string>();
  const usedNewNodeIds = new Set<string>();

  for (const node of nodes) {
    if (node.type === "claim") {
      if (!node.source_lid || !oldWindowLids.has(node.source_lid)) continue;
      const newSourceLid = unchangedMap.get(node.source_lid);
      if (!newSourceLid) return null;
      const reboundEvidence = rebindJointEvidenceMembers(node.evidence, unchangedMap, newBookId);
      if (reboundEvidence === null) return null;

      let candidateId = rebindEmbeddedLidTokens(node.id, unchangedMap);
      if (usedNewNodeIds.has(candidateId)) {
        let suffix = 1;
        while (usedNewNodeIds.has(`${candidateId}~${newSourceLid}${suffix > 1 ? `~${suffix}` : ""}`)) {
          suffix++;
        }
        candidateId = `${candidateId}~${newSourceLid}${suffix > 1 ? `~${suffix}` : ""}`;
      }
      usedNewNodeIds.add(candidateId);
      nodeIdMap.set(node.id, candidateId);
      reboundNodes.push({
        ...node,
        id: candidateId,
        occurrences: [],
        source_lid: newSourceLid,
        ...(reboundEvidence !== undefined ? { evidence: reboundEvidence } : {}),
      });
    } else {
      const localOldOccurrences = node.occurrences.filter(lid => oldWindowLids.has(lid));
      if (localOldOccurrences.length === 0) continue;
      const mappedOccurrences = mapLidList(localOldOccurrences, unchangedMap, oldWindowLids);
      if (!mappedOccurrences) return null;
      // Only carry text evidence that falls within this window; drop foreign-window joint evidence
      let reboundEvidence: JointEvidenceMember[] | undefined;
      if (node.evidence?.length) {
        const localWindowMap = new Map<string, string>();
        for (const lid of oldWindowLids) {
          const mapped = unchangedMap.get(lid);
          if (mapped) localWindowMap.set(lid, mapped);
        }
        const kept: JointEvidenceMember[] = [];
        for (const ev of node.evidence) {
          const target = rebindEvidenceTarget(ev.target, localWindowMap, newBookId);
          if (target) kept.push({ ...ev, target });
        }
        if (kept.length > 0) reboundEvidence = kept;
      }
      usedNewNodeIds.add(node.id);
      nodeIdMap.set(node.id, node.id);
      reboundNodes.push({
        ...node,
        id: node.id,
        occurrences: [...new Set(mappedOccurrences)],
        source_lid: null,
        ...(reboundEvidence !== undefined ? { evidence: reboundEvidence } : node.evidence ? { evidence: undefined } : {}),
      });
    }
  }

  const reboundEdges: GraphEdge[] = [];
  const selectedOldEdgeKeys: string[] = [];
  for (const edge of edges) {
    if (edge.scope !== "local") continue;
    const oldKey = graphEdgeKey(edge);
    if (excludedEdgeKeys?.has(oldKey)) continue;
    if (allowedEdgeKeys) {
      if (!allowedEdgeKeys.has(oldKey)) continue;
    }
    const newSource = nodeIdMap.get(edge.source);
    const newTarget = nodeIdMap.get(edge.target);
    if (!newSource || !newTarget) continue;
    let reboundEvidence: JointEvidenceMember[] | undefined;
    if (edge.evidence?.length) {
      const mapped = rebindJointEvidenceMembers(edge.evidence, unchangedMap, newBookId);
      if (mapped === null) continue;
      reboundEvidence = mapped;
    }
    selectedOldEdgeKeys.push(oldKey);
    reboundEdges.push({
      ...edge,
      source: newSource,
      target: newTarget,
      ...(reboundEvidence !== undefined ? { evidence: reboundEvidence } : {}),
    });
  }

  return {
    output: { nodes: reboundNodes, edges: reboundEdges },
    nodeIdMap,
    selectedOldEdgeKeys,
  };
}

/**
 * Deterministically disambiguate rare cross-window `claim` ID collisions before mergeAndGate
 * so `claim keep-last` never overwrites a claim from a different `source_lid` or window.
 * Mutates cloned Pass1Outputs and returns the disambiguated list (plusper-window rename maps).
 */
export function disambiguateClaimIdCollisions(
  windows: ReadonlyArray<{ windowKey: string; output: Pass1Output }>,
): {
  windows: Array<{ windowKey: string; output: Pass1Output; renamedClaims: Map<string, string> }>;
} {
  const ownerByClaimId = new Map<string, { windowKey: string; sourceLid: string | null }>();
  const reservedIds = new Set<string>();
  for (const w of windows) {
    for (const n of w.output.nodes) {
      if (n.type !== "claim") reservedIds.add(n.id);
    }
  }

  const out: Array<{ windowKey: string; output: Pass1Output; renamedClaims: Map<string, string> }> = [];
  for (const w of windows) {
    const renamedClaims = new Map<string, string>();
    const newNodes = w.output.nodes.map(node => {
      if (node.type !== "claim") return node;
      const existing = ownerByClaimId.get(node.id);
      if (!existing) {
        ownerByClaimId.set(node.id, { windowKey: w.windowKey, sourceLid: node.source_lid });
        reservedIds.add(node.id);
        return node;
      }
      // Collides with an earlier window's claim (or different source_lid): append deterministic ~<source_lid> suffix
      const tag = node.source_lid ?? w.windowKey;
      let candidate = `${node.id}~${tag}`;
      let ordinal = 2;
      while (reservedIds.has(candidate) || ownerByClaimId.has(candidate)) {
        candidate = `${node.id}~${tag}~${ordinal++}`;
      }
      ownerByClaimId.set(candidate, { windowKey: w.windowKey, sourceLid: node.source_lid });
      reservedIds.add(candidate);
      renamedClaims.set(node.id, candidate);
      return { ...node, id: candidate };
    });

    const newEdges = renamedClaims.size === 0
      ? w.output.edges
      : w.output.edges.map(edge => ({
          ...edge,
          source: renamedClaims.get(edge.source) ?? edge.source,
          target: renamedClaims.get(edge.target) ?? edge.target,
        }));

    out.push({
      windowKey: w.windowKey,
      output: { nodes: newNodes, edges: newEdges },
      renamedClaims,
    });
  }

  return { windows: out };
}

export function rebindDiscourseItem(
  item: TechnicalLearningDiscourseItem,
  unchangedMap: ReadonlyMap<string, string>,
  allowedOldLids?: ReadonlySet<string>,
): TechnicalLearningDiscourseItem | null {
  if (allowedOldLids && !allowedOldLids.has(item.lid)) return null;
  const newLid = unchangedMap.get(item.lid);
  if (!newLid) return null;

  const relations: TechnicalLearningDiscourseItem["relations"] = [];
  for (const rel of item.relations) {
    if (allowedOldLids && !allowedOldLids.has(rel.target_lid)) return null;
    const newTarget = unchangedMap.get(rel.target_lid);
    if (!newTarget) return null;
    const newEvidence = mapLidList(rel.evidence_lids, unchangedMap, allowedOldLids);
    if (!newEvidence) return null;
    relations.push({
      ...rel,
      target_lid: newTarget,
      evidence_lids: newEvidence,
    });
  }

  return {
    ...item,
    lid: newLid,
    relations,
  };
}

export function rebindFormulaSemantics(
  item: FormulaSemantics,
  unchangedMap: ReadonlyMap<string, string>,
  allowedOldLids?: ReadonlySet<string>,
): FormulaSemanticsBuildCandidate | null {
  if (allowedOldLids && !allowedOldLids.has(item.formula_lid)) return null;
  const newFormulaLid = unchangedMap.get(item.formula_lid);
  if (!newFormulaLid) return null;

  if (allowedOldLids && !allowedOldLids.has(item.composition.source_lid)) return null;
  const newCompSource = unchangedMap.get(item.composition.source_lid);
  if (!newCompSource) return null;
  const newCompEvidence = mapLidList(item.composition.evidence_lids, unchangedMap, allowedOldLids);
  if (!newCompEvidence) return null;

  const contextSet = new Set<string>(newCompEvidence);
  const parameters: FormulaSemantics["parameters"] = [];
  for (const param of item.parameters) {
    const newEv = mapLidList(param.evidence_lids, unchangedMap, allowedOldLids);
    if (!newEv) return null;
    for (const lid of newEv) contextSet.add(lid);
    parameters.push({ ...param, evidence_lids: newEv });
  }

  const contextLinks: FormulaSemantics["context_links"] = [];
  for (const link of item.context_links) {
    if (allowedOldLids && !allowedOldLids.has(link.target_lid)) return null;
    const newTarget = unchangedMap.get(link.target_lid);
    if (!newTarget) return null;
    const newEv = mapLidList(link.evidence_lids, unchangedMap, allowedOldLids);
    if (!newEv) return null;
    contextSet.add(newTarget);
    for (const lid of newEv) contextSet.add(lid);
    contextLinks.push({ ...link, target_lid: newTarget, evidence_lids: newEv });
  }

  contextSet.delete(newFormulaLid);

  return {
    formula_lid: newFormulaLid,
    context_lids: [...contextSet],
    composition: {
      ...item.composition,
      source_lid: newCompSource,
      evidence_lids: newCompEvidence,
    },
    parameters,
    context_links: contextLinks,
  };
}

export function rebindMathStructureCandidate(
  item: MathStructureItem | MathStructureCandidate,
  unchangedMap: ReadonlyMap<string, string>,
  allowedOldLids?: ReadonlySet<string>,
): MathStructureCandidate | null {
  if (allowedOldLids && !allowedOldLids.has(item.anchor_lid)) return null;
  const newAnchor = unchangedMap.get(item.anchor_lid);
  if (!newAnchor) return null;
  const newEvidence = mapLidList(item.evidence_lids, unchangedMap, allowedOldLids);
  if (!newEvidence) return null;

  const assumptions: MathStructureCandidate["assumptions"] = [];
  for (const a of item.assumptions) {
    const ev = mapLidList(a.evidence_lids, unchangedMap, allowedOldLids);
    if (!ev) return null;
    assumptions.push({ quote: a.quote, evidence_lids: ev });
  }

  const references: MathStructureCandidate["references"] = [];
  for (const ref of item.references) {
    const ev = mapLidList(ref.evidence_lids, unchangedMap, allowedOldLids);
    if (!ev) return null;
    references.push({
      relation: ref.relation,
      target_kind: ref.target_kind,
      target_label: ref.target_label,
      scope: ref.scope,
      quote: ref.quote,
      evidence_lids: ev,
    });
  }

  return {
    anchor_lid: newAnchor,
    kind: item.kind,
    ...(item.label !== undefined ? { label: item.label } : {}),
    evidence_lids: newEvidence,
    assumptions,
    references,
  };
}

export function rebindAnchoredText(
  anchored: AnchoredText,
  unchangedMap: ReadonlyMap<string, string>,
  allowedNewLids?: ReadonlySet<string>,
): AnchoredText | null {
  const newEvidence = mapLidList(anchored.evidence_lids, unchangedMap);
  if (!newEvidence || newEvidence.length === 0) return null;
  const deduped = [...new Set(newEvidence)];
  if (allowedNewLids && deduped.some(lid => !allowedNewLids.has(lid))) return null;
  return { text: anchored.text, evidence_lids: deduped };
}

export interface ReboundBookStructureStopsResult {
  keyStops: BookStructureKeyStop[];
  stopIdMap: Map<string, string>;
}

export function rebindBookStructureKeyStops(
  stops: readonly BookStructureKeyStop[],
  unchangedMap: ReadonlyMap<string, string>,
  allowedNewLids?: ReadonlySet<string>,
): ReboundBookStructureStopsResult | null {
  const keyStops: BookStructureKeyStop[] = [];
  const stopIdMap = new Map<string, string>();
  const usedIds = new Set<string>();

  for (const stop of stops) {
    const newStopLid = unchangedMap.get(stop.lid);
    if (!newStopLid) return null;
    if (allowedNewLids && !allowedNewLids.has(newStopLid)) return null;
    const newReason = rebindAnchoredText(stop.reason, unchangedMap, allowedNewLids);
    if (!newReason) return null;

    let newId = rebindKeyStopId(stop.id, unchangedMap);
    if (usedIds.has(newId)) {
      let n = 2;
      while (usedIds.has(`${newId}~${n}`)) n++;
      newId = `${newId}~${n}`;
    }
    usedIds.add(newId);
    stopIdMap.set(stop.id, newId);
    keyStops.push({
      id: newId,
      lid: newStopLid,
      type: stop.type,
      ...(stop.title !== undefined ? { title: stop.title } : {}),
      reason: {
        text: newReason.text,
        evidence_lids: [...new Set([newStopLid, ...newReason.evidence_lids])],
      },
    });
  }

  return { keyStops, stopIdMap };
}

export interface ReboundBookStructureUnitResult {
  unitLid: string;
  role: BookStructureSpineRole;
  summary: AnchoredText;
  keyStops: BookStructureKeyStop[];
  macroStopIds: string[];
  stopIdMap: Map<string, string>;
}

export function rebindBookStructureUnit(input: {
  spineUnit: BookStructureSpineUnit;
  unitStops: readonly BookStructureKeyStop[];
  unchangedMap: ReadonlyMap<string, string>;
  allowedNewLids?: ReadonlySet<string>;
}): ReboundBookStructureUnitResult | null {
  const { spineUnit, unitStops, unchangedMap, allowedNewLids } = input;
  const newUnitLid = unchangedMap.get(spineUnit.lid);
  if (!newUnitLid) return null;
  const summary = rebindAnchoredText(spineUnit.summary, unchangedMap, allowedNewLids);
  if (!summary) return null;
  const stopsRes = rebindBookStructureKeyStops(unitStops, unchangedMap, allowedNewLids);
  if (!stopsRes) return null;

  const macroStopIds = spineUnit.key_stop_ids
    .map(oldId => stopsRes.stopIdMap.get(oldId))
    .filter((id): id is string => Boolean(id));

  return {
    unitLid: newUnitLid,
    role: spineUnit.role,
    summary,
    keyStops: stopsRes.keyStops,
    macroStopIds: [...new Set(macroStopIds)],
    stopIdMap: stopsRes.stopIdMap,
  };
}
