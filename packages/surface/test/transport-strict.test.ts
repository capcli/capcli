import { describe, expect, test } from "bun:test";
import type { CapcliVerb, JcsValue, TransportInvocationResult } from "@capcli/protocol";
import type { AxisFlags, TransportInvocationInput } from "@dyffr/contracts";
import { parseTransportInvocationCore } from "../src/dispatch.wire.js";
import { createDaemonRpcLineHandler } from "../src/rpc.wire.js";

describe("strict transport arg shape", () => {
  const shape = (verb: CapcliVerb, args: Record<string, JcsValue>, sync: AxisFlags = {}, headers: Record<string, string> = {}) => {
    const input: TransportInvocationInput = { command: verb, args, headers, traceId: "t", sync };
    return parseTransportInvocationCore(verb, input).sync;
  };

  test("exact types reject without coercion at every level", () => {
    expect(() => shape("status", { caps: "true" })).toThrow(/true\|false/);
    expect(() => shape("status", { caps: true, budget: "10" })).toThrow(/integer 1\.\.500/);
    expect(() => shape("inspect", { target: "cell", turns: true, limit: "5" })).toThrow(/integer/);
    expect(() => shape("query", { view: "v", params: { limit: 5 } })).toThrow(/non-empty string/);
    expect(() => shape("query", { view: "v", fields: "a,b" })).toThrow(/string\[\]/);
    expect(() => shape("status", { caps: null })).toThrow(/must not be null/);
    expect(() => shape("query", { view: 5 })).toThrow(/non-empty string/);
    expect(() => shape("status", { env: 5 })).toThrow(/requires string/);
    expect(() => shape("status", { bogus: 1 })).toThrow(/unknown status argument/);
    expect(() => shape("status", {}, {}, { "x-bogus": "1" })).toThrow(/unknown header/);
  });

  test("top-level sync keys merge and conflicts reject", () => {
    expect(shape("status", { format: "json" }).format).toBe("json");
    expect(shape("query", { view: "v", budget: 10 }).budget).toBe(10);
    expect(() => shape("status", { format: "json" }, { format: "compact" })).toThrow(/conflicting format/);
  });

  test("rpc envelope unknown keys and loose control frames reject", async () => {
    const okResult: TransportInvocationResult = {
      outcome: "OK",
      exit_code: 0,
      frame: { kind: "snapshot", token: null, text: "ok", json: "{}" },
    };
    const handler = createDaemonRpcLineHandler(
      async () => ({ result: okResult }),
      async () => ({ state_modified: false, data: {} }),
    );
    await expect(
      handler(
        JSON.stringify({
          kind: "transport",
          bogus: 1,
          input: { command: "status", args: {}, sync: {}, headers: {}, trace_id: "t", auth_header: null },
        }),
        null,
      ),
    ).rejects.toThrow(/unknown RPC transport frame key/);
    await expect(
      handler(JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: null, bogus: 1 }), null),
    ).rejects.toThrow(/unknown RPC control frame key/);
    await expect(handler(JSON.stringify({ kind: "control", verb: 5, payload: {}, permit_token: null }), null)).rejects.toThrow(
      /control verb must be a non-empty string/,
    );
    await expect(handler(JSON.stringify({ kind: "control", verb: "down", payload: null, permit_token: null }), null)).rejects.toThrow(
      /must not be null/,
    );
    await expect(
      handler(
        JSON.stringify({
          kind: "transport",
          archive: { entries: [], slice_cell: null, bogus: 1 },
          input: { command: "verify", args: {}, sync: {}, headers: {}, trace_id: "t", auth_header: null },
        }),
        null,
      ),
    ).rejects.toThrow(/unknown archive key/);
  });
});
