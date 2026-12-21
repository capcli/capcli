import { describe, expect, test } from "bun:test";
import {
  SYSTEM_MANIFEST_VERSION,
  TRANSPORT_HEADERS,
  buildHelpText,
  isOutputFormat,
  isPlainObject,
  parseJcs,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import type { InspectTurnResult, VerbResult } from "@capcli/surface";
import { extractCapcliShellArgsCore, parseMcpHttpAddrCore, rejectBannedFlagsCore } from "../src/flags.core.js";
import { formatControlResultCore, formatInspectTurnCore, formatSurfaceResultCore } from "../src/format.core.js";
import { renderScaffoldFromCorrCore, renderWorkspaceManifestCore, renderWorktreeTsconfigCore } from "../src/scaffold.core.js";

const noWidth = (): number => 1;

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
    expect(parseMcpHttpAddrCore("localhost:9000/api")).toEqual({ hostname: "localhost", port: 9000, path: "/api" });
    expect(() => parseMcpHttpAddrCore("https://x:1")).toThrow(/--mcp-addr/);
    expect(() => parseMcpHttpAddrCore(":0")).toThrow(/--mcp-addr/);
  });
});

describe("help text comes from protocol buildHelpText", () => {
  test("verb help lists usage and real flags", () => {
    const help = buildHelpText("status");
    expect(help).toContain("capcli status");
    expect(help).toContain("--caps");
    expect(help).not.toContain('"help":true');
    expect(help).not.toContain("TODO");
  });
  test("general help enumerates every CLI verb", () => {
    const help = buildHelpText();
    expect(help).toContain("Usage: capcli <verb>");
    for (const verb of ["status", "inspect", "emit", "query", "verify", "apply", "permit", "init", "up", "down"])
      expect(help).toContain(verb);
  });
  test("bare help shell no longer fabricates a {help:true} stub", () => {
    expect(() => extractCapcliShellArgsCore(["--help"])).toThrow();
    const fmtShell = extractCapcliShellArgsCore(["status", "--format", "json"]);
    expect(fmtShell.headers[TRANSPORT_HEADERS.EXPLICIT_FORMAT]).toBe("1");
    expect(fmtShell.wireArgs["format"]).toBe("json");
  });
});
