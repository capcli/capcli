import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TRANSPORT_CAPABILITIES,
  type TransportApp,
  buildTransportCommands,
  filterArchiveEntries,
  formatErrLineCore,
  utf8Bytes,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { pageHelpTextCore, renderHelpTextCore } from "../src/cli-help.core.js";
import { isAgentHarnessEnv, parseArgv, resolveClientTty, resolveSessionId } from "../src/cli-parse.core.js";
import { axisFlagsOfWireCore, prepareMcpToolCall, wireSyncOfAxisCore } from "../src/index.js";
import { handleMcpLine } from "../src/mcp.wire.js";
import { handleRemoteOkResult } from "../src/shell.wire.js";

describe("dedup-6 client ownership", () => {
  test("formatErrLineCore terminal shape", () => {
    expect(formatErrLineCore("E_X", "fix it")).toBe('! err=E_X remedy="fix it"');
    expect(formatErrLineCore("E_X", "fix it", { file: "a.ts", line: 3, col: 7 }, "capcli status")).toBe(
      '! err=E_X path="a.ts:3:7" remedy="fix it (capcli status)"',
    );
  });

  test("help paging budget footer", () => {
    const page = pageHelpTextCore(renderHelpTextCore({ verb: "status" }), "0", 10);
    expect(page.offset).toBe(0);
    expect(page.nextOffset).not.toBeNull();
    expect(page.text).toContain(`[help lines 0-${page.nextOffset} of ${page.totalLines}; next page: sync.after=${page.nextOffset}]`);
    expect(renderHelpTextCore({ verb: "init", remote: true })).toContain("capcli-remote init — unavailable");
  });

  test("session and harness env", () => {
    expect(isAgentHarnessEnv({ CLAUDE_CODE_X: "1" })).toBe(true);
    expect(isAgentHarnessEnv({ CODEX_HOME: "/x" })).toBe(true);
    expect(isAgentHarnessEnv({ CURSOR_AGENT: "" })).toBe(false);
    expect(resolveSessionId(undefined, { CAPCLI_SESSION: "s-1" })).toBe("s-1");
    expect(() => resolveSessionId("x".repeat(65), {})).toThrow("exceeds 64");
    expect(() => resolveSessionId("bad id!", {})).toThrow("disallowed");
    expect(resolveClientTty(true, {})).toBe(true);
    expect(resolveClientTty(true, { CI: "1" })).toBe(false);
    expect(resolveClientTty(true, { TERM: "dumb" })).toBe(false);
  });

  test("single parse emits transport input directly", () => {
    const action = parseArgv(["emit", "cell_a.msg", "{}", "--scope-key", "tenant_a", "--format", "json"]);
    if (action.kind !== "run") throw new Error(action.kind);
    expect(action.invocation.transport.command).toBe("emit");
    expect(action.invocation.transport.args["scope_key"]).toBeUndefined();
    expect(action.invocation.transport.headers?.["x-capcli-scope"]).toBe("tenant_a");
    expect(action.invocation.transport.sync.format).toBe("json");
    expect(parseArgv(["up"]).kind).toBe("run");
  });

  test("mcp help:true answered in client, app never invoked", async () => {
    let invoked = 0;
    const app: TransportApp<TransportInvocationInput, TransportProgressEvent> = {
      name: "capcli",
      version: 1,
      capabilities: TRANSPORT_CAPABILITIES,
      commands: buildTransportCommands(),
      invoke: async () => {
        invoked += 1;
        return { outcome: "OK", exit_code: 0, frame: { kind: "snapshot", token: null, text: "x", json: "{}" } };
      },
    };
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "status", arguments: { help: true, _sync: { format: "json", budget: 50, after: "0" } } },
    });
    const out = await handleMcpLine(app, undefined, line);
    expect(invoked).toBe(0);
    expect(out).toContain("help_next_offset");
    expect(out).toContain("capcli status");
  });

  test("archive filter module slice and private rejection", () => {
    const entry = (path: string) => ({ path, bytes: utf8Bytes("x") });
    const entries = [
      entry("system.manifest"),
      entry("modules/kb/cells/a.ts"),
      entry("modules/kb/contracts/views/v.ts"),
      entry("modules/kb/notes.txt"),
      entry("modules/other/cells/b.ts"),
      entry("cells/top.ts"),
    ];
    expect(filterArchiveEntries(entries).map((e) => e.path)).toEqual([
      "system.manifest",
      "modules/kb/cells/a.ts",
      "modules/kb/contracts/views/v.ts",
      "modules/other/cells/b.ts",
      "cells/top.ts",
    ]);
    expect(filterArchiveEntries(entries, "kb").map((e) => e.path)).toEqual([
      "system.manifest",
      "modules/kb/cells/a.ts",
      "modules/kb/contracts/views/v.ts",
    ]);
    expect(() => filterArchiveEntries([entry("modules/kb/private/secret.ts")])).toThrow("forbidden private archive path");
    expect(() => filterArchiveEntries([entry("modules/BAD/cells/a.ts")])).toThrow("malformed module archive path");
  });

  test("read-only remote result never writes client files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-ro-"));
    try {
      await handleRemoteOkResult({
        invoke_control_verb: async () => ({ state_modified: false, data: {} }),
        endpoint: "ep",
        permit_token: undefined,
        workspace_dir: dir,
        input: { command: "status", args: {}, sync: {}, traceId: "t" },
        res: { outcome: "OK", exit_code: 0, frame: { kind: "snapshot", token: null, text: "ok", json: "{}" } },
        client_files: { "evil.txt": Buffer.from("evil").toString("base64") },
      });
      expect(existsSync(join(dir, "evil.txt"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("single CLI axis translation", () => {
  test("wire sync and AxisFlags round-trip incl if_state", () => {
    const axis = axisFlagsOfWireCore({ format: "json", since: "s", fields: ["id"], budget: 5, if_state: "tok" });
    expect(axis).toEqual({ format: "json", since: "s", fields: ["id"], budget: 5, ifState: "tok" });
    expect(wireSyncOfAxisCore(axis)).toEqual({ format: "json", since: "s", fields: ["id"], budget: 5, if_state: "tok" });
    expect(axisFlagsOfWireCore({}, "compact")).toEqual({ format: "compact" });
    expect(axisFlagsOfWireCore({ format: "human" }, "compact")).toEqual({ format: "human" });
  });

  test("argv --if-state lands in sync.ifState", () => {
    const action = parseArgv(["emit", "cell_a.msg", "{}", "--if-state", "fence1"]);
    if (action.kind !== "run") throw new Error(action.kind);
    expect(action.invocation.transport.sync.ifState).toBe("fence1");
  });

  test("mcp _sync.if_state lands in sync.ifState", () => {
    const cmd = buildTransportCommands().find((candidate) => candidate.name === "emit");
    if (cmd === undefined) throw new Error("emit command missing");
    const prepared = prepareMcpToolCall(cmd, { target: "cell_a.msg", payload: "{}", _sync: { if_state: "fence1", format: "json" } });
    expect(prepared.sync.ifState).toBe("fence1");
    expect(prepared.format).toBe("json");
  });
});
