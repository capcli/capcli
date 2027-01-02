import { describe, expect, test } from "bun:test";
import type { CapsResult } from "@capcli/protocol";
import type { CapcliVerb } from "@capcli/protocol";
import { HELP_ENV_LINES, renderHelpTextCore } from "../src/cli-help.core.js";
import { parseArgv } from "../src/cli-parse.core.js";
import { formatCapsResult } from "../src/format.core.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

describe("init --profile/--template cli", () => {
  test("parses profile and template as init wire args", () => {
    expect(runOf(["init", "--profile", "knowledge-graph"]).transport.args["profile"]).toBe("knowledge-graph");
    expect(runOf(["init", "--template", "./tpl", "--dry-run"]).transport.args["template"]).toBe("./tpl");
    expect(runOf(["init", "--profile=observability"]).transport.args["profile"]).toBe("observability");
  });

  test("rejects profile/template on other verbs and combined", () => {
    expect(() => runOf(["status", "--profile", "minimal"])).toThrow();
    expect(() => runOf(["verify", "--template", "./tpl"])).toThrow();
    expect(() => runOf(["init", "--profile", "minimal", "--template", "./tpl"])).toThrow();
    expect(() => runOf(["init", "--profile", "nope"])).toThrow();
  });

  test("surfaces profile/template in init help only", () => {
    const initHelp = buildCliHelpText("init");
    expect(initHelp).toContain("--profile");
    expect(initHelp).toContain("--template");
    expect(initHelp).toContain("knowledge-graph");
    for (const verb of ["status", "verify", "up", "query"] as const) {
      expect(buildCliHelpText(verb)).not.toContain("--profile");
      expect(buildCliHelpText(verb)).not.toContain("--template");
    }
  });
});

describe("caps format last_exit_code", () => {
  const caps = (servers: CapsResult["servers"]): CapsResult => ({
    attention_only: false,
    cells: [],
    cells_total: 0,
    has_more: false,
    views: [],
    resources: [],
    pending_applies: [],
    servers,
  });

  test("renders last_exit_code for down servers only", () => {
    const width = (text: string): number => text.length;
    const down = formatCapsResult(
      caps([{ id: "graph", status: "down", lag_commit_seq: 2, quarantined_count: 0, degraded: false, last_exit_code: 137 }]),
      width,
      "capcli status --caps",
    );
    expect(down).toContain("graph  down");
    expect(down).toContain("last_exit_code 137");
    const up = formatCapsResult(
      caps([{ id: "graph", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false, last_exit_code: 137 }]),
      width,
      "capcli status --caps",
    );
    expect(up).not.toContain("last_exit_code");
  });
});
