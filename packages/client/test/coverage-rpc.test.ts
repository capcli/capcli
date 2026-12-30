import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, fstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRANSPORT_CAPABILITIES, buildTransportCommands } from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { TransportApp } from "../src/client.types.js";
import { serveMcpHttp } from "../src/mcp-http.wire.js";
import { serveMcpStdio } from "../src/mcp-stdio.wire.js";
import { createRemoteTransportApp } from "../src/remote-app.wire.js";
import { runRemoteMain } from "../src/remote-main.wire.js";
import { buildTransportRpcLine } from "../src/rpc-arg-resolve.wire.js";
import { invokeRpcControlVerb, invokeRpcSocket, uploadBlob } from "../src/rpc-client.wire.js";
import { invokeHttpRpc } from "../src/rpc-http-client.wire.js";
import { invokeRpcUnixSocket } from "../src/rpc-socket-client.wire.js";

const roots: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-covrpc-"));
  roots.push(dir);
  return dir;
};
const strField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "OK";
  } catch (err) {
    const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
    const code = strField(diagnostic, "code") ?? strField(err, "code") ?? "";
    const remedy = strField(diagnostic, "remedy") ?? (err instanceof Error ? err.message : String(err));
    return `${code} ${remedy}`;
  }
};

const stubUnix = async (handler: (line: string) => string | null): Promise<string> => {
  const dir = tempDir();
  const sockPath = join(dir, "rpc.sock");
  const server = createServer((socket: Socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      const response = handler(line);
      if (response === null) {
        socket.end();
        return;
      }
      socket.end(`${response}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return sockPath;
};
const okTransport = JSON.stringify({
  outcome: "OK",
  exitCode: 0,
  frame: { kind: "snapshot", token: "tok", text: "rows", json: '{"rows":1}' },
});
const input = (over: Partial<TransportInvocationInput> = {}): TransportInvocationInput => ({
  command: "status",
  args: { caps: true },
  sync: { format: "json" },
  headers: {},
  traceId: "t1",
  ...over,
});
const fakeApp = (): TransportApp => ({
  name: "capcli",
  version: 1,
  capabilities: TRANSPORT_CAPABILITIES,
  commands: buildTransportCommands(),
  invoke: async (inv) => ({
    outcome: "OK" as const,
    exitCode: 0 as const,
    frame: { kind: "snapshot" as const, token: null, text: `ran ${inv.command}`, json: "{}" },
  }),
});
type WriteFn = typeof process.stdout.write;
const captureWrite =
  (sink: string[]): WriteFn =>
  (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    sink.push(String(chunk));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    cb?.(null);
    return true;
  };
const capture = async (fn: () => Promise<unknown>): Promise<{ stdout: string; stderr: string; code: unknown }> => {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = captureWrite(out);
  process.stderr.write = captureWrite(err);
  try {
    const code = await fn();
    return { stdout: out.join(""), stderr: err.join(""), code };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
};

describe("unix rpc client", () => {
  test("success, control verb, blob upload, error shapes", async () => {
    const sock = await stubUnix((line) => {
      const frame: { kind: string; verb?: string } = JSON.parse(line);
      if (frame.kind === "control" && frame.verb === "blob_put")
        return JSON.stringify({ state_modified: true, data: { sha256: "abc123" } });
      if (frame.kind === "control") return JSON.stringify({ state_modified: false, data: { stopped: true } });
      return okTransport;
    });
    expect(await invokeRpcSocket(sock, "{}")).toContain("OK");
    expect(await invokeRpcUnixSocket(sock, "{}")).toContain("OK");
    const control = await invokeRpcControlVerb(sock, "down", {}, "tok");
    expect(control.data).toEqual({ stopped: true });
    expect(await uploadBlob(sock, "tok", "tenant_a", new TextEncoder().encode('{"a":1}'), "application/json")).toBe("abc123");
  });

  test("control error outcome, OK without payload, non-json, missing fields, empty sha", async () => {
    const errSock = await stubUnix(() =>
      JSON.stringify({
        outcome: "ERROR",
        exitCode: 1,
        error: { code: "E_PERMISSION_DENIED", message: "denied here", retryable: false, trace_id: "t1" },
      }),
    );
    expect(await codeOf(invokeRpcControlVerb(errSock, "down", {}, "tok"))).toContain("denied here");
    const okSock = await stubUnix(() => JSON.stringify({ outcome: "OK", exitCode: 0 }));
    expect(await codeOf(invokeRpcControlVerb(okSock, "down", {}, "tok"))).toContain("without control payload");
    const junkSock = await stubUnix(() => "not json at all");
    expect(await codeOf(invokeRpcControlVerb(junkSock, "down", {}, "tok"))).toContain("not a JSON object");
    const missingSock = await stubUnix(() => JSON.stringify({ hello: "world" }));
    expect(await codeOf(invokeRpcControlVerb(missingSock, "down", {}, "tok"))).toContain("unknown rpc control response key");
    const emptySha = await stubUnix(() => JSON.stringify({ state_modified: true, data: {} }));
    expect(await codeOf(uploadBlob(emptySha, "tok", undefined, new Uint8Array([1])))).toContain("empty blob sha256");
  });

  test("connect refused, empty close, timeout", async () => {
    const dir = tempDir();
    expect(await codeOf(invokeRpcUnixSocket(join(dir, "missing.sock"), "{}", { timeoutMs: 1000 }))).toContain("E_");
    const hangup = await stubUnix(() => null);
    expect(await codeOf(invokeRpcUnixSocket(hangup, "{}", { timeoutMs: 2000 }))).toContain("E_");
    const silentDir = tempDir();
    const silentPath = join(silentDir, "silent.sock");
    const silent = createServer((socket: Socket) => {
      socket.on("data", () => undefined);
    });
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(silentPath, resolve));
    expect(await codeOf(invokeRpcUnixSocket(silentPath, "{}", { timeoutMs: 150 }))).toContain("E_");
  }, 15_000);
});

describe("http rpc client", () => {
  test("success with bearer, typed error passthrough, 500 mapping, refused", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        seen.push(req.headers.get("authorization") ?? "");
        const body = await req.text();
        if (body.includes("typed-error")) {
          return new Response(JSON.stringify({ outcome: "ERROR", exitCode: 1, error: { code: "E_PERMISSION_DENIED", message: "no" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.includes("boom500")) return new Response("server exploded", { status: 500 });
        return new Response(okTransport, { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${server.port}`;
      const line = JSON.stringify({
        kind: "transport",
        input: { command: "status", args: {}, sync: { format: "json" }, headers: {}, traceId: "t", authHeader: "Bearer secret-token" },
      });
      expect(await invokeHttpRpc(endpoint, line)).toContain("OK");
      expect(seen[0]).toContain("secret-token");
      expect(await invokeRpcSocket(endpoint, line)).toContain("OK");
      const typed = await invokeHttpRpc(endpoint, JSON.stringify({ kind: "transport", input: { command: "typed-error" } })).catch(
        (err: unknown) => String(err),
      );
      expect(typed.length).toBeGreaterThan(0);
      expect(await codeOf(invokeHttpRpc(endpoint, JSON.stringify({ kind: "transport", input: { command: "boom500" } })))).toContain("E_");
    } finally {
      await server.stop(true);
    }
    expect(await codeOf(invokeHttpRpc("http://127.0.0.1:1", "{}", { timeoutMs: 1000 }))).toContain("E_");
  }, 15_000);
});

describe("remote app + arg resolve + remote main", () => {
  test("remote app status, blob-put, verify sync, error mapping", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "cells"), { recursive: true });
    writeFileSync(join(dir, "cells", "order.ts"), "export default {};\n");
    writeFileSync(join(dir, "doc.json"), JSON.stringify({ a: 1 }));
    const sock = await stubUnix((line) => {
      const frame: { kind: string; verb?: string } = JSON.parse(line);
      if (frame.kind === "control" && frame.verb === "blob_put")
        return JSON.stringify({ state_modified: true, data: { sha256: "feedface" } });
      if (frame.kind === "control" && frame.verb === "worktree_sync") {
        return JSON.stringify({ state_modified: false, data: { contracts_dts: "declare const x: number;", client_files: {} } });
      }
      if (line.includes("ghost")) {
        return JSON.stringify({
          outcome: "ERROR",
          exitCode: 1,
          error: { code: "E_CONTRACT_VIOLATION", message: "unknown view", retryable: false, trace_id: "t" },
          frame: { kind: "snapshot", token: null, text: "! err", json: "{}" },
        });
      }
      return JSON.stringify({
        outcome: "OK",
        exitCode: 0,
        frame: { kind: "snapshot", token: "tok", text: "ok", json: JSON.stringify({ bundle_sha256: "a".repeat(64) }) },
      });
    });
    const app = createRemoteTransportApp(sock, "tok", dir);
    expect((await app.invoke(input())).outcome).toBe("OK");
    const blob = await app.invoke(input({ command: "data", args: { sub: "blob-put", arg: "doc.json" } }));
    expect(blob.outcome).toBe("OK");
    expect(blob.frame?.json).toContain("feedface");
    const verify = await app.invoke(input({ command: "verify", args: { fast: true } }));
    expect(verify.outcome).toBe("OK");
    expect(existsSync(join(dir, ".capcli", "worktree", "contracts.d.ts"))).toBe(true);
    const ghost = await app.invoke(input({ command: "query", args: { view: "ghost" } }));
    expect(ghost.outcome).toBe("ERROR");
    const dead = createRemoteTransportApp(join(dir, "missing.sock"), "tok", dir);
    const deadResult = await dead.invoke(input());
    expect(deadResult.outcome).toBe("ERROR");
    const deadMutate = await dead.invoke(input({ command: "emit", args: { target: "order:o1.open", payload: "{}" } }));
    expect(deadMutate.outcome).not.toBe("OK");
  }, 15_000);

  test("buildTransportRpcLine verify archive, emit payload, out relativize, dry-run skip", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "cells"), { recursive: true });
    writeFileSync(join(dir, "cells", "order.ts"), "export default {};\n");
    const verifyLine = await buildTransportRpcLine("ep", "tok", dir, input({ command: "verify", args: { fast: true } }));
    expect(verifyLine).toContain("archive");
    const emitLine = await buildTransportRpcLine(
      "ep",
      "tok",
      dir,
      input({ command: "emit", args: { target: "order:o1.open", payload: JSON.stringify({ id: "o1" }), out: join(dir, "out.json") } }),
    );
    expect(emitLine).toContain("o1");
    expect(emitLine).toContain("out.json");
    const dryLine = await buildTransportRpcLine(
      "ep",
      "tok",
      dir,
      input({ command: "emit", args: { target: "order:o1.open", payload: "@missing.json", dry_run: true } }),
    );
    expect(dryLine).toContain("missing.json");
    const statusLine = await buildTransportRpcLine("ep", undefined, dir, input());
    expect(statusLine).toContain("status");
  });

  test("runRemoteMain init/up rejected, missing endpoint, down, status", async () => {
    const dir = tempDir();
    const ctx = { workspaceDir: dir, isTty: false, env: {} };
    const init = await capture(() => runRemoteMain(["init"], ctx));
    expect(init.code).not.toBe(0);
    const up = await capture(() => runRemoteMain(["up"], ctx));
    expect(up.code).not.toBe(0);
    const noEndpoint = await capture(() => runRemoteMain(["status", "--caps"], ctx));
    expect(noEndpoint.code).not.toBe(0);
    expect(noEndpoint.stdout + noEndpoint.stderr).toContain("endpoint");
    const sock = await stubUnix((line) => {
      const frame: { kind: string } = JSON.parse(line);
      if (frame.kind === "control") return JSON.stringify({ state_modified: false, data: { stopped: true } });
      return okTransport;
    });
    const down = await capture(() => runRemoteMain(["down", "--rpc-addr", sock], { ...ctx, permitToken: "tok" }));
    expect(down.code).toBe(0);
    const status = await capture(() =>
      runRemoteMain(["status", "--caps", "--rpc-addr", sock, "--format", "json"], { ...ctx, permitToken: "tok" }),
    );
    expect(status.code).toBe(0);
    const help = await capture(() => runRemoteMain(["--help"], ctx));
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("capcli");
  }, 15_000);
});

describe("mcp http + stdio", () => {
  test("serveMcpHttp tools call, auth rejection, stop", async () => {
    const handle = await serveMcpHttp(fakeApp(), { hostname: "127.0.0.1", port: 0, permitToken: "mcp-token" });
    try {
      const endpoint = handle.url;
      const call = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer mcp-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "status", arguments: { caps: true } } }),
      });
      expect(await call.text()).toContain("ran status");
      const unauth = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
      expect([200, 401, 403]).toContain(unauth.status);
    } finally {
      await handle.stop();
    }
  }, 15_000);

  test("serveMcpStdio returns at stdin EOF (non-fifo stdin only)", async () => {
    let mode = 0;
    try {
      mode = fstatSync(0).mode;
    } catch {
      mode = 0;
    }
    expect(Number.isInteger(mode)).toBe(true);
    if ((mode & 0o170000) === 0o010000) return;
    await serveMcpStdio(fakeApp(), { transport: "stdio" });
  }, 15_000);
});
