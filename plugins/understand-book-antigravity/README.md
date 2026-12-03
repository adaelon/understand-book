# Understand Book Local Build & Maintenance Plugin (Antigravity)

This source package connects **Google Antigravity** (App, IDE, and `agy` CLI) to the deterministic Understand Book Build Engine (`understand-book-build.exe`) and optional local Reader maintenance tools.

Existing Codex files under `plugins/understand-book/` remain untouched so both harnesses can coexist in the same repository without breaking `pnpm run test:maintenance-plugin`.

## Components Bundled

- **Skills**
  - `understand-book-build`: Root planning and deterministic build driver (`standard-plan`, `argument-book`, `build.step` / `build.refill` / `build.prepare`, `course-trial`, and `--codex-build-intent` reading goals).
  - `understand-book-executor`: Fallback single-handoff executor protocol reference.
  - `understand-book-read`: Start the local Reader SPA + API server for a built book directory.
- **Dedicated Subagent (`agents/understand_book_executor.md`)**
  - Preconfigured with `subagent: true`, `mainAgent: false`, `tools: []` (no shell, no filesystem read/write), and an **agent-scoped** `understand_book_build_executor` MCP server so the root conversation never receives executor session tools.
- **Per-Subagent Multiplexing MCP Bridge (`scripts/executor-mcp-bridge.mjs`)**
  - Antigravity's Language Server pools a single stdio MCP process per server config and filters dotted tool names.
  - The bridge exposes underscore-safe tool names (`executor_open`, `executor_input_next`, `executor_generation_start`, `executor_submit_candidate`), maps them 1:1 to `executor.open` / `executor.input.next` / `executor.generation.start` / `executor.submit_candidate`, and isolates each concurrent subagent on its own dedicated `understand-book-build.exe executor.mcp` child process keyed by `_meta["antigravity.google/conversation_id"]` (with ref-keyed fallback for standalone JSON-RPC tests).
  - Records bounded control-only open diagnostics (no semantic chunks or candidates) for `scripts/diagnose-child.mjs`.
- **Lifecycle Guardrail Hook (`hooks.json`)**
  - `PreToolUse` defense-in-depth check (`scripts/guard-root-executor-tools.mjs`) denying root-level executor tool calls.
- **Optional Local Book MCP (`mcp_config.json`)**
  - Launches `UNDERSTAND_BOOK_MCP_BIN` when provisioned, or an idle zero-tool responder (`scripts/book-mcp-bridge.mjs`) when omitted so build-only operator setups never produce MCP startup errors.

## Provisioning Executables

Provision only the executables required by your workflow before launching Antigravity:

| Workflow | Environment Variable | Notes |
| --- | --- | --- |
| Standard book/paper prebuild, resume, or course build | `UNDERSTAND_BOOK_BUILD_EXE` | Path to `understand-book-build-<target>.exe` (keep its adjacent `resources/` and `node_modules/` intact) |
| Explicit natural-language reading-goal planning | `UNDERSTAND_BOOK_DESKTOP_EXE` | Optional path to `understand-book-maintenance.exe` |
| Local read-only Book MCP | `UNDERSTAND_BOOK_MCP_BIN` | Optional path to `book-mcp-<target>.exe` |
| Custom build driver registry directory | `UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT` | Optional; defaults to `~/.understand-book/automatic-build-driver-v1` |

## Installation

Sync this plugin into your global Antigravity plugins directory (`~/.gemini/config/plugins/understand-book`):

```powershell
node plugins/understand-book-antigravity/scripts/install-local-plugin.mjs
```

After installation, start a **new conversation** in Antigravity so `understand_book_executor` and the bundled skills are loaded into the conversation snapshot.

## Validation

```powershell
agy plugin validate plugins/understand-book-antigravity --strict
node scripts/plugin/verify-antigravity-plugin.mjs
```
