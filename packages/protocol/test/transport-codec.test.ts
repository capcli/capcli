import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_META,
  DiagCode,
  EXIT_CODES,
  TRANSPORT_CAPABILITIES,
  assertSafeId,
  assertTokenCage,
  buildTransportCommands,
  buildTransportOkResult,
  classifyErrorInstance,
  createCapcliError,
  decodeTransportResult,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
  encodeTransportResult,
  getDiagnosticExitCode,
  hmacSha256HexPure,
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
import type {
  IoExecutionResult,
  RuntimeMetaRow,
  SignalRecord,
  SystemLimits,
  TlsLabels,
  TlsOptions,
  TransportErrorPayload,
  VerbResult,
  WaitOutcome,
} from "../src/index.js";

describe("diagnostic ABI", () => {
  test("44 codes including E_SANDBOX_UNAVAILABLE, scope denial exits 1, conflicts exit 4", () => {
    expect(DIAGNOSTIC_CODES).toHaveLength(44);
    expect(new Set(DIAGNOSTIC_CODES).size).toBe(44);
    expect(DIAGNOSTIC_CODES).toContain(DiagCode.E_SANDBOX_UNAVAILABLE);
    expect(DIAGNOSTIC_META[DiagCode.E_SANDBOX_UNAVAILABLE][0]).toBe("worker");
    expect(getDiagnosticExitCode(DiagCode.E_SCOPE_DENIED)).toBe(1);
    for (const code of [DiagCode.E_STALE_FENCE, DiagCode.E_CAS_DRIFT, DiagCode.E_HIDDEN_TARGET, DiagCode.E_FIELD_MASKED])
      expect(getDiagnosticExitCode(code), code).toBe(EXIT_CODES.CONFLICT);
    const conflictCodes = DIAGNOSTIC_CODES.filter((code) => getDiagnosticExitCode(code) === EXIT_CODES.CONFLICT);
    expect(conflictCodes.sort()).toEqual(["E_CAS_DRIFT", "E_CURSOR_EXPIRED", "E_FIELD_MASKED", "E_HIDDEN_TARGET", "E_STALE_FENCE"]);
  });

  test("canonical row shapes: SignalRecord 18, RuntimeMetaRow 10, SystemLimits without max_journal_bytes", () => {
    const signal: SignalRecord = {
      id: "sig_1",
      target: "cell.msg",
      target_cell: "cell",
      partition_key: null,
      payload_ref: "blob_1",
      permit_id: "permit_1",
      root_id: "root_1",
      scope_key: "*",
      corr_id: "corr_1",
      causation_id: null,
      cancel_key: null,
      deliver_at: 0,
      idempotency_key: "idem_1",
      priority: "WORK",
      schema_ver: 1,
      precondition: null,
      taint: "clean",
      audit_meta_json: null,
    };
    expect(Object.keys(signal)).toHaveLength(18);
    const meta: RuntimeMetaRow = {
      id: 1,
      instance_id: "inst_1",
      write_seq: 0,
      commit_seq: 0,
      active_bundle_sha: null,
      verified_bundle_sha: null,
      instance_config_json: "{}",
      mirror_epoch: 0,
      mirror_gen: 0,
      heartbeat_ts: 0,
    };
    expect(Object.keys(meta)).toHaveLength(10);
    const limits: SystemLimits = DEFAULT_SYSTEM_LIMITS;
    expect(Object.keys(limits)).not.toContain("max_journal_bytes");
    expect(limits.max_journal_hot_days).toBe(30);
  });

  test("TlsOptions/TlsLabels shapes", () => {
    const opts: TlsOptions = { cert: "c", key: "k" };
    const full: TlsOptions = { cert: "c", key: "k", ca: "ca", requestCert: true };
    const labels: TlsLabels = { cert: "cert.pem", key: "key.pem", ca: "ca.pem" };
    expect([opts.cert, full.requestCert, labels.ca]).toEqual(["c", true, "ca.pem"]);
  });

  test("WaitOutcome and IoExecutionResult discriminate on status", () => {
    const settled: WaitOutcome = { status: "settled", failures: [] };
    const backoff: WaitOutcome = { status: "parked_backoff", failures: [], next_deliver_at: 123 };
    const dead: WaitOutcome = {
      status: "dead_lettered",
      failures: [{ signal_id: "s1", target: "cell.msg", signal_status: "dlq", attempts: 3 }],
    };
    expect([settled.status, backoff.status === "parked_backoff" ? backoff.next_deliver_at : 0, dead.failures.length]).toEqual([
      "settled",
      123,
      1,
    ]);
    const done: IoExecutionResult = { status: "done", http_status: 200 };
    const retry: IoExecutionResult = { status: "retry", error_code: DiagCode.E_IO_UPSTREAM, next_deliver_at: 999 };
    const failed: IoExecutionResult = { status: "failed", error_code: DiagCode.E_IO_UPSTREAM, http_status: 400 };
    expect([done.status, retry.status === "retry" ? retry.next_deliver_at : 0, failed.error_code]).toEqual(["done", 999, "E_IO_UPSTREAM"]);
  });
});

describe("HMAC turn/io ids", () => {
  test("hmacSha256HexPure matches node:crypto HMAC-SHA256", () => {
    for (const [key, message] of [
      ["key", "msg"],
      ["k".repeat(100), "long key"],
      ["permit_1", '["turn","sig_1",0]'],
    ] as const)
      expect(hmacSha256HexPure(key, message)).toBe(createHmac("sha256", key).update(message).digest("hex"));
  });

  test("deriveTurnUuid and deriveIoIdempotencyKey match fixed HMAC vectors", () => {
    expect(deriveTurnUuid("permit_1", "sig_1", 0, hmacSha256HexPure)).toBe("da281353-ea77-5cc7-9383-2e88e450dd3a");
    expect(deriveTurnUuid("permit_1", "sig_1", 1, hmacSha256HexPure)).toBe("7b89864b-1eb5-508c-9cf1-e756bc7c5a47");
    expect(deriveTurnUuid("permit_1", "sig_2", 0, hmacSha256HexPure)).not.toBe(deriveTurnUuid("permit_1", "sig_1", 0, hmacSha256HexPure));
    expect(deriveIoIdempotencyKey("permit_1", "inv_1", hmacSha256HexPure)).toBe(
      "5f13ddb05ba28745d53cdf21da70ba70bc2e5eb45b2b1e788ef9395b6092386c",
    );
    expect(deriveIoIdempotencyKey("permit_1", "inv_1", hmacSha256HexPure)).toBe(
      createHmac("sha256", "permit_1").update('["io","inv_1"]').digest("hex"),
    );
    expect(() => deriveTurnUuid("", "sig_1", 0, hmacSha256HexPure)).toThrow();
    expect(() => deriveIoIdempotencyKey("permit_1", "", hmacSha256HexPure)).toThrow();
  });
});

describe("transport codec", () => {
  test("TransportErrorPayload round-trips with and without hint", () => {
    const withHint: TransportErrorPayload = {
      code: DiagCode.E_CAS_DRIFT,
      retryable: true,
      trace_id: "t1",
      hint: "retry",
      retry_after_ms: 5,
    };
    const withoutHint: TransportErrorPayload = { code: "UPSTREAM_UNKNOWN", retryable: false, trace_id: "t2" };
    for (const error of [withHint, withoutHint]) {
      const encoded = encodeTransportResult({ outcome: "ERROR", exitCode: 1, error });
      const decoded = decodeTransportResult(JSON.stringify(encoded));
      expect(decoded.result.error).toEqual(error);
      expect(decoded.clientFiles).toEqual({});
    }
    const ok = decodeTransportResult(
      JSON.stringify(
        encodeTransportResult(
          { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text: "hi", json: "{}" } },
          { "a.txt": "x" },
        ),
      ),
    );
    expect(ok.result.frame?.text).toBe("hi");
    expect(ok.clientFiles).toEqual({ "a.txt": "x" });
    expect(() => decodeTransportResult("garbage")).toThrow("invalid RPC transport response");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "ERROR", exitCode: 1, error: { ...withoutHint, bogus: 1 } }))).toThrow(
      "unknown",
    );
  });

  test("classify + mapTransportFailure: capcli keeps diagnostic, other maps upstream", () => {
    const capcliErr = createCapcliError({ code: "E_CAS_DRIFT", remedy: "drifted", culprit: "caller" });
    const capcli = mapTransportFailure(classifyErrorInstance(capcliErr, "drifted"), "t2");
    expect(capcli.error?.code).toBe("E_CAS_DRIFT");
    expect(capcli.error?.retryable).toBe(true);
    expect(capcli.outcome).toBe("CONFLICT");

    const other = mapTransportFailure(classifyErrorInstance(new Error("wat"), "wat"), "t3");
    expect(other.error?.code).toBe("E_IO_UPSTREAM");
    expect(other.error?.hint).toBe("wat");
    const line = toRpcErrorLine(other);
    expect(line["outcome"]).toBe("ERROR");
    expect(line["exitCode"]).toBe(other.exitCode);
  });

  test("buildTransportOkResult passes syncFrame through and encodes", () => {
    const result: VerbResult = {
      ok: true,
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
  test("assertSafeId and normalizeDotPath", () => {
    expect(assertSafeId("snap_1-2.3", "snapshot_id")).toBe("snap_1-2.3");
    expect(() => assertSafeId("../etc", "snapshot_id")).toThrow(/Unsafe snapshot_id path component/);
    expect(() => assertSafeId("..", "snapshot_id")).toThrow(/Unsafe snapshot_id/);
    expect(normalizeDotPath("/a/b.c")).toBe("a.b.c");
    expect(normalizeDotPath("a.0.b")).toBe("a.0.b");
    expect(() => normalizeDotPath("a.0.b", true)).toThrow(/Array index path "a.0.b" is forbidden/);
  });

  test("sql decoders live in decode family", () => {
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
