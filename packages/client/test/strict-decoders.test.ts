import { describe, expect, test } from "bun:test";
import { TRANSPORT_CAPABILITIES, type TransportApp, buildTransportCommands } from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { parseArgv } from "../src/cli-parse.core.js";
import { handleMcpLine } from "../src/mcp.wire.js";
import { emitHelp } from "../src/shell.wire.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const app: TransportApp<TransportInvocationInput, TransportProgressEvent> = {
  name: "capcli",
  version: 1,
  capabilities: TRANSPORT_CAPABILITIES,
  commands: buildTransportCommands(),
  invoke: async (input) => ({
    outcome: "OK" as const,
    exit_code: 0 as const,
    frame: { kind: "snapshot" as const, token: "tok", text: `ran ${input.command}`, json: JSON.stringify({ command: input.command }) },
    render_entities: [],
  }),
};

type WriteFn = typeof process.stdout.write;
const captureStdout = (fn: () => void): string => {
  const original = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  const capture: WriteFn = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    chunks.push(String(chunk));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    cb?.(null);
    return true;
  };
  process.stdout.write = capture;
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join("");
};

describe("client strict surfaces", () => {
  test("mcp initialize negotiates only supported protocol versions", async () => {
    const ok = await handleMcpLine(
      app,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    );
    expect(ok).toContain('"protocolVersion":"2025-06-18"');
    const missing = await handleMcpLine(app, undefined, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }));
    expect(missing).toContain("protocolVersion must be a non-empty string");
    const unsupported = await handleMcpLine(
      app,
      undefined,
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
    );
    expect(unsupported).toContain("unsupported initialize protocolVersion");
    expect(unsupported).not.toContain('"protocolVersion":"1999-01-01"');
  });

  test("shell invocation carries canonical transport from one argv parse", () => {
    const shell = runOf(["emit", "orders.place", "--dedup-key", "k1", "--wait"]);
    expect(shell.verb).toBe("emit");
    expect(shell.transport.command).toBe("emit");
    expect(shell.transport.args["target"]).toBe("orders.place");
    expect(shell.transport.args["dedup_key"]).toBe("k1");
    expect(shell.transport.args["wait"]).toBe(true);
  });

  test("help budget pages output and rejects invalid budget", () => {
    const out = captureStdout(() => {
      emitHelp(undefined, "json", { help: true, budget: 50, after: "0" });
    });
    expect(out).toContain("help_next_offset");
    expect(() => emitHelp(undefined, "json", { help: true, budget: 0 })).toThrow("budget");
  });
});
