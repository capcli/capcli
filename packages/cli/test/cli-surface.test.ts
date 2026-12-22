import { describe, expect, test } from "bun:test";
import {
  CapcliDomainError,
  SYSTEM_MANIFEST_VERSION,
  TRANSPORT_HEADERS,
  isOutputFormat,
  isPlainObject,
  parseJcs,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { type InspectTurnResult, type VerbResult, buildCliHelpTextCore, normalizeTurnsLimitCore } from "@capcli/surface";
import {
  extractCapcliShellArgsCore,
  parseMcpHttpAddrCore,
  rejectBannedFlagsCore,
  scanOutputFormatCore,
  wantsVersionCore,
} from "../src/flags.core.js";
import { formatControlResultCore, formatInspectTurnCore, formatSurfaceResultCore } from "../src/format.core.js";
import { renderScaffoldFromCorrCore, renderWorkspaceManifestCore, renderWorktreeTsconfigCore } from "../src/scaffold.core.js";

const noWidth = (): number => 1;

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
  test("tsconfig paths point at flattened sdk/protocol/contracts files", () => {
    const root = parseJcs(renderWorktreeTsconfigCore());
    if (!isPlainObject(root)) throw new Error("expected tsconfig object");
    const paths = reqPlainObj(reqPlainObj(root, "compilerOptions"), "paths");
    expect(reqStrArr(paths, "@capcli/sdk")).toEqual(["./.capcli/worktree/sdk/index.d.ts", "./.capcli/worktree/sdk/index.ts"]);
    expect(reqStrArr(paths, "@capcli/protocol")).toEqual([
      "./.capcli/worktree/protocol/index.d.ts",
      "./.capcli/worktree/protocol/index.ts",
    ]);
    expect(reqStrArr(paths, "@capcli/contracts")).toEqual(["./.capcli/worktree/contracts.d.ts"]);
    expect(JSON.stringify(paths)).not.toContain("sdk/sdk");
  });
  test("workspace manifest stamps SYSTEM_MANIFEST_VERSION", () => {
    const manifest = parseJcs(renderWorkspaceManifestCore());
    if (!isPlainObject(manifest)) throw new Error("expected manifest object");
    expect(reqStr(manifest, "capcli_version")).toBe(SYSTEM_MANIFEST_VERSION);
    expect(reqStr(manifest, "capcli_version")).toBe("1");
  });
  test("fixture renderer preserves the actual effect kinds of the corr", () => {
    const code = renderScaffoldFromCorrCore(
      { target: "ledger.append", input: { id: "1" }, effects: [{ kind: "Mutate" }, { kind: "Send" }] },
      "fixture",
      "corr-9",
      ["Mutate", "Send"],
    );
    expect(code).toContain('expectEffects: [{ kind: "Mutate" }, { kind: "Send" }]');
    expect(code).not.toContain("expectEffects: []");
  });
  test("cell renderer embeds captured payload shape with preserved kinds", () => {
    const code = renderScaffoldFromCorrCore({ target: "c.m", input: {}, effects: [{ kind: "Mutate" }] }, "cell", "corr-1", ["Mutate"]);
    expect(code).toContain('expectEffects: [{ kind: "Mutate" }]');
    expect(code).toContain('import { cell, s } from "@capcli/sdk"');
  });
});

describe("format.core keeps non-TTY output lossless", () => {
  const longToken = "tok".repeat(60);
  test("non-TTY control result never truncates JSON values", () => {
    const result: VerbResult = {
      verb: "permit",
      stateModified: false,
      data: { token: longToken },
      nextCommand: "capcli status",
    };
    const text = formatControlResultCore(result, false, noWidth);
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
    const text = formatInspectTurnCore(turn, noWidth);
    expect(text.match(/capcli status --caps/g)?.length).toBe(1);
    expect(text).toContain("re-read view");
  });
  test("formatSurfaceResultCore renders every presentation kind without casts", () => {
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
    const base: VerbResult = { verb: "inspect", stateModified: false, data: {}, nextCommand: "capcli status" };
    expect(formatSurfaceResultCore({ ...base, presentation: { kind: "inspect_turn", value: turn } }, false, noWidth)).toContain(
      "outcome: committed",
    );
    expect(
      formatSurfaceResultCore(
        { ...base, presentation: { kind: "drift", value: [{ kind: "cell", id: "ledger", change: "added", detail: "field added" }] } },
        false,
        noWidth,
      ),
    ).toContain("added");
    expect(formatSurfaceResultCore(base, false, noWidth)).toContain("next:");
  });
});

describe("shell flag parsing and banned flags", () => {
  test("extractCapcliShellArgsCore coerces typed flags and maps positionals", () => {
    const shell = extractCapcliShellArgsCore(["inspect", "ledger", "--turns", "--limit", "7", "--format", "json"]);
    expect(shell.verb).toBe("inspect");
    expect(shell.wireArgs["turns"]).toBe(true);
    expect(shell.wireArgs["limit"]).toBe(7);
    expect(shell.format).toBe("json");
    expect(isOutputFormat("json")).toBe(true);
  });
  test("rejectBannedFlagsCore scans before -- and reports the offending token", () => {
    expect(() => rejectBannedFlagsCore(["status", "--force", "x"])).toThrow(/banned flag/);
    expect(() => rejectBannedFlagsCore(["emit", "--", "--force"])).not.toThrow();
    expect(() => rejectBannedFlagsCore(["status"])).not.toThrow();
  });
  test("parseMcpHttpAddrCore accepts host:port forms and rejects bad protocols", () => {
    expect(parseMcpHttpAddrCore(":9876")).toEqual({ hostname: "127.0.0.1", port: 9876 });
    expect(parseMcpHttpAddrCore("localhost:9000")).toEqual({ hostname: "localhost", port: 9000 });
    expect(parseMcpHttpAddrCore(":0")).toEqual({ hostname: "127.0.0.1", port: 0 });
    expect(() => parseMcpHttpAddrCore("localhost:9000/api")).toThrow(/--mcp-addr/);
    expect(() => parseMcpHttpAddrCore("https://x:1")).toThrow(/--mcp-addr/);
  });
});

describe("help text comes from generated surface help", () => {
  test("verb help lists usage and real flags", () => {
    const help = buildCliHelpTextCore("status");
    expect(help).toContain("capcli status");
    expect(help).toContain("--caps");
    expect(help).not.toContain('"help":true');
    expect(help).not.toContain("TODO");
  });
  test("general help enumerates every CLI verb", () => {
    const help = buildCliHelpTextCore();
    expect(help).toContain("Usage: capcli [--format <compact|json|human>] [--state-dir <path>] <verb> [args] [flags]");
    for (const verb of ["status", "inspect", "emit", "query", "verify", "apply", "permit", "init", "up", "down", "mcp", "data"])
      expect(help).toContain(verb);
  });
  test("bare help shell no longer fabricates a {help:true} stub", () => {
    expect(() => extractCapcliShellArgsCore(["--help"])).toThrow();
    const fmtShell = extractCapcliShellArgsCore(["status", "--format", "json"]);
    expect(fmtShell.headers[TRANSPORT_HEADERS.EXPLICIT_FORMAT]).toBe("1");
    expect(fmtShell.wireArgs["format"]).toBe("json");
  });
  test("general help mentions --version and emit help carries --wait exit semantics", () => {
    expect(buildCliHelpTextCore()).toContain("--version");
    const help = buildCliHelpTextCore("emit");
    expect(help).toContain("settled exit 0");
    expect(help).toContain("dead_lettered/rejected typed nonzero");
    expect(help).toContain("parked/timeout exit 6 E_WAIT_PARKED");
  });
});

describe("shell misuse classification and required args", () => {
  test("unknown verb is E_CONTRACT_VIOLATION listing valid verbs", () => {
    const diag = diagnosticOf(() => extractCapcliShellArgsCore(["bogus"]));
    expect(diag.code).toBe("E_CONTRACT_VIOLATION");
    expect(diag.remedy).toContain("unknown verb");
    expect(diag.remedy).toContain("query");
    expect(diag.remedy).toContain("emit");
    expect(diag.next_command).toBe("capcli --help");
  });
  test("unknown/wrong-verb flags are E_CONTRACT_VIOLATION; only genuinely banned stay E_BANNED_FLAG", () => {
    expect(diagnosticOf(() => extractCapcliShellArgsCore(["status", "--bogus"])).code).toBe("E_CONTRACT_VIOLATION");
    expect(diagnosticOf(() => extractCapcliShellArgsCore(["status", "-x"])).code).toBe("E_CONTRACT_VIOLATION");
    expect(diagnosticOf(() => extractCapcliShellArgsCore(["query", "ledger", "--if-state", "tok"])).code).toBe("E_CONTRACT_VIOLATION");
    expect(diagnosticOf(() => rejectBannedFlagsCore(["status", "--force"])).code).toBe("E_BANNED_FLAG");
    expect(diagnosticOf(() => extractCapcliShellArgsCore(["emit", "cell.msg", "--since", "v:1"])).code).toBe("E_CONTRACT_VIOLATION");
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
      const diag = diagnosticOf(() => extractCapcliShellArgsCore(argv));
      expect(diag.code).toBe("E_NEEDS_INPUT");
      expect(diag.remedy).toContain(usage);
    }
  });
  test("emit target alternatives satisfy the emit usage check", () => {
    expect(extractCapcliShellArgsCore(["emit", "cell.msg"]).verb).toBe("emit");
    expect(extractCapcliShellArgsCore(["emit", "--target", "cell.msg"]).wireArgs["target"]).toBe("cell.msg");
    expect(extractCapcliShellArgsCore(["emit", "--fixture", "seed"]).wireArgs["fixture"]).toBe("seed");
    expect(extractCapcliShellArgsCore(["emit", "--replay-dlq", "sig-1"]).wireArgs["replay_dlq"]).toBe("sig-1");
  });
  test("format scan and version scan run before shell parse", () => {
    expect(scanOutputFormatCore(["status", "--format", "json"])).toBe("json");
    expect(scanOutputFormatCore(["status", "--format=json"])).toBe("json");
    expect(scanOutputFormatCore(["status", "--format", "json", "--format=compact"])).toBe("json");
    expect(scanOutputFormatCore(["status", "--format", "compact", "--format=json"])).toBe("json");
    expect(scanOutputFormatCore(["status", "--format", "xml"])).toBeUndefined();
    expect(scanOutputFormatCore(["emit", "cell.msg", "--", "--format", "json"])).toBeUndefined();
    expect(wantsVersionCore(["--version"])).toBe(true);
    expect(wantsVersionCore(["-V"])).toBe(true);
    expect(wantsVersionCore(["status", "--version"])).toBe(true);
    expect(wantsVersionCore(["emit", "cell.msg", "--", "--version"])).toBe(false);
    expect(wantsVersionCore(["status"])).toBe(false);
  });
  test("inspect turns limit rejects above the view row cap instead of clamping", () => {
    expect(normalizeTurnsLimitCore(undefined)).toBe(20);
    expect(normalizeTurnsLimitCore(200)).toBe(200);
    expect(diagnosticOf(() => normalizeTurnsLimitCore(201)).code).toBe("E_CONTRACT_VIOLATION");
    expect(diagnosticOf(() => normalizeTurnsLimitCore(0)).code).toBe("E_CONTRACT_VIOLATION");
  });
});
