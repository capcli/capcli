import { describe, expect, test } from "bun:test";
import { validateViewDefParam } from "../src/server.wire.js";

const DEF = {
  id: "probe",
  sql: "SELECT 'a' AS partition_key",
  key_col: "partition_key",
  key_cell: "order",
  priority_col: "partition_key",
  optional_params: [],
  params: [{ name: "account_id", type: "string", optional: true }],
  columns: [{ name: "partition_key", type: "string", field_class: "key" }],
  fence_cols: [],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
};

describe("validateViewDefParam", () => {
  test("accepts a closed view def and undefined", () => {
    expect(validateViewDefParam(undefined)).toBeUndefined();
    expect(validateViewDefParam(DEF)?.id).toBe("probe");
  });

  test("rejects unknown keys and malformed fields typed", () => {
    expect(() => validateViewDefParam({ ...DEF, evil: true })).toThrow('unknown query.route def key "evil"');
    expect(() => validateViewDefParam({ ...DEF, sql: "" })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam({ ...DEF, columns: [{ name: "x" }] })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam({ ...DEF, root_only: "yes" })).toThrow("query.route def must carry");
    expect(() => validateViewDefParam({ ...DEF, keyCol: "partition_key" })).toThrow('unknown query.route def key "keyCol"');
    expect(() => validateViewDefParam({ ...DEF, columns: [{ name: "x", type: "string", field_class: "key", evil: true }] })).toThrow(
      'unknown query.route def columns entry key "evil"',
    );
    expect(() => validateViewDefParam({ ...DEF, params: [{ name: "x", type: "string", optional: true, evil: true }] })).toThrow(
      'unknown query.route def params entry key "evil"',
    );
    const { volatile_cols: _volatile, ...missingVolatile } = DEF;
    expect(() => validateViewDefParam(missingVolatile)).toThrow("query.route def must carry");
    const { secret_cols: _secret, ...missingSecret } = DEF;
    expect(() => validateViewDefParam(missingSecret)).toThrow("query.route def must carry");
    const { root_only: _root, ...missingRoot } = DEF;
    expect(() => validateViewDefParam(missingRoot)).toThrow("query.route def must carry");
    expect(() => validateViewDefParam("nope")).toThrow("must be an object");
  });
});
