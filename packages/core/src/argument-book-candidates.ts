import type { ArgumentBookTarget } from "./argument-book-packets";
import { gateTechnicalLearningDiscourseCandidates, MIN_RELATION_CONFIDENCE } from "./discourse-index";
import { parseExtractorCandidate, PROFILE_SIDECAR_FIELD_CONTRACTS_V1 } from "./extractor-contract";
import { gateFormulaSemanticsCandidate } from "./formula-semantics";
import type { LidNode } from "./generated/LidNode";
import { MathStructureKindZ } from "./math-structure";
import type { Pass1Output } from "./merge";
import { parsePass1WindowCandidate } from "./pass1-reduction";
import type { ProfileSidecarExtractionOutput } from "./profile-sidecar-build";
import { buildProfileSidecarSemanticArtifact } from "./profile-sidecar-router";

export type AcceptedArgumentCandidate =
  | { id: string; kind: "pass1"; candidate: Pass1Output }
  | { id: string; kind: "discourse" | "formula"; candidate: ProfileSidecarExtractionOutput };

export interface ArgumentCandidateValidation {
  accepted: AcceptedArgumentCandidate[];
  rejected: { id: string; reason: string }[];
  unknownIds: string[];
}

/** Render each required contract once, regardless of how many targets share it. */
export function renderArgumentCandidateInstructions(targets: readonly ArgumentBookTarget[]): string {
  const rules = [
    '阅读各目标共用的原文，一次提交严格 JSON {"items":[{"id":"目标ID","candidate":{...}}]}。每个目标恰好一项，沿用原 ID。',
    "各项目均只可使用本目标 visible_lids 内的证据。逐字回填原 LID。保留原文中的前提、否定、符号与结论，只输出有根据的关系。",
  ];
  if (targets.some(target => target.kind === "pass1")) {
    rules.push(
      'pass1 → {"nodes":[],"edges":[]}。实体、概念和可判真假的断言均须抽取；无可抽取内容时两个数组可为空。',
      "节点字段 id,type,name,occurrences,source_lid 均必填。entity 与 concept 的 id 为 类型:规范化名（小写下划线），occurrences 列出现处，source_lid 为 null。claim 的 id 为 claim:LID:短slug，source_lid 为单个断言所在处，occurrences 为 []。",
      '每条边含 source,target（本项节点 id），type（如 defines、builds_on、contradicts），direction（directed 或 undirected），scope:"local"，weight（0 至 1）。',
    );
  }
  if (targets.some(target => target.kind === "discourse")) {
    rules.push(
      'discourse → {"discourse_items":[...]}。按 discourse_lids 的每个锚点返回一项，读全该段及关联公式。每项必填 lid,mode,relations，可选 local_function,rhetorical_move,local_summary（1 至 200 字）。',
      `relations 可空。每条含 target_lid,type,direction,confidence（至少 ${MIN_RELATION_CONFIDENCE}）,evidence_lids（含本项 lid 及 target_lid），可加 family。仅相邻不足以成立关系。`,
      ...PROFILE_SIDECAR_FIELD_CONTRACTS_V1.flatMap(field => "enum_values" in field
        ? [`${field.field} = ${field.enum_values.join("|")}`] : []),
    );
  }
  if (targets.some(target => target.kind === "discourse" && target.sidecar.math_anchor_lids.length > 0)) {
    rules.push(
      'discourse 可选 math_items。对 math_anchor_lids 中原文确实引入的数学对象，每个锚点至多一项。含 anchor_lid,kind,evidence_lids（含锚点）,assumptions,references；可加原文逐字 label。',
      `kind 及 target_kind = ${MathStructureKindZ.options.join("|")}。assumptions 每项含 quote,evidence_lids，逐字保留对象明示条件。references 每项含 relation（uses|proves|asks_to_prove|refers_to）,target_kind,target_label,scope（local|external）,quote,evidence_lids。原文证明用 proves，要求读者证明的习题用 asks_to_prove。所有引文与标签须逐字匹配所引证据。`,
    );
  }
  if (targets.some(target => target.kind === "formula")) {
    rules.push(
      'formula → {"formula_semantics":[{"formula_lid":"1.2","context_lids":["1.1"],"composition":{"source_lid":"1.2","terms":["p","1-p"],"meaning":"相加得到两种互补事件的总概率。","evidence_lids":["1.2"]}}]}',
      "把示例的两个 1.2 换成本目标 formula_lids 中的原始坐标，context_lids 写在每项公式内（只填本目标 visible_lids 中的上下文）。连读公式、相邻文字及行内符号，以简体中文完成以下三项；无法解释该式时返回空数组。",
      "① composition：terms 按公式顺序列出有意义的分量、函数和运算（如 sin、cos、mod），meaning 说明它们怎样组成结果与成立条件，evidence_lids 列依据。",
      "② parameters：逐个说明变量或原文明确定义的量，即使 meaning 已提到。每项含 symbol,label,meaning,unit,domain,evidence_lids。函数、运算列入 terms。按原文写变量的含义：如正文说明 d 是编码维数、d/2 对分量构成 d 维向量，应保留这层联系；仅出现指数 d/2−1 时不足以作此判断。未知 label、unit、domain 用 null。",
      "③ context_links：相邻段落明确解释、推导、比较或使用本式时，逐条写 target_lid,relation,description,evidence_lids（含公式及目的段）。所有 evidence_lids 与 target_lid 均须属于本目标 visible_lids（参数与链接的 evidence_lids 非空）；仅在相应内容无原文依据时留空。",
    );
  }
  return rules.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectFormulaCitedLids(item: Record<string, unknown>): string[] {
  const cited: string[] = [];
  const pushLids = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (typeof entry === "string" && entry.length > 0) cited.push(entry);
    }
  };
  if (Array.isArray(item.parameters)) {
    for (const parameter of item.parameters) {
      if (isRecord(parameter)) pushLids(parameter.evidence_lids);
    }
  }
  if (isRecord(item.composition)) pushLids(item.composition.evidence_lids);
  if (Array.isArray(item.context_links)) {
    for (const link of item.context_links) {
      if (!isRecord(link)) continue;
      if (typeof link.target_lid === "string" && link.target_lid.length > 0) cited.push(link.target_lid);
      pushLids(link.evidence_lids);
    }
  }
  return cited;
}

function normalizeFormulaCandidate(candidate: unknown, formulaLids: string[], visibleLids: readonly string[]): unknown {
  if (!isRecord(candidate) || !Array.isArray(candidate.formula_semantics)) return candidate;
  let root: Record<string, unknown> = candidate;
  let items: unknown[] = candidate.formula_semantics;

  // Hoist a misplaced top-level context_lids into the sole formula item so scope validation still checks it.
  if (
    "context_lids" in root
    && Array.isArray(root.context_lids)
    && items.length === 1
    && isRecord(items[0])
    && !("context_lids" in items[0])
    && Object.keys(root).every(key => key === "formula_semantics" || key === "context_lids")
  ) {
    const { context_lids, ...rest } = root;
    root = rest;
    items = [{ ...items[0], context_lids }];
  }

  // Canonicalize the observed single-formula source_lid spelling when both coordinates match its only target.
  if (formulaLids.length === 1 && items.length === 1) {
    const item = items[0];
    if (
      isRecord(item)
      && !("formula_lid" in item)
      && item.source_lid === formulaLids[0]
      && isRecord(item.composition)
      && item.composition.source_lid === formulaLids[0]
    ) {
      const { source_lid: formula_lid, ...fields } = item;
      items = [{ formula_lid, ...fields }];
    }
  }

  // Ensure cited LIDs that are already within this target's visibleLids are included in context_lids
  // without adding any out-of-scope LIDs or dropping any explicit (possibly invalid) context_lids.
  const visibleSet = new Set(visibleLids);
  let itemsChanged = items !== candidate.formula_semantics;
  const normalizedItems = items.map(raw => {
    if (!isRecord(raw) || typeof raw.formula_lid !== "string" || !raw.formula_lid.length) return raw;
    if (raw.context_lids !== undefined && (!Array.isArray(raw.context_lids) || !raw.context_lids.every(lid => typeof lid === "string"))) {
      return raw;
    }
    const existing = (raw.context_lids as string[] | undefined) ?? [];
    const present = new Set<string>([raw.formula_lid, ...existing]);
    const missing: string[] = [];
    for (const lid of collectFormulaCitedLids(raw)) {
      if (visibleSet.has(lid) && !present.has(lid)) {
        present.add(lid);
        missing.push(lid);
      }
    }
    if (!missing.length) return raw;
    itemsChanged = true;
    return { ...raw, context_lids: [...existing, ...missing] };
  });

  if (root === candidate && !itemsChanged) return candidate;
  return { ...root, formula_semantics: normalizedItems };
}

function acceptCandidate(
  target: ArgumentBookTarget,
  candidate: unknown,
  source: string,
  byLid: ReadonlyMap<string, LidNode>,
): AcceptedArgumentCandidate {
  const { id, kind, visibleLids } = target;
  if (kind === "pass1") return { id, kind, candidate: parsePass1WindowCandidate(candidate, visibleLids) };
  const packet = target.sidecar;
  const input = kind === "formula" ? normalizeFormulaCandidate(candidate, packet.formula_lids, visibleLids) : candidate;
  const output = parseExtractorCandidate("profile_sidecar", input, {
    allowed_evidence_lids: visibleLids, formula_lids: packet.formula_lids,
  });
  const artifact = buildProfileSidecarSemanticArtifact({ ...packet, visible_lids: visibleLids }, output, { source, byLid });
  const visibleNodes = visibleLids.map(lid => byLid.get(lid)!);
  if (kind === "discourse") {
    const anchors = new Set(artifact.discourse_items.map(item => item.lid));
    if (artifact.discourse_items.length !== anchors.size || packet.discourse_lids.some(lid => !anchors.has(lid))) {
      throw new Error("discourse_items must classify each discourse_lid exactly once");
    }
    const { dropped } = gateTechnicalLearningDiscourseCandidates(artifact.discourse_items, visibleNodes);
    if (dropped.length) throw new Error(`discourse_items ${dropped[0].lid}: ${dropped[0].reason}`);
    return { id, kind, candidate: { ...output, ...(output.math_items && { math_items: artifact.math_items }) } };
  }
  if (!output.formula_semantics) throw new Error("formula_semantics array required (use [] when ungrounded)");
  const seen = new Set<string>();
  for (const formula of output.formula_semantics) {
    if (seen.has(formula.formula_lid)) throw new Error(`duplicate formula_lid: ${formula.formula_lid}`);
    seen.add(formula.formula_lid);
    const { pending } = gateFormulaSemanticsCandidate(formula, visibleNodes, { contextLids: formula.context_lids });
    if (pending.length) throw new Error(`formula_semantics ${formula.formula_lid}: ${pending[0].reason}`);
  }
  return { id, kind, candidate: output };
}

type ArgumentCandidateSource =
  | { lidNodes: readonly LidNode[]; byLid?: never }
  | { byLid: ReadonlyMap<string, LidNode>; lidNodes?: readonly LidNode[] };

export function validateArgumentCandidates(input: ArgumentCandidateSource & {
  targets: readonly ArgumentBookTarget[];
  response: unknown;
  source: string;
}): ArgumentCandidateValidation {
  const result: ArgumentCandidateValidation = { accepted: [], rejected: [], unknownIds: [] };
  let response = input.response;
  if (typeof response === "string") {
    try { response = JSON.parse(response); } catch { response = undefined; }
  }
  if (!isRecord(response) || !Array.isArray(response.items)) {
    result.rejected = input.targets.map(({ id }) => ({ id, reason: "expected JSON object with items array" }));
    return result;
  }

  const expected = new Set(input.targets.map(target => target.id));
  const itemsById = new Map<string, Record<string, unknown>[]>();
  const unknownIds = new Set<string>();
  for (const item of response.items) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    if (!expected.has(item.id)) {
      unknownIds.add(item.id);
      continue;
    }
    const previous = itemsById.get(item.id);
    if (previous) previous.push(item);
    else itemsById.set(item.id, [item]);
  }
  result.unknownIds = [...unknownIds];
  const byLid = input.byLid ?? new Map(input.lidNodes.map(node => [node.lid, node]));
  for (const target of input.targets) {
    const items = itemsById.get(target.id);
    if (items?.length !== 1) {
      result.rejected.push({ id: target.id, reason: items ? "duplicate target id" : "missing target id" });
      continue;
    }
    try {
      const item = items[0];
      if (!("candidate" in item) || Object.keys(item).length !== 2) throw new Error("expected {id,candidate}");
      result.accepted.push(acceptCandidate(target, item.candidate, input.source, byLid));
    } catch (error) {
      result.rejected.push({ id: target.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
