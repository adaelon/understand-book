import { describe, expect, it } from "vitest";
import { renderArgumentCandidateInstructions, validateArgumentCandidates } from "../src/argument-book-candidates";
import type { ArgumentBookTarget } from "../src/argument-book-packets";
import type { LidNode } from "../src/generated/LidNode";
import { PROFILE_SIDECAR_ROUTER_VERSION } from "../src/profile-sidecar-router";

const lines = ["定理 1：若 x > 0 则其平方为正。", "$$x^2>0$$", "平方的结果大于零。", "$$y^2$$"];
const source = lines.join("\n");
const lidNodes: LidNode[] = lines.map((line, i) => ({
  lid: `1.${i + 1}`, path: [1, i + 1], kind: i % 2 ? "formula" : "paragraph", children: [],
  span: { start: source.indexOf(line), end: source.indexOf(line) + line.length },
}));
const pass1: ArgumentBookTarget = { id: "graph", windowId: 0, kind: "pass1", visibleLids: ["1.1"] };
function sidecar(kind: "discourse" | "formula", lid: string, visibleLids: string[]): ArgumentBookTarget {
  const id = `${kind}-${lid}`;
  return { id, kind, windowId: 0, visibleLids, sidecar: {
    version: "profile_sidecar_semantic_packet.v2", router_version: PROFILE_SIDECAR_ROUTER_VERSION,
    work_unit_id: id, unit_kind: kind === "discourse" ? "profile_sidecar_discourse" : "profile_sidecar_formula",
    visible_lids: visibleLids, discourse_lids: kind === "discourse" ? [lid] : [],
    formula_lids: kind === "formula" ? [lid] : [], math_anchor_lids: kind === "discourse" ? [lid] : [],
    estimated_input_tokens: 50, estimated_rendered_tokens: 50, input_hash: "input", rendered_input_sha256: "render",
  } };
}
const discourse = sidecar("discourse", "1.1", ["1.1", "1.2"]);
const formula = sidecar("formula", "1.2", ["1.1", "1.2", "1.3"]);
const otherFormula = sidecar("formula", "1.4", ["1.3", "1.4"]);
const targets = [pass1, discourse, formula, otherFormula];
const graph = { nodes: [{ id: "claim:1.1:square", type: "claim", name: "正数的平方为正", occurrences: [], source_lid: "1.1" }], edges: [] };
const paragraph = { lid: "1.1", mode: "argumentative", local_function: "definition", relations: [] };
const theorem = { anchor_lid: "1.1", kind: "theorem", label: "定理1", evidence_lids: ["1.1"], assumptions: [
  { quote: "若x>0", evidence_lids: ["1.1"] },
], references: [] };
const equation = { formula_lid: "1.2", context_lids: ["1.1", "1.3"],
  parameters: [{ symbol: "x", label: null, meaning: "平方的正数", unit: null, domain: "x > 0", evidence_lids: ["1.1", "1.2"] }],
  context_links: [{ target_lid: "1.3", relation: "explained_by", description: "后文重述平方为正的结论。", evidence_lids: ["1.2", "1.3"] }],
  composition: {
  source_lid: "1.2", meaning: "平方的结果大于零。", terms: ["x"], evidence_lids: ["1.2", "1.3"],
} };
const rows = [
  { id: pass1.id, candidate: graph },
  { id: discourse.id, candidate: { discourse_items: [paragraph], math_items: [theorem] } },
  { id: formula.id, candidate: { formula_semantics: [equation] } },
  { id: otherFormula.id, candidate: { formula_semantics: [] } },
];
const check = (items: unknown[]) => validateArgumentCandidates({ targets, response: { items }, source, lidNodes });

describe("argument packet per-target acceptance", () => {
  it("accepts out-of-order graph, discourse, grounded math, formula and an explicitly empty formula", () => {
    const result = check([...rows].reverse());
    expect(result.rejected).toEqual([]);
    expect(result.accepted.map(item => item.id)).toEqual(targets.map(target => target.id));
    expect(result.accepted[1].candidate).toMatchObject({ math_items: [{
      label: "定理 1", assumptions: [{ quote: "若 x > 0" }],
    }] });
    expect(result.accepted[2].candidate).toEqual(rows[2].candidate);
  });

  it("rejects repeated and missing IDs individually and ignores unrequested IDs", () => {
    const result = check([rows[1], rows[1], { id: "unexpected", candidate: {} }, rows[0], rows[3]]);
    expect(result.accepted.map(item => item.id)).toEqual([pass1.id, otherFormula.id]);
    expect(result.rejected).toEqual([
      { id: discourse.id, reason: "duplicate target id" }, { id: formula.id, reason: "missing target id" },
    ]);
    expect(result.unknownIds).toEqual(["unexpected"]);
  });

  it("canonicalizes the observed single-formula source_lid spelling when both coordinates match its only target", () => {
    const { formula_lid, ...details } = equation;
    const matching = { ...details, source_lid: formula_lid };
    const response = { formula_semantics: [matching] };
    expect(check([{ id: formula.id, candidate: response }]).accepted).toEqual([
      { id: formula.id, kind: "formula", candidate: { formula_semantics: [equation] } },
    ]);
    expect(matching).not.toHaveProperty("formula_lid");
    if (formula.kind !== "formula") throw new Error("expected formula fixture");
    const multiple = { ...formula, sidecar: { ...formula.sidecar, formula_lids: ["1.2", "1.3"] } };
    expect(validateArgumentCandidates({ source, lidNodes, targets: [multiple], response: {
      items: [{ id: multiple.id, candidate: response }],
    } }).rejected).toHaveLength(1);
    for (const bad of [
      details, { ...details, lid: formula_lid }, { ...details, source_lid: "1.4" }, { ...matching, formula_lid: "1.4" },
      { ...matching, composition: { ...details.composition, source_lid: "1.4" } },
      { ...matching, context_lids: ["1.4"] }, { ...matching, unexpected: true },
    ]) {
      expect(check([{ id: formula.id, candidate: { formula_semantics: [bad] } }]).accepted).toHaveLength(0);
    }
  });

  it("isolates graph, relation and formula evidence even when another target can see the cited LID", () => {
    const result = check([
      { id: pass1.id, candidate: { nodes: [{ ...graph.nodes[0], source_lid: "1.3" }], edges: [] } },
      { id: discourse.id, candidate: { discourse_items: [{ ...paragraph, relations: [{ target_lid: "1.3",
        type: "explains", direction: "forward", confidence: 0.9, evidence_lids: ["1.1", "1.3"] }] }] } },
      { id: formula.id, candidate: { formula_semantics: [{ ...equation, context_lids: ["1.4"] }] } },
      rows[3],
    ]);
    expect(result.rejected.map(item => item.id)).toEqual([pass1.id, discourse.id, formula.id]);
    expect(result.accepted.map(item => item.id)).toEqual([otherFormula.id]);
  });

  it.each([
    [pass1, { nodes: [] }, "schema_invalid"],
    [discourse, { discourse_items: [] }, "classify each"],
    [discourse, { discourse_items: [paragraph, paragraph] }, "exactly once"],
    [discourse, { discourse_items: [paragraph], formula_semantics: [] }, "discourse unit"],
    [discourse, { discourse_items: [paragraph], math_items: [{ ...theorem, label: "定理 9" }] }, "quote_not_in_evidence"],
    [discourse, { discourse_items: [{ ...paragraph, relations: [{ type: "explains", target_lid: "1.2",
      direction: "forward", confidence: 0.2, evidence_lids: ["1.1", "1.2"] }] }] }, "low_confidence"],
    [formula, {}, "array required"],
    [formula, { formula_semantics: [{ formula_lid: "1.2" }] }, "missing composition"],
    [formula, { formula_semantics: [{ ...equation, parameters: [{ symbol: "x" }] }] }, "schema"],
    [formula, { formula_semantics: [equation, equation] }, "duplicate formula_lid"],
  ] as const)("keeps sibling candidates when one candidate fails its writer gate (%#)", (target, bad, reason) => {
    const result = check(rows.map(row => row.id === target.id ? { id: row.id, candidate: bad } : row));
    expect(result.accepted).toHaveLength(targets.length - 1);
    expect(result.rejected).toEqual([{ id: target.id, reason: expect.stringContaining(reason) }]);
  });

  it("identifies each unreturned target after truncated JSON and accepts a legal empty local graph", () => {
    expect(validateArgumentCandidates({ targets, source, lidNodes, response: '{"items":[{' }).rejected.map(r => r.id))
      .toEqual(targets.map(t => t.id));
    expect(check([{ id: pass1.id, candidate: { nodes: [], edges: [] } }]).accepted).toHaveLength(1);
  });

  it("hoists misplaced top-level context_lids and fills missing visible context_lids without relaxing target isolation", () => {
    const checkFormula = (candidate: unknown) => validateArgumentCandidates({
      targets: [formula], response: { items: [{ id: formula.id, candidate }] }, source, lidNodes,
    });
    const { context_lids: _dropped, ...withoutContext } = equation;
    const omitted = checkFormula({ formula_semantics: [withoutContext] });
    expect(omitted.rejected).toEqual([]);
    expect(omitted.accepted).toEqual([{
      id: formula.id, kind: "formula", candidate: { formula_semantics: [{ ...withoutContext, context_lids: ["1.1", "1.3"] }] },
    }]);

    const partial = checkFormula({ formula_semantics: [{ ...withoutContext, context_lids: ["1.1"] }] });
    expect(partial.rejected).toEqual([]);
    expect(partial.accepted).toEqual([{
      id: formula.id, kind: "formula", candidate: { formula_semantics: [{ ...withoutContext, context_lids: ["1.1", "1.3"] }] },
    }]);

    const topLevel = checkFormula({ context_lids: ["1.1"], formula_semantics: [withoutContext] });
    expect(topLevel.rejected).toEqual([]);
    expect(topLevel.accepted).toEqual([{
      id: formula.id, kind: "formula", candidate: { formula_semantics: [{ ...withoutContext, context_lids: ["1.1", "1.3"] }] },
    }]);

    // Out-of-scope LIDs and extra unknown top-level keys remain strictly rejected.
    expect(checkFormula({ context_lids: ["1.4"], formula_semantics: [withoutContext] }).accepted).toEqual([]);
    expect(checkFormula({ context_lids: ["1.1"], extra: 1, formula_semantics: [withoutContext] }).accepted).toEqual([]);
    for (const bad of [
      { ...withoutContext, parameters: [{ ...equation.parameters[0], evidence_lids: ["1.2", "1.4"] }] },
      { ...withoutContext, composition: { ...equation.composition, evidence_lids: ["1.2", "1.4"] } },
      { ...withoutContext, context_links: [{ ...equation.context_links[0], target_lid: "1.4", evidence_lids: ["1.2", "1.4"] }] },
    ]) {
      const rejected = checkFormula({ formula_semantics: [bad] });
      expect(rejected.accepted).toEqual([]);
      expect(rejected.rejected[0].reason).toContain("evidence_out_of_scope");
    }
  });

  it("renders only the required contract kinds, once per packet, with all optional nested candidate shapes", () => {
    const rules = renderArgumentCandidateInstructions(targets);
    expect(rules.match(/formula →/g)).toHaveLength(1);
    for (const field of ["occurrences", "source_lid", "rhetorical_move", "math_items", "target_label", "context_links", "domain"]) {
      expect(rules).toContain(field);
    }
    const formulaOnly = renderArgumentCandidateInstructions([formula, otherFormula]);
    const example = JSON.parse(formulaOnly.split("\n").find(line => line.startsWith("formula → "))!.slice("formula → ".length));
    expect(example.formula_semantics[0].context_lids).toEqual(["1.1"]);
    expect(check([{ id: formula.id, candidate: example }]).accepted).toHaveLength(1);
    expect(formulaOnly).toContain("函数、运算列入 terms");
    expect(formulaOnly).toContain("相邻段落明确解释、推导、比较或使用本式时");
    expect(formulaOnly).not.toContain("discourse_items");
    expect(formulaOnly).not.toContain("occurrences");
  });
});
