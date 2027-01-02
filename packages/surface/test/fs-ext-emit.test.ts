import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpCommand } from "../src/daemon-control.wire.js";
import { dispatchVerb } from "../src/dispatch.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import type { LocalSurfaceContext, SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
const tempWs = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-fsext-emit-"));
  roots.push(dir);
  return dir;
};
type CtxOver = Partial<Omit<LocalSurfaceContext, "mode">> & { mode?: "local" | "remote" };
const ctxFor = (ws: string, over: CtxOver = {}): SurfaceContext => {
  const base: LocalSurfaceContext = {
    mode: "local",
    workspace_dir: ws,
    state_dir: join(ws, ".capcli"),
    store_path: join(ws, ".capcli", "private", "capcli.db"),
    is_tty: false,
    host_uid: process.getuid?.(),
  };
  return over.mode === "remote" ? { ...base, ...over, mode: "remote" } : { ...base, ...over, mode: "local" };
};
const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc");
  },
};
const recOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};

const waitFor = async (label: string, check: () => boolean, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const rpcLine = (socketPath: string, line: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("rpc line timeout"));
    }, 20_000);
    socket.on("connect", () => socket.write(`${line}\n`));
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        clearTimeout(timer);
        socket.end();
        resolve(buf.slice(0, idx));
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

const DOC_CELL = `
import { cell, s } from "@capcli/sdk";
export default cell("doc").doc("Partitioned document cell.").summary("Docs").partitioned("id")
.state(s.object({ id: s.string(), body: s.string() }))
.messages({
 put: { schema: s.object({ id: s.string(), body: s.string() }), require_clean: true },
 remove: { schema: s.object({ id: s.string() }), require_clean: true },
})
.handlers({
 put: ({ctx,payload}) => [ctx.mutate({ id: payload.id, body: payload.body })],
 remove: ({ctx}) => [ctx.delete()],
})
.fixtures((f)=>[f.turn({ name:"put_happy", golden:true, state:null, message:"put", payload:{id:"d1",body:"one"}, expect_effects:[{kind:"Mutate"}] })])
.build();
`;

interface EmitOutcome {
  readonly outcome: string;
  readonly data: Record<string, unknown>;
  readonly error: Record<string, unknown>;
}

let ws = "";
let ctx: SurfaceContext;
let rootToken = "";
let rpcSocket = "";
const upPromises: Promise<{ readonly data: Record<string, unknown> }>[] = [];

const emitWait = async (args: Record<string, unknown>): Promise<EmitOutcome> => {
  const line = await rpcLine(
    rpcSocket,
    JSON.stringify({
      kind: "transport",
      input: {
        command: "emit",
        args: { wait: true, ...args },
        sync: { format: "json" },
        headers: {},
        trace_id: "fs-ext-emit",
        auth_header: `Bearer ${rootToken}`,
      },
    }),
  );
  const parsed: Record<string, unknown> = JSON.parse(line);
  const frame = recOf(parsed["frame"]);
  const data: Record<string, unknown> = typeof frame["json"] === "string" ? JSON.parse(frame["json"]) : {};
  const error = typeof parsed["error"] === "object" && parsed["error"] !== null ? recOf(parsed["error"]) : data;
  return { outcome: String(parsed["outcome"] ?? ""), data, error };
};

beforeAll(async () => {
  ws = tempWs();
  ctx = ctxFor(ws);
  await runInitVerb(ctx, { seed: true }, [], noRpc);
  writeFileSync(join(ws, "cells", "doc.ts"), DOC_CELL);
  rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  const verify = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(ctx, { verb: "apply", positional: [], options: { permit: rootToken } }, noRpc);
  expect(apply.data["outcome"]).toBe("applied");
  const lines: string[] = [];
  upPromises.push(
    runUpCommand(
      ctx,
      { permit: rootToken },
      "json",
      { webhook_addr: "127.0.0.1:0" },
      { render: (result) => JSON.stringify(result.data), write_line: (text) => lines.push(text) },
    ),
  );
  await waitFor("daemon ready", () => lines.length > 0);
  const ready: { rpc: string } = JSON.parse(lines[0] ?? "{}");
  rpcSocket = ready.rpc;
  expect(rpcSocket).toContain("capcli.sock");
}, 60_000);

afterAll(async () => {
  try {
    if (rpcSocket.length > 0 && upPromises.length > 0) {
      await dispatchVerb(
        ctxFor(ws, { endpoint: rpcSocket, permit_token: rootToken }),
        { verb: "down", positional: [], options: {} },
        {
          invoke_control_verb: async (endpoint, verb, payload, token) => {
            const line = await rpcLine(endpoint, JSON.stringify({ kind: "control", verb, payload, permit_token: token }));
            return JSON.parse(line);
          },
        },
      );
      const stopped = await upPromises[0];
      expect(stopped?.data["stopped"]).toBe(true);
    }
  } finally {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60_000);

describe("fs-ext emit read-your-writes fields", () => {
  test("settled emit returns commit_seq and monotonic state_epoch across create, update, dedup, delete, recreate", async () => {
    const created = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "one" }),
      expected_epoch: 0,
      dedup_key: "fs-ext-put-1",
    });
    expect(created.outcome).toBe("OK");
    expect(created.data["wait_status"]).toBe("settled");
    expect(created.data["deduplicated"]).toBe(false);
    expect(Number.isInteger(created.data["commit_seq"])).toBe(true);
    expect(created.data["state_epoch"]).toBe(1);

    const stale = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "stale" }),
      expected_epoch: 0,
    });
    expect(stale.outcome).not.toBe("OK");
    expect(stale.error["code"]).toBe("E_STALE_FENCE");
    expect(stale.error["expected"]).toBe("0");
    expect(stale.error["actual"]).toBe("1");

    const updated = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "two" }),
      expected_epoch: 1,
    });
    expect(updated.outcome).toBe("OK");
    expect(updated.data["state_epoch"]).toBe(2);
    expect(Number(updated.data["commit_seq"])).toBeGreaterThan(Number(created.data["commit_seq"]));

    const deduped = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "one" }),
      expected_epoch: 0,
      dedup_key: "fs-ext-put-1",
    });
    expect(deduped.outcome).toBe("OK");
    expect(deduped.data["deduplicated"]).toBe(true);
    expect("commit_seq" in deduped.data).toBe(false);
    expect("state_epoch" in deduped.data).toBe(false);

    const removed = await emitWait({
      target: "doc:d1.remove",
      payload: JSON.stringify({ id: "d1" }),
      expected_epoch: 2,
    });
    expect(removed.outcome).toBe("OK");
    expect(removed.data["state_epoch"]).toBe(3);
    expect(Number.isInteger(removed.data["commit_seq"])).toBe(true);

    const recreateStale = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "three" }),
      expected_epoch: 0,
    });
    expect(recreateStale.outcome).not.toBe("OK");
    expect(recreateStale.error["code"]).toBe("E_STALE_FENCE");
    expect(recreateStale.error["expected"]).toBe("0");
    expect(recreateStale.error["actual"]).toBe("3");

    const recreated = await emitWait({
      target: "doc:d1.put",
      payload: JSON.stringify({ id: "d1", body: "three" }),
      expected_epoch: 3,
    });
    expect(recreated.outcome).toBe("OK");
    expect(recreated.data["state_epoch"]).toBe(4);
    expect(Number(recreated.data["commit_seq"])).toBeGreaterThan(Number(removed.data["commit_seq"]));
  }, 60_000);
});
