import { describe, expect, test } from "bun:test";
import type { SchemaNode } from "@capcli/protocol";
import {
  CONFORMANCE_CORPUS,
  CONFORMANCE_JSON_HUMAN_EDITS,
  CONFORMANCE_JSON_MALFORMED,
  CONFORMANCE_SCHEMA,
  FsDiagError,
  NFS3ERR_INVAL,
  NFS3ERR_PERM,
  assertConformance,
  deepEqualStrict,
  jsonCodec,
  jsonlCodec,
  runConformance,
  toonCodec,
  yamlCodec,
} from "../src/index.js";
import type { ConformanceAcceptedCase } from "../src/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const meta = {};
const rowSchema: SchemaNode = {
  kind: "object",
  properties: {
    pk: { kind: "primitive", primitive: "string", meta },
    label: { kind: "optional", inner: { kind: "primitive", primitive: "string", meta }, meta },
    count: { kind: "optional", inner: { kind: "primitive", primitive: "int", meta }, meta },
    note: { kind: "optional", inner: { kind: "nullable", inner: { kind: "primitive", primitive: "string", meta }, meta }, meta },
  },
  required: ["pk"],
  additional_properties: false,
  meta,
};

interface Row {
  readonly pk: string;
  readonly label?: string;
  readonly count?: number;
  readonly note?: string | null;
}

const assertCodecReject = (fn: () => unknown, nfs_status: number): FsDiagError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof FsDiagError) {
      expect(error.nfs_status).toBe(nfs_status);
      return error;
    }
    throw new FsDiagError("E_CONTRACT_VIOLATION", `expected FsDiagError nfs status ${nfs_status}, got ${String(error)}`);
  }
  throw new FsDiagError("E_CONTRACT_VIOLATION", `expected FsDiagError nfs status ${nfs_status}`);
};

describe("conformance harness", () => {
  test("json passes the full corpus with malformed rejection", () => {
    const report = assertConformance(jsonCodec(), CONFORMANCE_SCHEMA, CONFORMANCE_CORPUS, {
      malformed: CONFORMANCE_JSON_MALFORMED,
      accepted: CONFORMANCE_JSON_HUMAN_EDITS satisfies readonly ConformanceAcceptedCase[],
    });
    expect(report.ok).toBe(true);
    expect(report.cases.length).toBe(CONFORMANCE_CORPUS.length + CONFORMANCE_JSON_MALFORMED.length + CONFORMANCE_JSON_HUMAN_EDITS.length);
  });

  test("yaml passes the full corpus with malformed rejection", () => {
    const report = assertConformance(yamlCodec(), CONFORMANCE_SCHEMA, CONFORMANCE_CORPUS, {
      malformed: [enc.encode("s: [unclosed\n"), enc.encode("\t- bad\n"), new Uint8Array([0xff])],
    });
    expect(report.ok).toBe(true);
    expect(report.cases.length).toBe(CONFORMANCE_CORPUS.length + 3);
  });

  test("toon is read-only across the corpus", () => {
    const report = runConformance(toonCodec(), CONFORMANCE_SCHEMA, CONFORMANCE_CORPUS);
    expect(report.mode).toBe("ro");
    expect(report.ok).toBe(true);
  });

  test("deepEqualStrict distinguishes types and absence", () => {
    expect(deepEqualStrict(1, "1")).toBe(false);
    expect(deepEqualStrict({ a: null }, {})).toBe(false);
    expect(deepEqualStrict({ a: 1 }, { a: 1 })).toBe(true);
    expect(deepEqualStrict([1, [2]], [1, [2]])).toBe(true);
    expect(deepEqualStrict(-0, 0)).toBe(false);
  });
});

describe("json codec", () => {
  const codec = jsonCodec<Row>();

  test("encode is canonical JCS with sorted keys and trailing newline", () => {
    expect(dec.decode(codec.encode({ pk: "a", count: 2 }, rowSchema))).toBe('{"count":2,"pk":"a"}\n');
  });

  test("decode accepts pretty, unsorted, spaced human edits; encode stays canonical", () => {
    expect(codec.decode?.(enc.encode('{\n  "pk": "a",\n  "count": 2\n}\n'), rowSchema)).toEqual({ pk: "a", count: 2 });
    expect(codec.decode?.(enc.encode('{ "count" : 2 , "pk" : "a" }'), rowSchema)).toEqual({ pk: "a", count: 2 });
    expect(codec.decode?.(enc.encode('{"pk":"a"}\n\n'), rowSchema)).toEqual({ pk: "a" });
    expect(dec.decode(codec.encode({ count: 2, pk: "a" }, rowSchema))).toBe('{"count":2,"pk":"a"}\n');
  });

  test("decode rejects duplicate keys, non-finite, malformed, and schema-invalid input", () => {
    assertCodecReject(() => codec.decode?.(enc.encode('{"pk":"a","pk":"b"}'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode('{"pk":"a","note":"x","note":null}'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode('{"pk":"a","count":1e999}'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode('{"pk":"a","count":-0}'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("{"), rowSchema), NFS3ERR_INVAL);
    const schemaError = assertCodecReject(() => codec.decode?.(enc.encode('{"count":2}'), rowSchema), NFS3ERR_INVAL);
    expect(schemaError.field_path).toBe("$.pk");
    assertCodecReject(() => codec.decode?.(enc.encode('{"pk":"a","extra":1}'), rowSchema), NFS3ERR_INVAL);
  });

  test("strict_canonical is explicit opt-in only", () => {
    const strict = jsonCodec<Row>({ strict_canonical: true });
    expect(strict.decode?.(enc.encode('{"pk":"a"}'), rowSchema)).toEqual({ pk: "a" });
    expect(strict.decode?.(enc.encode('{"pk":"a"}\n'), rowSchema)).toEqual({ pk: "a" });
    assertCodecReject(() => strict.decode?.(enc.encode('{ "pk": "a" }'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => strict.decode?.(enc.encode('{\n  "pk": "a"\n}\n'), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => strict.decode?.(enc.encode('{"pk":"a"}\n\n'), rowSchema), NFS3ERR_INVAL);
  });
});

describe("yaml codec", () => {
  const codec = yamlCodec<Row>();

  test("encode is deterministic with sorted keys and round-trips Norway strings", () => {
    const doc = { pk: "no", label: "0123", count: 7 };
    const encoded = dec.decode(codec.encode(doc, rowSchema));
    expect(encoded).toBe('count: 7\nlabel: "0123"\npk: no\n');
    expect(codec.decode?.(enc.encode(encoded), rowSchema)).toEqual(doc);
  });

  test("core schema keeps no/yes/on/off as strings and parses 0123 as 123", () => {
    const schema: SchemaNode = {
      kind: "object",
      properties: {
        a: { kind: "primitive", primitive: "string", meta },
        b: { kind: "primitive", primitive: "string", meta },
        c: { kind: "primitive", primitive: "int", meta },
        d: { kind: "primitive", primitive: "string", meta },
      },
      required: ["a", "b", "c", "d"],
      additional_properties: false,
      meta,
    };
    expect(yamlCodec().decode?.(enc.encode("a: no\nb: on\nc: 0123\nd: 2026-01-01\n"), schema)).toEqual({
      a: "no",
      b: "on",
      c: 123,
      d: "2026-01-01",
    });
  });

  test("decode rejects anchors, aliases, tags, merge keys, duplicate keys, multi-document", () => {
    assertCodecReject(() => codec.decode?.(enc.encode("pk: &x a\nlabel: b\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: a\nlabel: *x\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: !!str a\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: !custom a\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: a\n<<: {label: b}\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: a\npk: b\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("---\npk: a\n---\npk: b\n"), rowSchema), NFS3ERR_INVAL);
  });

  test("decode rejects schema-invalid and non-finite values", () => {
    assertCodecReject(() => codec.decode?.(enc.encode("count: 2\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: a\ncount: .inf\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: a\nunknown: 1\n"), rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.decode?.(enc.encode("pk: true\n"), rowSchema), NFS3ERR_INVAL);
  });
});

describe("jsonl codec", () => {
  test("without diff_key it is read-only and decode rejects EPERM", () => {
    const codec = jsonlCodec<Row>();
    expect(codec.mode).toBe("ro");
    const encoded = codec.encode([{ pk: "a" }, { pk: "b", count: 1 }], rowSchema);
    expect(dec.decode(encoded)).toBe('{"pk":"a"}\n{"count":1,"pk":"b"}\n');
    assertCodecReject(() => codec.decode(encoded, rowSchema), NFS3ERR_PERM);
    assertCodecReject(() => codec.diff([], []), NFS3ERR_PERM);
  });

  test("with diff_key it round-trips rows and rejects malformed lines with line numbers", () => {
    const codec = jsonlCodec<Row>({ diff_key: (row) => row.pk });
    expect(codec.mode).toBe("rw");
    const rows: Row[] = [
      { pk: "a", label: "x,y" },
      { pk: "b", note: null },
    ];
    expect(codec.decode(codec.encode(rows, rowSchema), rowSchema)).toEqual(rows);
    expect(codec.decode(enc.encode(""), rowSchema)).toEqual([]);
    const malformed = assertCodecReject(() => codec.decode(enc.encode('{"pk":"a"}\n{bad}\n'), rowSchema), NFS3ERR_INVAL);
    expect(malformed.line).toBe(2);
    const emptyLine = assertCodecReject(() => codec.decode(enc.encode('{"pk":"a"}\n\n{"pk":"b"}\n'), rowSchema), NFS3ERR_INVAL);
    expect(emptyLine.line).toBe(2);
    expect(codec.decode(enc.encode('{ "count" : 2 , "pk" : "a" }\n{"pk": "b"}\n'), rowSchema)).toEqual([
      { pk: "a", count: 2 },
      { pk: "b" },
    ]);
    const dupKey = assertCodecReject(() => codec.decode(enc.encode('{"pk":"a","pk":"b"}\n'), rowSchema), NFS3ERR_INVAL);
    expect(dupKey.line).toBe(1);
    const strict = jsonlCodec<Row>({ diff_key: (row) => row.pk, strict_canonical: true });
    expect(strict.decode(enc.encode('{"pk":"a"}\n'), rowSchema)).toEqual([{ pk: "a" }]);
    expect(strict.decode(enc.encode('{"pk":"a"}\r\n{"pk":"b"}\r\n'), rowSchema)).toEqual([{ pk: "a" }, { pk: "b" }]);
    const spaced = assertCodecReject(() => strict.decode(enc.encode('{"pk": "a"}\n'), rowSchema), NFS3ERR_INVAL);
    expect(spaced.line).toBe(1);
  });

  test("diff is by primary key, never line index", () => {
    const codec = jsonlCodec<Row>({ diff_key: (row) => row.pk });
    const prev: Row[] = [
      { pk: "a", count: 1 },
      { pk: "b", count: 2 },
      { pk: "c", count: 3 },
    ];
    expect(codec.diff(prev, [...prev].reverse())).toEqual({ created: [], updated: [], deleted: [] });
    const next: Row[] = [{ pk: "b", count: 2 }, { pk: "a", count: 9 }, { pk: "d" }];
    expect(codec.diff(prev, next)).toEqual({ created: [{ pk: "d" }], updated: [{ pk: "a", count: 9 }], deleted: ["c"] });
    assertCodecReject(() => codec.diff(prev, [{ pk: "a" }, { pk: "a" }]), NFS3ERR_INVAL);
  });
});

describe("toon codec", () => {
  const codec = toonCodec<Row>();

  test("encode is deterministic with schema-order columns and defined escaping", () => {
    const rows: Row[] = [
      { pk: "a,b", label: 'say "hi"\nbye', count: 2, note: null },
      { pk: "plain" },
      { pk: "\\N", label: "", note: "\\A" },
    ];
    const encoded = dec.decode(codec.encode(rows, rowSchema));
    expect(encoded).toBe('#!toon/1\npk,label,count,note\na\\,b,say "hi"\\nbye,2,\\N\nplain,\\A,\\A,\\A\n\\\\N,,\\A,\\\\A\n');
    expect(dec.decode(codec.encode(rows, rowSchema))).toBe(encoded);
  });

  test("single document encodes as one row and decode rejects EPERM", () => {
    expect(dec.decode(codec.encode({ pk: "only", count: 1 }, rowSchema))).toBe("#!toon/1\npk,label,count,note\nonly,\\A,1,\\A\n");
    expect(codec.mode).toBe("ro");
    assertCodecReject(() => codec.decode?.(enc.encode("anything"), rowSchema), NFS3ERR_PERM);
  });

  test("encode rejects schema-invalid rows and non-object schemas", () => {
    assertCodecReject(() => toonCodec<Partial<Row>>().encode([{ count: 1 }], rowSchema), NFS3ERR_INVAL);
    assertCodecReject(() => codec.encode({ pk: "a" }, { kind: "primitive", primitive: "string", meta }), NFS3ERR_INVAL);
  });
});
