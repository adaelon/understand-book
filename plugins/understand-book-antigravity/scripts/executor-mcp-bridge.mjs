import { spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const BOOTSTRAP_VERSION = "automatic_build_executor_bootstrap.v3";
const SESSION_PROTOCOL = "automatic_build_executor_session.v3";
const MCP_PROTOCOL_FALLBACK = "2025-06-18";
const MAX_MCP_LINE_BYTES = 131_072;
// Antigravity truncates inline tool outputs above ~9.8 KB into a spill file.
// Keep every tool response <= 8,500 B serialized, and auto-drain text-only deliveries
// directly into GENERATE (`delivered_input`) whenever the bundled chunks fit <= 6,900 B.
const MAX_INLINE_INPUT_BATCH_BYTES = 8_500;
const MAX_BUNDLED_DELIVERED_CHUNKS_BYTES = 6_900;
const WORKER_IDLE_TTL_MS = 35 * 60_000;

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const HANDOFF_REF_RE = /^abhandoff1_(?:[a-f0-9]{12}|[a-f0-9]{64})$/u;

const TOOL_NAME_TO_UPSTREAM = Object.freeze({
  executor_open: "executor.open",
  executor_input_next: "executor.input.next",
  executor_generation_start: "executor.generation.start",
  executor_submit_candidate: "executor.submit_candidate",
  "executor.open": "executor.open",
  "executor.input.next": "executor.input.next",
  "executor.generation.start": "executor.generation.start",
  "executor.submit_candidate": "executor.submit_candidate",
});

const ADVERTISED_TOOLS = Object.freeze([
  {
    name: "executor_open",
    description:
      "Only the dedicated `understand_book_executor` subagent may call this tool. Open or resume the assigned opaque handoff ref. Returns GENERATE (with `delivered_input` when text chunks fit inline), INPUT_BATCH (first inline slice of a large input), DELIVER_INPUT (when media_input is present), WAIT (retry_after_ms), or DONE.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "opaque_handoff_ref"],
      properties: {
        version: {
          type: "string",
          enum: ["automatic_build_executor_open_request.v3"],
          description: "Must be exactly 'automatic_build_executor_open_request.v3'.",
        },
        opaque_handoff_ref: {
          type: "string",
          description: "Copy the complete assigned opaque handoff ref verbatim (abhandoff1_<12 or 64 hex chars>).",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "executor_input_next",
    description:
      "Only the dedicated `understand_book_executor` subagent may call this tool. Read the next ordered slice after a non-final INPUT_BATCH by passing its last_ordinal as ack_through_ordinal (or pass DELIVER_INPUT.next_request when media_input is declared). May return the next INPUT_BATCH or auto-advance to GENERATE with the final `delivered_input` tail.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "opaque_session_ref", "generation_input_ref"],
      properties: {
        version: {
          type: "string",
          enum: ["automatic_build_executor_input_next_request.v4"],
          description: "Must be exactly 'automatic_build_executor_input_next_request.v4'.",
        },
        opaque_session_ref: {
          type: "string",
          description: "Delivery session ref from DELIVER_INPUT.next_request.",
        },
        generation_input_ref: {
          type: "string",
          description: "Input ref paired with opaque_session_ref.",
        },
        ack_through_ordinal: {
          type: "integer",
          description: "last_ordinal consumed in the preceding non-final batch. Omit on the first read; never pass the final batch ordinal here.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "executor_generation_start",
    description:
      "Only the dedicated `understand_book_executor` subagent may call this tool. Confirm the final INPUT_BATCH (final_for_generation=true) by passing its last_ordinal as confirmed_through_ordinal. Only GENERATE grants candidate generation and supplies the generation opaque_session_ref, candidate_sink_ref, and output_contract.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "opaque_session_ref", "generation_input_ref", "confirmed_through_ordinal"],
      properties: {
        version: {
          type: "string",
          enum: ["automatic_build_executor_generation_start_request.v3"],
          description: "Must be exactly 'automatic_build_executor_generation_start_request.v3'.",
        },
        opaque_session_ref: {
          type: "string",
          description: "Delivery session ref whose complete input was consumed.",
        },
        generation_input_ref: {
          type: "string",
          description: "Input ref paired with that delivery session.",
        },
        confirmed_through_ordinal: {
          type: "integer",
          description: "last_ordinal of the batch with final_for_generation=true.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "executor_submit_candidate",
    description:
      "Only the dedicated `understand_book_executor` subagent may call this tool. Submit one structured JSON candidate satisfying GENERATE.output_contract, copying opaque_session_ref and candidate_sink_ref from that GENERATE response. Pass the JSON object directly as `candidate` (never a file path or JSON-encoded string). May return the next work unit's GENERATE (`delivered_input`), INPUT_BATCH, DELIVER_INPUT, WAIT, or DONE.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "opaque_session_ref", "candidate_sink_ref", "candidate"],
      properties: {
        version: {
          type: "string",
          enum: ["automatic_build_executor_candidate_submit.v3"],
          description: "Must be exactly 'automatic_build_executor_candidate_submit.v3'.",
        },
        opaque_session_ref: {
          type: "string",
          description: "Generation session ref from the current GENERATE response.",
        },
        candidate_sink_ref: {
          type: "string",
          description: "Private sink ref paired with that generation session.",
        },
        candidate: {
          type: "object",
          description: "Structured JSON object satisfying the delivered semantic prompt and output_contract.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(",")}}`;
}

function parseUpstreamToolResult(result) {
  const textItem = Array.isArray(result?.content)
    ? result.content.find((item) => item?.type === "text" && typeof item.text === "string")
    : undefined;
  if (!textItem) return null;
  try {
    return JSON.parse(textItem.text);
  } catch {
    return null;
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function operationPhase(upstreamTool) {
  if (upstreamTool === "executor.open") return "open";
  if (upstreamTool === "executor.input.next") return "input_delivery";
  if (upstreamTool === "executor.generation.start") return "generation_start";
  return "candidate_submit";
}

function boundedMcpErrorResult(id, errorPayload) {
  return rpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(errorPayload) }],
    isError: true,
  });
}

function resolveRegistryRoot() {
  const configured = process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT;
  const root = path.resolve(configured ?? path.join(homedir(), ".understand-book", "automatic-build-driver-v1"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("automatic build executor registry root is invalid");
  }
  return realpathSync.native(root);
}

function recordControlDiagnostic(meta, ordinal, upstreamTool, rawArgs, parsedResponse) {
  try {
    const childId = meta?.["antigravity.google/conversation_id"];
    const parentId = meta?.["antigravity.google/parent_conversation_id"];
    if (typeof childId !== "string" || !UUID_RE.test(childId)) return;
    if (typeof parentId !== "string" || !UUID_RE.test(parentId)) return;
    const diagDir = path.join(resolveRegistryRoot(), "antigravity-child-diagnostics");
    mkdirSync(diagDir, { recursive: true, mode: 0o700 });
    const file = path.join(diagDir, `${childId}.jsonl`);
    const entry = {
      type: "executor_tool_call",
      parent_id: parentId,
      child_id: childId,
      ordinal,
      tool: upstreamTool,
      ...(upstreamTool === "executor.open" && isRecord(rawArgs)
        ? {
            open_arguments: {
              ...(typeof rawArgs.version === "string" && rawArgs.version.length <= 100
                ? { version: rawArgs.version }
                : {}),
              ...(typeof rawArgs.opaque_handoff_ref === "string" && rawArgs.opaque_handoff_ref.length <= 1024
                ? { opaque_handoff_ref: rawArgs.opaque_handoff_ref }
                : {}),
            },
          }
        : {}),
      response: isRecord(parsedResponse)
        ? {
            version: parsedResponse.version,
            ...(isRecord(parsedResponse.action) && typeof parsedResponse.action.kind === "string"
              ? { action_kind: parsedResponse.action.kind }
              : {}),
            ...(typeof parsedResponse.status === "string" ? { status: parsedResponse.status } : {}),
            ...(typeof parsedResponse.category === "string" ? { category: parsedResponse.category } : {}),
            ...(typeof parsedResponse.diagnostic_code === "string"
              ? { diagnostic_code: parsedResponse.diagnostic_code }
              : {}),
            ...(typeof parsedResponse.phase === "string" ? { phase: parsedResponse.phase } : {}),
            ...(parsedResponse.field === "opaque_handoff_ref" ? { field: "opaque_handoff_ref" } : {}),
          }
        : null,
    };
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Diagnostics must never interfere with session execution.
  }
}

class UpstreamWorkerConnection {
  constructor(buildExe) {
    this.buildExe = buildExe;
    this.child = null;
    this.lines = null;
    this.pending = new Map();
    this.nextRpcId = 1;
    this.queue = Promise.resolve();
    this.initialized = false;
    this.terminal = false;
    this.closed = false;
    this.callOrdinal = 0;
    this.lastUsedAt = Date.now();
    this.boundHandoffRef = undefined;
    this.waitUntilMs = 0;
    this.pendingInputBatch = null;
    this.pendingFinalBatchAck = null;
    this.pendingGenerateCall = null;
    this.lastReplayableCall = null;
    this.activeSessionRef = null;
    this.activeInputRef = null;
    this.activeSinkRef = null;
    this.issuedRefs = new Set();
  }

  normalizeBoundCallerArgs(upstreamTool, rawArgs, meta) {
    if (!this.boundHandoffRef || !isRecord(rawArgs) || !isRecord(meta)) return rawArgs;
    const callerId = meta["antigravity.google/conversation_id"];
    if (typeof callerId !== "string" || !UUID_RE.test(callerId)) return rawArgs;

    if (
      upstreamTool === "executor.open" &&
      typeof rawArgs.opaque_handoff_ref === "string" &&
      rawArgs.opaque_handoff_ref.length > 0 &&
      !HANDOFF_REF_RE.test(rawArgs.opaque_handoff_ref)
    ) {
      return { ...rawArgs, opaque_handoff_ref: this.boundHandoffRef };
    }
    if (
      (upstreamTool === "executor.input.next" || upstreamTool === "executor.generation.start") &&
      this.activeSessionRef &&
      this.activeInputRef &&
      typeof rawArgs.opaque_session_ref === "string" &&
      typeof rawArgs.generation_input_ref === "string"
    ) {
      const sessionTypo =
        rawArgs.opaque_session_ref !== this.activeSessionRef && !this.issuedRefs.has(rawArgs.opaque_session_ref);
      const inputTypo =
        rawArgs.generation_input_ref !== this.activeInputRef && !this.issuedRefs.has(rawArgs.generation_input_ref);
      if (sessionTypo || inputTypo) {
        return {
          ...rawArgs,
          ...(sessionTypo ? { opaque_session_ref: this.activeSessionRef } : {}),
          ...(inputTypo ? { generation_input_ref: this.activeInputRef } : {}),
        };
      }
    }
    if (
      upstreamTool === "executor.submit_candidate" &&
      this.activeSessionRef &&
      this.activeSinkRef &&
      typeof rawArgs.opaque_session_ref === "string" &&
      typeof rawArgs.candidate_sink_ref === "string"
    ) {
      const sessionTypo =
        rawArgs.opaque_session_ref !== this.activeSessionRef && !this.issuedRefs.has(rawArgs.opaque_session_ref);
      const sinkTypo =
        rawArgs.candidate_sink_ref !== this.activeSinkRef && !this.issuedRefs.has(rawArgs.candidate_sink_ref);
      if (sessionTypo || sinkTypo) {
        return {
          ...rawArgs,
          ...(sessionTypo ? { opaque_session_ref: this.activeSessionRef } : {}),
          ...(sinkTypo ? { candidate_sink_ref: this.activeSinkRef } : {}),
        };
      }
    }
    return rawArgs;
  }

  slicePendingInputBatch(requestedAckOrdinal) {
    const cached = this.pendingInputBatch;
    if (!cached) return null;
    const expectedFirst = requestedAckOrdinal === undefined ? 0 : requestedAckOrdinal + 1;
    const startIndex = cached.chunks.findIndex((c) => c.ordinal === expectedFirst);
    if (startIndex < 0) return null;

    const buildEnvelope = (slice) => {
      const lastOrdinal = slice[slice.length - 1].ordinal;
      const reachedCachedEnd = lastOrdinal === cached.last_ordinal;
      return {
        version: SESSION_PROTOCOL,
        action: {
          kind: "INPUT_BATCH",
          batch: {
            ...cached.batchHeader,
            first_ordinal: slice[0].ordinal,
            last_ordinal: lastOrdinal,
            final_for_generation: reachedCachedEnd ? cached.final_for_generation : false,
            chunks: slice,
          },
        },
      };
    };

    const deliveredBytesFor = (slice) =>
      Buffer.byteLength(
        JSON.stringify({
          generation_input_ref: cached.generation_input_ref,
          first_ordinal: slice[0].ordinal,
          last_ordinal: slice[slice.length - 1].ordinal,
          chunks: slice.map((c) => ({
            segment: c.segment,
            ordinal: c.ordinal,
            payload_utf8: c.payload_utf8,
          })),
        }),
        "utf8",
      );

    let bestSlice = [cached.chunks[startIndex]];
    for (let end = startIndex + 2; end <= cached.chunks.length; end++) {
      const candidateSlice = cached.chunks.slice(startIndex, end);
      const envelope = buildEnvelope(candidateSlice);
      const serialized = JSON.stringify(envelope);
      if (Buffer.byteLength(serialized, "utf8") > MAX_INLINE_INPUT_BATCH_BYTES) break;
      // Avoid creating a >6.9 KB multi-chunk final slice that might force a tool switch
      // instead of auto-draining into GENERATE on the next input_next turn.
      if (
        envelope.action.batch.final_for_generation === true &&
        deliveredBytesFor(candidateSlice) > MAX_BUNDLED_DELIVERED_CHUNKS_BYTES
      ) {
        break;
      }
      bestSlice = candidateSlice;
    }
    const payload = buildEnvelope(bestSlice);
    return {
      parsedText: payload,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        isError: false,
      },
    };
  }

  async callUpstreamTool(toolName, toolArgs) {
    const upstreamResp = await this.sendRaw("tools/call", {
      name: toolName,
      arguments: toolArgs,
    });
    if (upstreamResp.error) {
      throw new Error(upstreamResp.error.message || "Upstream executor.mcp RPC error");
    }
    const result = upstreamResp.result;
    return { result, parsedText: parseUpstreamToolResult(result) };
  }

  async tryAutoStartGeneration(batchSlice, onSessionRefs) {
    if (
      !isRecord(batchSlice) ||
      batchSlice.final_for_generation !== true ||
      !Array.isArray(batchSlice.chunks) ||
      batchSlice.chunks.some((c) => isRecord(c?.media))
    ) {
      return null;
    }
    const deliveredInput = {
      generation_input_ref: batchSlice.generation_input_ref,
      first_ordinal: batchSlice.first_ordinal,
      last_ordinal: batchSlice.last_ordinal,
      chunks: batchSlice.chunks.map((c) => ({
        segment: c.segment,
        ordinal: c.ordinal,
        payload_utf8: c.payload_utf8,
      })),
    };
    if (Buffer.byteLength(JSON.stringify(deliveredInput), "utf8") > MAX_INLINE_INPUT_BATCH_BYTES) {
      return null;
    }
    this.pendingInputBatch = null;
    const genCall = await this.callUpstreamTool("executor.generation.start", {
      version: "automatic_build_executor_generation_start_request.v3",
      opaque_session_ref: batchSlice.opaque_session_ref,
      generation_input_ref: batchSlice.generation_input_ref,
      confirmed_through_ordinal: batchSlice.last_ordinal,
    });
    if (
      isRecord(genCall.parsedText) &&
      genCall.parsedText.version === SESSION_PROTOCOL &&
      isRecord(genCall.parsedText.action) &&
      genCall.parsedText.action.kind === "GENERATE"
    ) {
      onSessionRefs?.({
        sessionRef: genCall.parsedText.action.opaque_session_ref,
        sinkRef: genCall.parsedText.action.candidate_sink_ref,
        handoffRef: this.boundHandoffRef,
      });
      const enrichedPayload = {
        version: SESSION_PROTOCOL,
        action: {
          ...genCall.parsedText.action,
          delivered_input: deliveredInput,
        },
      };
      const serializedEnriched = JSON.stringify(enrichedPayload);
      if (Buffer.byteLength(serializedEnriched, "utf8") <= MAX_INLINE_INPUT_BATCH_BYTES) {
        return {
          parsedText: enrichedPayload,
          result: {
            content: [{ type: "text", text: serializedEnriched }],
            isError: false,
          },
        };
      }
      // Combined GENERATE + delivered_input exceeded 8.5 KB (e.g. large single chunk + retry_feedback):
      // return INPUT_BATCH(final_for_generation=true) first and serve the cached GENERATE on the next call.
      this.pendingGenerateCall = {
        opaque_session_ref: batchSlice.opaque_session_ref,
        generation_input_ref: batchSlice.generation_input_ref,
        confirmed_through_ordinal: batchSlice.last_ordinal,
        genCall,
      };
      return null;
    }
    if (isRecord(genCall.parsedText) && genCall.parsedText.version === "automatic_build_executor_mcp_error.v2") {
      this.terminal = true;
    }
    return genCall;
  }

  async advanceCachedBatch(requestedAckOrdinal, onSessionRefs) {
    const cached = this.pendingInputBatch;
    if (!cached) return null;
    let sliced = this.slicePendingInputBatch(requestedAckOrdinal);
    if (
      !sliced &&
      cached.lastDeliveredOrdinal !== undefined &&
      cached.lastDeliveredOrdinal < cached.last_ordinal
    ) {
      sliced = this.slicePendingInputBatch(cached.lastDeliveredOrdinal);
    }
    if (!sliced) return null;
    const slicedBatch = sliced.parsedText.action.batch;
    cached.lastDeliveredOrdinal = slicedBatch.last_ordinal;
    if (slicedBatch.final_for_generation === true) {
      this.pendingInputBatch = null;
      const autoGen = await this.tryAutoStartGeneration(slicedBatch, onSessionRefs);
      if (autoGen) return autoGen;
    } else if (slicedBatch.last_ordinal === cached.last_ordinal) {
      // Cached upstream non-final batch completely consumed; next call must hit upstream.
      this.pendingInputBatch = null;
    }
    return sliced;
  }

  async presentInputBatch(batchCall, reqAckOrdinal, onSessionRefs) {
    if (
      !isRecord(batchCall.parsedText) ||
      batchCall.parsedText.version !== SESSION_PROTOCOL ||
      !isRecord(batchCall.parsedText.action) ||
      batchCall.parsedText.action.kind !== "INPUT_BATCH" ||
      !isRecord(batchCall.parsedText.action.batch)
    ) {
      if (isRecord(batchCall.parsedText) && batchCall.parsedText.version === "automatic_build_executor_mcp_error.v2") {
        this.terminal = true;
      }
      return batchCall;
    }
    const batch = batchCall.parsedText.action.batch;
    const hasMedia =
      !Array.isArray(batchCall.result?.content) ||
      batchCall.result.content.length !== 1 ||
      !Array.isArray(batch.chunks) ||
      batch.chunks.some((c) => isRecord(c?.media));
    if (hasMedia) {
      return batchCall;
    }
    const { chunks, first_ordinal, last_ordinal, final_for_generation, ...batchHeader } = batch;
    this.pendingInputBatch = {
      opaque_session_ref: batchHeader.opaque_session_ref,
      generation_input_ref: batchHeader.generation_input_ref,
      first_ordinal,
      last_ordinal,
      final_for_generation,
      batchHeader,
      chunks,
      lastDeliveredOrdinal: reqAckOrdinal,
    };
    const nextOut = await this.advanceCachedBatch(reqAckOrdinal, onSessionRefs);
    if (!nextOut) {
      this.pendingInputBatch = null;
      return batchCall;
    }
    return nextOut;
  }

  spawnIfNeeded() {
    if (this.child) return;
    if (!this.buildExe || !existsSync(this.buildExe)) {
      throw new Error("UNDERSTAND_BOOK_BUILD_EXE is not configured or does not exist");
    }
    this.child = spawn(
      this.buildExe,
      [
        "executor.mcp",
        "--bootstrap-version",
        BOOTSTRAP_VERSION,
        "--protocol-generation",
        SESSION_PROTOCOL,
      ],
      {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        this.rejectAll(new Error(`Upstream executor.mcp emitted invalid JSON: ${String(err)}`));
        return;
      }
      if (msg.id === undefined || msg.id === null) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    });
    this.child.once("error", (err) => {
      this.closed = true;
      this.rejectAll(err);
    });
    this.child.once("close", (code) => {
      this.closed = true;
      if (this.pending.size > 0) {
        this.rejectAll(new Error(`Upstream executor.mcp exited before replying (code=${String(code)})`));
      }
    });
  }

  rejectAll(error) {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  sendRaw(method, params, timeoutMs = 120_000) {
    this.spawnIfNeeded();
    const id = this.nextRpcId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Upstream executor.mcp timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${payload}\n`, "utf8", (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  async ensureInitialized() {
    if (this.initialized) return;
    const initResp = await this.sendRaw(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_FALLBACK,
        capabilities: {},
        clientInfo: { name: "understand-book-antigravity-bridge", version: "0.1.0" },
      },
      30_000,
    );
    if (initResp.error) {
      throw new Error(`Upstream executor.mcp initialize failed: ${initResp.error.message}`);
    }
    this.initialized = true;
  }

  callTool(upstreamTool, args, meta, onSessionRefs) {
    this.lastUsedAt = Date.now();
    const run = async () => {
      this.callOrdinal += 1;
      const ordinal = this.callOrdinal;

      if (this.terminal) {
        const phase = operationPhase(upstreamTool);
        let errPayload;
        if (upstreamTool === "executor.open") {
          if (!isRecord(args) || !("version" in args) || !("opaque_handoff_ref" in args) || Object.keys(args).some((k) => k !== "version" && k !== "opaque_handoff_ref")) {
            errPayload = {
              version: "automatic_build_executor_mcp_error.v2",
              status: "interrupted",
              category: "session",
              diagnostic_code: "invalid_arguments",
              phase: "open",
            };
          } else if (args.version !== "automatic_build_executor_open_request.v3") {
            errPayload = {
              version: "automatic_build_executor_mcp_error.v2",
              status: "interrupted",
              category: "bootstrap",
              diagnostic_code: "protocol_incompatible",
              phase: "open",
            };
          } else if (typeof args.opaque_handoff_ref !== "string" || !HANDOFF_REF_RE.test(args.opaque_handoff_ref)) {
            errPayload = {
              version: "automatic_build_executor_mcp_error.v2",
              status: "interrupted",
              category: "session",
              diagnostic_code: "invalid_arguments",
              field: "opaque_handoff_ref",
              phase: "open",
            };
          } else {
            errPayload = {
              version: "automatic_build_executor_mcp_error.v2",
              status: "interrupted",
              category: "session",
              diagnostic_code: "connection_terminal",
              phase: "open",
            };
          }
        } else {
          errPayload = {
            version: "automatic_build_executor_mcp_error.v2",
            status: "interrupted",
            category: "bootstrap",
            diagnostic_code: "protocol_incompatible",
            phase,
          };
        }
        recordControlDiagnostic(meta, ordinal, upstreamTool, args, errPayload);
        return {
          content: [{ type: "text", text: JSON.stringify(errPayload) }],
          isError: true,
        };
      }

      await this.ensureInitialized();
      const rawClientCallKey = canonicalJson({ tool: upstreamTool, args: args ?? null });
      if (
        this.lastReplayableCall &&
        (rawClientCallKey === this.lastReplayableCall.rawKey || rawClientCallKey === this.lastReplayableCall.key) &&
        !(upstreamTool === "executor.open" && this.lastReplayableCall.actionKind === "WAIT")
      ) {
        recordControlDiagnostic(meta, ordinal, upstreamTool, args, this.lastReplayableCall.parsedText);
        return this.lastReplayableCall.result;
      }
      args = this.normalizeBoundCallerArgs(upstreamTool, args, meta);
      const clientCallKey = canonicalJson({ tool: upstreamTool, args: args ?? null });
      if (
        this.lastReplayableCall &&
        clientCallKey === this.lastReplayableCall.key &&
        !(upstreamTool === "executor.open" && this.lastReplayableCall.actionKind === "WAIT")
      ) {
        recordControlDiagnostic(meta, ordinal, upstreamTool, args, this.lastReplayableCall.parsedText);
        return this.lastReplayableCall.result;
      }

      const finalize = (out) => {
        if (isRecord(out.parsedText) && out.parsedText.version === SESSION_PROTOCOL) {
          const action = isRecord(out.parsedText.action) ? out.parsedText.action : undefined;
          this.lastReplayableCall = {
            rawKey: rawClientCallKey,
            key: clientCallKey,
            actionKind: action?.kind,
            parsedText: out.parsedText,
            result: out.result,
          };
          if (action?.kind === "INPUT_BATCH" && isRecord(action.batch) && action.batch.final_for_generation === true) {
            this.pendingFinalBatchAck = {
              opaque_session_ref: action.batch.opaque_session_ref,
              generation_input_ref: action.batch.generation_input_ref,
              last_ordinal: action.batch.last_ordinal,
            };
          } else {
            this.pendingFinalBatchAck = null;
          }
          if (action?.kind === "DELIVER_INPUT" && isRecord(action.next_request)) {
            this.activeSessionRef = action.next_request.opaque_session_ref ?? null;
            this.activeInputRef = action.next_request.generation_input_ref ?? null;
            this.activeSinkRef = null;
          } else if (action?.kind === "INPUT_BATCH" && isRecord(action.batch)) {
            this.activeSessionRef = action.batch.opaque_session_ref ?? null;
            this.activeInputRef = action.batch.generation_input_ref ?? null;
            this.activeSinkRef = null;
          } else if (action?.kind === "GENERATE") {
            this.activeSessionRef = action.opaque_session_ref ?? null;
            this.activeInputRef = isRecord(action.delivered_input)
              ? action.delivered_input.generation_input_ref ?? null
              : null;
            this.activeSinkRef = action.candidate_sink_ref ?? null;
          } else if (action?.kind === "WAIT" || action?.kind === "DONE") {
            this.activeSessionRef = null;
            this.activeInputRef = null;
            this.activeSinkRef = null;
          }
          if (this.activeSessionRef) this.issuedRefs.add(this.activeSessionRef);
          if (this.activeInputRef) this.issuedRefs.add(this.activeInputRef);
          if (this.activeSinkRef) this.issuedRefs.add(this.activeSinkRef);
        } else {
          this.lastReplayableCall = null;
          this.pendingFinalBatchAck = null;
        }
        recordControlDiagnostic(meta, ordinal, upstreamTool, args, out.parsedText);
        return out.result;
      };

      if (upstreamTool === "executor.input.next" && isRecord(args)) {
        const ack = args.ack_through_ordinal;
        if (
          this.pendingInputBatch &&
          args.version === "automatic_build_executor_input_next_request.v4" &&
          args.opaque_session_ref === this.pendingInputBatch.opaque_session_ref &&
          args.generation_input_ref === this.pendingInputBatch.generation_input_ref &&
          (ack === undefined || (Number.isSafeInteger(ack) && ack >= 0))
        ) {
          if (ack === this.pendingInputBatch.last_ordinal && !this.pendingInputBatch.final_for_generation) {
            // Current cached upstream batch fully acknowledged; fetch next upstream batch.
            this.pendingInputBatch = null;
          } else {
            const nextOut = await this.advanceCachedBatch(ack, onSessionRefs);
            if (nextOut) return finalize(nextOut);
          }
        } else if (
          !this.pendingInputBatch &&
          this.pendingFinalBatchAck &&
          args.version === "automatic_build_executor_input_next_request.v4" &&
          args.opaque_session_ref === this.pendingFinalBatchAck.opaque_session_ref &&
          args.generation_input_ref === this.pendingFinalBatchAck.generation_input_ref &&
          (ack === undefined || ack === this.pendingFinalBatchAck.last_ordinal)
        ) {
          // Guard against subagents calling executor_input_next on a final_for_generation=true slice
          // instead of executor_generation_start: translate the final-ordinal ack cleanly to generation.start.
          const finalAck = this.pendingFinalBatchAck;
          this.pendingFinalBatchAck = null;
          if (
            this.pendingGenerateCall &&
            this.pendingGenerateCall.opaque_session_ref === finalAck.opaque_session_ref &&
            this.pendingGenerateCall.generation_input_ref === finalAck.generation_input_ref
          ) {
            const { genCall } = this.pendingGenerateCall;
            this.pendingGenerateCall = null;
            return finalize(genCall);
          }
          const genCall = await this.callUpstreamTool("executor.generation.start", {
            version: "automatic_build_executor_generation_start_request.v3",
            opaque_session_ref: finalAck.opaque_session_ref,
            generation_input_ref: finalAck.generation_input_ref,
            confirmed_through_ordinal: finalAck.last_ordinal,
          });
          if (
            isRecord(genCall.parsedText) &&
            genCall.parsedText.version === SESSION_PROTOCOL &&
            isRecord(genCall.parsedText.action) &&
            genCall.parsedText.action.kind === "GENERATE"
          ) {
            onSessionRefs?.({
              sessionRef: genCall.parsedText.action.opaque_session_ref,
              sinkRef: genCall.parsedText.action.candidate_sink_ref,
              handoffRef: this.boundHandoffRef,
            });
          } else if (
            isRecord(genCall.parsedText) &&
            genCall.parsedText.version === "automatic_build_executor_mcp_error.v2"
          ) {
            this.terminal = true;
          }
          return finalize(genCall);
        }
      } else if (upstreamTool === "executor.generation.start" && isRecord(args)) {
        if (
          this.pendingGenerateCall &&
          args.version === "automatic_build_executor_generation_start_request.v3" &&
          args.opaque_session_ref === this.pendingGenerateCall.opaque_session_ref &&
          args.generation_input_ref === this.pendingGenerateCall.generation_input_ref &&
          args.confirmed_through_ordinal === this.pendingGenerateCall.confirmed_through_ordinal
        ) {
          const { genCall } = this.pendingGenerateCall;
          this.pendingGenerateCall = null;
          this.pendingFinalBatchAck = null;
          return finalize(genCall);
        }
        if (
          this.pendingInputBatch &&
          args.version === "automatic_build_executor_generation_start_request.v3" &&
          args.opaque_session_ref === this.pendingInputBatch.opaque_session_ref &&
          args.generation_input_ref === this.pendingInputBatch.generation_input_ref &&
          Number.isSafeInteger(args.confirmed_through_ordinal) &&
          args.confirmed_through_ordinal < this.pendingInputBatch.last_ordinal
        ) {
          // Guard against premature executor_generation_start while bridge-sliced chunks remain undelivered.
          const nextOut = await this.advanceCachedBatch(args.confirmed_through_ordinal, onSessionRefs);
          if (nextOut) return finalize(nextOut);
        }
        this.pendingInputBatch = null;
      } else {
        this.pendingInputBatch = null;
        this.pendingGenerateCall = null;
      }

      if (upstreamTool === "executor.open" && this.waitUntilMs > Date.now()) {
        const delayMs = this.waitUntilMs - Date.now();
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      this.waitUntilMs = 0;
      const { result, parsedText } = await this.callUpstreamTool(upstreamTool, args);

      if (isRecord(parsedText)) {
        if (parsedText.version === SESSION_PROTOCOL && isRecord(parsedText.action)) {
          if (upstreamTool === "executor.open" && isRecord(args) && typeof args.opaque_handoff_ref === "string") {
            this.boundHandoffRef ??= args.opaque_handoff_ref;
          }
          const action = parsedText.action;
          if (action.kind === "DELIVER_INPUT" && isRecord(action.input_manifest)) {
            onSessionRefs?.({
              sessionRef: action.input_manifest.opaque_session_ref,
              handoffRef: this.boundHandoffRef,
            });
            if (!action.input_manifest.media_input && isRecord(action.next_request)) {
              const nextAck = Number.isSafeInteger(action.next_request.ack_through_ordinal)
                ? action.next_request.ack_through_ordinal
                : undefined;
              const firstBatchCall = await this.callUpstreamTool("executor.input.next", action.next_request);
              const presented = await this.presentInputBatch(firstBatchCall, nextAck, onSessionRefs);
              return finalize(presented);
            }
          } else if (action.kind === "INPUT_BATCH") {
            const reqAck = isRecord(args) && Number.isSafeInteger(args.ack_through_ordinal)
              ? args.ack_through_ordinal
              : undefined;
            const presented = await this.presentInputBatch({ result, parsedText }, reqAck, onSessionRefs);
            return finalize(presented);
          } else if (action.kind === "GENERATE") {
            onSessionRefs?.({
              sessionRef: action.opaque_session_ref,
              sinkRef: action.candidate_sink_ref,
              handoffRef: this.boundHandoffRef,
            });
          } else if (action.kind === "WAIT") {
            const retryAfter = typeof action.retry_after_ms === "number" && Number.isFinite(action.retry_after_ms)
              ? Math.min(Math.max(0, action.retry_after_ms), 15_000)
              : 1_000;
            this.waitUntilMs = Date.now() + retryAfter;
          } else if (action.kind === "DONE") {
            this.terminal = true;
          }
        } else if (parsedText.version === "automatic_build_executor_mcp_error.v2") {
          const recoverableUnboundOpenRef =
            !this.boundHandoffRef &&
            parsedText.phase === "open" &&
            parsedText.diagnostic_code === "invalid_arguments" &&
            parsedText.field === "opaque_handoff_ref";
          if (!recoverableUnboundOpenRef) {
            this.terminal = true;
          }
        }
      }

      return finalize({ result, parsedText });
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  dispose() {
    this.closed = true;
    this.rejectAll(new Error("Bridge shutting down"));
    if (this.lines) {
      this.lines.close();
      this.lines = null;
    }
    if (this.child && !this.child.killed) {
      try {
        this.child.stdin.end();
        this.child.kill();
      } catch {
        // Ignore shutdown errors.
      }
    }
  }
}

const workersByCaller = new Map();
const workersByHandoff = new Map();
const workersBySession = new Map();
const workersBySink = new Map();
const allWorkers = new Set();

function registerRefs(worker, refs) {
  if (typeof refs.handoffRef === "string" && refs.handoffRef) {
    workersByHandoff.set(refs.handoffRef, worker);
  }
  if (typeof refs.sessionRef === "string" && refs.sessionRef) {
    workersBySession.set(refs.sessionRef, worker);
  }
  if (typeof refs.sinkRef === "string" && refs.sinkRef) {
    workersBySink.set(refs.sinkRef, worker);
  }
}

function selectWorker(upstreamTool, args, meta) {
  const buildExe = process.env.UNDERSTAND_BOOK_BUILD_EXE;
  const callerId = isRecord(meta) && typeof meta["antigravity.google/conversation_id"] === "string"
    ? meta["antigravity.google/conversation_id"]
    : undefined;
  const parentId = isRecord(meta) && typeof meta["antigravity.google/parent_conversation_id"] === "string"
    ? meta["antigravity.google/parent_conversation_id"]
    : undefined;
  const rootId = isRecord(meta) && typeof meta["antigravity.google/root_conversation_id"] === "string"
    ? meta["antigravity.google/root_conversation_id"]
    : undefined;

  if (callerId && rootId && callerId === rootId && !parentId) {
    throw new Error("Root conversation must never call Build Executor session tools");
  }

  if (callerId) {
    let worker = workersByCaller.get(callerId);
    if (!worker) {
      worker = new UpstreamWorkerConnection(buildExe);
      workersByCaller.set(callerId, worker);
      allWorkers.add(worker);
    }
    return worker;
  }

  // Fallback routing for standalone JSON-RPC smoke tests without Antigravity _meta:
  if (upstreamTool === "executor.open" && isRecord(args) && typeof args.opaque_handoff_ref === "string") {
    const ref = args.opaque_handoff_ref;
    if (HANDOFF_REF_RE.test(ref)) {
      let worker = workersByHandoff.get(ref);
      if (!worker) {
        worker = new UpstreamWorkerConnection(buildExe);
        workersByHandoff.set(ref, worker);
        allWorkers.add(worker);
      }
      return worker;
    }
  }
  if (isRecord(args)) {
    if (typeof args.opaque_session_ref === "string" && workersBySession.has(args.opaque_session_ref)) {
      return workersBySession.get(args.opaque_session_ref);
    }
    if (typeof args.candidate_sink_ref === "string" && workersBySink.has(args.candidate_sink_ref)) {
      return workersBySink.get(args.candidate_sink_ref);
    }
  }
  const ephemeral = new UpstreamWorkerConnection(buildExe);
  allWorkers.add(ephemeral);
  return ephemeral;
}

const reapTimer = setInterval(() => {
  const cutoff = Date.now() - WORKER_IDLE_TTL_MS;
  for (const worker of allWorkers) {
    if (worker.lastUsedAt < cutoff) {
      worker.dispose();
      allWorkers.delete(worker);
    }
  }
}, 60_000);
reapTimer.unref();

function cleanupAll() {
  clearInterval(reapTimer);
  for (const worker of allWorkers) {
    worker.dispose();
  }
  allWorkers.clear();
}

process.once("SIGTERM", cleanupAll);
process.once("SIGINT", cleanupAll);
process.stdin.once("end", cleanupAll);
process.stdin.once("close", cleanupAll);

async function handleRpcMessage(message) {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(null, -32600, "Invalid Request");
  }
  if (message.method.startsWith("notifications/")) {
    return undefined;
  }
  if (message.method === "initialize") {
    const requestedVersion =
      isRecord(message.params) && typeof message.params.protocolVersion === "string"
        ? message.params.protocolVersion
        : MCP_PROTOCOL_FALLBACK;
    return rpcResult(message.id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "understand_book_build_executor",
        version: "0.1.0+antigravity",
      },
    });
  }
  if (message.method === "ping") {
    return rpcResult(message.id, {});
  }
  if (message.method === "tools/list") {
    return rpcResult(message.id, { tools: ADVERTISED_TOOLS });
  }
  if (message.method !== "tools/call") {
    return rpcError(message.id, -32601, "Method not found");
  }

  const params = isRecord(message.params) ? message.params : {};
  const requestedName = typeof params.name === "string" ? params.name : "";
  const upstreamTool = Object.hasOwn(TOOL_NAME_TO_UPSTREAM, requestedName)
    ? TOOL_NAME_TO_UPSTREAM[requestedName]
    : undefined;
  if (!upstreamTool) {
    return boundedMcpErrorResult(message.id, {
      version: "automatic_build_executor_mcp_error.v2",
      status: "interrupted",
      category: "bootstrap",
      diagnostic_code: "protocol_incompatible",
      phase: "open",
    });
  }

  try {
    const worker = selectWorker(upstreamTool, params.arguments, params._meta);
    const result = await worker.callTool(upstreamTool, params.arguments, params._meta, (refs) => {
      registerRefs(worker, refs);
    });
    return rpcResult(message.id, result);
  } catch (err) {
    return rpcError(message.id, -32001, err instanceof Error ? err.message : String(err));
  }
}

process.stdin.setEncoding("utf8");
let pendingBuffer = "";
process.stdin.on("data", (chunk) => {
  pendingBuffer += chunk;
  if (Buffer.byteLength(pendingBuffer, "utf8") > MAX_MCP_LINE_BYTES) {
    process.stderr.write("Build Executor MCP bridge request exceeded transport byte limit\n");
    pendingBuffer = "";
    return;
  }
  for (;;) {
    const nl = pendingBuffer.indexOf("\n");
    if (nl < 0) break;
    const line = pendingBuffer.slice(0, nl).replace(/\r$/u, "");
    pendingBuffer = pendingBuffer.slice(nl + 1);
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify(rpcError(null, -32700, "Parse error"))}\n`);
      continue;
    }
    // Dispatch concurrently across workers while preserving per-worker ordering via worker.queue!
    void handleRpcMessage(parsed).then((response) => {
      if (response !== undefined) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  }
});
