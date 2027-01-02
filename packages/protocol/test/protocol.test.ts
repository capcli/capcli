import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DiagCode } from "../src/index.js";
import {
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  DATA_SUBCOMMANDS,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_META,
  EXIT_CODES,
  FROZEN_LIMITS,
  JOURNAL_OUTCOMES,
  LIFECYCLE_VERBS,
  OUTPUT_FORMATS,
  PERMIT_SUBCOMMANDS,
  TOKEN_CAGE,
  UnimplementedError,
  VIEW_SYNC_FLAGS,
  assertSafeRelativePath,
  assertSnapshotId,
  coerceCliFlagValueCore,
  concatBytes,
  createCapcliError,
  createDiagnostic,
  decodeStruct,
  extractPartitionKeyFromPayload,
  findCliFlagSpec,
  getDiagnosticExitCode,
  isBlockedIp,
  isJcsObject,
  isOutputFormat,
  parseCellRef,
  parseJcs,
  parseSignalTarget,
  parseSystemManifest,
  parseTargetPrefix,
  pickOneOf,
  resolveCommandSpec,
  stripBearerPrefix,
} from "../src/index.js";
import { CAPCLI_VERSION } from "../src/index.js";

describe("protocol immutability and diagnostics", () => {
  test("exports are frozen and reject mutation", () => {
    for (const target of [
      EXIT_CODES,
      DIAGNOSTIC_META,
      FROZEN_LIMITS,
      TOKEN_CAGE,
      DEFAULT_SYSTEM_LIMITS,
      DEFAULT_SYSTEM_BLOBS,
      DEFAULT_SYSTEM_BLOBS.allowed_mime,
      JOURNAL_OUTCOMES,
      BANNED_FLAGS,
      OUTPUT_FORMATS,
      VIEW_SYNC_FLAGS,
      LIFECYCLE_VERBS,
      PERMIT_SUBCOMMANDS,
      DATA_SUBCOMMANDS,
      CLI_FLAG_SPECS,
      CLI_COMMAND_SPECS,
      ...Object.values(DIAGNOSTIC_META),
      ...CLI_FLAG_SPECS,
      ...CLI_COMMAND_SPECS,
    ])
      expect(Object.isFrozen(target)).toBe(true);
    expect(Reflect.set(FROZEN_LIMITS, "PROTOCOL_VERSION", 2)).toBe(false);
  });

  test("createDiagnostic omits undefined keys and freezes copy of span", () => {
    const plain = createDiagnostic({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "bad" });
    expect(Object.keys(plain).sort()).toEqual(["code", "culprit", "domain", "remedy"]);
    expect(Object.isFrozen(plain)).toBe(true);
    const span = { file: "a.ts", line: 1, col: 2 };
    const withSpan = createDiagnostic({
      code: DiagCode.E_VERIFY_AST,
      remedy: "fix",
      culprit: "cell",
      measured: 1,
      ceiling: 2,
      next_command: "capcli verify",
      span,
    });
    expect(Object.isFrozen(withSpan.span)).toBe(true);
    expect(Object.isFrozen(span)).toBe(false);
    const err = createCapcliError({ code: DiagCode.E_IO_AMBIGUOUS, remedy: "park" });
    expect(err instanceof CapcliDomainError).toBe(true);
    expect(err.exit_code).toBe(getDiagnosticExitCode(DiagCode.E_IO_AMBIGUOUS));
    expect(
      createCapcliError({
        code: "E_NEEDS_INPUT",
        remedy: "no active bundle for emit; run capcli verify && capcli apply",
        culprit: "caller",
      }).exit_code,
    ).toBe(EXIT_CODES.PARKED);
    expect(new UnimplementedError("x.y").feature).toBe("x.y");
    expect(Array.from(concatBytes([new Uint8Array([1, 2]), new Uint8Array([3])]))).toEqual([1, 2, 3]);
    expect(concatBytes([]).byteLength).toBe(0);
  });
});

describe("protocol parsers and auth", () => {
  test("parseCellRef, parseSignalTarget, and parseTargetPrefix enforce grammar", () => {
    expect(parseCellRef("order:123")).toEqual({ cell_id: "order", partition_key: "123" });
    expect(parseSignalTarget("order:a.b.submit")).toEqual({ kind: "cell", cell_id: "order", partition_key: "a.b", msg_name: "submit" });
    expect(parseSignalTarget("io.stripe.charge")).toEqual({ kind: "io", resource_id: "stripe", op: "charge" });
    expect(parseSignalTarget("topic.order.created")).toEqual({ kind: "topic", topic: "order.created" });
    expect(parseTargetPrefix("order")).toEqual({ kind: "cell", cell_id: "order", msg_name: "" });
    for (const bad of ["order.", ".foo", "order:", ":1", "order:a b", "order:a\nb"]) expect(() => parseCellRef(bad)).toThrow();
    for (const bad of ["a.b.c", "order.", "order.a b", "io.a.b.c", "io..b", "io.a.b c", "topic.", "topic..a", "topic.a."])
      expect(() => parseSignalTarget(bad)).toThrow();
    for (const bad of ["order.", ".foo", "io.bad", "topic."]) expect(() => parseTargetPrefix(bad)).toThrow();
    expect(parseTargetPrefix("order:1.2")).toEqual({ kind: "cell", cell_id: "order", partition_key: "1.2", msg_name: "" });
    expect(parseTargetPrefix("order:1.2", new Set(["2"]))).toEqual({ kind: "cell", cell_id: "order", partition_key: "1", msg_name: "2" });
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("fd12:3456::1")).toBe(true);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIp("0177.0.0.1")).toBe(true);
    expect(assertSnapshotId("snap_1700000000000_deadbeef")).toBe("snap_1700000000000_deadbeef");
    expect(() => assertSnapshotId("550e8400-e29b-41d4-a716-446655440000")).toThrow();
  });

  test("assertSafeRelativePath blocks traversal, control chars, and whitespace edges", () => {
    expect(assertSafeRelativePath("././foo/bar.ts")).toBe("foo/bar.ts");
    expect(assertSafeRelativePath(".env")).toBe(".env");
    for (const bad of ["", "./", "././", "../a", "a/../b", "a/./b", "/abs", "C:a", "a\\b", "a\0b", "a\nb", "a//b", "a/", " a", "a "])
      expect(() => assertSafeRelativePath(bad)).toThrow();
  });

  test("stripBearerPrefix is case-insensitive and fail-closed", () => {
    expect(stripBearerPrefix(undefined)).toBeUndefined();
    expect(stripBearerPrefix("   ")).toBeUndefined();
    expect(stripBearerPrefix("cap_123")).toBe("cap_123");
    expect(stripBearerPrefix("123raw")).toBe("123raw");
    expect(stripBearerPrefix("bearer  cap_123  ")).toBe("cap_123");
    expect(stripBearerPrefix("BEARER cap_123")).toBe("cap_123");
    for (const bad of ["Bearer", "Bearer   ", "Bearer a b", "Basic dXNlcjpwYXNz", "cap_1\n", "cap_1 extra"])
      expect(() => stripBearerPrefix(bad)).toThrow();
  });

  test("extractPartitionKeyFromPayload resists prototypes and -0", () => {
    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: "x" })).toBe("x");
    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: 0 })).toBe("0");
    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: -0 })).toBeUndefined();
    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: "a b\n" })).toBeUndefined();
    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "toString" }, {})).toBeUndefined();
    expect(extractPartitionKeyFromPayload({ mode: "singleton" }, { id: "x" })).toBeUndefined();
    expect(extractPartitionKeyFromPayload({ mode: "stateless" }, { id: "x" })).toBeUndefined();
  });
});

describe("protocol command specs and coercion", () => {
  test("subcommands block prototype keys and flag specs preserve invariants", () => {
    expect(pickOneOf(PERMIT_SUBCOMMANDS, "list")).toBe("list");
    expect(pickOneOf(DATA_SUBCOMMANDS, "blob-get")).toBe("blob-get");
    for (const bad of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(pickOneOf(PERMIT_SUBCOMMANDS, bad)).toBeUndefined();
      expect(pickOneOf(DATA_SUBCOMMANDS, bad)).toBeUndefined();
    }
    expect(findCliFlagSpec("permit", "--budget")).toBeUndefined();
    expect(findCliFlagSpec("permit", "--turn-budget")?.wire_key).toBe("turn_budget");
    expect(findCliFlagSpec("init", "--rpc-addr")?.wire_key).toBe("rpc_addr");
    expect(findCliFlagSpec("status", "--format")?.header_key).toBeUndefined();
    expect(findCliFlagSpec("emit", "--since")).toBeUndefined();
    expect(findCliFlagSpec("emit", "--if-state")?.wire_key).toBe("if_state");
    expect(findCliFlagSpec("status", "--state-dir")).toEqual({
      cli_flag: "--state-dir",
      wire_key: "state_dir",
      kind: "string",
      verbs: "universal",
      description: "state directory",
      value_hint: "<path>",
      cli_only: true,
      global_value: true,
    });
    expect(findCliFlagSpec("query", "--repair")?.kind).toBe("string");
    expect(findCliFlagSpec("query", "--repair")?.value_hint).toBe("<prefix>");
    expect(findCliFlagSpec("emit", "--dedup-key")?.value_rule).toBe("idempotency_key");
    expect(findCliFlagSpec("init", "--mirror")?.value_rule).toBe("mirror_uri");
    expect(findCliFlagSpec("status", "--format")?.global_value).toBe(true);
    expect(resolveCommandSpec("permit")?.required_wire_keys).toEqual(["sub"]);
    expect(resolveCommandSpec("bogus")).toBeUndefined();
    const seenFlags = new Set<string>();
    const seenWire = new Set<string>();
    const headers = new Map<string, string>();
    const allVerbs = CLI_COMMAND_SPECS.map((c) => c.verb);
    for (const spec of CLI_FLAG_SPECS) {
      expect(BANNED_FLAGS.includes(spec.cli_flag)).toBe(false);
      if (spec.header_key !== undefined) {
        const prev = headers.get(spec.header_key);
        expect(prev === undefined || prev === spec.wire_key).toBe(true);
        headers.set(spec.header_key, spec.wire_key);
      }
      for (const verb of spec.verbs === "universal" ? allVerbs : spec.verbs) {
        expect(seenFlags.has(`${verb}:${spec.cli_flag}`)).toBe(false);
        expect(seenWire.has(`${verb}:${spec.wire_key}`)).toBe(false);
        seenFlags.add(`${verb}:${spec.cli_flag}`);
        seenWire.add(`${verb}:${spec.wire_key}`);
      }
    }
  });

  test("coerceCliFlagValueCore validates numbers, lists, booleans, enums, and dist loads", async () => {
    const limit = findCliFlagSpec("inspect", "--limit");
    const rights = findCliFlagSpec("permit", "--rights");
    const dryRun = findCliFlagSpec("emit", "--dry-run");
    const env = findCliFlagSpec("status", "--env");
    if (!limit || !rights || !dryRun || !env) throw new Error("missing flag specs");
    expect(coerceCliFlagValueCore(limit, "20")).toBe(20);
    for (const bad of ["", "   ", "-0", -0, "0x10", "1e5", "1.5", "0", "-1", "999999999999999999999999999", Number.POSITIVE_INFINITY])
      expect(() => coerceCliFlagValueCore(limit, bad)).toThrow();
    const parsedRights = coerceCliFlagValueCore(rights, " view:a , emit:b ");
    expect(parsedRights).toEqual(["view:a", "emit:b"]);
    expect(typeof parsedRights === "object" && parsedRights !== null && Object.isFrozen(parsedRights)).toBe(true);
    expect(() => coerceCliFlagValueCore(rights, "view:a,emit:b,")).toThrow(/without empty items/);
    expect(() => coerceCliFlagValueCore(rights, ["ok", "ok"])).toThrow(/duplicate items/);
    expect(() => coerceCliFlagValueCore(rights, ["ok", 1])).toThrow();
    expect(coerceCliFlagValueCore(dryRun, "true")).toBe(true);
    expect(() => coerceCliFlagValueCore(dryRun, "yes")).toThrow();
    expect(() => coerceCliFlagValueCore(env, "staging")).toThrow();
    expect(isOutputFormat("compact")).toBe(true);
    expect(isOutputFormat("xml")).toBe(false);
    expect(isOutputFormat(undefined)).toBe(false);
    expect(Object.keys(await import("../src/index.js")).length).toBeGreaterThan(0);
  });

  test("CAPCLI_VERSION matches the cli package version", () => {
    const pkg = parseJcs(readFileSync(new URL("../../cli/package.json", import.meta.url), "utf8"));
    if (!isJcsObject(pkg)) throw new Error("cli package.json must be an object");
    expect<string>(CAPCLI_VERSION).toBe(
      decodeStruct({ version: pkg["version"] }, { version: { kind: "string" } }, { label: "pkg" }).version,
    );
    expect(CAPCLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("system manifest limits", () => {
  const manifestWithWebhookBytes = (bytes: number): string =>
    JSON.stringify({
      capcli_version: "1.0.0",
      limits: { ...DEFAULT_SYSTEM_LIMITS, max_webhook_payload_bytes: bytes },
      blobs: DEFAULT_SYSTEM_BLOBS,
    });

  test("max_webhook_payload_bytes accepts the default and the frozen ceiling", () => {
    expect(parseSystemManifest(manifestWithWebhookBytes(1_048_576)).limits.max_webhook_payload_bytes).toBe(1_048_576);
    expect(parseSystemManifest(manifestWithWebhookBytes(FROZEN_LIMITS.MAX_RPC_BYTES)).limits.max_webhook_payload_bytes).toBe(
      FROZEN_LIMITS.MAX_RPC_BYTES,
    );
  });

  test("max_webhook_payload_bytes rejects 1e18 and non-integers as E_CONTRACT_VIOLATION", () => {
    for (const bad of [1e18, FROZEN_LIMITS.MAX_RPC_BYTES + 1, 1.5, 0, -1]) {
      let caught: CapcliDomainError | undefined;
      try {
        parseSystemManifest(manifestWithWebhookBytes(bad));
      } catch (err) {
        if (err instanceof CapcliDomainError) caught = err;
      }
      expect(caught?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(caught?.diagnostic.remedy ?? "").toContain(
        `limits.max_webhook_payload_bytes must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`,
      );
    }
  });
});
