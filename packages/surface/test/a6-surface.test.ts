import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerbResult } from "@capcli/protocol";
import {
  type CapcliVerb,
  type CellMessageManifest,
  DiagCode,
  type JcsValue,
  type TransitionPair,
  rankApprovalGateMessage,
} from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { renderPrometheusMetrics } from "../src/metrics.core.js";
import { createRpcGate, drainActive } from "../src/rpc-gate.wire.js";
import { createDaemonRpcLineHandler, trustedUidFromPeer } from "../src/rpc-server.wire.js";
import {
  type RpcSocketFileDeps,
  assertRpcSocketUnbound,
  cleanupRpcSocketFile,
  isStaleSocketCleanupAllowed,
  normalizeRpcSocketPath,
  startRpcSocketServer,
} from "../src/rpc-socket.wire.js";

import { classifySyncError, mapViewSigCode } from "../src/sync-error.core.js";
import { buildParsedCommandFromTransport } from "../src/transport-options.core.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("kernel peerUid enforcement", () => {
  test("trusted uid is the kernel peer uid only; HTTP null yields none", () => {
    expect(trustedUidFromPeer(4242)).toBe(4242);
    expect(trustedUidFromPeer(0)).toBe(0);
    expect(trustedUidFromPeer(null)).toBeUndefined();
    expect(trustedUidFromPeer(undefined)).toBeUndefined();
  });

  test("spoofed hostUid in a control frame is rejected; handler sees kernel peerUid", async () => {
    const seen: (number | null)[] = [];
    const handler = createDaemonRpcLineHandler(undefined, async (_verb, _payload, _token, peerUid) => {
      seen.push(peerUid);
      return { state_modified: false, data: {} };
    });
    const spoofed = JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: null, hostUid: 0 });
    await expect(handler(spoofed, 4242)).rejects.toThrow(/unknown RPC control frame key/);
    expect(seen).toEqual([]);
    const valid = JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: null });
    await handler(valid, 4242);
    await handler(valid, null);
    expect(seen).toEqual([4242, null]);
  });

  test("unix socket handler receives the kernel peer uid, not a claimed one", async () => {
    const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-a6-peeruid-"));
    roots.push(dir);
    const sockPath = join(dir, "rpc.sock");
    let captured: number | null | undefined;
    const server = await startRpcSocketServer(
      sockPath,
      async (_line, peerUid) => {
        captured = peerUid;
        return JSON.stringify({ ok: true, peerUid });
      },
      (msg, code) => JSON.stringify({ error: msg, code: code ?? null }),
      { createGate: createRpcGate, drainActive },
    );
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no reply from rpc socket")), 8_000);
        void Bun.connect({
          unix: sockPath,
          socket: {
            open(sock) {
              sock.write(`${JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: null, hostUid: 0 })}\n`);
            },
            data(_sock, chunk) {
              clearTimeout(timer);
              resolve(new TextDecoder().decode(chunk));
            },
            error(_sock, err) {
              clearTimeout(timer);
              reject(err);
            },
          },
        }).catch((err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      const ownUid = typeof process.getuid === "function" ? process.getuid() : null;
      expect(captured).toBe(ownUid);
      expect(reply).toContain(`"peerUid":${ownUid}`);
    } finally {
      await server.stop();
    }
  }, 15_000);
});

describe("rpc socket path and stale cleanup", () => {
  const deps = { createGate: createRpcGate, drainActive };
  const handler = async (): Promise<string> => JSON.stringify({ ok: true });
  const formatError = (msg: string, code?: string): string => JSON.stringify({ error: msg, code: code ?? null });

  test("native win32 and POSIX socket paths normalize from unix:// forms", () => {
    expect(normalizeRpcSocketPath("unix:///tmp/capcli.sock")).toBe("/tmp/capcli.sock");
    expect(normalizeRpcSocketPath("unix://C:\\state\\public\\capcli.sock")).toBe("C:\\state\\public\\capcli.sock");
    expect(normalizeRpcSocketPath("unix://C:/state/public/capcli.sock")).toBe("C:/state/public/capcli.sock");
    expect(normalizeRpcSocketPath("unix:///C:/state/public/capcli.sock")).toBe("C:/state/public/capcli.sock");
    expect(normalizeRpcSocketPath("unix:///C:\\state\\public\\capcli.sock")).toBe("C:\\state\\public\\capcli.sock");
    expect(normalizeRpcSocketPath("C:\\state\\public\\capcli.sock")).toBe("C:\\state\\public\\capcli.sock");
    expect(normalizeRpcSocketPath("/tmp/capcli.sock")).toBe("/tmp/capcli.sock");
  });

  test("stale cleanup qualifies socket files, plus win32 regular .sock files only", () => {
    expect(isStaleSocketCleanupAllowed("linux", "/tmp/rpc.sock", { isSocket: true, isFile: false })).toBe(true);
    expect(isStaleSocketCleanupAllowed("win32", "C:\\state\\rpc.sock", { isSocket: true, isFile: false })).toBe(true);
    expect(isStaleSocketCleanupAllowed("win32", "C:\\state\\rpc.sock", { isSocket: false, isFile: true })).toBe(true);
    expect(isStaleSocketCleanupAllowed("linux", "/tmp/rpc.sock", { isSocket: false, isFile: true })).toBe(false);
    expect(isStaleSocketCleanupAllowed("win32", "C:\\state\\rpc.txt", { isSocket: false, isFile: true })).toBe(false);
    expect(isStaleSocketCleanupAllowed("win32", "C:\\state\\rpc.sock", { isSocket: false, isFile: false })).toBe(false);
  });

  test("live socket is never unlinked; stale regular .sock handling is platform-exact", async () => {
    const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-sock-live-"));
    roots.push(dir);
    const sockPath = join(dir, "rpc.sock");
    const server = await startRpcSocketServer(sockPath, handler, formatError, deps);
    try {
      await expect(startRpcSocketServer(sockPath, handler, formatError, deps)).rejects.toThrow(/already bound by live daemon/);
      expect(existsSync(sockPath)).toBe(true);
    } finally {
      await server.stop();
    }
    writeFileSync(sockPath, "not a socket\n");
    if (process.platform === "win32") {
      const rebound = await startRpcSocketServer(sockPath, handler, formatError, deps);
      await rebound.stop();
    } else {
      await expect(startRpcSocketServer(sockPath, handler, formatError, deps)).rejects.toThrow(/refusing non-socket rpc path/);
      expect(readFileSync(sockPath, "utf8")).toBe("not a socket\n");
    }
  }, 15_000);

  test("stale socket left by a killed daemon is cleaned and rebound", async () => {
    const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-sock-stale-"));
    roots.push(dir);
    const sockPath = join(dir, "rpc.sock");
    const child = spawn(
      process.execPath,
      ["-e", `Bun.listen({ unix: ${JSON.stringify(sockPath)}, socket: { data() {} } }); setInterval(() => {}, 1000);`],
      { stdio: "ignore" },
    );
    try {
      const deadline = Date.now() + 8_000;
      while (!existsSync(sockPath) && Date.now() < deadline) await Bun.sleep(25);
      expect(existsSync(sockPath)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    const server = await startRpcSocketServer(sockPath, handler, formatError, deps);
    await server.stop();
  }, 15_000);

  test("win32 lstat EACCES: live socket held, probe-dead stale socket cleaned, unprovable socket never unlinked", async () => {
    const denied = (): Error => Object.assign(new Error("lstat EACCES"), { code: "EACCES" });
    const makeDeps = (over: Partial<RpcSocketFileDeps>): { deps: RpcSocketFileDeps; removed: string[] } => {
      const removed: string[] = [];
      return {
        removed,
        deps: {
          platform: "win32",
          stat: () => {
            throw denied();
          },
          probe: async () => false,
          remove: async (p) => {
            removed.push(p);
          },
          ...over,
        },
      };
    };
    const live = makeDeps({ probe: async () => true });
    await expect(assertRpcSocketUnbound("C:\\state\\rpc.sock", live.deps)).rejects.toThrow(/already bound by live daemon/);
    expect(live.removed).toEqual([]);
    const stale = makeDeps({});
    await assertRpcSocketUnbound("C:\\state\\rpc.sock", stale.deps);
    expect(stale.removed).toEqual(["C:\\state\\rpc.sock"]);
    const unprovable = makeDeps({
      probe: async () => {
        throw denied();
      },
    });
    await expect(assertRpcSocketUnbound("C:\\state\\rpc.sock", unprovable.deps)).rejects.toThrow(
      /held by another process.*stop the daemon holding it/,
    );
    expect(unprovable.removed).toEqual([]);
    const posixDenied = makeDeps({ platform: "linux" });
    await expect(assertRpcSocketUnbound("/tmp/rpc.sock", posixDenied.deps)).rejects.toThrow(/held by another process/);
    expect(posixDenied.removed).toEqual([]);
    const ioErr = makeDeps({
      stat: () => {
        throw Object.assign(new Error("lstat EIO"), { code: "EIO" });
      },
    });
    await expect(assertRpcSocketUnbound("C:\\state\\rpc.sock", ioErr.deps)).rejects.toThrow(/cannot inspect rpc socket file.*EIO/);
    const gone = makeDeps({
      stat: () => {
        throw Object.assign(new Error("lstat ENOENT"), { code: "ENOENT" });
      },
      probe: async () => {
        throw new Error("probe must not run for a missing socket file");
      },
    });
    await assertRpcSocketUnbound("C:\\state\\rpc.sock", gone.deps);
    expect(gone.removed).toEqual([]);
    const removeDenied = makeDeps({
      remove: async () => {
        throw Object.assign(new Error("unlink EACCES"), { code: "EACCES" });
      },
    });
    await assertRpcSocketUnbound("C:\\state\\rpc.sock", removeDenied.deps);
    const cleanupRemoveDenied = makeDeps({
      remove: async () => {
        throw Object.assign(new Error("unlink EPERM"), { code: "EPERM" });
      },
    });
    await cleanupRpcSocketFile("C:\\state\\rpc.sock", cleanupRemoveDenied.deps);
  });

  test("stop cleanup: win32 EACCES and regular .sock removed, POSIX regular file and missing file left alone", async () => {
    const denied = (): Error => Object.assign(new Error("lstat EACCES"), { code: "EACCES" });
    const makeDeps = (over: Partial<RpcSocketFileDeps>): { deps: RpcSocketFileDeps; removed: string[] } => {
      const removed: string[] = [];
      return {
        removed,
        deps: {
          platform: "win32",
          stat: () => ({ isSocket: false, isFile: true }),
          probe: async () => false,
          remove: async (p) => {
            removed.push(p);
          },
          ...over,
        },
      };
    };
    const winRegular = makeDeps({});
    await cleanupRpcSocketFile("C:\\state\\rpc.sock", winRegular.deps);
    expect(winRegular.removed).toEqual(["C:\\state\\rpc.sock"]);
    const winDenied = makeDeps({
      stat: () => {
        throw denied();
      },
    });
    await cleanupRpcSocketFile("C:\\state\\rpc.sock", winDenied.deps);
    expect(winDenied.removed).toEqual(["C:\\state\\rpc.sock"]);
    const posixRegular = makeDeps({ platform: "linux" });
    await cleanupRpcSocketFile("/tmp/rpc.sock", posixRegular.deps);
    expect(posixRegular.removed).toEqual([]);
    const posixDenied = makeDeps({
      platform: "linux",
      stat: () => {
        throw denied();
      },
    });
    await expect(cleanupRpcSocketFile("/tmp/rpc.sock", posixDenied.deps)).rejects.toThrow(/held by another process/);
    expect(posixDenied.removed).toEqual([]);
    const gone = makeDeps({
      stat: () => {
        throw Object.assign(new Error("lstat ENOENT"), { code: "ENOENT" });
      },
    });
    await cleanupRpcSocketFile("C:\\state\\rpc.sock", gone.deps);
    expect(gone.removed).toEqual([]);
  });
});

describe("ParsedCommand discrimination", () => {
  const input = (command: CapcliVerb, args: Record<string, JcsValue>): TransportInvocationInput => ({
    command,
    args,
    headers: {},
    traceId: "t",
    sync: {},
  });

  test("emit options carry emit-only fields, no status fields", () => {
    const parsed = buildParsedCommandFromTransport("emit", input("emit", { target: "cell.msg", dedup_key: "ck_1", wait: true }));
    expect(parsed.verb).toBe("emit");
    if (parsed.verb !== "emit") throw new Error("expected emit");
    expect(parsed.options.dedupKey).toBe("ck_1");
    expect(parsed.options.wait).toBe(true);
    expect(Object.hasOwn(parsed.options, "caps")).toBe(false);
    expect(Object.hasOwn(parsed.options, "sliceCell")).toBe(false);
    expect(parsed.positional).toEqual(["cell.msg"]);
  });

  test("status options carry status-only fields, no emit fields", () => {
    const parsed = buildParsedCommandFromTransport("status", input("status", { caps: true, slice: "escrow_order" }));
    if (parsed.verb !== "status") throw new Error("expected status");
    expect(parsed.options.caps).toBe(true);
    expect(parsed.options.sliceCell).toBe("escrow_order");
    expect(Object.hasOwn(parsed.options, "dedupKey")).toBe(false);
    expect(Object.hasOwn(parsed.options, "target")).toBe(false);
  });

  test("init and permit and data narrow to their own options", () => {
    const init = buildParsedCommandFromTransport("init", input("init", { mirror: "s3://bucket/prefix", seed: true }));
    if (init.verb !== "init") throw new Error("expected init");
    expect(init.options.mirror).toBe("s3://bucket/prefix");
    expect(Object.hasOwn(init.options, "rights")).toBe(false);

    const permit = buildParsedCommandFromTransport("permit", input("permit", { sub: "grant", rights: ["verify"], turn_budget: 5 }));
    if (permit.verb !== "permit") throw new Error("expected permit");
    expect(permit.options.rights).toEqual(["verify"]);
    expect(permit.options.turnBudget).toBe(5);
    expect(Object.hasOwn(permit.options, "mirror")).toBe(false);

    const data = buildParsedCommandFromTransport("data", input("data", { sub: "blob-get", arg: "abc", out: "f.bin" }));
    if (data.verb !== "data") throw new Error("expected data");
    expect(Object.hasOwn(data.options, "mirror")).toBe(false);
    expect(data.positional).toEqual(["blob-get", "abc"]);
  });
});

describe("VerbResult discrimination", () => {
  test("ok narrows failure presence", () => {
    const ok: VerbResult = { ok: true, verb: "status", stateModified: false, data: {}, nextCommand: "capcli status" };
    const failed: VerbResult = {
      ok: false,
      verb: "emit",
      stateModified: false,
      data: {},
      failure: { code: DiagCode.E_WAIT_PARKED, exitCode: 6, remedy: "parked" },
      nextCommand: "capcli inspect corr_1",
    };
    expect(ok.ok && ok.failure).toBeUndefined();
    expect(!failed.ok && failed.failure.code).toBe(DiagCode.E_WAIT_PARKED);
  });
});

describe("prometheus rendering from numeric snapshot", () => {
  test("exact metric names, types, order, trailing newline", () => {
    const text = renderPrometheusMetrics({
      quarantinedCells: 2,
      dlqDepth: 3,
      ambiguousIo: 1,
      secretLeaks: 4,
      walBytes: 4096,
      freeDiskPct: 87.5,
    });
    expect(text).toBe(
      [
        "# TYPE capcli_quarantined_cells gauge",
        "capcli_quarantined_cells 2",
        "# TYPE capcli_dlq_depth gauge",
        "capcli_dlq_depth 3",
        "# TYPE capcli_ambiguous_io gauge",
        "capcli_ambiguous_io 1",
        "# TYPE capcli_wal_bytes gauge",
        "capcli_wal_bytes 4096",
        "# TYPE capcli_free_disk_pct gauge",
        "capcli_free_disk_pct 87.5",
        "# TYPE capcli_secret_leaks counter",
        "capcli_secret_leaks 4",
        "",
      ].join("\n"),
    );
  });
});

describe("sync-error mapping and approval ranking", () => {
  test("viewsig codes map; sync errors classify into capcli diagnostics", () => {
    expect(mapViewSigCode("CAS_CONFLICT")).toBe(DiagCode.E_STALE_FENCE);
    expect(mapViewSigCode("HIDDEN_TARGET")).toBe(DiagCode.E_HIDDEN_TARGET);
    expect(mapViewSigCode("FIELD_MASKED")).toBe(DiagCode.E_FIELD_MASKED);
    expect(mapViewSigCode("SCOPE_MISMATCH")).toBe(DiagCode.E_SCOPE_DENIED);
    expect(mapViewSigCode("NOPE")).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const failure = classifySyncError({ code: "IO_ERROR", retryable: true, details: { hint: "upstream down", opId: "op_1" } }, "fb");
    expect(failure.kind).toBe("capcli");
    if (failure.kind === "capcli") {
      expect(failure.diagnostic.code).toBe(DiagCode.E_IO_UPSTREAM);
      expect(failure.diagnostic.remedy).toBe("upstream down");
    }
  });

  test("approval gate ranking order", () => {
    const gateSpec: CellMessageManifest = {
      schema: {
        kind: "object",
        properties: { gate_id: { kind: "primitive", primitive: "string", meta: {} } },
        required: ["gate_id"],
        additional_properties: false,
        meta: {},
      },
      require_clean: false,
    };
    const plainSpec: CellMessageManifest = {
      schema: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      require_clean: false,
    };
    const approveRightSpec: CellMessageManifest = { ...plainSpec, require_right: "approve:escrow" };
    const fromGate: readonly TransitionPair[] = [["awaiting_approval", "approved"]];
    expect(rankApprovalGateMessage("approve", plainSpec, [])).toBe(4);
    expect(rankApprovalGateMessage("decide", gateSpec, fromGate)).toBe(3);
    expect(rankApprovalGateMessage("decide", gateSpec, [])).toBe(2);
    expect(rankApprovalGateMessage("decide", plainSpec, fromGate)).toBe(1);
    expect(rankApprovalGateMessage("decide", approveRightSpec, [])).toBe(0);
    expect(rankApprovalGateMessage("decide", plainSpec, [])).toBe(-1);
  });
});
