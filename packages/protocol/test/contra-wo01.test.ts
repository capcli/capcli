import { describe, expect, test } from "bun:test";
import {
  IPC_METHODS,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
  type OutboxCompleteRequest,
  decodeIpcRequest,
  decodeIpcRequestFrame,
  decodeIpcResponse,
  dirOfPath,
  joinPosix,
  normPosix,
  relativePosix,
  resolveEmitPositionals,
} from "../src/index.js";

describe("pure posix path helpers", () => {
  test("normPosix edges", () => {
    expect(normPosix("a\\b\\c.txt")).toBe("a/b/c.txt");
    expect(normPosix("./a/b")).toBe("a/b");
    expect(normPosix("././a")).toBe("./a");
    expect(normPosix("")).toBe("");
    expect(normPosix("/a//b")).toBe("/a//b");
    expect(normPosix("a/./b/../c")).toBe("a/./b/../c");
  });
  test("dirOfPath and joinPosix edges", () => {
    expect(dirOfPath("/a/b/c.txt")).toBe("/a/b");
    expect(dirOfPath("a\\b\\c.txt")).toBe("a\\b");
    expect(dirOfPath("c.txt")).toBe("");
    expect(dirOfPath("/c.txt")).toBe("");
    expect(joinPosix("a/b", "../c/./d")).toBe("a/c/d");
    expect(joinPosix("", "x")).toBe("x");
    expect(joinPosix("a", "../../b")).toBe("b");
    expect(joinPosix("/a", "b")).toBe("a/b");
    expect(joinPosix("a\\b", "c\\d")).toBe("a/b/c/d");
    expect(joinPosix("", "")).toBe("");
  });
  test("relativePosix edges", () => {
    expect(relativePosix("/a/b", "/a/b/c.txt")).toBe("./c.txt");
    expect(relativePosix("/a/b", "/a/b")).toBe("");
    expect(relativePosix("/a/b", "/a/other.txt")).toBe("../other.txt");
    expect(relativePosix("/a/b/c", "/x/y")).toBe("../../../x/y");
    expect(relativePosix("/", "/a")).toBe("./a");
    expect(relativePosix("/a/./b", "/a/b/../c.txt")).toBe("../c.txt");
    expect(relativePosix("a/b", "a/c.txt")).toBe("../c.txt");
    expect(relativePosix("a", "a/b.txt")).toBe("./b.txt");
    expect(relativePosix("C:\\a\\b", "C:\\a\\c.txt")).toBe("../c.txt");
    expect(relativePosix("c:/a", "C:/a/b.txt")).toBe("./b.txt");
    expect(relativePosix("C:\\a", "D:\\b.txt")).toBe("D:/b.txt");
    expect(relativePosix("\\\\srv\\share\\a", "\\\\srv\\share\\b.txt")).toBe("../b.txt");
    expect(relativePosix("/a/b/", "/a/b")).toBe("");
  });
});

const UP_HEALTH = {
  status: "up",
  ok: true,
  high_water_commit_seq: 3,
  lag_commit_seq: 0,
  quarantined_count: 0,
  degraded: false,
  rebuilding: false,
} as const;

const ROW_ENTRY = {
  kind: "row",
  commit_seq: 1,
  seq: 1,
  state_epoch: 1,
  schema_ver: 1,
  cell_type: "cell1",
  partition_key: "p1",
  scope_key: "s1",
  taint: "clean",
  deleted_at: null,
  ctx_ts: 10,
  post_state: { a: 1 },
} as const;

const FIXTURES = {
  "log.snapshot": {
    request: { mode: "state", limit: 10, cell_types: ["cell1"], meta_tags: { role: "node" }, max_taint: "clean" },
    response: { entries: [ROW_ENTRY], snapshot_commit_seq: 1, bundle_sha: null, has_more: false, next_cursor: null },
  },
  "log.tail": {
    request: { mode: "history", after_seq: 0, limit: 5, outcomes: ["committed", "dlq"] },
    response: {
      entries: [
        ROW_ENTRY,
        {
          kind: "bundle_changed",
          commit_seq: 2,
          from_sha: null,
          to_sha: "abc",
          direction: "forward",
          schema_hash: "def",
        },
      ],
      high_water_commit_seq: 2,
    },
  },
  "outbox.claim": {
    request: { resource_ids: ["res1"], limit: 2 },
    response: {
      leases: [
        {
          io_id: "io1",
          signal_id: "sig1",
          resource_id: "res1",
          op: "send",
          scope_key: "s1",
          request: { a: 1 },
          reply_to: "cell1.reply",
          idempotency_key: "k1",
          attempts: 1,
          leased_until: 100,
        },
      ],
    },
  },
  "outbox.complete": {
    request: {
      io_id: "io1",
      attempts: 1,
      leased_until: 100,
      status: "done",
      http_status: 200,
      reply_payload: { ok: true, data: { a: 1 } },
    },
    response: { settled: true },
  },
  "outbox.authorize": { request: { io_id: "io1" }, response: { authorized: false, error_code: "E_PERMISSION_DENIED" } },
  "bundle.swap": {
    request: { bundle_sha256: "abc", direction: "rollback", schema_hash: "def" },
    response: { commit_seq: 4, from_sha: "old", to_sha: "abc", direction: "rollback", schema_hash: "def" },
  },
  "server.register": {
    request: { id: "srv1", kind: "view", views: ["v1"], health: UP_HEALTH },
    response: { registered: true, commit_seq: 4 },
  },
  "query.route": {
    request: { provider: "srv1", view: "v1", scope_key: "s1", params: {}, limit: 10 },
    response: { items: [{ a: 1 }], pagination: { has_more: false, next_cursor: null }, read_epoch: 1, taint: "clean" },
  },
  health: { request: { server_id: "srv1" }, response: UP_HEALTH },
  repair: { request: { provider: "srv1", drop_poison: true }, response: { rebuilt: true, high_water_commit_seq: 3, quarantined_count: 0 } },
  "vault.scan": { request: { text: "hello" }, response: { leaked: false } },
  "vault.secret_set": {
    request: { vault_ref: "vault://probe/key", secret: "s3cret" },
    response: { vault_ref: "vault://probe/key", set: true, vault_backend: "plaintext", source: "vault_file" },
  },
  "vault.reload": {
    request: { vault_refs: ["vault://probe/key"] },
    response: { reloaded_count: 1, vault_backend: "aes256gcm", env_sourced_refs: [] },
  },
  "vault.check": { request: { vault_refs: [] }, response: { ok: true, checked_count: 0 } },
  "webhook.admit": {
    request: { resource_id: "res1", target: "cell1.msg", payload: null, signal_id: "sig1", scope_key: "s1", now_ms: 10 },
    response: { signal_id: "sig1", corr_id: "corr1", state_modified: true, deduplicated: false },
  },
} satisfies { readonly [M in IpcMethod]: { readonly request: IpcRequestMap[M]; readonly response: IpcResponseMap[M] } };

describe("typed ipc codec table", () => {
  test("every method decodes valid request and response", () => {
    for (const method of IPC_METHODS) {
      expect(decodeIpcRequest(method, FIXTURES[method].request)).toEqual(FIXTURES[method].request);
      expect(decodeIpcResponse(method, FIXTURES[method].response)).toEqual(FIXTURES[method].response);
    }
  });
  test("every method rejects unknown keys and empty or hostile shapes", () => {
    for (const method of IPC_METHODS) {
      expect(() => decodeIpcRequest(method, { ...FIXTURES[method].request, bogus: 1 })).toThrow("unknown");
      expect(() => decodeIpcResponse(method, { ...FIXTURES[method].response, bogus: 1 })).toThrow("unknown");
      expect(() => decodeIpcResponse(method, {})).toThrow();
      expect(() => decodeIpcResponse(method, null)).toThrow("must be an object");
      expect(() => decodeIpcResponse(method, [1])).toThrow("must be an object");
      expect(() => decodeIpcResponse(method, "x")).toThrow("must be an object");
      if (method !== "health") expect(() => decodeIpcRequest(method, {})).toThrow();
    }
    expect(decodeIpcRequest("health", {})).toEqual({});
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "health", params: null })).toThrow();
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "health", params: [] })).toThrow();
    expect(() => decodeIpcRequestFrame({ id: "r1", method: "log.tail", params: { after_seq: 0 } })).toThrow();
  });
  test("missing required fields never fabricate defaults", () => {
    expect(() => decodeIpcRequest("log.tail", { mode: "state", limit: 1 })).toThrow("after_seq");
    expect(() => decodeIpcRequest("log.snapshot", {})).toThrow("mode");
    expect(() => decodeIpcRequest("outbox.claim", {})).toThrow("resource_ids");
    expect(() => decodeIpcRequest("bundle.swap", { bundle_sha256: "a", schema_hash: "b" })).toThrow("direction");
    expect(() => decodeIpcRequest("bundle.swap", { bundle_sha256: "a", direction: "sideways", schema_hash: "b" })).toThrow("direction");
    expect(() => decodeIpcRequest("webhook.admit", { resource_id: "r", target: "c.m", signal_id: "s", scope_key: "k", now_ms: 1 })).toThrow(
      "payload",
    );
    expect(() =>
      decodeIpcRequest("webhook.admit", { resource_id: "r", target: "c.m", payload: {}, signal_id: "s", scope_key: "k" }),
    ).toThrow("now_ms");
    expect(() => decodeIpcRequest("repair", { provider: "p", drop_poison: "yes" })).toThrow("drop_poison");
    expect(() => decodeIpcRequest("vault.check", { vault_refs: ["plain"] })).toThrow("vault://");
    expect(() => decodeIpcRequest("vault.secret_set", { vault_ref: "vault://", secret: "x" })).toThrow("vault://");
    expect(() => decodeIpcRequest("log.tail", { mode: "state", after_seq: -1, limit: 1 })).toThrow("after_seq");
    expect(() => decodeIpcRequest("log.tail", { mode: "state", after_seq: 0, limit: 0 })).toThrow("limit");
    expect(() => decodeIpcRequest("log.tail", { mode: "state", after_seq: 0, limit: 1, outcomes: ["bogus"] })).toThrow("outcomes");
    expect(() => decodeIpcRequest("server.register", { id: "s", kind: "bogus" })).toThrow("kind");
    expect(() => decodeIpcRequest("server.register", { id: "s", kind: "view", health: { ok: true, high_water_commit_seq: 0 } })).toThrow(
      "status",
    );
  });
  test("cross-field response and reply payload rules fail closed", () => {
    expect(() => decodeIpcResponse("vault.scan", { leaked: true })).toThrow("requires");
    expect(() => decodeIpcResponse("vault.scan", { leaked: false, redacted: "x" })).toThrow("must not carry");
    expect(decodeIpcResponse("vault.scan", { leaked: true, redacted: "x", confidence: "high", kind: "token" })).toEqual({
      leaked: true,
      redacted: "x",
      confidence: "high",
      kind: "token",
    });
    expect(() => decodeIpcResponse("outbox.authorize", { authorized: true, error_code: "E_PERMISSION_DENIED" })).toThrow("must not carry");
    expect(() => decodeIpcResponse("outbox.authorize", { authorized: false })).toThrow("requires error_code");
    expect(() => decodeIpcResponse("outbox.authorize", { authorized: false, error_code: "NOPE" })).toThrow("diagnostic code");
    expect(() => decodeIpcResponse("log.snapshot", { entries: [], snapshot_commit_seq: 0, bundle_sha: null, has_more: true })).toThrow(
      "supplied together",
    );
    expect(() => decodeIpcResponse("health", { ok: true, high_water_commit_seq: 0 })).toThrow("status");
    expect(() => decodeIpcResponse("health", { ...UP_HEALTH, last_crash_at: 1 })).toThrow("only valid on status down");
    const complete = { io_id: "io1", attempts: 1, leased_until: 1, status: "done" } satisfies OutboxCompleteRequest;
    expect(() => decodeIpcRequest("outbox.complete", { ...complete, reply_payload: { ok: true } })).toThrow("requires data");
    expect(() =>
      decodeIpcRequest("outbox.complete", { ...complete, reply_payload: { ok: false, data: 1, error_code: "E_IO_UPSTREAM" } }),
    ).toThrow("must not carry data");
    expect(() => decodeIpcRequest("outbox.complete", { ...complete, reply_payload: { ok: "yes" } })).toThrow("ok must be a boolean");
    expect(() => decodeIpcRequest("outbox.complete", { ...complete, error_code: "NOPE" })).toThrow("diagnostic code");
    expect(() => decodeIpcRequest("outbox.complete", { ...complete, http_status: 99 })).toThrow("http_status");
    expect(decodeIpcRequest("outbox.complete", { ...complete, reply_payload: { ok: false, error_code: "E_IO_UPSTREAM" } })).toEqual({
      ...complete,
      reply_payload: { ok: false, error_code: "E_IO_UPSTREAM" },
    });
  });
});

describe("cli emit payload grammar", () => {
  const wire = { target: "cell1.msg" };
  test("strict payload tokens accepted with valid target", () => {
    expect(resolveEmitPositionals(['{"a":1}'], wire)).toEqual(['{"a":1}']);
    expect(resolveEmitPositionals(["[1,2]"], wire)).toEqual(["[1,2]"]);
    expect(resolveEmitPositionals(["123"], wire)).toEqual(["123"]);
    expect(resolveEmitPositionals(["@payload.json"], wire)).toEqual(["@payload.json"]);
    expect(resolveEmitPositionals(["-"], wire)).toEqual(["-"]);
    expect(resolveEmitPositionals([], wire)).toEqual([]);
  });
  test("ids starting with brace and non-payload tokens rejected as conflicting target", () => {
    expect(() => resolveEmitPositionals(["{abc"], wire)).toThrow("conflicting emit target");
    expect(() => resolveEmitPositionals(["{"], wire)).toThrow("conflicting emit target");
    expect(() => resolveEmitPositionals(['{"a":}'], wire)).toThrow("conflicting emit target");
    expect(() => resolveEmitPositionals(["@"], wire)).toThrow("conflicting emit target");
    expect(() => resolveEmitPositionals(["other.msg"], wire)).toThrow("conflicting emit target");
  });
  test("payload requires valid target; no target flag passes positionals through", () => {
    expect(() => resolveEmitPositionals(['{"a":1}'], { target: "{abc" })).toThrow("invalid emit target");
    expect(() => resolveEmitPositionals(['{"a":1}'], { target: "notarget" })).toThrow("invalid emit target");
    expect(resolveEmitPositionals(["{abc"], {})).toEqual(["{abc"]);
    expect(resolveEmitPositionals(["cell1.msg", '{"a":1}'], {})).toEqual(["cell1.msg", '{"a":1}']);
  });
});
