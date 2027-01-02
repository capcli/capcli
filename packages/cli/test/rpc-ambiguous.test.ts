import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientInvocation, createRemoteTransportApp, invokeRpcSocket } from "@capcli/client";
import { DiagCode } from "@capcli/protocol";
type TransportInvocationInput = NonNullable<ClientInvocation["transport"]>;

const tmpRoots: string[] = [];
const stoppers: (() => Promise<void>)[] = [];

const closingServer = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-rpc-amb-"));
  tmpRoots.push(dir);
  const socketPath = join(dir, "daemon.sock");
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      data(sock) {
        sock.end();
      },
    },
  });
  stoppers.push(async () => {
    await listener.stop(true);
  });
  return socketPath;
};

afterAll(async () => {
  for (const stop of stoppers) await stop();
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const invocation = (
  command: string,
  args: TransportInvocationInput["args"],
  headers: TransportInvocationInput["headers"] = {},
): TransportInvocationInput => ({
  command,
  args,
  headers,
  traceId: "trace_amb",
  sync: { format: "json" },
});

describe("rpc unknown outcome law", () => {
  test("socket close after send is E_IO_AMBIGUOUS, unreachable socket is E_IO_UPSTREAM", async () => {
    const endpoint = closingServer();
    await expect(invokeRpcSocket(endpoint, "{}")).rejects.toThrow(/outcome unknown/);
    const missing = join(tmpdir(), "capcli-rpc-missing-xyz", "daemon.sock");
    await expect(invokeRpcSocket(missing, "{}")).rejects.toThrow(/request not sent/);
  });

  test("emit lost after send exits parked with corr reconciliation hint", async () => {
    const endpoint = closingServer();
    const app = createRemoteTransportApp(endpoint, "token_x", tmpdir());
    const result = await app.invoke(
      invocation("emit", { target: "escrow_order:ord_1.checkout_submitted", payload: "{}", corr: "corr_kill9", dedup_key: "ck_1" }),
    );
    expect(result.exit_code).toBe(6);
    expect(result.outcome).toBe("AMBIGUOUS_COMMIT");
    expect(result.error?.code).toBe(DiagCode.E_IO_AMBIGUOUS);
    expect(result.error?.retryable).toBe(false);
    expect(result.error?.message).toContain("unknown outcome");
    expect(result.error?.message).toContain("capcli inspect corr_kill9");
    expect(result.error?.message).toContain("--dedup-key ck_1");
  });

  test("emit with corr header keeps the caller corr_id in the hint", async () => {
    const endpoint = closingServer();
    const app = createRemoteTransportApp(endpoint, "token_x", tmpdir());
    const result = await app.invoke(
      invocation("emit", { target: "escrow_order:ord_3.checkout_submitted", payload: "{}" }, { "x-capcli-corr": "corr_header_1" }),
    );
    expect(result.error?.code).toBe(DiagCode.E_IO_AMBIGUOUS);
    expect(result.error?.message).toContain("capcli inspect corr_header_1");
  });

  test("emit without corr gets a client corr_id named in the hint", async () => {
    const endpoint = closingServer();
    const app = createRemoteTransportApp(endpoint, "token_x", tmpdir());
    const result = await app.invoke(invocation("emit", { target: "escrow_order:ord_2.checkout_submitted", payload: "{}" }));
    expect(result.error?.code).toBe(DiagCode.E_IO_AMBIGUOUS);
    expect(result.error?.message).toMatch(/capcli inspect corr_[0-9a-f]{32}/);
  });

  test("read-only command lost after send stays E_IO_UPSTREAM", async () => {
    const endpoint = closingServer();
    const app = createRemoteTransportApp(endpoint, "token_x", tmpdir());
    const result = await app.invoke(invocation("status", {}));
    expect(result.exit_code).toBe(5);
    expect(result.error?.code).toBe(DiagCode.E_IO_UPSTREAM);
    expect(result.error?.message).toContain("safe to retry");
  });
});
