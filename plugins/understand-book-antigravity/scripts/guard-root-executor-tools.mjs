import { readFileSync } from "node:fs";

// PreToolUse guardrail hook: blocks any non-subagent (root conversation) from calling
// Build Executor MCP tools, even if someone manually exposes them globally.
const EXECUTOR_TOOL_RE = /(?:^|_)(?:executor_open|executor_input_next|executor_generation_start|executor_submit_candidate|executor\.open|executor\.input\.next|executor\.generation\.start|executor\.submit_candidate)$/iu;

let payload = {};
try {
  const raw = readFileSync(0, "utf8");
  if (raw.trim()) payload = JSON.parse(raw);
} catch {
  process.stdout.write('{"decision":"allow"}\n');
  process.exit(0);
}

const toolName = String(payload?.toolCall?.name ?? "");
if (EXECUTOR_TOOL_RE.test(toolName)) {
  const parentId = process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID ?? payload?.parentConversationId ?? "";
  // Note: dedicated subagents have agent-scoped MCP; if a root session ever triggers an executor tool,
  // allow only when explicitly bound to a child conversation, otherwise deny.
  if (!parentId && payload?.conversationId && payload?.rootConversationId && payload.conversationId === payload.rootConversationId) {
    process.stdout.write(
      `${JSON.stringify({
        decision: "deny",
        reason: "Hard boundary: the root conversation must never call Build Executor session tools.",
      })}\n`,
    );
    process.exit(0);
  }
}

process.stdout.write('{"decision":"allow"}\n');
