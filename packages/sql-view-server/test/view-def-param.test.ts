import { describe, expect, test } from "bun:test";
import { resolvedViewSpecOfJcsCore } from "@capcli/protocol";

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

describe("resolvedViewSpecOfJcsCore", () => {
  test("accepts a closed view def and undefined", () => {
    expect(resolvedViewSpecOfJcsCore(undefined)).toBeUndefined();
    expect(resolvedViewSpecOfJcsCore(DEF)?.id).toBe("probe");
  });

  test("rejects unknown keys and malformed fields typed", () => {
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, evil: true })).toThrow('unknown view def key "evil"');
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, sql: "" })).toThrow();
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, columns: [{ name: "x" }] })).toThrow();
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, root_only: "yes" })).toThrow();
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, keyCol: "partition_key" })).toThrow('unknown view def key "keyCol"');
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, columns: [{ name: "x", type: "string", field_class: "key", evil: true }] })).toThrow(
      'unknown view def column key "evil"',
    );
    expect(() => resolvedViewSpecOfJcsCore({ ...DEF, params: [{ name: "x", type: "string", optional: true, evil: true }] })).toThrow(
      'unknown view def param key "evil"',
    );
    const { volatile_cols: _volatile, ...missingVolatile } = DEF;
    expect(() => resolvedViewSpecOfJcsCore(missingVolatile)).toThrow();
    const { secret_cols: _secret, ...missingSecret } = DEF;
    expect(() => resolvedViewSpecOfJcsCore(missingSecret)).toThrow();
    const { root_only: _root, ...missingRoot } = DEF;
    expect(() => resolvedViewSpecOfJcsCore(missingRoot)).toThrow();
    expect(() => resolvedViewSpecOfJcsCore("nope")).toThrow("must be an object");
  });
});
