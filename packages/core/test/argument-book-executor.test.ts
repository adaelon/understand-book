import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3 } from "../src/build-executor-connection-capability";
import type { AutomaticBuildExecutorSessionActionV3, AutomaticBuildExecutorSessionResponseV3 } from "../src/automatic-build-executor-session";
import type { ArgumentBookWorkerQueue, ArgumentExecutorPacket } from "../../../skills/build/argument-book-executor";
import { createBuildExecutorMcpSession } from "../../../skills/build/build-executor-mcp";
import { resolveArgumentBookWorker } from "../../../skills/build/argument-book-worker-client";

vi.mock("../../../skills/build/argument-book-worker-client", () => ({ resolveArgumentBookWorker: vi.fn() }));
const open = { version: "automatic_build_executor_open_request.v3", opaque_handoff_ref: "abhandoff1_" + "a".repeat(64) };
const shortOpen = { version: "automatic_build_executor_open_request.v3", opaque_handoff_ref: "abhandoff1_9f2a7c4b1e8d" };

function worker(queue: ArgumentBookWorkerQueue) {
  vi.mocked(resolveArgumentBookWorker).mockReturnValue(queue);
  const session = createBuildExecutorMcpSession({
    bootstrap_version: BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3.version,
    protocol_generation: BUILD_EXECUTOR_BOOTSTRAP_CONTRACT_V3.session_protocol,
    session_private_root: tmpdir(),
  });
  return async (name: string, args: unknown) => {
    const reply = await session.handle_message({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(reply.result.isError).not.toBe(true);
    return (JSON.parse(reply.result.content[0].text) as AutomaticBuildExecutorSessionResponseV3).action;
  };
}

async function generate(call: ReturnType<typeof worker>, delivery: AutomaticBuildExecutorSessionActionV3) {
  if (delivery.kind !== "DELIVER_INPUT") throw new Error("packet was not delivered");
  const chunks: string[] = [];
  let input = delivery.next_request;
  let batchCount = 0;
  for (;;) {
    const action = await call("executor.input.next", input);
    if (action.kind !== "INPUT_BATCH") throw new Error("missing input batch");
    batchCount++;
    chunks.push(...action.batch.chunks.filter(chunk => chunk.segment === "semantic_input").map(chunk => chunk.payload_utf8));
    if (action.batch.final_for_generation) {
      const start = {
        version: "automatic_build_executor_generation_start_request.v3",
        opaque_session_ref: input.opaque_session_ref, generation_input_ref: input.generation_input_ref,
        confirmed_through_ordinal: action.batch.last_ordinal,
      };
      const grant = await call("executor.generation.start", start);
      expect(await call("executor.generation.start", start)).toEqual(grant);
      if (grant.kind !== "GENERATE") throw new Error("missing generation grant");
      return {
        batchCount, source: chunks.join(""), request: {
          version: "automatic_build_executor_candidate_submit.v3",
          opaque_session_ref: grant.opaque_session_ref, candidate_sink_ref: grant.candidate_sink_ref,
        },
      };
    }
    input = { ...input, ack_through_ordinal: action.batch.last_ordinal };
  }
}

describe("Codex argument packet execution", () => {
  it("retains the worker through WAIT and a second packet, acknowledging each submission only once", async () => {
    const first: ArgumentExecutorPacket = {
      kind: "packet", id: "article-1", stage: "pass1", input: "条件😀和前提。".repeat(4600),
    };
    const second: ArgumentExecutorPacket = { kind: "packet", id: "article-2", stage: "book_structure", input: "Second source" };
    const claim = vi.fn<ArgumentBookWorkerQueue["claim"]>()
      .mockResolvedValueOnce({ kind: "wait", retryAfterMs: 5 })
      .mockResolvedValueOnce(first).mockResolvedValueOnce(second)
      .mockResolvedValueOnce({ kind: "done", status: "committed" });
    const start = vi.fn<NonNullable<ArgumentBookWorkerQueue["start"]>>();
    const submit = vi.fn<ArgumentBookWorkerQueue["submit"]>();
    const call = worker({ claim, start, submit });
    expect(await call("executor.open", shortOpen)).toEqual({ kind: "WAIT", retry_after_ms: 5 });
    const firstDelivery = await call("executor.open", shortOpen);
    if (firstDelivery.kind === "DELIVER_INPUT") {
      expect(firstDelivery.next_request.opaque_session_ref).toMatch(/^absession1_[a-f0-9]{12}$/);
      expect(firstDelivery.next_request.generation_input_ref).toMatch(/^abinput1_[a-f0-9]{12}$/);
    }
    expect(start).not.toHaveBeenCalled();
    const generated = await generate(call, firstDelivery);
    expect(generated.request.candidate_sink_ref).toMatch(/^absink1_[a-f0-9]{12}$/);
    expect(start.mock.calls).toEqual([[first.id]]);
    expect(submit).not.toHaveBeenCalled();
    expect(generated.batchCount).toBeGreaterThan(1);
    expect(generated.source).toBe(first.input);
    const batch = { items: [{ target: "formula-L3" }, { target: "discourse-L4" }] };
    const request = { ...generated.request, candidate: batch };
    const delivery = await call("executor.submit_candidate", request);
    expect(await call("executor.submit_candidate", request)).toEqual(delivery);
    const next = await generate(call, delivery);
    expect(start.mock.calls).toEqual([[first.id], [second.id]]);
    expect(next.source).toBe(second.input);
    expect(next.request.candidate_sink_ref).not.toBe(request.candidate_sink_ref);
    expect(await call("executor.submit_candidate", { ...next.request, candidate: {} })).toEqual({ kind: "DONE", status: "committed" });
    expect(submit.mock.calls).toEqual([
      [first.id, batch, generated.batchCount + 5, undefined],
      [second.id, {}, next.batchCount + 4, undefined],
    ]);
    expect(claim).toHaveBeenCalledTimes(4);
  });

  it("reports a failed whole packet to the live queue when the candidate exceeds its budget", async () => {
    const submit = vi.fn<ArgumentBookWorkerQueue["submit"]>();
    const packet: ArgumentExecutorPacket = { kind: "packet", id: "local", stage: "pass1", input: "L1 L2", maxCandidateBytes: 200 };
    const claim = vi.fn<ArgumentBookWorkerQueue["claim"]>().mockResolvedValueOnce(packet)
      .mockResolvedValueOnce({ ...packet, id: "local/repair", input: "L2" })
      .mockResolvedValueOnce({ kind: "done", status: "retryable_failure" });
    const call = worker({ claim, submit });
    const first = await generate(call, await call("executor.open", open));
    const retry = await call("executor.submit_candidate", { ...first.request, candidate: { text: "式".repeat(100) } });
    expect(submit.mock.calls).toEqual([[packet.id, null, first.batchCount + 4, "candidate_transport_limit"]]);
    const second = await generate(call, retry);
    expect(second.source).toBe("L2");
    await call("executor.submit_candidate", { ...second.request, candidate: null });
    expect(submit.mock.lastCall).toEqual(["local/repair", null, second.batchCount + 3, undefined]);
  });

  it("accepts multi-target candidates between 2,048 and 8,192 estimated tokens within the 32 KiB byte cap", async () => {
    const submit = vi.fn<ArgumentBookWorkerQueue["submit"]>();
    const packet: ArgumentExecutorPacket = { kind: "packet", id: "multi-formula", stage: "profile_sidecar", input: "L1 L2 L3" };
    const claim = vi.fn<ArgumentBookWorkerQueue["claim"]>()
      .mockResolvedValueOnce(packet)
      .mockResolvedValueOnce({ kind: "done", status: "committed" });
    const call = worker({ claim, submit });
    const generated = await generate(call, await call("executor.open", open));
    // ~3,600 CJK chars => >3,600 estimated tokens (>2,048 legacy cap) while staying ~11 KB (<=32 KiB byte cap)
    const richCandidate = {
      items: Array.from({ length: 6 }, (_, index) => ({
        id: `formula-${index + 1}`,
        meaning: `注意力矩阵与位置编码的推导含义（第${index + 1}式）：` + "推导与归一化约束".repeat(70),
      })),
    };
    const nextAction = await call("executor.submit_candidate", { ...generated.request, candidate: richCandidate });
    expect(nextAction).toEqual({ kind: "DONE", status: "committed" });
    expect(submit.mock.calls).toEqual([[packet.id, richCandidate, generated.batchCount + 4, undefined]]);
  });

  it("reports an untransportable input before issuing a generation grant", async () => {
    const tooLarge: ArgumentExecutorPacket = { kind: "packet", stage: "pass1", id: "large", input: "证".repeat(133_000) };
    const claim = vi.fn<ArgumentBookWorkerQueue["claim"]>().mockResolvedValueOnce(tooLarge)
      .mockResolvedValueOnce({ ...tooLarge, id: "smaller", input: "L1" });
    const submit = vi.fn<ArgumentBookWorkerQueue["submit"]>();
    const start = vi.fn();
    const call = worker({ claim, start, submit });
    expect((await call("executor.open", open)).kind).toBe("DELIVER_INPUT");
    expect(submit.mock.calls).toEqual([["large", null, undefined, "input_transport_limit"]]);
    expect(start).not.toHaveBeenCalled();
  });
});
