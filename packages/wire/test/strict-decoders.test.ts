import { describe, expect, test } from "bun:test";
import { type JcsValue, decodeIpcFrame, decodeIpcRequestFrame, encodeIpcFrame } from "@capcli/protocol";
import type { WireTransport } from "@capcli/protocol";
import { createWireClient, handleWireFrame } from "../src/index.js";

const transportOf = (result: JcsValue): WireTransport => ({
  request: async (frame) => {
    const decoded = decodeIpcFrame(frame);
    if (decoded === null) throw new Error("partial frame");
    const req = decodeIpcRequestFrame(decoded.value);
    return encodeIpcFrame({ id: req.id, ok: true, result });
  },
  serve: async () => ({ stop: async () => undefined }),
  loadCursor: async () => null,
  saveCursorAtomic: async () => undefined,
  appendQuarantine: async () => undefined,
  countQuarantine: async () => 0,
  sleep: async () => undefined,
});

describe("wire client strict closed decoders", () => {
  test("empty result object fails for every method", async () => {
    const client = createWireClient(transportOf({}));
    await expect(client.logSnapshot({ mode: "state" })).rejects.toThrow();
    await expect(client.logTail({ after_seq: 0, limit: 1, mode: "state" })).rejects.toThrow();
    await expect(client.outboxClaim({ resource_ids: ["r"], limit: 1 })).rejects.toThrow();
    await expect(client.outboxComplete({ io_id: "io1", attempts: 1, leased_until: 5000, status: "done" })).rejects.toThrow();
    await expect(client.outboxAuthorize({ io_id: "io1" })).rejects.toThrow();
    await expect(client.bundleSwap({ bundle_sha256: "a".repeat(64), direction: "forward", schema_hash: "b".repeat(64) })).rejects.toThrow();
    await expect(client.serverRegister({ id: "graph", kind: "view" })).rejects.toThrow();
    await expect(client.queryRoute({ provider: "p", view: "v", scope_key: "s", params: {} })).rejects.toThrow();
    await expect(client.health()).rejects.toThrow();
    await expect(client.repair({ provider: "p" })).rejects.toThrow();
    await expect(client.vaultScan({ text: "x" })).rejects.toThrow();
    await expect(client.vaultSecretSet({ vault_ref: "vault://a/b", secret: "s" })).rejects.toThrow();
    await expect(client.vaultReload({ vault_refs: [] })).rejects.toThrow();
    await expect(client.vaultCheck({ vault_refs: [] })).rejects.toThrow();
    await expect(
      client.webhookAdmit({ resource_id: "r", target: "cell.msg", payload: {}, scope_key: "s", signal_id: "sig", now_ms: 1 }),
    ).rejects.toThrow();
  });

  test("taint and vault ok are never fabricated", async () => {
    const query = createWireClient(transportOf({ items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 1 }));
    await expect(query.queryRoute({ provider: "p", view: "v", scope_key: "s", params: {} })).rejects.toThrow("taint");
    const vault = createWireClient(transportOf({ checked_count: 0 }));
    await expect(vault.vaultCheck({ vault_refs: [] })).rejects.toThrow("ok must be true");
    const mismatched = createWireClient(transportOf({ ok: true, checked_count: 2 }));
    await expect(mismatched.vaultCheck({ vault_refs: ["vault://a/b"] })).rejects.toThrow("checked_count");
  });

  test("unknown result keys reject", async () => {
    const client = createWireClient(transportOf({ ok: true, high_water_commit_seq: 1, bogus: 1 }));
    await expect(client.health()).rejects.toThrow("unknown server health key");
    const degraded = createWireClient(transportOf({ ok: true, high_water_commit_seq: 1, degraded: false }));
    expect((await degraded.health()).degraded).toBe(false);
  });

  test("frame handler does not leak raw error text or codes", async () => {
    const frame = encodeIpcFrame({ id: "h1", method: "health", params: {} });
    const out = decodeIpcFrame(
      await handleWireFrame(frame, async () => {
        throw new Error("secret path /private/keys/root.key exploded");
      }),
    );
    const text = JSON.stringify(out?.value);
    expect(text).not.toContain("root.key");
    expect(text).toContain("ipc handler failed");
    expect(text).toContain("E_IO_UPSTREAM");
  });
});
