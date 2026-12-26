import { describe, expect, test } from "bun:test";
import {
  assertBlobMimeMatches,
  assertResolvedPayload,
  assertTokenCage,
  collectCappedBytes,
  createUtf8StreamDecoder,
  decodePrecondition,
  decodeViewFence,
  decodeViewFenceWindow,
  didYouMean,
  editDistance,
  getDotPath,
  mapBlobRefs,
  normalizeArchiveEntries,
  pickJsonField,
  rankApprovalGateMessage,
  resolveSessionId,
  resolveStateDir,
  suggestionSuffix,
  toPrefetchedViewsMap,
  utf8Bytes,
} from "../src/index.js";
import type { CellMessageManifest } from "../src/index.js";

const gateSpec = (withGateId: boolean, requireRight?: string): CellMessageManifest => ({
  schema: {
    kind: "object",
    properties: withGateId ? { gate_id: { kind: "primitive", primitive: "string", meta: {} } } : {},
    required: [],
    additionalProperties: false,
    meta: {},
  },
  require_clean: false,
  ...(requireRight !== undefined ? { require_right: requireRight } : {}),
});

describe("rankApprovalGateMessage", () => {
  test("ranks every gate signal combination", () => {
    const fromGate = [["awaiting_approval", "done"]] as const;
    const plain = [["open", "done"]] as const;
    expect(rankApprovalGateMessage("approve", gateSpec(false), plain)).toBe(4);
    expect(rankApprovalGateMessage("decide", gateSpec(true), fromGate)).toBe(3);
    expect(rankApprovalGateMessage("decide", gateSpec(true), plain)).toBe(2);
    expect(rankApprovalGateMessage("decide", gateSpec(false), fromGate)).toBe(1);
    expect(rankApprovalGateMessage("decide", gateSpec(false, "approve:ops"), plain)).toBe(0);
    expect(rankApprovalGateMessage("decide", gateSpec(false, "emit:x"), plain)).toBe(-1);
    expect(rankApprovalGateMessage("decide", gateSpec(false), plain)).toBe(-1);
  });
});

describe("archive entries and blob refs", () => {
  const entry = (path: string, size = 3) => ({ path, bytes: new Uint8Array(size) });
  test("rejects skip-dir, duplicate, too many files, too many bytes", () => {
    expect(() => normalizeArchiveEntries([entry("node_modules/x.js")])).toThrow("forbidden archive path");
    expect(() => normalizeArchiveEntries([entry(".git/config")])).toThrow("forbidden archive path");
    expect(() => normalizeArchiveEntries([entry("a.js"), entry("a.js")])).toThrow("duplicate archive path");
    const many = Array.from({ length: 1025 }, (_, i) => entry(`f${i}.js`, 0));
    expect(() => normalizeArchiveEntries(many)).toThrow("archive exceeds 1024 files");
    expect(() => normalizeArchiveEntries([entry("big.bin", 8_388_609)])).toThrow("archive exceeds 8388608 bytes");
  });
  test("sorts, skips root markers, slices", () => {
    const out = normalizeArchiveEntries([entry("b.js"), entry(".capcli-root"), entry("instance.json"), entry("a.js")], "cell1");
    expect(out.entries.map((e) => e.path)).toEqual(["a.js", "b.js"]);
    expect(out.sliceCell).toBe("cell1");
  });
  test("mapBlobRefs walks strings, arrays, objects, scalars", () => {
    const resolved = mapBlobRefs({ a: "@blob:img.png", b: ["@blob:x", 1, null, true], c: "plain" }, (p) => `resolved:${p}`);
    expect(resolved).toEqual({ a: "resolved:img.png", b: ["resolved:x", 1, null, true], c: "plain" });
    expect(mapBlobRefs(42, () => "no")).toBe(42);
    expect(assertResolvedPayload({ a: [1, "ok"] })).toEqual({ a: [1, "ok"] });
    expect(() => assertResolvedPayload({ a: "@blob:missing" })).toThrow("unresolved @blob:");
  });
});

describe("assertBlobMimeMatches", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const riff = (kind: string) => utf8Bytes(`RIFFxxxx${kind}payload`);
  test("accepts matching signatures incl riff/mp4/zip-family", () => {
    expect(() => assertBlobMimeMatches(png, "image/png")).not.toThrow();
    expect(() => assertBlobMimeMatches(riff("WEBP"), "image/webp")).not.toThrow();
    expect(() => assertBlobMimeMatches(riff("WAVE"), "audio/wav")).not.toThrow();
    expect(() => assertBlobMimeMatches(riff("WAVE"), "audio/x-wav")).not.toThrow();
    expect(() => assertBlobMimeMatches(utf8Bytes("xxxxftypisom"), "video/mp4")).not.toThrow();
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9]);
    expect(() => assertBlobMimeMatches(zip, "application/epub+zip")).not.toThrow();
    expect(() => assertBlobMimeMatches(utf8Bytes("%PDF-1.7"), "application/pdf; charset=binary")).not.toThrow();
  });
  test("rejects mismatched, unknown-binary and empty mime", () => {
    expect(() => assertBlobMimeMatches(png, "image/jpeg")).toThrow("blob mime mismatch");
    expect(() => assertBlobMimeMatches(utf8Bytes("hello"), "image/png")).toThrow("unknown binary");
    expect(() => assertBlobMimeMatches(riff("WAVE"), "image/webp")).toThrow("blob mime mismatch");
    expect(() => assertBlobMimeMatches(png, "  ")).toThrow("non-empty mime");
    expect(() => assertBlobMimeMatches(png, ";x")).toThrow("non-empty mime");
  });
  test("text/json/xml mime validation", () => {
    expect(() => assertBlobMimeMatches(utf8Bytes("plain text"), "text/plain")).not.toThrow();
    expect(() => assertBlobMimeMatches(utf8Bytes('{"a":1}'), "application/json")).not.toThrow();
    expect(() => assertBlobMimeMatches(utf8Bytes("<root/>"), "application/xml")).not.toThrow();
    expect(() => assertBlobMimeMatches(png, "text/plain")).toThrow("blob mime mismatch");
    expect(() => assertBlobMimeMatches(new Uint8Array([0xff, 0xfe, 0x41]), "text/plain")).toThrow("binary data");
    expect(() => assertBlobMimeMatches(new Uint8Array([0x41, 0x00, 0x42]), "text/plain")).toThrow("binary data");
    expect(() => assertBlobMimeMatches(utf8Bytes("{nope"), "application/json")).toThrow("invalid JSON");
    expect(() => assertBlobMimeMatches(utf8Bytes("not xml"), "image/svg+xml")).toThrow("non-XML");
  });
});

describe("collectCappedBytes overflow", () => {
  test("overflow calls hook, cancels, throws measured/ceiling", async () => {
    let cancelled = false;
    let overflowed = false;
    const chunks = [new Uint8Array(4), new Uint8Array(4)];
    const reader = {
      read: async () => {
        const value = chunks.shift();
        return value === undefined ? { done: true } : { done: false, value };
      },
      cancel: async () => {
        cancelled = true;
      },
    };
    await expect(
      collectCappedBytes(reader, 5, "too big", () => {
        overflowed = true;
      }),
    ).rejects.toThrow("too big");
    expect(cancelled).toBe(true);
    expect(overflowed).toBe(true);
  });
  test("overflow without hook still throws", async () => {
    const reader = {
      read: async () => ({ done: false, value: new Uint8Array(9) }),
      cancel: async () => undefined,
    };
    await expect(collectCappedBytes(reader, 3, "cap hit")).rejects.toThrow("cap hit");
  });
});

describe("dot-path array steps and pickJsonField", () => {
  test("array index resolution and rejection", () => {
    const root = { items: [{ name: "a" }, { name: "b" }] };
    expect(getDotPath(root, "items.1.name")).toEqual({ found: true, value: "b" });
    expect(getDotPath(root, "items.x")).toEqual({ found: false });
    expect(getDotPath(root, "items.9")).toEqual({ found: false });
    expect(getDotPath(root, "items.01")).toEqual({ found: false });
  });
  test("pickJsonField passes through and throws on miss", () => {
    const data = { a: { b: 7 } };
    expect(pickJsonField(data, undefined)).toBe(data);
    expect(pickJsonField(data, "")).toBe(data);
    expect(pickJsonField(data, "a.b")).toBe(7);
    expect(() => pickJsonField(data, "a.zzz")).toThrow("pick path not found");
  });
});

describe("prefetch/session/state-dir/suggest/token-cage/utf8", () => {
  test("toPrefetchedViewsMap undefined and populated", () => {
    expect(toPrefetchedViewsMap(undefined, (t) => `h:${t.length}`)).toEqual({});
    const map = toPrefetchedViewsMap({ slot1: { items: [{ id: 1 }] }, slot2: { items: [] } }, (t) => `sha(${t})`, { slot2: "view_2" });
    expect(map["slot1"]?.view_id).toBe("slot1");
    expect(map["slot2"]?.view_id).toBe("view_2");
    expect(map["slot1"]?.items).toEqual([{ id: 1 }]);
    expect(map["slot1"]?.result_sha256).toStartWith("sha(");
    expect(map["slot1"]?.params).toEqual({});
  });
  test("resolveSessionId length ceiling", () => {
    expect(() => resolveSessionId("a".repeat(65), {})).toThrow("session id exceeds 64 chars");
    expect(resolveSessionId("a".repeat(64), {})).toBe("a".repeat(64));
  });
  test("resolveStateDir env override and default", () => {
    expect(resolveStateDir("/tmp/state", "/ws")).toBe("/tmp/state");
    expect(resolveStateDir("", "/ws")).toBe("/ws/.capcli");
    expect(resolveStateDir(undefined, "/ws")).toBe("/ws/.capcli");
  });
  test("editDistance and didYouMean branches", () => {
    expect(editDistance("", "")).toBe(0);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("abc", "abc")).toBe(0);
    expect(didYouMean("ab", ["abc"])).toBeUndefined();
    expect(didYouMean("--status", ["--status", "--stats"])).toBe("--status");
    expect(didYouMean("stat", ["--status", "--statistics"])).toBe("--status");
    expect(didYouMean("stats", ["--status"])).toBe("--status");
    expect(didYouMean("zebra", ["--status", "--apply"])).toBeUndefined();
    expect(didYouMean("applyy", ["status", "apply"])).toBe("apply");
    expect(suggestionSuffix("stats", ["--status"])).toBe("; did you mean --status?");
    expect(suggestionSuffix("--status", ["--status"])).toBe("");
    expect(suggestionSuffix("zebra", ["--status"])).toBe("");
  });
  test("assertTokenCage byte and json ceilings", () => {
    expect(() => assertTokenCage("json", 100)).not.toThrow();
    expect(() => assertTokenCage("json", 16_385)).toThrow("json envelope");
    expect(() => assertTokenCage("status", 801)).toThrow("status payload");
    expect(() => assertTokenCage("caps", 10_000)).toThrow("caps payload");
    expect(() => assertTokenCage("leaf", 10)).not.toThrow();
  });
  test("utf8 stream decoder splits multibyte", () => {
    const dec = createUtf8StreamDecoder();
    const bytes = utf8Bytes("héllo");
    const first = dec.decode(bytes.slice(0, 2));
    const rest = dec.decode(bytes.slice(2));
    const tail = dec.decode();
    expect(first + rest + tail).toBe("héllo");
  });
});

describe("wire-decode fences and preconditions", () => {
  const sha = "a".repeat(64);
  test("window decode full and empty and invalid", () => {
    expect(decodeViewFenceWindow({ key_cell: "c1", after_key: "k", cut_key: "ck", fields: ["a", "b"] })).toEqual({
      key_cell: "c1",
      after_key: "k",
      cut_key: "ck",
      fields: ["a", "b"],
    });
    expect(decodeViewFenceWindow({})).toEqual({});
    expect(() => decodeViewFenceWindow("nope")).toThrow("must be a plain object");
    expect(() => decodeViewFenceWindow({ fields: [1] })).toThrow();
  });
  test("fence decode with window, bad sha, relaxed sha, non-object", () => {
    const fence = decodeViewFence({ view_id: "v1", params: { x: 1 }, expected_result_sha256: sha, window: { after_key: "k" } });
    expect(fence.view_id).toBe("v1");
    expect(fence.window).toEqual({ after_key: "k" });
    expect(decodeViewFence({ view_id: "v1", params: {}, expected_result_sha256: sha }).window).toBeUndefined();
    expect(() => decodeViewFence({ view_id: "v1", params: {}, expected_result_sha256: "short" })).toThrow("64-char");
    expect(decodeViewFence({ view_id: "v1", params: {}, expected_result_sha256: "short" }, "f", { requireSha64: false }).view_id).toBe(
      "v1",
    );
    expect(() => decodeViewFence(7)).toThrow("must be a plain object");
  });
  test("precondition decode variants and error remapping", () => {
    expect(decodePrecondition({})).toEqual({});
    expect(decodePrecondition({ expected_epoch: 3, view_fence: null })).toEqual({ expected_epoch: 3 });
    const full = decodePrecondition({
      expected_epoch: 1,
      view_fence: { view_id: "v", params: {}, expected_result_sha256: sha },
    });
    expect(full.view_fence?.view_id).toBe("v");
    expect(() => decodePrecondition("x")).toThrow("must be a plain object");
    expect(() => decodePrecondition({ expected_epoch: -1 }, "pre", { code: "E_STALE_FENCE", culprit: "engine" })).toThrow();
    expect(() => decodeViewFenceWindow(1, "w", { code: "E_STALE_FENCE" })).toThrow("must be a plain object");
    expect(() => decodeViewFenceWindow({ key_cell: 5 }, "w", { culprit: "engine" })).toThrow();
  });
});
