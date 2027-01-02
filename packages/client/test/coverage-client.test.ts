import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CapcliVerb,
  TRANSPORT_CAPABILITIES,
  type TransportApp,
  type VerbResult,
  buildTransportCommands,
  hasRequestedOutFileCore,
  normalizeRpcAddrCore,
  toErrorPayload,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { HELP_ENV_LINES, renderHelpTextCore } from "../src/cli-help.core.js";
import { normalizeBindAddr } from "../src/cli-parse.core.js";
import { parseArgv } from "../src/cli-parse.core.js";
import {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "../src/format.core.js";
import { formatEntitiesTable, formatEntriesTree, formatTreeLines, truncateToWidth } from "../src/format.core.js";
import { formatCapsResult, formatControlResult, formatDrift, formatDryRun, formatSurfaceResult, formatVerify } from "../src/format.core.js";
import { handleMcpLine } from "../src/mcp.wire.js";
import { prepareMcpToolCall, transformMcpTools } from "../src/mcp.wire.js";
import { deliverBlobPutResult, deliverRemoteResult, requestedOutFile, writeRequestedOutFile } from "../src/rpc-args.wire.js";
import { resolveInlineJsonArg } from "../src/rpc-args.wire.js";
import { handleRemoteBlobPut, mimeFromPath } from "../src/rpc-args.wire.js";
import { readStdinText } from "../src/rpc-args.wire.js";
import { isDryRunInput } from "../src/rpc.wire.js";
import { resolveRemoteEndpoint, resolveRpcEndpoint } from "../src/rpc.wire.js";
import { handleRemoteOkResult } from "../src/shell.wire.js";
import { type BinSpec, runBinMain, startBin, startRemoteBin } from "../src/shell.wire.js";
import { serveTransportCli } from "../src/shell.wire.js";
import { emitControlResult, emitHelp, emitVersion, handleShellFailure } from "../src/shell.wire.js";
import { type ShellMainSpec, resolveShellHeaders, runMcpWithApp, runShellMain } from "../src/shell.wire.js";
import { resolveProgressFd, writePrimaryFrame, writeProgressHeartbeat, writeStderrError, writeStderrLine } from "../src/shell.wire.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });
const buildRemoteCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, remote: true, envLines: HELP_ENV_LINES });

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-covclient-"));
  roots.push(dir);
  return dir;
};
type WriteFn = typeof process.stdout.write;
const captureWrite =
  (sink: string[]): WriteFn =>
  (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    sink.push(String(chunk));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    cb?.(null);
    return true;
  };
const capture = async (fn: () => Promise<unknown> | unknown): Promise<{ stdout: string; stderr: string }> => {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = captureWrite(out);
  process.stderr.write = captureWrite(err);
  try {
    await fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(""), stderr: err.join("") };
};
const width = (s: string): number => s.length;
const fakeApp = (
  invoke?: TransportApp<TransportInvocationInput, TransportProgressEvent>["invoke"],
): TransportApp<TransportInvocationInput, TransportProgressEvent> => ({
  name: "capcli",
  version: 1,
  capabilities: TRANSPORT_CAPABILITIES,
  commands: buildTransportCommands(),
  invoke:
    invoke ??
    (async (input) => ({
      outcome: "OK" as const,
      exit_code: 0 as const,
      frame: { kind: "snapshot" as const, token: "tok", text: `ran ${input.command}`, json: JSON.stringify({ command: input.command }) },
      render_entities: [{ id: "o1", status: "open" }],
    })),
});
const input = (over: Partial<TransportInvocationInput> = {}): TransportInvocationInput => ({
  command: "status",
  args: {},
  sync: { format: "json" },
  headers: {},
  traceId: "t1",
  ...over,
});

describe("format cores", () => {
  test("caps/drift/dry-run/verify/control/surface presentations", () => {
    const caps = formatCapsResult(
      {
        session: "sess1",
        attention_only: false,
        cells: [
          {
            id: "order",
            schema_ver: 2,
            summary: "Orders",
            retired: false,
            rows: 3,
            status_counts: { awaiting_approval: 1, active: 2 },
            quarantined: 1,
            dlq: 0,
            can_invoke: { covered: 2, total: 3 },
            in_slice: true,
          },
          {
            id: "old",
            schema_ver: 0,
            summary: "Old",
            retired: true,
            rows: 0,
            status_counts: {},
            quarantined: 0,
            dlq: 2,
            can_invoke: { covered: 0, total: 1 },
          },
        ],
        cells_total: 5,
        has_more: true,
        views: ["orders"],
        resources: [{ id: "api", ops_count: 2, ambiguous: 1 }],
        servers: [{ id: "io", status: "degraded", lag_commit_seq: 2, quarantined_count: 1, degraded: true }],
        pending_applies: [
          {
            id: "pend_1",
            root_id: "root",
            bundle_sha256: "a".repeat(64),
            base_bundle_sha: null,
            env: "dev",
            change_class: "additive_surface",
            proposed_by: "perm_1",
            created_at: 1,
            status: "pending",
          },
        ],
      },
      width,
      "capcli status",
    );
    expect(caps).toContain("session: sess1");
    expect(caps).toContain("RETIRED");
    expect(caps).toContain("pending_apply pend_1");
    expect(caps).toContain("degraded");
    expect(formatDrift([], width, "capcli status")).toContain("drift: none");
    expect(formatDrift([{ kind: "cell", id: "order", change: "changed", detail: "v1 → v2" }], width, "capcli apply")).toContain("order");
    const dry = formatDryRun(
      {
        pre_state: null,
        effects: [{ kind: "Mutate", mode: "set", next_state: { status: "open" } }],
        logs: ["hello"],
        match: true,
        would_deny: [],
        pre_status: null,
        pre_state_source: "fixture",
        next_status: "open",
        state_modified: false,
      },
      width,
      "capcli emit",
    );
    expect(dry).toContain("Mutate");
    const dryDrift = formatDryRun(
      {
        pre_state: { status: "open" },
        effects: [],
        logs: [],
        match: false,
        drift: { expected: ["Mutate"], got: [] },
        would_deny: ["E_PERMISSION_DENIED"],
        pre_status: "open",
        pre_state_source: "live",
        next_status: null,
        state_modified: false,
      },
      width,
      "capcli emit",
    );
    expect(dryDrift.length).toBeGreaterThan(0);
    const verify = formatVerify(
      {
        ok: true,
        bundle_sha256: "a".repeat(64),
        stages: [{ stage: "compile", ok: true, duration_ms: 5, diagnostics: [] }],
        inferred_rights: { order: ["view:orders"] },
      },
      width,
      "capcli apply",
    );
    expect(verify).toContain("compile");
    expect(
      formatControlResult(
        { ok: true, verb: "status", state_modified: false, data: { a: 1, nested: { b: "x" } }, next_command: "capcli status" },
        true,
        width,
      ),
    ).toContain("next:");
    const surface = formatSurfaceResult(
      {
        ok: true,
        verb: "status",
        state_modified: false,
        data: {},
        presentation: {
          kind: "caps",
          value: {
            attention_only: true,
            cells: [],
            cells_total: 0,
            has_more: false,
            views: [],
            resources: [],
            pending_applies: [],
            servers: [],
          },
        },
        next_command: "capcli status",
      },
      false,
      width,
    );
    expect(surface).toContain("cells (0)");
  });

  test("inspect formatters", () => {
    const cell = formatInspectCell(
      {
        id: "order",
        schema_ver: 1,
        doc: "Orders",
        concurrency: { mode: "partitioned", partition_by: "id" },
        retired: false,
        indexes: ["status"],
        refs: [],
        rights: ["emit:order.open"],
        prefetch: {},
        subscribes: [],
        permit_id: "perm_1",
        can_invoke: { covered: 1, total: 2 },
        transitions_applicable: true,
        handles: [
          { msg: "open", transitions: [{ from: "null", to: "awaiting_approval", observed: 2 }], require_clean: true, covered: true },
          {
            msg: "approve",
            transitions: [],
            require_clean: true,
            require_right: "approve:order.gate",
            covered: false,
            missing_right: "approve:order.gate",
          },
        ],
        observed_transitions: [{ msg: "open", from_status: null, to_status: "awaiting_approval", count: 2 }],
        coverage: { covered: ["open"], missing: [{ msg: "approve", missing_right: "approve:order.gate" }] },
        fixtures: [{ name: "open_happy", golden: true, expect_effects: [{ kind: "Mutate" }] }],
        live: { cell_type: "order", rows: 1, status_counts: { awaiting_approval: 1 }, quarantined: 0, dlq: 0 },
      },
      width,
      "capcli inspect order",
    );
    expect(cell).toContain("order");
    expect(cell).toContain("approve");
    const turn = formatInspectTurn(
      {
        turn_id: "turn_1",
        signal_id: "sig_1",
        corr_id: "corr_1",
        target: "order:o1.approve",
        cell_type: "order",
        scope_key: "tenant_a",
        permit_id: "perm_1",
        outcome: "denied",
        error_code: "E_PERMISSION_DENIED",
        duration_ms: 3,
        budget_spent: 1,
        pre_state_json: null,
        state_diff_json: null,
        remedy: "grant approve:order.gate",
        next_command: "capcli permit grant",
        required_right: "approve:order.gate",
        held_rights: ["view:orders"],
      },
      width,
    );
    expect(turn).toContain("approve:order.gate");
    expect(
      formatInspectSession(
        { session_id: "s1", turns: 2, outcomes: { committed: 1, rejected: 1 }, last_error: "E_X", last_remedy: "fix", last_turn_id: "t2" },
        width,
        "capcli status",
      ),
    ).toContain("s1");
    expect(
      formatInspectCorr(
        {
          corr_id: "corr_1",
          turns: [],
          signals: [{ signal_id: "sig_1", target: "order:o1.open", status: "queued", attempts: 0, deliver_at: 1, leased_until: null }],
          pending_signals: [],
        },
        width,
        "capcli status",
      ),
    ).toContain("corr_1");
    expect(
      formatInspectResource(
        {
          resource_id: "api",
          static: { id: "api", ops: ["echo"], openapi_lock_sha: null, vault_refs: ["vault://api_sk"], has_webhook: true },
          live: { ambiguous: 1 },
        },
        width,
        "capcli status",
      ),
    ).toContain("api");
  });

  test("line/tree/table truncation", () => {
    expect(truncateToWidth("hello world", 5, width).length).toBeLessThanOrEqual(5);
    expect(truncateToWidth("short", 50, width)).toBe("short");
    expect(formatTreeLines(["a", "b"], width).join("\n")).toContain("a");
    expect(formatEntriesTree({ a: 1, b: { c: "x" }, list: [1, 2] }, true, width)).toContain("a");
    expect(formatEntriesTree({ a: 1 }, false, width)).toContain("a");
    expect(formatEntitiesTable([])).toBe("(empty)");
    const table = formatEntitiesTable(
      [
        { id: "o1", status: "open", amount: 5 },
        { id: "o2", status: "approved", amount: 100 },
      ],
      ["id", "status"],
      80,
    );
    expect(table).toContain("o1");
    expect(formatEntitiesTable([{ id: "x".repeat(100) }], undefined, 20).length).toBeGreaterThan(0);
  });
});

describe("mcp jsonrpc + tools", () => {
  test("initialize/ping/tools list/call and envelope errors", async () => {
    const app = fakeApp();
    const init = await handleMcpLine(
      app,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    );
    expect(init).toContain("2025-03-26");
    expect(await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }))).toContain("result");
    const list = await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }));
    expect(list).toContain("status");
    const call = await handleMcpLine(
      app,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "status", arguments: { caps: true } } }),
    );
    expect(call).toContain("ran status");
    const unknownTool = await handleMcpLine(
      app,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "frobnicate", arguments: {} } }),
    );
    expect(unknownTool).toContain("isError");
    expect(await handleMcpLine(app, undefined, "{bad json")).toContain("error");
    expect(await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
    expect(await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "1.0", id: 6, method: "ping" }))).toContain("error");
    expect(await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "nope/method" }))).toContain("error");
    expect(await handleMcpLine(app, undefined, JSON.stringify([1, 2]))).toContain("error");
    const failing = fakeApp(async () => ({
      outcome: "CONFLICT" as const,
      exit_code: 4 as const,
      error: { code: "E_FENCE_CONFLICT", retryable: true, trace_id: "t", message: "retry" },
      frame: { kind: "snapshot" as const, token: null, text: "conflict", json: "{}" },
    }));
    const conflict = await handleMcpLine(
      failing,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "status", arguments: {} } }),
    );
    expect(conflict).toContain("E_FENCE_CONFLICT");
  });

  test("transform/prepare/error payload branches", () => {
    const tools = transformMcpTools(buildTransportCommands());
    expect(tools.length).toBeGreaterThan(0);
    const statusCmd = buildTransportCommands().find((c) => c.name === "status");
    if (statusCmd === undefined) throw new Error("status command missing");
    expect(prepareMcpToolCall(statusCmd, { caps: true })).toEqual({
      args: { caps: true },
      sync: { format: "compact" },
      format: "compact",
      help: false,
    });
    expect(() => prepareMcpToolCall(statusCmd, { bogus_arg: 1 })).toThrow();
    expect(toErrorPayload(new Error("boom"), { message: "mcp tool call failed" }).message).toBe("mcp tool call failed");
    expect(toErrorPayload("string failure", { message: "mcp tool call failed" }).message).toBe("mcp tool call failed");
    expect(toErrorPayload({ code: "E_IO_UPSTREAM", message: "upstream" }).retryable).toBe(false);
  });
});

describe("shell/bin/control emit", () => {
  test("help text local + remote filtered", () => {
    expect(buildCliHelpText()).toContain("capcli");
    expect(buildCliHelpText("status")).toContain("status");
    expect(buildRemoteCliHelpText()).toContain("capcli");
    expect(buildRemoteCliHelpText("init")).toContain("init");
    expect(buildRemoteCliHelpText("status")).toContain("status");
  });

  test("bin main version/help/run/missing dep; startBin no-ops", async () => {
    const spec: BinSpec = { package_name: "@capcli/cli", run: async () => 7 };
    let code = -1;
    const version = await capture(async () => {
      code = await runBinMain(["--version"], spec);
    });
    expect(code).toBe(0);
    expect(version.stdout).toContain("capcli");
    const versionJson = await capture(async () => {
      code = await runBinMain(["--version", "--format", "json"], spec);
    });
    expect(versionJson.stdout).toContain("version");
    const help = await capture(async () => {
      code = await runBinMain(["--help"], spec);
    });
    expect(help.stdout).toContain("help");
    await capture(async () => {
      code = await runBinMain(["status"], spec);
    });
    expect(code).toBe(7);
    const missing = {
      ...spec,
      run: async (): Promise<number> => {
        throw new Error("Cannot find module '@capcli/surface'");
      },
    };
    const missingOut = await capture(async () => {
      code = await runBinMain(["status"], missing);
    });
    expect(code).toBe(1);
    expect(missingOut.stderr).toContain("reinstall");
    const missingJson = await capture(async () => {
      code = await runBinMain(["status", "--format", "json"], missing);
    });
    expect(missingJson.stdout).toContain("E_IO_UPSTREAM");
    await expect(
      runBinMain(["status"], {
        ...spec,
        run: async (): Promise<number> => {
          throw new Error("other boom");
        },
      }),
    ).rejects.toThrow("other boom");
    startBin(false, ["status"], spec);
    startRemoteBin(false, ["status"]);
    const prev = process.env["BUN_BE_BUN"];
    process.env["BUN_BE_BUN"] = "1";
    try {
      startBin(true, ["status"], spec);
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "BUN_BE_BUN");
      else process.env["BUN_BE_BUN"] = prev;
    }
  });

  test("control emit version/help/failure/result pick-out-quiet", async () => {
    const dir = tempDir();
    const version = await capture(() => emitVersion("json"));
    expect(version.stdout).toContain("version");
    const help = await capture(() => emitHelp(undefined, undefined));
    expect(help.stdout).toContain("capcli");
    const failure = await capture(() => handleShellFailure(new Error("boom"), "json"));
    expect(failure.stdout.length + failure.stderr.length).toBeGreaterThan(0);
    const failureText = await capture(() => handleShellFailure(null, undefined));
    expect(failureText.stdout.length + failureText.stderr.length).toBeGreaterThan(0);
    const shell = runOf(["status", "--caps", "--format", "json"]);
    const result: VerbResult = { ok: true, verb: "status", state_modified: false, data: { cells: [] }, next_command: "capcli status" };
    const emitted = await capture(() =>
      emitControlResult(result, { invocation: shell, workspace_dir: dir, effective_tty: false, suppress: false }),
    );
    expect(emitted.stdout).toContain("cells");
    const outShell = runOf(["status", "--caps", "--out", "caps.json", "--format", "json"]);
    await capture(() => emitControlResult(result, { invocation: outShell, workspace_dir: dir, effective_tty: false, suppress: false }));
    expect(existsSync(join(dir, "caps.json"))).toBe(true);
    const quietShell = runOf(["status", "--caps", "--quiet"]);
    const quiet = await capture(() =>
      emitControlResult(result, { invocation: quietShell, workspace_dir: dir, effective_tty: false, suppress: false }),
    );
    expect(quiet.stdout).toBe("");
    const pickShell = runOf(["status", "--caps", "--pick", "cells", "--format", "json"]);
    const picked = await capture(() =>
      emitControlResult(result, { invocation: pickShell, workspace_dir: dir, effective_tty: false, suppress: false }),
    );
    expect(picked.stdout).toContain("picked");
  });

  test("runShellMain help/version/banned/dispatch/failure + headers", async () => {
    const spec: ShellMainSpec = {
      dispatch: async () => 0,
    };
    expect((await capture(() => runShellMain(["--help"], spec))).stdout).toContain("help");
    expect((await capture(() => runShellMain(["--version"], spec))).stdout).toContain("capcli");
    expect((await capture(() => runShellMain(["status", "--help"], spec))).stdout).toContain("help");
    await capture(() => runShellMain(["status", "--caps"], spec));
    const banned = await capture(() => runShellMain(["status", "--nope-flag-xyz"], spec));
    expect(banned.stdout.length + banned.stderr.length).toBeGreaterThan(0);
    const shell = runOf(["status", "--caps", "--session", "sess1"]);
    const headers = resolveShellHeaders(shell, true, {});
    expect(Object.values(headers)).toContain("sess1");
    expect(Object.values(headers)).toContain("1");
    await expect(runMcpWithApp(fakeApp(), "not-an-addr", undefined)).rejects.toThrow();
  });

  test("serveTransportCli json/human/quiet/error paths", async () => {
    const app = fakeApp();
    const json = await capture(() => serveTransportCli(app, runOf(["status", "--caps", "--format", "json"]), { is_tty: false }));
    expect(json.stdout).toContain("status");
    const human = await capture(() => serveTransportCli(app, runOf(["query", "orders", "--format", "human"]), { is_tty: false }));
    expect(human.stdout).toContain("o1");
    const quietShell = runOf(["status", "--caps", "--quiet"]);
    const quiet = await capture(() =>
      serveTransportCli(app, quietShell, { is_tty: false, headers: resolveShellHeaders(quietShell, false, {}) }),
    );
    expect(quiet.stdout).toBe("");
    const failing = fakeApp(async () => ({
      outcome: "ERROR" as const,
      exit_code: 1 as const,
      error: { code: "E_X", retryable: false, trace_id: "t", message: "bad" },
      frame: { kind: "snapshot" as const, token: null, text: "! err=E_X", json: '{"code":"E_X"}' },
    }));
    const errJson = await capture(() => serveTransportCli(failing, runOf(["status", "--format", "json"]), { is_tty: false }));
    expect(errJson.stdout).toContain("E_X");
    const errText = await capture(() => serveTransportCli(failing, runOf(["status"]), { is_tty: false }));
    expect(errText.stdout + errText.stderr).toContain("E_X");
    expect(() => runOf(["status", "--bogus-flag-xyz"])).toThrow("unknown flag");
  });
});

describe("stdio + inline json + output delivery", () => {
  test("stdio writers, progress fd, stdin guard", async () => {
    const out = await capture(() => {
      writePrimaryFrame("frame");
      writePrimaryFrame("");
      writeStderrLine("err line");
      writeStderrError({ code: "E_X", message: "bad", retryable: false, trace_id: "t" });
      writeProgressHeartbeat({ progress: 0.5, message: "working" });
    });
    expect(out.stdout).toContain("frame");
    expect(out.stderr).toContain("err line");
    Reflect.deleteProperty(process.env, "DYFFR_PROGRESS_FD");
    expect(resolveProgressFd()).toBeNull();
    process.env["DYFFR_PROGRESS_FD"] = "2";
    expect(() => resolveProgressFd()).toThrow();
    process.env["DYFFR_PROGRESS_FD"] = "999999";
    expect(() => resolveProgressFd()).toThrow();
    const dir = tempDir();
    const fd = openSync(join(dir, "progress.log"), "w");
    try {
      process.env["DYFFR_PROGRESS_FD"] = String(fd);
      expect(resolveProgressFd()).toBe(fd);
      writeProgressHeartbeat({ progress: 1, message: "done" }, { progress_fd: fd, trace_parent: "trace-1" });
    } finally {
      Reflect.deleteProperty(process.env, "DYFFR_PROGRESS_FD");
      closeSync(fd);
    }
    expect(readFileSync(join(dir, "progress.log"), "utf8")).toContain("trace-1");
    let mode = 0;
    try {
      mode = fstatSync(0).mode;
    } catch {
      mode = 0;
    }
    if ((mode & 0o170000) !== 0o010000) expect(readStdinText()).toBeNull();
  });

  test("inline json @file params, invalid json, passthrough verbs", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "params.json"), JSON.stringify({ root: "n1" }));
    const shell = runOf(["query", "graph.impact", "@params.json"]);
    const resolved = await resolveInlineJsonArg(shell, dir);
    expect(JSON.stringify(resolved.transport.args)).toContain("n1");
    const bad = runOf(["emit", "order:o1.open", "{bad"]);
    await expect(resolveInlineJsonArg(bad, dir)).rejects.toThrow(/invalid payload JSON/);
    const status = runOf(["status", "--caps"]);
    expect(await resolveInlineJsonArg(status, dir)).toBe(status);
    const plain = runOf(["query", "orders", JSON.stringify({ limit: 1 })]);
    expect(await resolveInlineJsonArg(plain, dir)).toBe(plain);
  });

  test("output delivery out-file, dry-run, remote decode, blob result", async () => {
    const dir = tempDir();
    expect(hasRequestedOutFileCore(input({ args: { out: "x.json" } }))).toBe(true);
    expect(hasRequestedOutFileCore(input())).toBe(false);
    expect(isDryRunInput(input({ args: { dry_run: true } }))).toBe(true);
    expect(isDryRunInput(input())).toBe(false);
    expect(requestedOutFile(input({ args: { out: "x.json" } }), dir)).toBe("x.json");
    writeRequestedOutFile(input({ args: { out: "x.json" } }), '{"a":1}', dir);
    expect(readFileSync(join(dir, "x.json"), "utf8")).toContain('"a"');
    writeRequestedOutFile(input({ args: { out: "x.json" } }), '{"b":2}', dir, { "x.json": "skip" });
    expect(readFileSync(join(dir, "x.json"), "utf8")).toContain('"a"');
    const raw = JSON.stringify({
      outcome: "OK",
      exit_code: 0,
      frame: { kind: "snapshot", token: "tok", text: "rows", json: '{"rows":1}' },
    });
    let onOk = false;
    const delivered = await deliverRemoteResult(input({ args: { out: "y.json" } }), raw, dir, true, async () => {
      onOk = true;
    });
    expect(onOk).toBe(true);
    expect(delivered.frame?.text).toContain("y.json");
    await expect(deliverRemoteResult(input(), "{bad", dir, true, async () => undefined)).rejects.toThrow();
    await expect(deliverRemoteResult(input(), "{bad", dir, false, async () => undefined)).rejects.toThrow(/unreadable|ambiguous/i);
    const blob = deliverBlobPutResult(
      input({ args: { out: "blob.json" } }),
      { data: { sha256: "abc" }, state_modified: true, next_command: "capcli status" },
      dir,
    );
    expect(blob.outcome).toBe("OK");
    expect(existsSync(join(dir, "blob.json"))).toBe(true);
    expect(
      deliverBlobPutResult(input(), { data: { sha256: "abc" }, state_modified: false, next_command: "capcli status" }, dir).frame?.text,
    ).toContain("abc");
  });

  test("worktree sync verify/client files/keep skill", async () => {
    const dir = tempDir();
    const b64 = (text: string): string => Buffer.from(text).toString("base64");
    await handleRemoteOkResult({
      invoke_control_verb: async () => ({
        state_modified: false,
        data: { contracts_dts: "declare const x: number;", client_files: { "SKILL.md": b64("skill"), "notes.txt": b64("notes") } },
      }),
      endpoint: "ep",
      permit_token: "tok",
      workspace_dir: dir,
      input: input({ command: "verify", args: {} }),
      res: {
        outcome: "OK",
        exit_code: 0,
        frame: { kind: "snapshot", token: null, text: "ok", json: JSON.stringify({ bundle_sha256: "a".repeat(64) }) },
      },
      client_files: { "extra.txt": b64("extra") },
    });
    expect(existsSync(join(dir, ".capcli", "worktree", "contracts.d.ts"))).toBe(true);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("skill");
    expect(readFileSync(join(dir, "extra.txt"), "utf8")).toBe("extra");
    const dir2 = tempDir();
    await handleRemoteOkResult({
      invoke_control_verb: async () => ({ state_modified: false, data: { contracts_dts: "", client_files: { "SKILL.md": b64("skill") } } }),
      endpoint: "ep",
      permit_token: undefined,
      workspace_dir: dir2,
      input: input({ command: "verify", args: { contracts_only: true } }),
      res: { outcome: "OK", exit_code: 0, frame: { kind: "snapshot", token: null, text: "ok", json: "{}" } },
      client_files: {},
    });
    expect(existsSync(join(dir2, "SKILL.md"))).toBe(false);
  });
});

describe("blob + endpoint + addr", () => {
  test("mime map + remote blob put dry/upload/errors", async () => {
    expect(mimeFromPath("a.pdf")).toBe("application/pdf");
    expect(mimeFromPath("a.JPG")).toBe("image/jpeg");
    expect(mimeFromPath("a.unknown")).toBeUndefined();
    const dir = tempDir();
    writeFileSync(join(dir, "doc.json"), JSON.stringify({ a: 1 }));
    const dry = await handleRemoteBlobPut(async () => "uploaded-sha", dir, input({ command: "data", args: { dry_run: true } }), "doc.json");
    expect(dry.data["dry_run"]).toBe(true);
    const uploaded = await handleRemoteBlobPut(
      async () => "uploaded-sha",
      dir,
      input({ command: "data", args: {} }),
      join(dir, "doc.json"),
    );
    expect(uploaded.data["sha256"]).toBe("uploaded-sha");
    await expect(handleRemoteBlobPut(async () => "x", dir, input({ command: "data", args: {} }), "../escape.json")).rejects.toThrow();
    await expect(
      handleRemoteBlobPut(async () => "x", dir, input({ command: "data", args: { mime: "application/pdf" } }), "doc.json"),
    ).rejects.toThrow();
  });

  test("endpoint resolution explicit/env/root/discovery/invalid", () => {
    const dir = tempDir();
    expect(resolveRemoteEndpoint("127.0.0.1:9999", dir, undefined, {})).toContain("127.0.0.1:9999");
    expect(resolveRemoteEndpoint(undefined, dir, undefined, { CAPCLI_ENDPOINT: "127.0.0.1:8888" })).toContain("8888");
    expect(() => resolveRemoteEndpoint(undefined, dir, undefined, { CAPCLI_ENDPOINT: "" })).toThrow(/CAPCLI_ENDPOINT is empty/);
    writeFileSync(
      join(dir, ".capcli-root"),
      JSON.stringify({ instance_id: "i", endpoint: "127.0.0.1:7777", profiles: { prod: "127.0.0.1:6666" } }),
    );
    expect(resolveRemoteEndpoint(undefined, dir, undefined, {})).toContain("7777");
    expect(resolveRemoteEndpoint(undefined, dir, "prod", {})).toContain("6666");
    expect(resolveRemoteEndpoint(undefined, tempDir(), undefined, {})).toBeUndefined();
    expect(() => resolveRemoteEndpoint("ssh://host/path", dir, undefined, {})).toThrow();
    const stateDir = join(dir, ".capcli");
    mkdirSync(join(stateDir, "public"), { recursive: true });
    writeFileSync(join(stateDir, "public", "daemon.json"), JSON.stringify({ endpoint: "127.0.0.1:5555", pid: 1 }));
    expect(resolveRpcEndpoint(stateDir, undefined, tempDir())).toContain("5555");
    expect(resolveRpcEndpoint(join(dir, "missing-state"), undefined, tempDir())).toContain("capcli.sock");
    writeFileSync(join(stateDir, "public", "daemon.json"), "{bad");
    expect(resolveRpcEndpoint(stateDir, undefined, tempDir())).toContain("capcli.sock");
  });

  test("addr normalization valid/invalid/ipv6", () => {
    expect(normalizeBindAddr("--webhook-addr", "127.0.0.1:0")).toContain("127.0.0.1");
    expect(normalizeBindAddr("--mcp-addr", "[::1]:8080")).toContain("::1");
    expect(() => normalizeBindAddr("--webhook-addr", "not an addr!!")).toThrow();
    expect(normalizeRpcAddrCore("127.0.0.1:9999")).toContain("9999");
    expect(() => normalizeRpcAddrCore("https://example.com")).toThrow();
  });
});
