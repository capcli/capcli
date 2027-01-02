import { describe, expect, test } from "bun:test";
import { bindBearerToFrame, buildWireEnvelopeCore, decodeResultFrameCore, decodeTransportResult, receiptOutFrame } from "../src/index.js";
import type { JcsObject, JcsValue } from "../src/index.js";

const isJcsObject = (value: JcsValue | undefined): value is JcsObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const asJcsObject = (value: JcsValue | undefined): JcsObject => {
  if (!isJcsObject(value)) throw new Error("expected a JSON object");
  return value;
};

const frame = { kind: "snapshot", token: null, text: "hi", json: "{}" };
const err = { code: "E_IO_UPSTREAM", message: "upstream", retryable: false, trace_id: "t1" };
const enc = (obj: unknown) => JSON.stringify(obj);

describe("buildWireEnvelopeCore and receiptOutFrame", () => {
  test("envelope with and without auth", () => {
    const env = buildWireEnvelopeCore(
      "transport",
      { id: "req1" },
      { command: "query", args: { view: "v1" }, headers: { "x-a": "1" }, sync: { budget: 10 }, trace_id: "tr1", auth_header: "Bearer tok" },
    );
    expect(env["kind"]).toBe("transport");
    expect(env["id"]).toBe("req1");
    const input = asJcsObject(env["input"]);
    expect(input["command"]).toBe("query");
    expect(input["auth_header"]).toBe("Bearer tok");
    const noAuth = buildWireEnvelopeCore(
      "control",
      {},
      { command: "ping", args: {}, headers: {}, sync: {}, trace_id: "t", auth_header: null },
    );
    expect(asJcsObject(noAuth["input"])["auth_header"]).toBeNull();
  });
  test("receipt frame token variants", () => {
    expect(receiptOutFrame("/tmp/out.json", null).json).toBe('{"out":"/tmp/out.json"}');
    const withToken = receiptOutFrame("/tmp/out.json", "tok1");
    expect(withToken.token).toBe("tok1");
    expect(withToken.json).toContain("tok1");
    expect(withToken.text).toBe('out="/tmp/out.json"');
  });
});

describe("decodeResultFrameCore corrupt variants", () => {
  const opts = { allowed_keys: ["outcome", "exit_code", "error", "frame"], label: "result", outcome_exit_codes: { OK: 0, ERROR: 1 } };
  test("closed keys, unknown outcome, frame shape", () => {
    expect(decodeResultFrameCore(enc({ outcome: "OK", exit_code: 0, frame }), opts)["outcome"]).toBe("OK");
    expect(() => decodeResultFrameCore(enc({ outcome: "OK", exit_code: 0, bogus: 1 }), opts)).toThrow("invalid RPC transport envelope");
    expect(() => decodeResultFrameCore(enc({ outcome: "WAT", exit_code: 0 }), opts)).toThrow("missing or unknown outcome");
    expect(() => decodeResultFrameCore(enc({ outcome: "OK", exit_code: "0" }), opts)).toThrow("missing or unknown outcome");
    expect(() => decodeResultFrameCore(enc({ exit_code: 0 }), opts)).toThrow("missing or unknown outcome");
    expect(() => decodeResultFrameCore(enc({ outcome: "OK", exit_code: 0, frame: "nope" }), opts)).toThrow("frame is not an object");
    expect(() => decodeResultFrameCore(enc({ outcome: "OK", exit_code: 0, frame: { json: 5 } }), opts)).toThrow(
      "frame.json is not a string",
    );
    expect(() => decodeResultFrameCore(enc({ outcome: "OK", exit_code: 0, frame: { json: "{bad" } }), opts)).toThrow(
      "frame.json is not valid JSON",
    );
  });
});

describe("decodeTransportResult outcomes and corruption", () => {
  test("every outcome/exit pairing", () => {
    expect(decodeTransportResult(enc({ outcome: "OK", exit_code: 0, frame })).result.outcome).toBe("OK");
    expect(decodeTransportResult(enc({ outcome: "ERROR", exit_code: 1, error: err })).result.exit_code).toBe(1);
    expect(decodeTransportResult(enc({ outcome: "ERROR", exit_code: 5, error: err })).result.exit_code).toBe(5);
    expect(decodeTransportResult(enc({ outcome: "CONFLICT", exit_code: 4, error: err })).result.outcome).toBe("CONFLICT");
    expect(decodeTransportResult(enc({ outcome: "GATE_TIMEOUT", exit_code: 5, error: err })).result.outcome).toBe("GATE_TIMEOUT");
    expect(decodeTransportResult(enc({ outcome: "AMBIGUOUS_COMMIT", exit_code: 6, error: err })).result.outcome).toBe("AMBIGUOUS_COMMIT");
  });
  test("inconsistent outcome/exit and corrupt error/frame", () => {
    expect(() => decodeTransportResult(enc({ outcome: "OK", exit_code: 1, frame }))).toThrow("inconsistent");
    expect(() => decodeTransportResult(enc({ outcome: "CONFLICT", exit_code: 1, error: err }))).toThrow("inconsistent");
    expect(() => decodeTransportResult(enc({ outcome: "ERROR", exit_code: 99, error: err }))).toThrow();
    expect(() => decodeTransportResult(enc({ outcome: "ERROR", exit_code: 1, error: { ...err, bogus: 1 } }))).toThrow(
      "invalid RPC transport response",
    );
    expect(() => decodeTransportResult(enc({ outcome: "ERROR", exit_code: 1, error: { ...err, retry_after_ms: -1 } }))).toThrow(
      "invalid RPC transport response",
    );
    expect(() => decodeTransportResult(enc({ outcome: "OK", exit_code: 0, frame: { ...frame, bogus: 1 } }))).toThrow(
      "invalid RPC transport response",
    );
    expect(() =>
      decodeTransportResult(enc({ outcome: "OK", exit_code: 0, frame: { kind: "bogus", token: null, text: "x", json: "{}" } })),
    ).toThrow("corrupt RPC transport frame");
    expect(() => decodeTransportResult(enc({ outcome: "OK", exit_code: 0, frame: { kind: "snapshot", text: "x", json: "{}" } }))).toThrow(
      "corrupt RPC transport frame",
    );
    expect(() => decodeTransportResult(enc({ outcome: "OK", exit_code: 0, bogus: 1, frame }))).toThrow("invalid RPC transport response");
  });
});

describe("bindBearerToFrame", () => {
  const eq = (a: string, b: string) => a === b;
  test("null token, invalid json, non-object, unknown kind pass through", () => {
    expect(bindBearerToFrame("body", null, eq)).toBe("body");
    expect(bindBearerToFrame("{bad json", "tok", eq)).toBe("{bad json");
    expect(bindBearerToFrame("[1,2]", "tok", eq)).toBe("[1,2]");
    expect(bindBearerToFrame(enc({ kind: "other" }), "tok", eq)).toBe(enc({ kind: "other" }));
  });
  test("control frame binding and conflicts", () => {
    const bound = bindBearerToFrame(enc({ kind: "control", op: "ping" }), "tok1", eq);
    expect(JSON.parse(bound ?? "{}")["permit_token"]).toBe("tok1");
    const kept = bindBearerToFrame(enc({ kind: "control", permit_token: "tok1" }), "tok1", eq);
    expect(JSON.parse(kept ?? "{}")["permit_token"]).toBe("tok1");
    const bearerKept = bindBearerToFrame(enc({ kind: "control", permit_token: "Bearer tok1" }), "tok1", eq);
    expect(JSON.parse(bearerKept ?? "{}")["permit_token"]).toBe("tok1");
    expect(bindBearerToFrame(enc({ kind: "control", permit_token: "other" }), "tok1", eq)).toBeNull();
    expect(bindBearerToFrame(enc({ kind: "control", permit_token: "Bearer" }), "tok1", eq)).toBeNull();
    expect(bindBearerToFrame(enc({ kind: "control", permit_token: "two words" }), "tok1", eq)).toBeNull();
    expect(bindBearerToFrame(enc({ kind: "control", permit_token: 5 }), "tok1", eq)).toBeNull();
    const empty = bindBearerToFrame(enc({ kind: "control", permit_token: "" }), "tok1", eq);
    expect(JSON.parse(empty ?? "{}")["permit_token"]).toBe("tok1");
    const nul = bindBearerToFrame(enc({ kind: "control", permit_token: null }), "tok1", eq);
    expect(JSON.parse(nul ?? "{}")["permit_token"]).toBe("tok1");
  });
  test("transport frame binding and conflicts", () => {
    const noInput = bindBearerToFrame(enc({ kind: "transport" }), "tok1", eq);
    expect(JSON.parse(noInput ?? "{}")["kind"]).toBe("transport");
    const bound = bindBearerToFrame(enc({ kind: "transport", input: { command: "query", args: {} } }), "tok1", eq);
    expect(JSON.parse(bound ?? "{}")["input"]["auth_header"]).toBe("Bearer tok1");
    const kept = bindBearerToFrame(enc({ kind: "transport", input: { auth_header: "Bearer tok1", args: { permit: "tok1" } } }), "tok1", eq);
    expect(JSON.parse(kept ?? "{}")["input"]["auth_header"]).toBe("Bearer tok1");
    expect(bindBearerToFrame(enc({ kind: "transport", input: { auth_header: "Bearer other" } }), "tok1", eq)).toBeNull();
    expect(bindBearerToFrame(enc({ kind: "transport", input: { args: { permit: "other" } } }), "tok1", eq)).toBeNull();
    expect(bindBearerToFrame(enc({ kind: "transport", input: { args: { permit: "Bearer " } } }), "tok1", eq)).toBeNull();
    const rawKept = bindBearerToFrame(enc({ kind: "transport", input: { auth_header: "tok1" } }), "tok1", eq);
    expect(JSON.parse(rawKept ?? "{}")["input"]["auth_header"]).toBe("tok1");
  });
});
