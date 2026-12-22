import { describe, expect, test } from "bun:test";
import { type CapcliVerb, type JcsValue, isJcsObject, parseJcs } from "@capcli/protocol";
import type { AxisFlags, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { assertTransportArgShapeCore, buildParsedCommandFromTransportCore } from "../src/dyffr-options.core.js";
import { buildPagedHelpResultCore } from "../src/help-page.core.js";
import { createDaemonRpcLineHandler } from "../src/rpc-server.wire.js";

describe("strict transport arg shape", () => {
  const shape = (verb: CapcliVerb, args: Record<string, JcsValue>, sync: AxisFlags = {}, headers: Record<string, string> = {}) => {
    const input: TransportInvocationInput = { command: verb, args, headers, traceId: "t", sync };
    const parsed = buildParsedCommandFromTransportCore(verb, input);
    return assertTransportArgShapeCore(verb, input, parsed);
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

  test("help pages by line offset and budget", () => {
    const first = buildPagedHelpResultCore("query", { budget: 10 });
    const firstJson = parseJcs(first.syncFrame?.json ?? "{}");
    if (!isJcsObject(firstJson)) throw new Error("help json must be an object");
    const nextOffset = firstJson["help_next_offset"];
    const totalLines = firstJson["help_total_lines"];
    if (typeof nextOffset !== "number" || typeof totalLines !== "number") throw new Error("help offsets must be numbers");
    expect(first.syncFrame?.text).toContain("next page: sync.after=");
    expect(nextOffset).toBeGreaterThan(0);
    expect(totalLines).toBeGreaterThan(nextOffset);
    const second = buildPagedHelpResultCore("query", { budget: 10, after: String(nextOffset) });
    expect(second.syncFrame?.text).toContain(`help lines ${nextOffset}-`);
    expect(() => buildPagedHelpResultCore("query", { after: "bogus" })).toThrow(/line offset/);
  });

  test("rpc envelope unknown keys and loose control frames reject", async () => {
    const okResult: TransportInvocationResult = {
      outcome: "OK",
      exitCode: 0,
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
          input: { command: "status", args: {}, sync: {}, headers: {}, traceId: "t", authHeader: null },
        }),
      ),
    ).rejects.toThrow(/unknown RPC transport frame key/);
    await expect(handler(JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: null, bogus: 1 }))).rejects.toThrow(
      /unknown RPC control frame key/,
    );
    await expect(handler(JSON.stringify({ kind: "control", verb: 5, payload: {}, permit_token: null }))).rejects.toThrow(
      /control verb must be a non-empty string/,
    );
    await expect(handler(JSON.stringify({ kind: "control", verb: "down", payload: null, permit_token: null }))).rejects.toThrow(
      /must not be null/,
    );
    await expect(
      handler(
        JSON.stringify({
          kind: "transport",
          archive: { entries: [], sliceCell: null, bogus: 1 },
          input: { command: "verify", args: {}, sync: {}, headers: {}, traceId: "t", authHeader: null },
        }),
      ),
    ).rejects.toThrow(/unknown archive key/);
  });
});
