import { describe, expect, test } from "bun:test";
import {
  TRANSPORT_CAPABILITIES,
  assertSafeId,
  assertTokenCage,
  buildTransportCommands,
  buildTransportOkResult,
  classifyErrorInstance,
  createCapcliError,
  encodeTransportResult,
  extractErrorInfo,
  isAgentHarnessEnv,
  mapTransportFailure,
  mapWaitFailure,
  normalizeDotPath,
  reqSqlBlob,
  reqSqlNum,
  reqSqlStr,
  resolveEffectiveTty,
  resolveSessionId,
  toRpcErrorLine,
} from "../src/index.js";
import type { VerbResult } from "../src/index.js";

const dyffrLike = (name: string, code: string, retryable: boolean): Error =>
  Object.assign(new Error("boom"), { name, code, retryable, details: { hint: "try again", retryAfterMs: 5, extra: "dropped" } });

describe("transport-error canonical home", () => {
  test("extractErrorInfo recognizes dyffr and ViewSig shapes structurally", () => {
    const info = extractErrorInfo(dyffrLike("ViewSigError", "CAS_CONFLICT", true));
    expect(info.isViewSig).toBe(true);
    expect(info.message).toBe("boom");
    expect(info.dyffrError).toEqual({ code: "CAS_CONFLICT", retryable: true, details: { hint: "try again", retryAfterMs: 5 } });
    const plain = extractErrorInfo(dyffrLike("DyffrDomainError", "IO_ERROR", false));
    expect(plain.isViewSig).toBe(false);
    expect(plain.dyffrError?.code).toBe("IO_ERROR");
  });

  test("extractErrorInfo excludes CapcliDomainError and plain errors", () => {
    const capcli = createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "nope", culprit: "caller" });
    expect(extractErrorInfo(capcli).dyffrError).toBeUndefined();
    expect(extractErrorInfo(capcli).isViewSig).toBe(false);
    expect(extractErrorInfo(new Error("plain")).dyffrError).toBeUndefined();
  });

  test("classify + mapTransportFailure round-trip dyffr, capcli, other", () => {
    const info = extractErrorInfo(dyffrLike("DyffrDomainError", "IO_ERROR", true));
    const dyffr = mapTransportFailure(classifyErrorInstance(info.err, info.message, info.isViewSig, info.dyffrError), "t1");
    expect(dyffr.outcome).toBe("ERROR");
    expect(dyffr.error).toEqual({
      code: "E_IO_UPSTREAM",
      retryable: true,
      trace_id: "t1",
      hint: "try again",
      retry_after_ms: 5,
    });
    expect(dyffr.frame?.kind).toBe("snapshot");

    const capcliErr = createCapcliError({ code: "E_CAS_DRIFT", remedy: "drifted", culprit: "caller" });
    const capcli = mapTransportFailure(classifyErrorInstance(capcliErr, "drifted", false), "t2");
    expect(capcli.error?.code).toBe("E_CAS_DRIFT");
    expect(capcli.error?.retryable).toBe(true);

    const other = mapTransportFailure(classifyErrorInstance(new Error("wat"), "wat", false), "t3");
    expect(other.error?.code).toBe("E_IO_UPSTREAM");
    const line = toRpcErrorLine(other);
    expect(line["outcome"]).toBe("ERROR");
    expect(line["exitCode"]).toBe(other.exitCode);
    expect(other.error?.code).toBe("E_IO_UPSTREAM");
    expect(line["error"]).toEqual(expect.objectContaining({ code: "E_IO_UPSTREAM", trace_id: "t3" }));
  });

  test("buildTransportOkResult passes syncFrame through and encodes", () => {
    const result: VerbResult = {
      verb: "status",
      stateModified: false,
      data: { ok: true },
      syncFrame: { kind: "delta", token: "tok", text: "hi", json: "{}" },
      entities: [{ id: "e1" }],
      nextCommand: "capcli status",
    };
    const ok = buildTransportOkResult(result, "hi", "t4");
    expect(ok.outcome).toBe("OK");
    expect(ok.frame).toEqual({ kind: "delta", token: "tok", text: "hi", json: "{}" });
    expect(encodeTransportResult(ok, { "a.txt": "x" })).toEqual({
      outcome: "OK",
      exitCode: 0,
      renderEntities: [{ id: "e1" }],
      frame: { kind: "delta", token: "tok", text: "hi", json: "{}" },
      clientFiles: { "a.txt": "x" },
    });
  });

  test("mapWaitFailure settled is empty, parked carries failure", () => {
    expect(mapWaitFailure({ status: "settled", failures: [] }, "s1", "c1")).toEqual({});
    const parked = mapWaitFailure({ status: "parked_gate", failures: [], reason: "waiting" }, "s1", "c1");
    expect(parked.error_code).toBe("E_WAIT_PARKED");
    expect(parked.failure?.nextCommand).toBe("capcli inspect c1");
  });
});

describe("protocol canonical helpers", () => {
  test("assertSafeId and normalizeDotPath keep dyffr semantics", () => {
    expect(assertSafeId("snap_1-2.3", "snapshot_id")).toBe("snap_1-2.3");
    expect(() => assertSafeId("../etc", "snapshot_id")).toThrow(/Unsafe snapshot_id path component/);
    expect(() => assertSafeId("..", "snapshot_id")).toThrow(/Unsafe snapshot_id/);
    expect(normalizeDotPath("/a/b.c")).toBe("a.b.c");
    expect(normalizeDotPath("a.0.b")).toBe("a.0.b");
    expect(() => normalizeDotPath("a.0.b", true)).toThrow(/Array index path "a.0.b" is forbidden/);
  });

  test("sql-row decoders", () => {
    expect(reqSqlStr("x", "scope")).toBe("x");
    expect(reqSqlNum(3)).toBe(3);
    expect(reqSqlBlob(new Uint8Array([1]))).toEqual(new Uint8Array([1]));
    expect(() => reqSqlStr(1, "scope")).toThrow(/corrupt sqlite text column scope/);
    expect(() => reqSqlNum(Number.NaN)).toThrow(/corrupt sqlite numeric column/);
    expect(() => reqSqlBlob("x")).toThrow(/corrupt sqlite blob column/);
  });

  test("session-policy and token-cage", () => {
    expect(isAgentHarnessEnv({ CLAUDE_CODE_X: "1" })).toBe(true);
    expect(isAgentHarnessEnv({ CLAUDE_CODE_X: "" })).toBe(false);
    expect(resolveEffectiveTty(true, "human", {})).toBe(true);
    expect(resolveEffectiveTty(true, "agent", {})).toBe(false);
    expect(resolveSessionId(undefined, { CAPCLI_SESSION: "s-1" })).toBe("s-1");
    expect(() => resolveSessionId("bad session!", {})).toThrow(/disallowed characters/);
    expect(() => assertTokenCage("status", 10_000_000)).toThrow(/exceeds/);
  });

  test("transport commands carry structural schema shapes", () => {
    expect(TRANSPORT_CAPABILITIES).toEqual({ baseline: true, merkle: true, wal: false, gate: false });
    const commands = buildTransportCommands();
    const emit = commands.find((c) => c.name === "emit");
    expect(emit?.kind).toBe("mutate");
    expect(emit?.inputSchema.type).toBe("object");
    expect(emit?.inputSchema.additionalProperties).toBe(false);
    expect(emit?.argKeys).toContain("payload");
  });
});
