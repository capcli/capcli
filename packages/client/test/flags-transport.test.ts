import { describe, expect, test } from "bun:test";
import {
  CapcliDomainError,
  type CapcliVerb,
  DiagCode,
  buildTransportCommands,
  decodeTransportResult,
  normalizeRpcAddrCore,
} from "@capcli/protocol";
import { HELP_ENV_LINES, renderHelpTextCore } from "../src/cli-help.core.js";
import { normalizeBindAddr } from "../src/cli-parse.core.js";
import { parseArgv, scanOutputFormat } from "../src/cli-parse.core.js";
import { prepareMcpToolCall, transformMcpTools } from "../src/mcp.wire.js";
import { invokeRpcSocket } from "../src/rpc.wire.js";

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

describe("flag and addr SSOT", () => {
  test("mcp accepts format quiet no-color and help lists them", () => {
    expect(runOf(["mcp", "--format", "json", "--quiet", "--no-color"]).verb).toBe("mcp");
    expect(buildCliHelpText("mcp")).toContain("--format");
    expect(buildCliHelpText("query")).toContain("cursor/cursor_priority/offset/after/scope_key/cut_key");
  });

  test("help is only action flag besides format", () => {
    expect(remedy(() => runOf(["status", "--caps", "--help"]))).toContain("remove caps");
    expect(remedy(() => runOf(["status", "--quiet", "--help"]))).toContain("remove quiet");
    expect(parseArgv(["status", "--help", "--format", "json"])).toEqual({ kind: "help", verb: "status", format: "json" });
  });

  test("meta and suggestion nits are typed", () => {
    expect(remedy(() => parseArgv(["--version", "status"]))).toContain("--version takes no verb");
    expect(remedy(() => parseArgv(["--version", "--quiet"]))).toContain("remove --quiet");
    expect(remedy(() => runOf(["-v"]))).toContain("did you mean -V");
    expect(remedy(() => parseArgv(["--versio"]))).toContain("did you mean --version?");
    expect(remedy(() => runOf(["STATUS"]))).toContain("did you mean status?");
    expect(remedy(() => runOf(["status", "--stat"]))).toContain("did you mean --state-dir?");
    expect(remedy(() => runOf([""]))).toContain("missing <verb>");
    expect(runOf(["--format", "json", "status"]).verb).toBe("status");
    expect(runOf(["--format", "json", "status"]).transport.sync.format).toBe("json");
  });

  test("duplicate format rejects and error scan stays json single-stream", () => {
    expect(scanOutputFormat(["status", "--format", "json", "--format", "compact"])).toBe("json");
    expect(remedy(() => runOf(["status", "--format", "json", "--format", "compact"]))).toContain("repeated flag --format");
  });

  test("addr grammar is strict and flag-specific", () => {
    expect(normalizeBindAddr("--mcp-addr", "127.0.0.1:0")).toBe("127.0.0.1:0");
    expect(normalizeBindAddr("--webhook-addr", "127.0.0.1:0")).toBe("127.0.0.1:0");
    expect(remedy(() => normalizeBindAddr("--webhook-addr", "http://127.0.0.1:8080"))).toContain("for --webhook-addr");
    expect(remedy(() => normalizeBindAddr("--mcp-addr", "127.0.0.1:8080/mcp"))).toContain("for --mcp-addr");
    expect(normalizeRpcAddrCore("127.0.0.1:9/rpc", { allow_https: true })).toBe("http://127.0.0.1:9/rpc");
    expect(normalizeRpcAddrCore("./x.sock", { allow_https: true })).toBe("./x.sock");
    const winSock = "C:\\Users\\Realme Book\\AppData\\Local\\Temp\\capcli-rpc-amb-m0PDgf\\daemon.sock";
    expect(normalizeRpcAddrCore(winSock, { allow_https: true })).toBe(winSock);
    expect(normalizeRpcAddrCore(winSock)).toBe(winSock);
    expect(normalizeRpcAddrCore(`unix://${winSock}`, { allow_https: true })).toBe(`unix://${winSock}`);
    expect(normalizeRpcAddrCore("unix://C:/Users/Realme Book/daemon.sock", { allow_https: true })).toBe(
      "unix://C:/Users/Realme Book/daemon.sock",
    );
    expect(remedy(() => runOf(["up", "--rpc-addr", "https://127.0.0.1:9443"]))).toContain("rpc-tls");
    expect(buildCliHelpText("status")).toContain("<drive>:\\<dir>\\<name>.sock");
    for (const raw of [
      "http://127.0.0.1:9/rpc?x=1",
      "http://127.0.0.1:9/rpc#f",
      "//127.0.0.1:9",
      "relative.sock",
      "unix:///tmp/x.sock?y=1",
    ])
      expect(remedy(() => normalizeRpcAddrCore(raw, { allow_https: true }))).toContain("no query, fragment, or credentials");
    expect(remedy(() => normalizeRpcAddrCore("ssh://host/path", { allow_https: true }))).toContain("ssh transport is not supported");
  });

  test("fixture conflict and restore confirm are checked first", () => {
    expect(remedy(() => runOf(["emit", "cell", '{"a":1}', "--fixture", "f1"]))).toContain(
      "cannot supply both explicit payload and --fixture",
    );
    expect(remedy(() => runOf(["emit", "--fixture", "f1", '{"a":1}']))).toContain("cannot supply both explicit payload and --fixture");
    expect(remedy(() => runOf(["data", "restore", "snap1"]))).toContain("data restore requires --dry-run or --confirm");
  });
});

describe("mcp typed tools", () => {
  const commands = buildTransportCommands();
  const cmd = (name: string) => {
    const found = commands.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`missing ${name}`);
    return found;
  };

  test("tools/list schema honors format, paged help, and per-verb sync", () => {
    const tools = transformMcpTools(commands);
    const status = tools.find((tool) => tool.name === "status");
    const emit = tools.find((tool) => tool.name === "emit");
    expect(status?.inputSchema.required).toBeUndefined();
    expect(status?.inputSchema.properties?.["_sync"]?.properties?.["format"]?.enum).toEqual(["compact", "json", "human"]);
    expect(status?.inputSchema.properties?.["_sync"]?.properties?.["plan"]).toBeUndefined();
    expect(emit?.inputSchema.properties?.["_sync"]?.properties?.["if_state"]?.type).toBe("string");
    expect(emit?.inputSchema.properties?.["_sync"]?.properties?.["since"]).toBeUndefined();
  });

  test("tool format and _sync.format merge with conflict rejection", () => {
    expect(prepareMcpToolCall(cmd("status"), { format: "json" }).format).toBe("json");
    expect(prepareMcpToolCall(cmd("status"), { _sync: { format: "json" } }).sync.format).toBe("json");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { format: "json", _sync: { format: "compact" } }))).toContain(
      "conflicting format",
    );
  });

  test("exact types, unknown keys, and null reject without coercion", () => {
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { caps: "true" }))).toContain("valid values: true|false");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { caps: true, budget: "10" }))).toContain("integer 1..500");
    expect(remedy(() => prepareMcpToolCall(cmd("inspect"), { target: "cell", turns: true, limit: "5" }))).toContain("integer");
    expect(remedy(() => prepareMcpToolCall(cmd("query"), { view: "v", params: { limit: 5 } }))).toContain("non-empty string");
    expect(remedy(() => prepareMcpToolCall(cmd("query"), { view: "v", fields: "a,b" }))).toContain("string[]");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { caps: null }))).toContain("must not be null");
    expect(remedy(() => prepareMcpToolCall(cmd("query"), { view: 5 }))).toContain("non-empty string");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { bogus: 1 }))).toContain("unknown status argument");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { _sync: { bogus: 1 } }))).toContain("unknown _sync key");
    expect(remedy(() => prepareMcpToolCall(cmd("status"), { _sync: { plan: true } }))).toContain("unsupported _sync key");
  });
});

describe("rpc response and connect typing", () => {
  const frame = { kind: "snapshot", token: null, text: "ok", json: "{}" };
  const error = { code: DiagCode.E_IO_UPSTREAM, retryable: true, trace_id: "t", message: "boom" };

  test("unknown response keys and loose error types reject", () => {
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0, frame, bogus: 1 }))).toThrow("unknown");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "ERROR", exit_code: 1, error: { ...error, bogus: 1 } }))).toThrow(
      "unknown",
    );
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "ERROR", exit_code: 1, error: { ...error, retryable: "true" } }))).toThrow(
      "retryable must be a boolean",
    );
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0, frame: { ...frame, bogus: 1 } }))).toThrow("unknown");
  });

  test("ssh endpoint rejects typed before connect", async () => {
    await expect(invokeRpcSocket("ssh://host/path", "{}")).rejects.toThrow("ssh transport is not supported");
  });

  test("refused http connect is upstream retryable", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{}") });
    const port = server.port;
    await server.stop(true);
    let caught: CapcliDomainError | undefined;
    try {
      await invokeRpcSocket(`http://127.0.0.1:${port}/rpc`, "{}");
    } catch (err) {
      if (!(err instanceof CapcliDomainError)) throw err;
      caught = err;
    }
    expect(caught).toBeInstanceOf(CapcliDomainError);
    expect(caught?.diagnostic.code).toBe(DiagCode.E_IO_UPSTREAM);
    expect(caught?.diagnostic.retryable).toBe(true);
    expect(caught?.diagnostic.remedy).toContain("safe to retry");
  });
});
