import { isArrayOf, utf8Bytes } from "@capcli/protocol";
import type { SchemaNode } from "@capcli/protocol";
import { checkedDoc, invalid } from "./codec.core.js";
import { CodecError } from "./codec.core.js";
import type { FsCodec } from "./codec.types.js";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function deepEqualStrict(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (isArrayOf<unknown>(a) && isArrayOf<unknown>(b)) {
    return a.length === b.length && a.every((item, index) => deepEqualStrict(item, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && deepEqualStrict(a[key], b[key]));
}

const meta = {};
const stringNode: SchemaNode = { kind: "primitive", primitive: "string", meta };
const numberNode: SchemaNode = { kind: "primitive", primitive: "number", meta };
const intNode: SchemaNode = { kind: "primitive", primitive: "int", meta };
const booleanNode: SchemaNode = { kind: "primitive", primitive: "boolean", meta };
const optional = (inner: SchemaNode): SchemaNode => ({ kind: "optional", inner, meta });
const nullable = (inner: SchemaNode): SchemaNode => ({ kind: "nullable", inner, meta });
const arrayOf = (items: SchemaNode): SchemaNode => ({ kind: "array", items, meta });
const objectOf = (properties: Readonly<Record<string, SchemaNode>>, required: readonly string[]): SchemaNode => ({
  kind: "object",
  properties,
  required,
  additionalProperties: false,
  meta,
});

export const CONFORMANCE_SCHEMA: SchemaNode = objectOf(
  {
    s: optional(stringNode),
    sn: optional(nullable(stringNode)),
    n: optional(numberNode),
    i: optional(intNode),
    b: optional(booleanNode),
    arr_s: optional(arrayOf(stringNode)),
    arr_n: optional(arrayOf(numberNode)),
    obj: optional(objectOf({ x: stringNode, y: optional(numberNode), z: optional(booleanNode) }, ["x"])),
    nested: optional(
      objectOf(
        {
          list: arrayOf(objectOf({ k: stringNode, v: optional(nullable(numberNode)) }, ["k"])),
          deep: optional(objectOf({ leaf: arrayOf(arrayOf(stringNode)) }, ["leaf"])),
        },
        ["list"],
      ),
    ),
  },
  [],
);

export interface ConformanceCase {
  readonly name: string;
  readonly doc: Readonly<Record<string, unknown>>;
}

export const CONFORMANCE_CORPUS: readonly ConformanceCase[] = [
  { name: "empty-object", doc: {} },
  { name: "empty-string", doc: { s: "" } },
  { name: "null", doc: { sn: null } },
  { name: "absent-vs-null", doc: { s: "present", sn: null } },
  { name: "escaped-quotes", doc: { s: "a\"b\\c'd" } },
  { name: "commas", doc: { s: "a,b,,c," } },
  { name: "newlines", doc: { s: "line1\nline2\r\nline3\ttab" } },
  { name: "unicode", doc: { s: "héllo 🌍 ünïcödé 日本語" } },
  { name: "integer", doc: { i: 42, n: -7 } },
  { name: "float", doc: { n: 1.5, i: 0 } },
  { name: "float-exponent", doc: { n: 1.25e-8 } },
  { name: "boolean-true", doc: { b: true } },
  { name: "boolean-false", doc: { b: false } },
  { name: "string-no", doc: { s: "no" } },
  { name: "string-yes", doc: { s: "yes" } },
  { name: "string-on", doc: { s: "on" } },
  { name: "string-off", doc: { s: "off" } },
  { name: "string-0123", doc: { s: "0123" } },
  { name: "string-number", doc: { s: "1", n: 1 } },
  { name: "arrays", doc: { arr_s: ["", "no", "a,b", "x\ny"], arr_n: [0, 1, -2.5, 1000000] } },
  { name: "empty-arrays", doc: { arr_s: [], arr_n: [] } },
  { name: "nested-object", doc: { obj: { x: "on", y: 3.25, z: false } } },
  {
    name: "deeply-nested",
    doc: {
      nested: {
        list: [
          { k: "a", v: null },
          { k: "0123", v: 9 },
        ],
        deep: { leaf: [["x"], [], ["y,z", ""]] },
      },
    },
  },
  {
    name: "full-document",
    doc: {
      s: "yes",
      sn: null,
      n: 2.5,
      i: 123,
      b: true,
      arr_s: ["off"],
      arr_n: [123],
      obj: { x: "", z: true },
      nested: { list: [] },
    },
  },
];

export interface ConformanceAcceptedCase {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly doc: Readonly<Record<string, unknown>>;
}

export const CONFORMANCE_JSON_HUMAN_EDITS: readonly ConformanceAcceptedCase[] = [
  {
    name: "human-pretty-unsorted",
    bytes: utf8Bytes('{\n  "s": "edited",\n  "obj": { "y": 3, "x": "a" },\n  "i": 2\n}\n'),
    doc: { s: "edited", obj: { x: "a", y: 3 }, i: 2 },
  },
  {
    name: "human-spaced-single-line",
    bytes: utf8Bytes('{ "i" : 7 , "b" : true }'),
    doc: { i: 7, b: true },
  },
  {
    name: "human-trailing-blank-lines",
    bytes: utf8Bytes('{"s":"x"}\n\n'),
    doc: { s: "x" },
  },
];

export const CONFORMANCE_JSON_MALFORMED: readonly Uint8Array[] = [
  utf8Bytes("{"),
  utf8Bytes("not json"),
  new Uint8Array([0xff, 0xfe]),
  utf8Bytes('{"s":1,}'),
  utf8Bytes('{"s":"a","s":"b"}'),
  utf8Bytes('{"obj":{"x":"a","x":"b"}}'),
  utf8Bytes('{"n":1e999}'),
  utf8Bytes('{"n":-0}'),
  utf8Bytes('{"s":"\\ud800"}'),
  utf8Bytes('{"s":"x"} {"s":"y"}'),
];

export interface ConformanceCaseResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string | undefined;
}

export interface ConformanceReport {
  readonly codecId: string;
  readonly mode: "ro" | "rw";
  readonly ok: boolean;
  readonly cases: readonly ConformanceCaseResult[];
}

export interface ConformanceOptions {
  readonly malformed?: readonly Uint8Array[] | undefined;
  readonly accepted?: readonly ConformanceAcceptedCase[] | undefined;
}

const errorDetail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const caseResult = (name: string, run: () => ConformanceCaseResult): ConformanceCaseResult => {
  try {
    return run();
  } catch (error) {
    return { name, ok: false, detail: errorDetail(error) };
  }
};

const expectCodecReject = (name: string, code: "EPERM" | "EINVAL", run: () => void, acceptedDetail: string): ConformanceCaseResult => {
  try {
    run();
    return { name, ok: false, detail: acceptedDetail };
  } catch (error) {
    const ok = error instanceof CodecError && error.code === code;
    return { name, ok, detail: ok ? undefined : `expected ${code}, got ${errorDetail(error)}` };
  }
};

function readOnlyCaseResult<Doc>(
  codec: FsCodec<Doc>,
  schema: SchemaNode,
  testCase: ConformanceCase,
  encoded: Uint8Array,
): ConformanceCaseResult {
  if (codec.decode === undefined) return { name: testCase.name, ok: true, detail: undefined };
  return expectCodecReject(testCase.name, "EPERM", () => codec.decode?.(encoded, schema), "read-only decode did not reject");
}

function conformanceCaseResult<Doc>(codec: FsCodec<Doc>, schema: SchemaNode, testCase: ConformanceCase): ConformanceCaseResult {
  return caseResult(testCase.name, () => {
    const encoded = codec.encode(checkedDoc<Doc>(testCase.doc), schema);
    if (codec.mode === "ro") return readOnlyCaseResult(codec, schema, testCase, encoded);
    if (codec.decode === undefined) return { name: testCase.name, ok: false, detail: "rw codec has no decode" };
    const decoded: unknown = codec.decode(encoded, schema);
    const ok = deepEqualStrict(decoded, testCase.doc);
    return { name: testCase.name, ok, detail: ok ? undefined : "round-trip value differs from input" };
  });
}

function malformedCaseResult<Doc>(codec: FsCodec<Doc>, schema: SchemaNode, bytes: Uint8Array, index: number): ConformanceCaseResult {
  return expectCodecReject(`malformed-${index}`, "EINVAL", () => codec.decode?.(bytes, schema), "malformed bytes did not reject");
}

function acceptedCaseResult<Doc>(codec: FsCodec<Doc>, schema: SchemaNode, testCase: ConformanceAcceptedCase): ConformanceCaseResult {
  return caseResult(testCase.name, () => {
    const decoded: unknown = codec.decode?.(testCase.bytes, schema);
    const ok = deepEqualStrict(decoded, testCase.doc);
    return { name: testCase.name, ok, detail: ok ? undefined : "accepted bytes decoded to a different value" };
  });
}

type ConformanceFn = <Doc>(
  codec: FsCodec<Doc>,
  schema: SchemaNode,
  docs: readonly ConformanceCase[],
  options?: ConformanceOptions,
) => ConformanceReport;

export const runConformance: ConformanceFn = (codec, schema, docs, options = {}) => {
  const docCases = docs.map((testCase) => conformanceCaseResult(codec, schema, testCase));
  const malformedCases =
    codec.mode === "rw" && codec.decode !== undefined
      ? (options.malformed ?? []).map((bytes, index) => malformedCaseResult(codec, schema, bytes, index))
      : [];
  const acceptedCases =
    codec.mode === "rw" && codec.decode !== undefined
      ? (options.accepted ?? []).map((testCase) => acceptedCaseResult(codec, schema, testCase))
      : [];
  const cases = [...docCases, ...malformedCases, ...acceptedCases];
  return { codecId: codec.id, mode: codec.mode, ok: cases.every((entry) => entry.ok), cases };
};

export const assertConformance: ConformanceFn = (codec, schema, docs, options = {}) => {
  const report = runConformance(codec, schema, docs, options);
  if (!report.ok) {
    const failures = report.cases.filter((entry) => !entry.ok).map((entry) => `${entry.name}: ${entry.detail ?? "failed"}`);
    return invalid(`codec ${codec.id} failed conformance: ${failures.join("; ")}`);
  }
  return report;
};
