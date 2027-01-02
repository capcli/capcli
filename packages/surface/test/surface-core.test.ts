import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BANNED_FLAGS,
  CLI_FLAG_SPECS,
  DiagCode,
  EXIT_CODES,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  buildTransportCommands,
  buildTransportOkResult,
  classifyErrorInstance,
  createCapcliError,
  hasRequestedOutFileCore,
  mapTransportFailure,
  mapWaitFailure,
  pickJsonField,
  resolveStateDir,
} from "@capcli/protocol";
import { checkSkillDriftCore, renderSkillMd } from "../src/assets.wire.js";
import { isFatalMirrorFailure } from "../src/daemon-runtime.wire.js";
import { assertGrantableRightsCore } from "../src/permit.wire.js";
import { assertBudgetCore, assertFieldsKnownCore } from "../src/policy.core.js";
import { CAPS_VIEW_ENTRY } from "../src/projection.core.js";
import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import { buildSyncDbConfig, classifySyncError, decodeTransportInput, enforceHeadlessBudget, mapViewSigCode } from "../src/sync.core.js";

describe("pickJsonFieldCore distinguishes missing key from literal null", () => {
  test("literal null resolves and is returned as null", () => {
    expect(pickJsonField({ token: null, a: { b: 1 } }, "token")).toBeNull();
  });
  test("missing key fails loudly instead of collapsing to null", () => {
    expect(() => pickJsonField({ a: { b: 1 } }, "a.c")).toThrow(/pick path not found/);
    expect(() => pickJsonField({ a: { b: 1 } }, "missing")).toThrow();
  });
  test("nested path, empty path, and blocked prototypes behave", () => {
    expect(pickJsonField({ a: { b: 1 } }, "a.b")).toBe(1);
    expect(pickJsonField({ a: { b: 1 } }, undefined)).toEqual({ a: { b: 1 } });
    expect(pickJsonField({ a: { b: 1 } }, "")).toEqual({ a: { b: 1 } });
    expect(() => pickJsonField({ a: { b: 1 } }, "__proto__.x")).toThrow(/pick path not found/);
  });
});

describe("error-frame.core maps transport failures", () => {
  test("unknown failures map to E_IO_UPSTREAM with ERROR outcome", () => {
    const res = mapTransportFailure({ kind: "other", message: "boom" }, "trace-1");
    expect(res.outcome).toBe("ERROR");
    expect(res.exit_code).toBe(EXIT_CODES.ERROR);
    expect(res.error?.code).toBe(DiagCode.E_IO_UPSTREAM);
    expect(res.error?.message).toBe("boom");
    expect(res.frame?.text).toContain(DiagCode.E_IO_UPSTREAM);
    expect(res.frame?.json).toContain("trace-1");
  });
  test("capcli failures keep diagnostic code, remedy, and exit code", () => {
    const err = createCapcliError({
      code: DiagCode.E_BUDGET_EXHAUSTED,
      remedy: "budget spent",
      culprit: "caller",
      measured: 10,
      ceiling: 5,
    });
    const failure = classifyErrorInstance(err, "fallback");
    expect(failure.kind).toBe("capcli");
    const res = mapTransportFailure(failure, "trace-2");
    expect(res.exit_code).toBe(err.exit_code);
    expect(res.error?.code).toBe(DiagCode.E_BUDGET_EXHAUSTED);
    expect(res.frame?.text).toContain(DiagCode.E_BUDGET_EXHAUSTED);
    expect(failure.kind === "capcli" && failure.diagnostic.remedy.length > 0).toBe(true);
  });
  test("viewsig codes map to frozen diagnostics", () => {
    expect(mapViewSigCode("CAS_CONFLICT")).toBe(DiagCode.E_STALE_FENCE);
    expect(mapViewSigCode("UNKNOWN_SIG")).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
  test("retryable diagnostics are marked retryable in the payload", () => {
    const err = createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy: "txn slow", culprit: "engine" });
    const res = mapTransportFailure(classifyErrorInstance(err, "fb"), "t");
    expect(res.error?.retryable).toBe(true);
  });
});

describe("sync-options transport parsing", () => {
  test("decodeTransportInputCore parses args, headers, and sync block", () => {
    const input = decodeTransportInput({
      command: "query",
      args: { view: "ledger", quiet: true },
      headers: { "x-capcli-scope": "tenant_a" },
      trace_id: "tr-9",
      sync: { format: "compact", budget: 42, fields: ["a", "b"] },
    });
    expect(input.command).toBe("query");
    expect(input.args["view"]).toBe("ledger");
    expect(input.headers?.["x-capcli-scope"]).toBe("tenant_a");
    expect(input.sync.format).toBe("compact");
    expect(input.sync.budget).toBe(42);
    expect(input.sync.fields).toEqual(["a", "b"]);
    expect(input.sync.since).toBeUndefined();
  });
  test("invalid sync format and non-string headers fail closed", () => {
    expect(() => decodeTransportInput({ command: "status", sync: { format: "xml" } })).toThrow(/compact\|json\|human/);
    expect(() => decodeTransportInput({ command: "status", headers: { "x-capcli-scope": 5 } })).toThrow(/must be a string/);
    expect(() => decodeTransportInput({ command: "status", headers: { bogus: "x" } })).toThrow(/unknown header/);
    expect(() => decodeTransportInput(null)).toThrow();
  });
  test("unknown keys, nulls, and loose sync types reject; absent optional blocks default", () => {
    expect(() => decodeTransportInput({})).toThrow(/command must be a non-empty string/);
    expect(() => decodeTransportInput({ command: "status", bogus: 1 })).toThrow(/unknown transport input key/);
    expect(() => decodeTransportInput({ command: "status", sync: { bogus: 1 } })).toThrow(/unknown sync key/);
    expect(() => decodeTransportInput({ command: "status", sync: { budget: null } })).toThrow(/must not be null/);
    expect(() => decodeTransportInput({ command: "status", sync: { budget: "10" } })).toThrow(/integer 1\.\.500/);
    expect(() => decodeTransportInput({ command: "status", sync: { fields: "a" } })).toThrow(/string\[\]/);
    expect(() => decodeTransportInput({ command: "status", args: null })).toThrow(/must not be null/);
    const input = decodeTransportInput({ command: "status" });
    expect(input.command).toBe("status");
    expect(input.traceId).toBe("");
    expect(input.headers).toEqual({});
    expect(input.sync.ifState).toBeUndefined();
  });
  test("enforceHeadlessBudgetCore clamps headless output and rejects bad budgets", () => {
    expect(enforceHeadlessBudget(undefined, false, false)).toBe(TOKEN_CAGE.L3_LEAF_TOKENS);
    expect(enforceHeadlessBudget(undefined, true, false)).toBeUndefined();
    expect(enforceHeadlessBudget(5, false, false)).toBe(5);
    expect(() => enforceHeadlessBudget(0, true, false)).toThrow(/1\.\.500/);
    expect(() => enforceHeadlessBudget(1.5, true, false)).toThrow(/1\.\.500/);
  });
  test("resolveStateDirCore prefers env override", () => {
    expect(resolveStateDir("/tmp/state", "/ws")).toBe("/tmp/state");
    expect(resolveStateDir(undefined, "/ws")).toBe("/ws/.capcli");
    expect(resolveStateDir("", "/ws")).toBe("/ws/.capcli");
  });
});

describe("skill.md and CLI flags stay aligned", () => {
  const knownFlags: ReadonlySet<string> = new Set([...CLI_FLAG_SPECS.map((s) => s.cli_flag), ...BANNED_FLAGS]);
  test("every --flag documented in SKILL.md exists in the protocol flag specs", () => {
    const md = renderSkillMd();
    const documented = [...md.matchAll(/--[a-z][a-z0-9-]*/g)].map((m) => m[0]);
    expect(documented.length).toBeGreaterThan(10);
    const unknown = documented.filter((f) => !knownFlags.has(f));
    expect(unknown).toEqual([]);
  });
  test("skill drift detection flags a stale SKILL.md", () => {
    const md = renderSkillMd();
    expect(checkSkillDriftCore(md, md)).toEqual([]);
    expect(checkSkillDriftCore("stale content", md).length).toBeGreaterThan(0);
  });

  test("sync cache putState/getBaseline round-trips entity array intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-sync-rt-"));
    const db = await openSyncCacheDb(buildSyncDbConfig(dir));
    try {
      db.putState(
        { scope: "sc1", command: "inbox", canonical_filters: {}, authz_identity: "human:*", schema_hash: "h1" },
        { scope: "sc1", state_digest: "st1", cas: "1", entities: [{ id: "row1" }], read_epoch: 1, bundle_sha: "b1" },
      );
      expect(db.getBaseline("sc1", "st1")?.entities).toEqual([{ id: "row1" }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test("hasRequestedOutFileCore honors TRANSPORT_HEADERS.OUT", () => {
    expect(hasRequestedOutFileCore({ args: {}, headers: { [TRANSPORT_HEADERS.OUT]: "out.json" } })).toBe(true);
    expect(hasRequestedOutFileCore({ args: {}, headers: {} })).toBe(false);
  });

  test("isFatalMirrorFailure ignores transient engine timeouts", () => {
    const timeoutErr = createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy: "busy", culprit: "engine" });
    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: timeoutErr.diagnostic, exit_code: timeoutErr.exit_code })).toBe(false);
    const fencedErr = createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "fenced", culprit: "engine" });
    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: fencedErr.diagnostic, exit_code: fencedErr.exit_code })).toBe(true);
  });
});

describe("wait failure mapping", () => {
  const dlqFailure = { signal_id: "sig_1", target: "cell:part.msg", signal_status: "dlq", attempts: 3 };
  test("settled maps to no failure", () => {
    expect(mapWaitFailure({ status: "settled", failures: [] }, "sig_1", "corr_1")).toEqual({});
  });
  test("dead_lettered without valid code exits 1 as E_CONTRACT_VIOLATION with reason and replay hint", () => {
    const res = mapWaitFailure(
      { status: "dead_lettered", failures: [{ ...dlqFailure, error_code: "E_NOT_REAL", reason: "domain invalid" }] },
      "sig_1",
      "corr_1",
    );
    expect(res.error_code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(res.reason).toBe("domain invalid");
    expect(res.failure?.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(res.failure?.exit_code).toBe(EXIT_CODES.ERROR);
    expect(res.failure?.remedy).toContain("domain invalid");
    expect(res.failure?.remedy).toContain("sig_1");
    expect(res.failure?.next_command).toBe("capcli emit --replay-dlq sig_1 --dry-run");
  });
  test("dead_lettered with stale-fence code exits 4", () => {
    const res = mapWaitFailure(
      { status: "dead_lettered", failures: [{ ...dlqFailure, error_code: DiagCode.E_STALE_FENCE }] },
      "sig_1",
      "corr_1",
    );
    expect(res.failure?.code).toBe(DiagCode.E_STALE_FENCE);
    expect(res.failure?.exit_code).toBe(EXIT_CODES.CONFLICT);
  });
  test("rejected points at inspect corr", () => {
    const res = mapWaitFailure({ status: "rejected", failures: [{ ...dlqFailure, signal_status: "cancelled" }] }, "sig_1", "corr_1");
    expect(res.failure?.exit_code).toBe(EXIT_CODES.ERROR);
    expect(res.failure?.next_command).toBe("capcli inspect corr_1");
  });
  test("parked and timeout exit 6 as E_WAIT_PARKED, not retryable", () => {
    const parked = mapWaitFailure({ status: "parked_backoff", failures: [], next_deliver_at: 12345 }, "sig_1", "corr_1");
    expect(parked.error_code).toBe(DiagCode.E_WAIT_PARKED);
    expect(parked.failure?.code).toBe(DiagCode.E_WAIT_PARKED);
    expect(parked.failure?.exit_code).toBe(EXIT_CODES.PARKED);
    expect(parked.failure?.retryable).toBe(false);
    expect(parked.failure?.remedy).toContain("parked_backoff");
    expect(parked.failure?.remedy).toContain("next_deliver_at=12345");
    expect(parked.failure?.next_command).toBe("capcli inspect corr_1");
    const timedOut = mapWaitFailure({ status: "timeout", failures: [] }, "sig_1", "corr_1");
    expect(timedOut.failure?.exit_code).toBe(EXIT_CODES.PARKED);
    expect(timedOut.failure?.remedy).toContain("timeout");
  });
});

describe("buildTransportOkResultCore failure results", () => {
  const data = { signal_id: "sig_1", corr_id: "corr_1", state_modified: true, deduplicated: false, wait_status: "dead_lettered" };
  test("failure exits nonzero with error payload and data json intact", () => {
    const res = buildTransportOkResult(
      {
        ok: false,
        verb: "emit",
        state_modified: true,
        data,
        failure: {
          code: DiagCode.E_CONTRACT_VIOLATION,
          exit_code: EXIT_CODES.ERROR,
          remedy: "domain invalid",
          next_command: "capcli inspect corr_1",
        },
        next_command: "capcli inspect corr_1",
      },
      "emit sig_1",
      "trace-9",
    );
    expect(res.outcome).toBe("ERROR");
    expect(res.exit_code).toBe(EXIT_CODES.ERROR);
    expect(res.error?.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(res.error?.message).toBe("domain invalid");
    expect(res.error?.trace_id).toBe("trace-9");
    expect(res.frame?.text).toContain("emit sig_1");
    expect(res.frame?.text).toContain("err=E_CONTRACT_VIOLATION");
    expect(JSON.parse(res.frame?.json ?? "{}")).toEqual({
      ...data,
      code: DiagCode.E_CONTRACT_VIOLATION,
      retryable: false,
      trace_id: "trace-9",
      message: "domain invalid",
    });
  });
  test("conflict and parked exits map outcomes; sync frame dropped on failure", () => {
    const conflict = buildTransportOkResult(
      {
        ok: false,
        verb: "emit",
        state_modified: true,
        data,
        sync_frame: { kind: "delta", token: "tok_2", text: "delta", json: "{}" },
        failure: { code: DiagCode.E_STALE_FENCE, exit_code: EXIT_CODES.CONFLICT, remedy: "fence drifted" },
        next_command: "capcli status --caps",
      },
      "",
      "trace-10",
    );
    expect(conflict.outcome).toBe("CONFLICT");
    expect(conflict.exit_code).toBe(EXIT_CODES.CONFLICT);
    expect(conflict.error?.retryable).toBe(true);
    expect(conflict.frame?.kind).toBe("snapshot");
    expect(conflict.frame?.token).toBeNull();
    expect(JSON.parse(conflict.frame?.json ?? "{}")).toEqual({
      ...data,
      code: DiagCode.E_STALE_FENCE,
      retryable: true,
      trace_id: "trace-10",
      message: "fence drifted",
    });
    const parked = buildTransportOkResult(
      {
        ok: false,
        verb: "emit",
        state_modified: true,
        data: { ...data, wait_status: "parked_gate" },
        failure: { code: DiagCode.E_WAIT_PARKED, exit_code: EXIT_CODES.PARKED, remedy: "parked", retryable: false },
        next_command: "capcli inspect corr_1",
      },
      "",
      "trace-11",
    );
    expect(parked.outcome).toBe("ERROR");
    expect(parked.exit_code).toBe(EXIT_CODES.PARKED);
    expect(parked.error?.retryable).toBe(false);
  });
  test("no failure stays OK exit 0", () => {
    const res = buildTransportOkResult(
      { ok: true, verb: "emit", state_modified: true, data, next_command: "capcli status --caps" },
      "ok",
      "t",
    );
    expect(res.outcome).toBe("OK");
    expect(res.exit_code).toBe(EXIT_CODES.OK);
    expect(res.error).toBeUndefined();
  });
});

describe("sync-edge codes renamed into E_* registry", () => {
  test("INVALID_FLAG/IO_ERROR/unknown never leak non-E_* codes", () => {
    const classify = (code: string) => classifySyncError({ code, retryable: false, details: {} }, "x");
    expect(classify("INVALID_FLAG")).toMatchObject({ kind: "capcli", diagnostic: { code: DiagCode.E_CONTRACT_VIOLATION } });
    expect(classify("IO_ERROR")).toMatchObject({ kind: "capcli", diagnostic: { code: DiagCode.E_IO_UPSTREAM } });
    expect(classify("WHATEVER_NEW")).toMatchObject({ kind: "capcli", diagnostic: { code: DiagCode.E_CONTRACT_VIOLATION } });
  });
  test("budget max 500 and fields column validation", () => {
    expect(() => assertBudgetCore(500)).not.toThrow();
    expect(() => assertBudgetCore(501)).toThrow(/1\.\.500/);
    const entry = CAPS_VIEW_ENTRY;
    expect(() => assertFieldsKnownCore("caps", ["bogus"], entry)).toThrow(/valid fields: id, kind/);
    expect(() => assertFieldsKnownCore("caps", ["id"], entry)).not.toThrow();
  });
  test("grant rights grammar, unknown, empty", () => {
    const allow = (): boolean => true;
    expect(() => assertGrantableRightsCore(null, ["*"], ["bogus:right:xyz"], allow)).toThrow(/invalid right/);
    expect(() => assertGrantableRightsCore(null, ["*"], [], allow)).toThrow(/missing --rights/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["verify", "apply", "blob:put", "emit:*", "view:inbox"], allow)).not.toThrow();
    expect(() => assertGrantableRightsCore(null, ["*"], ["emit:a.b"], allow)).toThrow(/unknown right/);
  });
});

describe("protocol flag registry alignment", () => {
  test("transport schema excludes cli-only state_dir and types repair as string", () => {
    const commands = buildTransportCommands();
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(Object.hasOwn(command.input_schema.properties, "state_dir")).toBe(false);
      expect(command.arg_keys.includes("state_dir")).toBe(false);
    }
    const query = commands.find((command) => command.name === "query");
    expect(query?.input_schema.properties["repair"]?.type).toBe("string");
    const emit = commands.find((command) => command.name === "emit");
    expect(emit?.input_schema.properties["dedup_key"]?.type).toBe("string");
  });
});
