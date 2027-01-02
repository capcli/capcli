import { describe, expect, test } from "bun:test";
import {
  CapcliDomainError,
  DiagCode,
  type ServerHealth,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  encodeIpcFrame,
} from "@capcli/protocol";
import { WireRpcError, callIpcPeer, createIpcServerRouter } from "../src/index.js";

const health = (seq: number): ServerHealth => ({
  status: "up",
  ok: true,
  high_water_commit_seq: seq,
  lag_commit_seq: 0,
  quarantined_count: 0,
  degraded: false,
  rebuilding: false,
});

const frameValue = (raw: Uint8Array) => {
  const decoded = decodeIpcFrame(raw);
  if (decoded === null) throw new Error("partial frame");
  return decodeIpcResponseFrame(decoded.value);
};

describe("createIpcServerRouter", () => {
  test("authenticate supplies peer identity and authorize sees rights plus raw params", async () => {
    const seen: string[] = [];
    const router = createIpcServerRouter(
      {
        "outbox.claim": async (req, ctx) => {
          seen.push(`${ctx.peer.server_id ?? "none"}:${ctx.request_id}:${req.resource_ids.join(",")}`);
          return { leases: [] };
        },
      },
      {
        authenticate: (frame) => {
          if (frame.token !== "peer-token") throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "bad peer token" });
          return { server_id: "io-1", rights: ["outbox:claim:stripe"] };
        },
        authorize: (ctx, params) => {
          const ids = params["resource_ids"];
          if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !ctx.peer.rights.includes(`outbox:claim:${id}`)))
            throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing claim right", culprit: "caller" });
        },
      },
    );
    const ok = frameValue(
      await router.handle_frame(
        encodeIpcFrame({ id: "c1", method: "outbox.claim", token: "peer-token", params: { resource_ids: ["stripe"], limit: 1 } }),
      ),
    );
    expect(ok).toMatchObject({ id: "c1", ok: true, result: { leases: [] } });
    expect(seen).toEqual(["io-1:c1:stripe"]);
    const deniedRight = frameValue(
      await router.handle_frame(
        encodeIpcFrame({ id: "c2", method: "outbox.claim", token: "peer-token", params: { resource_ids: ["other"], limit: 1 } }),
      ),
    );
    expect(deniedRight).toMatchObject({ ok: false, error: { code: "E_PERMISSION_DENIED", message: "missing claim right" } });
    const deniedAuth = frameValue(
      await router.handle_frame(encodeIpcFrame({ id: "c3", method: "outbox.claim", params: { resource_ids: ["stripe"], limit: 1 } })),
    );
    expect(deniedAuth).toMatchObject({ ok: false, error: { code: "E_PERMISSION_DENIED", message: "bad peer token" } });
  });

  test("unknown method, malformed frame, bad params, and unserved method fail closed", async () => {
    const router = createIpcServerRouter({ health: async () => health(1) }, { server_label: "io-server" });
    const unknown = frameValue(await router.handle_frame(encodeIpcFrame({ id: "u1", method: "bogus.method", params: {} })));
    expect(unknown).toMatchObject({ id: "u1", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    if (!unknown.ok) expect(unknown.error.message).toContain("unknown ipc method");
    const garbage = frameValue(await router.handle_frame(new Uint8Array([0, 0, 0, 2, 123, 125])));
    expect(garbage).toMatchObject({ id: "unknown", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    const extraKey = frameValue(await router.handle_frame(encodeIpcFrame({ id: "u2", method: "health", params: {}, bogus: 1 })));
    expect(extraKey).toMatchObject({ id: "u2", ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    const badParams = frameValue(await router.handle_frame(encodeIpcFrame({ id: "u3", method: "health", params: { server_id: 7 } })));
    expect(badParams).toMatchObject({ ok: false, error: { code: "E_CONTRACT_VIOLATION" } });
    const unserved = frameValue(await router.handle_frame(encodeIpcFrame({ id: "u4", method: "vault.check", params: { vault_refs: [] } })));
    expect(unserved).toMatchObject({ ok: false, error: { code: "E_CONTRACT_VIOLATION", message: "io-server does not serve vault.check" } });
  });

  test("token compare hook, auth config conflict, and malformed peer identity", async () => {
    const compared: string[] = [];
    const router = createIpcServerRouter(
      { health: async () => health(2) },
      {
        token: "expected",
        compare_token: (expected, presented) => {
          compared.push(`${expected}:${presented}`);
          return presented === "presented-ok";
        },
      },
    );
    const ok = frameValue(await router.handle_frame(encodeIpcFrame({ id: "t1", method: "health", token: "presented-ok", params: {} })));
    expect(ok.ok).toBe(true);
    expect(compared).toEqual(["expected:presented-ok"]);
    expect(() => createIpcServerRouter({ health: async () => health(1) }, { token: "x", authenticate: () => ({ rights: [] }) })).toThrow(
      "mutually exclusive",
    );
    const malformed = createIpcServerRouter(
      { health: async () => health(1) },
      { authenticate: () => ({ server_id: "", rights: ["view:journal"] }) },
    );
    const denied = frameValue(await malformed.handle_frame(encodeIpcFrame({ id: "t2", method: "health", params: {} })));
    expect(denied).toMatchObject({ ok: false, error: { code: "E_PERMISSION_DENIED" } });
    const bogusHandlers: unknown = Object.fromEntries([["bogus.method", async () => health(1)]]);
    expect(() => Reflect.apply(createIpcServerRouter, undefined, [bogusHandlers])).toThrow("is not an ipc method");
  });

  test("handle and call dispatch in-process with authorize before handler", async () => {
    const calls: string[] = [];
    const router = createIpcServerRouter(
      {
        health: async (req, ctx) => {
          calls.push(`health:${req.server_id ?? "none"}:${ctx.peer.rights.join(",")}`);
          return health(3);
        },
        repair: async () => ({ rebuilt: true, high_water_commit_seq: 3, quarantined_count: 0 }),
      },
      {
        authorize: (ctx) => {
          calls.push(`authorize:${ctx.method}`);
          if (!ctx.peer.rights.includes("*"))
            throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right", culprit: "caller" });
        },
      },
    );
    expect((await router.handle("health", { server_id: "graph" }, { server_id: "graph", rights: ["*"] })).high_water_commit_seq).toBe(3);
    expect((await router.call("repair", { provider: "graph" }, { rights: ["*"] })).rebuilt).toBe(true);
    await expect(router.call("health", {}, { rights: [] })).rejects.toThrow("missing right");
    await expect(router.handle("health", { server_id: 7 }, { rights: ["*"] })).rejects.toThrow();
    expect(calls).toEqual(["authorize:health", "health:graph:*", "authorize:repair", "authorize:health", "authorize:health"]);
  });

  test("handler result validation and error mapping never leak unknown errors", async () => {
    const malformed = createIpcServerRouter({ health: async () => ({ ...health(1), high_water_commit_seq: -1 }) });
    const bad = frameValue(await malformed.handle_frame(encodeIpcFrame({ id: "m1", method: "health", params: {} })));
    expect(bad).toMatchObject({ ok: false, error: { code: "E_IO_UPSTREAM", retryable: true } });
    if (!bad.ok) expect(bad.error.message).toContain("handler returned a malformed result");
    const domain = createIpcServerRouter({
      health: async () => {
        throw createCapcliError({ code: DiagCode.E_CURSOR_EXPIRED, remedy: "cursor gone", culprit: "engine" });
      },
    });
    const domainFrame = frameValue(await domain.handle_frame(encodeIpcFrame({ id: "m2", method: "health", params: {} })));
    expect(domainFrame).toMatchObject({ ok: false, error: { code: "E_CURSOR_EXPIRED", message: "cursor gone", retryable: false } });
    const unknownCode = createIpcServerRouter({
      health: async () => {
        throw new WireRpcError({ code: "E_BOGUS", message: "secret detail", retryable: true });
      },
    });
    const unknownFrame = frameValue(await unknownCode.handle_frame(encodeIpcFrame({ id: "m3", method: "health", params: {} })));
    expect(unknownFrame).toMatchObject({ ok: false, error: { code: "E_IO_UPSTREAM", message: "ipc handler failed" } });
    if (!unknownFrame.ok) expect(unknownFrame.error.message).not.toContain("secret detail");
  });
});

describe("callIpcPeer", () => {
  test("frames through a router transport with id and token", async () => {
    const router = createIpcServerRouter(
      {
        health: async (req, ctx) => ({ ...health(5), id: req.server_id ?? ctx.request_id }),
      },
      { token: "chan-token" },
    );
    const seen: string[] = [];
    const result = await callIpcPeer(
      {
        token: "chan-token",
        request: async (frame) => {
          const decoded = decodeIpcFrame(frame);
          seen.push(JSON.stringify(decoded?.value));
          return router.handle_frame(frame);
        },
      },
      "health",
      { server_id: "io-1" },
      { id: "peer-7", label: "server io-1" },
    );
    expect(result).toMatchObject({ id: "io-1", high_water_commit_seq: 5 });
    expect(seen[0]).toContain('"id":"peer-7"');
    expect(seen[0]).toContain('"token":"chan-token"');
  });

  test("known peer error becomes domain error with payload fields preserved", async () => {
    const transport = {
      request: async () =>
        encodeIpcFrame({
          id: "1",
          ok: false,
          error: { code: "E_CURSOR_EXPIRED", message: "cursor gone", retryable: false, trace_id: "trace-1", retry_after_ms: 25 },
        }),
    };
    const err: unknown = await callIpcPeer(transport, "health", {}, { label: "server graph" }).catch((caught: unknown) => caught);
    expect(err instanceof CapcliDomainError).toBe(true);
    if (err instanceof CapcliDomainError) {
      expect(err.diagnostic.code).toBe(DiagCode.E_CURSOR_EXPIRED);
      expect(err.diagnostic.trace_id).toBe("trace-1");
      expect(err.diagnostic.retry_after_ms).toBe(25);
      expect(err.exit_code).toBe(4);
    }
  });

  test("unknown peer error code, malformed frame, id mismatch, and malformed result", async () => {
    const unknownCode = {
      request: async () => encodeIpcFrame({ id: "1", ok: false, error: { code: "E_BOGUS", message: "nope", retryable: true } }),
    };
    const unknownErr: unknown = await callIpcPeer(unknownCode, "health", {}).catch((caught: unknown) => caught);
    expect(unknownErr instanceof CapcliDomainError).toBe(true);
    if (unknownErr instanceof CapcliDomainError) {
      expect(unknownErr.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(unknownErr.diagnostic.remedy).toBe("E_BOGUS: nope");
      expect(unknownErr.diagnostic.retryable).toBe(true);
    }
    await expect(callIpcPeer({ request: async () => new Uint8Array([1, 2]) }, "health", {}, { label: "server x" })).rejects.toThrow(
      "server x returned a partial or multi-frame response",
    );
    await expect(
      callIpcPeer({ request: async () => encodeIpcFrame({ id: "9", ok: true, result: {} }) }, "health", {}, { label: "server x" }),
    ).rejects.toThrow("does not match request id 1");
    await expect(
      callIpcPeer(
        { request: async () => encodeIpcFrame({ id: "1", ok: true, result: { ok: true } }) },
        "health",
        {},
        { label: "server x" },
      ),
    ).rejects.toThrow("server x health returned a malformed result");
    await expect(
      callIpcPeer({ request: async () => encodeIpcFrame({ id: "1", ok: "yes", result: {} }) }, "health", {}, { label: "server x" }),
    ).rejects.toThrow("server x returned a malformed frame");
  });

  test("transport failure wraps retryable, domain failure and local contract failure pass through", async () => {
    const unreachable: unknown = await callIpcPeer(
      {
        request: async () => {
          throw new Error("socket closed");
        },
      },
      "health",
      {},
      { label: "server io-1" },
    ).catch((caught: unknown) => caught);
    expect(unreachable instanceof CapcliDomainError).toBe(true);
    if (unreachable instanceof CapcliDomainError) {
      expect(unreachable.diagnostic.code).toBe(DiagCode.E_IO_UPSTREAM);
      expect(unreachable.diagnostic.remedy).toBe("server io-1 unreachable: socket closed");
      expect(unreachable.diagnostic.retryable).toBe(true);
    }
    const domain = createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "denied locally", culprit: "caller" });
    await expect(
      callIpcPeer(
        {
          request: async () => {
            throw domain;
          },
        },
        "health",
        {},
      ),
    ).rejects.toBe(domain);
    const local: unknown = await callIpcPeer({ request: async () => encodeIpcFrame({ id: "1", ok: true, result: {} }) }, "repair", {
      provider: "",
    }).catch((caught: unknown) => caught);
    expect(local instanceof CapcliDomainError).toBe(true);
    if (local instanceof CapcliDomainError) expect(local.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});
