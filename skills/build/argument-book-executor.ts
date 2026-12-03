import { createHash, randomBytes } from "node:crypto";
import {
  AutomaticBuildExecutorTransportError,
  packedDeliveryMaterial,
  type AutomaticBuildExecutorServerTimingObserverV1,
  type AutomaticBuildExecutorSessionActionV3,
  type AutomaticBuildExecutorSessionResponseV3,
} from "../../packages/core/src/automatic-build-executor-session";
import { canonicalAutomaticBuildJson } from "../../packages/core/src/automatic-build-protocol";
import { CODEX_BUILD_EXECUTION_PROFILE_V1 } from "../../packages/core/src/build-execution-profile";
import {
  createCandidateTransportContract,
  createExecutorTransportProfile,
  measureExecutorCandidateRequest,
} from "../../packages/core/src/executor-transport";

export interface ArgumentExecutorPacket {
  kind: "packet";
  id: string;
  stage: "pass1" | "profile_sidecar" | "book_structure";
  input: string;
  maxCandidateBytes?: number;
}

type Claim = ArgumentExecutorPacket
  | { kind: "wait"; retryAfterMs?: number }
  | { kind: "done"; status: "committed" | "interrupted" | "retryable_failure" };

export type ArgumentBookTransportFailure = "input_transport_limit" | "candidate_transport_limit";

/** Bound to one worker of the live build. The coordinator owns item acceptance and retries. */
export interface ArgumentBookWorkerQueue {
  claim(): Claim | Promise<Claim>;
  start?(packetId: string): void | Promise<void>;
  submit(packetId: string, candidate: unknown, mcpCallsSincePreviousSubmit?: number,
    transportFailure?: ArgumentBookTransportFailure): void | Promise<void>;
}

const prompt = "Read the shared evidence once. Return one JSON candidate for the assigned packet, following its per-target contracts and allowed evidence ranges.";
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const promptDigest = digest(prompt);
const ref = (prefix: string) => prefix + randomBytes(32).toString("hex");
const profile = Object.freeze({
  ...CODEX_BUILD_EXECUTION_PROFILE_V1,
  transport_profile: createExecutorTransportProfile({
    ...CODEX_BUILD_EXECUTION_PROFILE_V1.transport_profile,
    max_candidate_request_tokens: 8_192,
  }),
});

function prepare(packet: ArgumentExecutorPacket) {
  const session = ref("absession1_");
  const input = ref("abinput1_");
  const sink = ref("absink1_");
  const transport = createCandidateTransportContract(profile.transport_profile, packet.maxCandidateBytes);
  const inputDigest = digest(packet.input);
  const material = packedDeliveryMaterial({
    execution_profile: profile,
    opaque_session_ref: session,
    generation_input_ref: input,
    semantic_prompt: prompt,
    semantic_input: packet.input,
    payload_digests: { semantic_prompt: promptDigest, semantic_input: inputDigest },
    output_contract: {
      version: "automatic_build_semantic_candidate_contract.v3", format: "strict_json", encoding: "utf-8",
      stage: packet.stage, work_unit_kind: "argument_packet", work_unit_id: packet.id,
      input_hash: inputDigest, max_bytes: transport.candidate_value_max_bytes, transport,
    },
  });
  return { packetId: packet.id, session, input, sink, maxCandidateBytes: transport.candidate_value_max_bytes, material };
}

/** The stdio connection authorizes the refs, acknowledged ordinals and request versions. */
export function createArgumentBookExecutor(queue: ArgumentBookWorkerQueue) {
  let current: ReturnType<typeof prepare> | undefined;
  let lastRequest: string | undefined;
  let lastResponse: AutomaticBuildExecutorSessionResponseV3 | undefined;
  // Includes WAIT polls and replays. Trailing calls after the last candidate and
  // requests rejected by connection authorization appear only in the MCP timing log.
  let mcpCallsSincePreviousSubmit = 0;

  async function next(): Promise<AutomaticBuildExecutorSessionActionV3> {
    current = undefined;
    for (;;) {
      const assignment = await queue.claim();
      if (assignment.kind === "done") return { kind: "DONE", status: assignment.status };
      if (assignment.kind === "wait") return { kind: "WAIT", retry_after_ms: assignment.retryAfterMs ?? 1000 };
      try {
        current = prepare(assignment);
      } catch (error) {
        if (!(error instanceof AutomaticBuildExecutorTransportError)) throw error;
        // The coordinator shrinks the unaccepted targets using the same attempt budget.
        await queue.submit(assignment.id, null, undefined, "input_transport_limit");
        continue;
      }
      return {
        kind: "DELIVER_INPUT", input_manifest: current.material.manifest,
        next_request: {
          version: "automatic_build_executor_input_next_request.v4",
          opaque_session_ref: current.session, generation_input_ref: current.input,
        },
      };
    }
  }

  return async (request: unknown, timing: AutomaticBuildExecutorServerTimingObserverV1): Promise<AutomaticBuildExecutorSessionResponseV3> => {
    mcpCallsSincePreviousSubmit++;
    const call = request as Record<string, unknown>;
    const key = canonicalAutomaticBuildJson(call);
    const open = call.version === "automatic_build_executor_open_request.v3";
    // A lost submit acknowledgement must replay its exact result without accepting twice.
    // Reopening after WAIT explicitly polls the live queue.
    if (key === lastRequest && lastResponse && !(open && lastResponse.action.kind === "WAIT")) return lastResponse;
    let action: AutomaticBuildExecutorSessionActionV3;
    if (open) {
      action = await next();
    } else if (!current) {
      throw new Error("Argument packet is unavailable");
    } else if (call.version === "automatic_build_executor_input_next_request.v4") {
      const firstOrdinal = call.ack_through_ordinal === undefined ? 0 : Number(call.ack_through_ordinal) + 1;
      const batch = current.material.batches.find(entry => entry.first_ordinal === firstOrdinal);
      if (!batch) throw new Error("Argument packet input batch is unavailable");
      action = (batch.response as AutomaticBuildExecutorSessionResponseV3).action;
    } else if (call.version === "automatic_build_executor_generation_start_request.v3") {
      await queue.start?.(current.packetId);
      timing.complete_phase("current-state/claim");
      action = {
        kind: "GENERATE", opaque_session_ref: current.session, candidate_sink_ref: current.sink,
        semantic_attempt: 1, output_contract: current.material.output_contract,
      };
      timing.complete_phase("input-render-or-reuse");
    } else if (call.version === "automatic_build_executor_candidate_submit.v3") {
      const fits = measureExecutorCandidateRequest(call, profile.transport_profile).blocking_reasons.length === 0
        && Buffer.byteLength(JSON.stringify(call.candidate), "utf8") <= current.maxCandidateBytes;
      timing.complete_phase("candidate-gate");
      await queue.submit(current.packetId, fits ? call.candidate : null, mcpCallsSincePreviousSubmit,
        fits ? undefined : "candidate_transport_limit");
      mcpCallsSincePreviousSubmit = 0;
      timing.complete_phase("writer/commit");
      action = await next();
    } else {
      throw new Error("Unsupported argument packet request");
    }
    lastRequest = key;
    lastResponse = { version: "automatic_build_executor_session.v3", action };
    return lastResponse;
  };
}
