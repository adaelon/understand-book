import { buildEnginePath } from "./build-engine-path.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");
const pluginRoot = path.join(repoRoot, "plugins", "understand-book-antigravity");
const sourceContractOnly = process.argv.includes("--source-contract-only");

class BridgeRpcClient {
  constructor(launcherPath, cwd, env) {
    this.child = spawn("cmd.exe", ["/d", "/s", "/c", launcherPath], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.pending = new Map();
    this.nextId = 1;
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined || msg.id === null) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bridge RPC timeout on ${method}; stderr=${this.stderr}`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${payload}\n`, "utf8", (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  async callTool(name, args, meta) {
    const resp = await this.request("tools/call", {
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    });
    if (resp.error) {
      return { rpcError: resp.error };
    }
    const textItem = resp.result?.content?.find((item) => item.type === "text");
    assert(textItem, `Missing text item in tool result for ${name}`);
    return {
      isError: Boolean(resp.result?.isError),
      payload: JSON.parse(textItem.text),
    };
  }

  close() {
    this.lines.close();
    if (!this.child.killed) {
      this.child.stdin.end();
      this.child.kill();
    }
  }
}

function argumentLocalResponse(semanticInput) {
  const scopesLine = semanticInput.split("\nShared source in reading order\n")[0].split("\n").at(-1);
  const scopes = JSON.parse(scopesLine);
  return {
    items: scopes.map((scope) => {
      const lid = scope.visible_lids[0];
      if (scope.kind === "pass1") {
        return {
          id: scope.id,
          candidate: {
            nodes: [
              {
                id: "concept:energy",
                type: "concept",
                name: "Energy",
                occurrences: [lid],
                source_lid: null,
              },
            ],
            edges: [],
          },
        };
      }
      if (scope.kind === "discourse") {
        return {
          id: scope.id,
          candidate: {
            discourse_items: scope.discourse_lids.map((dlid) => ({
              lid: dlid,
              mode: "informative",
              relations: [],
            })),
          },
        };
      }
      return {
        id: scope.id,
        candidate: {
          formula_semantics: scope.formula_lids.map((flid) => ({
            formula_lid: flid,
            composition: {
              source_lid: flid,
              terms: ["mass"],
              meaning: "Rest energy is proportional to mass.",
              evidence_lids: [flid],
            },
          })),
        },
      };
    }),
  };
}

function argumentStructureResponse(semanticInput) {
  const start = Math.max(semanticInput.lastIndexOf("\n{\n"), semanticInput.lastIndexOf('\n{"phase":'));
  const packet = JSON.parse(semanticInput.slice(start + 1));
  switch (packet.phase) {
    case "chapter_batch":
      return {
        chapters: packet.units.map((u) => {
          const lid = u.excerpts[0].lid;
          const text = u.excerpts[0].text.slice(0, 240);
          return {
            unit_lid: u.unit_lid,
            role: "foundation",
            summary: { text, evidence_lids: [lid] },
            key_stops: [{ id: "energy", lid, type: "claim", reason: { text, evidence_lids: [lid] } }],
            macro_stop_ids: ["energy"],
          };
        }),
      };
    case "chapter_slice": {
      const lid = packet.excerpts[0].lid;
      const text = packet.excerpts[0].text.slice(0, 240);
      return {
        unit_lid: packet.unit_lid,
        slice_index: packet.slice_index,
        role_hint: "foundation",
        summary: { text, evidence_lids: [lid] },
        key_stops: [{ id: `sl${packet.slice_index}`, lid, type: "claim", reason: { text, evidence_lids: [lid] } }],
      };
    }
    case "chapter_reduce": {
      const firstSlice = packet.slice_observations[0];
      const stops = packet.slice_observations
        .flatMap((s) => s.key_stops.map((k) => ({ id: k.id, lid: k.lid, type: k.type, reason: k.reason })))
        .slice(0, 16);
      return {
        chapters: [{
          unit_lid: packet.unit_lid,
          role: "foundation",
          summary: firstSlice.summary,
          key_stops: stops,
          macro_stop_ids: stops.slice(0, 4).map((s) => s.id),
        }],
      };
    }
    case "theme_synthesis": {
      const [c0, c1] = packet.chapters;
      const lid0 = c0.allowed_evidence_lids[0];
      const lid1 = c1.allowed_evidence_lids[0];
      return {
        throughlines: [{
          id: "theme-energy",
          name: "Mass and energy",
          summary: { text: "Both chapters use rest energy to relate mass to energy.", evidence_lids: [lid0, lid1] },
          unit_lids: [c0.unit_lid, c1.unit_lid],
          key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
        }],
        dependencies: [{
          unit_lid: c1.unit_lid,
          depends_on: c0.unit_lid,
          prerequisite: { text: c0.source_quotes[0].text.slice(0, 240), evidence_lids: [lid0] },
          application: { text: c1.source_quotes[0].text.slice(0, 240), evidence_lids: [lid1] },
          rationale: "The second chapter applies the first relation.",
        }],
      };
    }
    case "theme_cluster_plan": {
      const [c0, c1] = packet.chapters;
      return {
        theme_drafts: [{
          id: `draft-${packet.cluster_id}`,
          name: "Mass and energy",
          question: "How does mass determine rest energy?",
          unit_lids: [c0.unit_lid, c1.unit_lid],
          key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
        }],
      };
    }
    case "theme_verify": {
      const [c0, c1] = packet.chapters;
      const lid0 = c0.allowed_evidence_lids[0];
      const lid1 = c1.allowed_evidence_lids[0];
      return {
        keep: true,
        throughline: {
          id: packet.candidate_theme.ref,
          name: packet.candidate_theme.name,
          summary: { text: "Both chapters use rest energy to relate mass to energy.", evidence_lids: [lid0, lid1] },
          unit_lids: [c0.unit_lid, c1.unit_lid],
          key_stop_ids: [c0.key_stops[0].id, c1.key_stops[0].id],
        },
        dependencies: [{
          unit_lid: c1.unit_lid,
          depends_on: c0.unit_lid,
          prerequisite: { text: c0.source_quotes[0].text.slice(0, 240), evidence_lids: [lid0] },
          application: { text: c1.source_quotes[0].text.slice(0, 240), evidence_lids: [lid1] },
          rationale: "The second chapter applies the first relation.",
        }],
      };
    }
    case undefined: {
      const unit = packet.parent_unit_lid;
      const evidence = packet.reference_scope.evidence_by_unit[unit];
      const lid = evidence[0];
      const reason = {
        text: packet.excerpts.find((e) => e.lid === lid).text,
        evidence_lids: [lid],
      };
      return {
        version: "book_structure_fragment_observation.v1",
        parent_unit_lid: unit,
        summary_fragments: [reason],
        candidate_key_stops: [
          { id: "energy", lid, type: "claim", meaning: reason.text, conditions: [], reason },
        ],
        role_hints: ["foundation"],
        dependency_hints: [],
        evidence_lids: [lid],
      };
    }
    case "outline": {
      return {
        chapters: packet.input.chapters.map((c) => ({
          unit_lid: c.unit_lid,
          question: c.overview,
          progression: c.overview,
        })),
        themes: [],
      };
    }
    case "chapter": {
      if (!packet.input.inspected.length) {
        return { kind: "inspect", refs: [packet.input.index.items[0].ref] };
      }
      const stop = packet.input.inspected[0];
      return {
        kind: "select",
        selection: {
          unit_lid: packet.input.unit_lid,
          role: "foundation",
          summary: stop.reason,
          accepted_stop_refs: [stop.ref],
          macro_stop_refs: [stop.ref],
        },
      };
    }
    case "plan": {
      return {
        themes: [
          {
            ref: "theme:energy",
            question: "How does mass determine rest energy?",
            distinction: "Energy and a change in mass",
            unit_lids: packet.input.chapters.map((c) => c.unit_lid),
            member_refs: packet.input.candidate_index.map((c) => c.ref),
          },
        ],
      };
    }
    case "theme": {
      if (!packet.input.inspected.length) {
        return { kind: "inspect", refs: packet.input.theme.member_refs };
      }
      const stops = packet.input.inspected.map((s) => s.material);
      return {
        kind: "resolve",
        result: {
          ref: packet.input.theme.ref,
          name: "Mass and energy",
          summary: {
            text: "Both chapters use rest energy to relate mass to energy.",
            evidence_lids: stops.flatMap((s) => s.evidence_lids),
          },
          stages: stops.map((s) => ({
            unit_lid: s.unit_lid,
            development: s.reason,
            member_refs: [s.ref],
          })),
          dependencies: [
            {
              unit_lid: stops[1].unit_lid,
              depends_on: stops[0].unit_lid,
              prerequisite: stops[0].reason,
              application: stops[1].reason,
              rationale: "The second chapter applies the first relation.",
            },
          ],
        },
      };
    }
    case "reconcile":
      return { edits: [], merges: [], unresolved: [] };
    default:
      throw new Error(`Unexpected structure phase: ${String(packet.phase)}`);
  }
}

function synthesizeValidCandidate(semanticInput, outputContract) {
  if (outputContract?.work_unit_kind === "argument_packet") {
    return outputContract.stage === "book_structure"
      ? argumentStructureResponse(semanticInput)
      : argumentLocalResponse(semanticInput);
  }
  return { nodes: [], edges: [] };
}

async function verifyStaticContracts() {
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "understand-book");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert(existsSync(path.join(pluginRoot, "assets", "logo.svg")), "logo.svg must exist");

  const agentText = await readFile(path.join(pluginRoot, "agents", "understand_book_executor.md"), "utf8");
  for (const marker of [
    "name: understand_book_executor",
    "subagent: true",
    "mainAgent: false",
    "tools: []",
    "understand_book_executor_mcp",
    "executor_open",
    "executor_input_next",
    "executor_generation_start",
    "executor_submit_candidate",
    "automatic_build_executor_session.v3",
    "automatic_build_executor_lifecycle.v2",
    "bootstrap_unavailable",
  ]) {
    assert(agentText.includes(marker), `Executor subagent is missing marker: ${marker}`);
  }

  const buildSkillText = await readFile(
    path.join(pluginRoot, "skills", "understand-book-build", "SKILL.md"),
    "utf8",
  );
  for (const marker of [
    "name: understand-book-build",
    "The root never reads, receives, summarizes, caches, or forwards semantic input or candidate JSON.",
    "executor_open",
    "executor_input_next",
    "executor_generation_start",
    "executor_submit_candidate",
    "Never read a child subagent's `transcript.jsonl`",
    "standard-plan",
    "argument-book start",
    "argument-book poll",
    "build.step",
    "build.refill",
    "build.prepare",
    "diagnose-child.mjs",
  ]) {
    assert(buildSkillText.includes(marker), `Build skill is missing marker: ${marker}`);
  }

  const agyValidate = spawnSync(
    process.platform === "win32" ? "agy.exe" : "agy",
    ["plugin", "validate", pluginRoot, "--strict", "--json"],
    { encoding: "utf8" },
  );
  if (!agyValidate.error) {
    assert.equal(
      agyValidate.status,
      0,
      `agy plugin validate --strict failed:\n${agyValidate.stdout}\n${agyValidate.stderr}`,
    );
    const report = JSON.parse(agyValidate.stdout);
    assert.deepEqual(report.findings, [], "agy plugin validate --strict must report zero findings");
    assert.equal(report.components.agents, 1);
    assert.equal(report.components.skills, 3);
    assert.equal(report.components.hooks, 1);
    assert.equal(report.components.mcpServers, 1);
  }
}

function verifyPreToolHook() {
  const hookScript = path.join(pluginRoot, "scripts", "guard-root-executor-tools.mjs");
  const rootId = randomUUID();
  const childId = randomUUID();

  const rootAttempt = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({
      conversationId: rootId,
      rootConversationId: rootId,
      toolCall: { name: "mcp_understand_book_build_executor_executor_open" },
    }),
    encoding: "utf8",
  });
  assert.equal(rootAttempt.status, 0);
  assert.equal(JSON.parse(rootAttempt.stdout).decision, "deny", "Root executor call must be denied by hook");

  const childAttempt = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({
      conversationId: childId,
      parentConversationId: rootId,
      rootConversationId: rootId,
      toolCall: { name: "mcp_understand_book_build_executor_executor_open" },
    }),
    encoding: "utf8",
  });
  assert.equal(childAttempt.status, 0);
  assert.equal(JSON.parse(childAttempt.stdout).decision, "allow", "Dedicated child executor call must be allowed");
}

async function driveSingleWorkerOnSharedBridge(bridge, handoffRef, rootId, testMistypedFirst = false) {
  const childId = randomUUID();
  const meta = {
    "antigravity.google/conversation_id": childId,
    "antigravity.google/parent_conversation_id": rootId,
    "antigravity.google/root_conversation_id": rootId,
  };

  if (testMistypedFirst) {
    const badRef = `abhandoff1_${"f".repeat(60)}0000`;
    const mistypedRef = badRef === handoffRef ? `abhandoff1_${"e".repeat(60)}0000` : badRef;
    const badAttempt = await bridge.callTool(
      "executor_open",
      {
        version: "automatic_build_executor_open_request.v3",
        opaque_handoff_ref: "abhandoff1_invalid_short",
      },
      meta,
    );
    assert.equal(badAttempt.isError, true);
    assert.equal(badAttempt.payload.version, "automatic_build_executor_mcp_error.v2");
    assert.equal(badAttempt.payload.diagnostic_code, "invalid_arguments");
    assert.equal(badAttempt.payload.phase, "open");
    void mistypedRef;

    const diagRun = spawnSync(
      process.execPath,
      [path.join(pluginRoot, "scripts", "diagnose-child.mjs"), rootId, childId, handoffRef],
      { env: bridge.child.spawnargs ? bridge.envSnapshot : process.env, encoding: "utf8" },
    );
    assert.equal(diagRun.status, 0, `diagnose-child failed: ${diagRun.stderr}`);
    const diag = JSON.parse(diagRun.stdout);
    assert.equal(diag.version, "automatic_build_child_open_diagnostic.v1");
    assert.equal(diag.status, "observed");
    assert.equal(diag.connection_state, "unbound");
    assert.equal(diag.open_call_correction?.version, "automatic_build_open_call_correction.v1");
    assert.equal(diag.open_call_correction?.issued_handoff_ref, handoffRef);
    assert.equal(diag.open_call_correction?.cause, "invalid_ref");
  }

  let currentResp = await bridge.callTool(
    "executor_open",
    {
      version: "automatic_build_executor_open_request.v3",
      opaque_handoff_ref: handoffRef,
    },
    meta,
  );
  assert.equal(currentResp.isError, false, `executor_open failed: ${JSON.stringify(currentResp.payload)}`);

  let chunks = [];
  let rpcCount = 1;
  let fastPathGenerateCount = 0;
  let multiSliceBatchCount = 0;
  for (let step = 0; step < 200; step++) {
    const serializedRespBytes = Buffer.byteLength(JSON.stringify(currentResp.payload), "utf8");
    assert(
      serializedRespBytes <= 9_000,
      `Tool response exceeded Antigravity inline limit (${serializedRespBytes} bytes > 9000)`,
    );
    const action = currentResp.payload.action;
    assert(action, `Missing action in response: ${JSON.stringify(currentResp.payload)}`);
    if (action.kind === "DELIVER_INPUT") {
      chunks = [];
      rpcCount += 1;
      currentResp = await bridge.callTool("executor_input_next", action.next_request, meta);
      assert.equal(currentResp.isError, false);
    } else if (action.kind === "INPUT_BATCH") {
      const batch = action.batch;
      multiSliceBatchCount += 1;
      if (batch.first_ordinal === 0) {
        chunks = [];
      }
      for (const ch of batch.chunks) {
        if (ch.segment === "semantic_input") {
          chunks.push(ch.payload_utf8);
        }
      }
      rpcCount += 1;
      if (!batch.final_for_generation) {
        // On the very first non-final slice in a worker, intentionally simulate a premature
        // executor_generation_start slip and verify the bridge guards it cleanly instead of
        // penetrating upstream with protocol_incompatible.
        if (multiSliceBatchCount === 1) {
          currentResp = await bridge.callTool(
            "executor_generation_start",
            {
              version: "automatic_build_executor_generation_start_request.v3",
              opaque_session_ref: batch.opaque_session_ref,
              generation_input_ref: batch.generation_input_ref,
              confirmed_through_ordinal: batch.last_ordinal,
            },
            meta,
          );
        } else {
          currentResp = await bridge.callTool(
            "executor_input_next",
            {
              version: "automatic_build_executor_input_next_request.v4",
              opaque_session_ref: batch.opaque_session_ref,
              generation_input_ref: batch.generation_input_ref,
              ack_through_ordinal: batch.last_ordinal,
            },
            meta,
          );
        }
      } else {
        // Intentionally reproduce the 019c4490 subagent slip: call executor_input_next with
        // ack_through_ordinal = final last_ordinal on a final_for_generation=true batch instead of
        // executor_generation_start, and verify the bridge translates it cleanly to GENERATE.
        currentResp = await bridge.callTool(
          "executor_input_next",
          {
            version: "automatic_build_executor_input_next_request.v4",
            opaque_session_ref: batch.opaque_session_ref,
            generation_input_ref: batch.generation_input_ref,
            ack_through_ordinal: batch.last_ordinal,
          },
          meta,
        );
      }
      assert.equal(currentResp.isError, false, `Batch transition failed: ${JSON.stringify(currentResp.payload)}`);
    } else if (action.kind === "GENERATE") {
      if (action.delivered_input) {
        fastPathGenerateCount += 1;
        if (action.delivered_input.first_ordinal === 0) {
          chunks = [];
        }
        for (const ch of action.delivered_input.chunks) {
          if (ch.segment === "semantic_input") {
            chunks.push(ch.payload_utf8);
          }
        }
      }
      const fullSemanticInput = chunks.join("");
      const fullValid = synthesizeValidCandidate(fullSemanticInput, action.output_contract);
      const forceCliffRetry =
        fullSemanticInput.includes("Cliff section 24:") &&
        !action.retry_feedback &&
        action.output_contract?.work_unit_kind === "argument_packet" &&
        Array.isArray(fullValid.items) &&
        fullValid.items.length > 1;
      const candidate = forceCliffRetry
        ? { items: fullValid.items.slice(1) }
        : fullValid;
      // On step === 1, intentionally corrupt opaque_session_ref & candidate_sink_ref to verify
      // executor-mcp-bridge.mjs auto-heals mistyped in-session refs for a bound child connection!
      const simulateMistypedSessionRefs = step === 1 && action.output_contract?.work_unit_kind === "argument_packet";
      const submitArgs = {
        version: "automatic_build_executor_candidate_submit.v3",
        opaque_session_ref: simulateMistypedSessionRefs
          ? `${action.opaque_session_ref.slice(0, -1)}x`
          : action.opaque_session_ref,
        candidate_sink_ref: simulateMistypedSessionRefs
          ? `${action.candidate_sink_ref.slice(0, -1)}x`
          : action.candidate_sink_ref,
        candidate,
      };
      rpcCount += 1;
      currentResp = await bridge.callTool("executor_submit_candidate", submitArgs, meta);
      assert.equal(currentResp.isError, false, `submit_candidate failed: ${JSON.stringify(currentResp.payload)}`);
      if (step === 0 && currentResp.payload.action?.kind !== "WAIT") {
        // Verify idempotent replay safety across auto-drained fast-path transitions!
        const replayed = await bridge.callTool("executor_submit_candidate", submitArgs, meta);
        assert.deepEqual(replayed, currentResp);
      }
    } else if (action.kind === "WAIT") {
      rpcCount += 1;
      currentResp = await bridge.callTool(
        "executor_open",
        {
          version: "automatic_build_executor_open_request.v3",
          opaque_handoff_ref: handoffRef,
        },
        meta,
      );
      assert.equal(currentResp.isError, false);
    } else if (action.kind === "DONE") {
      // Verify that reopening a terminal child connection returns connection_terminal without crashing the bridge!
      const terminalReopen = await bridge.callTool(
        "executor_open",
        {
          version: "automatic_build_executor_open_request.v3",
          opaque_handoff_ref: handoffRef,
        },
        meta,
      );
      assert.equal(terminalReopen.isError, true);
      assert.equal(terminalReopen.payload.diagnostic_code, "connection_terminal");
      return { childId, status: action.status, rpcCount, fastPathGenerateCount, multiSliceBatchCount };
    } else {
      throw new Error(`Unexpected action kind: ${action.kind}`);
    }
  }
  throw new Error("Worker exceeded maximum step count");
}

async function verifySharedBridgeConcurrentBuild() {
  const sidecar = buildEnginePath();
  const sandbox = await mkdtemp(path.join(tmpdir(), "ub-agy-plugin-verify-"));
  const registryRoot = path.join(sandbox, "driver-registry");
  const workRoot = path.join(sandbox, "workspace");
  const env = {
    ...process.env,
    UNDERSTAND_BOOK_BUILD_EXE: sidecar,
    UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT: registryRoot,
  };

  const launcher = path.join(pluginRoot, "scripts", "start-build-executor-mcp.cmd");
  const bridge = new BridgeRpcClient(launcher, pluginRoot, env);
  bridge.envSnapshot = env;

  try {
    // 1. Verify Antigravity's server/discover probe gets -32601 Method not found
    const discover = await bridge.request("server/discover", {});
    assert.equal(discover.error?.code, -32601);

    // 2. Verify MCP initialize + tools/list
    const init = await bridge.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "antigravity-client", version: "1.0.0" },
    });
    assert.equal(init.result?.protocolVersion, "2025-11-25");

    const toolsList = await bridge.request("tools/list", {});
    const toolNames = toolsList.result?.tools?.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "executor_open",
      "executor_input_next",
      "executor_generation_start",
      "executor_submit_candidate",
    ]);

    // 3. Verify Root conversation is hard-blocked by the bridge itself
    const rootId = randomUUID();
    const rootBlocked = await bridge.callTool(
      "executor_open",
      {
        version: "automatic_build_executor_open_request.v3",
        opaque_handoff_ref: `abhandoff1_${"0".repeat(64)}`,
      },
      {
        "antigravity.google/conversation_id": rootId,
        "antigravity.google/root_conversation_id": rootId,
      },
    );
    assert(rootBlocked.rpcError, "Bridge must reject root conversation tool calls");

    // 4. Plan and drive a 2-chapter legacy standard build with 2 concurrent workers over the SINGLE shared bridge!
    const bookMd = path.join(sandbox, "sample-book.md");
    await writeFile(
      bookMd,
      [
        "# Sample Systems Book",
        "",
        "## Chapter 1: Isolation Boundaries",
        "",
        "Process isolation ensures that a single worker crash or lease expiry never corrupts sibling sessions.",
        "",
        "## Chapter 2: Deterministic Acceptance",
        "",
        "Every candidate is validated against its source LIDs and schema before durable publication.",
        "",
      ].join("\n"),
      "utf8",
    );

    const planned = spawnSync(
      sidecar,
      ["legacy-plan", bookMd, "--root", workRoot, "--book-id", "agy-bridge-smoke"],
      { env, encoding: "utf8" },
    );
    assert.equal(planned.status, 0, `legacy-plan failed: ${planned.stderr}`);
    const planProj = JSON.parse(planned.stdout);
    assert.equal(planProj.version, "explicit_legacy_build_plan.v1");

    const created = spawnSync(sidecar, ["build.step"], {
      env,
      encoding: "utf8",
      input: JSON.stringify({
        version: "automatic_build_invocation_create.v1",
        target_input: bookMd,
        root_dir: workRoot,
        build_plan_path: planProj.build_plan_path,
        quality_profile: "full",
        max_parallel: 2,
        created_at: new Date().toISOString(),
      }),
    });
    assert.equal(created.status, 0, `invocation create failed: ${created.stderr}`);
    const invocationRef = JSON.parse(created.stdout).invocation_ref;
    assert(invocationRef, "Missing invocation_ref");

    let stepOut = spawnSync(sidecar, ["build.step"], {
      env,
      encoding: "utf8",
      input: JSON.stringify({
        version: "automatic_build_step_request.v1",
        invocation_ref: invocationRef,
        available_agent_slots: 2,
      }),
    });
    assert.equal(stepOut.status, 0, `initial build.step failed: ${stepOut.stderr}`);
    let step = JSON.parse(stepOut.stdout);
    assert.equal(step.action?.kind, "SPAWN_EXECUTORS");
    const firstWave = step.action.executors.slice(0, 2);
    assert(firstWave.length >= 1, "Expected at least one executor launch");

    // Drive the first wave concurrently over the SINGLE shared bridge (including mistyped-ref recovery on worker 0!)
    const waveResults = await Promise.all(
      firstWave.map((launch, idx) =>
        driveSingleWorkerOnSharedBridge(bridge, launch.opaque_handoff_ref, rootId, idx === 0),
      ),
    );
    for (const res of waveResults) {
      assert(["committed", "retryable_failure", "interrupted"].includes(res.status));
    }

    // Verify build.refill advances cleanly after concurrent workers complete on the shared bridge
    const liveBySlot = Object.fromEntries(
      firstWave.map((launch, idx) => [
        launch.dispatch_slot_ref ?? launch.opaque_handoff_ref,
        { child: waveResults[idx].childId, opaque_handoff_ref: launch.opaque_handoff_ref },
      ]),
    );
    const refillOut = spawnSync(sidecar, ["build.refill"], {
      env,
      encoding: "utf8",
      input: JSON.stringify({
        version: "automatic_build_refill_request.v1",
        invocation_ref: invocationRef,
        capacity_limit: 2,
        live_by_slot: liveBySlot,
        completed_refs: [],
        terminal_children: waveResults.map((r) => r.childId),
      }),
    });
    assert.equal(refillOut.status, 0, `build.refill failed: ${refillOut.stderr}`);
    const refill = JSON.parse(refillOut.stdout);
    assert.equal(refill.version, "automatic_build_refill.v1");
    assert.equal(Object.keys(refill.live_by_slot).length, 0);
    assert.equal(refill.completed_refs.length, firstWave.length);

    // 5. Complete end-to-end standard-plan -> argument-book build (local + book_structure -> published base.json)
    //    with concurrent subagent workers multiplexed over the SAME shared bridge!
    const energyMd = path.join(sandbox, "energy.md");
    // Make Chapter 2 >9 KB so verifySharedBridgeConcurrentBuild covers BOTH:
    //  - 1-turn auto-drained GENERATE on Chapter 1 (<=6.9 KB)
    //  - multi-slice INPUT_BATCH -> auto-drained GENERATE tail on Chapter 2 (>9 KB)
    const longProse = Array.from(
      { length: 42 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Deterministic validation checks every source LID, discourse relation, and boundary edge against the immutable manuscript snapshot before committing any candidate record to durable storage.`,
    ).join("\n\n");
    // Chapter 3 (~7.8 KB delivered_input) tests the >6.9 KB single-batch zone; on first attempt we
    // also force one retry_feedback so GENERATE + delivered_input > 8.5 KB triggers pendingGenerateCall
    // + INPUT_BATCH(final_for_generation=true) -> 019c4490 executor_input_next slip recovery!
    const cliffProse = Array.from(
      { length: 24 },
      (_, idx) =>
        `Cliff section ${idx + 1}: Mass-energy equivalence governs relativistic rest energy conservation across reference frames.`,
    ).join("\n\n");
    await writeFile(
      energyMd,
      `# Rest energy\n\nRest energy depends on the mass of the object.\n\n$$ E = m c^2 $$\n\n# Energy difference\n\nThe rest energy difference is proportional to the mass difference.\n\n${longProse}\n\n# Relativistic conservation\n\n${cliffProse}\n`,
      "utf8",
    );
    const argRoot = path.join(sandbox, "arg-release");
    const argPlanRun = spawnSync(
      sidecar,
      ["standard-plan", energyMd, "--root", argRoot, "--book-id", "agy-arg-e2e"],
      { env, encoding: "utf8" },
    );
    assert.equal(argPlanRun.status, 0, `standard-plan failed: ${argPlanRun.stderr}`);
    const argPlan = JSON.parse(argPlanRun.stdout);
    assert.equal(argPlan.version, "argument_book_build_plan.v1");

    const argStartRun = spawnSync(
      sidecar,
      [
        "argument-book",
        "start",
        argPlan.build_plan_path,
        "--confirm",
        argPlan.confirmation_ref,
        "--max-parallel",
        "2",
        "--available-agent-slots",
        "2",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(argStartRun.status, 0, `argument-book start failed: ${argStartRun.stderr}`);
    let argStatus = JSON.parse(argStartRun.stdout);
    assert(argStatus.runRoot, "Missing runRoot from argument-book start");
    for (const s of argStatus.spawn ?? []) {
      assert(
        /^abhandoff1_[a-f0-9]{12}$/u.test(s.opaque_handoff_ref),
        `Expected 12-hex short handoff ref from argument-book start, got: ${s.opaque_handoff_ref}`,
      );
    }
    let totalFastPathGenerates = 0;
    let totalMultiSliceBatches = 0;
    try {
      for (let round = 0; round < 10 && argStatus.state === "running"; round++) {
        assert(argStatus.spawn?.length > 0, `Expected workers to spawn in stage ${argStatus.stage}`);
        const wave = await Promise.all(
          argStatus.spawn.map((s) => driveSingleWorkerOnSharedBridge(bridge, s.opaque_handoff_ref, rootId, false)),
        );
        for (const w of wave) {
          assert.equal(w.status, "committed");
          totalFastPathGenerates += w.fastPathGenerateCount;
          totalMultiSliceBatches += w.multiSliceBatchCount;
        }
        const pollArgs = [
          "argument-book",
          "poll",
          argStatus.runRoot,
          "--available-agent-slots",
          "2",
          ...argStatus.spawn.flatMap((s) => ["--ended-handoff", s.opaque_handoff_ref]),
        ];
        const polled = spawnSync(sidecar, pollArgs, { env, encoding: "utf8" });
        assert.equal(polled.status, 0, `argument-book poll failed: ${polled.stderr}`);
        argStatus = JSON.parse(polled.stdout);
      }
      assert.equal(argStatus.state, "completed", `Expected argument-book completed, got: ${JSON.stringify(argStatus)}`);
      assert(totalFastPathGenerates > 0, "Expected 1-turn auto-drain GENERATE fast path to fire");
      assert(totalMultiSliceBatches > 0, "Expected >8.5KB multi-slice INPUT_BATCH fallback to fire");
      assert(argStatus.outputDir && existsSync(path.join(argStatus.outputDir, "base.json")), "Missing published base.json");
      assert(existsSync(path.join(argStatus.outputDir, "book_structure.json")), "Missing published book_structure.json");
      assert(existsSync(path.join(argStatus.outputDir, "formula_semantics.json")), "Missing published formula_semantics.json");
    } finally {
      if (argStatus.state === "running") {
        spawnSync(sidecar, ["argument-book", "cancel", argStatus.runRoot], { env, encoding: "utf8" });
      }
    }
  } finally {
    bridge.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}

await verifyStaticContracts();
verifyPreToolHook();
if (sourceContractOnly) {
  console.log("antigravity plugin source contract ok: 0.1.0");
  process.exit(0);
}
await verifySharedBridgeConcurrentBuild();
console.log("antigravity plugin verification ok: 0.1.0 (strict manifest + hook guardrail + shared-bridge concurrent workers + diagnose-child)");
