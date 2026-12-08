import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  planArgumentBoundaries,
  validateArgumentBoundaries,
  type ArgumentBoundaryPacket,
} from "./argument-book-boundaries";
import type { AcceptedArgumentCandidate } from "./argument-book-candidates";
import {
  diffArgumentBookSources,
  extractUnchangedLidMap,
  type LidMigrationMapV1,
} from "./argument-book-diff";
import {
  planArgumentBook,
  type ArgumentBookLimits,
  type ArgumentBookPacket,
  type ArgumentBookPlan,
  type ArgumentBookTarget,
} from "./argument-book-packets";
import {
  disambiguateClaimIdCollisions,
  graphEdgeKey,
  rebindBookStructureKeyStops,
  rebindBookStructureUnit,
  rebindDiscourseItem,
  rebindFormulaSemantics,
  rebindMathStructureCandidate,
  rebindWindowPass1Graph,
} from "./argument-book-rebind";
import type {
  AnchoredText,
  BookStructureKeyStop,
  BookStructureSidecar,
  BookStructureSpineRole,
} from "./book-structure";
import {
  buildTechnicalLearningDiscourseIndex,
  gateTechnicalLearningDiscourseCandidates,
  type TechnicalLearningDiscourseIndex,
  type TechnicalLearningDiscourseItem,
} from "./discourse-index";
import { parseExtractorCandidate } from "./extractor-contract";
import { buildFormulaSemanticsSidecar, type FormulaSemanticsSidecar } from "./formula-semantics";
import type { AssetManifest } from "./asset-manifest";
import type { GraphEdge } from "./generated/GraphEdge";
import type { LidNode } from "./generated/LidNode";
import type { ReadOnlyBase } from "./generated/ReadOnlyBase";
import { MathStructureIndexZ, type MathStructureIndex, type MathStructureItem } from "./math-structure";
import type { Pass1Output } from "./merge";
import {
  parsePass1WindowCandidate,
  PASS1_LID_STITCH_SCHEMA_VERSION,
} from "./pass1-reduction";
import { buildReproducibleProfileArtifactHeader } from "./profile-artifact";
import { buildProfileSidecarSemanticArtifact } from "./profile-sidecar-router";
import {
  AnchoredTextZ,
  AssetManifestZ,
  BookStructureKeyStopZ,
  BookStructureSidecarZ,
  BookStructureSpineRoleZ,
  FormulaSemanticsSidecarZ,
  ReadOnlyBaseZ,
  SourceManifestZ,
  TechnicalLearningDiscourseIndexZ,
} from "./zod";

export const INCREMENTAL_PROVENANCE_VERSION = "incremental_provenance.v1" as const;

export interface IncrementalProvenanceSliceEntry {
  slice_leaf_lids: string[];
  role_hint: BookStructureSpineRole;
  summary: AnchoredText;
  key_stops: BookStructureKeyStop[];
  delivered_evidence_lids: string[];
}

export interface IncrementalProvenanceV1 {
  version: typeof INCREMENTAL_PROVENANCE_VERSION;
  book_id: string;
  source_sha256: string;
  pass1_windows: Record<
    string,
    {
      leaf_lids: string[];
      node_ids: string[];
      edge_keys: string[];
    }
  >;
  boundary_pairs: Record<
    string,
    {
      left_leaf_lids: string[];
      right_leaf_lids: string[];
      edge_keys: string[];
    }
  >;
  structure_slices: Record<string, IncrementalProvenanceSliceEntry>;
}

export const IncrementalProvenanceV1Z = z
  .object({
    version: z.literal(INCREMENTAL_PROVENANCE_VERSION),
    book_id: z.string().trim().min(1),
    source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    pass1_windows: z.record(
      z.string().min(1),
      z
        .object({
          leaf_lids: z.array(z.string().min(1)),
          node_ids: z.array(z.string().min(1)),
          edge_keys: z.array(z.string().min(1)),
        })
        .strict(),
    ),
    boundary_pairs: z.record(
      z.string().min(1),
      z
        .object({
          left_leaf_lids: z.array(z.string().min(1)),
          right_leaf_lids: z.array(z.string().min(1)),
          edge_keys: z.array(z.string().min(1)),
        })
        .strict(),
    ),
    structure_slices: z.record(
      z.string().min(1),
      z
        .object({
          slice_leaf_lids: z.array(z.string().min(1)),
          role_hint: BookStructureSpineRoleZ,
          summary: AnchoredTextZ,
          key_stops: z.array(BookStructureKeyStopZ),
          delivered_evidence_lids: z.array(z.string().min(1)),
        })
        .strict(),
    ),
  })
  .strict();

export interface LoadedPublishedRelease {
  releaseDir: string;
  bookId: string;
  source: string;
  sourceSha256: string;
  assetsFingerprint: string;
  sourceManifest: z.infer<typeof SourceManifestZ>;
  assetManifest: z.infer<typeof AssetManifestZ>;
  base: ReadOnlyBase;
  discourseIndex: TechnicalLearningDiscourseIndex;
  formulaSemantics: FormulaSemanticsSidecar;
  mathStructure: MathStructureIndex;
  bookStructure: BookStructureSidecar;
  provenance?: IncrementalProvenanceV1;
}

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export function computeAssetsContentFingerprint(
  assets: Pick<z.infer<typeof AssetManifestZ>, "images" | "cover">,
  assetRootDir?: string,
): string {
  let coverSha256: string | null = null;
  if (assets.cover && assetRootDir) {
    const coverFile = path.join(assetRootDir, assets.cover.stored_path);
    if (existsSync(coverFile)) {
      coverSha256 = createHash("sha256").update(readFileSync(coverFile)).digest("hex");
    }
  }
  const payload = {
    cover: assets.cover
      ? {
          stored_path: assets.cover.stored_path,
          mime: assets.cover.mime,
          sha256: coverSha256,
        }
      : null,
    images: assets.images.map(img => ({
      lid: img.lid,
      status: img.status,
      sha256: img.sha256 ?? null,
      mime: img.mime ?? null,
      alt: img.alt ?? "",
    })),
  };
  return sha256(JSON.stringify(payload));
}

const REQUIRED_RELEASE_FILES = [
  "source.txt",
  "source_manifest.json",
  "asset_manifest.json",
  "base.json",
  "discourse_index.json",
  "formula_semantics.json",
  "math_structure.json",
  "book_structure.json",
] as const;

export function loadPreviousPublishedRelease(releaseDirInput: string): LoadedPublishedRelease {
  const releaseDir = path.resolve(releaseDirInput);
  if (!statSync(releaseDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Previous release directory does not exist: ${releaseDir}`);
  }
  for (const file of REQUIRED_RELEASE_FILES) {
    const full = path.join(releaseDir, file);
    if (!statSync(full, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Previous release directory is missing required file ${file}: ${releaseDir}`);
    }
  }

  const readJson = (file: string): unknown => {
    const full = path.join(releaseDir, file);
    try {
      return JSON.parse(readFileSync(full, "utf8"));
    } catch (err) {
      throw new Error(
        `Failed to parse ${file} in previous release ${releaseDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const parseWithFile = <T>(file: string, parser: { parse: (v: unknown) => T }): T => {
    try {
      return parser.parse(readJson(file));
    } catch (err) {
      throw new Error(
        `Invalid schema in previous release ${file} (${releaseDir}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const source = readFileSync(path.join(releaseDir, "source.txt"), "utf8");
  const sourceManifest = parseWithFile("source_manifest.json", SourceManifestZ);
  const assetManifest = parseWithFile("asset_manifest.json", AssetManifestZ);
  const base = parseWithFile("base.json", ReadOnlyBaseZ);
  const discourseIndex = parseWithFile("discourse_index.json", TechnicalLearningDiscourseIndexZ);
  const formulaSemantics = parseWithFile("formula_semantics.json", FormulaSemanticsSidecarZ);
  const mathStructure = parseWithFile("math_structure.json", MathStructureIndexZ);
  const bookStructure = parseWithFile("book_structure.json", BookStructureSidecarZ);

  if (
    bookStructure.header.profile_id !== "technical_learning" ||
    discourseIndex.header.profile_id !== "technical_learning" ||
    formulaSemantics.header.profile_id !== "technical_learning"
  ) {
    throw new Error(
      `Previous release ${releaseDir} must use profile_id === "technical_learning" (got ${bookStructure.header.profile_id})`,
    );
  }
  const bookId = base.book_id;
  if (
    [
      sourceManifest.book_id,
      assetManifest.book_id,
      discourseIndex.header.book_id,
      formulaSemantics.header.book_id,
      mathStructure.header.book_id,
      bookStructure.header.book_id,
    ].some(id => id !== bookId)
  ) {
    throw new Error(`Previous release ${releaseDir} has mismatched book_id across manifests and sidecars`);
  }

  let provenance: IncrementalProvenanceV1 | undefined;
  const provenancePath = path.join(releaseDir, "incremental_provenance.json");
  if (existsSync(provenancePath)) {
    provenance = parseWithFile("incremental_provenance.json", IncrementalProvenanceV1Z);
  }

  return {
    releaseDir,
    bookId,
    source,
    sourceSha256: sha256(source),
    assetsFingerprint: computeAssetsContentFingerprint(assetManifest, releaseDir),
    sourceManifest,
    assetManifest,
    base,
    discourseIndex,
    formulaSemantics,
    mathStructure,
    bookStructure,
    ...(provenance ? { provenance } : {}),
  };
}

export interface ReusedPass1WindowMeta {
  newWindowId: number;
  oldWindowId: number;
  oldLeafLids: string[];
  newLeafLids: string[];
  oldToNewNodeId: Map<string, string>;
  newToOldNodeId: Map<string, string>;
}

export interface IncrementalLocalSeedResult {
  migrationMap: LidMigrationMapV1;
  unchangedMap: Map<string, string>;
  newToOldUnchanged: Map<string, string>;
  oldPlan: ArgumentBookPlan;
  accepted: Map<string, AcceptedArgumentCandidate>;
  reusedWindowByNewId: Map<number, ReusedPass1WindowMeta>;
  remainingPackets: ArgumentBookPacket[];
  reusedTargetCounts: {
    pass1: number;
    discourse: number;
    formula: number;
    total: number;
  };
  reuseFallbackCounts: Record<string, number>;
}

function invertMap(map: ReadonlyMap<string, string>): Map<string, string> {
  const inv = new Map<string, string>();
  for (const [k, v] of map) inv.set(v, k);
  return inv;
}

function mapAllOrNull(lids: readonly string[], lookup: ReadonlyMap<string, string>): string[] | null {
  const out: string[] = [];
  for (const lid of lids) {
    const mapped = lookup.get(lid);
    if (!mapped) return null;
    out.push(mapped);
  }
  return out;
}

function discourseTargetSignature(
  visibleLids: readonly string[],
  discourseLids: readonly string[],
  mathAnchorLids: readonly string[],
): string {
  return `${visibleLids.join(",")}|${discourseLids.join(",")}|${mathAnchorLids.join(",")}`;
}

function formulaTargetSignature(visibleLids: readonly string[], formulaLids: readonly string[]): string {
  return `${visibleLids.join(",")}|${formulaLids.join(",")}`;
}

/**
 * Strip and rebind reusable local targets (`pass1`, `discourse`, `formula`) from a previous published release,
 * running each candidate through the current contract & quality gates. Any target failing a gate falls back
 * cleanly to the remaining execution queue and increments `reuseFallbackCounts`.
 */
export function seedIncrementalLocalTargets(input: {
  previousRelease: LoadedPublishedRelease;
  newBookId: string;
  newBook: { source: string; lidNodes: LidNode[] };
  newPlan?: ArgumentBookPlan;
  limits?: Partial<ArgumentBookLimits>;
  migrationMap?: LidMigrationMapV1;
}): IncrementalLocalSeedResult {
  const { previousRelease, newBookId, newBook } = input;
  const oldBook = { source: previousRelease.source, lidNodes: previousRelease.base.lid_nodes };
  const migrationMap =
    input.migrationMap ??
    diffArgumentBookSources({
      previousBookId: previousRelease.bookId,
      currentBookId: newBookId,
      oldBook,
      newBook,
    });
  const unchangedMap = extractUnchangedLidMap(migrationMap);
  const newToOldUnchanged = invertMap(unchangedMap);

  const oldPlan = planArgumentBook(oldBook, input.limits);
  const newPlan = input.newPlan ?? planArgumentBook(newBook, input.limits);
  const newByLid = new Map(newBook.lidNodes.map(n => [n.lid, n]));
  const header = buildReproducibleProfileArtifactHeader({
    book_id: newBookId,
    content_profile: "technical_learning",
  });

  // Index old windows and sidecar targets by deterministic leaf-scope signatures
  const oldWindowByLeaves = new Map<string, (typeof oldPlan.windows)[number]>();
  for (const win of oldPlan.windows) {
    oldWindowByLeaves.set(win.leafLids.join(","), win);
  }

  const oldDiscourseScopes = new Set<string>();
  const oldFormulaScopes = new Set<string>();
  for (const pkt of oldPlan.packets) {
    for (const target of pkt.targets) {
      if (target.kind === "discourse") {
        oldDiscourseScopes.add(
          discourseTargetSignature(
            target.visibleLids,
            target.sidecar.discourse_lids,
            target.sidecar.math_anchor_lids,
          ),
        );
      } else if (target.kind === "formula") {
        oldFormulaScopes.add(formulaTargetSignature(target.visibleLids, target.sidecar.formula_lids));
      }
    }
  }

  const prevDiscourseByLid = new Map<string, TechnicalLearningDiscourseItem>();
  for (const item of previousRelease.discourseIndex.items) {
    prevDiscourseByLid.set(item.lid, item);
  }
  const prevFormulaByLid = new Map(
    previousRelease.formulaSemantics.items.map(item => [item.formula_lid, item] as const),
  );
  const prevMathByAnchorLid = new Map<string, MathStructureItem>();
  for (const item of previousRelease.mathStructure.items) {
    prevMathByAnchorLid.set(item.anchor_lid, item);
  }

  const reuseFallbackCounts: Record<string, number> = {};
  const recordFallback = (reason: string) => {
    reuseFallbackCounts[reason] = (reuseFallbackCounts[reason] ?? 0) + 1;
  };

  const accepted = new Map<string, AcceptedArgumentCandidate>();
  const reusedWindowByNewId = new Map<number, ReusedPass1WindowMeta>();
  const reusedTargetCounts = { pass1: 0, discourse: 0, formula: 0, total: 0 };

  // Collect pass1 outputs first so we can run deterministic cross-window claim collision protection
  const provisionalPass1: Array<{
    target: Extract<ArgumentBookTarget, { kind: "pass1" }>;
    oldWinId: number;
    oldLeafLids: string[];
    output: Pass1Output;
    nodeIdMap: Map<string, string>;
  }> = [];

  for (const packet of newPlan.packets) {
    for (const target of packet.targets) {
      if (target.kind === "pass1") {
        const oldLeafLids = mapAllOrNull(target.visibleLids, newToOldUnchanged);
        if (!oldLeafLids) continue; // Window genuinely contains added/modified/unresolved leaves
        const oldWin = oldWindowByLeaves.get(oldLeafLids.join(","));
        if (!oldWin) {
          recordFallback("pass1_window_boundary_shifted");
          continue;
        }
        let allowedEdgeKeys: Set<string> | undefined;
        if (previousRelease.provenance) {
          const winProv = previousRelease.provenance.pass1_windows[String(oldWin.id)];
          if (winProv && winProv.leaf_lids.join(",") === oldLeafLids.join(",")) {
            allowedEdgeKeys = new Set(winProv.edge_keys);
          }
        }
        const rebound = rebindWindowPass1Graph({
          nodes: previousRelease.base.graph_nodes,
          edges: previousRelease.base.graph_edges,
          oldWindowLids: new Set(oldLeafLids),
          unchangedMap,
          allowedEdgeKeys,
          newBookId,
        });
        if (!rebound) {
          recordFallback("pass1_rebind_failed");
          continue;
        }
        try {
          const gated = parsePass1WindowCandidate(rebound.output, target.visibleLids);
          provisionalPass1.push({
            target,
            oldWinId: oldWin.id,
            oldLeafLids,
            output: gated,
            nodeIdMap: rebound.nodeIdMap,
          });
        } catch {
          recordFallback("pass1_gate_failed");
        }
        continue;
      }

      if (target.kind === "discourse") {
        const oldVisibleLids = mapAllOrNull(target.visibleLids, newToOldUnchanged);
        if (!oldVisibleLids) continue;
        const oldDiscourseLids = mapAllOrNull(target.sidecar.discourse_lids, newToOldUnchanged);
        const oldMathAnchorLids = mapAllOrNull(target.sidecar.math_anchor_lids, newToOldUnchanged);
        if (!oldDiscourseLids || !oldMathAnchorLids) continue;

        if (!oldDiscourseScopes.has(discourseTargetSignature(oldVisibleLids, oldDiscourseLids, oldMathAnchorLids))) {
          recordFallback("discourse_scope_shifted");
          continue;
        }

        const allowedOldSet = new Set(oldVisibleLids);
        const reboundDiscourseItems: TechnicalLearningDiscourseItem[] = [];
        let missing = false;
        let outOfScope = false;
        for (const oldLid of oldDiscourseLids) {
          const prevItem = prevDiscourseByLid.get(oldLid);
          if (!prevItem) {
            missing = true;
            break;
          }
          const reboundItem = rebindDiscourseItem(prevItem, unchangedMap, allowedOldSet);
          if (!reboundItem) {
            outOfScope = true;
            break;
          }
          reboundDiscourseItems.push(reboundItem);
        }
        if (missing) {
          recordFallback("discourse_missing_in_previous");
          continue;
        }
        if (outOfScope) {
          recordFallback("discourse_out_of_scope_reference");
          continue;
        }

        const reboundMathItems = [];
        let mathOutOfScope = false;
        for (const oldAnchor of oldMathAnchorLids) {
          const prevMath = prevMathByAnchorLid.get(oldAnchor);
          if (!prevMath) continue; // math_items is optional per anchor when source introduces no formal object
          const reboundMath = rebindMathStructureCandidate(prevMath, unchangedMap, allowedOldSet);
          if (!reboundMath) {
            mathOutOfScope = true;
            break;
          }
          reboundMathItems.push(reboundMath);
        }
        if (mathOutOfScope) {
          recordFallback("math_out_of_scope_reference");
          continue;
        }

        try {
          const rawCandidate = {
            discourse_items: reboundDiscourseItems,
            ...(reboundMathItems.length > 0 ? { math_items: reboundMathItems } : {}),
          };
          const parsedOutput = parseExtractorCandidate("profile_sidecar", rawCandidate, {
            allowed_evidence_lids: target.visibleLids,
            formula_lids: target.sidecar.formula_lids,
          });
          const artifact = buildProfileSidecarSemanticArtifact(
            { ...target.sidecar, visible_lids: target.visibleLids },
            parsedOutput,
            { source: newBook.source, byLid: newByLid },
          );
          const visibleNodes = target.visibleLids.map(lid => newByLid.get(lid)!);
          const anchors = new Set(artifact.discourse_items.map(item => item.lid));
          if (
            artifact.discourse_items.length !== anchors.size ||
            target.sidecar.discourse_lids.some(lid => !anchors.has(lid))
          ) {
            throw new Error("discourse anchor mismatch");
          }
          const localGate = gateTechnicalLearningDiscourseCandidates(artifact.discourse_items, visibleNodes);
          if (localGate.dropped.length > 0) throw new Error(localGate.dropped[0].reason);
          const indexGate = buildTechnicalLearningDiscourseIndex(header, artifact.discourse_items, visibleNodes);
          if (indexGate.dropped.length > 0) throw new Error(indexGate.dropped[0].reason);

          accepted.set(target.id, {
            id: target.id,
            kind: "discourse",
            candidate: {
              ...parsedOutput,
              ...(parsedOutput.math_items ? { math_items: artifact.math_items } : {}),
            },
          });
          reusedTargetCounts.discourse++;
          reusedTargetCounts.total++;
        } catch {
          recordFallback("discourse_gate_failed");
        }
        continue;
      }

      // target.kind === "formula"
      const oldVisibleLids = mapAllOrNull(target.visibleLids, newToOldUnchanged);
      if (!oldVisibleLids) continue;
      const oldFormulaLids = mapAllOrNull(target.sidecar.formula_lids, newToOldUnchanged);
      if (!oldFormulaLids) continue;

      if (!oldFormulaScopes.has(formulaTargetSignature(oldVisibleLids, oldFormulaLids))) {
        recordFallback("formula_scope_shifted");
        continue;
      }

      const allowedOldSet = new Set(oldVisibleLids);
      const previousHasPopulatedFormulas =
        previousRelease.formulaSemantics.items.length > 0 || previousRelease.provenance !== undefined;
      const reboundFormulas = [];
      let missingFormula = false;
      let outOfScopeFormula = false;
      for (const oldFormulaLid of oldFormulaLids) {
        const prevFormula = prevFormulaByLid.get(oldFormulaLid);
        if (!prevFormula) {
          // In a published argument-book release with populated formula_semantics, every planned formula target
          // was already accepted; absence from items[] means the extractor legitimately accepted `formula_semantics: []`
          // (e.g. standalone `$=$` or `$\leq$` fragments). Only fall back if the previous sidecar was unpopulated.
          if (!previousHasPopulatedFormulas) {
            missingFormula = true;
            break;
          }
          continue;
        }
        const reboundFormula = rebindFormulaSemantics(prevFormula, unchangedMap, allowedOldSet);
        if (!reboundFormula) {
          outOfScopeFormula = true;
          break;
        }
        reboundFormulas.push(reboundFormula);
      }
      if (missingFormula) {
        recordFallback("formula_missing_in_previous");
        continue;
      }
      if (outOfScopeFormula) {
        recordFallback("formula_out_of_scope_reference");
        continue;
      }

      try {
        const parsedOutput = parseExtractorCandidate(
          "profile_sidecar",
          { formula_semantics: reboundFormulas },
          {
            allowed_evidence_lids: target.visibleLids,
            formula_lids: target.sidecar.formula_lids,
          },
        );
        const visibleNodes = target.visibleLids.map(lid => newByLid.get(lid)!);
        const sidecarCheck = buildFormulaSemanticsSidecar(
          header,
          parsedOutput.formula_semantics ?? [],
          visibleNodes,
        );
        if (
          sidecarCheck.pending.length > 0 ||
          sidecarCheck.sidecar.items.length !== reboundFormulas.length
        ) {
          throw new Error(sidecarCheck.pending[0]?.reason ?? "missing gated formula item");
        }
        accepted.set(target.id, {
          id: target.id,
          kind: "formula",
          candidate: parsedOutput,
        });
        reusedTargetCounts.formula++;
        reusedTargetCounts.total++;
      } catch {
        recordFallback("formula_gate_failed");
      }
    }
  }

  // Disambiguate any cross-window claim ID collisions among reused pass1 windows and finalize acceptance
  const disambiguated = disambiguateClaimIdCollisions(
    provisionalPass1.map(item => ({ windowKey: String(item.target.windowId), output: item.output })),
  );
  for (let i = 0; i < provisionalPass1.length; i++) {
    const prov = provisionalPass1[i];
    const clean = disambiguated.windows[i];
    try {
      const gated = parsePass1WindowCandidate(clean.output, prov.target.visibleLids);
      const oldToNewNodeId = new Map<string, string>();
      for (const [oldId, midId] of prov.nodeIdMap) {
        oldToNewNodeId.set(oldId, clean.renamedClaims.get(midId) ?? midId);
      }
      accepted.set(prov.target.id, {
        id: prov.target.id,
        kind: "pass1",
        candidate: gated,
      });
      reusedWindowByNewId.set(prov.target.windowId, {
        newWindowId: prov.target.windowId,
        oldWindowId: prov.oldWinId,
        oldLeafLids: prov.oldLeafLids,
        newLeafLids: [...prov.target.visibleLids],
        oldToNewNodeId,
        newToOldNodeId: invertMap(oldToNewNodeId),
      });
      reusedTargetCounts.pass1++;
      reusedTargetCounts.total++;
    } catch {
      recordFallback("pass1_gate_failed");
    }
  }

  const remainingPackets: ArgumentBookPacket[] = [];
  for (const packet of newPlan.packets) {
    const remainingTargets = packet.targets.filter(t => !accepted.has(t.id));
    if (remainingTargets.length === 0) continue;
    remainingPackets.push(
      remainingTargets.length === packet.targets.length
        ? packet
        : { ...packet, targets: remainingTargets },
    );
  }

  return {
    migrationMap,
    unchangedMap,
    newToOldUnchanged,
    oldPlan,
    accepted,
    reusedWindowByNewId,
    remainingPackets,
    reusedTargetCounts,
    reuseFallbackCounts,
  };
}

export interface IncrementalBoundarySeedResult {
  reusedBoundaries: Map<string, GraphEdge[]>;
  remainingBoundaryPackets: ArgumentBoundaryPacket[];
  reusedBoundaryCount: number;
  reuseFallbackCounts: Record<string, number>;
}

/**
 * Reuse cross-window boundary stitch edges when both adjacent new windows were reused intact
 * from adjacent old windows. Any boundary touching a re-extracted window is dispatched to executors.
 */
export function seedIncrementalBoundaries(input: {
  previousRelease: LoadedPublishedRelease;
  oldPlan: ArgumentBookPlan;
  reusedWindowByNewId: ReadonlyMap<number, ReusedPass1WindowMeta>;
  migrationMap: LidMigrationMapV1;
  boundaryPackets: readonly ArgumentBoundaryPacket[];
}): IncrementalBoundarySeedResult {
  const { previousRelease, oldPlan, reusedWindowByNewId, migrationMap, boundaryPackets } = input;
  const reusedBoundaries = new Map<string, GraphEdge[]>();
  const reuseFallbackCounts: Record<string, number> = {};
  const recordFallback = (reason: string) => {
    reuseFallbackCounts[reason] = (reuseFallbackCounts[reason] ?? 0) + 1;
  };

  // Precompute which old concept/entity IDs co-occurred in any non-unchanged old window
  // so provenance-less v1 never leaks a ghost edge from a deleted/modified window into a boundary pair.
  const nonUnchangedOldWindows: Set<string>[] = [];
  if (!previousRelease.provenance) {
    const reusedOldWindowIds = new Set([...reusedWindowByNewId.values()].map(w => w.oldWindowId));
    for (const oldWin of oldPlan.windows) {
      if (reusedOldWindowIds.has(oldWin.id)) continue;
      const winLidSet = new Set(oldWin.leafLids);
      // Only windows containing at least one modified/removed/unresolved leaf could have lost an edge
      const hadMutation = oldWin.leafLids.some(lid => migrationMap.old_to_new[lid]?.status !== "unchanged");
      if (!hadMutation) continue;
      const presentNodeIds = new Set<string>();
      for (const node of previousRelease.base.graph_nodes) {
        if (node.type === "claim") {
          if (node.source_lid && winLidSet.has(node.source_lid)) presentNodeIds.add(node.id);
        } else if (node.occurrences.some(lid => winLidSet.has(lid))) {
          presentNodeIds.add(node.id);
        }
      }
      if (presentNodeIds.size >= 2) nonUnchangedOldWindows.push(presentNodeIds);
    }
  }

  for (const packet of boundaryPackets) {
    for (const target of packet.targets) {
      const match = /^boundary-(\d+)-(\d+)$/.exec(target.id);
      if (!match) continue;
      const leftWinId = Number(match[1]);
      const rightWinId = Number(match[2]);
      const leftMeta = reusedWindowByNewId.get(leftWinId);
      const rightMeta = reusedWindowByNewId.get(rightWinId);
      if (!leftMeta || !rightMeta) continue; // At least one side was freshly generated -> dispatch to executor
      if (rightMeta.oldWindowId !== leftMeta.oldWindowId + 1) continue;

      const leftOldToNew = new Map<string, string>();
      const rightOldToNew = new Map<string, string>();
      let mappingComplete = true;
      for (const p of target.left) {
        const oldId = leftMeta.newToOldNodeId.get(p.id);
        if (!oldId) {
          mappingComplete = false;
          break;
        }
        leftOldToNew.set(oldId, p.id);
      }
      for (const p of target.right) {
        const oldId = rightMeta.newToOldNodeId.get(p.id);
        if (!oldId) {
          mappingComplete = false;
          break;
        }
        rightOldToNew.set(oldId, p.id);
      }
      if (!mappingComplete) {
        recordFallback("boundary_projection_mismatch");
        continue;
      }

      const pairKey = `${leftMeta.oldWindowId}->${rightMeta.oldWindowId}`;
      let allowedPairEdgeKeys: Set<string> | undefined;
      if (previousRelease.provenance) {
        const pairProv = previousRelease.provenance.boundary_pairs[pairKey];
        if (
          !pairProv ||
          pairProv.left_leaf_lids.join(",") !== leftMeta.oldLeafLids.join(",") ||
          pairProv.right_leaf_lids.join(",") !== rightMeta.oldLeafLids.join(",")
        ) {
          recordFallback("boundary_provenance_mismatch");
          continue;
        }
        allowedPairEdgeKeys = new Set(pairProv.edge_keys);
      }

      const candidateEdges: GraphEdge[] = [];
      let ambiguousWithoutProvenance = false;
      for (const edge of previousRelease.base.graph_edges) {
        if (edge.scope !== "local") continue;
        const oldKey = graphEdgeKey(edge);
        if (allowedPairEdgeKeys && !allowedPairEdgeKeys.has(oldKey)) continue;

        const lrSource = leftOldToNew.get(edge.source);
        const lrTarget = rightOldToNew.get(edge.target);
        const rlSource = rightOldToNew.get(edge.source);
        const rlTarget = leftOldToNew.get(edge.target);
        let newSource: string | undefined;
        let newTarget: string | undefined;
        if (lrSource && lrTarget) {
          newSource = lrSource;
          newTarget = lrTarget;
        } else if (rlSource && rlTarget) {
          newSource = rlSource;
          newTarget = rlTarget;
        } else {
          continue;
        }

        if (!allowedPairEdgeKeys) {
          const coOccurredInMutatedWin = nonUnchangedOldWindows.some(
            winSet => winSet.has(edge.source) && winSet.has(edge.target),
          );
          if (coOccurredInMutatedWin) {
            ambiguousWithoutProvenance = true;
            break;
          }
        }

        const cleanEdge: GraphEdge = {
          source: newSource,
          target: newTarget,
          type: edge.type,
          direction: edge.direction,
          scope: "local",
          weight: edge.weight,
        };
        candidateEdges.push(cleanEdge);
      }

      if (ambiguousWithoutProvenance) {
        recordFallback("boundary_ambiguous_without_provenance");
        continue;
      }

      const validation = validateArgumentBoundaries([target], {
        items: [
          {
            id: target.id,
            candidate: {
              version: PASS1_LID_STITCH_SCHEMA_VERSION,
              edges: candidateEdges,
            },
          },
        ],
      });
      if (validation.rejected.length > 0 || validation.accepted.length !== 1) {
        recordFallback("boundary_gate_failed");
        continue;
      }
      reusedBoundaries.set(target.id, validation.accepted[0].candidate.edges);
    }
  }

  const remainingBoundaryPackets: ArgumentBoundaryPacket[] = [];
  for (const packet of boundaryPackets) {
    const remainingTargets = packet.targets.filter(t => !reusedBoundaries.has(t.id));
    if (remainingTargets.length === 0) continue;
    remainingBoundaryPackets.push(
      remainingTargets.length === packet.targets.length
        ? packet
        : { ...packet, targets: remainingTargets },
    );
  }

  return {
    reusedBoundaries,
    remainingBoundaryPackets,
    reusedBoundaryCount: reusedBoundaries.size,
    reuseFallbackCounts,
  };
}

/** Build Stage 1 provenance (`pass1_windows` and `boundary_pairs`); Stage 2 fills `structure_slices`. */
export function buildLocalIncrementalProvenance(input: {
  bookId: string;
  source: string;
  plan: ArgumentBookPlan;
  pass1OutputsByWindowId: ReadonlyMap<number, Pass1Output>;
  boundaryEdgesByPair?: ReadonlyMap<string, ReadonlyArray<GraphEdge>>;
}): IncrementalProvenanceV1 {
  const windowById = new Map(input.plan.windows.map(w => [w.id, w]));
  const pass1_windows: IncrementalProvenanceV1["pass1_windows"] = {};
  for (const win of input.plan.windows) {
    const out = input.pass1OutputsByWindowId.get(win.id) ?? { nodes: [], edges: [] };
    pass1_windows[String(win.id)] = {
      leaf_lids: [...win.leafLids],
      node_ids: [...new Set(out.nodes.map(n => n.id))],
      edge_keys: [...new Set(out.edges.map(graphEdgeKey))],
    };
  }

  const boundary_pairs: IncrementalProvenanceV1["boundary_pairs"] = {};
  if (input.boundaryEdgesByPair) {
    for (const [targetOrPairKey, edges] of input.boundaryEdgesByPair) {
      let leftId: number | undefined;
      let rightId: number | undefined;
      const bMatch = /^boundary-(\d+)-(\d+)$/.exec(targetOrPairKey);
      const pMatch = /^(\d+)->(\d+)$/.exec(targetOrPairKey);
      if (bMatch) {
        leftId = Number(bMatch[1]);
        rightId = Number(bMatch[2]);
      } else if (pMatch) {
        leftId = Number(pMatch[1]);
        rightId = Number(pMatch[2]);
      }
      if (leftId === undefined || rightId === undefined) continue;
      const leftWin = windowById.get(leftId);
      const rightWin = windowById.get(rightId);
      if (!leftWin || !rightWin) continue;
      boundary_pairs[`${leftId}->${rightId}`] = {
        left_leaf_lids: [...leftWin.leafLids],
        right_leaf_lids: [...rightWin.leafLids],
        edge_keys: [...new Set(edges.map(graphEdgeKey))],
      };
    }
  }

  return IncrementalProvenanceV1Z.parse({
    version: INCREMENTAL_PROVENANCE_VERSION,
    book_id: input.bookId,
    source_sha256: sha256(input.source),
    pass1_windows,
    boundary_pairs,
    structure_slices: {},
  });
}

export interface SeededStructureChapterCard {
  unit_lid: string;
  role: BookStructureSpineRole;
  summary: AnchoredText;
  key_stops: BookStructureKeyStop[];
  macro_stop_ids: string[];
  delivered_evidence_lids: string[];
}

export interface SeededStructureSliceObservation {
  unit_lid: string;
  slice_index: number;
  role_hint: BookStructureSpineRole;
  summary: AnchoredText;
  key_stops: BookStructureKeyStop[];
  delivered_evidence_lids: string[];
}

export interface IncrementalBookStructureSeedResult {
  reusedChapters: Record<string, SeededStructureChapterCard>;
  reusedSlices: Record<string, SeededStructureSliceObservation>;
  priorThroughlineStopIdsByUnit: Record<string, string[]>;
  reusedUnitCount: number;
  reusedSliceCount: number;
  reuseFallbackCounts: Record<string, number>;
}

function prefixGlobalStopId(unitLid: string, stopId: string): string {
  const prefix = `${unitLid}#`;
  if (stopId.startsWith(prefix)) return stopId;
  const combined = `${prefix}${stopId}`;
  if (combined.length <= 120) return combined;
  const hash = sha256(stopId).slice(0, 12);
  return `${prefix}${stopId.slice(0, Math.max(1, 120 - prefix.length - 13))}~${hash}`;
}

/**
 * Seed unchanged top-level BookStructure unit cards (Layer 1, works from provenance-less 34bd0efa)
 * and unchanged chapter slices within modified oversized units (Layer 2, works when provenance has structure_slices).
 */
export function seedIncrementalBookStructure(input: {
  previousRelease: LoadedPublishedRelease;
  migrationMap: LidMigrationMapV1;
  newUnits: ReadonlyArray<{
    unit_lid: string;
    leaf_lids: readonly string[];
    slices?: ReadonlyArray<{ slice_index: number; leaf_lids: readonly string[] }>;
  }>;
}): IncrementalBookStructureSeedResult {
  const { previousRelease, migrationMap, newUnits } = input;
  const unchangedMap = extractUnchangedLidMap(migrationMap);
  const newToOldUnchanged = invertMap(unchangedMap);
  const prevSpineByLid = new Map(previousRelease.bookStructure.spine.map(s => [s.lid, s] as const));

  // Collect all old key_stops that were referenced in previous throughlines
  const oldThroughlineStopIds = new Set(
    previousRelease.bookStructure.throughlines.flatMap(t => t.key_stop_ids),
  );

  // Index old key_stops by owning old spine unit (either listed in spine.key_stop_ids or stop.lid inside oldUnit)
  const oldStopById = new Map(previousRelease.bookStructure.key_stops.map(k => [k.id, k] as const));
  const oldStopsForUnit = (oldUnitLid: string): BookStructureKeyStop[] => {
    const spine = prevSpineByLid.get(oldUnitLid);
    const seen = new Set<string>();
    const list: BookStructureKeyStop[] = [];
    if (spine) {
      for (const id of spine.key_stop_ids) {
        const hit = oldStopById.get(id);
        if (hit && !seen.has(hit.id)) {
          seen.add(hit.id);
          list.push(hit);
        }
      }
    }
    for (const k of previousRelease.bookStructure.key_stops) {
      if (seen.has(k.id)) continue;
      if (k.lid === oldUnitLid || k.lid.startsWith(`${oldUnitLid}.`)) {
        seen.add(k.id);
        list.push(k);
      }
    }
    return list;
  };

  // Index old provenance slices by exact ordered old slice_leaf_lids
  const oldSliceByLeaves = new Map<string, IncrementalProvenanceSliceEntry>();
  if (previousRelease.provenance) {
    for (const entry of Object.values(previousRelease.provenance.structure_slices)) {
      oldSliceByLeaves.set(entry.slice_leaf_lids.join(","), entry);
    }
  }

  const reusedChapters: Record<string, SeededStructureChapterCard> = {};
  const reusedSlices: Record<string, SeededStructureSliceObservation> = {};
  const priorThroughlineStopIdsByUnit: Record<string, string[]> = {};
  const reuseFallbackCounts: Record<string, number> = {};
  const recordFallback = (reason: string) => {
    reuseFallbackCounts[reason] = (reuseFallbackCounts[reason] ?? 0) + 1;
  };

  for (const newUnit of newUnits) {
    const allowedNewLeafSet = new Set(newUnit.leaf_lids);

    // Layer 1: Is the entire top-level unit container unchanged?
    const oldUnitLid = newToOldUnchanged.get(newUnit.unit_lid);
    if (oldUnitLid) {
      const oldSpine = prevSpineByLid.get(oldUnitLid);
      if (!oldSpine) {
        recordFallback("structure_unit_missing_in_previous");
      } else {
        const unitStops = oldStopsForUnit(oldUnitLid);
        const rebound = rebindBookStructureUnit({
          spineUnit: oldSpine,
          unitStops,
          unchangedMap,
          allowedNewLids: allowedNewLeafSet,
        });
        if (!rebound) {
          recordFallback("structure_unit_evidence_out_of_scope");
        } else {
          const prefixedIdMap = new Map<string, string>();
          const usedPrefixed = new Set<string>();
          const keyStops: BookStructureKeyStop[] = rebound.keyStops.map(stop => {
            let gid = prefixGlobalStopId(newUnit.unit_lid, stop.id);
            if (usedPrefixed.has(gid)) {
              let n = 2;
              while (usedPrefixed.has(`${gid.slice(0, 114)}~${n}`)) n++;
              gid = `${gid.slice(0, 114)}~${n}`;
            }
            usedPrefixed.add(gid);
            prefixedIdMap.set(stop.id, gid);
            return { ...stop, id: gid };
          });

          const macroStopIds = rebound.macroStopIds
            .map(id => prefixedIdMap.get(id))
            .filter((id): id is string => Boolean(id));

          const priorTlStops: string[] = [];
          for (const oldStop of unitStops) {
            if (!oldThroughlineStopIds.has(oldStop.id)) continue;
            const reboundId = rebound.stopIdMap.get(oldStop.id);
            const finalId = reboundId ? prefixedIdMap.get(reboundId) : undefined;
            if (finalId) priorTlStops.push(finalId);
          }
          if (priorTlStops.length > 0) {
            priorThroughlineStopIdsByUnit[newUnit.unit_lid] = [...new Set(priorTlStops)];
          }

          reusedChapters[newUnit.unit_lid] = {
            unit_lid: newUnit.unit_lid,
            role: rebound.role,
            summary: rebound.summary,
            key_stops: keyStops,
            macro_stop_ids:
              macroStopIds.length > 0
                ? macroStopIds
                : keyStops.slice(0, Math.min(4, keyStops.length)).map(s => s.id),
            delivered_evidence_lids: [...allowedNewLeafSet].sort(),
          };
        }
      }
    }

    // Layer 2 (also carries forward slice provenance for unchanged oversized units across generations):
    if (newUnit.slices && oldSliceByLeaves.size > 0) {
      for (const slice of newUnit.slices) {
        const oldSliceLeaves = mapAllOrNull(slice.leaf_lids, newToOldUnchanged);
        if (!oldSliceLeaves) continue;
        const oldSlice = oldSliceByLeaves.get(oldSliceLeaves.join(","));
        if (!oldSlice) continue;

        const allowedSliceSet = new Set(slice.leaf_lids);
        const newSummaryEvidence = mapAllOrNull(oldSlice.summary.evidence_lids, unchangedMap);
        if (
          !newSummaryEvidence ||
          newSummaryEvidence.length === 0 ||
          newSummaryEvidence.some(lid => !allowedSliceSet.has(lid))
        ) {
          recordFallback("structure_slice_evidence_out_of_scope");
          continue;
        }
        const reboundStops = rebindBookStructureKeyStops(oldSlice.key_stops, unchangedMap, allowedSliceSet);
        if (!reboundStops) {
          recordFallback("structure_slice_stop_out_of_scope");
          continue;
        }

        const normalizedStops: BookStructureKeyStop[] = reboundStops.keyStops.map((stop, idx) => {
          const baseLocal = stop.id.includes("#") ? stop.id.slice(stop.id.indexOf("#") + 1) : stop.id;
          const cleanLocal = baseLocal.replace(/^s\d+_/u, "");
          const id = `s${slice.slice_index}_${cleanLocal || `stop${idx}`}`.slice(0, 120);
          return { ...stop, id };
        });

        reusedSlices[`${newUnit.unit_lid}:${slice.slice_index}`] = {
          unit_lid: newUnit.unit_lid,
          slice_index: slice.slice_index,
          role_hint: oldSlice.role_hint,
          summary: {
            text: oldSlice.summary.text,
            evidence_lids: [...new Set(newSummaryEvidence)],
          },
          key_stops: normalizedStops,
          delivered_evidence_lids: [...allowedSliceSet].sort(),
        };
      }
    }
  }

  return {
    reusedChapters,
    reusedSlices,
    priorThroughlineStopIdsByUnit,
    reusedUnitCount: Object.keys(reusedChapters).length,
    reusedSliceCount: Object.keys(reusedSlices).length,
    reuseFallbackCounts,
  };
}
