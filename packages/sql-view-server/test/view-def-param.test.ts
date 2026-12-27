import { describe, expect, test } from "bun:test";
import { validateViewDefParam } from "../src/server.wire.js";

const DEF = {
  id: "probe",
  sql: "SELECT 'a' AS partition_key",
  keyCol: "partition_key",
  optionalParams: [],
  params: [],
  columns: [{ name: "partition_key", type: "string", field_class: "key" }],
  fenceCols: [],
  volatileCols: [],
  secretCols: [],
  rootOnly: false,
};

describe("validateViewDefParam", () => {
  test("accepts a closed view def and undefined", () => {
    expect(validateViewDefParam(undefined)).toBeUndefined();
    expect(validateViewDefParam(DEF)?.id).toBe("probe");
  });

  test("rejects unknown keys and malformed fields typed", () => {
    expect(() => validateViewDefParam({ ...DEF, evil: true })).toThrow("unknown key evil");
    expect(() => validateViewDefParam({ ...DEF, sql: "" })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam({ ...DEF, columns: [{ name: "x" }] })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam({ ...DEF, rootOnly: "yes" })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam("nope")).toThrow("must be an object");
  });
});
