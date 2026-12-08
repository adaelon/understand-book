import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import type { ArgumentBookWorkerQueue } from "./argument-book-executor";

export interface ArgumentBookAddress {
  port: number;
  runId: string;
  runRoot: string;
}

export function argumentBookHandoffPath(registryRoot: string, ref: string): string {
  if (!/^abhandoff1_(?:[0-9a-f]{12}|[0-9a-f]{64})$/.test(ref)) throw new Error("Invalid argument book handoff");
  return path.join(registryRoot, "argument-book", "handoffs", ref + ".json");
}

export class ArgumentBookRequestError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "ArgumentBookRequestError";
  }
}

/** The packaged Windows runtime and Node workers share one loopback-only listener. */
export function callArgumentBookRun<T>(port: number, message: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const req = request({ host: "127.0.0.1", port, path: "/run", method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.from(chunk)));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode !== 200) {
            throw new ArgumentBookRequestError(value.error || "Argument book request failed", res.statusCode ?? 400);
          }
          resolve(value);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

export function resolveArgumentBookWorker(registryRoot: string, ref: string): ArgumentBookWorkerQueue | undefined {
  const locator = argumentBookHandoffPath(registryRoot, ref);
  if (!existsSync(locator)) return undefined;
  const address: ArgumentBookAddress = JSON.parse(readFileSync(locator, "utf8"));
  return {
    async claim() {
      try {
        return await callArgumentBookRun<Awaited<ReturnType<ArgumentBookWorkerQueue["claim"]>>>(
          address.port, { op: "claim", runId: address.runId, ref });
      } catch (error) {
        const terminal = path.join(address.runRoot, "result.json");
        if (!existsSync(terminal)) throw error;
        const { state } = JSON.parse(readFileSync(terminal, "utf8"));
        return { kind: "done", status: state === "completed" ? "committed" : "interrupted" };
      }
    },
    async start(packetId) {
      await callArgumentBookRun(address.port, { op: "generationStart", runId: address.runId, ref, packetId });
    },
    async submit(packetId, candidate, mcpCallsSincePreviousSubmit, transportFailure) {
      await callArgumentBookRun(address.port, {
        op: "submit", runId: address.runId, ref, packetId, candidate, mcpCallsSincePreviousSubmit, transportFailure,
      });
    },
  };
}
