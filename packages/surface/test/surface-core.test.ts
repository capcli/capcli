import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
import { CLI_FLAG_SPECS, DYFFR_FLAG_SPECS, EXIT_CODES } from "@capcli/protocol";
import { isFatalMirrorFailure } from "../src/daemon-loop.wire.js";
import { classifyErrorInstanceCore, mapTransportFailureCore, mapViewSigCodeCore } from "../src/error-map.core.js";
import { pickJsonFieldCore } from "../src/jcs-payload.core.js";
import { checkSkillDriftCore, renderSkillMdCore } from "../src/skill.core.js";
import { openSyncCacheDb } from "../src/sync-cache.wire.js";
import {
  buildSyncDbConfigCore,
  decodeTransportInputCore,
  enforceHeadlessBudgetCore,
  hasRequestedOutFileCore,
  resolveStateDirCore,
} from "../src/sync-options.core.js";

describe("pickJsonFieldCore distinguishes missing key from literal null", () => {
  test("literal null resolves and is returned as null", () => {
    expect(pickJsonFieldCore({ token: null, a: { b: 1 } }, "token")).toBeNull();
  });
  test("missing key fails loudly instead of collapsing to null", () => {
    expect(() => pickJsonFieldCore({ a: { b: 1 } }, "a.c")).toThrow(/pick path not found/);
    expect(() => pickJsonFieldCore({ a: { b: 1 } }, "missing")).toThrow();
  });
  test("nested path, empty path, and blocked prototypes behave", () => {
    expect(pickJsonFieldCore({ a: { b: 1 } }, "a.b")).toBe(1);
    expect(pickJsonFieldCore({ a: { b: 1 } }, undefined)).toEqual({ a: { b: 1 } });
    expect(pickJsonFieldCore({ a: { b: 1 } }, "")).toEqual({ a: { b: 1 } });
    expect(() => pickJsonFieldCore({ a: { b: 1 } }, "__proto__.x")).toThrow(/pick path not found/);
  });
});

describe("error-map.core maps transport failures", () => {
  test("unknown failures map to E_IO_UPSTREAM with ERROR outcome", () => {
    const res = mapTransportFailureCore({ kind: "other", message: "boom" }, "trace-1");
    expect(res.outcome).toBe("ERROR");
    expect(res.exitCode).toBe(EXIT_CODES.ERROR);
    expect(res.error?.code).toBe("E_IO_UPSTREAM");
    expect(res.error?.hint).toBe("boom");
    expect(res.frame?.text).toContain("E_IO_UPSTREAM");
    expect(res.frame?.json).toContain("trace-1");
  });
  test("capcli failures keep diagnostic code, remedy, and exit code", () => {
    const err = createCapcliError("E_BUDGET_EXHAUSTED", "budget spent", "caller", 10, 5);
    const failure = classifyErrorInstanceCore(err, "fallback", false);
    expect(failure.kind).toBe("capcli");
    const res = mapTransportFailureCore(failure, "trace-2");
    expect(res.exitCode).toBe(err.exitCode);
    expect(res.error?.code).toBe("E_BUDGET_EXHAUSTED");
    expect(res.frame?.text).toContain("E_BUDGET_EXHAUSTED");
    expect(failure.kind === "capcli" && failure.diagnostic.remedy.length > 0).toBe(true);
  });
  test("viewsig codes map to frozen diagnostics", () => {
    expect(mapViewSigCodeCore("CAS_CONFLICT")).toBe("E_STALE_FENCE");
    expect(mapViewSigCodeCore("UNKNOWN_SIG")).toBe("E_CONTRACT_VIOLATION");
  });
  test("retryable diagnostics are marked retryable in the payload", () => {
    const err = createCapcliError("E_TXN_TIMEOUT", "txn slow", "engine");
    const res = mapTransportFailureCore(classifyErrorInstanceCore(err, "fb", false), "t");
    expect(res.error?.retryable).toBe(true);
  });
});

describe("sync-options transport parsing", () => {
  test("decodeTransportInputCore parses args, headers, and sync block", () => {
    const input = decodeTransportInputCore({
      command: "query",
      args: { view: "ledger", quiet: true },
      headers: { "x-capcli-scope": "tenant_a" },
      traceId: "tr-9",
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
    expect(() => decodeTransportInputCore({ sync: { format: "xml" } })).toThrow(/invalid sync format/);
    expect(() => decodeTransportInputCore({ headers: { a: 5 } })).toThrow(/must be string/);
    expect(() => decodeTransportInputCore(null)).toThrow();
  });
  test("defaults are applied for missing fields", () => {
    const input = decodeTransportInputCore({});
    expect(input.command).toBe("");
    expect(input.traceId).toBe("");
    expect(input.headers).toEqual({});
    expect(input.sync.ifState).toBeUndefined();
  });
  test("enforceHeadlessBudgetCore clamps headless output and rejects bad budgets", () => {
    expect(enforceHeadlessBudgetCore(undefined, false, false)).toBeDefined();
    expect(enforceHeadlessBudgetCore(undefined, true, false)).toBeUndefined();
    expect(enforceHeadlessBudgetCore(5, false, false)).toBe(5);
    expect(() => enforceHeadlessBudgetCore(0, true, false)).toThrow(/positive integer/);
    expect(() => enforceHeadlessBudgetCore(1.5, true, false)).toThrow(/positive integer/);
  });
  test("resolveStateDirCore prefers env override", () => {
    expect(resolveStateDirCore("/tmp/state", "/ws")).toBe("/tmp/state");
    expect(resolveStateDirCore(undefined, "/ws")).toBe("/ws/.capcli");
    expect(resolveStateDirCore("", "/ws")).toBe("/ws/.capcli");
  });
});

describe("skill.md and CLI flags stay aligned", () => {
  const knownFlags: ReadonlySet<string> = new Set([...CLI_FLAG_SPECS, ...DYFFR_FLAG_SPECS].map((s) => s.cliFlag));
  test("every --flag documented in SKILL.md exists in the protocol flag specs", () => {
    const md = renderSkillMdCore(null);
    const documented = [...md.matchAll(/--[a-z][a-z0-9-]*/g)].map((m) => m[0]);
    expect(documented.length).toBeGreaterThan(10);
    const unknown = documented.filter((f) => !knownFlags.has(f));
    expect(unknown).toEqual([]);
  });
  test("skill drift detection flags a stale SKILL.md", () => {
    const md = renderSkillMdCore(null);
    expect(checkSkillDriftCore(md, md)).toEqual([]);
    expect(checkSkillDriftCore("stale content", md).length).toBeGreaterThan(0);
  });

  test("sync cache putState/getBaseline round-trips entity array intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-sync-rt-"));
    const db = openSyncCacheDb(buildSyncDbConfigCore(dir));
    try {
      db.putState(
        { scope: "sc1", command: "inbox", canonical_filters: {}, authz_identity: "human:*", schema_hash: "h1" },
        { scope: "sc1", stateDigest: "st1", cas: "1", entities: [{ id: "row1" }], readEpoch: 1, bundleSha: "b1" },
      );
      expect(db.getBaseline("sc1", "st1")?.entities).toEqual([{ id: "row1" }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hasRequestedOutFileCore honors TRANSPORT_HEADERS.OUT", () => {
    expect(
      hasRequestedOutFileCore({ command: "query", args: {}, headers: { [TRANSPORT_HEADERS.OUT]: "out.json" }, traceId: "t", sync: {} }),
    ).toBe(true);
    expect(hasRequestedOutFileCore({ command: "query", args: {}, headers: {}, traceId: "t", sync: {} })).toBe(false);
  });

  test("isFatalMirrorFailure ignores transient engine timeouts", () => {
    const timeoutErr = createCapcliError("E_TXN_TIMEOUT", "busy", "engine");
    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: timeoutErr.diagnostic, exitCode: timeoutErr.exitCode })).toBe(false);
    const fencedErr = createCapcliError("E_MIRROR_FENCED", "fenced", "engine");
    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: fencedErr.diagnostic, exitCode: fencedErr.exitCode })).toBe(true);
  });
});
