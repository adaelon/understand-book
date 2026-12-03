---
name: understand-book-executor
description: Execute one Understand Book opaque handoff through the packaged executor session protocol when running inside a dedicated executor subagent.
---

# Automatic Build Executor Session Protocol (Fallback Skill)

Protocol version: `automatic_build_executor_session.v3`.

Use this skill **only** inside a dedicated executor subagent when `understand_book_executor` was not preloaded as a static plugin agent. Never execute this protocol inside the root conversation.

1. Use **only** the four tools on `understand_book_build_executor` (`executor_open`, `executor_input_next`, `executor_generation_start`, `executor_submit_candidate`). Make one tool call per step; never use shell commands or file reads/writes.
2. Call `executor_open` with `{"version":"automatic_build_executor_open_request.v3","opaque_handoff_ref":"<caller's exact ref>"}`.
3. Follow `automatic_build_executor_session.v3` responses:
   - `GENERATE`: if `action.delivered_input` is present, use `action.delivered_input.chunks` (alone when `first_ordinal == 0`, or appended to preceding `INPUT_BATCH` chunks when `first_ordinal > 0`). Follow the reconstructed `semantic_prompt`, `semantic_input`, `output_contract`, and any `retry_feedback`, then call `executor_submit_candidate` with `opaque_session_ref`, `candidate_sink_ref`, and `candidate` (structured JSON object). Continue until `DONE`.
   - `INPUT_BATCH`: reset the chunk buffer when `batch.first_ordinal == 0`, and retain `payload_utf8` chunks in ordinal order. If `final_for_generation == false`, call `executor_input_next` with `ack_through_ordinal: batch.last_ordinal`. If `final_for_generation == true`, call `executor_generation_start` with `confirmed_through_ordinal: batch.last_ordinal`.
   - `DELIVER_INPUT`: reset the chunk buffer and call `executor_input_next` with the exact `action.next_request`.
   - `WAIT`: reopen the **same** original `opaque_handoff_ref` via `executor_open`.
   - `DONE`: stop and output **only** raw JSON `{"version":"automatic_build_executor_lifecycle.v2","status":"<action.status>","protocol":"automatic_build_executor_session.v3"}`.
4. If the four Executor MCP tools are unavailable or fail before returning an `automatic_build_executor_*` payload, output **only** `{"version":"automatic_build_executor_lifecycle.v2","status":"interrupted","category":"bootstrap","diagnostic_code":"bootstrap_unavailable"}`.
5. If a tool returns `automatic_build_executor_mcp_error.v2`, stop and output **only** `{"version":"automatic_build_executor_lifecycle.v2","status":"<error.status>","category":"<error.category>","diagnostic_code":"<error.diagnostic_code>","phase":"<error.phase>","protocol":"automatic_build_executor_session.v3"}`.
6. Never return semantic text, candidate JSON, Markdown fences, or commentary to Root.
