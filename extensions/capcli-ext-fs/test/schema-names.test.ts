import { describe, expect, test } from "bun:test";
import { DiagCode, createCapcliError, decodeUtf8, isSnakeNameCore, utf8Bytes } from "@capcli/protocol";
import type { JcsObject, SchemaNode } from "@capcli/protocol";
import { runFsCli } from "../src/cli.wire.js";
import { toonCodec } from "../src/codec-toon.core.js";
import { partialSchemaNode } from "../src/codec.core.js";
import { FsDiagError } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.wire.js";
import { validateMountConfig } from "../src/mount-config.core.js";
import type { MountConfig } from "../src/mount-config.core.js";
import { cellSchemaNode, viewSchemaNode } from "../src/namespace-nodes.core.js";
import { FsNamespace } from "../src/namespace.wire.js";
import { decodeBundleSchemaFs, projectViewRow } from "../src/schema.core.js";
import { asFsDiagError } from "../src/transport.core.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.core.js";
import { FsWritePlane } from "../src/write-plane.wire.js";

const prim = (primitive: string): unknown => ({ kind: "primitive", primitive, meta: {} });

const objSchema = (properties: Record<string, unknown>): unknown => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta: {},
});

const cellSchema = (extra: Record<string, unknown> = {}): unknown => ({
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "id" },
  state_schema: objSchema({ id: prim("string"), title: prim("string") }),
  meta: {},
  retired: false,
  field_classes: { id: "key", title: "semantic" },
  messages: {
    register: { require_clean: true, schema: objSchema({ id: prim("string"), title: prim("string") }) },
  },
  ...extra,
});

const viewSchema = (extra: Record<string, unknown> = {}): unknown => ({
  key_col: "id",
  key_cell: "kb__node",
  optional_params: [],
  columns: [
    { name: "id", type: "string", field_class: "key" },
    { name: "title", type: "string", field_class: "semantic" },
  ],
  ...extra,
});

const bundle = (cells: Record<string, unknown>, views: Record<string, unknown> = {}): unknown => ({
  bundle_sha256: "a".repeat(64),
  cells,
  views,
});

const named = (name: string, value: unknown): Record<string, unknown> => Object.fromEntries([[name, value]]);

const moduleBundle = (): unknown =>
  bundle(
    {
      kb__node: cellSchema(),
      kb__index: cellSchema(),
      buyer: cellSchema(),
    },
    {
      kb__item_list: viewSchema(),
      kb__node: viewSchema(),
    },
  );

describe("snake_case name grammar", () => {
  test("accepts plain and single-double-underscore qualified names", () => {
    for (const name of ["node", "item_list", "kb__node", "kb__item_list", "kb2__node3", "kb__node_2", "a__b", "node2"])
      expect(isSnakeNameCore(name)).toBe(true);
  });

  test("rejects uppercase, edge underscores, triple underscores, punctuation, and double qualification", () => {
    for (const name of [
      "__bad",
      "bad__",
      "a___b",
      "Bad__x",
      "kb__Node",
      "KB__node",
      "_node",
      "node_",
      "kb___node",
      "kb____node",
      "kb__node__x",
      "a__b__c",
      "kb__*",
      "kb__node.extra",
      "kb__node/toon",
      "kb-node",
      "kb__node-",
      "1kb__node",
      "kb__1node",
      "",
      "kb__",
      "__",
      "___",
      "kb__node_",
      "_kb__node",
      ".last_error",
      "kb__node.toon",
    ])
      expect(isSnakeNameCore(name)).toBe(false);
  });

  test("rejects reserved windows and javascript names as whole names and as segments", () => {
    for (const name of [
      "con",
      "prn",
      "aux",
      "nul",
      "com1",
      "com9",
      "lpt1",
      "lpt9",
      "constructor",
      "prototype",
      "__proto__",
      "private",
      "modules",
      "kb__con",
      "kb__com1",
      "kb__lpt9",
      "kb__constructor",
      "kb__prototype",
      "kb__private",
      "kb__modules",
      "con__node",
      "private__node",
      "modules__node",
      "constructor__node",
      "com1__node",
    ])
      expect(isSnakeNameCore(name)).toBe(false);
  });
});

describe("bundle.schema qualified names without module stamps", () => {
  test("decodes qualified cells and views verbatim without module or visibility stamps", () => {
    const schema = decodeBundleSchemaFs(moduleBundle());
    expect(Object.keys(schema.cells).sort()).toEqual(["buyer", "kb__index", "kb__node"]);
    expect("module" in (schema.cells["kb__node"] ?? {})).toBe(false);
    expect("visibility" in (schema.cells["kb__node"] ?? {})).toBe(false);
    expect("module" in (schema.views["kb__item_list"] ?? {})).toBe(false);
    expect("visibility" in (schema.views["kb__item_list"] ?? {})).toBe(false);
    expect(schema.views["kb__item_list"]?.key_cell).toBe("kb__node");
  });

  test("accepts a qualified name and a plain root name", () => {
    const schema = decodeBundleSchemaFs(bundle({ kb__node: cellSchema(), buyer: cellSchema() }, { kb__item_list: viewSchema() }));
    expect(Object.keys(schema.cells).sort()).toEqual(["buyer", "kb__node"]);
    expect(Object.keys(schema.views)).toEqual(["kb__item_list"]);
  });

  test("rejects invalid cell and view names in bundle.schema", () => {
    for (const name of ["__bad", "bad__", "a___b", "Bad__x", "kb__*", "kb__node.extra", "kb__con", "con__node", "a__b__c"]) {
      expect(() => decodeBundleSchemaFs(bundle(named(name, cellSchema())))).toThrow(/snake_case/);
      expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema() }, named(name, viewSchema())))).toThrow(/snake_case/);
    }
  });

  test("rejects invalid message, column, param, key, and field class names", () => {
    const badMessage = cellSchema({
      messages: { a___b: { require_clean: true, schema: objSchema({ id: prim("string") }) } },
    });
    expect(() => decodeBundleSchemaFs(bundle({ kb__node: badMessage }))).toThrow(/snake_case/);
    expect(() =>
      decodeBundleSchemaFs(
        bundle(
          { kb__node: cellSchema() },
          { kb__item_list: viewSchema({ columns: [{ name: "Bad__x", type: "string", field_class: "key" }] }) },
        ),
      ),
    ).toThrow(/snake_case/);
    expect(() =>
      decodeBundleSchemaFs(bundle({ kb__node: cellSchema() }, { kb__item_list: viewSchema({ optional_params: ["kb__*"] }) })),
    ).toThrow(/snake_case/);
    expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema() }, { kb__item_list: viewSchema({ key_col: "a__b__c" }) }))).toThrow(
      /snake_case/,
    );
    expect(() =>
      decodeBundleSchemaFs(bundle({ kb__node: cellSchema() }, { kb__item_list: viewSchema({ key_cell: "con__node" }) })),
    ).toThrow(/snake_case/);
    expect(() =>
      decodeBundleSchemaFs(bundle({ kb__node: cellSchema({ field_classes: { id: "key", "profile.__bad": "semantic" } }) })),
    ).toThrow(/snake_case/);
  });

  test("module and visibility stamp keys fail closed as unknown keys on cells and views", () => {
    const badCells: readonly Record<string, unknown>[] = [
      { module: "kb" },
      { visibility: "private" },
      { module: "kb", visibility: "isolated" },
      { module: "kb", visibility: "Private" },
      { module: "wf", visibility: "private" },
      { module: "KB", visibility: "private" },
      { module: "private", visibility: "private" },
      { module: "modules", visibility: "private" },
      { module: "constructor", visibility: "private" },
      { module: "com1", visibility: "private" },
      { module: 123, visibility: "private" },
      { module: "kb", visibility: 123 },
      { module: "kb", visibility: "private", namespace: "kb" },
    ];
    for (const extra of badCells) expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema(extra) }))).toThrow(FsDiagError);
    expect(() => decodeBundleSchemaFs(bundle({ buyer: cellSchema({ module: "buyer", visibility: "public" }) }))).toThrow(FsDiagError);
    for (const extra of badCells)
      expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema() }, { kb__item_list: viewSchema(extra) }))).toThrow(FsDiagError);
  });

  test("dynamic meta keys cannot pollute prototypes and decoded records have no inherited entries", () => {
    expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema({ meta: named("__proto__", "x") }) }))).toThrow(/reserved/);
    expect(() => decodeBundleSchemaFs(bundle({ kb__node: cellSchema({ meta: named("constructor", "x") }) }))).toThrow(/reserved/);
    const schema = decodeBundleSchemaFs(moduleBundle());
    expect(Object.hasOwn(schema.cells, "constructor")).toBe(false);
    expect(Object.hasOwn(schema.cells, "toString")).toBe(false);
    expect(Object.hasOwn(schema.views, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(schema.cells)).toBeNull();
    expect(Object.getPrototypeOf(schema.views)).toBeNull();
    expect(projectViewRow([{ name: "constructor", type: "string", field_class: "semantic", nullable: false }], {})).toEqual({});
  });
});

describe("mount config qualified names", () => {
  test("accepts rw qualified cell with plain mapper and rejects invalid cell and mapper names", () => {
    const schema = decodeBundleSchemaFs(moduleBundle());
    validateMountConfig({ kb__node: { mode: "rw", create: "register", update: "register" } }, schema);
    expect(() => validateMountConfig({ Bad__x: { mode: "ro" } }, schema)).toThrow(/snake_case/);
    expect(() => validateMountConfig({ kb__con: { mode: "ro" } }, schema)).toThrow(/snake_case/);
    expect(() => validateMountConfig({ a___b: { mode: "ro" } }, null)).toThrow(/snake_case/);
    expect(() => validateMountConfig({ kb__node: { mode: "rw", create: "a___b" } }, schema)).toThrow(/snake_case/);
    expect(() => validateMountConfig({ kb__node: { mode: "rw", create: "constructor" } }, schema)).toThrow(/snake_case/);
    const dynamic: MountConfig = Object.fromEntries([["__proto__", { mode: "ro" }]]);
    expect(() => validateMountConfig(dynamic, schema)).toThrow(/snake_case/);
    expect(Object.hasOwn(Object.prototype, "mode")).toBe(false);
  });
});

class FakeInvoker implements RpcInvoker {
  readonly emits: JcsObject[] = [];

  async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
    if (verb === "bundle.schema") return moduleBundle();
    if (verb === "log.snapshot")
      return {
        entries: [
          {
            kind: "row",
            commit_seq: 10,
            seq: 10,
            state_epoch: 1,
            schema_ver: 1,
            cell_type: "kb__node",
            partition_key: "n1",
            scope_key: "tenant_a",
            taint: "clean",
            deleted_at: null,
            ctx_ts: 1000,
            post_state: { id: "n1", title: "Private title" },
          },
        ],
        snapshot_commit_seq: 10,
        bundle_sha: "a".repeat(64),
        has_more: false,
        next_cursor: null,
      };
    if (verb === "log.tail") return { entries: [], high_water_commit_seq: 10 };
    if (verb === "query") return [{ id: "n1", title: "Private title" }];
    if (verb === "emit") {
      this.emits.push(payload);
      return {
        signal_id: "sig_1",
        corr_id: "corr_1",
        deduplicated: false,
        commit_seq: 10,
        state_epoch: 2,
        wait_status: "settled",
      };
    }
    throw new FsDiagError("E_IO_UPSTREAM", `no fake handler for ${verb}`);
  }
}

describe("namespace index-state and write-plane qualified names", () => {
  test("serves private qualified cell dir, same-stem view file, and qualified view file with zero collision", async () => {
    const invoker = new FakeInvoker();
    const index = new FsStateIndex(invoker, { scope_key: "tenant_a" });
    await index.bootstrap();
    const mounts: MountConfig = { kb__node: { mode: "rw", create: "register", update: "register" } };
    const namespace = new FsNamespace(index, { mounts });
    const write_plane = new FsWritePlane(index, namespace, invoker, mounts);

    const rootNames = namespace.list(namespace.rootNode()).map((node) => node.name);
    expect(rootNames).toEqual([".last_error", "buyer", "kb__index", "kb__item_list.toon", "kb__node", "kb__node.toon"]);
    expect(new Set(rootNames).size).toBe(rootNames.length);

    const cellDir = namespace.resolvePath("/kb__node");
    expect(cellDir?.kind).toBe("cell_dir");
    expect(cellDir?.cell_type).toBe("kb__node");
    const sameStemView = namespace.resolvePath("/kb__node.toon");
    expect(sameStemView?.kind).toBe("view_file");
    expect(sameStemView?.view_id).toBe("kb__node");
    const viewFile = namespace.resolvePath("/kb__item_list.toon");
    expect(viewFile?.kind).toBe("view_file");
    expect(viewFile?.view_id).toBe("kb__item_list");
    if (viewFile === null || cellDir === null) throw new Error("qualified entries missing");
    expect(decodeUtf8(await namespace.readContent(viewFile))).toContain("Private title");
    expect(namespace.list(cellDir).map((node) => node.name)).toEqual(["_all.jsonl", "_all.toon", "n1.json"]);
    const rowFile = namespace.resolvePath("/kb__node/n1.json");
    if (rowFile === null) throw new Error("qualified row missing");
    expect(decodeUtf8(await namespace.readContent(rowFile))).toContain("Private title");
    expect(index.list("kb__node")).toHaveLength(1);
    expect(await index.queryView("kb__item_list")).toEqual([{ id: "n1", title: "Private title" }]);

    for (const path of ["/constructor", "/toString", "/__proto__", "/hasOwnProperty", "/constructor.toon", "/kb__*", "/kb__node.extra"])
      expect(namespace.resolvePath(path)).toBeNull();
    expect(write_plane.isRw("kb__node")).toBe(true);
    expect(write_plane.isRw("constructor")).toBe(false);
    expect(write_plane.configFor("constructor")).toBeUndefined();
    expect(write_plane.targetPath("kb__node", "n2")).toBe("/kb__node/n2.json");
    expect(write_plane.targetRefForPath("/kb__node/n2.json")).toEqual({
      cell_type: "kb__node",
      partition_key: "n2",
      path: "/kb__node/n2.json",
    });
    expect(write_plane.targetRefForPath("/constructor/n2.json")).toBeNull();
    expect(namespace.formatFor("constructor")).toBe("json");
    expect(namespace.formatFor("toString")).toBe("json");
    await expect(index.queryView("constructor")).rejects.toThrow(/not in bundle/);

    const created = write_plane.create(cellDir, "n2.json", 0);
    const written = await write_plane.write(created, 0, utf8Bytes('{"id":"n2","title":"Second"}'), 1);
    expect(written.committed).toBe(true);
    expect(invoker.emits).toHaveLength(1);
    expect(invoker.emits[0]?.["target"]).toBe("kb__node:n2.register");
  });
});

describe("dynamic key lookups", () => {
  test("cli flag, toon column, and partial schema property named like prototype members stay inert", async () => {
    const errors: string[] = [];
    const code = await runFsCli(["constructor", "x"], { env: {}, write_stderr: (text) => errors.push(text) });
    expect(code).toBe(1);
    expect(errors.join("")).toContain('unknown argument "constructor"');
    const ctorProp: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
    const schema: SchemaNode = {
      kind: "object",
      properties: Object.fromEntries([["constructor", ctorProp]]),
      required: [],
      additional_properties: false,
      meta: {},
    };
    const encoded = toonCodec({ validate: () => [] }).encode([{}], schema);
    expect(decodeUtf8(encoded)).toBe("#!toon/1\nconstructor\n\\A\n");
    const partial = partialSchemaNode({
      kind: "object",
      properties: Object.fromEntries([["__proto__", { kind: "primitive", primitive: "string", meta: {} }]]),
      required: ["__proto__"],
      additional_properties: false,
      meta: {},
    });
    expect(partial.kind).toBe("object");
    if (partial.kind !== "object") throw new Error("partial schema must stay object");
    expect(Object.hasOwn(partial.properties, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(partial.properties)).toBe(Object.prototype);
  });

  test("function mapper returning a prototype-member message name is rejected as absent", async () => {
    const invoker = new FakeInvoker();
    const index = new FsStateIndex(invoker, { scope_key: "tenant_a" });
    await index.bootstrap();
    const mounts: MountConfig = {
      kb__node: { mode: "rw", create: () => ["constructor", { id: "n3", title: "Third" }], update: "register" },
    };
    const namespace = new FsNamespace(index, { mounts });
    const write_plane = new FsWritePlane(index, namespace, invoker, mounts);
    const cellDir = namespace.resolvePath("/kb__node");
    if (cellDir === null) throw new Error("qualified cell dir missing");
    const created = write_plane.create(cellDir, "n3.json", 0);
    await expect(write_plane.write(created, 0, utf8Bytes('{"id":"n3","title":"Third"}'), 1)).rejects.toThrow(/absent from bundle/);
    expect(invoker.emits).toHaveLength(0);
  });
});

describe("typed diagnostic transport", () => {
  test("CapcliDomainError maps typed fields; duck-typed shapes fail closed as upstream", () => {
    const typed = asFsDiagError(
      createCapcliError({
        code: DiagCode.E_STALE_FENCE,
        remedy: "stale fence",
        culprit: "caller",
        expected: "3",
        actual: "4",
        next_command: "cat acct_1.json",
      }),
    );
    expect(typed.code).toBe("E_STALE_FENCE");
    expect(typed.expected).toBe("3");
    expect(typed.actual).toBe("4");
    expect(typed.exit_code).toBe(4);
    const duck = asFsDiagError({ code: "E_STALE_FENCE", diagnostic: { code: "E_STALE_FENCE", remedy: "forged" } });
    expect(duck.code).toBe("E_IO_UPSTREAM");
    expect(asFsDiagError(new Error("boom")).code).toBe("E_IO_UPSTREAM");
    expect(asFsDiagError("boom").message).toBe("boom");
  });
});

describe("synthetic schema nodes for codecs", () => {
  test("view schema node carries visible columns in bundle order with column types", () => {
    const node = viewSchemaNode({
      key_col: "id",
      optional_params: [],
      columns: [
        { name: "name", type: "string", field_class: "semantic" },
        { name: "secret_key", type: "string", field_class: "secret" },
        { name: "rank", type: "int", field_class: "identity" },
        { name: "blob", type: "json", field_class: "semantic" },
      ],
    });
    expect(node.kind).toBe("object");
    if (node.kind !== "object") throw new Error("expected object schema");
    expect(Object.keys(node.properties)).toEqual(["name", "rank", "blob"]);
    expect(node.properties["rank"]).toMatchObject({ kind: "primitive", primitive: "int" });
    expect(node.properties["blob"]).toMatchObject({ kind: "opaque" });
  });

  test("cell schema node uses the real object state_schema and falls back to sorted opaque keys only without one", () => {
    const real = {
      kind: "object" as const,
      properties: { id: { kind: "primitive" as const, primitive: "string" as const, meta: {} } },
      required: ["id"],
      additional_properties: false as const,
      meta: {},
    };
    const cell = {
      schema_ver: 1,
      concurrency: { mode: "partitioned" as const, partition_by: "id" },
      state_schema: real,
      retired: false,
      field_classes: {},
      messages: {},
    };
    expect(cellSchemaNode(cell, [])).toBe(real);
    const fallback = cellSchemaNode({ ...cell, state_schema: null }, [
      {
        cell_type: "buyer",
        partition_key: "a",
        scope_key: "tenant_a",
        doc: { b: 1, a: 2 },
        state_epoch: 1,
        taint: "clean",
        deleted_at: null,
        commit_seq: 1,
        evicted: false,
        orphan: false,
      },
    ]);
    expect(fallback.kind).toBe("object");
    if (fallback.kind !== "object") throw new Error("expected object schema");
    expect(Object.keys(fallback.properties)).toEqual(["a", "b"]);
  });
});
