import { describe, expect, test } from "bun:test";
import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  DiagCode,
  type TransportApp,
  buildTransportCommands,
  decodeTransportResult,
  encodeTransportResult,
  specAppliesToVerb,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { HELP_ENV_LINES, renderHelpTextCore } from "../src/cli-help.core.js";
import { parseArgv } from "../src/cli-parse.core.js";
import { serveTransportCli } from "../src/shell.wire.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

const remedy = (fn: () => void): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.remedy;
    throw err;
  }
  throw new Error("expected throw");
};

describe("parser parity corpus", () => {
  const okCases: readonly (readonly [CapcliVerb, ...string[]])[] = [
    ["init"],
    ["init", "--seed", "--dry-run"],
    ["init", "scaffold", "cell", "draft"],
    ["init", "resource", "res1", "--openapi", "spec.json", "--ops", "a,b"],
    ["init", "worktree", "--slice", "cell_a"],
    ["init", "--refresh-surface"],
    ["init", "--rpc-addr", "https://127.0.0.1:8443"],
    ["up", "--rpc-addr", "127.0.0.1:8443", "--webhook-addr", "127.0.0.1:0"],
    ["up", "--rpc-addr", "https://127.0.0.1:8443", "--rpc-tls-cert", "c.pem", "--rpc-tls-key", "k.pem"],
    ["down"],
    ["mcp", "--mcp-addr", "127.0.0.1:0", "--format", "json"],
    ["query", "ledger", '{"limit":5}', "--since", "tok1", "--fields", "a,b", "--budget", "100"],
    ["inspect", "cell_a", "--turns", "--limit", "7"],
    ["inspect", "inbox", "--since", "tok1"],
    ["emit", "cell_a.msg", '{"x":1}', "--wait", "--dedup-key", "ck_1", "--if-state", "fence1"],
    ["emit", "--target", "cell_a.msg", '{"x":1}'],
    ["emit", "--fixture", "f1"],
    ["emit", "cell_a.msg", "--dry-run", "--state", "@state.json"],
    ["status"],
    ["status", "--caps", "--since", "tok1", "--budget", "50"],
    ["status", "--drift"],
    ["verify", "cell_a", "--fast"],
    ["verify", "--slice", "cell_a", "--bundle-out", "out"],
    ["apply", "abc123", "--stage"],
    ["apply", "--approve", "pa_1"],
    ["permit", "list"],
    ["permit", "grant", "--rights", "emit:cell_a.msg,verify", "--turn-budget", "50"],
    ["permit", "secret", "set", "vault://x"],
    ["permit", "revoke", "permit_1", "--confirm"],
    ["data", "backup"],
    ["data", "blob", "put", "file.pdf", "--mime", "application/pdf"],
    ["data", "blob-get", "a".repeat(64), "--out", "out.pdf"],
    ["data", "restore", "snap1", "--dry-run"],
    ["status", "--format=json", "--state-dir", "/tmp/state", "--permit", "tok"],
    ["query", "ledger", "--", "--not-a-flag"],
  ];

  test("valid argv corpus parses with verb", () => {
    for (const argv of okCases) {
      const shell = runOf(argv);
      expect(shell.verb).toBe(argv[0]);
    }
  });

  const badCases: readonly (readonly [readonly string[], string])[] = [
    [["bogus"], "unknown verb"],
    [["status", "--bogus"], "unknown flag"],
    [["status", "extra"], "unexpected positional"],
    [["up", "extra"], "unexpected positional"],
    [["query"], "missing <view>"],
    [["query", "v", "{}", "extra"], "unexpected positional"],
    [["inspect", "a", "b"], "unexpected positional"],
    [["emit"], "missing <target>"],
    [["emit", "a.b", "{}", "extra"], "unexpected positional"],
    [["emit", "a.b", "--state", "@s.json"], "--state requires --dry-run"],
    [["status", "--since", "tok"], "sync flags require --caps"],
    [["status", "--caps", "--drift"], "cannot combine"],
    [["inspect", "cell_a", "--since", "tok"], "sync flags require a view-backed"],
    [["apply", "--approve", "x", "--reject", "y"], "cannot supply both"],
    [["permit", "bogus"], "unknown permit subcommand"],
    [["permit", "grant"], "missing --rights"],
    [["permit", "revoke", "p1"], "requires --dry-run or --confirm"],
    [["data", "restore", "snap1"], "requires --dry-run or --confirm"],
    [["data", "blob-get", "a".repeat(64)], "missing --out"],
    [["init", "bogus"], "unknown init target"],
    [["init", "resource", "res1"], "missing --openapi"],
    [["up", "--rpc-addr", "https://127.0.0.1:8443"], "without --rpc-tls-cert"],
    [["up", "--rpc-tls-cert", "c.pem"], "must be supplied together"],
    [["status", "--force"], "banned flag"],
    [["status", "--format", "yaml"], "valid values"],
    [["status", "--format", "json", "--format", "compact"], "repeated flag"],
    [["query", "v", "--if-state", "tok"], "invalid for query"],
    [["emit", "a.b", "--since", "tok"], "invalid for emit"],
  ];

  test("invalid argv corpus rejects with typed remedy", () => {
    for (const [argv, fragment] of badCases) {
      expect(remedy(() => runOf(argv))).toContain(fragment);
    }
  });

  test("lenient parse swallows only missing-required", () => {
    expect(runOf(["query"], { allow_missing_required: true }).verb).toBe("query");
    expect(runOf(["permit", "grant"], { allow_missing_required: true }).verb).toBe("permit");
    expect(remedy(() => runOf(["status", "--bogus"], { allow_missing_required: true }))).toContain("unknown flag");
  });

  test("meta actions and bin scan agree", () => {
    expect(parseArgv([])).toEqual({ kind: "help" });
    expect(parseArgv(["help", "status"])).toEqual({ kind: "help", verb: "status", format: undefined });
    expect(parseArgv(["--version", "--format", "json"])).toEqual({ kind: "version", format: "json" });
    expect(runOf(["--format", "json", "status"]).verb).toBe("status");
    expect(runOf(["--format", "json", "status"]).transport.sync.format).toBe("json");
    expect(parseArgv(["status", "--help"])).toEqual({ kind: "help", verb: "status", format: undefined });
    expect(runOf(["status", "--caps"]).verb).toBe("status");
    expect(parseArgv(["--version"])).toEqual({ kind: "version", format: undefined });
  });

  test("runOf discriminates by verb with positional wire args", () => {
    const query = runOf(["query", "ledger", '{"limit":1}']);
    expect(query.verb).toBe("query");
    expect(query.transport.args["view"]).toBe("ledger");
    expect(query.transport.args["params"]).toBe('{"limit":1}');
    const permit = runOf(["permit", "secret", "set", "vault://x"]);
    expect(permit.verb).toBe("permit");
    expect(permit.transport.args["sub"]).toBe("secret-set");
    expect(permit.transport.args["arg"]).toBe("vault://x");
    const emit = runOf(["emit", "--target", "cell_a.msg", '{"x":1}']);
    expect(emit.verb).toBe("emit");
    expect(emit.transport.args["target"]).toBe("cell_a.msg");
    expect(emit.transport.args["payload"]).toBe('{"x":1}');
    const status = runOf(["status", "--caps"]);
    expect(status.verb).toBe("status");
  });

  test("runOf itself validates addr grammar (no extract wrapper needed)", () => {
    for (const argv of [
      ["up", "--rpc-addr", "bogus"],
      ["up", "--webhook-addr", "bogus"],
      ["mcp", "--mcp-addr", "bogus"],
      ["up", "--rpc-addr", "https://h:1"],
    ])
      expect(remedy(() => runOf(argv))).toContain("invalid");
    expect(runOf(["up", "--rpc-addr", "127.0.0.1:8443"]).cli_args["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(runOf(["mcp", "--mcp-addr", "127.0.0.1:0"]).cli_args["mcp_addr"]).toBe("127.0.0.1:0");
  });

  test("bind addrs survive parse in cli_args only, never transport args", () => {
    const up = runOf(["up", "--rpc-addr", "127.0.0.1:8443", "--webhook-addr", "127.0.0.1:0"]);
    expect(up.cli_args["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(up.cli_args["webhook_addr"]).toBe("127.0.0.1:0");
    expect(up.transport.args["rpc_addr"]).toBeUndefined();
    expect(up.transport.args["webhook_addr"]).toBeUndefined();
    const init = runOf(["init", "--rpc-addr", "https://127.0.0.1:8443"]);
    expect(init.cli_args["rpc_addr"]).toBe("https://127.0.0.1:8443");
    expect(init.transport.args["rpc_addr"]).toBeUndefined();
    const mcp = runOf(["mcp", "--mcp-addr", "127.0.0.1:0"]);
    expect(mcp.transport.args["mcp_addr"]).toBeUndefined();
    const remote = runOf(["status", "--rpc-addr", "http://127.0.0.1:8443"]);
    expect(remote.cli_args["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(remote.transport.args["rpc_addr"]).toBeUndefined();
  });

  test("shell invocation maps positionals to wire args and headers", () => {
    const shell = runOf(["emit", "cell_a.msg", "{}", "--scope-key", "tenant_a", "--corr", "corr_1", "--format", "json"]);
    expect(shell.transport.args["target"]).toBe("cell_a.msg");
    expect(shell.transport.args["payload"]).toBe("{}");
    expect(shell.transport.headers?.["x-capcli-scope"]).toBe("tenant_a");
    expect(shell.transport.headers?.["x-capcli-corr"]).toBe("corr_1");
    expect(shell.transport.sync.format).toBe("json");
  });
});

describe("help drift vs flag specs", () => {
  test("every flag spec appears in each applicable verb help; no orphan help flags", () => {
    for (const cmd of CLI_COMMAND_SPECS) {
      const help = buildCliHelpText(cmd.verb);
      const applicable = CLI_FLAG_SPECS.filter((spec) => spec.wire_only !== true && specAppliesToVerb(spec, cmd.verb));
      for (const spec of CLI_FLAG_SPECS.filter((entry) => entry.wire_only === true)) expect(help).not.toContain(spec.cli_flag);
      for (const spec of applicable) {
        expect(help).toContain(spec.cli_flag);
      }
      const helpFlags = new Set([...help.matchAll(/^ {2}(--[a-z0-9-]+)/gm)].map((m) => m[1]));
      for (const flag of helpFlags) {
        expect(applicable.some((spec) => spec.cli_flag === flag)).toBe(true);
      }
    }
    const global = buildCliHelpText();
    for (const cmd of CLI_COMMAND_SPECS) expect(global).toContain(cmd.verb);
  });
});

describe("transport codec via protocol", () => {
  const frame = { kind: "snapshot", token: null, text: "ok", json: "{}" } as const;

  test("round-trips with and without message", () => {
    const withHint = decodeTransportResult(
      JSON.stringify(
        encodeTransportResult({
          outcome: "ERROR",
          exit_code: 1,
          error: { code: DiagCode.E_IO_UPSTREAM, retryable: true, trace_id: "t1", message: "boom" },
          frame,
        }),
      ),
    );
    expect(withHint.result.error?.message).toBe("boom");
    const noHint = decodeTransportResult(
      JSON.stringify(
        encodeTransportResult({
          outcome: "ERROR",
          exit_code: 1,
          error: { code: DiagCode.E_IO_UPSTREAM, retryable: false, trace_id: "t2", message: "" },
          frame,
        }),
      ),
    );
    expect(noHint.result.error?.message).toBe("");
    expect(noHint.result.error?.code).toBe(DiagCode.E_IO_UPSTREAM);
    const ok = decodeTransportResult(JSON.stringify(encodeTransportResult({ outcome: "OK", exit_code: 0, frame }, { "a.txt": "aGk=" })));
    expect(ok.result.frame?.text).toBe("ok");
    expect(ok.client_files).toEqual({ "a.txt": "aGk=" });
  });
});

describe("serveTransportCli one-parser contract", () => {
  const app: TransportApp<TransportInvocationInput, TransportProgressEvent> = {
    name: "capcli",
    version: 1,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: buildTransportCommands(),
    invoke: async (input) => ({
      outcome: "OK",
      exit_code: 0,
      frame: { kind: "snapshot", token: null, text: input.command, json: "{}" },
    }),
  };

  test("shell invocation drives transport without a second argv parse", async () => {
    expect(await serveTransportCli(app, runOf(["status", "--caps=true"]), { is_tty: false })).toBe(0);
    expect(() => runOf(["status", "--bogus"])).toThrow("unknown flag");
    expect(() => runOf(["bogus"])).toThrow("unknown verb");
    const result = await app.invoke({ command: "status", args: {}, sync: {}, traceId: "t" });
    expect(result.frame?.text).toBe("status");
    expect(await serveTransportCli(app, runOf(["status", "--caps"]), { is_tty: false })).toBe(0);
  });
});
