import { describe, expect, test } from "bun:test";
import { encodeCursor, parseCursor } from "../src/index.js";

describe("CursorState bundle_sha null", () => {
  test("encodes and decodes null bundle_sha before first applied bundle", () => {
    const text = encodeCursor({ after_seq: 0, bundle_sha: null });
    expect(text).toBe('{"after_seq":0,"bundle_sha":null}\n');
    expect(parseCursor(text)).toEqual({ after_seq: 0, bundle_sha: null });
    expect(parseCursor('{"after_seq":42,"bundle_sha":null}')).toEqual({ after_seq: 42, bundle_sha: null });
  });

  test("still encodes and decodes string bundle_sha", () => {
    const sha = "b".repeat(64);
    expect(parseCursor(encodeCursor({ after_seq: 9, bundle_sha: sha }))).toEqual({ after_seq: 9, bundle_sha: sha });
  });

  test("fails closed on missing bundle_sha key", () => {
    expect(() => parseCursor('{"after_seq":1}')).toThrow("bundle_sha is required");
  });

  test("fails closed on non-string non-null bundle_sha", () => {
    for (const bad of [
      '{"after_seq":1,"bundle_sha":42}',
      '{"after_seq":1,"bundle_sha":true}',
      '{"after_seq":1,"bundle_sha":{}}',
      '{"after_seq":1,"bundle_sha":[]}',
      '{"after_seq":1,"bundle_sha":""}',
    ]) {
      expect(() => parseCursor(bad)).toThrow("bundle_sha must be a non-empty string or null");
    }
  });

  test("fails closed on unknown keys and bad after_seq with null bundle_sha", () => {
    expect(() => parseCursor('{"after_seq":1,"bundle_sha":null,"extra":1}')).toThrow("unknown cursor key");
    expect(() => parseCursor('{"after_seq":-1,"bundle_sha":null}')).toThrow("non-negative");
    expect(() => parseCursor('{"bundle_sha":null}')).toThrow();
  });

  test("encode rejects empty bundle_sha and bad after_seq", () => {
    expect(() => encodeCursor({ after_seq: 1, bundle_sha: "" })).toThrow("bundle_sha must be a non-empty string or null");
    expect(() => encodeCursor({ after_seq: -1, bundle_sha: null })).toThrow("non-negative integer");
    expect(() => encodeCursor({ after_seq: 1.5, bundle_sha: null })).toThrow("non-negative integer");
  });

  test("null and empty cursor text still parse as no cursor", () => {
    expect(parseCursor(null)).toBeNull();
    expect(parseCursor("")).toBeNull();
    expect(parseCursor("  \n")).toBeNull();
  });
});
