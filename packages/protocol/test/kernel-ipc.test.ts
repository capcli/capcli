import { describe, expect, test } from "bun:test";
import {
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_META,
  DiagCode,
  EXIT_CODES,
  IPC_METHODS,
  TOKEN_CAGE,
  concatBytes,
  createCapcliError,
  createDiagnostic,
  decodeIpcFrame,
  decodeIpcFrames,
  decodeIpcRequestFrame,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  getDiagnosticExitCode,
  isDataRepairTargetCore,
  isQueryTargetCore,
  mapTransportFailure,
  parseExternalViewTargetCore,
  parseSystemManifest,
  schemaContainsOpaque,
  validateSchemaNode,
  validateTransportArgs,
} from "../src/index.js";
import type { SchemaNode } from "../src/index.js";

describe("E_CURSOR_EXPIRED", () => {
  test("44th code, store domain, exit 4, retryable false", () => {
    expect(DIAGNOSTIC_CODES).toHaveLength(44);
    expect(DIAGNOSTIC_META[DiagCode.E_CURSOR_EXPIRED]).toEqual({ domain: "store", exit_code: EXIT_CODES.CONFLICT });
    expect(getDiagnosticExitCode(DiagCode.E_CURSOR_EXPIRED)).toBe(4);
    const diag = createDiagnostic({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "cursor expired; re-snapshot" });
    expect(diag.domain).toBe("store");
    expect(diag.retryable).toBe(false);
    const err = createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "cursor expired; re-snapshot" });
    expect(err.exit_code).toBe(4);
    const mapped = mapTransportFailure({ kind: "capcli", diagnostic: err.diagnostic, exit_code: err.exit_code }, "t1");
    expect(mapped.error?.retryable).toBe(false);
    expect(mapped.outcome).toBe("CONFLICT");
  });
});

describe("opaque schema node", () => {
  const opaque: SchemaNode = { kind: "opaque", meta: { tags: { role: "props" } } };
  test("accepts bounded JCS objects, rejects primitives and arrays", () => {
    expect(validateSchemaNode(opaque, { priority: 1, nested: { ok: true }, list: [1, "a"] })).toEqual([]);
    expect(validateSchemaNode(opaque, {})).toEqual([]);
    for (const bad of ["x", 1, true, null, [1, 2]]) expect(validateSchemaNode(opaque, bad)).toEqual(["$: expected opaque JCS object"]);
  });
  test("schemaContainsOpaque walks wrappers and objects", () => {
    const wrapped: SchemaNode = {
      kind: "object",
      properties: { props: { kind: "optional", inner: opaque, meta: {} }, id: { kind: "primitive", primitive: "string", meta: {} } },
      required: ["id"],
      additional_properties: false,
      meta: {},
    };
    expect(schemaContainsOpaque(wrapped)).toBe(true);
    expect(schemaContainsOpaque({ kind: "primitive", primitive: "string", meta: {} })).toBe(false);
    expect(schemaContainsOpaque({ kind: "array", items: opaque, meta: {} })).toBe(true);
  });
});

describe("manifest + limits + command targets", () => {
  test("SKILL_MD_TOKENS is 500", () => {
    expect(TOKEN_CAGE.SKILL_MD_TOKENS).toBe(500);
  });
  test("parseSystemManifest carries view_providers, rejects dupes and unknown keys", () => {
    const base = {
      capcli_version: "1.0.0",
      view_providers: ["graph"],
      limits: {
        timeout_ms: 10000,
        lease_ttl_ms: 30000,
        max_attempts: 3,
        max_prefetch_bytes: 1048576,
        max_call_egress_bytes: 5242880,
        max_indexes: 8,
        max_webhook_payload_bytes: 1048576,
        dedup_ttl_ms: 604800000,
        max_pending_applies: 3,
        max_journal_hot_days: 30,
      },
      blobs: { max_upload_bytes: 10485760, allowed_mime: ["application/json"], strict_blob_isolation: true },
    };
    expect(parseSystemManifest(JSON.stringify(base)).view_providers).toEqual(["graph"]);
    expect(parseSystemManifest(null).view_providers).toBeUndefined();
    expect(() => parseSystemManifest(JSON.stringify({ ...base, view_providers: ["graph", "graph"] }))).toThrow("unique");
    expect(() => parseSystemManifest(JSON.stringify({ ...base, view_providers: "graph" }))).toThrow("must be an array");
    expect(() => parseSystemManifest(JSON.stringify({ ...base, bogus: 1 }))).toThrow("unknown system.manifest key");
  });
  test("query accepts <provider>.<view>, data repair accepts <provider>", () => {
    expect(parseExternalViewTargetCore("graph.impact")).toEqual({ provider: "graph", view: "impact" });
    expect(parseExternalViewTargetCore("ledger")).toBeUndefined();
    expect(isQueryTargetCore("ledger")).toBe(true);
    expect(isQueryTargetCore("graph.impact")).toBe(true);
    expect(isQueryTargetCore("graph.impact.deep")).toBe(false);
    expect(isQueryTargetCore("graph.")).toBe(false);
    expect(isDataRepairTargetCore("graph")).toBe(true);
    expect(isDataRepairTargetCore("item:n1")).toBe(true);
    expect(isDataRepairTargetCore("item:")).toBe(false);
    expect(() => validateTransportArgs("query", { args: { view: "graph.impact" } })).not.toThrow();
    expect(() => validateTransportArgs("query", { args: { view: "graph.impact.deep" } })).toThrow("invalid query target");
    expect(() => validateTransportArgs("data", { args: { sub: "repair", arg: "graph", confirm: true } })).not.toThrow();
    expect(() => validateTransportArgs("data", { args: { sub: "repair", arg: "bad target!", confirm: true } })).toThrow(
      "invalid data repair target",
    );
  });
});

describe("ipc codec", () => {
  test("frame round-trip, partial tail, concatenated frames", () => {
    const a = encodeIpcFrame({ id: "1", method: "health", params: {} });
    const b = encodeIpcFrame({ id: "2", ok: true, result: { ok: true } });
    expect(decodeIpcFrame(a.subarray(0, 3))).toBeNull();
    expect(decodeIpcFrame(a.subarray(0, a.byteLength - 1))).toBeNull();
    const both = decodeIpcFrames(concatBytes([a, b, a.subarray(0, 5)]));
    expect(both.values).toHaveLength(2);
    expect(both.rest.byteLength).toBe(5);
    const single = decodeIpcFrame(a);
    expect(single?.value).toEqual({ id: "1", method: "health", params: {} });
    expect(single?.rest.byteLength).toBe(0);
  });
  test("oversized length prefix and bad utf8 fail typed", () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 99_000_000, false);
    expect(() => decodeIpcFrame(header)).toThrow("exceeds");
    const bad = concatBytes([new Uint8Array([0, 0, 0, 1]), new Uint8Array([0xff])]);
    expect(() => decodeIpcFrame(bad)).toThrow("UTF-8");
  });
  test("request frame closed-key validation per method", () => {
    expect(IPC_METHODS).toContain("vault.scan");
    expect(IPC_METHODS).toContain("vault.check");
    expect(decodeIpcRequestFrame({ id: "r2", method: "vault.check", params: { vault_refs: ["vault://probe/key"] } }).method).toBe(
      "vault.check",
    );
    expect(() => decodeIpcRequestFrame({ id: "r2", method: "vault.check", params: { vault_refs: [], bogus: 1 } })).toThrow(
      "unknown vault.check params key",
    );
    const req = decodeIpcRequestFrame({
      id: "r1",
      method: "log.tail",
      token: "tok",
      params: { after_seq: 3, limit: 10, meta_tags: { role: "node" }, mode: "state" },
    });
    expect(req.method).toBe("log.tail");
    expect(req.token).toBe("tok");
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "log.tail", params: { after_seq: 3, bogus: 1 } })).toThrow(
      "unknown log.tail params key",
    );
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "nope", params: {} })).toThrow("unknown ipc method");
    expect(() => decodeIpcRequestFrame({ id: "", method: "health", params: {} })).toThrow("non-empty");
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "health", params: {}, extra: 1 })).toThrow("unknown ipc request frame key");
    expect(() => decodeIpcRequestFrame("nope")).toThrow("must be an object");
  });
  test("response frame validation", () => {
    expect(decodeIpcResponseFrame({ id: "r1", ok: true, result: { entries: [] } })).toEqual({
      id: "r1",
      ok: true,
      result: { entries: [] },
    });
    expect(decodeIpcResponseFrame({ id: "r1", ok: false, error: { code: "E_CURSOR_EXPIRED", message: "gone", retryable: false } })).toEqual(
      {
        id: "r1",
        ok: false,
        error: { code: "E_CURSOR_EXPIRED", message: "gone", retryable: false },
      },
    );
    expect(() => decodeIpcResponseFrame({ id: "r1", ok: true })).toThrow("requires result");
    expect(() => decodeIpcResponseFrame({ id: "r1", ok: false, result: 1, error: { code: "X", message: "m", retryable: false } })).toThrow(
      "must not carry result",
    );
    expect(() => decodeIpcResponseFrame({ id: "r1", ok: false, error: { code: "", message: "m", retryable: false } })).toThrow("non-empty");
  });
});
