import { describe, expect, test } from "bun:test";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type RegistryCellEntry, type RegistryJson, type SchemaNode } from "@capcli/protocol";
import { checkGoldenDiffCore, classifyBundleDiffCore, computeChangedCellIdsCore } from "../src/diff.core.js";

const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const intSchema: SchemaNode = { kind: "primitive", primitive: "int", meta: {} };

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "stateless" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {},
  subscribes: {},
  fixtures: [],
  ...overrides,
});

const registry = (cells: Readonly<Record<string, RegistryCellEntry>>, sha: string): RegistryJson => ({
  bundle_sha256: sha,
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells,
  views: {},
  resources: {},
});

const SHA_A = "aa".repeat(32);
const SHA_B = "bb".repeat(32);

describe("diff classification", () => {
  test("first bundle (no previous registry) is additive_surface", () => {
    const next = registry({ order: cellEntry() }, SHA_A);
    expect(classifyBundleDiffCore(null, next)).toBe("additive_surface");
  });

  test("unchanged registry classifies as additive_test", () => {
    const prev = registry({ order: cellEntry() }, SHA_A);
    const next = registry({ order: cellEntry() }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("additive_test");
  });

  test("added message is additive_surface", () => {
    const prev = registry({ order: cellEntry() }, SHA_A);
    const next = registry({ order: cellEntry({ messages: { created: { schema: strSchema, require_clean: true } } }) }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("additive_surface");
  });

  test("added required right is loosening", () => {
    const prev = registry({ order: cellEntry() }, SHA_A);
    const next = registry({ order: cellEntry({ required_rights: ["emit:topic.extra"] }) }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("loosening");
  });

  test("removed required right is tightening", () => {
    const prev = registry({ order: cellEntry({ required_rights: ["emit:topic.extra"] }) }, SHA_A);
    const next = registry({ order: cellEntry() }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("tightening");
  });

  test("require_clean relaxed is loosening", () => {
    const prev = registry({ order: cellEntry({ messages: { created: { schema: strSchema, require_clean: true } } }) }, SHA_A);
    const next = registry({ order: cellEntry({ messages: { created: { schema: strSchema, require_clean: false } } }) }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("loosening");
  });

  test("retired cell in next registry classifies as retire", () => {
    const prev = registry({ order: cellEntry() }, SHA_A);
    const next = registry({ order: cellEntry({ retired: true }) }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("retire");
  });
});

describe("state_schema change without schema_ver bump", () => {
  test("state_schema drift with same schema_ver is flagged loosening (unbumped)", () => {
    const prev = registry({ order: cellEntry({ state_schema: intSchema }) }, SHA_A);
    const next = registry({ order: cellEntry({ state_schema: strSchema }) }, SHA_B);
    expect(classifyBundleDiffCore(prev, next)).toBe("loosening");
  });

  test("tightening state_schema change with schema_ver bump is tightening", () => {
    const prev = registry(
      {
        order: cellEntry({
          schema_ver: 1,
          state_schema: {
            kind: "object",
            properties: { a: strSchema, b: strSchema },
            required: ["a", "b"],
            additional_properties: false,
            meta: {},
          },
        }),
      },
      SHA_A,
    );
    const next = registry(
      {
        order: cellEntry({
          schema_ver: 2,
          state_schema: { kind: "object", properties: { a: strSchema }, required: ["a"], additional_properties: false, meta: {} },
        }),
      },
      SHA_B,
    );
    expect(classifyBundleDiffCore(prev, next)).toBe("tightening");
  });

  test("changed cells feed computeChangedCellIdsCore", () => {
    const prev = registry({ order: cellEntry(), keep: cellEntry() }, SHA_A);
    const next = registry({ order: cellEntry({ schema_ver: 2 }), keep: cellEntry() }, SHA_B);
    expect(computeChangedCellIdsCore(prev, next)).toEqual(["order"]);
  });

  test("golden fixture edit is detected", () => {
    const goldenFixture = {
      name: "gold",
      golden: true,
      state: null,
      message: "created",
      payload: { v: 1 },
      expect_effects: [],
    };
    const prev = registry({ order: cellEntry({ fixtures: [goldenFixture] }) }, SHA_A);
    const next = registry({ order: cellEntry({ fixtures: [{ ...goldenFixture, payload: { v: 2 } }] }) }, SHA_B);
    expect(checkGoldenDiffCore(prev, next).length).toBeGreaterThan(0);
    expect(classifyBundleDiffCore(prev, next)).toBe("golden_edit");
  });
});
