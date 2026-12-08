---
name: understand-book-build
description: Operator maintenance skill for Antigravity to build or resume a local Understand Book workspace (books, papers, courses, or explicit reading goals) using provisioned Build Engine executables and dedicated understand_book_executor subagents.
---

# understand-book-build (Antigravity Edition)

Choose the request's planning route first. An open-ended course commission starts with one playable trial. For automatic builds, obtain an explicitly confirmed `BuildPlan`, and then let the deterministic Build Engine drive execution until it returns `DONE` (or `completed` for `argument-book`) or a real user boundary.

The root Antigravity agent owns semantic planning, user conversation, live subagent-slot observation, and harness lifecycle only. It does not interpret or override the internal build state machine. After plan confirmation, the root owns progress to completion within the confirmed scope; repair any malformed caller control request and continue the same invocation rather than turning a caller syntax mistake into a user question.

## Authority and Privacy Boundary

- Reader/Core owns the current source, content profile, Blueprint validation, plan identity, and reader-private store.
- For raw technical books, the `argument-book` engine owns grouping, acceptance, budgets, and publication. Other plans use `build.step`, which owns protocol compatibility, preflight, budgets, dispatch state, leases, retries, stage close/publication, private artifact attempts, and completion.
- Each dedicated `understand_book_executor` subagent owns one opaque semantic session (`opaque_handoff_ref`). It reads semantic input and submits candidates exclusively through its agent-scoped `understand_book_build_executor` MCP connection.
- **The root never reads, receives, summarizes, caches, or forwards semantic input or candidate JSON.**
- The root must not call, probe, enumerate, or use `executor.open` / `executor_open` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.input.next` / `executor_input_next` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.generation.start` / `executor_generation_start` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.submit_candidate` / `executor_submit_candidate` to diagnose a handoff.
- **Never read a child subagent's `transcript.jsonl` or `transcript_full.jsonl` from Root**, as child transcripts contain delivered semantic chunks and candidate JSON.

## 1. Choose the Planning Route First

Ordinary prebuild is the default. A request to build, prebuild, finish, or resume a book/paper workspace uses the explicit `standard_deep` route unless the user also states a concrete reading goal and asks the build to produce goal-specific results. A title, subject description, workspace path, or request to "build this paper" is not by itself a natural-language reading goal.

- **Ordinary prebuild:** use **Explicit standard deep build** below. Give the planner the original Markdown or EPUB path and the requested `--book-id` for a fresh book (for 《科学空间》 use its original Markdown and `--book-id spaces-llm`). A new request starts again from the manuscript and Pass1; an explicit request to resume a legacy workspace uses its existing confirmed invocation. Do not call `planning.context`, launch `--codex-build-intent`, or inspect Reader-private build plans on this route.
- **Explicit reading goal:** only when the user asks to plan the build around a stated reading goal, use **Natural-language reading goal** below (`understand-book-maintenance.exe --codex-build-intent`).
- **Open-ended course commission:** a title, a book, or a wish such as "make me a course" starts with **Teach one trial lesson** below (`course-trial`).
- **Direct course build:** when the commissioner specifies the course to produce and asks to proceed, use the standard route with `--course`; pass their explicit topic or chapter scope with `--course-goal`, or after a trial pass `--course-route <accepted-route.json>`.

## 2. Resolve Provisioned Executables

1. Resolve `understand-book-build.exe` from `$env:UNDERSTAND_BOOK_BUILD_EXE`, which must name an existing operator-provisioned executable. Always quote executable paths because Windows paths may contain spaces.
2. Standard prebuild and course builds require **only** `UNDERSTAND_BOOK_BUILD_EXE`. Only the explicit reading-goal route requires `$env:UNDERSTAND_BOOK_DESKTOP_EXE` (`understand-book-maintenance.exe`).
3. Do not install Node, Bun, Cargo, or another runtime as an implicit fallback, and do not fall back to legacy build scripts.
4. Resolve `<plugin-root>` as two parent directories above this `SKILL.md` file (e.g. `~/.gemini/config/plugins/understand-book` or `plugins/understand-book-antigravity`). When running a plugin helper `.mjs` script, prefer the `node.exe` bundled adjacent to `UNDERSTAND_BOOK_BUILD_EXE` (`<build-exe-dir>\resources\build\node.exe`), falling back to `node` on `PATH`.

### Safe UTF-8 Stdin Helper for PowerShell (`run_command`)

Whenever sending a JSON control request on `stdin` to `build.step`, `build.refill`, `build.prepare`, or `--codex-build-intent`, write UTF-8 **without BOM** directly to the child process stdin (never pass JSON payloads or user goals in `argv` or temp files):

```powershell
function Invoke-EngineStdin([string]$Exe, [string]$ArgString, [string]$JsonBody) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = $ArgString
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $sw = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, $utf8NoBom)
  $sw.Write($JsonBody.Trim())
  $sw.Close()
  $out = $proc.StandardOutput.ReadToEnd()
  $err = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw "Exit $($proc.ExitCode): $err`n$out" }
  return $out
}
```

## 3. Establish One Confirmed Plan

Execution requires one current, code-issued `build_plan_path`. Treat that path as an opaque output of planning: do not parse, edit, duplicate, or replace the plan in chat.

For an explicit retrieval configuration on a standard plan, use `build_retrieval_configure.v1` through `build.step`, display `review_markdown` and its plan identity, and after user approval call `build_retrieval_confirm.v1` with `plan_digest` and `confirmation_source: "codex_conversation"` (keep the wire literal `"codex_conversation"` unchanged for Engine schema compatibility).

### Route A: Explicit standard deep build

New `standard_deep` plans default to `pass2=disabled` unless the user explicitly enables Pass2. Ask for any budget limit that changes authorization.

Call the Build Engine directly:

```powershell
& $env:UNDERSTAND_BOOK_BUILD_EXE standard-plan "<target>" --root "<root>" [--book-id "<id>"] [--from-release "<prevPublishedDir>"] [--pass2 <enabled|disabled>] [--tutor] [--course] [--course-goal "<goal>" | --course-route "<accepted-route.json>"] [--max-generations <n>] [--max-estimated-total-tokens <n>] [--max-wall-clock-minutes <n>]
```

- Returns `argument_book_build_plan.v1` for an original technical book with Pass1, Profile Sidecar, and BookStructure.
- When updating from an existing published release (`--from-release "<prevPublishedDir>"`), always assign a new `--book-id` (e.g. `spaces-llm-20261208`) if content or assets changed; the planner returns `status: "no_change"` on zero diff or an `incremental` reuse projection (`diff_summary`, `reusable_local_targets`, `remaining_local_packets`, `reusable_structure_units`) while keeping the previous release read-only.
- Returns `explicit_legacy_build_plan.v1` for other supported standard scopes (or use `legacy-plan` when explicitly requested or when configuring custom retrieval).

Show the exact stage closure, reuse/create/excluded work, token and wall-clock estimate, budget, `plan_id`, and `plan_digest` (plus source, destination, and any `max_generations` cap). **Require explicit user confirmation of that exact projection before starting execution.** Never infer Pass2, budget approval, or confirmation from earlier turns or "full build". If unconfirmed, stop and ask the user to confirm.

### Route B: Run or resume a technical book (`argument_book_build_plan.v1`)

1. **Important Windows `run_command` Job-Object rule**: In Antigravity on Windows, a synchronous `run_command` (`IsDaemon=false`) closes its Job Object on exit and terminates child background servers. Always launch `argument-book start` or `argument-book resume` with `IsDaemon=true` (`WaitMsBeforeAsync=6000`) and keep the wrapper alive until `<runRoot>\result.json` appears:
   - **Fresh run** (after the user confirms the displayed `argument_book_build_plan.v1` projection):
     ```powershell
     $out = & $env:UNDERSTAND_BOOK_BUILD_EXE argument-book start "<build_plan_path>" --confirm "<confirmation_ref>" --max-parallel 8 --available-agent-slots <free>
     Write-Output $out
     $s = $out | ConvertFrom-Json
     if ($s.state -eq 'running') { $rf = Join-Path $s.runRoot 'result.json'; while (-not (Test-Path $rf)) { Start-Sleep -Seconds 2 } }
     ```
   - **Resume an interrupted/failed `argument-book` run** (when the user asks to resume a stopped `argument-book` `runRoot`, reusing its durable `accepted-local.ndjson` / `accepted-boundaries.ndjson` / `.build` checkpoints without repeating accepted items):
     ```powershell
     $out = & $env:UNDERSTAND_BOOK_BUILD_EXE argument-book resume "<priorRunRoot>" --max-parallel 8 --available-agent-slots <free>
     Write-Output $out
     $s = $out | ConvertFrom-Json
     if ($s.state -eq 'running') { $rf = Join-Path $s.runRoot 'result.json'; while (-not (Test-Path $rf)) { Start-Sleep -Seconds 2 } }
     ```
     (`resume` verifies the manuscript is unchanged and allocates a new `runRoot` pre-seeded with all accepted items from `<priorRunRoot>`; read the initial status JSON from `manage_task(Action="status")` if backgrounded, and use the newly returned `runRoot` for subsequent synchronous `poll` / `cancel` calls.)
2. Keep a map of each active child `conversationId -> opaque_handoff_ref` for every returned `spawn[].opaque_handoff_ref`, and launch each child via **Spawning Dedicated Executors in Antigravity** below.
3. Wait for child completions via Antigravity's **Reactive Wakeup** (plus a `schedule(DurationSeconds=30, TimerCondition="any", ...)` timer whenever free slots exist or to check stage transitions).
4. Whenever one or more owned children finish (or a spawn fails), release their host slots and pass each ended `opaque_handoff_ref` **once** to `poll`:
   ```powershell
   & $env:UNDERSTAND_BOOK_BUILD_EXE argument-book poll "<runRoot>" --available-agent-slots <free> --ended-handoff "<ref1>" [--ended-handoff "<ref2>" ...]
   ```
   Spawn any newly returned `spawn[]` refs immediately, report `stage` and `progress` updates concisely, and continue until the engine reports a terminal state (`completed`, `failed`, `cancelled`).
5. On user cancellation, run `& $env:UNDERSTAND_BOOK_BUILD_EXE argument-book cancel "<runRoot>"` and terminate owned live subagents with `manage_subagents(Action="kill", ConversationIds=[...])`.
6. Only the engine decides completion. Return `outputDir` when `state == "completed"`.

### Route C: Teach one trial lesson (`course-trial`)

Use `& $env:UNDERSTAND_BOOK_BUILD_EXE course-trial ...` with the prepared book workspace as `BOOK` (prepare a new source through ordinary prebuild first):

1. Run `course-trial state BOOK`, `course-trial catalog BOOK`, `course-trial read BOOK UNIT_LID`, and `course-trial template BOOK UNIT_LID`. Author a single-lesson artifact grounded in cited passages (prediction, evidence activity, explanation, independent transfer task).
2. Have an independent reviewer subagent solve the student-facing questions using only prerequisites, allowed material, and cited passages; repair concrete issues and record `selection_reason`, `independent_solution`, and `source_review` in `REVIEW_JSON`. Run `course-trial install BOOK REV ARTIFACT_JSON REVIEW_JSON [PREVIOUS_REV]`, share `reader_path` and the lesson question, and wait for learner feedback.
3. Inspect the learner's authorized local Reader attempt (`/api/book/course/BOOK_ID?trial=REV` and `&run_id=RUN_ID`) when discussing an activity; record design findings via `course-trial feedback BOOK REV NOTE_ID NOTE_JSON`.
4. Propose a wider course route via `course-trial propose BOOK REV PROPOSAL_ID ROUTE_JSON` (`pause` if deferred, `accept` once chosen), then feed `accepted_route_path` into `standard-plan --course --course-route PATH`.

### Route D: Natural-language reading goal (`--codex-build-intent`)

Use `$env:UNDERSTAND_BOOK_DESKTOP_EXE` with **only** `--codex-build-intent` in `argv` and one JSON object on UTF-8 `stdin` via `Invoke-EngineStdin`. Never place raw goals, candidates, or private paths in `argv`, env vars, files, or displayed logs.

1. Send `{"version":"codex_build_intent_command.v3","operation":"planning.context","target":{"workspace_dir":"<absolute>"},"input":{}}` and consume `build_planning_context.v2` (`CODEX_BUILD_FOUNDATION_REQUIRED` -> stop for foundation; missing v3 -> stop as `CODEX_BUILD_INTENT_V3_REQUIRED`).
2. Construct one strict `build_intent_planner_candidate.v2` (`analyzer="text"` for free-form strings, bounded LIDs/sections or `whole_book=true`), send `operation="draft.candidate"` over stdin, and replan from fresh `planning.context` on `BUILD_PLANNING_CONTEXT_DRIFT`.
3. Display the `codex_build_intent_plan.v3` projection and wait for explicit user confirmation. After approval, call `operation="confirm"` with `{plan_id, plan_revision}` (retaining wire `confirmation_source="codex_conversation"` inside the controller) and keep the returned private `build_plan_path` opaque without printing it.

## 4. Deterministic Driver Loop (`build.step` / `build.refill` / `build.prepare`)

For `explicit_legacy_build_plan.v1` and confirmed reading-goal plans:

1. **Create or recover invocation** via `Invoke-EngineStdin $env:UNDERSTAND_BOOK_BUILD_EXE "build.step" $json`:
   ```json
   {
     "version": "automatic_build_invocation_create.v1",
     "target_input": "<target>",
     "root_dir": "<root>",
     "build_plan_path": "<confirmed opaque path>",
     "quality_profile": "full",
     "max_parallel": 8,
     "created_at": "<ISO-8601>"
   }
   ```
   Omit optional `budget`, `wall_budget`, `executor_provenance` unless actually present. Save the returned `invocation_ref`.

2. **Initial step / user decision step**:
   ```json
   {
     "version": "automatic_build_step_request.v1",
     "invocation_ref": "<saved invocation_ref>",
     "available_agent_slots": <0..8>
   }
   ```
   Include `decision={"request_id":"...","choice_id":"..."}` when returning a user choice, or at most **one** queued failure observation (`bootstrap_failure`, `executor_open_failure`, or `open_call_correction` — mutually exclusive; retain in queue if response is `NEEDS_USER`).
   If `automatic_build_request_error.v1` (`code="invalid_step_request"` or `"invalid_refill_request"`) is returned, fix the request shape and resubmit immediately with the same `invocation_ref`.

3. **Stage preparation (`profile_sidecar` / `book_structure`)**:
   After launching initial executors upon entering `profile_sidecar` or `book_structure`, run once on stdin to `build.prepare`:
   ```json
   {"version":"automatic_build_prepare_request.v1","invocation_ref":"<saved invocation_ref>","stage":"<current stage>"}
   ```
   If `book_structure` returns `skipped` with `reason="outline_pending"`, try once more after the next `SPAWN_EXECUTORS` in that stage.

4. **Spawning Dedicated Executors in Antigravity (`step.action.kind == "SPAWN_EXECUTORS"`)**:
   - Read launches from `step.action.executors` (or `ready_executors` on `build.refill`). Track `live_by_slot[slot_key] = { child: "<conversationId>", opaque_handoff_ref: "<ref>" }` (public launches use `dispatch_slot_ref` as `slot_key`; private launches use `opaque_handoff_ref`) and `completed_refs: string[]`.
   - Skip any launch whose `slot_key` is in `live_by_slot` or whose ref is in `completed_refs`.
   - Choose the subagent provider in strict order:
     1. If `understand_book_executor` is listed in `<subagents>`, call `invoke_subagent`:
        - `TypeName`: `"understand_book_executor"`
        - `Role`: `"UB Executor"`
        - `Prompt`:
          ```text
          Process exactly this code-issued opaque handoff ref and return only bounded lifecycle state:
          <opaque_handoff_ref>
          ```
     2. Otherwise, if `understand-book-executor` skill is listed in `<skills>` AND the `understand_book_build_executor` MCP tools are available in the session, define `understand_book_executor` once via `define_subagent(Name="understand_book_executor", EnableMCPTools=true, EnableWriteTools=false, EnableSubagentTools=false, SystemPrompt=<body of understand-book-executor/SKILL.md>)` and invoke it with the same payload above.
     3. Otherwise, do **not** launch an unbound generic subagent and never emulate the executor in Root; record the ref in `completed_refs` and queue `bootstrap_failure={"opaque_handoff_ref":"<ref>"}` for the next `build.step`.
   - Never pass `dispatch_slot_ref`, file paths, prompts, or semantic inputs in the spawn prompt. Every new `opaque_handoff_ref` requires a fresh `invoke_subagent` call (never reuse a finished child via `send_message`).
   - While `live_by_slot` is non-empty:
     - If unused executor slots remain (`live_count < max_parallel`), call `schedule(DurationSeconds=30, TimerCondition="any", Prompt="Refill free executor slots")` and end your turn so Antigravity wakes you either as soon as the first child completes **or** after 30 seconds to fill newly unlocked parallel tasks.
     - If all slots are occupied, simply end your turn; Antigravity's Reactive Wakeup resumes you automatically as soon as the first child subagent terminates.

5. **Single Completion-and-Refill Operation (`build.refill`)**:
   When one or more owned children become terminal (or on a 30-second free-slot wakeup with `terminal_children: []`), send **one** JSON object on stdin to `build.refill` containing the pre-release `live_by_slot`, `completed_refs`, and `terminal_children` (`conversationId` list):
   ```json
   {
     "version": "automatic_build_refill_request.v1",
     "invocation_ref": "<saved invocation_ref>",
     "capacity_limit": 8,
     "live_by_slot": {
       "<slot A>": {"child": "<conversationId A>", "opaque_handoff_ref": "<ref A>"}
     },
     "completed_refs": [],
     "terminal_children": ["<conversationId A>"]
   }
   ```
   Replace local `live_by_slot` and `completed_refs` with the returned records, launch fresh subagents only for `ready_executors`, and handle the nested `step` (`SPAWN_EXECUTORS` | `WAIT` | `NEEDS_USER` | `DONE`).
   Keep `live_by_slot` and `completed_refs` in a local JSON state file updated programmatically by your control script—never hand-transcribe 75-character `opaque_handoff_ref`/`dispatch_slot_ref` values, and never pre-delete `terminal_children` entries from `live_by_slot` before calling `build.refill` (the engine consumes `terminal_children` from `live_by_slot` and appends their refs to `completed_refs`).
   - For `WAIT` with empty `live_by_slot`: schedule a one-shot timer for `Math.ceil(retry_after_ms / 1000)` seconds (`TimerCondition="any"`) and call `build.step` on wakeup.
   - For `NEEDS_USER`: present `reason`, `message`, optional `projection`, and exact choices without inventing or broadening options; wait for user input.
   - For `DONE`: verify `live_by_slot` is empty, drain any queued failure observations through structured steps if needed, report the completion summary, and finish.

## 5. Diagnose an Owned Child's Open Failure

- If a child returns zero-call `interrupted/bootstrap/bootstrap_unavailable`, queue `bootstrap_failure={"opaque_handoff_ref":"<ref>"}`.
- If a child returns `interrupted/session/connection_terminal/open` or `interrupted/session/handoff_ref_mismatch/open`, queue `executor_open_failure={"opaque_handoff_ref":"<ref>","diagnostic_code":"<exact code>","phase":"open"}`.
- On an `open` error (especially `protocol_incompatible` or an error inconsistent with sibling children), run the plugin's bounded control-only reader (never read the child's `transcript.jsonl`):
  ```powershell
  & $nodeBin "<plugin-root>\scripts\diagnose-child.mjs" $env:ANTIGRAVITY_CONVERSATION_ID "<child-conversationId>" "<issued-handoff-ref>"
  ```
  - If `status == "observed"`, `open_call_correction` is present, `connection_state == "unbound"`, and the child is still live, send at most 3 bounded corrections via `send_message(Recipient="<child-conversationId>", Message="The previous executor.open opaque_handoff_ref differs from the issued ref. Retry only open with this original issued ref: <issued_handoff_ref>. The semantic task is unchanged. Original diagnostic: <reported_diagnostic>.")`.
  - If the child has already terminated and `open_call_correction` is returned, queue `open_call_correction` (as a nested JSON object, never stringified) on the next `build.step` / `build.refill`, and attach the standard control-only replacement note when Driver issues a replacement ref.
  - If `status == "evidence_missing"`, preserve the original diagnostic and follow Driver's bounded recovery without guessing.

## Hard Boundaries

- The root must not call, probe, enumerate, or use `executor.open` / `executor_open` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.input.next` / `executor_input_next` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.generation.start` / `executor_generation_start` to diagnose a handoff.
- The root must not call, probe, enumerate, or use `executor.submit_candidate` / `executor_submit_candidate` to diagnose a handoff.
- Dedicated subagents are mandatory for semantic generation; never synthesize artifacts in Root.
- Only Build Engine `DONE` (or `argument-book` `state == "completed"`) proves build completion; a child's `committed` lifecycle message is never durable completion authority.
- Never expose raw stderr, stack traces, absolute private paths, prompt bodies, semantic chunks, raw goals, LID allowlists, or candidate bodies in Root chat.
