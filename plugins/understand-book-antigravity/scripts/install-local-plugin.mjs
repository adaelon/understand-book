import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sourcePluginRoot = path.resolve(scriptDir, "..");

const customTargetIndex = process.argv.indexOf("--target");
const targetRoot =
  customTargetIndex >= 0 && process.argv[customTargetIndex + 1]
    ? path.resolve(process.argv[customTargetIndex + 1])
    : path.join(homedir(), ".gemini", "config", "plugins", "understand-book");

if (path.resolve(targetRoot) === sourcePluginRoot) {
  console.error("Target directory must differ from source plugin directory.");
  process.exit(2);
}

// Sync in-place without deleting targetRoot itself, because on Windows an active
// Antigravity MCP process holds targetRoot as its working directory (which blocks rmSync(targetRoot)).
function removeStaleEntries(srcDir, dstDir) {
  if (!existsSync(dstDir)) return;
  const srcNames = new Set(readdirSync(srcDir));
  for (const entry of readdirSync(dstDir, { withFileTypes: true })) {
    const dstPath = path.join(dstDir, entry.name);
    if (!srcNames.has(entry.name)) {
      rmSync(dstPath, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      removeStaleEntries(path.join(srcDir, entry.name), dstPath);
    }
  }
}

function resolveFastNodeBinary() {
  const buildExe = process.env.UNDERSTAND_BOOK_BUILD_EXE;
  if (buildExe) {
    const sidecarNode = path.join(path.dirname(buildExe), "resources", "build", "node.exe");
    if (existsSync(sidecarNode)) {
      return sidecarNode;
    }
  }
  return process.execPath;
}

function resolveBookMcpSetup() {
  const repoRoot = path.resolve(sourcePluginRoot, "..", "..");
  const candidates = [];
  if (process.env.UNDERSTAND_BOOK_MCP_BIN) candidates.push(process.env.UNDERSTAND_BOOK_MCP_BIN);
  if (process.env.UNDERSTAND_BOOK_BUILD_EXE) {
    candidates.push(path.join(path.dirname(process.env.UNDERSTAND_BOOK_BUILD_EXE), "book-mcp-x86_64-pc-windows-msvc.exe"));
  }
  candidates.push(path.join(repoRoot, "dist", "book-mcp", "x86_64-pc-windows-msvc", "book-mcp-x86_64-pc-windows-msvc.exe"));
  const mcpBin = candidates.find((p) => existsSync(p));
  const libraryDir = process.env.UNDERSTAND_BOOK_LIBRARY_DIR ?? path.join(repoRoot, ".understand-book");
  if (mcpBin && existsSync(libraryDir)) {
    return { mcpBin: mcpBin.replace(/\\/gu, "/"), libraryDir: libraryDir.replace(/\\/gu, "/") };
  }
  return null;
}

mkdirSync(targetRoot, { recursive: true });
removeStaleEntries(sourcePluginRoot, targetRoot);
cpSync(sourcePluginRoot, targetRoot, { recursive: true, force: true });

const bookMcpSetup = resolveBookMcpSetup();
const installedMcpConfigPath = path.join(targetRoot, "mcp_config.json");
if (bookMcpSetup && existsSync(installedMcpConfigPath)) {
  writeFileSync(
    installedMcpConfigPath,
    JSON.stringify(
      {
        mcpServers: {
          book: {
            command: bookMcpSetup.mcpBin,
            args: ["--library", bookMcpSetup.libraryDir],
          },
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

// Pin the installed agent's MCP launcher directly to node.exe + bridge path (~30ms cold start)
// so even the very first cold subagent invocation after an Antigravity restart avoids PowerShell startup latency.
const installedAgentPath = path.join(targetRoot, "agents", "understand_book_executor.md");
if (existsSync(installedAgentPath)) {
  const fastNode = resolveFastNodeBinary().replace(/\\/gu, "/");
  const bridgeScript = path.join(targetRoot, "scripts", "executor-mcp-bridge.mjs").replace(/\\/gu, "/");
  const rawAgent = readFileSync(installedAgentPath, "utf8");
  const updatedAgent = rawAgent.replace(
    /mcpServers:\r?\n[\s\S]*?\r?\n---/u,
    [
      "mcpServers:",
      "  - name: understand_book_executor_mcp",
      `    command: "${fastNode}"`,
      `    args: ["${bridgeScript}"]`,
      "---",
    ].join("\n"),
  );
  writeFileSync(installedAgentPath, updatedAgent, "utf8");
}

console.log(
  JSON.stringify({
    status: "installed",
    source: sourcePluginRoot,
    target: targetRoot,
  }),
);
