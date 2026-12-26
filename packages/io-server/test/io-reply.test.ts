import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import { normalizeIoReplyCore } from "../src/io.core.js";

describe("io reply normalization", () => {
  test("failure reply strips data, success strips error_code", () => {
    expect(normalizeIoReplyCore(false, { id: "x" }, DiagCode.E_IO_UPSTREAM)).toEqual({
      ok: false,
      error_code: DiagCode.E_IO_UPSTREAM,
    });
    expect(normalizeIoReplyCore(true, { id: "x" }, DiagCode.E_IO_UPSTREAM)).toEqual({
      ok: true,
      data: { id: "x" },
    });
  });
});
