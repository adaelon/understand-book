import { StructureThemeRetrievalRequired, prepareStructureThemeRetrieval } from "../../packages/core/src/book-structure-theme-session";
import { DSH_BUILD_EXECUTOR_CONTRACT_V1 } from "../../packages/core/src/dsh-build-executor-contract";
import { execFile } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { clearTimeout, setTimeout } from "node:timers";
import {
  AUTOMATIC_BUILD_WORKER_REOPEN_DELAY_MS,
  AUTOMATIC_BUILD_WORKER_WAIT_WINDOW_MS,
  recordAutomaticBuildWorkerUsage,
  type AutomaticBuildWorkerClaim,
} from "../../packages/core/src/automatic-build-worker";
import { CODEX_BUILD_EXECUTION_PROFILE_V1, DSH_BUILD_EXECUTION_PROFILE_V1 } from "../../packages/core/src/build-execution-profile";
import { createBuildExecutorConnectionStateV4 } from "../../packages/core/src/build-executor-connection-state";
import {
  BUILD_EXECUTOR_MCP_CONTRACT_V3,
  BUILD_EXECUTOR_TOOL_NAMES_V1,
  createBuildExecutorToolAdapter,
  type BuildExecutorToolNameV1,
} from "../../packages/core/src/build-executor-tool-adapter";
import { BuildExecutorInvalidArgumentsError } from "../../packages/core/src/build-executor-tool-contract";
import {
  BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3,
  BuildExecutorConnectionOpenError,
  createBuildExecutorStdioConnectionCapability,
} from "../../packages/core/src/build-executor-connection-capability";
import {
  automaticBuildExecutorMcpErrorFromSessionError,
  createAutomaticBuildExecutorProtocolMcpErrorV2,
  resolveAutomaticBuildExecutorRegistryRoot,
  runAutomaticBuildWorkerExecutorSessionCommand,
  type AutomaticBuildExecutorServerPhaseBoundaryV1,
  type AutomaticBuildExecutorServerTimingObserverV1,
  type AutomaticBuildExecutorMcpErrorPhaseV2,
  type AutomaticBuildExecutorSessionResponse,
  type AutomaticBuildWorkerExecutorOptions,
} from "../../packages/core/src/automatic-build-executor-session";
import { canonicalAutomaticBuildJson } from "../../packages/core/src/automatic-build-protocol";
import {
  CODEX_EXECUTOR_DELIVERY_BATCH_LIMIT_V1,
  CODEX_EXECUTOR_TRANSPORT_PROFILE_V2,
  measureExecutorTransportResponse,
  serializeExecutorMcpToolResult,
  executorMcpToolResult,
  executorMcpResultByteLimit,
} from "../../packages/core/src/executor-transport";
import { CODEX_EXECUTOR_MEDIA_CAPABILITY_V1, DSH_EXECUTOR_MEDIA_CAPABILITY_V1 } from "../../packages/core/src/build-executor-media";
import { createArgumentBookExecutor } from "./argument-book-executor";
import { resolveArgumentBookWorker } from "./argument-book-worker-client";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_MCP_LINE_BYTES = 131_072;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface ExecutorMcpServerTimingV2 {
  version: "executor_mcp_server_timing.v2";
  connection_call_ordinal: number;
  operation: BuildExecutorToolNameV1;
  server_elapsed_ms: number;
  response_bytes: number;
  response_action_kind: string | null;
  outcome: "ok" | "bounded_error";
  server_phase_elapsed_ms: ExecutorMcpServerPhaseElapsedV2 | null;
}

export type ExecutorMcpServerPhaseElapsedV2 =
  | {
      "current-state/claim": number;
      "input-render-or-reuse": number;
      "persist/response": number;
    }
  | {
      "candidate-gate": number;
      "writer/commit": number;
      "next-work-prepare": number;
    };

interface ExecutorMcpPhasePlanV2 {
  boundaries: readonly AutomaticBuildExecutorServerPhaseBoundaryV1[];
}

function phasePlan(operation: BuildExecutorToolNameV1): ExecutorMcpPhasePlanV2 | undefined {
  if (operation === "executor.generation.start") {
    return {
      boundaries: ["current-state/claim", "input-render-or-reuse"],
    };
  }
  if (operation === "executor.submit_candidate") {
    return {
      boundaries: ["candidate-gate", "writer/commit"],
    };
  }
  return undefined;
}

interface BuildExecutorMcpSessionOptions {
  bootstrap_version: string;
  protocol_generation: string;
  session_private_root: string;
  claim_worker_assignment?: AutomaticBuildWorkerExecutorOptions["claim_worker_assignment"];
  execute_request?: (
    request: unknown,
    timing: AutomaticBuildExecutorServerTimingObserverV1,
  ) => AutomaticBuildExecutorSessionResponse | Promise<AutomaticBuildExecutorSessionResponse>;
  now_ms?: () => number;
  timing_sample_sink?: (sample: ExecutorMcpServerTimingV2) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result };
}

function rpcError(id: JsonRpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } };
}

function boundedToolError(
  id: JsonRpcRequest["id"],
  error: ReturnType<typeof createAutomaticBuildExecutorProtocolMcpErrorV2>,
) {
  return rpcResult(id, {
    content: [{
      type: "text" as const,
      text: canonicalAutomaticBuildJson(error),
    }],
    isError: true,
  });
}

function operationPhase(operation: BuildExecutorToolNameV1): AutomaticBuildExecutorMcpErrorPhaseV2 {
  if (operation === "executor.open") return "open";
  if (operation === "executor.input.next") return "input_delivery";
  if (operation === "executor.generation.start") return "generation_start";
  return "candidate_submit";
}

class BuildExecutorSessionCommandError extends Error {
  readonly session_error: unknown;

  constructor(error: unknown) {
    super("Build Executor session command failed");
    this.name = "BuildExecutorSessionCommandError";
    this.session_error = error;
  }
}

export function createBuildExecutorMcpSession(options: BuildExecutorMcpSessionOptions): {
  handle_message: (value: unknown) => unknown | undefined;
  is_terminal: () => boolean;
} {
  const dsh = options.bootstrap_version === DSH_BUILD_EXECUTOR_CONTRACT_V1.bootstrap_version
    && options.protocol_generation === DSH_BUILD_EXECUTOR_CONTRACT_V1.session_protocol;
  const profile = dsh ? DSH_BUILD_EXECUTION_PROFILE_V1 : CODEX_BUILD_EXECUTION_PROFILE_V1;
  const connection = dsh ? createBuildExecutorConnectionStateV4({ session_private_root: options.session_private_root }) : createBuildExecutorStdioConnectionCapability({
    bootstrap_version: options.bootstrap_version,
    protocol_generation: options.protocol_generation,
    session_private_root: options.session_private_root,
  });
  const nowMs = options.now_ms ?? (() => performance.now());
  let activeTiming: AutomaticBuildExecutorServerTimingObserverV1 | undefined;
  let argumentExecutor: ReturnType<typeof createArgumentBookExecutor> | undefined;
  const adapter = createBuildExecutorToolAdapter<AutomaticBuildExecutorSessionResponse | Promise<AutomaticBuildExecutorSessionResponse>>({
    session_protocol: profile.session_protocol,
    authorize_connection: connection.authorize_connection,
    execute_request: (request) => {
      if (!activeTiming) throw new Error("Build Executor MCP timing boundary is unavailable");
      const timing = activeTiming;
      const completed = new Set<AutomaticBuildExecutorServerPhaseBoundaryV1>();
      const observer = { complete_phase: (phase: AutomaticBuildExecutorServerPhaseBoundaryV1) => {
        if (!completed.has(phase)) { timing.complete_phase(phase); completed.add(phase); }
      } };
      const failed = (error: unknown): AutomaticBuildExecutorSessionResponse | Promise<AutomaticBuildExecutorSessionResponse> => {
        if (error instanceof StructureThemeRetrievalRequired) {
          return prepareStructureThemeRetrieval(error).then(execute).catch(error => { throw new BuildExecutorSessionCommandError(error); });
        }
        throw new BuildExecutorSessionCommandError(error);
      };
      const execute = (): AutomaticBuildExecutorSessionResponse | Promise<AutomaticBuildExecutorSessionResponse> => {
        try {
          if (!options.execute_request && !dsh && !argumentExecutor && isRecord(request)
            && request.version === "automatic_build_executor_open_request.v3" && typeof request.opaque_handoff_ref === "string") {
            const queue = resolveArgumentBookWorker(options.session_private_root, request.opaque_handoff_ref);
            if (queue) argumentExecutor = createArgumentBookExecutor(queue);
          }
          const response = options.execute_request ? options.execute_request(request, observer)
            : argumentExecutor ? argumentExecutor(request, observer)
            : runAutomaticBuildWorkerExecutorSessionCommand(request, {
              timing: observer, execution_profile: profile, claim_worker_assignment: options.claim_worker_assignment,
            }) as AutomaticBuildExecutorSessionResponse | Promise<AutomaticBuildExecutorSessionResponse>;
          return response instanceof Promise ? response.catch(failed) : response;
        } catch (error) { return failed(error); }
      };
      return execute();
    },
  });
  let connectionCallOrdinal = 0;
  let terminal = false;
  let opened = false;
  let initialized = !dsh;

  const handleMessage = (value: unknown): unknown | undefined => {
    if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
      return rpcError(null, -32600, "Invalid Request");
    }
    const request = value as unknown as JsonRpcRequest;
    if (request.method.startsWith("notifications/")) return undefined;
    if (request.method === "initialize") {
      if (dsh) {
        const params = isRecord(request.params) ? request.params : {};
        const capabilities = isRecord(params.capabilities) ? params.capabilities : {};
        const experimental = isRecord(capabilities.experimental) ? capabilities.experimental : {};
        if (params.protocolVersion !== MCP_PROTOCOL_VERSION
          || canonicalAutomaticBuildJson(experimental.understand_book_executor ?? null) !== canonicalAutomaticBuildJson(DSH_BUILD_EXECUTOR_CONTRACT_V1)) {
          return rpcError(request.id, -32602, "Executor capability negotiation failed");
        }
        initialized = true;
      }
      const requestedVersion = isRecord(request.params) && typeof request.params.protocolVersion === "string"
        ? request.params.protocolVersion
        : MCP_PROTOCOL_VERSION;
      return rpcResult(request.id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: { listChanged: false }, experimental: {
          ...(dsh ? { understand_book_executor: DSH_BUILD_EXECUTOR_CONTRACT_V1 } : {}),
          understand_book_executor_media: dsh ? DSH_EXECUTOR_MEDIA_CAPABILITY_V1 : CODEX_EXECUTOR_MEDIA_CAPABILITY_V1,
        } },
        serverInfo: {
          name: BUILD_EXECUTOR_MCP_CONTRACT_V3.server_name,
          version: dsh ? DSH_BUILD_EXECUTOR_CONTRACT_V1.version : BUILD_EXECUTOR_MCP_CONTRACT_V3.version,
        },
      });
    }
    if (request.method === "ping") return rpcResult(request.id, {});
    if (!initialized) return rpcError(request.id, -32002, "Executor initialization is required");
    if (request.method === "tools/list") {
      return rpcResult(request.id, {
        tools: adapter.list_tools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.input_schema,
          annotations: {
            // Input delivery records offers and acknowledgements in the session ledger.
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        })),
      });
    }
    if (request.method !== "tools/call") return rpcError(request.id, -32601, "Method not found");

    const toolName = isRecord(request.params)
      && typeof request.params.name === "string"
      && (BUILD_EXECUTOR_TOOL_NAMES_V1 as readonly string[]).includes(request.params.name)
      ? request.params.name as BuildExecutorToolNameV1
      : undefined;
    if (!toolName) {
      terminal = true;
      return boundedToolError(request.id, createAutomaticBuildExecutorProtocolMcpErrorV2("open"));
    }

    connectionCallOrdinal += 1;
    const callOrdinal = connectionCallOrdinal;
    const startedAtMs = nowMs();
    const plan = phasePlan(toolName);
    const completedPhases = new Map<AutomaticBuildExecutorServerPhaseBoundaryV1, number>();
    let nextBoundary = 0;
    let phaseStartedAtMs = startedAtMs;
    const timing: AutomaticBuildExecutorServerTimingObserverV1 = {
      complete_phase: (phase) => {
        if (!plan || plan.boundaries[nextBoundary] !== phase) {
          throw new Error("Build Executor MCP server phase order is invalid");
        }
        const finishedPhaseAtMs = nowMs();
        completedPhases.set(phase, finishedPhaseAtMs - phaseStartedAtMs);
        phaseStartedAtMs = finishedPhaseAtMs;
        nextBoundary += 1;
      },
    };
    let rpcResponse: ReturnType<typeof rpcResult>;
    let responseActionKind: string | null = null;
    let outcome: ExecutorMcpServerTimingV2["outcome"] = "bounded_error";
    let sessionCommandCompleted = false;
    const accept = (response: AutomaticBuildExecutorSessionResponse) => {
      const call = { tool_name: toolName, request: (request.params as Record<string, unknown>).arguments };
      sessionCommandCompleted = true;
      if (response.action.kind === "INPUT_BATCH") {
        if (Buffer.byteLength(serializeExecutorMcpToolResult(response), "utf8")
          > executorMcpResultByteLimit(response, profile.delivery_batch_limit.max_serialized_batch_bytes)) {
          throw new Error("Build Executor MCP input batch exceeds its tested carrier tier");
        }
      } else if (measureExecutorTransportResponse(
        response,
        "",
        profile.transport_profile,
      ).status !== "within_limit") {
        throw new Error("Build Executor MCP tool result exceeds its transport profile");
      }
      connection.observe_response(call, response);
      if (toolName === "executor.open") opened = true;
      terminal = response.action.kind === "DONE";
      responseActionKind = response.action.kind;
      outcome = response.action.kind === "DONE" && response.action.status !== "committed"
        ? "bounded_error"
        : "ok";
      rpcResponse = rpcResult(request.id, executorMcpToolResult(response));
      if (Buffer.byteLength(`${JSON.stringify(rpcResponse)}\n`, "utf8") > CODEX_EXECUTOR_MEDIA_CAPABILITY_V1.max_jsonrpc_line_bytes) {
        throw new Error("Build Executor MCP JSON-RPC envelope exceeds its media tier");
      }
    };
    const reject = (error: unknown) => {
      const phase = operationPhase(toolName);
      // Only an unbound, mistyped ref can be corrected on this connection by Root.
      // Every other MCP error finishes the dedicated child under its lifecycle contract.
      terminal = !(!opened && phase === "open" && error instanceof BuildExecutorInvalidArgumentsError
        && error.field === "opaque_handoff_ref");
      rpcResponse = boundedToolError(
        request.id,
        error instanceof BuildExecutorSessionCommandError
          ? automaticBuildExecutorMcpErrorFromSessionError(error.session_error, phase)
          : sessionCommandCompleted || error instanceof BuildExecutorConnectionOpenError
            || error instanceof BuildExecutorInvalidArgumentsError
            ? automaticBuildExecutorMcpErrorFromSessionError(error, phase)
            : createAutomaticBuildExecutorProtocolMcpErrorV2(phase),
      );
    };
    const report = () => {
    const serializedResponse = `${JSON.stringify(rpcResponse)}\n`;
    const finishedAtMs = nowMs();
    let serverPhaseElapsedMs: ExecutorMcpServerPhaseElapsedV2 | null = null;
    if (outcome === "ok" && plan && nextBoundary === plan.boundaries.length) {
      if (toolName === "executor.generation.start") {
        serverPhaseElapsedMs = {
          "current-state/claim": completedPhases.get("current-state/claim") ?? 0,
          "input-render-or-reuse": completedPhases.get("input-render-or-reuse") ?? 0,
          "persist/response": finishedAtMs - phaseStartedAtMs,
        };
      } else if (toolName === "executor.submit_candidate") {
        serverPhaseElapsedMs = {
          "candidate-gate": completedPhases.get("candidate-gate") ?? 0,
          "writer/commit": completedPhases.get("writer/commit") ?? 0,
          "next-work-prepare": finishedAtMs - phaseStartedAtMs,
        };
      }
    }
    options.timing_sample_sink?.({
      version: "executor_mcp_server_timing.v2",
      connection_call_ordinal: callOrdinal,
      operation: toolName,
      server_elapsed_ms: finishedAtMs - startedAtMs,
      response_bytes: Buffer.byteLength(serializedResponse, "utf8"),
      response_action_kind: responseActionKind,
      outcome,
      server_phase_elapsed_ms: serverPhaseElapsedMs,
    });
    return rpcResponse;
    };
    activeTiming = timing;
    try {
      if (!isRecord(request.params) || !isRecord(request.params.arguments)) throw new BuildExecutorInvalidArgumentsError("arguments");
      const response = adapter.call_tool(toolName, request.params.arguments, connection.connection_capability);
      if (response instanceof Promise) return response.then(accept).catch(reject).then(report)
        .finally(() => { activeTiming = undefined; });
      accept(response);
    } catch (error) { reject(error); }
    activeTiming = undefined;
    return report();
  };

  return Object.freeze({ handle_message: handleMessage, is_terminal: () => terminal });
}

function argumentValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length || argv.indexOf(name, index + 1) >= 0) return undefined;
  return argv[index + 1];
}

type ClaimOutcome = { claim: AutomaticBuildWorkerClaim } | { error: unknown };
type PendingWorkerClaim = { root: string; completed: string; waits: number; result: Promise<ClaimOutcome> };

/** The packaged driver can spend minutes on route reconstruction. Keep its
 * filesystem work outside the MCP process and reuse a single job per connection. */
function packagedWorkerScheduler(driverArgs: string[]): NonNullable<AutomaticBuildWorkerExecutorOptions["claim_worker_assignment"]> {
  const pendingWaitBytes = Buffer.byteLength(canonicalAutomaticBuildJson({
    version: CODEX_BUILD_EXECUTION_PROFILE_V1.session_protocol,
    action: { kind: "WAIT", retry_after_ms: AUTOMATIC_BUILD_WORKER_REOPEN_DELAY_MS },
  }), "utf8");
  let pending: PendingWorkerClaim | undefined;

  function schedule(root: string, completed: string) {
    const request = { version: "automatic_build_worker_claim_request.v1", root_handoff_ref: root, completed_handoff_ref: completed };
    const job: PendingWorkerClaim = {
      root, completed, waits: 0,
      result: new Promise<AutomaticBuildWorkerClaim>((resolve, reject) => {
        const child = execFile(process.execPath, driverArgs, { windowsHide: true, maxBuffer: 16_384 }, (error, stdout) => {
          if (error) { reject(error); return; }
          try {
            const claim = JSON.parse(stdout) as AutomaticBuildWorkerClaim;
            if (claim.kind !== "WAIT" && claim.kind !== "DONE" && claim.kind !== "ASSIGNMENT") {
              throw new Error("packaged driver returned an invalid worker claim");
            }
            resolve(claim);
          } catch (cause) { reject(cause); }
        });
        // The exec callback reports child failure after the process has exited.
        child.stdin?.on("error", () => {});
        child.stdin?.end(JSON.stringify(request));
      }).finally(() => {
        if (job.waits) recordAutomaticBuildWorkerUsage(root, {
          wait_response_bytes: job.waits * pendingWaitBytes, wait_response_count: job.waits,
        });
      }).then((claim): ClaimOutcome => ({ claim }), (error): ClaimOutcome => ({ error })),
    };
    return job;
  }

  return async (root, completed) => {
    for (;;) {
      const job = pending ??= schedule(root, completed);
      let cancelDeadline: (() => void) | undefined;
      const deadline = new Promise<undefined>(resolve => {
        const timer = setTimeout(resolve, AUTOMATIC_BUILD_WORKER_WAIT_WINDOW_MS);
        cancelDeadline = () => clearTimeout(timer);
      });
      const result = await Promise.race([job.result, deadline]).finally(() => cancelDeadline?.());
      if (!result) {
        job.waits++;
        return undefined;
      }
      pending = undefined;
      if (job.root !== root || job.completed !== completed) continue;
      if ("error" in result) throw result.error;
      return result.claim;
    }
  };
}

export function runBuildExecutorMcpServer(argv: string[], workerDriverArgs?: string[]): void {
  try {
    const bootstrapVersion = argumentValue(argv, "--bootstrap-version");
    const protocolGeneration = argumentValue(argv, "--protocol-generation");
    if (argv.length !== 4 || !bootstrapVersion || !protocolGeneration) {
      throw new Error("Build Executor MCP bootstrap arguments are invalid");
    }
    const session = createBuildExecutorMcpSession({
      bootstrap_version: bootstrapVersion,
      protocol_generation: protocolGeneration,
      session_private_root: resolveAutomaticBuildExecutorRegistryRoot(),
      ...(workerDriverArgs && bootstrapVersion === BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3.version
        ? { claim_worker_assignment: packagedWorkerScheduler(workerDriverArgs) } : {}),
      timing_sample_sink: (sample) => {
        process.stderr.write(`${JSON.stringify(sample)}\n`);
      },
    });
    serveBuildExecutorMcpSession(session, process.stdin, process.stdout);
  } catch {
    process.stderr.write("Build Executor MCP bootstrap is incompatible\n");
    process.exitCode = 2;
  }
}

export function serveBuildExecutorMcpSession(
  session: ReturnType<typeof createBuildExecutorMcpSession>, input: Readable, output: Writable,
): void {
  input.setEncoding("utf8");
  let pending = "";
  let requests = Promise.resolve();
  input.on("data", (chunk: string) => {
    pending += chunk;
    if (Buffer.byteLength(pending, "utf8") > MAX_MCP_LINE_BYTES) {
      process.stderr.write("Build Executor MCP request exceeded its transport limit\n");
      process.exitCode = 2;
      input.pause();
      return;
    }
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline < 0) break;
      const line = pending.slice(0, newline).replace(/\r$/u, "");
      pending = pending.slice(newline + 1);
      if (!line) continue;
      requests = requests.then(async () => {
        if (session.is_terminal()) return;
        let response: unknown;
        try { response = await session.handle_message(JSON.parse(line)); }
        catch { response = rpcError(null, -32700, "Parse error"); }
        if (response === undefined) return;
        const responseLine = `${JSON.stringify(response)}\n`;
        if (session.is_terminal()) {
          pending = ""; input.destroy(); output.end(responseLine);
        } else output.write(responseLine);
      });
    }
  });
}

if (process.argv[1]?.endsWith("build-executor-mcp.ts")) {
  runBuildExecutorMcpServer(process.argv.slice(2));
}

export { BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3 };
