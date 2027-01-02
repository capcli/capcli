import { describe, expect, test } from "bun:test";
import { type CapsResult, type VerbResult, buildTransportCommands } from "@capcli/protocol";
import { parseArgv } from "../src/cli-parse.core.js";
import { formatCapsResult, formatControlResult, formatSurfaceResult } from "../src/format.core.js";
import { prepareMcpToolCall, transformMcpTools } from "../src/mcp.wire.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const width = (text: string): number => text.length;

const caps: CapsResult = {
  attention_only: false,
  cells: [
    {
      id: "kb__node",
      schema_ver: 1,
      summary: "Node",
      retired: false,
      rows: 5,
      status_counts: {},
      quarantined: 0,
      dlq: 0,
      can_invoke: { covered: 1, total: 1 },
    },
  ],
  cells_total: 1,
  has_more: false,
  views: ["kb__nodes"],
  resources: [{ id: "kb__api", ops_count: 1, ambiguous: 0 }],
  pending_applies: [],
  servers: [],
  modules: [
    { id: "kb", cells_total: 2, exported_cells: 1, quarantined: 2, dlq: 1, ambiguous: 5 },
    { id: "wf", cells_total: 2, exported_cells: 1, quarantined: 0, dlq: 0, ambiguous: 0 },
  ],
  module_filter: "kb",
};

describe("client --module wiring", () => {
  test("runOf routes --module through protocol flag specs into ParsedCommand", () => {
    const shell = runOf(["status", "--caps", "--module", "kb"]);
    expect(shell.wire_args["module"]).toBe("kb");
    expect(shell.command.verb).toBe("status");
    if (shell.command.verb === "status") {
      expect(shell.command.options.caps).toBe(true);
      expect(shell.command.options.module).toBe("kb");
    }
    const eq = runOf(["status", "--caps", "--module=wf", "--format", "json"]);
    expect(eq.wire_args["module"]).toBe("wf");
    expect(eq.format).toBe("json");
    const human = runOf(["status", "--caps", "--module", "kb", "--format", "human"]);
    expect(human.format).toBe("human");
    const compact = runOf(["status", "--caps", "--module", "kb", "--format", "compact"]);
    expect(compact.format).toBe("compact");
  });

  test("--module without --caps and malformed module ids reject", () => {
    expect(() => runOf(["status", "--module", "kb"])).toThrow(/--module requires --caps/);
    expect(() => runOf(["status", "--caps", "--module", "kb__node"])).toThrow(/module id/);
    expect(() => runOf(["emit", "app.ping", "--module", "kb"])).toThrow(/--module/);
  });

  test("MCP status tool exposes module from the same flag table", () => {
    const tools = transformMcpTools(buildTransportCommands());
    const status = tools.find((tool) => tool.name === "status");
    expect(status?.inputSchema.properties?.["module"]).toEqual(expect.objectContaining({ type: "string" }));
    const cmd = buildTransportCommands().find((entry) => entry.name === "status");
    if (cmd === undefined) throw new Error("status command missing");
    expect(prepareMcpToolCall(cmd, { caps: true, module: "kb" }).args).toEqual({ caps: true, module: "kb" });
  });

  test("human and compact formatters render module rows and filter; json data carries them verbatim", () => {
    const human = formatCapsResult(caps, width, "capcli status --caps");
    expect(human).toContain("module: kb");
    expect(human).toContain("modules (2)");
    expect(human).toContain("kb  cells 1/2 exported  quarantined 2  dlq 1  ambiguous 5");
    expect(human).toContain("wf  cells 1/2 exported");
    expect(human).not.toContain("kb__secret");

    const result: VerbResult = {
      ok: true,
      verb: "status",
      state_modified: false,
      data: {
        module_filter: "kb",
        modules: [{ id: "kb", cells_total: 2, exported_cells: 1, quarantined: 2, dlq: 1, ambiguous: 5 }],
      },
      presentation: { kind: "caps", value: caps },
      next_command: "capcli status --caps",
    };
    expect(formatSurfaceResult(result, false, width)).toContain("modules (2)");
    const compact = formatControlResult(result, false, width);
    expect(compact).toContain('module_filter="kb"');
    expect(compact).toContain('"id":"kb"');
    expect(JSON.stringify(result.data)).toContain('"module_filter":"kb"');
    expect(JSON.stringify(result.data)).toContain('"exported_cells":1');
  });
});
