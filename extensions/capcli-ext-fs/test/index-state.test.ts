import { describe, expect, test } from "bun:test";
import { isJcsObject } from "@capcli/protocol";
import type { BundleCellSchema, JcsObject, SchemaNode } from "@capcli/protocol";
import { FsDiagError } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.wire.js";
import { createRpcInvoker } from "../src/rpc-client.wire.js";
import { decodeBundleSchemaFs, projectDoc } from "../src/schema.core.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.core.js";

type Handler = (payload: JcsObject) => unknown;

class FakeInvoker implements RpcInvoker {
  readonly calls: { verb: RpcVerb; payload: JcsObject }[] = [];
  private readonly handlers = new Map<RpcVerb, Handler[]>();

  on(verb: RpcVerb, handler: Handler): this {
    const queue = this.handlers.get(verb) ?? [];
    queue.push(handler);
    this.handlers.set(verb, queue);
    return this;
  }

  replace(verb: RpcVerb, handler: Handler): this {
    this.handlers.set(verb, [handler]);
    return this;
  }

  async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
    this.calls.push({ verb, payload });
    const queue = this.handlers.get(verb);
    const handler = queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0];
    if (handler === undefined) throw new FsDiagError("E_IO_UPSTREAM", `no fake handler for ${verb}`);
    return handler(payload);
  }

  callsFor(verb: RpcVerb): readonly JcsObject[] {
    return this.calls.filter((call) => call.verb === verb).map((call) => call.payload);
  }
}

const schemaNode = (properties: Record<string, unknown>): unknown => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta: {},
});

const prim = (primitive: string, meta: Record<string, unknown> = {}): unknown => ({ kind: "primitive", primitive, meta });

const bundleSchema = (sha = "a".repeat(64)): unknown => ({
  bundle_sha256: sha,
  cells: {
    buyer: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: schemaNode({
        id: prim("string"),
        name: prim("string"),
        secret_key: prim("string", { secret: true }),
        noise_ts: prim("int", { noise: true }),
        volatile_rank: prim("number", { volatile: true }),
        profile: schemaNode({ city: prim("string"), token: prim("string", { secret: true }) }),
      }),
      meta: { fs: "rw" },
      retired: false,
      field_classes: {
        id: "key",
        name: "semantic",
        secret_key: "secret",
        noise_ts: "noise",
        volatile_rank: "volatile",
        profile: "semantic",
        "profile.city": "semantic",
        "profile.token": "secret",
      },
      messages: {
        configure: { require_clean: true, transitions: [["new", "active"]], schema: schemaNode({ name: prim("string") }) },
      },
    },
  },
  views: {
    buyer_queue: {
      key_col: "id",
      key_cell: "buyer",
      optional_params: ["min_rank"],
      columns: [
        { name: "id", type: "string", field_class: "key" },
        { name: "name", type: "string", field_class: "semantic" },
        { name: "secret_key", type: "string", field_class: "secret" },
        { name: "noise_ts", type: "int", field_class: "noise" },
      ],
    },
  },
});

interface RowOverrides {
  readonly partition_key?: string;
  readonly state_epoch?: number;
  readonly commit_seq?: number;
  readonly taint?: string;
  readonly deleted_at?: number | null;
  readonly post_state?: unknown;
  readonly cell_type?: string;
  readonly scope_key?: string;
}

const row = (over: RowOverrides = {}): unknown => ({
  kind: "row",
  commit_seq: over.commit_seq ?? 10,
  seq: over.commit_seq ?? 10,
  state_epoch: over.state_epoch ?? 1,
  schema_ver: 1,
  cell_type: over.cell_type ?? "buyer",
  partition_key: over.partition_key ?? "acct_1",
  scope_key: over.scope_key ?? "tenant_a",
  taint: over.taint ?? "clean",
  deleted_at: over.deleted_at ?? null,
  ctx_ts: 1000,
  post_state:
    over.post_state === undefined
      ? {
          id: over.partition_key ?? "acct_1",
          name: "Ada",
          secret_key: "shh",
          noise_ts: 7,
          volatile_rank: 1.5,
          profile: { city: "Jakarta", token: "tok" },
        }
      : over.post_state,
});

const snapshotPage = (
  entries: readonly unknown[],
  seq: number,
  hasMore = false,
  nextCursor: string | null = null,
  bundle_sha = "a".repeat(64),
): unknown => ({
  entries,
  snapshot_commit_seq: seq,
  bundle_sha: bundle_sha,
  has_more: hasMore,
  next_cursor: nextCursor,
});

const tailBatch = (entries: readonly unknown[], highWater: number): unknown => ({
  entries,
  high_water_commit_seq: highWater,
});

const baseFake = (): FakeInvoker =>
  new FakeInvoker()
    .on("bundle.schema", () => bundleSchema())
    .on("log.snapshot", () => snapshotPage([row()], 10))
    .on("log.tail", () => tailBatch([], 10));

const objNode = (properties: Record<string, SchemaNode>, meta: SchemaNode["meta"] = {}): SchemaNode => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta,
});

const strNode = (meta: SchemaNode["meta"] = {}): SchemaNode => ({ kind: "primitive", primitive: "string", meta });

const cellOf = (stateSchema: SchemaNode | null): BundleCellSchema => ({
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "id" },
  state_schema: stateSchema,
  retired: false,
  field_classes: {},
  messages: {},
});

describe("bundle.schema decode and projection", () => {
  test("decodes the wire shape and strips secret, noise, volatile at any depth", () => {
    const schema = decodeBundleSchemaFs(bundleSchema());
    const cell = schema.cells["buyer"];
    expect(cell?.meta).toEqual({ fs: "rw" });
    expect(cell?.messages["configure"]?.transitions).toEqual([["new", "active"]]);
    if (cell === undefined) throw new Error("buyer cell missing");
    const projected = projectDoc(cell, {
      id: "acct_1",
      name: "Ada",
      secret_key: "shh",
      noise_ts: 7,
      volatile_rank: 1.5,
      profile: { city: "Jakarta", token: "tok" },
      unknown_field: "drop",
    });
    expect(projected).toEqual({ id: "acct_1", name: "Ada", profile: { city: "Jakarta" } });
  });

  test("projection strips by schema path, array items included, never by leaf name", () => {
    const cell = cellOf(
      objNode({
        id: strNode(),
        credentials: objNode({ token: strNode({ secret: true }), user: strNode() }, { ref_cell: "buyer" }),
        profile: objNode({ token: strNode(), meta: objNode({ token: strNode({ secret: true }), city: strNode() }) }),
        items: { kind: "array", items: objNode({ token: strNode({ secret: true }), name: strNode() }), meta: {} },
        vault: objNode({ label: strNode() }, { secret: true }),
      }),
    );
    const projected = projectDoc(cell, {
      id: "acct_1",
      credentials: { token: "shh", user: "ada", extra: "keep-by-ancestor" },
      profile: { token: "public-token", meta: { token: "shh2", city: "Jakarta" } },
      items: [
        { token: "shh3", name: "one" },
        { token: "shh4", name: "two" },
      ],
      vault: { label: "hidden" },
      token: "top-level-unknown",
    });
    expect(projected).toEqual({
      id: "acct_1",
      credentials: { user: "ada", extra: "keep-by-ancestor" },
      profile: { token: "public-token", meta: { city: "Jakarta" } },
      items: [{ name: "one" }, { name: "two" }],
    });
  });

  test("projection unwraps optional/nullable layers and merges wrapper meta", () => {
    const cell = cellOf(
      objNode({
        id: strNode(),
        wrapped_secret: { kind: "optional", inner: strNode(), meta: { secret: true } },
        inner_secret: { kind: "nullable", inner: { kind: "optional", inner: strNode({ secret: true }), meta: {} }, meta: {} },
        maybe_profile: {
          kind: "optional",
          inner: { kind: "nullable", inner: objNode({ city: strNode(), token: strNode({ secret: true }) }), meta: {} },
          meta: {},
        },
        nickname: { kind: "nullable", inner: strNode(), meta: {} },
        tags: { kind: "array", items: { kind: "nullable", inner: strNode(), meta: {} }, meta: {} },
        secret_tags: { kind: "array", items: strNode({ secret: true }), meta: {} },
      }),
    );
    expect(
      projectDoc(cell, {
        id: "acct_1",
        wrapped_secret: "shh",
        inner_secret: "shh2",
        maybe_profile: { city: "Jakarta", token: "shh3" },
        nickname: null,
        tags: ["a", null, "b"],
        secret_tags: ["shh4", "shh5"],
      }),
    ).toEqual({ id: "acct_1", maybe_profile: { city: "Jakarta" }, nickname: null, tags: ["a", null, "b"], secret_tags: [] });
    expect(projectDoc(cell, { id: "acct_1", maybe_profile: null })).toEqual({ id: "acct_1", maybe_profile: null });
  });

  test("projection derives classes from state_schema alone; null or non-object schema projects empty", () => {
    const cell = cellOf(objNode({ id: strNode(), secret_key: strNode({ secret: true }) }));
    expect(cell.field_classes).toEqual({});
    expect(projectDoc(cell, { id: "acct_1", secret_key: "shh", stray: { nested: "drop" } })).toEqual({ id: "acct_1" });
    expect(projectDoc(cellOf(null), { id: "acct_1" })).toEqual({});
    expect(projectDoc(cellOf(strNode()), { id: "acct_1" })).toEqual({});
    expect(projectDoc(cell, "scalar")).toBe("scalar");
    const wrappedRoot = cellOf({ kind: "nullable", inner: objNode({ id: strNode(), secret_key: strNode({ secret: true }) }), meta: {} });
    expect(projectDoc(wrappedRoot, { id: "acct_1", secret_key: "shh" })).toEqual({ id: "acct_1" });
  });

  test("projection strips noise/volatile subtrees and survives type-mismatched values", () => {
    const cell = cellOf(
      objNode({
        id: strNode(),
        cache: objNode({ label: strNode() }, { volatile: true }),
        profile: objNode({ city: strNode(), token: strNode({ secret: true }) }),
        blob: { kind: "opaque", meta: {} },
        matrix: {
          kind: "array",
          items: { kind: "array", items: objNode({ token: strNode({ secret: true }), n: strNode() }), meta: {} },
          meta: {},
        },
      }),
    );
    expect(
      projectDoc(cell, {
        id: "acct_1",
        cache: { label: "drop-whole-subtree" },
        profile: [{ city: "Jakarta", token: "shh" }],
        blob: { token: "opaque-verbatim" },
        matrix: [[{ token: "shh2", n: "one" }]],
      }),
    ).toEqual({ id: "acct_1", profile: [{ city: "Jakarta" }], blob: { token: "opaque-verbatim" }, matrix: [[{ n: "one" }]] });
  });

  test("rejects malformed payloads with typed errors", () => {
    expect(() => decodeBundleSchemaFs({ bundle_sha256: null, cells: {}, views: {}, resources: {} })).toThrow(FsDiagError);
    expect(() => decodeBundleSchemaFs({ bundle_sha256: null, cells: { x: { schema_ver: 1 } }, views: {} })).toThrow(/decode failed/);
    const bad = bundleSchema();
    const cells = isJcsObject(bad) ? bad["cells"] : undefined;
    const buyer = isJcsObject(cells) ? cells["buyer"] : undefined;
    if (isJcsObject(buyer)) Object.assign(buyer, { field_classes: { id: "bogus" } });
    expect(() => decodeBundleSchemaFs(bad)).toThrow(/field_classes\.id must be one of: key, identity, semantic, volatile, secret, noise/);
  });

  test("rpc adapter requires a permit token from the named env var", () => {
    expect(() => createRpcInvoker({ endpoint: "/tmp/capcli.sock", env: {} })).toThrow(/CAPCLI_FS_PERMIT/);
    const invoker = createRpcInvoker({ endpoint: "/tmp/capcli.sock", env: { CAPCLI_FS_PERMIT: "tok" } });
    expect(typeof invoker.invoke).toBe("function");
  });
});

describe("state index bootstrap and tail", () => {
  test("drains snapshot pages and tails from the page-1 snapshot_commit_seq", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", (payload) =>
        payload["after_key"] === undefined
          ? snapshotPage([row({ partition_key: "acct_1", commit_seq: 8 })], 10, true, "cursor-2")
          : snapshotPage([row({ partition_key: "acct_2", commit_seq: 9 })], 10),
      )
      .on("log.tail", () =>
        tailBatch([row({ partition_key: "acct_2", state_epoch: 2, commit_seq: 11, post_state: { id: "acct_2", name: "Grace" } })], 11),
      );
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    const result = await index.bootstrap();
    expect(result.cursor).toBe(11);
    expect(fake.callsFor("log.snapshot")).toEqual([
      { mode: "state", max_taint: "clean", scope_key: "tenant_a", limit: 200 },
      { mode: "state", max_taint: "clean", scope_key: "tenant_a", limit: 200, after_key: "cursor-2" },
    ]);
    expect(fake.callsFor("log.tail")[0]).toEqual({ mode: "state", max_taint: "clean", scope_key: "tenant_a", limit: 200, after_seq: 10 });
    expect(index.get("buyer", "acct_2")?.doc).toEqual({ id: "acct_2", name: "Grace" });
    expect(index.list("buyer")).toHaveLength(2);
  });

  test("monotonic apply never regresses on stale epoch replay", async () => {
    const fake = baseFake().replace("log.tail", () =>
      tailBatch(
        [
          row({ state_epoch: 2, commit_seq: 12, post_state: { id: "acct_1", name: "New" } }),
          row({ state_epoch: 1, commit_seq: 13, post_state: { id: "acct_1", name: "Stale" } }),
          row({ state_epoch: 2, commit_seq: 14, post_state: { id: "acct_1", name: "SameEpoch" } }),
        ],
        14,
      ),
    );
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "New" });
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(2);
    expect(index.cursor).toBe(14);
  });

  test("tail journal state_epoch is post-write: epoch 2 row advances snapshot epoch 1 to 2, consumed directly", async () => {
    const fake = baseFake().replace("log.tail", () =>
      tailBatch([row({ state_epoch: 2, commit_seq: 11, post_state: { id: "acct_1", name: "Updated" } })], 11),
    );
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Updated" });
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(2);
  });

  test("tombstone retains epoch for recreate and evicts the doc", async () => {
    const fake = baseFake().replace("log.tail", () =>
      tailBatch([row({ state_epoch: 2, commit_seq: 12, deleted_at: 5000, post_state: null })], 12),
    );
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    const tombstone = index.get("buyer", "acct_1");
    expect(tombstone?.doc).toBeNull();
    expect(tombstone?.deleted_at).toBe(5000);
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(2);
    expect(index.expectedEpochFor("buyer", "never_existed")).toBe(0);
    expect(index.list("buyer")).toHaveLength(0);
  });

  test("post-write epoch sequence create 1 edit 2 delete 3 recreate 4 exact, no adjustment", async () => {
    const fake = baseFake()
      .replace("log.tail", () =>
        tailBatch(
          [
            row({ partition_key: "acct_2", state_epoch: 1, commit_seq: 11, post_state: { id: "acct_2", name: "Grace" } }),
            row({ state_epoch: 2, commit_seq: 12, post_state: { id: "acct_1", name: "Edited" } }),
          ],
          12,
        ),
      )
      .on("log.tail", () => tailBatch([row({ state_epoch: 3, commit_seq: 13, deleted_at: 5000, post_state: null })], 13))
      .on("log.tail", () => tailBatch([row({ state_epoch: 4, commit_seq: 14, post_state: { id: "acct_1", name: "Reborn" } })], 14));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.expectedEpochFor("buyer", "acct_2")).toBe(1);
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(2);
    await index.syncOnce();
    expect(index.get("buyer", "acct_1")?.doc).toBeNull();
    expect(index.get("buyer", "acct_1")?.deleted_at).toBe(5000);
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(3);
    await index.syncOnce();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Reborn" });
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(4);
  });

  test("tail orphan post_state null deleted_at null stays orphan, no forged deleted_at, epoch retained", async () => {
    const fake = baseFake()
      .replace("log.tail", () => tailBatch([row({ state_epoch: 2, commit_seq: 11, deleted_at: null, post_state: null })], 11))
      .on("log.tail", () => tailBatch([row({ state_epoch: 3, commit_seq: 12, post_state: { id: "acct_1", name: "Back" } })], 12));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    const orphan = index.get("buyer", "acct_1");
    expect(orphan?.doc).toBeNull();
    expect(orphan?.deleted_at).toBeNull();
    expect(orphan?.orphan).toBe(true);
    expect(orphan?.evicted).toBe(false);
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(2);
    expect(index.list("buyer")).toHaveLength(0);
    await index.syncOnce();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Back" });
    expect(index.get("buyer", "acct_1")?.orphan).toBe(false);
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(3);
  });

  test("snapshot orphan for known cell retains epoch and is omitted from list", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () =>
        snapshotPage([row(), row({ partition_key: "orphan_1", state_epoch: 4, post_state: null, deleted_at: null })], 10),
      )
      .on("log.tail", () => tailBatch([], 10));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("buyer", "orphan_1")?.orphan).toBe(true);
    expect(index.get("buyer", "orphan_1")?.deleted_at).toBeNull();
    expect(index.expectedEpochFor("buyer", "orphan_1")).toBe(4);
    expect(index.list("buyer")).toHaveLength(1);
  });

  test("orphan rows are omitted entirely", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () =>
        snapshotPage([row(), row({ cell_type: "ghost", partition_key: "g1", post_state: null, deleted_at: null })], 10),
      )
      .on("log.tail", () => tailBatch([], 10));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("ghost", "g1")).toBeUndefined();
    expect(index.expectedEpochFor("ghost", "g1")).toBe(0);
    expect(index.list()).toHaveLength(1);
  });

  test("clean eviction marker evicts, stale clean cannot resurrect, higher epoch re-enters", async () => {
    const fake = baseFake()
      .replace("log.tail", () => tailBatch([row({ state_epoch: 2, commit_seq: 11, taint: "untrusted", post_state: null })], 11))
      .on("log.tail", () => tailBatch([row({ state_epoch: 2, commit_seq: 12, post_state: { id: "acct_1", name: "StaleClean" } })], 12))
      .on("log.tail", () => tailBatch([row({ state_epoch: 3, commit_seq: 13, post_state: { id: "acct_1", name: "Back" } })], 13));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("buyer", "acct_1")?.doc).toBeNull();
    expect(index.get("buyer", "acct_1")?.evicted).toBe(true);
    expect(index.list("buyer")).toHaveLength(0);
    await index.syncOnce();
    expect(index.get("buyer", "acct_1")?.doc).toBeNull();
    await index.syncOnce();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Back" });
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(3);
  });

  test("permit and scope errors propagate typed without retry", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () => {
        throw new FsDiagError("E_PERMISSION_DENIED", "log.snapshot requires the view:journal right");
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await expect(index.bootstrap()).rejects.toMatchObject({ code: "E_PERMISSION_DENIED" });
    expect(fake.callsFor("log.snapshot")).toHaveLength(1);

    const fake2 = baseFake().replace("log.tail", () => {
      throw new FsDiagError("E_SCOPE_DENIED", "scope denied");
    });
    const index2 = new FsStateIndex(fake2, { scope_key: "tenant_a" });
    await expect(index2.bootstrap()).rejects.toMatchObject({ code: "E_SCOPE_DENIED" });
    expect(fake2.callsFor("log.tail")).toHaveLength(1);
  });
});

describe("rebuild and views", () => {
  test("bundle_changed swaps atomically and old index stays readable mid-rebuild", async () => {
    let releaseSnapshot: (() => void) | undefined;
    let snapshotCalls = 0;
    let armed = false;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema(snapshotCalls === 0 ? "a".repeat(64) : "b".repeat(64)))
      .on("log.snapshot", async () => {
        snapshotCalls += 1;
        if (snapshotCalls === 2)
          await new Promise<void>((resolve) => {
            releaseSnapshot = resolve;
          });
        return snapshotPage(
          [row({ post_state: { id: "acct_1", name: snapshotCalls === 1 ? "Old" : "New" } })],
          snapshotCalls === 1 ? 10 : 22,
          false,
          null,
          (snapshotCalls === 1 ? "a" : "b").repeat(64),
        );
      })
      .on("log.tail", () => {
        const fire = armed;
        armed = false;
        return fire
          ? tailBatch(
              [
                {
                  kind: "bundle_changed",
                  commit_seq: 21,
                  from_sha: "a".repeat(64),
                  to_sha: "b".repeat(64),
                  direction: "forward",
                  schema_hash: "c".repeat(64),
                },
              ],
              21,
            )
          : tailBatch([], 10);
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.generation).toBe(1);
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Old" });
    armed = true;
    const syncing = index.syncOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Old" });
    expect(index.bundle_sha256).toBe("a".repeat(64));
    expect(index.generation).toBe(1);
    releaseSnapshot?.();
    const result = await syncing;
    expect(result.rebuilt).toBe(true);
    expect(result.generation).toBe(2);
    expect(index.generation).toBe(2);
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "New" });
    expect(index.bundle_sha256).toBe("b".repeat(64));
  });

  test("failed rebuild keeps the old index serving, generation unchanged", async () => {
    let snapshotCalls = 0;
    let armed = false;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        if (snapshotCalls > 1) throw new FsDiagError("E_IO_UPSTREAM", "snapshot down");
        return snapshotPage([row()], 10);
      })
      .on("log.tail", () => {
        const fire = armed;
        armed = false;
        return fire
          ? tailBatch(
              [
                {
                  kind: "bundle_changed",
                  commit_seq: 15,
                  from_sha: "a".repeat(64),
                  to_sha: "b".repeat(64),
                  direction: "forward",
                  schema_hash: "c".repeat(64),
                },
              ],
              20,
            )
          : tailBatch([], 10);
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.generation).toBe(1);
    armed = true;
    await expect(index.syncOnce()).rejects.toMatchObject({ code: "E_IO_UPSTREAM" });
    expect(index.get("buyer", "acct_1")?.doc).toMatchObject({ name: "Ada" });
    expect(index.cursor).toBe(10);
    expect(index.generation).toBe(1);
    expect(index.bundle_sha256).toBe("a".repeat(64));
  });

  test("rebuild snapshot below bundle_changed seq fails closed and old index keeps serving", async () => {
    let snapshotCalls = 0;
    let tailCalls = 0;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema(snapshotCalls === 0 ? "a".repeat(64) : "b".repeat(64)))
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        return snapshotPage(
          [row({ post_state: { id: "acct_1", name: snapshotCalls === 1 ? "Old" : "New" } })],
          10,
          false,
          null,
          (snapshotCalls === 1 ? "a" : "b").repeat(64),
        );
      })
      .on("log.tail", () => {
        tailCalls += 1;
        if (tailCalls === 1) return tailBatch([], 10);
        if (tailCalls === 2)
          return tailBatch(
            [
              {
                kind: "bundle_changed",
                commit_seq: 15,
                from_sha: "a".repeat(64),
                to_sha: "b".repeat(64),
                direction: "forward",
                schema_hash: "c".repeat(64),
              },
            ],
            15,
          );
        throw new FsDiagError("E_IO_UPSTREAM", "unexpected extra tail");
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    await expect(index.syncOnce()).rejects.toMatchObject({ code: "E_CURSOR_EXPIRED" });
    expect(tailCalls).toBe(2);
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Old" });
    expect(index.bundle_sha256).toBe("a".repeat(64));
    expect(index.generation).toBe(1);
    expect(index.cursor).toBe(10);
  });

  test("concurrent syncOnce calls serialize, rebuild once, second runs fresh tail", async () => {
    let snapshotCalls = 0;
    let tailCalls = 0;
    let releaseTail: (() => void) | undefined;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema(snapshotCalls === 0 ? "a".repeat(64) : "b".repeat(64)))
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        return snapshotPage(
          [row({ post_state: { id: "acct_1", name: snapshotCalls === 1 ? "Old" : "New" } })],
          snapshotCalls === 1 ? 10 : 20,
          false,
          null,
          (snapshotCalls === 1 ? "a" : "b").repeat(64),
        );
      })
      .on("log.tail", async () => {
        tailCalls += 1;
        if (tailCalls === 1) return tailBatch([], 10);
        if (tailCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseTail = resolve;
          });
          return tailBatch(
            [
              {
                kind: "bundle_changed",
                commit_seq: 15,
                from_sha: "a".repeat(64),
                to_sha: "b".repeat(64),
                direction: "forward",
                schema_hash: "c".repeat(64),
              },
            ],
            20,
          );
        }
        return tailBatch([], 20);
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    const first = index.syncOnce();
    const second = index.syncOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tailCalls).toBe(2);
    releaseTail?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.rebuilt).toBe(true);
    expect(secondResult.rebuilt).toBe(false);
    expect(secondResult.cursor).toBe(20);
    expect(index.generation).toBe(2);
    expect(snapshotCalls).toBe(2);
    expect(index.cursor).toBe(20);
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "New" });
  });

  test("E_CURSOR_EXPIRED triggers re-bootstrap", async () => {
    let tailCalls = 0;
    let snapshotCalls = 0;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        return snapshotPage(
          [row({ state_epoch: snapshotCalls, post_state: { id: "acct_1", name: `Snap${snapshotCalls}` } })],
          10 * snapshotCalls,
        );
      })
      .on("log.tail", () => {
        tailCalls += 1;
        if (tailCalls === 2) throw new FsDiagError("E_CURSOR_EXPIRED", "cursor expired");
        return tailBatch([], tailCalls === 1 ? 10 : 20);
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    const result = await index.syncOnce();
    expect(result.rebuilt).toBe(true);
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Snap2" });
    expect(index.cursor).toBe(20);
  });

  test("view query projects columns, caches per bundle sha, invalidates on swap", async () => {
    let queryCalls = 0;
    let snapshotCalls = 0;
    let armed = false;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema(snapshotCalls === 0 ? "a".repeat(64) : "b".repeat(64)))
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        return snapshotPage([row()], snapshotCalls === 1 ? 10 : 20, false, null, (snapshotCalls === 1 ? "a" : "b").repeat(64));
      })
      .on("log.tail", () => {
        const fire = armed;
        armed = false;
        return fire
          ? tailBatch(
              [
                {
                  kind: "bundle_changed",
                  commit_seq: 15,
                  from_sha: "a".repeat(64),
                  to_sha: "b".repeat(64),
                  direction: "forward",
                  schema_hash: "c".repeat(64),
                },
              ],
              20,
            )
          : tailBatch([], 10);
      })
      .on("query", () => {
        queryCalls += 1;
        return [{ id: "acct_1", name: "Ada", secret_key: "shh", noise_ts: 7, extra: "drop" }];
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    const first = await index.queryView("buyer_queue", { min_rank: 1 });
    expect(first).toEqual([{ id: "acct_1", name: "Ada" }]);
    const second = await index.queryView("buyer_queue", { min_rank: 1 });
    expect(second).toEqual(first);
    expect(queryCalls).toBe(1);
    expect(fake.callsFor("query")[0]).toEqual({ view: "buyer_queue", params: { min_rank: 1 } });
    armed = true;
    await index.syncOnce();
    expect(index.bundle_sha256).toBe("b".repeat(64));
    await index.queryView("buyer_queue", { min_rank: 1 });
    expect(queryCalls).toBe(2);
    await expect(index.queryView("missing_view")).rejects.toMatchObject({ code: "E_CONTRACT_VIOLATION" });
  });

  test("view cache invalidates on cursor advance without bundle change", async () => {
    let queryCalls = 0;
    let tailArmed = false;
    const fake = baseFake()
      .replace("log.tail", () => {
        const fire = tailArmed;
        tailArmed = false;
        return fire
          ? tailBatch([row({ state_epoch: 2, commit_seq: 11, post_state: { id: "acct_1", name: "Grace" } })], 11)
          : tailBatch([], 10);
      })
      .on("query", () => {
        queryCalls += 1;
        return [{ id: "acct_1", name: queryCalls === 1 ? "Ada" : "Grace", secret_key: "shh" }];
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Ada" }]);
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Ada" }]);
    expect(queryCalls).toBe(1);
    tailArmed = true;
    const synced = await index.syncOnce();
    expect(synced.applied).toBe(1);
    expect(index.bundle_sha256).toBe("a".repeat(64));
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Grace" }]);
    expect(queryCalls).toBe(2);
  });

  test("view cache survives unrelated cell writes, invalidates on key_cell writes", async () => {
    let queryCalls = 0;
    let tailStep = 0;
    const fake = baseFake()
      .replace("log.tail", () => {
        tailStep += 1;
        if (tailStep === 1) return tailBatch([], 10);
        if (tailStep === 2) return tailBatch([row({ cell_type: "other", partition_key: "x_1", commit_seq: 11 })], 11);
        return tailBatch([row({ state_epoch: 2, commit_seq: 12, post_state: { id: "acct_1", name: "Grace" } })], 12);
      })
      .on("query", () => {
        queryCalls += 1;
        return [{ id: "acct_1", name: queryCalls === 1 ? "Ada" : "Grace" }];
      });
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Ada" }]);
    await index.syncOnce();
    expect(index.cursor).toBe(11);
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Ada" }]);
    expect(queryCalls).toBe(1);
    await index.syncOnce();
    expect(await index.queryView("buyer_queue")).toEqual([{ id: "acct_1", name: "Grace" }]);
    expect(queryCalls).toBe(2);
  });

  test("polling uses the injected sleep and stops cleanly", async () => {
    const fake = baseFake();
    let releaseSleep: (() => void) | undefined;
    let sleepCalls = 0;
    const sleep = (_ms: number): Promise<void> => {
      sleepCalls += 1;
      return new Promise<void>((resolve) => {
        releaseSleep = resolve;
      });
    };
    const index = new FsStateIndex(fake, { scope_key: "tenant_a", sleep, poll_interval_ms: 250 });
    await index.bootstrap();
    const tailBefore = fake.callsFor("log.tail").length;
    index.start();
    index.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.callsFor("log.tail").length).toBe(tailBefore + 1);
    expect(sleepCalls).toBe(1);
    index.stop();
    releaseSleep?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.callsFor("log.tail").length).toBe(tailBefore + 1);
  });
});

describe("scope, race, and pagination guards", () => {
  test("cross-scope rows never enter the index or its epoch baseline", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () =>
        snapshotPage(
          [
            row({ state_epoch: 1, post_state: { id: "acct_1", name: "Mine" } }),
            row({ scope_key: "tenant_b", state_epoch: 9, post_state: { id: "acct_1", name: "Theirs" } }),
          ],
          10,
        ),
      )
      .on("log.tail", () =>
        tailBatch([row({ scope_key: "tenant_b", state_epoch: 10, commit_seq: 11, post_state: { id: "acct_1", name: "Theirs2" } })], 11),
      );
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Mine" });
    expect(index.expectedEpochFor("buyer", "acct_1")).toBe(1);
    expect(index.list("buyer")).toHaveLength(1);
  });

  test("schema-before-snapshot bundle race rebuilds against one bundle", async () => {
    let schemaCalls = 0;
    let snapshotCalls = 0;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => {
        schemaCalls += 1;
        return bundleSchema(schemaCalls === 1 ? "a".repeat(64) : "b".repeat(64));
      })
      .on("log.snapshot", () => {
        snapshotCalls += 1;
        return snapshotPage(
          [row({ post_state: { id: "acct_1", name: snapshotCalls === 1 ? "Raced" : "Settled" } })],
          10,
          false,
          null,
          "b".repeat(64),
        );
      })
      .on("log.tail", () => tailBatch([], 10));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(index.bundle_sha256).toBe("b".repeat(64));
    expect(index.get("buyer", "acct_1")?.doc).toEqual({ id: "acct_1", name: "Settled" });
    expect(snapshotCalls).toBe(2);
  });

  test("repeated snapshot cursor fails instead of looping", async () => {
    let calls = 0;
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () => {
        calls += 1;
        return snapshotPage([row({ partition_key: `acct_${calls}` })], 10, true, "same-cursor");
      })
      .on("log.tail", () => tailBatch([], 10));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a" });
    await expect(index.bootstrap()).rejects.toThrow(/progressing next_cursor/);
    expect(calls).toBe(6);
  });

  test("later snapshot page seq drift and duplicate entries expire the cursor", async () => {
    const drift = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", (payload) =>
        payload["after_key"] === undefined
          ? snapshotPage([row({ partition_key: "acct_1" })], 10, true, "cursor-2")
          : snapshotPage([row({ partition_key: "acct_2" })], 12),
      )
      .on("log.tail", () => tailBatch([], 10));
    await expect(new FsStateIndex(drift, { scope_key: "tenant_a" }).bootstrap()).rejects.toMatchObject({ code: "E_CURSOR_EXPIRED" });
    const duplicate = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", (payload) =>
        payload["after_key"] === undefined ? snapshotPage([row()], 10, true, "cursor-2") : snapshotPage([row()], 10),
      )
      .on("log.tail", () => tailBatch([], 10));
    await expect(new FsStateIndex(duplicate, { scope_key: "tenant_a" }).bootstrap()).rejects.toMatchObject({ code: "E_CURSOR_EXPIRED" });
  });

  test("row ceiling bounds the index and fails closed", async () => {
    const fake = new FakeInvoker()
      .on("bundle.schema", () => bundleSchema())
      .on("log.snapshot", () => snapshotPage([row({ partition_key: "acct_1" }), row({ partition_key: "acct_2" })], 10))
      .on("log.tail", () => tailBatch([], 10));
    const index = new FsStateIndex(fake, { scope_key: "tenant_a", max_rows: 1 });
    await expect(index.bootstrap()).rejects.toMatchObject({ code: "E_CURSOR_EXPIRED" });
    expect(index.row_count).toBe(0);
    expect(() => new FsStateIndex(fake, { scope_key: "tenant_a", max_rows: 0 })).toThrow(/max_rows/);
  });

  test("scope_key is required and poll_interval_ms zero rejects", () => {
    const fake = baseFake();
    expect(() => new FsStateIndex(fake, { scope_key: "" })).toThrow(/scope_key is required/);
    expect(() => new FsStateIndex(fake, { scope_key: "tenant_a", poll_interval_ms: 0 })).toThrow(/poll_interval_ms/);
  });

  test("schema names reject proto, reserved, and duplicate columns", () => {
    const withCell = (name: string): unknown => {
      const schema = bundleSchema();
      if (!isJcsObject(schema) || !isJcsObject(schema["cells"])) throw new Error("fixture shape");
      const buyer = schema["cells"]["buyer"];
      Object.assign(schema, { cells: { [name]: buyer } });
      return schema;
    };
    expect(() => decodeBundleSchemaFs(withCell("__proto__"))).toThrow(/snake_case/);
    expect(() => decodeBundleSchemaFs(withCell("con"))).toThrow(/snake_case/);
    expect(() => decodeBundleSchemaFs(withCell("Buyer"))).toThrow(/snake_case/);
    const dup = bundleSchema();
    if (!isJcsObject(dup) || !isJcsObject(dup["views"]) || !isJcsObject(dup["views"]["buyer_queue"])) throw new Error("fixture shape");
    Object.assign(dup["views"]["buyer_queue"], {
      columns: [
        { name: "id", type: "string", field_class: "key" },
        { name: "id", type: "string", field_class: "key" },
      ],
    });
    expect(() => decodeBundleSchemaFs(dup)).toThrow(/duplicates/);
  });
});
