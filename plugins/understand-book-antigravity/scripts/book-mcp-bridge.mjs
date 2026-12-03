import { createInterface } from "node:readline";

// Idle no-op MCP responder when UNDERSTAND_BOOK_MCP_BIN is not provisioned locally,
// so operators who only provision UNDERSTAND_BOOK_BUILD_EXE do not get MCP startup errors.
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
    return;
  }
  if (!req || typeof req !== "object" || typeof req.method !== "string") return;
  if (req.method.startsWith("notifications/")) return;
  if (req.method === "initialize") {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "understand-book-local-mcp-placeholder", version: "0.1.0" },
        },
      })}\n`,
    );
    return;
  }
  if (req.method === "ping") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id ?? null, result: {} })}\n`);
    return;
  }
  if (req.method === "tools/list") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id ?? null, result: { tools: [] } })}\n`);
    return;
  }
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32601, message: "Method not found" } })}\n`,
  );
});
