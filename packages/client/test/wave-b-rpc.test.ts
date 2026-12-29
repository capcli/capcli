import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { invokeRpcSocket } from "../src/rpc-client.wire.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("client wait deadline", () => {
  test("silent daemon past wait deadline rejects typed E_TXN_TIMEOUT promptly", async () => {
    const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-waveb-rpc-"));
    roots.push(dir);
    const sockPath = join(dir, "rpc.sock");
    const listener = Bun.listen({
      unix: sockPath,
      socket: {
        data() {
          return undefined;
        },
      },
    });
    try {
      const started = Date.now();
      const err = await invokeRpcSocket(sockPath, "{}", { timeoutMs: 300, waitDeadline: true }).catch((e: Error) => e);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(err).toBeInstanceOf(CapcliDomainError);
      expect(err instanceof CapcliDomainError ? err.diagnostic.code : "").toBe(DiagCode.E_TXN_TIMEOUT);
      expect(err instanceof Error ? err.message : "").toContain("client deadline");
    } finally {
      listener.stop(true);
    }
  }, 10_000);
});
