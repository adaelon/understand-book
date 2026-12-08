import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildAssetManifest } from "./asset-manifest";
import { evaluateAutomaticBuildQualityFloor, lowInformationItems } from "./automatic-build-quality";
import type { AcceptedArgumentCandidate } from "./argument-book-candidates";
import { LidMigrationMapV1Z, type LidMigrationMapV1 } from "./argument-book-diff";
import {
  buildLocalIncrementalProvenance,
  IncrementalProvenanceV1Z,
} from "./argument-book-incremental";
import type { ArgumentBookPlan } from "./argument-book-packets";
import { disambiguateClaimIdCollisions } from "./argument-book-rebind";
import { loadBookSource } from "./book-source";
import { buildBookStructureSidecar } from "./book-structure";
import { buildTechnicalLearningDiscourseIndex, type TechnicalLearningDiscourseItem } from "./discourse-index";
import { buildFormulaSemanticsSidecar } from "./formula-semantics";
import type { FormulaSemantics } from "./generated/FormulaSemantics";
import { buildMathStructureIndex, type MathStructureCandidate } from "./math-structure";
import { mergeAndGate, type Pass1Output } from "./merge";
import { buildLidToWindowIndex, buildLongRangeCandidates } from "./pass2-build";
import { buildProfileMetadata, buildReproducibleProfileArtifactHeader } from "./profile-artifact";
import { buildSourceManifest } from "./source-manifest";
import { AssetManifestZ, BookStructureSidecarZ, FormulaSemanticsSidecarZ, ReadOnlyBaseZ, SourceManifestZ, TechnicalLearningDiscourseIndexZ } from "./zod";

function requireQuality(stage: "pass1" | "profile_sidecar", units: unknown[][]): void {
  const decision = evaluateAutomaticBuildQualityFloor({
    stage,
    quality_profile: "full",
    eligible_units: units.length,
    grounded_units: units.filter(items => items.length > 0).length,
    total_items: units.reduce((sum, items) => sum + items.length, 0),
    low_information_items: units.reduce((sum, items) => sum + lowInformationItems(items), 0),
  });
  if (decision.status !== "passed") throw new Error(`${stage} below full quality floor: ${decision.violations.join(", ")}`);
}

/** Capture the original package and its assets before any long-running semantic work. */
export function prepareArgumentBookSource(input: {
  workspaceDir: string;
  sourcePath: string;
  bookId: string;
}): ReturnType<typeof loadBookSource> {
  const { workspaceDir, bookId } = input;
  const sourcePath = path.resolve(input.sourcePath);
  if (existsSync(workspaceDir) && readdirSync(workspaceDir).length) {
    throw new Error(`Source capture requires a fresh private directory: ${workspaceDir}`);
  }
  mkdirSync(workspaceDir, { recursive: true });
  const isEpub = /\.epub$/i.test(sourcePath);
  const snapshotFile = path.join(workspaceDir, isEpub ? "source.epub" : "source.txt");
  copyFileSync(sourcePath, snapshotFile);
  // The new directory has no prior manifest or base: EPUB parsing always starts from these bytes.
  const book = loadBookSource(snapshotFile);
  if (isEpub) writeFileSync(path.join(workspaceDir, "source.txt"), book.source);
  const manifest = buildSourceManifest({ book_id: bookId, source_path: sourcePath, snapshot_path: isEpub ? "source.epub" : undefined });
  const assets = buildAssetManifest({
    book_id: bookId, book_path: isEpub ? snapshotFile : sourcePath, output_dir: workspaceDir,
    source_blocks: book.blocks, lid_nodes: book.lidNodes,
  });
  writeFileSync(path.join(workspaceDir, "source_manifest.json"), JSON.stringify(SourceManifestZ.parse(manifest)));
  writeFileSync(path.join(workspaceDir, "asset_manifest.json"), JSON.stringify(AssetManifestZ.parse(assets)));
  return book;
}

/** Materialize accepted targets in source order, irrespective of executor completion order. */
export function materializeArgumentBook(input: {
  workspaceDir: string;
  bookId: string;
  book: Pick<ReturnType<typeof loadBookSource>, "source" | "lidNodes">;
  plan: ArgumentBookPlan;
  accepted: ReadonlyMap<string, AcceptedArgumentCandidate>;
  boundaryEdges?: ReadonlyArray<Pass1Output["edges"][number]>;
  boundaryEdgesByPair?: ReadonlyMap<string, ReadonlyArray<Pass1Output["edges"][number]>>;
  lidMigrationMap?: LidMigrationMapV1;
  writeProvenance?: boolean;
}): void {
  const { workspaceDir, bookId, book, plan, accepted } = input;
  const header = buildReproducibleProfileArtifactHeader({ book_id: bookId, content_profile: "technical_learning" });
  const byLid = new Map(book.lidNodes.map(node => [node.lid, node]));
  const rawWindowGraphs: Array<{ windowId: number; output: Pass1Output }> = [];
  const discourses: TechnicalLearningDiscourseItem[] = [];
  const formulas: FormulaSemantics[] = [];
  const math: MathStructureCandidate[] = [];
  const sidecarUnits: unknown[][] = [];
  const seen = new Set<string>();
  for (const packet of plan.packets) {
    for (const target of packet.targets) {
      const result = accepted.get(target.id);
      if (seen.has(target.id) || !result || result.id !== target.id || result.kind !== target.kind) {
        throw new Error(`Missing, duplicate or mismatched accepted target: ${target.id}`);
      }
      seen.add(target.id);
      if (result.kind === "pass1") {
        rawWindowGraphs.push({ windowId: target.windowId, output: result.candidate });
      } else if (result.kind === "discourse") {
        const items = result.candidate.discourse_items ?? [];
        discourses.push(...items);
        sidecarUnits.push(items);
        math.push(...(result.candidate.math_items ?? []));
      } else {
        // Each formula is gated against its own visible source, including context outside its window.
        const localNodes = target.visibleLids.map(lid => byLid.get(lid)!);
        const output = buildFormulaSemanticsSidecar(header, result.candidate.formula_semantics ?? [], localNodes);
        if (output.pending.length) throw new Error(`Invalid accepted formula ${target.id}: ${output.pending[0].reason}`);
        formulas.push(...output.sidecar.items);
        sidecarUnits.push(output.sidecar.items);
      }
    }
  }
  if (seen.size !== accepted.size) throw new Error("Accepted results contain unplanned targets");

  const disambiguated = disambiguateClaimIdCollisions(
    rawWindowGraphs.map(w => ({ windowKey: String(w.windowId), output: w.output })),
  );
  const graphs: Pass1Output[] = [];
  const pass1OutputsByWindowId = new Map<number, Pass1Output>();
  const renamedByWindowId = new Map<number, Map<string, string>>();
  const globalUniqueRenames = new Map<string, string>();
  const collidingOldIds = new Set<string>();
  for (let i = 0; i < rawWindowGraphs.length; i++) {
    const winId = rawWindowGraphs[i].windowId;
    const clean = disambiguated.windows[i];
    graphs.push(clean.output);
    pass1OutputsByWindowId.set(winId, clean.output);
    if (clean.renamedClaims.size > 0) {
      renamedByWindowId.set(winId, clean.renamedClaims);
      for (const [oldId, newId] of clean.renamedClaims) {
        if (globalUniqueRenames.has(oldId)) collidingOldIds.add(oldId);
        else globalUniqueRenames.set(oldId, newId);
      }
    }
  }

  requireQuality("pass1", graphs.map(graph => graph.nodes));
  requireQuality("profile_sidecar", sidecarUnits);

  let resolvedBoundaryEdges: Pass1Output["edges"] = [];
  const resolvedBoundaryByPair = new Map<string, Pass1Output["edges"]>();
  if (input.boundaryEdgesByPair?.size) {
    for (const [key, edges] of input.boundaryEdgesByPair) {
      const m = /^(?:boundary-)?(\d+)(?:-|->)(\d+)$/.exec(key);
      const leftRenames = m ? renamedByWindowId.get(Number(m[1])) : undefined;
      const rightRenames = m ? renamedByWindowId.get(Number(m[2])) : undefined;
      const mapped = edges.map(e => ({
        ...e,
        source: leftRenames?.get(e.source) ?? rightRenames?.get(e.source) ?? e.source,
        target: leftRenames?.get(e.target) ?? rightRenames?.get(e.target) ?? e.target,
      }));
      resolvedBoundaryByPair.set(key, mapped);
      resolvedBoundaryEdges.push(...mapped);
    }
  } else if (input.boundaryEdges?.length) {
    resolvedBoundaryEdges = input.boundaryEdges.map(e => ({
      ...e,
      source: !collidingOldIds.has(e.source) ? (globalUniqueRenames.get(e.source) ?? e.source) : e.source,
      target: !collidingOldIds.has(e.target) ? (globalUniqueRenames.get(e.target) ?? e.target) : e.target,
    }));
  }

  if (resolvedBoundaryEdges.length) graphs.push({ nodes: [], edges: resolvedBoundaryEdges });
  const { nodes, edges, report } = mergeAndGate(graphs, book.lidNodes);
  if (report.droppedNodes.length || report.droppedEdges.length || report.prunedOccurrences.length) {
    throw new Error("Accepted graph contains invalid public references");
  }
  const base = { book_id: bookId, lid_nodes: book.lidNodes, graph_nodes: nodes, graph_edges: edges };
  ReadOnlyBaseZ.parse(base);
  const discourse = buildTechnicalLearningDiscourseIndex(header, discourses, book.lidNodes);
  if (discourse.dropped.length) throw new Error(`Invalid accepted discourse: ${discourse.dropped[0].reason}`);
  TechnicalLearningDiscourseIndexZ.parse(discourse.sidecar);
  const formula = { header, items: formulas };
  FormulaSemanticsSidecarZ.parse(formula);
  const mathIndex = buildMathStructureIndex(header, math, { source: book.source, byLid });
  const candidates = buildLongRangeCandidates({
    graphNodes: nodes, lidToWindowIndex: buildLidToWindowIndex(plan.windows),
    discourseIndex: discourse.sidecar, formulaSemantics: formulas,
  });
  const filesToWrite: Record<string, unknown> = {
    "base.json": base,
    "profile_metadata.json": buildProfileMetadata(header),
    "long_range_candidates.json": { candidates },
    "discourse_index.json": discourse.sidecar,
    "formula_semantics.json": formula,
    "math_structure.json": mathIndex,
  };
  if (input.lidMigrationMap) {
    const parsedMap = LidMigrationMapV1Z.parse(input.lidMigrationMap);
    if (parsedMap.current_book_id !== bookId) {
      throw new Error(`lid_migration_map current_book_id ${parsedMap.current_book_id} does not match ${bookId}`);
    }
    filesToWrite["lid_migration_map.json"] = parsedMap;
  }
  if (input.writeProvenance || input.lidMigrationMap) {
    filesToWrite["incremental_provenance.json"] = buildLocalIncrementalProvenance({
      bookId,
      source: book.source,
      plan,
      pass1OutputsByWindowId,
      boundaryEdgesByPair: resolvedBoundaryByPair.size ? resolvedBoundaryByPair : input.boundaryEdgesByPair,
    });
  }
  for (const [file, value] of Object.entries(filesToWrite)) {
    writeFileSync(path.join(workspaceDir, file), JSON.stringify(value), { flag: "wx" });
  }
}

/** The caller supplies a new version root on the staging volume. Rename exposes the complete book at once. */
export function publishArgumentBook(input: { workspaceDir: string; releaseRoot: string; bookId: string }): string {
  const { workspaceDir, releaseRoot, bookId } = input;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(bookId)) throw new Error(`Invalid local book ID: ${bookId}`);
  const destination = path.resolve(releaseRoot, ".understand-book", bookId);
  if (existsSync(destination)) throw new Error(`Release already exists: ${destination}`);
  const readJson = (file: string) => JSON.parse(readFileSync(path.join(workspaceDir, file), "utf8"));
  const requireFile = (file: string) => {
    if (!statSync(path.join(workspaceDir, file), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing publication file: ${file}`);
  };
  if (existsSync(path.join(workspaceDir, ".build"))) throw new Error("Private build state remains in the publication directory");
  for (const file of ["source.txt", "profile_metadata.json", "long_range_candidates.json", "discourse_index.json", "formula_semantics.json", "math_structure.json"]) {
    requireFile(file);
  }
  const manifest = SourceManifestZ.parse(readJson("source_manifest.json"));
  const assets = AssetManifestZ.parse(readJson("asset_manifest.json"));
  const base = ReadOnlyBaseZ.parse(readJson("base.json"));
  const structure = BookStructureSidecarZ.parse(readJson("book_structure.json"));
  if ([base.book_id, manifest.book_id, assets.book_id, structure.header.book_id].some(id => id !== bookId)
    || structure.header.profile_id !== "technical_learning") throw new Error("Mismatched publication identity");
  if (manifest.canonical_source.kind === "epub") requireFile("source.epub");
  for (const image of assets.images) if (image.stored_path) requireFile(image.stored_path);
  if (assets.cover) requireFile(assets.cover.stored_path);
  const grounded = buildBookStructureSidecar(structure.header, structure, base.lid_nodes);
  if (!structure.spine.length || grounded.dropped.length) throw new Error("BookStructure has missing spine or invalid public references");
  if (existsSync(path.join(workspaceDir, "lid_migration_map.json"))) {
    const migrationMap = LidMigrationMapV1Z.parse(readJson("lid_migration_map.json"));
    if (migrationMap.current_book_id !== bookId) throw new Error("Mismatched lid_migration_map identity");
  }
  if (existsSync(path.join(workspaceDir, "incremental_provenance.json"))) {
    const provenance = IncrementalProvenanceV1Z.parse(readJson("incremental_provenance.json"));
    if (provenance.book_id !== bookId) throw new Error("Mismatched incremental_provenance identity");
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  renameSync(workspaceDir, destination);
  return destination;
}
