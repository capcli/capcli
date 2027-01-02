import { describe, expect, test } from "bun:test";
import { type ClientInvocation, HELP_ENV_LINES, parseArgv, renderHelpTextCore } from "@capcli/client";
import { CLI_COMMAND_SPECS, CapcliDomainError, type CapcliVerb, DiagCode, acceptedFlagsForVerb } from "@capcli/protocol";

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

const invocationOf = (argv: readonly string[]): ClientInvocation => {
  const action = parseArgv(argv);
  if (action.kind !== "run") throw new Error(`expected run action for ${argv.join(" ")}`);
  return action.invocation;
};

const diag = (argv: readonly string[]): CapcliDomainError["diagnostic"] => {
  try {
    invocationOf(argv);
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic;
    throw err;
  }
  throw new Error(`expected throw for ${argv.join(" ")}`);
};

const helpFlags = (verb: CapcliVerb): readonly string[] =>
  buildCliHelpText(verb)
    .split("\n")
    .filter((line: string) => line.startsWith("  --"))
    .map((line: string) => (line.trim().split(" ")[0] ?? "").replace(/[<[].*$/, ""));

describe("help flags == accepted flags per verb", () => {
  test("generated help lists exactly the accepted flag set", () => {
    for (const spec of CLI_COMMAND_SPECS) {
      expect([...helpFlags(spec.verb)].sort()).toEqual([...acceptedFlagsForVerb(spec.verb)].sort());
    }
  });
  test("status/inspect sync flags are conditional, reads reject dry-run/confirm/intent/corr", () => {
    expect(buildCliHelpText("status")).toContain("only with --caps or --attention");
    expect(buildCliHelpText("inspect")).toContain("view-backed targets and --turns");
    for (const flag of ["--dry-run", "--confirm", "--intent", "--corr"]) {
      expect(diag(["status", flag, ...(flag === "--intent" || flag === "--corr" ? ["x"] : [])]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    }
    expect(diag(["status", "--since", "tok"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(invocationOf(["status", "--caps", "--since", "tok"]).verb).toBe("status");
  });
  test("global help documents env, exit-6 codes, bool/repeat policy", () => {
    const help = buildCliHelpText();
    for (const token of [
      "CAPCLI_STATE_DIR",
      "CAPCLI_ENDPOINT",
      "CAPCLI_SESSION",
      "CAPCLI_MIRROR",
      "CAPCLI_MASTER_KEY",
      DiagCode.E_NEEDS_INPUT,
      DiagCode.E_WAIT_PARKED,
      "Repeated flags are rejected",
      "help [<verb>]",
    ])
      expect(help).toContain(token);
  });
});

describe("extra positionals and subcommands rejected uniformly", () => {
  test("permit/data/inspect/apply/verify/status/query extras", () => {
    for (const argv of [
      ["permit", "list", "extra"],
      ["permit", "grant", "extra", "--rights", "verify"],
      ["data", "backup", "a", "b"],
      ["inspect", "x", "extra"],
      ["apply", "a", "b"],
      ["verify", "a", "b"],
      ["status", "x"],
      ["query", "a", "b", "c"],
      ["apply", "--stage", "--approve", "x"],
      ["init", "bogus_target"],
      ["init", "a", "b", "c"],
    ]) {
      expect(diag(argv).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    }
  });
  test("did-you-mean for verb/flag/subcommand typos", () => {
    expect(diag(["statsu"]).remedy).toContain("did you mean status?");
    expect(diag(["status", "--cap"]).remedy).toContain("did you mean --caps?");
    expect(diag(["permit", "lst"]).remedy).toContain("did you mean list?");
    expect(diag(["data", "bakup"]).remedy).toContain("did you mean backup?");
  });
  test("missing subcommand args are E_NEEDS_INPUT usage", () => {
    expect(diag(["permit", "inspect"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["data", "reconcile-io"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["permit", "grant"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["permit", "grant"]).remedy).toContain("--rights");
  });
});

describe("init/permit/data/addr validation", () => {
  test("init mode flags require their mode", () => {
    for (const argv of [
      ["init", "--fetch"],
      ["init", "--to-cell"],
      ["init", "--ops", "a"],
      ["init", "scaffold", "cell", "x", "extra"],
    ])
      expect(diag(argv).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(invocationOf(["init", "--dry-run"]).transport.headers?.["x-capcli-dry_run"]).toBe("true");
    expect(invocationOf(["init", "scaffold", "cell", "draft"]).verb).toBe("init");
    expect(diag(["init", "--slice", "Bogus!"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag(["init", "--mirror", "ftp://x"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
  test("addr grammar uniform across rpc/webhook/mcp", () => {
    for (const argv of [
      ["up", "--rpc-addr", "bogus"],
      ["up", "--webhook-addr", "bogus"],
      ["mcp", "--mcp-addr", "bogus"],
      ["up", "--rpc-addr", "https://h:1"],
    ])
      expect(diag(argv).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(invocationOf(["up", "--rpc-addr", "127.0.0.1:8443"]).cli_args["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(invocationOf(["up", "--webhook-addr", "127.0.0.1:0"]).cli_args["webhook_addr"]).toBe("127.0.0.1:0");
    expect(invocationOf(["mcp", "--mcp-addr", "127.0.0.1:0"]).cli_args["mcp_addr"]).toBe("127.0.0.1:0");
  });
  test("empty list values consistent; grant rights grammar at shell via surface", () => {
    expect(diag(["permit", "grant", "--rights", ""]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag(["status", "--caps", "--fields", ""]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag(["status", "--caps", "--fields", "id,id"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});

describe("enum/numeric/bool/repeat/missing-value policy", () => {
  test("enum and range errors list valid set/range", () => {
    expect(diag(["status", "--format", "JSON"]).remedy).toContain("compact|json|human");
    expect(diag(["inspect", "--turns", "--limit", "999"]).remedy).toContain("1..200");
    expect(diag(["status", "--caps", "--budget", "999999"]).remedy).toContain("1..500");
    expect(diag(["status", "--caps", "--after", "bogus!!"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
  test("bool forms, repeats, missing value, intent --", () => {
    const shell = invocationOf(["emit", "a.b", "--wait", "false", "{}"]);
    expect(shell.transport.args["wait"]).toBe(false);
    expect(shell.transport.args["payload"]).toBe("{}");
    expect(invocationOf(["status", "--caps=true"]).transport.args["caps"]).toBe(true);
    expect(diag(["status", "--format", "json", "--format", "compact"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag(["status", "--format"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["emit", "a.b", "--intent", "--"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["emit", "a.b", "--target", "c.d", "{}"]).remedy).toContain("conflicting emit target");
  });
});

describe("meta help/version strictness", () => {
  test("invalid parts error instead of help/version masking", () => {
    expect(() => parseArgv(["bogus", "--help"])).toThrow();
    expect(() => parseArgv(["--version", "--format", "yaml"])).toThrow(/compact\|json\|human/);
    expect(() => parseArgv(["status", "--version"])).toThrow();
    expect(parseArgv(["help", "status"])).toEqual({ kind: "help", verb: "status" });
    expect(parseArgv(["--help=true"]).kind).toBe("help");
    expect(parseArgv(["--version", "--format", "json"]).kind).toBe("version");
    expect(parseArgv(["status", "--help=false"]).kind).toBe("run");
  });
});

describe("registry-aligned flag specs", () => {
  test("state-dir is universal, cli-only, and global before the verb", () => {
    const shell = invocationOf(["status", "--state-dir", "/tmp/capcli-state"]);
    expect(shell.cli_args["state_dir"]).toBe("/tmp/capcli-state");
    expect(invocationOf(["--state-dir", "/tmp/capcli-state", "status"]).cli_args["state_dir"]).toBe("/tmp/capcli-state");
    for (const spec of CLI_COMMAND_SPECS) expect(acceptedFlagsForVerb(spec.verb)).toContain("--state-dir");
  });

  test("repair takes a string prefix token, not a boolean", () => {
    const shell = invocationOf(["query", "ledger", "--repair", "subtree_1"]);
    expect(shell.transport.sync.repair).toBe("subtree_1");
    expect(diag(["query", "ledger", "--repair"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(buildCliHelpText("query")).toContain("--repair <prefix>");
  });

  test("dedup-key and mirror validate from their registry value rules", () => {
    expect(invocationOf(["emit", "a.b", "{}", "--dedup-key", "ck_1"]).transport.args["dedup_key"]).toBe("ck_1");
    expect(diag(["emit", "a.b", "{}", "--dedup-key", "bad key!"]).remedy).toContain("expected an idempotency key");
    expect(invocationOf(["init", "--mirror", "s3://bucket/prefix"]).transport.args["mirror"]).toBe("s3://bucket/prefix");
    expect(invocationOf(["init", "--mirror", "none"]).transport.args["mirror"]).toBe("none");
    expect(diag(["init", "--mirror", "ftp://x"]).remedy).toContain("expected s3://<bucket>[/<prefix>] or none");
  });
});
