import { describe, expect, test } from "bun:test";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { nfsStatusForDiag } from "../src/errno.core.js";
import { FsDiagError } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.wire.js";
import type { MountConfig } from "../src/mount-config.core.js";
import { FsNfsServer } from "../src/nfs-server.wire.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.core.js";
import { RecordReassembler, XdrReader, XdrWriter, encodeRecord } from "../src/xdr.wire.js";

const prim = (primitive: string, meta: Record<string, unknown> = {}): unknown => ({ kind: "primitive", primitive, meta });
const optPrim = (primitive: string): unknown => ({ kind: "optional", inner: prim(primitive), meta: {} });

const stringField = (record: JcsObject, key: string): string => {
  const value = record[key];
  if (typeof value !== "string") throw new FsDiagError("E_CONTRACT_VIOLATION", `fake backend expected string field ${key}`);
  return value;
};

const numberField = (record: JcsObject, key: string): number => {
  const value = record[key];
  if (typeof value !== "number") throw new FsDiagError("E_CONTRACT_VIOLATION", `fake backend expected number field ${key}`);
  return value;
};

const objectField = (record: JcsObject, key: string): JcsObject => {
  const value = record[key];
  if (!isJcsObject(value)) throw new FsDiagError("E_CONTRACT_VIOLATION", `fake backend expected object field ${key}`);
  return value;
};
const objSchema = (properties: Record<string, unknown>, required = Object.keys(properties)): unknown => ({
  kind: "object",
  properties,
  required,
  additional_properties: false,
  meta: {},
});

const bundleSchema = (): unknown => ({
  bundle_sha256: "b".repeat(64),
  cells: {
    policy: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: objSchema({ id: prim("string"), limit: prim("int"), note: optPrim("string") }, ["id", "limit"]),
      meta: {},
      retired: false,
      field_classes: { id: "key", limit: "semantic", note: "semantic" },
      messages: {
        configure: {
          require_clean: true,
          schema: objSchema({ id: prim("string"), limit: prim("int"), note: optPrim("string") }, ["id", "limit"]),
        },
        reset: { require_clean: true, schema: objSchema({}, []) },
      },
    },
    buyer: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: objSchema({ id: prim("string"), name: prim("string"), secret_key: prim("string", { secret: true }) }),
      meta: {},
      retired: false,
      field_classes: { id: "key", name: "semantic", secret_key: "secret" },
      messages: {
        patch: { require_clean: true, schema: objSchema({ name: prim("string") }) },
        remove: { require_clean: true, schema: objSchema({}, []) },
      },
    },
  },
  views: {
    buyer_queue: {
      key_col: "id",
      key_cell: "buyer",
      optional_params: [],
      columns: [
        { name: "id", type: "string", field_class: "key" },
        { name: "name", type: "string", field_class: "semantic" },
        { name: "secret_key", type: "string", field_class: "secret" },
      ],
    },
  },
});

interface FakeRow {
  doc: JcsObject | null;
  epoch: number;
  deleted_at: number | null;
  commit_seq: number;
}

class FakeBackend implements RpcInvoker {
  readonly emits: JcsObject[] = [];
  readonly rows = new Map<string, FakeRow>();
  commit_seq = 10;
  emitOverride: ((payload: JcsObject, backend: FakeBackend) => unknown) | null = null;
  tailStuck = false;
  bundleChanged = false;

  constructor() {
    this.rows.set("policy/acct_1", { doc: { id: "acct_1", limit: 5 }, epoch: 1, deleted_at: null, commit_seq: 10 });
    this.rows.set("policy/gone", { doc: null, epoch: 3, deleted_at: 5000, commit_seq: 10 });
    this.rows.set("buyer/acct_1", { doc: { id: "acct_1", name: "Ada", secret_key: "shh" }, epoch: 1, deleted_at: null, commit_seq: 10 });
  }

  private entry(key: string, row: FakeRow): unknown {
    const [cell_type = "", pk = ""] = key.split("/");
    return {
      kind: "row",
      commit_seq: row.commit_seq,
      seq: row.commit_seq,
      state_epoch: row.epoch,
      schema_ver: 1,
      cell_type: cell_type,
      partition_key: pk,
      scope_key: "tenant_a",
      taint: "clean",
      deleted_at: row.deleted_at,
      ctx_ts: 1000,
      post_state: row.deleted_at === null ? row.doc : null,
    };
  }

  applyEmit(payload: JcsObject): unknown {
    const target = stringField(payload, "target");
    const match = /^([^:]+):(.+)\.([^.]+)$/.exec(target);
    if (match === null) throw new FsDiagError("E_CONTRACT_VIOLATION", `fake backend cannot parse emit target ${target}`);
    const cell_type = match[1] ?? "";
    const pk = match[2] ?? "";
    const msg = match[3] ?? "";
    const key = `${cell_type}/${pk}`;
    const existing = this.rows.get(key);
    const expected = numberField(payload, "expected_epoch");
    const liveEpoch = existing?.epoch ?? 0;
    if (expected !== liveEpoch)
      throw new FsDiagError("E_STALE_FENCE", "stale fence", {
        remedy: "stale fence",
        exit_code: 4,
        expected: String(expected),
        actual: String(liveEpoch),
      });
    this.commit_seq += 1;
    const epoch = liveEpoch + 1;
    if (msg === "reset" || msg === "remove") {
      this.rows.set(key, { doc: null, epoch, deleted_at: 9000, commit_seq: this.commit_seq });
    } else if (msg === "patch") {
      const prior = existing?.doc ?? { id: pk, secret_key: "shh" };
      this.rows.set(key, { doc: { ...prior, ...objectField(payload, "payload") }, epoch, deleted_at: null, commit_seq: this.commit_seq });
    } else {
      this.rows.set(key, { doc: objectField(payload, "payload"), epoch, deleted_at: null, commit_seq: this.commit_seq });
    }
    return {
      signal_id: "sig_1",
      corr_id: "corr_1",
      deduplicated: false,
      commit_seq: this.commit_seq,
      state_epoch: epoch,
      wait_status: "settled",
    };
  }

  async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
    if (verb === "bundle.schema") return bundleSchema();
    if (verb === "log.snapshot")
      return {
        entries: [...this.rows.entries()].map(([key, row]) => this.entry(key, row)),
        snapshot_commit_seq: this.commit_seq,
        bundle_sha: "b".repeat(64),
        has_more: false,
        next_cursor: null,
      };
    if (verb === "log.tail") {
      const after = numberField(payload, "after_seq");
      if (this.bundleChanged) {
        this.bundleChanged = false;
        this.commit_seq += 1;
        return {
          entries: [
            {
              kind: "bundle_changed",
              commit_seq: this.commit_seq,
              from_sha: "b".repeat(64),
              to_sha: "c".repeat(64),
              direction: "forward",
              schema_hash: "d".repeat(64),
            },
          ],
          high_water_commit_seq: this.commit_seq,
        };
      }
      if (this.tailStuck) return { entries: [], high_water_commit_seq: after };
      const entries = [...this.rows.entries()].filter(([, row]) => row.commit_seq > after).map(([key, row]) => this.entry(key, row));
      return { entries, high_water_commit_seq: this.commit_seq };
    }
    if (verb === "query") {
      const buyer = this.rows.get("buyer/acct_1");
      return [{ id: "acct_1", name: buyer?.doc?.["name"] ?? "Ada", secret_key: "shh" }];
    }
    if (verb === "emit") {
      this.emits.push(payload);
      if (this.emitOverride !== null) return this.emitOverride(payload, this);
      return this.applyEmit(payload);
    }
    throw new FsDiagError("E_IO_UPSTREAM", `no fake handler for ${verb}`);
  }
}

class Client {
  private socket: Bun.Socket<undefined> | null = null;
  private readonly reassembler = new RecordReassembler();
  private readonly waiters: ((record: Uint8Array) => void)[] = [];
  private readonly queued: Uint8Array[] = [];
  private xid = 0;

  constructor(private readonly port: number) {}

  async connect(): Promise<void> {
    this.socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: this.port,
      socket: {
        data: (_socket, chunk) => {
          for (const record of this.reassembler.push(new Uint8Array(chunk))) {
            const waiter = this.waiters.shift();
            if (waiter !== undefined) waiter(record);
            else this.queued.push(record);
          }
        },
      },
    });
  }

  close(): void {
    this.socket?.end();
  }

  async nfs(proc: number, args: XdrWriter): Promise<XdrReader> {
    this.xid += 1;
    const writer = new XdrWriter();
    writer.uint32(this.xid).uint32(0).uint32(2).uint32(100003).uint32(3).uint32(proc);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const cred = new XdrWriter()
      .uint32(123)
      .string("testhost")
      .uint32(uid)
      .uint32(1000)
      .array([1000], (item, gid) => item.uint32(gid))
      .build();
    writer.uint32(1).opaqueVariable(cred).uint32(0).opaqueVariable(new Uint8Array(0)).raw(args.build());
    this.socket?.write(encodeRecord(writer.build()));
    const queued = this.queued.shift();
    const record = queued ?? (await new Promise<Uint8Array>((resolve) => this.waiters.push(resolve)));
    const reader = new XdrReader(record);
    reader.uint32();
    reader.uint32();
    reader.uint32();
    reader.uint32();
    reader.opaqueVariable();
    expect(reader.uint32()).toBe(0);
    return reader;
  }
}

const readFattrMode = (reader: XdrReader): number => {
  reader.uint32();
  const mode = reader.uint32();
  reader.uint32();
  reader.uint32();
  reader.uint32();
  reader.uint64();
  reader.uint64();
  reader.uint32();
  reader.uint32();
  reader.uint64();
  reader.uint64();
  for (let index = 0; index < 6; index += 1) reader.uint32();
  return mode;
};

const readPostOpMode = (reader: XdrReader): number | null => (reader.bool() ? readFattrMode(reader) : null);

const sattr = (size?: number): XdrWriter => {
  const writer = new XdrWriter();
  writer.bool(false).bool(false).bool(false);
  if (size === undefined) writer.bool(false);
  else writer.bool(true).uint64(BigInt(size));
  writer.uint32(0).uint32(0);
  return writer;
};

const policyMounts = (extra: Partial<MountConfig["policy"]> = {}): MountConfig => ({
  policy: {
    mode: "rw",
    create: (doc) => ["configure", doc],
    update: (_prev, next) => ["configure", next],
    delete: () => ["reset", {}],
    ...extra,
  },
});

interface Harness {
  backend: FakeBackend;
  index: FsStateIndex;
  server: FsNfsServer;
  client: Client;
  root: Uint8Array;
  dir: (name: string) => Promise<Uint8Array>;
  lookup: (dir: Uint8Array, name: string) => Promise<{ status: number; handle: Uint8Array; mode: number | null }>;
  read: (handle: Uint8Array) => Promise<{ status: number; text: string }>;
  last_error: () => Promise<JcsObject>;
  close: () => void;
}

async function makeHarness(mounts: MountConfig, backend = new FakeBackend()): Promise<Harness> {
  const index = new FsStateIndex(backend, { scope_key: "tenant_a" });
  await index.bootstrap();
  const server = new FsNfsServer(index, {
    port: 0,
    mounts,
    invoker: backend,
    write_plane: { barrier_attempts: 5, barrier_sleep_ms: 1, sleep: async () => {} },
  });
  const port = server.start().port;
  const client = new Client(port);
  await client.connect();
  const root = server.namespace.handleForPath("/");
  const lookup = async (dir: Uint8Array, name: string) => {
    const reader = await client.nfs(3, new XdrWriter().opaqueVariable(dir).string(name));
    const status = reader.uint32();
    if (status !== 0) return { status, handle: new Uint8Array(0), mode: null };
    const handle = reader.opaqueVariable();
    const mode = readPostOpMode(reader);
    readPostOpMode(reader);
    return { status, handle, mode };
  };
  const read = async (handle: Uint8Array) => {
    const reader = await client.nfs(6, new XdrWriter().opaqueVariable(handle).uint64(0n).uint32(1048576));
    const status = reader.uint32();
    readPostOpMode(reader);
    if (status !== 0) return { status, text: "" };
    reader.uint32();
    reader.bool();
    return { status, text: new TextDecoder().decode(reader.opaqueVariable()) };
  };
  return {
    backend,
    index,
    server,
    client,
    root,
    dir: async (name) => (await lookup(root, name)).handle,
    lookup,
    read,
    last_error: async () => {
      const node = await lookup(root, ".last_error");
      const parsed = parseJcs((await read(node.handle)).text);
      if (!isJcsObject(parsed)) throw new FsDiagError("E_CONTRACT_VIOLATION", ".last_error did not decode to an object");
      return parsed;
    },
    close: () => {
      client.close();
      server.stop();
    },
  };
}

const createFile = async (h: Harness, dir: Uint8Array, name: string, mode = 0): Promise<{ status: number; handle: Uint8Array }> => {
  const args = new XdrWriter().opaqueVariable(dir).string(name).uint32(mode);
  if (mode === 2) args.opaqueFixed(new Uint8Array(8));
  else args.raw(sattr(mode === 0 ? 0 : undefined).build());
  const reader = await h.client.nfs(8, args);
  const status = reader.uint32();
  if (status !== 0) return { status, handle: new Uint8Array(0) };
  expect(reader.bool()).toBe(true);
  return { status, handle: reader.opaqueVariable() };
};

const writeFile = async (h: Harness, handle: Uint8Array, text: string, stableHow = 0, offset = 0n): Promise<number> => {
  const data = new TextEncoder().encode(text);
  const reader = await h.client.nfs(
    7,
    new XdrWriter().opaqueVariable(handle).uint64(offset).uint32(data.length).uint32(stableHow).opaqueVariable(data),
  );
  return reader.uint32();
};

const writeReply = async (
  h: Harness,
  handle: Uint8Array,
  text: string,
  stableHow: number,
  offset = 0n,
): Promise<{ status: number; count: number; stable: number }> => {
  const data = new TextEncoder().encode(text);
  const reader = await h.client.nfs(
    7,
    new XdrWriter().opaqueVariable(handle).uint64(offset).uint32(data.length).uint32(stableHow).opaqueVariable(data),
  );
  const status = reader.uint32();
  if (reader.bool()) {
    reader.uint64();
    for (let index = 0; index < 4; index += 1) reader.uint32();
  }
  readPostOpMode(reader);
  if (status !== 0) return { status, count: 0, stable: -1 };
  const count = reader.uint32();
  const stable = reader.uint32();
  reader.opaqueFixed(8);
  return { status, count, stable };
};

const commitFile = async (h: Harness, handle: Uint8Array): Promise<number> => {
  const reader = await h.client.nfs(21, new XdrWriter().opaqueVariable(handle).uint64(0n).uint32(0));
  return reader.uint32();
};

const setattrSize = async (h: Harness, handle: Uint8Array, size: number): Promise<number> => {
  const reader = await h.client.nfs(2, new XdrWriter().opaqueVariable(handle).raw(sattr(size).build()).bool(false));
  return reader.uint32();
};

const rename = async (h: Harness, fromDir: Uint8Array, from: string, toDir: Uint8Array, to: string): Promise<number> => {
  const reader = await h.client.nfs(14, new XdrWriter().opaqueVariable(fromDir).string(from).opaqueVariable(toDir).string(to));
  return reader.uint32();
};

describe("entry name validation", () => {
  test("create rename remove reject separator, dot, empty, and overlong names", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      for (const name of ["a/b", "a\\b", "..", ".", ""]) {
        expect((await createFile(h, dir, name)).status).toBe(22);
        expect(await rename(h, dir, "sedName123", dir, name)).toBe(22);
        const removeReader = await h.client.nfs(12, new XdrWriter().opaqueVariable(dir).string(name));
        expect(removeReader.uint32()).toBe(22);
      }
      expect((await createFile(h, dir, "x".repeat(256))).status).toBe(63);
      expect((await h.lookup(dir, "a\\b")).status).toBe(22);
      expect(h.backend.emits).toHaveLength(0);
    } finally {
      h.close();
    }
  });
});

describe("write plane flush flows", () => {
  test("sed -i flow: baseline, temp write, rename emits once with exact fence and dedup", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      expect(file.mode).toBe(0o644);
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":5}\n');
      const temp = await createFile(h, dir, "sedAbC123");
      expect(temp.status).toBe(0);
      expect(await writeFile(h, temp.handle, '{"id":"acct_1","limit":9}\n')).toBe(0);
      expect(h.backend.emits).toHaveLength(0);
      expect(await rename(h, dir, "sedAbC123", dir, "acct_1.json")).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      const emit = h.backend.emits[0];
      expect(emit?.["target"]).toBe("policy:acct_1.configure");
      expect(emit?.["expected_epoch"]).toBe(1);
      expect(emit?.["intent"]).toBe("fs:rename:/policy/acct_1.json");
      expect(emit?.["wait"]).toBe(true);
      expect(emit?.["dedup_key"]).toBe(sha256Hex(`policy:acct_1.configure1${canonicalizeJcs({ id: "acct_1", limit: 9 })}`));
      const after = await h.lookup(dir, "acct_1.json");
      expect((await h.read(after.handle)).text).toBe('{"id":"acct_1","limit":9}\n');
      expect(await h.last_error()).toEqual({});
    } finally {
      h.close();
    }
  });

  test("create new pk epoch 0, recreate tombstone epoch, remove delete emit", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const created = await createFile(h, dir, "acct_2.json");
      expect(await writeFile(h, created.handle, '{"id":"acct_2","limit":2}\n', 2)).toBe(0);
      expect(h.backend.emits[0]?.["expected_epoch"]).toBe(0);
      const recreated = await createFile(h, dir, "gone.json");
      expect(await writeFile(h, recreated.handle, '{"id":"gone","limit":3}\n', 2)).toBe(0);
      expect(h.backend.emits[1]?.["expected_epoch"]).toBe(3);
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      const reader = await h.client.nfs(12, new XdrWriter().opaqueVariable(dir).string("acct_1.json"));
      expect(reader.uint32()).toBe(0);
      expect(h.backend.emits[2]?.["target"]).toBe("policy:acct_1.reset");
      expect(h.backend.emits[2]?.["expected_epoch"]).toBe(1);
      expect((await h.lookup(dir, "acct_1.json")).status).toBe(2);
    } finally {
      h.close();
    }
  });

  test("commit flushes, unstable without commit emits nothing, buffer read-back and setattr truncate", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      await createFile(h, dir, "acct_1.json");
      expect(await writeFile(h, file.handle, '{"id":"acct_1","limit":7}\n', 0)).toBe(0);
      expect(h.backend.emits).toHaveLength(0);
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":7}\n');
      const commit = await h.client.nfs(21, new XdrWriter().opaqueVariable(file.handle).uint64(0n).uint32(0));
      expect(commit.uint32()).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      const temp = await createFile(h, dir, ".foo.tmp");
      expect(await writeFile(h, temp.handle, "abcdef")).toBe(0);
      const setattrReader = await h.client.nfs(2, new XdrWriter().opaqueVariable(temp.handle).raw(sattr(3).build()).bool(false));
      expect(setattrReader.uint32()).toBe(0);
      expect((await h.read(temp.handle)).text).toBe("abc");
      expect(h.backend.emits).toHaveLength(1);
    } finally {
      h.close();
    }
  });
});

describe("write plane fences and errors", () => {
  test("rename overwrite without baseline ESTALE, no emit, last_error set", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const temp = await createFile(h, dir, "sedNoBase");
      await writeFile(h, temp.handle, '{"id":"acct_1","limit":9}\n');
      expect(await rename(h, dir, "sedNoBase", dir, "acct_1.json")).toBe(70);
      expect(h.backend.emits).toHaveLength(0);
      const error = await h.last_error();
      expect(error["code"]).toBe("E_STALE_FENCE");
      expect(error["exit_code"]).toBe(4);
      expect(error["path"]).toBe("/policy/acct_1.json");
    } finally {
      h.close();
    }
  });

  test("stale fence from emit ESTALE no retry; recreate policy retries once with actual", async () => {
    const backend = new FakeBackend();
    const h = await makeHarness(policyMounts(), backend);
    backend.rows.set("policy/gone", { doc: null, epoch: 5, deleted_at: 5000, commit_seq: 10 });
    try {
      const dir = await h.dir("policy");
      const created = await createFile(h, dir, "gone.json");
      expect(await writeFile(h, created.handle, '{"id":"gone","limit":3}\n', 2)).toBe(70);
      expect(h.backend.emits).toHaveLength(1);
      expect((await h.last_error())["code"]).toBe("E_STALE_FENCE");
    } finally {
      h.close();
    }
    const backend2 = new FakeBackend();
    const h2 = await makeHarness(policyMounts({ recreate: true }), backend2);
    backend2.rows.set("policy/gone", { doc: null, epoch: 5, deleted_at: 5000, commit_seq: 10 });
    try {
      const dir = await h2.dir("policy");
      const created = await createFile(h2, dir, "gone.json");
      expect(await writeFile(h2, created.handle, '{"id":"gone","limit":3}\n', 2)).toBe(0);
      expect(h2.backend.emits).toHaveLength(2);
      expect(h2.backend.emits[1]?.["expected_epoch"]).toBe(5);
    } finally {
      h2.close();
    }
  });

  test("deduplicated response skips barrier; barrier timeout JUKEBOX after commit", async () => {
    const backend = new FakeBackend();
    backend.emitOverride = () => ({ signal_id: "s", corr_id: "c", deduplicated: true, wait_status: "settled" });
    backend.tailStuck = true;
    const h = await makeHarness(policyMounts(), backend);
    try {
      const dir = await h.dir("policy");
      const created = await createFile(h, dir, "acct_2.json");
      expect(await writeFile(h, created.handle, '{"id":"acct_2","limit":2}\n', 2)).toBe(0);
    } finally {
      h.close();
    }
    const backend2 = new FakeBackend();
    backend2.tailStuck = true;
    const h2 = await makeHarness(policyMounts(), backend2);
    try {
      const dir = await h2.dir("policy");
      const created = await createFile(h2, dir, "acct_2.json");
      expect(await writeFile(h2, created.handle, '{"id":"acct_2","limit":2}\n', 2)).toBe(10008);
      expect((await h2.last_error())["code"]).toBe("E_IO_UPSTREAM");
    } finally {
      h2.close();
    }
  });

  test("malformed FILE_SYNC chunk held unstable, COMMIT EINVAL zero emits, buffer retained", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      await createFile(h, dir, "acct_1.json");
      expect(await writeFile(h, file.handle, "not json\n", 2)).toBe(0);
      expect(h.backend.emits).toHaveLength(0);
      expect(await commitFile(h, file.handle)).toBe(22);
      expect(h.backend.emits).toHaveLength(0);
      expect((await h.read(file.handle)).text).toBe("not json\n");
      expect((await h.last_error())["code"]).toBe("E_CONTRACT_VIOLATION");
    } finally {
      h.close();
    }
  });

  test("WRITE reply stable flag is FILE_SYNC only when committed, unstable when held; stable_how validated", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const held = await createFile(h, dir, "stable1.json");
      expect(await writeReply(h, held.handle, "not json\n", 2)).toEqual({ status: 0, count: 9, stable: 0 });
      expect(h.backend.emits).toHaveLength(0);
      expect(await commitFile(h, held.handle)).toBe(22);
      const unstable = await createFile(h, dir, "stable2.json");
      const unstableText = '{"id":"stable2","limit":2}\n';
      expect(await writeReply(h, unstable.handle, unstableText, 0)).toEqual({ status: 0, count: unstableText.length, stable: 0 });
      expect(h.backend.emits).toHaveLength(0);
      expect(await commitFile(h, unstable.handle)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      const dataSync = await createFile(h, dir, "stable3.json");
      const dataSyncText = '{"id":"stable3","limit":3}\n';
      expect(await writeReply(h, dataSync.handle, dataSyncText, 1)).toEqual({ status: 0, count: dataSyncText.length, stable: 2 });
      expect(h.backend.emits).toHaveLength(2);
      const fileSync = await createFile(h, dir, "stable4.json");
      const fileSyncText = '{"id":"stable4","limit":4}\n';
      expect(await writeReply(h, fileSync.handle, fileSyncText, 2)).toEqual({ status: 0, count: fileSyncText.length, stable: 2 });
      expect(h.backend.emits).toHaveLength(3);
      const chunked = await createFile(h, dir, "stable5.json");
      const prefix = '{"id":"stable5",';
      expect(await writeReply(h, chunked.handle, prefix, 2)).toEqual({ status: 0, count: prefix.length, stable: 0 });
      expect(h.backend.emits).toHaveLength(3);
      const rest = '"limit":5}\n';
      expect(await writeReply(h, chunked.handle, rest, 2, BigInt(prefix.length))).toEqual({ status: 0, count: rest.length, stable: 2 });
      expect(h.backend.emits).toHaveLength(4);
      const temp = await createFile(h, dir, "sedStable123");
      expect(await writeReply(h, temp.handle, fileSyncText, 2)).toEqual({ status: 0, count: fileSyncText.length, stable: 0 });
      expect(await commitFile(h, temp.handle)).toBe(0);
      expect(h.backend.emits).toHaveLength(4);
      expect((await writeReply(h, fileSync.handle, "x", 3)).status).toBe(22);
      expect(h.backend.emits).toHaveLength(4);
      expect((await h.last_error())["code"]).toBe("E_CONTRACT_VIOLATION");
    } finally {
      h.close();
    }
  });

  test("secret cell without partial rejected at construction; partial mapper payload", async () => {
    const backend = new FakeBackend();
    const index = new FsStateIndex(backend, { scope_key: "tenant_a" });
    await index.bootstrap();
    expect(() => new FsNfsServer(index, { mounts: { buyer: { mode: "rw", update: "patch" } }, invoker: backend })).toThrow("partial: true");
    const h = await makeHarness(
      {
        buyer: {
          mode: "rw",
          partial: true,
          update: (_prev, next) => ["patch", isJcsObject(next) && next["name"] !== undefined ? { name: next["name"] } : {}],
          delete: "remove",
        },
      },
      backend,
    );
    try {
      const dir = await h.dir("buyer");
      const file = await h.lookup(dir, "acct_1.json");
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","name":"Ada"}\n');
      await createFile(h, dir, "acct_1.json");
      expect(await writeFile(h, file.handle, '{"id":"acct_1","name":"Grace"}\n', 2)).toBe(0);
      expect(h.backend.emits[0]?.["target"]).toBe("buyer:acct_1.patch");
      expect(h.backend.emits[0]?.["payload"]).toEqual({ name: "Grace" });
    } finally {
      h.close();
    }
  });

  test("rename committed target to other pk EPERM; ro cell mutating ROFS; access bits", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      expect(await rename(h, dir, "acct_1.json", dir, "acct_3.json")).toBe(1);
      const buyer = await h.dir("buyer");
      const buyerFile = await h.lookup(buyer, "acct_1.json");
      expect(buyerFile.mode).toBe(0o444);
      expect(await writeFile(h, buyerFile.handle, "x")).toBe(30);
      expect((await createFile(h, buyer, "new.json")).status).toBe(30);
      const removeReader = await h.client.nfs(12, new XdrWriter().opaqueVariable(buyer).string("acct_1.json"));
      expect(removeReader.uint32()).toBe(30);
      const access = async (handle: Uint8Array): Promise<number> => {
        const reader = await h.client.nfs(4, new XdrWriter().opaqueVariable(handle).uint32(0x3f));
        expect(reader.uint32()).toBe(0);
        readPostOpMode(reader);
        return reader.uint32();
      };
      expect(await access(dir)).toBe(0x1f);
      expect(await access(file.handle)).toBe(0x1d);
      expect(await access(buyer)).toBe(0x03);
      expect(await access(buyerFile.handle)).toBe(0x01);
    } finally {
      h.close();
    }
  });

  test("errno map every row plus catch-all", () => {
    expect(nfsStatusForDiag("E_PERMISSION_DENIED", 1)).toBe(13);
    expect(nfsStatusForDiag("E_TAINT_REJECTED", 1)).toBe(13);
    expect(nfsStatusForDiag("E_SCOPE_DENIED", 1)).toBe(13);
    expect(nfsStatusForDiag("E_PERMIT_REVOKED", 1)).toBe(13);
    expect(nfsStatusForDiag("E_THRASH_COOLDOWN", 1)).toBe(13);
    expect(nfsStatusForDiag("E_CONTRACT_VIOLATION", 1)).toBe(22);
    expect(nfsStatusForDiag("E_BUDGET_EXHAUSTED", 1)).toBe(69);
    expect(nfsStatusForDiag("E_STALE_FENCE", 4)).toBe(70);
    expect(nfsStatusForDiag("E_CAS_DRIFT", 4)).toBe(70);
    expect(nfsStatusForDiag("E_HIDDEN_TARGET", 4)).toBe(70);
    expect(nfsStatusForDiag("E_FIELD_MASKED", 4)).toBe(70);
    expect(nfsStatusForDiag("E_WORKER_TIMEOUT", 5)).toBe(5);
    expect(nfsStatusForDiag("E_IO_UPSTREAM", 5)).toBe(5);
    expect(nfsStatusForDiag("E_APPROVAL_REQUIRED", 6)).toBe(10008);
    expect(nfsStatusForDiag("E_IO_AMBIGUOUS", 6)).toBe(10008);
    expect(nfsStatusForDiag("E_WAIT_PARKED", 6)).toBe(10008);
    expect(nfsStatusForDiag("E_VERIFY_AST", 1)).toBe(5);
    expect(nfsStatusForDiag("E_VERIFY_AST", 4)).toBe(70);
    expect(nfsStatusForDiag("E_VERIFY_AST", 6)).toBe(10008);
  });
});

describe("last_error slot and read-your-buffer semantics", () => {
  test("last_error is one global slot: non-flush ops keep it, later failure overwrites, any success clears, held stable write clears", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const temp = await createFile(h, dir, "sedSlot123");
      await writeFile(h, temp.handle, '{"id":"acct_1","limit":9}\n');
      expect(await rename(h, dir, "sedSlot123", dir, "acct_1.json")).toBe(70);
      const firstError = await h.last_error();
      expect(firstError["path"]).toBe("/policy/acct_1.json");
      expect(typeof firstError["seq"]).toBe("number");
      const created = await createFile(h, dir, "acct_2.json");
      expect(await writeFile(h, created.handle, '{"id":"acct_2","limit":2}\n', 0)).toBe(0);
      const file = await h.lookup(dir, "acct_1.json");
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":5}\n');
      expect((await h.last_error())["path"]).toBe("/policy/acct_1.json");
      const bad = await createFile(h, dir, "acct_3.json");
      await writeFile(h, bad.handle, "not json\n", 0);
      expect(await commitFile(h, bad.handle)).toBe(22);
      const overwritten = await h.last_error();
      expect(overwritten["seq"]).toBe(Number(firstError["seq"]) + 1);
      expect(overwritten["path"]).toBe("/policy/acct_3.json");
      expect(overwritten["code"]).toBe("E_CONTRACT_VIOLATION");
      expect(await commitFile(h, created.handle)).toBe(0);
      expect(await h.last_error()).toEqual({});
      expect((await h.read(bad.handle)).text).toBe("not json\n");
      expect(await commitFile(h, bad.handle)).toBe(22);
      const afterClear = await h.last_error();
      expect(afterClear["path"]).toBe("/policy/acct_3.json");
      expect(afterClear["seq"]).toBe(Number(overwritten["seq"]) + 1);
      const held = await createFile(h, dir, "acct_4.json");
      expect(await writeReply(h, held.handle, "not json\n", 2)).toEqual({ status: 0, count: 9, stable: 0 });
      expect(await h.last_error()).toEqual({});
      expect(h.backend.emits).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  test("read-your-buffer: buffer overrides committed doc and stat size, _all stays committed, second connection shares the path buffer", async () => {
    const h = await makeHarness(policyMounts());
    const second = new Client(h.server.address().port);
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":5}\n');
      await createFile(h, dir, "acct_1.json");
      const buffered = '{"id":"acct_1","limit":7}\n';
      expect(await writeFile(h, file.handle, buffered, 0)).toBe(0);
      expect(h.backend.emits).toHaveLength(0);
      expect((await h.read(file.handle)).text).toBe(buffered);
      const node = h.server.namespace.resolvePath("/policy/acct_1.json");
      if (node === null) throw new Error("row node missing");
      expect((await h.server.namespace.stat(node)).size).toBe(buffered.length);
      const all = await h.lookup(dir, "_all.jsonl");
      expect((await h.read(all.handle)).text).toContain('"limit":5');
      expect((await h.read(all.handle)).text).not.toContain('"limit":7');
      await second.connect();
      const secondDirReader = await second.nfs(3, new XdrWriter().opaqueVariable(h.root).string("policy"));
      expect(secondDirReader.uint32()).toBe(0);
      const secondDir = secondDirReader.opaqueVariable();
      readPostOpMode(secondDirReader);
      readPostOpMode(secondDirReader);
      const secondFileReader = await second.nfs(3, new XdrWriter().opaqueVariable(secondDir).string("acct_1.json"));
      expect(secondFileReader.uint32()).toBe(0);
      const secondFile = secondFileReader.opaqueVariable();
      readPostOpMode(secondFileReader);
      readPostOpMode(secondFileReader);
      const overwritten = '{"id":"acct_1","limit":8}\n';
      const data = new TextEncoder().encode(overwritten);
      const secondWrite = await second.nfs(
        7,
        new XdrWriter().opaqueVariable(secondFile).uint64(0n).uint32(data.length).uint32(0).opaqueVariable(data),
      );
      expect(secondWrite.uint32()).toBe(0);
      expect((await h.read(file.handle)).text).toBe(overwritten);
      expect(await commitFile(h, file.handle)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      expect(h.backend.emits[0]?.["expected_epoch"]).toBe(1);
      expect(h.backend.emits[0]?.["payload"]).toEqual({ id: "acct_1", limit: 8 });
      expect((await h.read(file.handle)).text).toBe(overwritten);
      expect(await h.last_error()).toEqual({});
    } finally {
      second.close();
      h.close();
    }
  });

  test("create without size seeds buffer, create size 0 truncates it; buffered read arms committed baseline, commit CASes without rename-aside", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const dirNode = h.server.namespace.resolvePath("/policy");
      if (dirNode === null || h.server.write_plane === null) throw new Error("write plane missing");
      h.server.write_plane.create(dirNode, "acct_1.json", 0, undefined);
      expect(new TextDecoder().decode(h.server.write_plane.bufferBytes("/policy/acct_1.json"))).toBe('{"id":"acct_1","limit":5}\n');
      const created = await createFile(h, dir, "acct_1.json");
      expect(created.status).toBe(0);
      expect((await h.read(created.handle)).text).toBe("");
      expect(await writeFile(h, created.handle, '{"id":"acct_1","limit":9}\n', 0)).toBe(0);
      expect(await commitFile(h, created.handle)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      expect(h.backend.emits[0]?.["expected_epoch"]).toBe(1);
      const file = await h.lookup(dir, "acct_1.json");
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":9}\n');
      expect(await h.last_error()).toEqual({});
    } finally {
      h.close();
    }
  });

  test("buffered read baseline goes stale when another writer commits before flush", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const created = await createFile(h, dir, "acct_1.json");
      expect((await h.read(created.handle)).text).toBe("");
      expect(await writeFile(h, created.handle, '{"id":"acct_1","limit":9}\n', 0)).toBe(0);
      h.backend.applyEmit({ target: "policy:acct_1.configure", payload: { id: "acct_1", limit: 6 }, expected_epoch: 1 });
      await h.index.syncOnce();
      expect(await commitFile(h, created.handle)).toBe(70);
      expect(h.backend.emits).toHaveLength(0);
      expect((await h.last_error())["code"]).toBe("E_STALE_FENCE");
    } finally {
      h.close();
    }
  });
});

describe("baseline, partial, chunking, generation regressions", () => {
  test("LOOKUP and stat after other-writer sync never refresh baseline; stale rename ESTALE, other commit intact", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      expect((await h.read(file.handle)).text).toBe('{"id":"acct_1","limit":5}\n');
      h.backend.applyEmit({
        target: "policy:acct_1.configure",
        payload: { id: "acct_1", limit: 6 },
        expected_epoch: 1,
      });
      await h.index.syncOnce();
      expect(h.index.get("policy", "acct_1")?.state_epoch).toBe(2);
      const lookedUp = await h.lookup(dir, "acct_1.json");
      expect(lookedUp.status).toBe(0);
      const node = h.server.namespace.resolvePath("/policy/acct_1.json");
      if (node === null) throw new Error("row node missing");
      await h.server.namespace.stat(node);
      await h.server.namespace.statLenient(node);
      const temp = await createFile(h, dir, "sedStaleBase");
      await writeFile(h, temp.handle, '{"id":"acct_1","limit":9}\n');
      expect(await rename(h, dir, "sedStaleBase", dir, "acct_1.json")).toBe(70);
      expect(h.backend.emits).toHaveLength(0);
      const after = await h.lookup(dir, "acct_1.json");
      expect((await h.read(after.handle)).text).toBe('{"id":"acct_1","limit":6}\n');
    } finally {
      h.close();
    }
  });

  test("pretty unsorted human edit flushes; partial validates present fields, missing secret accepted", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      await createFile(h, dir, "acct_1.json");
      expect(await writeFile(h, file.handle, '{\n  "limit": 9,\n  "id": "acct_1"\n}\n', 2)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      expect(h.backend.emits[0]?.["payload"]).toEqual({ id: "acct_1", limit: 9 });
    } finally {
      h.close();
    }
    const buyer = await makeHarness({
      buyer: {
        mode: "rw",
        partial: true,
        update: (_prev, next) => ["patch", isJcsObject(next) && next["name"] !== undefined ? { name: next["name"] } : {}],
        delete: "remove",
      },
    });
    try {
      const dir = await buyer.dir("buyer");
      const file = await buyer.lookup(dir, "acct_1.json");
      await buyer.read(file.handle);
      await createFile(buyer, dir, "acct_1.json");
      const invalid = '{"name":123}\n';
      expect(await writeFile(buyer, file.handle, invalid, 2)).toBe(0);
      expect(await commitFile(buyer, file.handle)).toBe(22);
      expect(buyer.backend.emits).toHaveLength(0);
      const secret = '{"name":"Grace","secret_key":"shh"}\n';
      await setattrSize(buyer, file.handle, secret.length);
      expect(await writeFile(buyer, file.handle, secret, 0)).toBe(0);
      expect(await commitFile(buyer, file.handle)).toBe(22);
      expect(buyer.backend.emits).toHaveLength(0);
      const missingSecret = '{ "name" : "Grace" }\n';
      await setattrSize(buyer, file.handle, missingSecret.length);
      expect(await writeFile(buyer, file.handle, missingSecret, 2)).toBe(0);
      expect(buyer.backend.emits).toHaveLength(1);
      expect(buyer.backend.emits[0]?.["payload"]).toEqual({ name: "Grace" });
    } finally {
      buyer.close();
    }
  });

  test("multi-chunk FILE_SYNC over 64KB lands once; invalid prefix held; final garbage rejected on commit", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const longNote = "x".repeat(70000);
      const text = `{"id":"acct_2","limit":2,"note":"${longNote}"}\n`;
      const created = await createFile(h, dir, "acct_2.json");
      expect(created.status).toBe(0);
      expect(await writeFile(h, created.handle, text.slice(0, 65536), 2, 0n)).toBe(0);
      expect(h.backend.emits).toHaveLength(0);
      expect(await writeFile(h, created.handle, text.slice(65536), 2, 65536n)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      expect(objectField(h.backend.emits[0] ?? {}, "payload")["note"]).toBe(longNote);
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      await createFile(h, dir, "acct_1.json");
      const prefix = '{"id":"acct_1","limit":';
      expect(await writeFile(h, file.handle, prefix, 2, 0n)).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
      expect(await writeFile(h, file.handle, "9}\n", 2, BigInt(prefix.length))).toBe(0);
      expect(h.backend.emits).toHaveLength(2);
      expect(h.backend.emits[1]?.["payload"]).toEqual({ id: "acct_1", limit: 9 });
      const garbage = await createFile(h, dir, "acct_3.json");
      expect(await writeFile(h, garbage.handle, "garbage", 2)).toBe(0);
      expect(h.backend.emits).toHaveLength(2);
      expect(await commitFile(h, garbage.handle)).toBe(22);
      expect(h.backend.emits).toHaveLength(2);
      expect(await rename(h, dir, "acct_3.json", dir, "acct_3.json")).toBe(22);
      expect(h.backend.emits).toHaveLength(2);
      const boundary = await createFile(h, dir, "acct_4.json");
      const boundaryText = '{"id":"acct_4","limit":4}';
      expect(await writeFile(h, boundary.handle, boundaryText, 2, 0n)).toBe(0);
      expect(h.backend.emits).toHaveLength(3);
      expect(await writeFile(h, boundary.handle, "\n", 2, BigInt(boundaryText.length))).toBe(0);
      expect(h.backend.emits).toHaveLength(3);
      expect(await commitFile(h, boundary.handle)).toBe(0);
      expect(h.backend.emits).toHaveLength(3);
    } finally {
      h.close();
    }
  });

  test("unescaped partition key rejected by lookup, create, rename, and targetRef; canonical escaped works", async () => {
    const backend = new FakeBackend();
    backend.rows.set("policy/a b", { doc: { id: "a b", limit: 1 }, epoch: 1, deleted_at: null, commit_seq: 10 });
    backend.rows.set("policy/a/b", { doc: { id: "a/b", limit: 1 }, epoch: 1, deleted_at: null, commit_seq: 10 });
    const h = await makeHarness(policyMounts(), backend);
    try {
      const dir = await h.dir("policy");
      expect((await h.lookup(dir, "a b.json")).status).toBe(2);
      expect((await h.lookup(dir, "a%2fb.json")).status).toBe(2);
      const escaped = await h.lookup(dir, "a%20b.json");
      expect(escaped.status).toBe(0);
      expect((await h.read(escaped.handle)).text).toBe('{"id":"a b","limit":1}\n');
      expect((await createFile(h, dir, "a b.json")).status).toBe(22);
      const temp = await createFile(h, dir, "sedPk123");
      await writeFile(h, temp.handle, '{"id":"a b","limit":2}\n');
      expect(await rename(h, dir, "sedPk123", dir, "a b.json")).toBe(22);
      expect(h.backend.emits).toHaveLength(0);
      expect(h.server.write_plane?.targetRefForPath("/policy/a b.json")).toBeNull();
      expect(h.server.write_plane?.targetRefForPath("/policy/a%20b.json")?.partition_key).toBe("a b");
    } finally {
      h.close();
    }
  });

  test("orphan row omitted from namespace and recreate fences at orphan epoch", async () => {
    const backend = new FakeBackend();
    backend.rows.set("policy/orphan1", { doc: null, epoch: 4, deleted_at: null, commit_seq: 10 });
    const h = await makeHarness(policyMounts(), backend);
    try {
      const dir = await h.dir("policy");
      expect((await h.lookup(dir, "orphan1.json")).status).toBe(2);
      const created = await createFile(h, dir, "orphan1.json");
      expect(await writeFile(h, created.handle, '{"id":"orphan1","limit":3}\n', 2)).toBe(0);
      expect(h.backend.emits[0]?.["expected_epoch"]).toBe(4);
    } finally {
      h.close();
    }
  });

  test("bundle rebuild kills old handles and old baseline; fresh read re-baselines", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      expect(h.index.generation).toBe(1);
      h.backend.bundleChanged = true;
      const rebuilt = await h.index.syncOnce();
      expect(rebuilt.rebuilt).toBe(true);
      expect(h.index.generation).toBe(2);
      expect((await h.lookup(h.root, "policy")).status).toBe(70);
      expect((await h.read(file.handle)).status).toBe(70);
      const root2 = h.server.namespace.handleForPath("/");
      const dir2 = (await h.lookup(root2, "policy")).handle;
      const temp = await createFile(h, dir2, "sedGen123");
      await writeFile(h, temp.handle, '{"id":"acct_1","limit":9}\n');
      expect(await rename(h, dir2, "sedGen123", dir2, "acct_1.json")).toBe(70);
      expect(h.backend.emits).toHaveLength(0);
      const fresh = await h.lookup(dir2, "acct_1.json");
      await h.read(fresh.handle);
      expect(await rename(h, dir2, "sedGen123", dir2, "acct_1.json")).toBe(0);
      expect(h.backend.emits).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  test("namespace view content reflects write after sync without bundle change", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const node = h.server.namespace.resolvePath("/buyer_queue.toon");
      if (node === null) throw new Error("view node missing");
      const before = new TextDecoder().decode(await h.server.namespace.readContent(node));
      expect(before).toContain("Ada");
      expect(before).not.toContain("shh");
      h.backend.applyEmit({ target: "buyer:acct_1.patch", payload: { name: "Grace" }, expected_epoch: 1 });
      await h.index.syncOnce();
      const after = new TextDecoder().decode(await h.server.namespace.readContent(node));
      expect(after).toContain("Grace");
      expect(after).not.toContain("Ada");
    } finally {
      h.close();
    }
  });
});

describe("reserved names, buffer bounds, lost update", () => {
  test("create and rename reject reserved aggregate and windows names", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      for (const name of ["_all.jsonl", "_all.toon", ".last_error", "CON.json", "aux", "trailing."]) {
        expect((await createFile(h, dir, name)).status).toBe(22);
        expect(await rename(h, dir, "sedReserved1", dir, name)).toBe(22);
      }
      expect(h.backend.emits).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  test("buffer count cap rejects new buffers with FBIG", async () => {
    const backend = new FakeBackend();
    const index = new FsStateIndex(backend, { scope_key: "tenant_a" });
    await index.bootstrap();
    const server = new FsNfsServer(index, {
      port: 0,
      mounts: policyMounts(),
      invoker: backend,
      write_plane: { max_buffers: 1, barrier_attempts: 5, barrier_sleep_ms: 1, sleep: async () => {} },
    });
    try {
      const plane = server.write_plane;
      if (plane === null) throw new Error("write plane missing");
      const dir = server.namespace.resolvePath("/policy");
      if (dir === null) throw new Error("policy dir missing");
      plane.create(dir, "temp_one", 0, 0);
      expect(() => plane.create(dir, "temp_two", 0, 0)).toThrow(/buffer count cap/);
    } finally {
      server.stop();
    }
  });

  test("write during an in-flight flush is retained, not deleted with the flushed buffer", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      let releaseEmit = (): void => {};
      const emitGate = new Promise<void>((resolve) => {
        releaseEmit = resolve;
      });
      let emitStarted = false;
      h.backend.emitOverride = async (payload, backend) => {
        emitStarted = true;
        await emitGate;
        return backend.applyEmit(payload);
      };
      const plane = h.server.write_plane;
      if (plane === null) throw new Error("write plane missing");
      const node = h.server.namespace.resolvePath("/policy/acct_1.json");
      if (node === null) throw new Error("row node missing");
      await plane.write(node, 0, new TextEncoder().encode('{"id":"acct_1","limit":6}\n'), 0);
      const flushing = plane.flush(node.path, "commit");
      for (let attempt = 0; attempt < 100 && !emitStarted; attempt += 1) await Bun.sleep(1);
      expect(emitStarted).toBe(true);
      await plane.write(node, 0, new TextEncoder().encode('{"id":"acct_1","limit":7}\n'), 0);
      releaseEmit();
      expect(await flushing).toBe(true);
      expect(new TextDecoder().decode(plane.bufferBytes(node.path))).toBe('{"id":"acct_1","limit":7}\n');
      expect(h.index.get("policy", "acct_1")?.doc).toEqual({ id: "acct_1", limit: 6 });
    } finally {
      h.close();
    }
  });
});
