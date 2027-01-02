import { describe, expect, test } from "bun:test";
import { decodeIpcFrame, encodeIpcFrame } from "@capcli/protocol";
import type { WireTransport } from "@capcli/protocol";
import { createIpcServerRouter, createWireClient, encodeQuarantineEntry } from "../src/index.js";

const transportReturning = (raw: Uint8Array): WireTransport => ({
  request: async () => raw,
  serve: async () => ({ stop: async () => undefined }),
  load_cursor: async () => null,
  save_cursor_atomic: async () => undefined,
  append_quarantine: async () => undefined,
  count_quarantine: async () => 0,
  sleep: async () => undefined,
});

describe("wire client response validation", () => {
  test("partial frame rejected", async () => {
    const full = encodeIpcFrame({ id: "1", ok: true, result: { ok: true } });
    const client = createWireClient(transportReturning(full.slice(0, 3)));
    await expect(client.health()).rejects.toThrow("partial or multi-frame");
  });
  test("multi-frame response rejected", async () => {
    const one = encodeIpcFrame({ id: "1", ok: true, result: { ok: true } });
    const two = new Uint8Array([...one, ...one]);
    const client = createWireClient(transportReturning(two));
    await expect(client.health()).rejects.toThrow("partial or multi-frame");
  });
  test("id mismatch rejected", async () => {
    const client = createWireClient(transportReturning(encodeIpcFrame({ id: "99", ok: true, result: { ok: true } })));
    await expect(client.health()).rejects.toThrow("does not match request id 1");
  });
  test("non-object result rejected", async () => {
    const client = createWireClient(transportReturning(encodeIpcFrame({ id: "1", ok: true, result: "nope" })));
    await expect(client.health()).rejects.toThrow("result must be an object");
    const arrClient = createWireClient(transportReturning(encodeIpcFrame({ id: "1", ok: true, result: [1] })));
    await expect(arrClient.health()).rejects.toThrow("result must be an object");
  });
  test("quarantine entry seq validation", () => {
    expect(() => encodeQuarantineEntry({ commit_seq: -1, reason: "x" })).toThrow("non-negative integer");
    expect(() => encodeQuarantineEntry({ commit_seq: 1.5, reason: "x" })).toThrow("non-negative integer");
  });
});

describe("ipc router param validation", () => {
  const router = createIpcServerRouter({
    health: async () => ({
      status: "up" as const,
      ok: true as const,
      high_water_commit_seq: 0,
      lag_commit_seq: 0,
      quarantined_count: 0,
      degraded: false as const,
      rebuilding: false as const,
    }),
    repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
    "query.route": async () => ({
      items: [],
      pagination: { has_more: false, next_cursor: null },
      read_epoch: 0,
      taint: "clean" as const,
    }),
  });
  const decode = (raw: Uint8Array): { ok: boolean; error?: { message: string } } => {
    const decoded = decodeIpcFrame(raw);
    if (decoded === null) throw new Error("partial");
    const value: unknown = decoded.value;
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("frame value must be an object");
    const ok: unknown = Reflect.get(value, "ok");
    if (typeof ok !== "boolean") throw new Error("frame ok must be a boolean");
    const error: unknown = Reflect.get(value, "error");
    if (error === undefined) return { ok };
    if (typeof error !== "object" || error === null) throw new Error("frame error must be an object");
    const message: unknown = Reflect.get(error, "message");
    if (typeof message !== "string") throw new Error("frame error message must be a string");
    return { ok, error: { message } };
  };
  test("partial and multi frame inputs become error frames", async () => {
    const frame = encodeIpcFrame({ id: "1", method: "health", params: {} });
    const partial = decode(await router.handle_frame(frame.slice(0, 2)));
    expect(partial.ok).toBe(false);
    expect(partial.error?.message).toContain("exactly one frame");
    const multi = decode(await router.handle_frame(new Uint8Array([...frame, ...frame])));
    expect(multi.ok).toBe(false);
  });
  test("repair drop_poison must be boolean", async () => {
    const frame = encodeIpcFrame({ id: "1", method: "repair", params: { provider: "p1", drop_poison: "yes" } });
    const res = decode(await router.handle_frame(frame));
    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain("drop_poison must be a boolean");
  });
  test("query.route numeric params and params object validation", async () => {
    const base = { provider: "p1", view: "v1", scope_key: "t1", params: {} };
    const badLimit = decode(
      await router.handle_frame(encodeIpcFrame({ id: "1", method: "query.route", params: { ...base, limit: "10" } })),
    );
    expect(badLimit.error?.message).toContain("limit must be an integer");
    const badSeq = decode(
      await router.handle_frame(encodeIpcFrame({ id: "1", method: "query.route", params: { ...base, min_commit_seq: "3" } })),
    );
    expect(badSeq.error?.message).toContain("min_commit_seq must be an integer");
    const badParams = decode(
      await router.handle_frame(encodeIpcFrame({ id: "1", method: "query.route", params: { ...base, params: "nope" } })),
    );
    expect(badParams.error?.message).toContain("params must be a plain object");
    const good = decode(
      await router.handle_frame(encodeIpcFrame({ id: "1", method: "query.route", params: { ...base, limit: 10, min_commit_seq: 3 } })),
    );
    expect(good.ok).toBe(true);
  });
});
