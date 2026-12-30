import { describe, expect, test } from "bun:test";
import type { CapsResult } from "@capcli/protocol";
import type { CapcliVerb } from "@capcli/protocol";
import { renderHelpTextCore } from "@capcli/protocol";
import { parseShellInvocation } from "../src/cli-parse.core.js";
import { HELP_ENV_LINES } from "../src/control-emit.wire.js";
import { formatCapsResult } from "../src/format.core.js";

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

describe("init --profile/--template cli", () => {
  test("parses profile and template as init wire args", () => {
    expect(parseShellInvocation(["init", "--profile", "knowledge-graph"]).wireArgs["profile"]).toBe("knowledge-graph");
    expect(parseShellInvocation(["init", "--template", "./tpl", "--dry-run"]).wireArgs["template"]).toBe("./tpl");
    expect(parseShellInvocation(["init", "--profile=observability"]).wireArgs["profile"]).toBe("observability");
  });

  test("rejects profile/template on other verbs and combined", () => {
    expect(() => parseShellInvocation(["status", "--profile", "minimal"])).toThrow();
    expect(() => parseShellInvocation(["verify", "--template", "./tpl"])).toThrow();
    expect(() => parseShellInvocation(["init", "--profile", "minimal", "--template", "./tpl"])).toThrow();
    expect(() => parseShellInvocation(["init", "--profile", "nope"])).toThrow();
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
