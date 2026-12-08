import { createReadStream, existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const HANDOFF = /^abhandoff1_(?:[a-f0-9]{12}|[a-f0-9]{64})$/u;
const OPERATIONS = new Set([
  "executor.open",
  "executor.input.next",
  "executor.generation.start",
  "executor.submit_candidate",
]);
const CODES = new Set([
  "invalid_arguments",
  "protocol_incompatible",
  "handoff_ref_mismatch",
  "connection_terminal",
  "executor_internal",
]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function resolveDiagnosticDir() {
  const configured = process.env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT;
  const root = path.resolve(configured ?? path.join(homedir(), ".understand-book", "automatic-build-driver-v1"));
  if (!existsSync(root)) return undefined;
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  return path.join(realpathSync.native(root), "antigravity-child-diagnostics");
}

function buildOpenCorrection(issuedRef, attemptedRef, requestVersion, diagnostic) {
  if (
    requestVersion !== "automatic_build_executor_open_request.v3" ||
    typeof attemptedRef !== "string" ||
    attemptedRef.length > 1024 ||
    attemptedRef === issuedRef ||
    !HANDOFF.test(issuedRef)
  ) {
    return undefined;
  }
  const cause = HANDOFF.test(attemptedRef) ? "different_ref" : "invalid_ref";
  const validDiag =
    diagnostic.version === "automatic_build_executor_mcp_error.v2" &&
    diagnostic.status === "interrupted" &&
    diagnostic.phase === "open" &&
    (diagnostic.field === undefined || diagnostic.field === "opaque_handoff_ref") &&
    ((diagnostic.diagnostic_code === "protocol_incompatible" && diagnostic.category === "bootstrap") ||
      (cause === "different_ref" &&
        diagnostic.diagnostic_code === "executor_internal" &&
        diagnostic.category === "internal") ||
      (["invalid_arguments", "handoff_ref_mismatch", "connection_terminal"].includes(
        String(diagnostic.diagnostic_code),
      ) &&
        diagnostic.category === "session"));
  if (!validDiag) return undefined;
  return {
    version: "automatic_build_open_call_correction.v1",
    issued_handoff_ref: issuedRef,
    attempted_handoff_ref: attemptedRef,
    request_version: requestVersion,
    field: "opaque_handoff_ref",
    phase: "open",
    cause,
    reported_diagnostic: diagnostic,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3) {
    process.stderr.write("usage: diagnose-child.mjs <parent-conversation-id> <child-conversation-id> <issued-handoff-ref>\n");
    process.exit(2);
  }
  const [parentId, childId, issuedRef] = args;
  try {
    if (!UUID.test(parentId) || !UUID.test(childId) || !HANDOFF.test(issuedRef)) {
      throw new Error("invalid identity");
    }
    const diagDir = resolveDiagnosticDir();
    const file = diagDir ? path.join(diagDir, `${childId}.jsonl`) : "";
    if (!file || !existsSync(file)) {
      throw new Error("missing diagnostic log");
    }
    const stream = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let owned = false;
    let bound = false;
    let terminal = false;
    let failed;
    let correction;
    const operations = [];
    try {
      for await (const line of lines) {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (row?.type !== "executor_tool_call") continue;
        if (row.child_id !== childId || row.parent_id !== parentId) {
          throw new Error("ownership mismatch");
        }
        owned = true;
        if (!OPERATIONS.has(row.tool)) continue;
        operations.push(row.tool);
        if (operations.length > 16) operations.shift();
        const response = row.response;
        if (!isRecord(response)) continue;
        if (row.tool === "executor.open" && response.version === "automatic_build_executor_session.v3") {
          bound = true;
        }
        if (row.tool === "executor.open" && response.version === "automatic_build_executor_mcp_error.v2") {
          if (response.diagnostic_code === "connection_terminal") terminal = true;
          else if (
            HANDOFF.test(row.open_arguments?.opaque_handoff_ref ?? "") &&
            !["invalid_arguments", "protocol_incompatible"].includes(response.diagnostic_code)
          ) {
            bound = true;
          }
        }
        if (response.action_kind === "DONE") terminal = true;
        if (
          row.tool !== "executor.open" ||
          response.version !== "automatic_build_executor_mcp_error.v2" ||
          response.phase !== "open" ||
          !CODES.has(response.diagnostic_code)
        ) {
          continue;
        }
        const openArgs = row.open_arguments;
        if (
          !isRecord(openArgs) ||
          typeof openArgs.version !== "string" ||
          openArgs.version.length > 100 ||
          typeof openArgs.opaque_handoff_ref !== "string" ||
          openArgs.opaque_handoff_ref.length > 1024
        ) {
          continue;
        }
        const diagnostic = {
          version: response.version,
          status: response.status,
          category: response.category,
          diagnostic_code: response.diagnostic_code,
          phase: "open",
          ...(response.field === "opaque_handoff_ref" ? { field: "opaque_handoff_ref" } : {}),
        };
        if (diagnostic.status !== "interrupted" || !["bootstrap", "session", "internal"].includes(diagnostic.category)) {
          continue;
        }
        failed = {
          operation: "executor.open",
          call_ordinal: row.ordinal,
          request_version: openArgs.version,
          attempted_handoff_ref: openArgs.opaque_handoff_ref,
          reported_diagnostic: diagnostic,
        };
        correction = buildOpenCorrection(
          issuedRef,
          openArgs.opaque_handoff_ref,
          openArgs.version,
          diagnostic,
        );
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    if (!owned) throw new Error("ownership evidence missing");
    const out = {
      version: "automatic_build_child_open_diagnostic.v1",
      child_id: childId,
      parent_id: parentId,
      status: failed ? "observed" : "evidence_missing",
      recent_operations: operations,
      connection_state: terminal ? "terminal" : bound ? "bound" : "unbound",
      ...(failed ? { failed_call: failed } : { missing: "completed executor.open call and structured error" }),
      ...(correction
        ? { open_call_correction: correction }
        : failed
          ? {
              correction_unavailable:
                failed.request_version !== "automatic_build_executor_open_request.v3"
                  ? "supported open request version is missing"
                  : failed.attempted_handoff_ref === issuedRef
                    ? "actual handoff difference is missing"
                    : "reported diagnostic does not support open correction",
            }
          : {}),
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        version: "automatic_build_child_open_diagnostic.v1",
        status: "evidence_missing",
        missing: "readable Antigravity child diagnostic log with matching parent/child ownership and valid issued ref",
      })}\n`,
    );
  }
}

await main();
