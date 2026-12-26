import { describe, expect, test } from "bun:test";
import {
  admittedTarget,
  assertSafeEgressUrl,
  isBlockedIp,
  messageOfTarget,
  parseBindAddr,
  parseRootConfig,
  parseSystemManifest,
  resolveCellPartitionKey,
  resolveTargetPartition,
  safeTargetCellParts,
} from "../src/index.js";
import type { CellConcurrency, ParsedSignalTarget } from "../src/index.js";

const limits = {
  timeout_ms: 1000,
  lease_ttl_ms: 2000,
  max_attempts: 3,
  max_prefetch_bytes: 1024,
  max_call_egress_bytes: 2048,
  max_indexes: 4,
  max_webhook_payload_bytes: 4096,
  dedup_ttl_ms: 5000,
  max_pending_applies: 2,
  max_journal_hot_days: 7,
};
const blobs = { max_upload_bytes: 8192, allowed_mime: ["text/plain"], strict_blob_isolation: true };
const manifest = (over: Record<string, unknown> = {}) => JSON.stringify({ capcli_version: "1", limits, blobs, ...over });

describe("parseSystemManifest error paths", () => {
  test("valid and null defaults", () => {
    expect(parseSystemManifest(manifest()).capcli_version).toBe("1");
    expect(parseSystemManifest(null).capcli_version).toBe("1");
  });
  test("size, shape, version, missing sections", () => {
    expect(() => parseSystemManifest("")).toThrow("must be 1..");
    expect(() => parseSystemManifest("[1]")).toThrow("must be a JSON object");
    expect(() => parseSystemManifest(manifest({ capcli_version: "" }))).toThrow("non-empty string");
    expect(() => parseSystemManifest(manifest({ capcli_version: 5 }))).toThrow("non-empty string");
    expect(() => parseSystemManifest(JSON.stringify({ capcli_version: "1" }))).toThrow("requires limits and blobs");
  });
  test("limits validation", () => {
    expect(() => parseSystemManifest(manifest({ limits: 5 }))).toThrow("limits must be an object");
    expect(() => parseSystemManifest(manifest({ limits: { ...limits, timeout_ms: -1 } }))).toThrow("positive number");
    expect(() => parseSystemManifest(manifest({ limits: { ...limits, timeout_ms: "x" } }))).toThrow("positive number");
    expect(() => parseSystemManifest(manifest({ limits: { ...limits, max_attempts: 1.5 } }))).toThrow("positive integer");
    expect(() => parseSystemManifest(manifest({ limits: { ...limits, max_attempts: 0 } }))).toThrow("positive integer");
  });
  test("blobs validation", () => {
    expect(() => parseSystemManifest(manifest({ blobs: "x" }))).toThrow("blobs must be an object");
    expect(() => parseSystemManifest(manifest({ blobs: { ...blobs, allowed_mime: [] } }))).toThrow("RFC MIME");
    expect(() => parseSystemManifest(manifest({ blobs: { ...blobs, allowed_mime: ["notmime"] } }))).toThrow("RFC MIME");
    expect(() => parseSystemManifest(manifest({ blobs: { ...blobs, allowed_mime: "text/plain" } }))).toThrow("RFC MIME");
    expect(() => parseSystemManifest(manifest({ blobs: { ...blobs, strict_blob_isolation: "yes" } }))).toThrow("must be boolean");
  });
});

describe("parseRootConfig", () => {
  test("null, minimal, full", () => {
    expect(parseRootConfig(null)).toBeNull();
    expect(parseRootConfig(JSON.stringify({ instance_id: "inst1" }))).toEqual({ instance_id: "inst1" });
    const full = parseRootConfig(
      JSON.stringify({ instance_id: "inst1", mirror: "s3://bucket", endpoint: "https://x.example", profiles: { prod: "inst2" } }),
    );
    expect(full).toEqual({ instance_id: "inst1", mirror: "s3://bucket", endpoint: "https://x.example", profiles: { prod: "inst2" } });
  });
  test("invalid shapes", () => {
    expect(() => parseRootConfig("[1]")).toThrow("must be a JSON object");
    expect(() => parseRootConfig(JSON.stringify({ instance_id: 5 }))).toThrow("instance_id must be a string");
    expect(() => parseRootConfig(JSON.stringify({ instance_id: "i1", profiles: "x" }))).toThrow("profiles must be an object");
    expect(() => parseRootConfig(JSON.stringify({ instance_id: "i1", profiles: { prod: "" } }))).toThrow("non-empty string");
    expect(() => parseRootConfig(JSON.stringify({ instance_id: "i1", profiles: { prod: 5 } }))).toThrow("non-empty string");
    expect(() => parseRootConfig(JSON.stringify({ instance_id: "i1", bogus: 1 }))).toThrow();
  });
});

const cell = (partitionKey?: string): ParsedSignalTarget => ({
  kind: "cell",
  cellId: "orders",
  msgName: "place",
  ...(partitionKey !== undefined ? { partitionKey } : {}),
});
const partitioned: CellConcurrency = { mode: "partitioned", partition_by: "tenant" };
const stateless: CellConcurrency = { mode: "stateless" };
const singleton: CellConcurrency = { mode: "singleton" };

describe("partition resolution policies", () => {
  test("messageOfTarget and safeTargetCellParts fallbacks", () => {
    expect(messageOfTarget("io.res1.getThing")).toBe("getThing");
    expect(messageOfTarget("orders.place")).toBe("place");
    expect(safeTargetCellParts("!!!bad target!!!")).toEqual({ cellType: "", partitionKey: "" });
    expect(safeTargetCellParts("!!!bad target!!!", "fallback")).toEqual({ cellType: "fallback", partitionKey: "" });
    expect(admittedTarget(cell(), "orders.place", "tenant1")).toBe("orders:tenant1.place");
    expect(admittedTarget(cell("k1"), "orders:k1.place", "tenant1")).toBe("orders:k1.place");
  });
  test("admission policy branches", () => {
    expect(resolveTargetPartition({ policy: "admission", parsed: cell(), concurrency: stateless })).toEqual({
      cellId: "orders",
      partitionKey: "",
    });
    expect(resolveTargetPartition({ policy: "admission", parsed: cell(), concurrency: partitioned, payload: { tenant: "t1" } })).toEqual({
      cellId: "orders",
      partitionKey: "t1",
    });
    expect(resolveTargetPartition({ policy: "admission", parsed: cell("explicit") })).toEqual({
      cellId: "orders",
      partitionKey: "explicit",
    });
  });
  test("turn policy partitioned from payload", () => {
    expect(resolveTargetPartition({ policy: "turn", parsed: cell(), concurrency: partitioned, payload: { tenant: "t2" } })).toEqual({
      cellId: "orders",
      partitionKey: "t2",
    });
    expect(resolveTargetPartition({ policy: "turn", parsed: cell(), concurrency: partitioned, payload: {} })).toEqual({
      cellId: "orders",
      partitionKey: "",
    });
  });
  test("dry-run policy branches", () => {
    expect(resolveTargetPartition({ policy: "dry-run", parsed: { kind: "topic", topic: "news" } })).toEqual({
      cellId: "",
      partitionKey: "",
    });
    expect(resolveTargetPartition({ policy: "dry-run", parsed: cell("k9") })).toEqual({ cellId: "orders", partitionKey: "k9" });
    expect(resolveTargetPartition({ policy: "dry-run", parsed: cell(), concurrency: partitioned, payload: { tenant: "t3" } })).toEqual({
      cellId: "orders",
      partitionKey: "t3",
    });
    expect(resolveTargetPartition({ policy: "dry-run", parsed: cell(), concurrency: singleton })).toEqual({
      cellId: "orders",
      partitionKey: "_singleton",
    });
  });
  test("fixture policy branches", () => {
    expect(
      resolveTargetPartition({
        policy: "fixture",
        parsed: cell(),
        concurrency: partitioned,
        payload: { tenant: "tp" },
        state: { tenant: "ts" },
      }),
    ).toEqual({ cellId: "orders", partitionKey: "tp" });
    expect(
      resolveTargetPartition({ policy: "fixture", parsed: cell(), concurrency: partitioned, payload: {}, state: { tenant: "ts" } }),
    ).toEqual({
      cellId: "orders",
      partitionKey: "ts",
    });
    expect(resolveTargetPartition({ policy: "fixture", parsed: cell(), fallbackName: "fb" })).toEqual({
      cellId: "orders",
      partitionKey: "fb",
    });
    expect(resolveTargetPartition({ policy: "fixture", parsed: cell() })).toEqual({ cellId: "orders", partitionKey: null });
    expect(
      resolveTargetPartition({ policy: "fixture", parsed: cell(), concurrency: partitioned, payload: {}, fallbackName: "fb2" }),
    ).toEqual({
      cellId: "orders",
      partitionKey: "fb2",
    });
    expect(resolveTargetPartition({ policy: "fixture", parsed: cell(), concurrency: singleton })).toEqual({
      cellId: "orders",
      partitionKey: "_singleton",
    });
    expect(resolveTargetPartition({ policy: "fixture", parsed: cell(), concurrency: stateless })).toEqual({
      cellId: "orders",
      partitionKey: "_stateless",
    });
  });
  test("fence policy branches", () => {
    expect(resolveTargetPartition({ policy: "fence", parsed: cell("explicit") })).toEqual({ cellId: "orders", partitionKey: "explicit" });
    expect(resolveTargetPartition({ policy: "fence", parsed: cell(), concurrency: partitioned, payload: { tenant: "tf" } })).toEqual({
      cellId: "orders",
      partitionKey: "tf",
    });
    expect(resolveTargetPartition({ policy: "fence", parsed: cell(), concurrency: partitioned, payload: {} })).toEqual({
      cellId: "orders",
      partitionKey: null,
    });
  });
  test("resolveCellPartitionKey direct", () => {
    expect(resolveCellPartitionKey(stateless, null)).toBe("_stateless");
    expect(resolveCellPartitionKey(singleton, null)).toBe("_singleton");
    expect(resolveCellPartitionKey(partitioned, { tenant: "t1" })).toBe("t1");
    expect(resolveCellPartitionKey(partitioned, { tenant: 42 })).toBe("42");
    expect(resolveCellPartitionKey(partitioned, {}, "explicit")).toBe("explicit");
    expect(resolveCellPartitionKey(partitioned, { tenant: "t1" }, "t1")).toBe("t1");
    expect(() => resolveCellPartitionKey(partitioned, {}, "bad key!")).toThrow("invalid partition key");
    expect(() => resolveCellPartitionKey(partitioned, { tenant: "t1" }, "t2")).toThrow("partition_key_mismatch");
    expect(() => resolveCellPartitionKey(partitioned, {})).toThrow("missing partition key");
    expect(() => resolveCellPartitionKey(partitioned, null)).toThrow("missing partition key");
  });
});

describe("ssrf and bind addr", () => {
  test("full ipv6 without compression", () => {
    expect(isBlockedIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isBlockedIp("2606:4700:4700:0:0:0:0:1111")).toBe(false);
    expect(isBlockedIp("1:2:3")).toBe(true);
  });
  test("egress allowlist, credentials, blocked hosts, bad urls", () => {
    expect(assertSafeEgressUrl("https://api.example.com/x", { httpsOnly: true, egressHosts: ["example.com"] }).hostname).toBe(
      "api.example.com",
    );
    expect(assertSafeEgressUrl("https://example.com/x", { httpsOnly: true, egressHosts: ["example.com"] }).hostname).toBe("example.com");
    expect(() => assertSafeEgressUrl("https://evil.com/x", { httpsOnly: true, egressHosts: ["example.com"] })).toThrow("not allowlisted");
    expect(() => assertSafeEgressUrl("https://user:pass@example.com/x", { httpsOnly: true })).toThrow("must not embed credentials");
    expect(() => assertSafeEgressUrl("https://localhost/x", { httpsOnly: true })).toThrow("blocked egress host");
    expect(() => assertSafeEgressUrl("https://foo.local/x", { httpsOnly: true })).toThrow("blocked egress host");
    expect(() => assertSafeEgressUrl("", { httpsOnly: true })).toThrow("invalid egress url characters");
    expect(() => assertSafeEgressUrl("https://exa mple.com", { httpsOnly: true })).toThrow("invalid egress url");
    expect(() => assertSafeEgressUrl("not a url", { httpsOnly: true })).toThrow("invalid egress url");
    expect(() => assertSafeEgressUrl("://missing", { httpsOnly: false })).toThrow("invalid egress url");
  });
  test("bind addr query/fragment rejected", () => {
    expect(() => parseBindAddr("http://127.0.0.1:8080/?x=1")).toThrow("query or fragment");
    expect(() => parseBindAddr("http://127.0.0.1:8080/#frag")).toThrow("query or fragment");
    expect(parseBindAddr("127.0.0.1:8080").port).toBe(8080);
  });
});
