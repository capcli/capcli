import { describe, expect, test } from "bun:test";
import {
  assertHttpBindPolicy,
  assertJcsObject,
  assertJsonText,
  assertManifestHashesCore,
  assertSha256Hex,
  assertVaultRef,
  buildDivergenceConflict,
  buildTransportOkResult,
  decodeStruct,
  formatJsonHttpError,
  hostHeaderOk,
  httpRequireBearer,
  mapWaitFailure,
  parseManifestAnchorCore,
  rewriteSqlParams,
  stripSqlLiteralsAndComments,
  unwrapOptional,
  unwrapSchemaTracked,
  validateResourceSpec,
} from "../src/index.js";
import type { ResourceSpec, SchemaNode, VerbResult, WaitOutcome } from "../src/index.js";

describe("decode helpers", () => {
  test("decodeStruct number/int/enum/object/assertJcsObject", () => {
    expect(decodeStruct({}, { n: { kind: "number", optional: true } }, { label: "x" }).n).toBeUndefined();
    expect(decodeStruct({ n: 2.5 }, { n: { kind: "number", optional: true } }, { label: "x" }).n).toBe(2.5);
    expect(() => decodeStruct({ n: "x" }, { n: { kind: "number", optional: true } }, { label: "x" })).toThrow();
    expect(decodeStruct({ n: 3 }, { n: { kind: "int", min: 1 } }, { label: "x" }).n).toBe(3);
    expect(() => decodeStruct({ n: 0 }, { n: { kind: "int", min: 1 } }, { label: "x" })).toThrow("integer >= 1");
    expect(() => decodeStruct({ n: 1.5 }, { n: { kind: "int", min: 1 } }, { label: "x" })).toThrow("must be an integer");
    expect(decodeStruct({}, { m: { kind: "enum", optional: true, values: ["a", "b"] as const } }, { label: "x" }).m).toBeUndefined();
    expect(decodeStruct({ m: "b" }, { m: { kind: "enum", optional: true, values: ["a", "b"] as const } }, { label: "x" }).m).toBe("b");
    expect(() => decodeStruct({ m: "z" }, { m: { kind: "enum", optional: true, values: ["a", "b"] as const } }, { label: "x" })).toThrow();
    expect(decodeStruct({}, { o: { kind: "object", optional: true } }, { label: "x" }).o).toBeUndefined();
    expect(decodeStruct({ o: { x: 1 } }, { o: { kind: "object", optional: true } }, { label: "x" }).o).toEqual({ x: 1 });
    expect(assertJcsObject({ a: 1 })).toEqual({ a: 1 });
    expect(() => assertJcsObject([1])).toThrow("expected JCS object");
    expect(() => assertJcsObject(null)).toThrow("expected JCS object");
  });
  test("decodeStruct string array/non-empty/boolean/assertJsonText failures", () => {
    const spec = { a: { kind: "array", items: { kind: "string" } } } as const;
    expect(decodeStruct({ a: ["x"] }, spec, { label: "x" }).a).toEqual(["x"]);
    expect(() => decodeStruct({ a: [1] }, spec, { label: "x" })).toThrow("must be a string");
    expect(() => decodeStruct({ a: "x" }, spec, { label: "x" })).toThrow("must be an array");
    expect(() => decodeStruct({ s: "" }, { s: { kind: "string", non_empty: true, label: "label" } }, { label: "x" })).toThrow(
      "label must be a non-empty string",
    );
    expect(() => decodeStruct({ s: 5 }, { s: { kind: "string", optional: true, label: "label" } }, { label: "x" })).toThrow(
      "label must be a string",
    );
    expect(decodeStruct({}, { b: { kind: "boolean", optional: true, label: "label" } }, { label: "x" }).b).toBeUndefined();
    expect(decodeStruct({ b: true }, { b: { kind: "boolean", optional: true, label: "label" } }, { label: "x" }).b).toBe(true);
    expect(() => assertJsonText('{"a":1}')).not.toThrow();
    expect(() => assertJsonText("{bad")).toThrow();
  });
});

describe("errors projections", () => {
  test("buildDivergenceConflict with and without token/divergence", () => {
    const withToken = buildDivergenceConflict("E_CAS_DRIFT", "state drifted", "diff line", "tok123", "trace1");
    expect(withToken.outcome).toBe("CONFLICT");
    expect(withToken.error?.message).toContain("--if-state tok123");
    expect(withToken.error?.retryable).toBe(true);
    expect(withToken.frame?.text).toContain("diff line");
    const bare = buildDivergenceConflict("E_CONTRACT_VIOLATION", "bad", "", null, "trace2");
    expect(bare.error?.message).toBe("bad");
    expect(bare.error?.retryable).toBe(false);
    expect(bare.frame?.text).toStartWith("! err=");
  });
  test("buildTransportOkResult failure, snapshot and sync_frame paths", () => {
    const failure: VerbResult = {
      verb: "emit",
      state_modified: false,
      data: { a: 1 },
      next_command: "capcli inspect x",
      ok: false,
      failure: { code: "E_STALE_FENCE", exit_code: 4, remedy: "stale", next_command: "capcli inspect x" },
    };
    const failed = buildTransportOkResult(failure, "rendered", "tr1");
    expect(failed.outcome).toBe("CONFLICT");
    expect(failed.frame?.text).toContain("rendered");
    expect(failed.frame?.text).toContain("stale");
    const failedBare = buildTransportOkResult(failure, "");
    expect(failedBare.frame?.text).toStartWith("! err=");
    expect(failedBare.error?.trace_id).toBe("");
    const ok: VerbResult = { verb: "status", state_modified: false, data: { b: 2 }, next_command: "", ok: true };
    const okResult = buildTransportOkResult(ok, "hello");
    expect(okResult.outcome).toBe("OK");
    expect(okResult.frame?.text).toBe("hello");
    const framed: VerbResult = {
      ...ok,
      sync_frame: { kind: "snapshot", token: "t", text: "framed", json: "{}" },
    };
    expect(buildTransportOkResult(framed, "ignored").frame?.text).toBe("framed");
  });
  test("mapWaitFailure terminal variants", () => {
    const dead: WaitOutcome = {
      status: "dead_lettered",
      failures: [
        { signal_id: "sig1", target: "cell1.msg", signal_status: "dead", attempts: 3, error_code: "E_WORKER_CRASH", reason: "boom" },
        { signal_id: "sig2", target: "cell1.msg", signal_status: "dead", attempts: 1, reason: "bang" },
      ],
    };
    const deadResult = mapWaitFailure(dead, "sig0", "corr1");
    expect(deadResult.error_code).toBe("E_WORKER_CRASH");
    expect(deadResult.reason).toBe("boom");
    expect(deadResult.failure?.remedy).toContain("2 failed signals");
    expect(deadResult.failure?.next_command).toContain("--replay-dlq sig1");
    const rejected: WaitOutcome = {
      status: "rejected",
      failures: [{ signal_id: "sig9", target: "cell1.msg", signal_status: "rejected", attempts: 0, error_code: "E_NOPE" }],
    };
    const rejResult = mapWaitFailure(rejected, "sig0", "corr2");
    expect(rejResult.error_code).toBe("E_CONTRACT_VIOLATION");
    expect(rejResult.failure?.remedy).toContain("signal rejected");
    expect(rejResult.failure?.next_command).toBe("capcli inspect corr2");
    const empty: WaitOutcome = { status: "dead_lettered", failures: [] };
    const emptyResult = mapWaitFailure(empty, "sigFallback", "corr3");
    expect(emptyResult.failure?.remedy).toContain("sigFallback");
    expect(emptyResult.reason).toBeUndefined();
  });
});

describe("http policy helpers", () => {
  test("hostHeaderOk bind variants and bad host", () => {
    expect(hostHeaderOk("example.com:8080", "0.0.0.0", 8080)).toBe(true);
    expect(hostHeaderOk("example.com:8080", "::", 8080)).toBe(true);
    expect(hostHeaderOk("example.com", "example.com", 80)).toBe(true);
    expect(hostHeaderOk("other.com", "example.com", 80)).toBe(false);
    expect(hostHeaderOk("[::1]:99999", "127.0.0.1", 80)).toBe(false);
    expect(hostHeaderOk("bad host!", "127.0.0.1", 80)).toBe(false);
    expect(hostHeaderOk(undefined, "127.0.0.1", 80)).toBe(false);
    expect(hostHeaderOk("127.0.0.1:80", "127.0.0.1", 80)).toBe(true);
    expect(hostHeaderOk("127.0.0.1:81", "127.0.0.1", 80)).toBe(false);
    expect(hostHeaderOk("example.com", "127.0.0.1", 80)).toBe(false);
  });
  test("assertHttpBindPolicy and httpRequireBearer", () => {
    const base = { https_message: "https needs tls", plaintext_message: "plaintext non-loopback" };
    expect(() => assertHttpBindPolicy({ ...base, hostname: "127.0.0.1", tls_present: false })).not.toThrow();
    expect(() => assertHttpBindPolicy({ ...base, hostname: "example.com", tls_present: true })).not.toThrow();
    expect(() =>
      assertHttpBindPolicy({ ...base, hostname: "example.com", tls_present: false, allow_plaintext_non_loopback: true }),
    ).not.toThrow();
    expect(() => assertHttpBindPolicy({ ...base, hostname: "example.com", tls_present: false })).toThrow("plaintext non-loopback");
    expect(() => assertHttpBindPolicy({ ...base, hostname: "127.0.0.1", https: true, tls_present: false })).toThrow("https needs tls");
    expect(httpRequireBearer("127.0.0.1", false)).toBe(false);
    expect(httpRequireBearer("127.0.0.1", true)).toBe(true);
    expect(httpRequireBearer("example.com", false)).toBe(true);
  });
  test("formatJsonHttpError 401 and extra headers", () => {
    const unauth = formatJsonHttpError(401, "nope");
    expect(unauth.headers?.["www-authenticate"]).toBe("Bearer");
    expect(unauth.body).toBe('{"error":"nope"}');
    const other = formatJsonHttpError(500, "boom", { "x-req": "1" });
    expect(other.headers?.["www-authenticate"]).toBeUndefined();
    expect(other.headers?.["x-req"]).toBe("1");
  });
});

describe("ids and manifest anchor", () => {
  test("assertSha256Hex and assertVaultRef failures", () => {
    expect(assertSha256Hex("a".repeat(64))).toBe("a".repeat(64));
    expect(() => assertSha256Hex("abc")).toThrow("sha256");
    expect(() => assertSha256Hex("A".repeat(64))).toThrow("sha256");
    expect(assertVaultRef("vault://secret")).toBe("vault://secret");
    expect(() => assertVaultRef("vault://")).toThrow("invalid vault_ref");
    expect(() => assertVaultRef("plain")).toThrow("invalid vault_ref");
  });
  test("manifest anchor corrupt/version/entry/hash paths", () => {
    const sha = "b".repeat(64);
    const good = JSON.stringify({ version: "1", files: { "a.txt": sha } });
    expect(parseManifestAnchorCore(good, { label: "pkg" }).version).toBe("1");
    expect(() => parseManifestAnchorCore("{nope", { label: "pkg" })).toThrow("manifest.json is corrupt");
    expect(() => parseManifestAnchorCore(JSON.stringify({ files: { "a.txt": sha } }), { label: "pkg" })).toThrow("missing version");
    expect(() => parseManifestAnchorCore(JSON.stringify({ version: null, files: { "a.txt": sha } }), { label: "pkg" })).toThrow(
      "missing version",
    );
    expect(() => parseManifestAnchorCore(good, { label: "pkg", expected_version: "2" })).toThrow("!= expected 2");
    expect(() => parseManifestAnchorCore(JSON.stringify({ version: 1, files: { "a.txt": "short" } }), { label: "pkg" })).toThrow(
      "corrupt entry",
    );
    expect(() => parseManifestAnchorCore(JSON.stringify({ version: 1, files: { "../evil": sha } }), { label: "pkg" })).toThrow(
      "corrupt entry",
    );
    const manifest = parseManifestAnchorCore(good, { label: "pkg" });
    expect(() => assertManifestHashesCore(manifest, { "a.txt": sha })).not.toThrow();
    expect(() => assertManifestHashesCore(manifest, { "b.txt": sha })).toThrow("files differ");
    expect(() => assertManifestHashesCore(manifest, { "a.txt": "c".repeat(64) })).toThrow("sha256 mismatch");
  });
});

const prim = (primitive: "string" | "number"): SchemaNode => ({ kind: "primitive", primitive, meta: {} });
const baseResource = (): ResourceSpec => ({
  id: "res1",
  http: {
    base_url_ref: "endpoint://api",
    auth: { type: "bearer", vault_ref: "vault://token" },
    rate_limit: { calls_per_min: 10, calls_per_month: 100 },
  },
  operations: {
    getThing: { method: "GET", path: "/things", delivery: "at_most_once", req: prim("string"), res: prim("string") },
  },
  vault_refs: ["vault://token"],
});

describe("validateResourceSpec error paths", () => {
  test("rate limits, idempotent POST, op count", () => {
    expect(() => validateResourceSpec(baseResource())).not.toThrow();
    const badMin = baseResource();
    expect(() =>
      validateResourceSpec({ ...badMin, http: { ...badMin.http, rate_limit: { calls_per_min: 0, calls_per_month: 10 } } }),
    ).toThrow("calls_per_min");
    expect(() =>
      validateResourceSpec({ ...badMin, http: { ...badMin.http, rate_limit: { calls_per_min: 10, calls_per_month: 0 } } }),
    ).toThrow("calls_per_month");
    const post = baseResource();
    expect(() =>
      validateResourceSpec({
        ...post,
        operations: { create: { method: "POST", path: "/things", delivery: "idempotent", req: prim("string"), res: prim("string") } },
      }),
    ).toThrow("requires idempotency_header");
    const many: Record<string, ResourceSpec["operations"][string]> = {};
    for (let i = 0; i < 21; i++) {
      many[`op${i}`] = { method: "GET", path: `/t${i}`, delivery: "at_most_once", req: prim("string"), res: prim("string") };
    }
    expect(() => validateResourceSpec({ ...baseResource(), operations: many })).toThrow("exceeds 20 operations");
  });
  test("webhook scope validation", () => {
    const hook = {
      signature_header: "x-sig",
      scheme: "hmac_sha256" as const,
      vault_ref: "vault://hook" as const,
      tolerance_seconds: 300,
      target: "cell1.hook",
    };
    expect(() =>
      validateResourceSpec({
        ...baseResource(),
        vault_refs: ["vault://token", "vault://hook"],
        webhook: { ...hook, scope_key: "tenant1" },
      }),
    ).not.toThrow();
    const bothScopes: ResourceSpec["webhook"] = JSON.parse(JSON.stringify({ ...hook, scope_key: "t", scope_key_from: "body.tenant" }));
    expect(() => validateResourceSpec({ ...baseResource(), webhook: bothScopes })).toThrow("exactly one of scope_key");
    expect(() =>
      validateResourceSpec({ ...baseResource(), vault_refs: ["vault://token", "vault://hook"], webhook: { ...hook, scope_key: "" } }),
    ).toThrow("scope_key must be non-empty");
    expect(() =>
      validateResourceSpec({ ...baseResource(), vault_refs: ["vault://token", "vault://hook"], webhook: { ...hook, scope_key: "*" } }),
    ).toThrow("cannot be wildcard");
    expect(() =>
      validateResourceSpec({
        ...baseResource(),
        vault_refs: ["vault://token", "vault://hook"],
        webhook: { ...hook, scope_key: "t", partition_key_from: "" },
      }),
    ).toThrow("partition_key_from must be non-empty");
  });
});

describe("schema traverse and sql scan", () => {
  test("unwrapOptional and tracked nullable wrapping", () => {
    const inner = prim("string");
    expect(unwrapOptional({ kind: "optional", inner: { kind: "optional", inner, meta: {} }, meta: {} })).toBe(inner);
    expect(unwrapOptional(inner)).toBe(inner);
    const tracked = unwrapSchemaTracked({ kind: "nullable", inner: { kind: "optional", inner, meta: {} }, meta: {} });
    expect(tracked.node).toBe(inner);
    expect(tracked.wrapped).toBe(true);
  });
  test("sql param rewrite skips literals and comments", () => {
    const sql = "select * from t where a = :Alpha and b = ':beta' -- :gamma\nand c = :delta /* :eps */ and d = :ALPHA";
    const names: string[] = [];
    const rewritten = rewriteSqlParams(sql, (name) => {
      names.push(name);
      return `$${name}`;
    });
    expect(names).toEqual(["alpha", "delta", "alpha"]);
    expect(rewritten).toContain("':beta'");
    expect(rewritten).toContain("-- :gamma");
    expect(rewritten).not.toContain("$gamma");
    expect(rewritten).not.toContain("$eps");
    expect(stripSqlLiteralsAndComments("select ':x' -- note\n, /* c */ 1")).not.toContain(":x");
    expect(rewriteSqlParams("select 'a''b', :P", (name) => `$${name}`)).toBe("select 'a''b', $p");
  });
});
