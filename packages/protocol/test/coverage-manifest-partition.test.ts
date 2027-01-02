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
  resolvePartition,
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
const manifest = (over: Record<string, unknown> = {}) => JSON.stringify({ capcli_version: "1.0.0", limits, blobs, ...over });

describe("parseSystemManifest error paths", () => {
  test("valid and null defaults", () => {
    expect(parseSystemManifest(manifest()).capcli_version).toBe("1.0.0");
    expect(parseSystemManifest(null).capcli_version).toBe("1.0.0");
  });
  test("size, shape, version, missing sections", () => {
    expect(() => parseSystemManifest("")).toThrow("must be 1..");
    expect(() => parseSystemManifest("[1]")).toThrow("must be a JSON object");
    expect(() => parseSystemManifest(manifest({ capcli_version: "" }))).toThrow("non-empty string");
    expect(() => parseSystemManifest(manifest({ capcli_version: 5 }))).toThrow("non-empty string");
    expect(() => parseSystemManifest(JSON.stringify({ capcli_version: "1.0.0" }))).toThrow("requires limits and blobs");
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

const cell = (partition_key?: string): ParsedSignalTarget => ({
  kind: "cell",
  cell_id: "orders",
  msg_name: "place",
  ...(partition_key !== undefined ? { partition_key } : {}),
});
const partitioned: CellConcurrency = { mode: "partitioned", partition_by: "tenant" };
const stateless: CellConcurrency = { mode: "stateless" };
const singleton: CellConcurrency = { mode: "singleton" };

describe("partition resolution policies", () => {
  test("messageOfTarget and safeTargetCellParts fallbacks", () => {
    expect(messageOfTarget("io.res1.getThing")).toBe("getThing");
    expect(messageOfTarget("orders.place")).toBe("place");
    expect(safeTargetCellParts("!!!bad target!!!")).toEqual({ cell_type: "", partition_key: "" });
    expect(safeTargetCellParts("!!!bad target!!!", "fallback")).toEqual({ cell_type: "fallback", partition_key: "" });
    expect(admittedTarget(cell(), "orders.place", "tenant1")).toBe("orders:tenant1.place");
    expect(admittedTarget(cell("k1"), "orders:k1.place", "tenant1")).toBe("orders:k1.place");
  });
  test("admission policy branches", () => {
    expect(resolvePartition({ parsed: cell(), concurrency: stateless }, "admission")).toEqual({
      cell_id: "orders",
      partition_key: "",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: { tenant: "t1" } }, "admission")).toEqual({
      cell_id: "orders",
      partition_key: "t1",
    });
    expect(resolvePartition({ parsed: cell("explicit") }, "admission")).toEqual({
      cell_id: "orders",
      partition_key: "explicit",
    });
  });
  test("turn policy partitioned from payload", () => {
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: { tenant: "t2" } }, "turn")).toEqual({
      cell_id: "orders",
      partition_key: "t2",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: {} }, "turn")).toEqual({
      cell_id: "orders",
      partition_key: "",
    });
  });
  test("dry-run policy branches", () => {
    expect(resolvePartition({ parsed: { kind: "topic", topic: "news" } }, "dry_run")).toEqual({
      cell_id: "",
      partition_key: "",
    });
    expect(resolvePartition({ parsed: cell("k9") }, "dry_run")).toEqual({ cell_id: "orders", partition_key: "k9" });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: { tenant: "t3" } }, "dry_run")).toEqual({
      cell_id: "orders",
      partition_key: "t3",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: singleton }, "dry_run")).toEqual({
      cell_id: "orders",
      partition_key: "_singleton",
    });
  });
  test("fixture policy branches", () => {
    expect(
      resolvePartition(
        {
          parsed: cell(),
          concurrency: partitioned,
          payload: { tenant: "tp" },
          state: { tenant: "ts" },
        },
        "fixture",
      ),
    ).toEqual({ cell_id: "orders", partition_key: "tp" });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: {}, state: { tenant: "ts" } }, "fixture")).toEqual({
      cell_id: "orders",
      partition_key: "ts",
    });
    expect(resolvePartition({ parsed: cell(), fallback_name: "fb" }, "fixture")).toEqual({
      cell_id: "orders",
      partition_key: "fb",
    });
    expect(resolvePartition({ parsed: cell() }, "fixture")).toEqual({ cell_id: "orders", partition_key: null });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: {}, fallback_name: "fb2" }, "fixture")).toEqual({
      cell_id: "orders",
      partition_key: "fb2",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: singleton }, "fixture")).toEqual({
      cell_id: "orders",
      partition_key: "_singleton",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: stateless }, "fixture")).toEqual({
      cell_id: "orders",
      partition_key: "_stateless",
    });
  });
  test("fence policy branches", () => {
    expect(resolvePartition({ parsed: cell("explicit") }, "fence")).toEqual({ cell_id: "orders", partition_key: "explicit" });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: { tenant: "tf" } }, "fence")).toEqual({
      cell_id: "orders",
      partition_key: "tf",
    });
    expect(resolvePartition({ parsed: cell(), concurrency: partitioned, payload: {} }, "fence")).toEqual({
      cell_id: "orders",
      partition_key: null,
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
    expect(assertSafeEgressUrl("https://api.example.com/x", { https_only: true, egress_hosts: ["example.com"] }).hostname).toBe(
      "api.example.com",
    );
    expect(assertSafeEgressUrl("https://example.com/x", { https_only: true, egress_hosts: ["example.com"] }).hostname).toBe("example.com");
    expect(() => assertSafeEgressUrl("https://evil.com/x", { https_only: true, egress_hosts: ["example.com"] })).toThrow("not allowlisted");
    expect(() => assertSafeEgressUrl("https://user:pass@example.com/x", { https_only: true })).toThrow("must not embed credentials");
    expect(() => assertSafeEgressUrl("https://localhost/x", { https_only: true })).toThrow("blocked egress host");
    expect(() => assertSafeEgressUrl("https://foo.local/x", { https_only: true })).toThrow("blocked egress host");
    expect(() => assertSafeEgressUrl("", { https_only: true })).toThrow("invalid egress url characters");
    expect(() => assertSafeEgressUrl("https://exa mple.com", { https_only: true })).toThrow("invalid egress url");
    expect(() => assertSafeEgressUrl("not a url", { https_only: true })).toThrow("invalid egress url");
    expect(() => assertSafeEgressUrl("://missing", { https_only: false })).toThrow("invalid egress url");
  });
  test("bind addr query/fragment rejected", () => {
    expect(() => parseBindAddr("http://127.0.0.1:8080/?x=1")).toThrow("query or fragment");
    expect(() => parseBindAddr("http://127.0.0.1:8080/#frag")).toThrow("query or fragment");
    expect(parseBindAddr("127.0.0.1:8080").port).toBe(8080);
  });
});
