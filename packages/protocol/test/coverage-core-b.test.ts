import { describe, expect, test } from "bun:test";
import {
  assertBundleSha64,
  assertJcsObject,
  assertJsonText,
  assertManifestHashesCore,
  assertVaultRef,
  buildDivergenceConflict,
  buildTransportOkResult,
  formatJsonHttpError,
  hostHeaderOk,
  mapWaitFailure,
  optBoolField,
  optEnum,
  optNum,
  optPlainObj,
  parseManifestAnchorCore,
  parseRawHttpRequest,
  readSqlString,
  reqPosInt,
  reqStrArr,
  reqStrField,
  rewriteSqlParams,
  skipCommentSql,
  sqlParamNames,
  stripSqlLiteralsAndComments,
  unwrapOptional,
  unwrapSchemaTracked,
  utf8Bytes,
  validateResourceSpec,
} from "../src/index.js";
import type { ResourceSpec, SchemaNode, VerbResult, WaitOutcome } from "../src/index.js";

describe("decode helpers", () => {
  test("optNum/reqPosInt/optEnum/optPlainObj/assertJcsObject", () => {
    expect(optNum({}, "n")).toBeUndefined();
    expect(optNum({ n: 2.5 }, "n")).toBe(2.5);
    expect(() => optNum({ n: "x" }, "n")).toThrow();
    expect(reqPosInt({ n: 3 }, "n")).toBe(3);
    expect(() => reqPosInt({ n: 0 }, "n")).toThrow("positive integer");
    expect(() => reqPosInt({ n: 1.5 }, "n")).toThrow("positive integer");
    expect(optEnum({}, "m", ["a", "b"] as const)).toBeUndefined();
    expect(optEnum({ m: "b" }, "m", ["a", "b"] as const)).toBe("b");
    expect(() => optEnum({ m: "z" }, "m", ["a", "b"] as const)).toThrow();
    expect(optPlainObj({}, "o")).toBeUndefined();
    expect(optPlainObj({ o: { x: 1 } }, "o")).toEqual({ x: 1 });
    expect(assertJcsObject({ a: 1 })).toEqual({ a: 1 });
    expect(() => assertJcsObject([1])).toThrow("expected JCS object");
    expect(() => assertJcsObject(null)).toThrow("expected JCS object");
  });
  test("reqStrArr/reqStrField/optBoolField/assertJsonText failures", () => {
    expect(reqStrArr({ a: ["x"] }, "a")).toEqual(["x"]);
    expect(() => reqStrArr({ a: [1] }, "a")).toThrow("string array");
    expect(() => reqStrArr({ a: "x" }, "a")).toThrow("string array");
    expect(() => reqStrField({ s: "" }, "s", "label", { nonEmpty: true })).toThrow("non-empty string");
    expect(() => reqStrField({ s: 5 }, "s", "label", { article: false })).toThrow("must be string");
    expect(optBoolField({}, "b", "label")).toBeUndefined();
    expect(optBoolField({ b: true }, "b", "label")).toBe(true);
    expect(() => assertJsonText('{"a":1}')).not.toThrow();
    expect(() => assertJsonText("{bad")).toThrow();
  });
});

describe("errors projections", () => {
  test("buildDivergenceConflict with and without token/divergence", () => {
    const withToken = buildDivergenceConflict("E_CAS_DRIFT", "state drifted", "diff line", "tok123", "trace1");
    expect(withToken.outcome).toBe("CONFLICT");
    expect(withToken.error?.hint).toContain("--if-state tok123");
    expect(withToken.error?.retryable).toBe(true);
    expect(withToken.frame?.text).toContain("diff line");
    const bare = buildDivergenceConflict("E_CONTRACT_VIOLATION", "bad", "", null, "trace2");
    expect(bare.error?.hint).toBe("bad");
    expect(bare.error?.retryable).toBe(false);
    expect(bare.frame?.text).toStartWith("! err=");
  });
  test("buildTransportOkResult failure, snapshot and syncFrame paths", () => {
    const failure: VerbResult = {
      verb: "emit",
      stateModified: false,
      data: { a: 1 },
      nextCommand: "capcli inspect x",
      ok: false,
      failure: { code: "E_STALE_FENCE", exitCode: 4, remedy: "stale", nextCommand: "capcli inspect x" },
    };
    const failed = buildTransportOkResult(failure, "rendered", "tr1");
    expect(failed.outcome).toBe("CONFLICT");
    expect(failed.frame?.text).toContain("rendered");
    expect(failed.frame?.text).toContain("stale");
    const failedBare = buildTransportOkResult(failure, "");
    expect(failedBare.frame?.text).toStartWith("! err=");
    expect(failedBare.error?.trace_id).toBe("");
    const ok: VerbResult = { verb: "status", stateModified: false, data: { b: 2 }, nextCommand: "", ok: true };
    const okResult = buildTransportOkResult(ok, "hello");
    expect(okResult.outcome).toBe("OK");
    expect(okResult.frame?.text).toBe("hello");
    const framed: VerbResult = {
      ...ok,
      syncFrame: { kind: "snapshot", token: "t", text: "framed", json: "{}" },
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
    expect(deadResult.failure?.nextCommand).toContain("--replay-dlq sig1");
    const rejected: WaitOutcome = {
      status: "rejected",
      failures: [{ signal_id: "sig9", target: "cell1.msg", signal_status: "rejected", attempts: 0, error_code: "E_NOPE" }],
    };
    const rejResult = mapWaitFailure(rejected, "sig0", "corr2");
    expect(rejResult.error_code).toBe("E_CONTRACT_VIOLATION");
    expect(rejResult.failure?.remedy).toContain("signal rejected");
    expect(rejResult.failure?.nextCommand).toBe("capcli inspect corr2");
    const empty: WaitOutcome = { status: "dead_lettered", failures: [] };
    const emptyResult = mapWaitFailure(empty, "sigFallback", "corr3");
    expect(emptyResult.failure?.remedy).toContain("sigFallback");
    expect(emptyResult.reason).toBeUndefined();
  });
});

describe("http policy raw parsing", () => {
  const raw = (text: string) => parseRawHttpRequest(utf8Bytes(text), 1024);
  test("hostHeaderOk bind variants and bad host", () => {
    expect(hostHeaderOk("example.com:8080", "0.0.0.0", 8080)).toBe(true);
    expect(hostHeaderOk("example.com:8080", "::", 8080)).toBe(true);
    expect(hostHeaderOk("example.com", "example.com", 80)).toBe(true);
    expect(hostHeaderOk("other.com", "example.com", 80)).toBe(false);
    expect(hostHeaderOk("[::1]:99999", "127.0.0.1", 80)).toBe(false);
    expect(hostHeaderOk("bad host!", "127.0.0.1", 80)).toBe(false);
  });
  test("duplicate singleton headers rejected", () => {
    const dupHost = raw("GET / HTTP/1.1\r\nhost: a\r\nhost: b\r\n\r\n");
    expect(dupHost).toEqual({ kind: "error", status: 403, message: "host header rejected" });
    const dupCl = raw("POST / HTTP/1.1\r\nhost: a\r\ncontent-length: 0\r\ncontent-length: 0\r\n\r\n");
    expect(dupCl.kind).toBe("error");
    if (dupCl.kind === "error") expect(dupCl.message).toContain("duplicate content-length");
  });
  test("malformed utf8 headers rejected", () => {
    const head = utf8Bytes("GET / HTTP/1.1\r\nhost: a\r\nx-bad: ");
    const bytes = new Uint8Array([...head, 0xff, 0xfe, 13, 10, 13, 10]);
    expect(parseRawHttpRequest(bytes, 10)).toEqual({ kind: "error", status: 400, message: "malformed headers" });
  });
  test("chunked trailers, incomplete trailer, TE conflicts", () => {
    const trailer = raw("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nx-trailer: v\r\n\r\n");
    expect(trailer.kind).toBe("request");
    if (trailer.kind === "request") expect(new TextDecoder().decode(trailer.request.body)).toBe("abc");
    const incompleteTrailer = raw("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\n0\r\nx-trailer: v");
    expect(incompleteTrailer.kind).toBe("incomplete");
    const both = raw("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\ncontent-length: 3\r\n\r\nabc");
    expect(both).toEqual({ kind: "error", status: 400, message: "content-length with transfer-encoding rejected" });
    const unsupported = raw("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: gzip\r\n\r\n");
    expect(unsupported).toEqual({ kind: "error", status: 400, message: "unsupported transfer-encoding" });
    const noCrlfChunk = raw("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\n3");
    expect(noCrlfChunk.kind).toBe("incomplete");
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
  test("assertBundleSha64 and assertVaultRef failures", () => {
    expect(assertBundleSha64("a".repeat(64))).toBe("a".repeat(64));
    expect(() => assertBundleSha64("abc")).toThrow("bundle sha256");
    expect(() => assertBundleSha64("A".repeat(64), "engine")).toThrow("bundle sha256");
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
    expect(() => parseManifestAnchorCore(good, { label: "pkg", expectedVersion: "2" })).toThrow("!= expected 2");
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
    // Both scope selectors set is outside the WebhookSpec union; feed it as
    // parsed JSON, the shape a manifest file could contain.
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
  test("sql comments, unterminated literal, params", () => {
    expect(readSqlString("'abc", 0).terminated).toBe(false);
    expect(readSqlString("'a''b' x", 0)).toEqual({ value: "a'b", next: 6, terminated: true });
    expect(skipCommentSql("-- hello\nselect", 0)).toBe(8);
    expect(skipCommentSql("-- hello", 0)).toBe(8);
    expect(skipCommentSql("/* hi */select", 0)).toBe(8);
    expect(skipCommentSql("/* hi", 0)).toBe(5);
    expect(skipCommentSql("select", 0)).toBeNull();
    const sql = "select * from t where a = :Alpha and b = ':beta' -- :gamma\nand c = :delta /* :eps */ and d = :ALPHA";
    expect(sqlParamNames(sql)).toEqual(["alpha", "delta"]);
    expect(rewriteSqlParams(sql, (name) => `$${name}`)).toContain("$alpha");
    expect(rewriteSqlParams(sql, (name) => `$${name}`)).toContain("':beta'");
    expect(stripSqlLiteralsAndComments("select ':x' -- note\n, /* c */ 1")).not.toContain(":x");
  });
});
