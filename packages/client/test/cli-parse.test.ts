import { describe, expect, test } from "bun:test";
import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  DiagCode,
  buildTransportCommands,
  decodeTransportResult,
  encodeTransportResult,
  specAppliesToVerb,
} from "@capcli/protocol";
import type { TransportApp as DyffrTransportApp } from "@dyffr/contracts";
import { buildCliHelpText } from "../src/cli-help.core.js";
import { CliFlagError, parseCommand, parseMetaAction, parseShellInvocation, scanBinMeta } from "../src/cli-parse.core.js";
import { serveTransportCli } from "../src/cli-serve.wire.js";
import { adaptDyffrApp } from "../src/dyffr-app.adapter.js";
import { extractCapcliShellArgs } from "../src/flag-values.core.js";
import type { TransportApp } from "../src/transport.types.js";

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

  test("valid argv corpus parses with verb and passthrough head", () => {
    for (const argv of okCases) {
      const shell = extractCapcliShellArgs(argv);
      expect(shell.verb).toBe(argv[0]);
      expect(shell.passthroughArgv[0]).toBe(argv[0]);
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
      expect(remedy(() => extractCapcliShellArgs(argv))).toContain(fragment);
    }
  });

  test("lenient parse swallows only missing-required", () => {
    expect(extractCapcliShellArgs(["query"], { allowMissingRequired: true }).verb).toBe("query");
    expect(extractCapcliShellArgs(["permit", "grant"], { allowMissingRequired: true }).verb).toBe("permit");
    expect(remedy(() => extractCapcliShellArgs(["status", "--bogus"], { allowMissingRequired: true }))).toContain("unknown flag");
  });

  test("meta actions and bin scan agree", () => {
    expect(parseMetaAction([])).toEqual({ kind: "help" });
    expect(parseMetaAction(["help", "status"])).toEqual({ kind: "help", verb: "status", format: undefined });
    expect(parseMetaAction(["--version", "--format", "json"])).toEqual({ kind: "version", format: "json" });
    expect(parseMetaAction(["--format", "json", "status"])).toEqual({ kind: "run", argv: ["status", "--format", "json"] });
    expect(scanBinMeta(["status", "--help"])).toEqual({ kind: "help", verb: "status", format: undefined });
    expect(scanBinMeta(["status", "--caps"])).toEqual({ kind: "run", argv: ["status", "--caps"] });
    expect(scanBinMeta(["--version"])).toEqual({ kind: "version", format: undefined });
  });

  test("ShellCommand discriminates by verb with named positionals", () => {
    const query = parseCommand(["query", "ledger", '{"limit":1}']);
    if (query.verb !== "query") throw new Error("verb");
    expect(query.view).toBe("ledger");
    expect(query.params).toBe('{"limit":1}');
    const permit = parseCommand(["permit", "secret", "set", "vault://x"]);
    if (permit.verb !== "permit") throw new Error("verb");
    expect(permit.subcommand).toBe("secret-set");
    expect(permit.arg).toBe("vault://x");
    const emit = parseCommand(["emit", "--target", "cell_a.msg", '{"x":1}']);
    if (emit.verb !== "emit") throw new Error("verb");
    expect(emit.target).toBe("cell_a.msg");
    expect(emit.payload).toBe('{"x":1}');
    const status = parseCommand(["status", "--caps"]);
    expect(status.verb).toBe("status");
  });

  test("parseShellInvocation itself validates addr grammar (no extract wrapper needed)", () => {
    for (const argv of [
      ["up", "--rpc-addr", "bogus"],
      ["up", "--webhook-addr", "bogus"],
      ["mcp", "--mcp-addr", "bogus"],
      ["up", "--rpc-addr", "https://h:1"],
    ])
      expect(remedy(() => parseShellInvocation(argv))).toContain("invalid");
    expect(parseShellInvocation(["up", "--rpc-addr", "127.0.0.1:8443"]).wireArgs["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(parseShellInvocation(["mcp", "--mcp-addr", "127.0.0.1:0"]).wireArgs["mcp_addr"]).toBe("127.0.0.1:0");
  });

  test("shell invocation maps positionals to wire args and headers", () => {
    const shell = parseShellInvocation(["emit", "cell_a.msg", "{}", "--scope-key", "tenant_a", "--corr", "corr_1", "--format", "json"]);
    expect(shell.wireArgs["target"]).toBe("cell_a.msg");
    expect(shell.wireArgs["payload"]).toBe("{}");
    expect(shell.headers["x-capcli-scope"]).toBe("tenant_a");
    expect(shell.headers["x-capcli-corr"]).toBe("corr_1");
    expect(shell.format).toBe("json");
    expect(shell.passthroughArgv).toContain("--target=cell_a.msg");
  });
});

describe("help drift vs flag specs", () => {
  test("every flag spec appears in each applicable verb help; no orphan help flags", () => {
    for (const cmd of CLI_COMMAND_SPECS) {
      const help = buildCliHelpText(cmd.verb);
      const applicable = CLI_FLAG_SPECS.filter((spec) => spec.wireOnly !== true && specAppliesToVerb(spec, cmd.verb));
      for (const spec of CLI_FLAG_SPECS.filter((entry) => entry.wireOnly === true)) expect(help).not.toContain(spec.cliFlag);
      for (const spec of applicable) {
        expect(help).toContain(spec.cliFlag);
      }
      const helpFlags = new Set([...help.matchAll(/^ {2}(--[a-z0-9-]+)/gm)].map((m) => m[1]));
      for (const flag of helpFlags) {
        expect(applicable.some((spec) => spec.cliFlag === flag)).toBe(true);
      }
    }
    const global = buildCliHelpText();
    for (const cmd of CLI_COMMAND_SPECS) expect(global).toContain(cmd.verb);
  });
});

describe("transport codec via protocol", () => {
  const frame = { kind: "snapshot", token: null, text: "ok", json: "{}" } as const;

  test("round-trips with and without hint", () => {
    const withHint = decodeTransportResult(
      JSON.stringify(
        encodeTransportResult({
          outcome: "ERROR",
          exitCode: 1,
          error: { code: DiagCode.E_IO_UPSTREAM, retryable: true, trace_id: "t1", hint: "boom" },
          frame,
        }),
      ),
    );
    expect(withHint.result.error?.hint).toBe("boom");
    const noHint = decodeTransportResult(
      JSON.stringify(
        encodeTransportResult({
          outcome: "ERROR",
          exitCode: 1,
          error: { code: DiagCode.E_IO_UPSTREAM, retryable: false, trace_id: "t2" },
          frame,
        }),
      ),
    );
    expect(noHint.result.error?.hint).toBeUndefined();
    expect(noHint.result.error?.code).toBe(DiagCode.E_IO_UPSTREAM);
    const ok = decodeTransportResult(JSON.stringify(encodeTransportResult({ outcome: "OK", exitCode: 0, frame }, { "a.txt": "aGk=" })));
    expect(ok.result.frame?.text).toBe("ok");
    expect(ok.clientFiles).toEqual({ "a.txt": "aGk=" });
  });
});

describe("CliFlagError", () => {
  test("extends CapcliDomainError with flag code and diagnostic", () => {
    const err = new CliFlagError("UNKNOWN_FLAG", 'Unknown flag "--bogus"');
    expect(err).toBeInstanceOf(CapcliDomainError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("CliFlagError");
    expect(err.flagCode).toBe("UNKNOWN_FLAG");
    expect(err.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(err.diagnostic.remedy).toBe('Unknown flag "--bogus"');
    expect(err.exitCode).toBe(1);
  });

  test("serveTransportCli surfaces CliFlagError as typed transport failure", async () => {
    const app: TransportApp = {
      name: "capcli",
      version: 1,
      capabilities: { baseline: true, merkle: true, wal: false, gate: false },
      commands: buildTransportCommands(),
      invoke: async () => ({ outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text: "ok", json: "{}" } }),
    };
    expect(await serveTransportCli(app, { argv: ["status", "--caps=true"], isTty: false })).toBe(0);
    expect(await serveTransportCli(app, { argv: ["status", "--bogus"], isTty: false })).toBe(1);
    expect(await serveTransportCli(app, { argv: ["bogus"], isTty: false })).toBe(1);
  });

  test("adaptDyffrApp converts a dyffr app to the client contract", async () => {
    const dyffrApp: DyffrTransportApp = {
      name: "capcli",
      version: 1,
      capabilities: { baseline: true, merkle: true, wal: false, gate: false },
      commands: buildTransportCommands(),
      invoke: async (input) => ({
        outcome: "OK",
        exitCode: 0,
        frame: { kind: "snapshot", token: null, text: input.command, json: "{}" },
      }),
    };
    const app = adaptDyffrApp(dyffrApp);
    const result = await app.invoke({ command: "status", args: {}, sync: {}, traceId: "t" });
    expect(result.frame?.text).toBe("status");
    expect(app.commands.length).toBe(dyffrApp.commands.length);
  });
});
