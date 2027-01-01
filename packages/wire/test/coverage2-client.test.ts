import { describe, expect, test } from "bun:test";
import { type JcsValue, decodeIpcFrame, encodeIpcFrame, isJcsObject } from "@capcli/protocol";
import type { WireTransport } from "@capcli/protocol";
import { createWireClient } from "../src/client.wire.js";

interface Captured {
  readonly method: string;
  readonly params: JcsValue;
  readonly token: JcsValue;
}

const makeTransport = (
  results: Readonly<Record<string, JcsValue>>,
  captured: Captured[],
  state: { cursor: string | null; quarantine: string[]; slept: number[] },
): WireTransport => ({
  token: "boot-token",
  request: async (frame) => {
    const decoded = decodeIpcFrame(frame);
    if (decoded === null || !isJcsObject(decoded.value)) throw new Error("bad request frame");
    const method = typeof decoded.value["method"] === "string" ? decoded.value["method"] : "";
    captured.push({ method, params: decoded.value["params"] ?? null, token: decoded.value["token"] ?? null });
    const id = typeof decoded.value["id"] === "string" ? decoded.value["id"] : "0";
    return encodeIpcFrame({ id, ok: true, result: results[method] ?? {} });
  },
  serve: async () => ({ stop: async () => undefined }),
  loadCursor: async () => state.cursor,
  saveCursorAtomic: async (text) => {
    state.cursor = text;
  },
  appendQuarantine: async (line) => {
    state.quarantine.push(line);
  },
  countQuarantine: async () => state.quarantine.length,
  sleep: async (ms) => {
    state.slept.push(ms);
  },
});

const rowEntry: JcsValue = {
  kind: "row",
  commit_seq: 11,
  seq: 3,
  state_epoch: 2,
  schema_ver: 1,
  cell_type: "order",
  partition_key: "ord1",
  scope_key: "tenant_a",
  taint: "untrusted",
  deleted_at: 999,
  ctx_ts: 1234,
  post_state: { status: "open" },
};

describe("wire client decoders", () => {
  test("logSnapshot decodes rows and rejects malformed fields", async () => {
    const captured: Captured[] = [];
    const state = { cursor: null, quarantine: [], slept: [] };
    const client = createWireClient(
      makeTransport(
        {
          "log.snapshot": {
            entries: [rowEntry],
            snapshot_commit_seq: 11,
            bundle_sha: "a".repeat(64),
          },
        },
        captured,
        state,
      ),
    );
    const snap = await client.logSnapshot({ mode: "state", cell_types: ["order"] });
    expect(snap.snapshot_commit_seq).toBe(11);
    expect(snap.bundle_sha).toBe("a".repeat(64));
    expect(snap.entries.length).toBe(1);
    expect(snap.entries[0]?.cell_type).toBe("order");
    expect(snap.entries[0]?.taint).toBe("untrusted");
    expect(snap.entries[0]?.deleted_at).toBe(999);
    expect(snap.entries[0]?.post_state).toEqual({ status: "open" });
    const malformed = createWireClient(
      makeTransport({ "log.snapshot": { entries: [{ kind: "row" }], snapshot_commit_seq: 11, bundle_sha: null } }, captured, state),
    );
    await expect(malformed.logSnapshot({ mode: "state" })).rejects.toThrow("commit_seq");
    const unknownKey = createWireClient(
      makeTransport(
        { "log.snapshot": { entries: [{ ...rowEntry, bogus: 1 }], snapshot_commit_seq: 11, bundle_sha: null } },
        captured,
        state,
      ),
    );
    await expect(unknownKey.logSnapshot({ mode: "state" })).rejects.toThrow("unknown log.snapshot result entries[0] key");
    expect(captured[0]?.method).toBe("log.snapshot");
    expect(captured[0]?.token).toBe("boot-token");
    expect(captured[0]?.params).toEqual({ mode: "state", cell_types: ["order"] });
  });
  test("logSnapshot rejects non-object entries instead of filtering them", async () => {
    const captured: Captured[] = [];
    const state = { cursor: null, quarantine: [], slept: [] };
    const client = createWireClient(
      makeTransport({ "log.snapshot": { entries: [rowEntry, "junk", 7], snapshot_commit_seq: 11, bundle_sha: null } }, captured, state),
    );
    await expect(client.logSnapshot({ mode: "state" })).rejects.toThrow("entries[1] must be a plain object");
  });
  test("outboxAuthorize frames io_id and strictly decodes authorized/error_code", async () => {
    const captured: Captured[] = [];
    const state = { cursor: null, quarantine: [], slept: [] };
    const okClient = createWireClient(makeTransport({ "outbox.authorize": { authorized: true } }, captured, state));
    expect(await okClient.outboxAuthorize({ io_id: "io1" })).toEqual({ authorized: true });
    expect(captured[0]?.method).toBe("outbox.authorize");
    expect(captured[0]?.params).toEqual({ io_id: "io1" });
    const deniedClient = createWireClient(
      makeTransport({ "outbox.authorize": { authorized: false, error_code: "E_PERMIT_REVOKED" } }, captured, state),
    );
    expect(await deniedClient.outboxAuthorize({ io_id: "io2" })).toEqual({ authorized: false, error_code: "E_PERMIT_REVOKED" });
    const missingClient = createWireClient(makeTransport({ "outbox.authorize": {} }, captured, state));
    await expect(missingClient.outboxAuthorize({ io_id: "io3" })).rejects.toThrow("authorized must be a boolean");
    const bogusClient = createWireClient(
      makeTransport({ "outbox.authorize": { authorized: false, error_code: "E_BOGUS" } }, captured, state),
    );
    await expect(bogusClient.outboxAuthorize({ io_id: "io4" })).rejects.toThrow("must be a diagnostic code");
  });
  test("logTail decodes bundle_changed and row entries", async () => {
    const captured: Captured[] = [];
    const state = { cursor: null, quarantine: [], slept: [] };
    const client = createWireClient(
      makeTransport(
        {
          "log.tail": {
            entries: [
              {
                kind: "bundle_changed",
                commit_seq: 12,
                from_sha: "b".repeat(64),
                to_sha: "c".repeat(64),
                direction: "rollback",
                schema_hash: "h1",
              },
              rowEntry,
            ],
            high_water_commit_seq: 13,
          },
        },
        captured,
        state,
      ),
    );
    const tail = await client.logTail({ after_seq: 10, limit: 50, mode: "history" });
    expect(tail.high_water_commit_seq).toBe(13);
    expect(tail.entries.length).toBe(2);
    const first = tail.entries[0];
    expect(first?.kind).toBe("bundle_changed");
    if (first?.kind === "bundle_changed") {
      expect(first.from_sha).toBe("b".repeat(64));
      expect(first.direction).toBe("rollback");
      expect(first.schema_hash).toBe("h1");
    }
    expect(tail.entries[1]?.kind).toBe("row");
    const partial = createWireClient(
      makeTransport(
        { "log.tail": { entries: [{ kind: "bundle_changed", commit_seq: 13, to_sha: "d".repeat(64) }], high_water_commit_seq: 13 } },
        captured,
        state,
      ),
    );
    await expect(partial.logTail({ after_seq: 10, limit: 50, mode: "history" })).rejects.toThrow("from_sha");
  });
  test("outboxClaim decodes leases and rejects partial leases", async () => {
    const captured: Captured[] = [];
    const state = { cursor: null, quarantine: [], slept: [] };
    const client = createWireClient(
      makeTransport(
        {
          "outbox.claim": {
            leases: [
              {
                io_id: "io1",
                signal_id: "sig1",
                resource_id: "pay",
                op: "charge",
                scope_key: "tenant_a",
                request: { amount: 5 },
                reply_to: "order.done",
                idempotency_key: "k1",
                attempts: 2,
                leased_until: 5000,
              },
            ],
          },
        },
        captured,
        state,
      ),
    );
    const claim = await client.outboxClaim({ resource_ids: ["pay"], limit: 10 });
    expect(claim.leases.length).toBe(1);
    expect(claim.leases[0]?.io_id).toBe("io1");
    expect(claim.leases[0]?.request).toEqual({ amount: 5 });
    expect(claim.leases[0]?.attempts).toBe(2);
    const partial = createWireClient(makeTransport({ "outbox.claim": { leases: [{}] } }, captured, state));
    await expect(partial.outboxClaim({ resource_ids: ["pay"], limit: 10 })).rejects.toThrow("io_id");
  });
  test("webhookAdmit round-trips and cursor/quarantine/sleep delegate", async () => {
    const captured: Captured[] = [];
    const state: { cursor: string | null; quarantine: string[]; slept: number[] } = { cursor: null, quarantine: [], slept: [] };
    const client = createWireClient(
      makeTransport(
        { "webhook.admit": { signal_id: "sig9", corr_id: "corr9", state_modified: true, deduplicated: false } },
        captured,
        state,
      ),
    );
    const admitted = await client.webhookAdmit({
      resource_id: "hook",
      target: "order:ord1.pay",
      payload: { amount: 3 },
      scope_key: "tenant_a",
      signal_id: "sig-in",
      dedup_key: "dedup-1",
      now_ms: 4242,
    });
    expect(admitted.signal_id).toBe("sig9");
    expect(admitted.corr_id).toBe("corr9");
    expect(admitted.state_modified).toBe(true);
    expect(admitted.deduplicated).toBe(false);
    expect(captured[0]?.method).toBe("webhook.admit");
    expect(await client.loadCursor()).toBeNull();
    await client.saveCursorAtomic({ after_seq: 77, bundle_sha: "e".repeat(64) });
    expect(await client.loadCursor()).toEqual({ after_seq: 77, bundle_sha: "e".repeat(64) });
    await client.appendQuarantine({ commit_seq: 5, reason: "poison", cell_type: "order" });
    expect(await client.countQuarantine()).toBe(1);
    expect(state.quarantine[0]).toContain("poison");
    await client.sleep(25);
    expect(state.slept).toEqual([25]);
  });
});
