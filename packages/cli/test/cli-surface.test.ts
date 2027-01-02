import { describe, expect, test } from "bun:test";
import {
  type ClientInvocation,
  HELP_ENV_LINES,
  formatControlResult,
  formatInspectTurn,
  formatSurfaceResult,
  parseArgv,
  parseMcpHttpAddr,
  renderHelpTextCore,
  scanOutputFormat,
} from "@capcli/client";
import {
  CapcliDomainError,
  type CapcliVerb,
  DiagCode,
  type InspectTurnResult,
  SYSTEM_MANIFEST_VERSION,
  TRANSPORT_HEADERS,
  type VerbResult,
  isJcsObject,
  isOutputFormat,
  parseJcs,
} from "@capcli/protocol";
import { normalizeTurnsLimitCore, renderScaffoldFromCorr, renderWorkspaceManifest, renderWorktreeTsconfig } from "@capcli/surface";

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

const noWidth = (): number => 1;

const invocationOf = (argv: readonly string[]): ClientInvocation => {
  const action = parseArgv(argv);
  if (action.kind !== "run") throw new Error(`expected run action for ${argv.join(" ")}`);
  return action.invocation;
};

const diagnosticOf = <T>(fn: () => T): CapcliDomainError["diagnostic"] => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic;
    throw err;
  }
  throw new Error("expected throw");
};

describe("scaffold emits the flattened worktree layout", () => {
  test("tsconfig paths point at flattened sdk/protocol files, no contracts package", () => {
    const root = parseJcs(renderWorktreeTsconfig());
    if (!isJcsObject(root)) throw new Error("expected tsconfig object");
    const compilerOptions = root["compilerOptions"];
    if (!isJcsObject(compilerOptions)) throw new Error("expected compilerOptions object");
    const paths = compilerOptions["paths"];
    if (!isJcsObject(paths)) throw new Error("expected paths object");
    expect(paths["@capcli/sdk"]).toEqual(["./.capcli/worktree/sdk/index.d.ts", "./.capcli/worktree/sdk/index.ts"]);
    expect(paths["@capcli/protocol"]).toEqual(["./.capcli/worktree/protocol/index.d.ts", "./.capcli/worktree/protocol/index.ts"]);
    expect(paths["@capcli/contracts"]).toBeUndefined();
    expect(JSON.stringify(paths)).not.toContain("@capcli/contracts");
    expect(JSON.stringify(paths)).not.toContain("sdk/sdk");
  });
  test("workspace manifest stamps SYSTEM_MANIFEST_VERSION", () => {
    const manifest = parseJcs(renderWorkspaceManifest());
    if (!isJcsObject(manifest)) throw new Error("expected manifest object");
    expect(manifest["capcli_version"]).toBe(SYSTEM_MANIFEST_VERSION);
    expect(manifest["capcli_version"]).toBe("1.0.0");
  });
  test("fixture renderer preserves the actual effect kinds of the corr", () => {
    const code = renderScaffoldFromCorr(
      { target: "ledger.append", input: { id: "1" }, effects: [{ kind: "Mutate" }, { kind: "Send" }] },
      "fixture",
      "corr-9",
      ["Mutate", "Send"],
    );
    expect(code).toContain('expect_effects: [{ kind: "Mutate" }, { kind: "Send" }]');
    expect(code).not.toContain("expect_effects: []");
  });
  test("cell renderer embeds captured payload shape with preserved kinds", () => {
    const code = renderScaffoldFromCorr({ target: "c.m", input: {}, effects: [{ kind: "Mutate" }] }, "cell", "corr-1", ["Mutate"]);
    expect(code).toContain('expect_effects: [{ kind: "Mutate" }]');
    expect(code).toContain('import { cell, s } from "@capcli/sdk"');
  });
});

describe("format.core keeps non-TTY output lossless", () => {
  const longToken = "tok".repeat(60);
  test("non-TTY control result never truncates JSON values", () => {
    const result: VerbResult = {
      ok: true,
      verb: "permit",
      state_modified: false,
      data: { token: longToken },
      next_command: "capcli status",
    };
    const text = formatControlResult(result, false, noWidth);
    expect(text).toContain(longToken);
  });
  test("inspect turn prints next_command exactly once", () => {
    const turn: InspectTurnResult = {
      turn_id: "t1",
      signal_id: "s1",
      corr_id: "c1",
      target: "ledger.append",
      cell_type: "ledger",
      scope_key: "*",
      permit_id: "p1",
      outcome: "committed",
      error_code: null,
      duration_ms: 3,
      budget_spent: 1,
      pre_state_json: null,
      state_diff_json: null,
      remedy: "re-read view",
      next_command: "capcli status --caps",
    };
    const text = formatInspectTurn(turn, noWidth);
    expect(text.match(/capcli status --caps/g)?.length).toBe(1);
    expect(text).toContain("re-read view");
  });
  test("formatSurfaceResult renders every presentation kind without casts", () => {
    const turn: InspectTurnResult = {
      turn_id: "t",
      signal_id: "s",
      corr_id: "c",
      target: "x.y",
      cell_type: "x",
      scope_key: "*",
      permit_id: "p",
      outcome: "committed",
      error_code: null,
      duration_ms: 0,
      budget_spent: 0,
      pre_state_json: null,
      state_diff_json: null,
      remedy: "r",
      next_command: "capcli status",
    };
    const base: VerbResult = { ok: true, verb: "inspect", state_modified: false, data: {}, next_command: "capcli status" };
    expect(formatSurfaceResult({ ...base, presentation: { kind: "inspect_turn", value: turn } }, false, noWidth)).toContain(
      "outcome: committed",
    );
    expect(
      formatSurfaceResult(
        { ...base, presentation: { kind: "drift", value: [{ kind: "cell", id: "ledger", change: "added", detail: "field added" }] } },
        false,
        noWidth,
      ),
    ).toContain("added");
    expect(formatSurfaceResult(base, false, noWidth)).toContain("next:");
  });
});

describe("shell flag parsing and banned flags", () => {
  test("parseArgv coerces typed flags and maps positionals", () => {
    const shell = invocationOf(["inspect", "ledger", "--turns", "--limit", "7", "--format", "json"]);
    expect(shell.verb).toBe("inspect");
    expect(shell.transport.args["turns"]).toBe(true);
    expect(shell.transport.args["limit"]).toBe(7);
    expect(shell.transport.sync.format).toBe("json");
    expect(isOutputFormat("json")).toBe(true);
  });
  test("banned flags scan before -- and report the offending token", () => {
    expect(() => parseArgv(["status", "--force", "x"])).toThrow(/banned flag/);
    expect(() => parseArgv(["emit", "--", "--force"])).not.toThrow();
    expect(() => parseArgv(["status"])).not.toThrow();
  });
  test("parseMcpHttpAddr accepts host:port forms and rejects bad protocols", () => {
    expect(parseMcpHttpAddr(":9876")).toEqual({ hostname: "127.0.0.1", port: 9876 });
    expect(parseMcpHttpAddr("localhost:9000")).toEqual({ hostname: "localhost", port: 9000 });
    expect(parseMcpHttpAddr(":0")).toEqual({ hostname: "127.0.0.1", port: 0 });
    expect(() => parseMcpHttpAddr("localhost:9000/api")).toThrow(/--mcp-addr/);
    expect(() => parseMcpHttpAddr("https://x:1")).toThrow(/--mcp-addr/);
  });
});

describe("help text comes from generated surface help", () => {
  test("verb help lists usage and real flags", () => {
    const help = buildCliHelpText("status");
    expect(help).toContain("capcli status");
    expect(help).toContain("--caps");
    expect(help).not.toContain('"help":true');
    expect(help).not.toContain("TODO");
  });
  test("general help enumerates every CLI verb", () => {
    const help = buildCliHelpText();
    expect(help).toContain("Usage: capcli [--format <compact|json|human>] [--state-dir <path>] <verb> [args] [flags]");
    for (const verb of ["status", "inspect", "emit", "query", "verify", "apply", "permit", "init", "up", "down", "mcp", "data"])
      expect(help).toContain(verb);
  });
  test("bare help shell no longer fabricates a {help:true} stub", () => {
    expect(parseArgv(["--help"]).kind).toBe("help");
    const fmtShell = invocationOf(["status", "--format", "json"]);
    expect(fmtShell.transport.headers?.[TRANSPORT_HEADERS.EXPLICIT_FORMAT]).toBe("1");
    expect(fmtShell.transport.sync.format).toBe("json");
  });
  test("general help mentions --version and emit help carries --wait exit semantics", () => {
    expect(buildCliHelpText()).toContain("--version");
    const help = buildCliHelpText("emit");
    expect(help).toContain("settled exit 0");
    expect(help).toContain("dead_lettered/rejected typed nonzero");
    expect(help).toContain("parked/timeout exit 6 E_WAIT_PARKED");
  });
});

describe("shell misuse classification and required args", () => {
  test("unknown verb is E_CONTRACT_VIOLATION listing valid verbs", () => {
    const diag = diagnosticOf(() => invocationOf(["bogus"]));
    expect(diag.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag.remedy).toContain("unknown verb");
    expect(diag.remedy).toContain("query");
    expect(diag.remedy).toContain("emit");
    expect(diag.next_command).toBe("capcli --help");
  });
  test("unknown/wrong-verb flags are E_CONTRACT_VIOLATION; only genuinely banned stay E_BANNED_FLAG", () => {
    expect(diagnosticOf(() => invocationOf(["status", "--bogus"])).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diagnosticOf(() => invocationOf(["status", "-x"])).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diagnosticOf(() => invocationOf(["query", "ledger", "--if-state", "tok"])).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diagnosticOf(() => parseArgv(["status", "--force"])).code).toBe(DiagCode.E_BANNED_FLAG);
    expect(diagnosticOf(() => invocationOf(["emit", "cell.msg", "--since", "v:1"])).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
  test("missing required positionals are E_NEEDS_INPUT with user-facing usage", () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["query"], "capcli query <view> [params-json]"],
      [["inspect"], "capcli inspect <target>"],
      [["permit"], "capcli permit <subcommand>"],
      [["data"], "capcli data <subcommand>"],
      [["emit"], "capcli emit <target> [payload-json]"],
    ];
    for (const [argv, usage] of cases) {
      const diag = diagnosticOf(() => invocationOf(argv));
      expect(diag.code).toBe(DiagCode.E_NEEDS_INPUT);
      expect(diag.remedy).toContain(usage);
    }
  });
  test("emit target alternatives satisfy the emit usage check", () => {
    expect(invocationOf(["emit", "cell.msg"]).verb).toBe("emit");
    expect(invocationOf(["emit", "--target", "cell.msg"]).transport.args["target"]).toBe("cell.msg");
    expect(invocationOf(["emit", "--fixture", "seed"]).transport.args["fixture"]).toBe("seed");
    expect(invocationOf(["emit", "--replay-dlq", "sig-1"]).transport.args["replay_dlq"]).toBe("sig-1");
  });
  test("format scan and version scan run before shell parse", () => {
    expect(scanOutputFormat(["status", "--format", "json"])).toBe("json");
    expect(scanOutputFormat(["status", "--format=json"])).toBe("json");
    expect(scanOutputFormat(["status", "--format", "json", "--format=compact"])).toBe("json");
    expect(scanOutputFormat(["status", "--format", "compact", "--format=json"])).toBe("json");
    expect(scanOutputFormat(["status", "--format", "xml"])).toBeUndefined();
    expect(scanOutputFormat(["emit", "cell.msg", "--", "--format", "json"])).toBeUndefined();
    expect(parseArgv(["--version"]).kind).toBe("version");
    expect(parseArgv(["-V"]).kind).toBe("version");
    expect(() => parseArgv(["status", "--version"])).toThrow();
    expect(parseArgv(["emit", "cell.msg", "--", "--version"]).kind).toBe("run");
    expect(parseArgv(["status"]).kind).toBe("run");
  });
  test("inspect turns limit rejects above the view row cap instead of clamping", () => {
    expect(normalizeTurnsLimitCore(undefined)).toBe(20);
    expect(normalizeTurnsLimitCore(200)).toBe(200);
    expect(diagnosticOf(() => normalizeTurnsLimitCore(201)).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diagnosticOf(() => normalizeTurnsLimitCore(0)).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});
