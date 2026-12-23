import { describe, expect, test } from "bun:test";
import { extractCapcliShellArgs, parseMetaAction } from "@capcli/client";
import { CLI_COMMAND_SPECS, CapcliDomainError, type CapcliVerb, DiagCode } from "@capcli/protocol";
import { acceptedFlagsForVerb, buildCliHelpText } from "@capcli/protocol";

const diag = (argv: readonly string[]): CapcliDomainError["diagnostic"] => {
  try {
    extractCapcliShellArgs(argv);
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
    expect(extractCapcliShellArgs(["status", "--caps", "--since", "tok"]).verb).toBe("status");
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
    expect(extractCapcliShellArgs(["init", "--dry-run"]).wireArgs["dry_run"]).toBe(true);
    expect(extractCapcliShellArgs(["init", "scaffold", "cell", "draft"]).verb).toBe("init");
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
    expect(extractCapcliShellArgs(["up", "--rpc-addr", "127.0.0.1:8443"]).wireArgs["rpc_addr"]).toBe("http://127.0.0.1:8443");
    expect(extractCapcliShellArgs(["up", "--webhook-addr", "127.0.0.1:0"]).wireArgs["webhook_addr"]).toBe("127.0.0.1:0");
    expect(extractCapcliShellArgs(["mcp", "--mcp-addr", "127.0.0.1:0"]).wireArgs["mcp_addr"]).toBe("127.0.0.1:0");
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
    const shell = extractCapcliShellArgs(["emit", "a.b", "--wait", "false", "{}"]);
    expect(shell.wireArgs["wait"]).toBe(false);
    expect(shell.wireArgs["payload"]).toBe("{}");
    expect(extractCapcliShellArgs(["status", "--caps=true"]).wireArgs["caps"]).toBe(true);
    expect(diag(["status", "--format", "json", "--format", "compact"]).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(diag(["status", "--format"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["emit", "a.b", "--intent", "--"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(diag(["emit", "a.b", "--target", "c.d", "{}"]).remedy).toContain("conflicting emit target");
  });
});

describe("meta help/version strictness", () => {
  test("invalid parts error instead of help/version masking", () => {
    expect(parseMetaAction(["bogus", "--help"]).kind).toBe("run");
    expect(() => extractCapcliShellArgs(["bogus", "--help"])).toThrow();
    expect(() => parseMetaAction(["--version", "--format", "yaml"])).toThrow(/compact\|json\|human/);
    expect(() => parseMetaAction(["status", "--version"])).toThrow();
    expect(parseMetaAction(["help", "status"])).toEqual({ kind: "help", verb: "status", format: undefined });
    expect(parseMetaAction(["--help=true"]).kind).toBe("help");
    expect(parseMetaAction(["--version", "--format", "json"]).kind).toBe("version");
    expect(parseMetaAction(["status", "--help=false"]).kind).toBe("run");
  });
});

describe("registry-aligned flag specs", () => {
  test("state-dir is universal, cli-only in passthrough, and global before the verb", () => {
    const shell = extractCapcliShellArgs(["status", "--state-dir", "/tmp/capcli-state"]);
    expect(shell.wireArgs["state_dir"]).toBe("/tmp/capcli-state");
    expect(shell.passthroughArgv.join(" ")).not.toContain("state_dir");
    expect(parseMetaAction(["--state-dir", "/tmp/capcli-state", "status"])).toEqual({
      kind: "run",
      argv: ["status", "--state-dir", "/tmp/capcli-state"],
    });
    for (const spec of CLI_COMMAND_SPECS) expect(acceptedFlagsForVerb(spec.verb)).toContain("--state-dir");
  });

  test("repair takes a string prefix token, not a boolean", () => {
    const shell = extractCapcliShellArgs(["query", "ledger", "--repair", "subtree_1"]);
    expect(shell.wireArgs["repair"]).toBe("subtree_1");
    expect(diag(["query", "ledger", "--repair"]).code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(buildCliHelpText("query")).toContain("--repair <prefix>");
  });

  test("dedup-key and mirror validate from their registry value rules", () => {
    expect(extractCapcliShellArgs(["emit", "a.b", "{}", "--dedup-key", "ck_1"]).wireArgs["dedup_key"]).toBe("ck_1");
    expect(diag(["emit", "a.b", "{}", "--dedup-key", "bad key!"]).remedy).toContain("expected an idempotency key");
    expect(extractCapcliShellArgs(["init", "--mirror", "s3://bucket/prefix"]).wireArgs["mirror"]).toBe("s3://bucket/prefix");
    expect(extractCapcliShellArgs(["init", "--mirror", "none"]).wireArgs["mirror"]).toBe("none");
    expect(diag(["init", "--mirror", "ftp://x"]).remedy).toContain("expected s3://<bucket>[/<prefix>] or none");
  });
});
