import { describe, expect, test } from "bun:test";
import { canonicalizeJcs, isJcsObject, parseJcs, sha256HexPure } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import { nfsStatusForDiag } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.core.js";
import type { MountConfig } from "../src/mount-config.core.js";
import { FsNfsServer } from "../src/nfs-server.wire.js";
import { FsTransportError } from "../src/transport.core.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.types.js";
import { RecordReassembler, XdrReader, XdrWriter, encodeRecord } from "../src/xdr.core.js";

const prim = (primitive: string): unknown => ({ kind: "primitive", primitive, meta: {} });

const stringField = (record: JcsObject, key: string): string => {
  const value = record[key];
  if (typeof value !== "string") throw new FsTransportError("E_CONTRACT_VIOLATION", `fake backend expected string field ${key}`);
  return value;
};

const numberField = (record: JcsObject, key: string): number => {
  const value = record[key];
  if (typeof value !== "number") throw new FsTransportError("E_CONTRACT_VIOLATION", `fake backend expected number field ${key}`);
  return value;
};

const objectField = (record: JcsObject, key: string): JcsObject => {
  const value = record[key];
  if (!isJcsObject(value)) throw new FsTransportError("E_CONTRACT_VIOLATION", `fake backend expected object field ${key}`);
  return value;
};
const objSchema = (properties: Record<string, unknown>, required = Object.keys(properties)): unknown => ({
  kind: "object",
  properties,
  required,
  additionalProperties: false,
  meta: {},
});

const bundleSchema = (): unknown => ({
  bundle_sha256: "b".repeat(64),
  cells: {
    policy: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: objSchema({ id: prim("string"), limit: prim("int") }),
      meta: {},
      retired: false,
      field_classes: { id: "key", limit: "semantic" },
      messages: {
        configure: { require_clean: true, schema: objSchema({ id: prim("string"), limit: prim("int") }) },
        reset: { require_clean: true, schema: objSchema({}, []) },
      },
    },
    buyer: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: objSchema({ id: prim("string"), name: prim("string"), secret_key: prim("string") }),
      meta: {},
      retired: false,
      field_classes: { id: "key", name: "semantic", secret_key: "secret" },
      messages: {
        patch: { require_clean: true, schema: objSchema({ name: prim("string") }) },
        remove: { require_clean: true, schema: objSchema({}, []) },
      },
    },
  },
  views: {},
});

interface FakeRow {
  doc: JcsObject | null;
  epoch: number;
  deletedAt: number | null;
  commitSeq: number;
}

class FakeBackend implements RpcInvoker {
  readonly emits: JcsObject[] = [];
  readonly rows = new Map<string, FakeRow>();
  commitSeq = 10;
  emitOverride: ((payload: JcsObject, backend: FakeBackend) => unknown) | null = null;
  tailStuck = false;

  constructor() {
    this.rows.set("policy/acct_1", { doc: { id: "acct_1", limit: 5 }, epoch: 1, deletedAt: null, commitSeq: 10 });
    this.rows.set("policy/gone", { doc: null, epoch: 3, deletedAt: 5000, commitSeq: 10 });
    this.rows.set("buyer/acct_1", { doc: { id: "acct_1", name: "Ada", secret_key: "shh" }, epoch: 1, deletedAt: null, commitSeq: 10 });
  }

  private entry(key: string, row: FakeRow, preWriteEpoch = false): unknown {
    const [cellType = "", pk = ""] = key.split("/");
    return {
      kind: "row",
      commit_seq: row.commitSeq,
      seq: row.commitSeq,
      state_epoch: preWriteEpoch ? row.epoch - 1 : row.epoch,
      schema_ver: 1,
      cell_type: cellType,
      partition_key: pk,
      scope_key: "tenant_a",
      taint: "clean",
      deleted_at: row.deletedAt,
      ctx_ts: 1000,
      post_state: row.deletedAt === null ? row.doc : null,
    };
  }

  applyEmit(payload: JcsObject): unknown {
    const target = stringField(payload, "target");
    const match = /^([^:]+):(.+)\.([^.]+)$/.exec(target);
    if (match === null) throw new FsTransportError("E_CONTRACT_VIOLATION", `fake backend cannot parse emit target ${target}`);
    const cellType = match[1] ?? "";
    const pk = match[2] ?? "";
    const msg = match[3] ?? "";
    const key = `${cellType}/${pk}`;
    const existing = this.rows.get(key);
    const expected = numberField(payload, "expected_epoch");
    const liveEpoch = existing?.epoch ?? 0;
    if (expected !== liveEpoch)
      throw new FsTransportError("E_STALE_FENCE", "stale fence", "stale fence", {
        exitCode: 4,
        expected: String(expected),
        actual: String(liveEpoch),
      });
    this.commitSeq += 1;
    const epoch = liveEpoch + 1;
    if (msg === "reset" || msg === "remove") {
      this.rows.set(key, { doc: null, epoch, deletedAt: 9000, commitSeq: this.commitSeq });
    } else if (msg === "patch") {
      const prior = existing?.doc ?? { id: pk, secret_key: "shh" };
      this.rows.set(key, { doc: { ...prior, ...objectField(payload, "payload") }, epoch, deletedAt: null, commitSeq: this.commitSeq });
    } else {
      this.rows.set(key, { doc: objectField(payload, "payload"), epoch, deletedAt: null, commitSeq: this.commitSeq });
    }
    return {
      signal_id: "sig_1",
      corr_id: "corr_1",
      deduplicated: false,
      commit_seq: this.commitSeq,
      state_epoch: epoch,
      wait_status: "settled",
    };
  }

  async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
    if (verb === "bundle.schema") return bundleSchema();
    if (verb === "log.snapshot")
      return {
        entries: [...this.rows.entries()].map(([key, row]) => this.entry(key, row)),
        snapshot_commit_seq: 10,
        bundle_sha: "b".repeat(64),
        has_more: false,
        next_cursor: null,
      };
    if (verb === "log.tail") {
      const after = numberField(payload, "after_seq");
      if (this.tailStuck) return { entries: [], high_water_commit_seq: after };
      const entries = [...this.rows.entries()].filter(([, row]) => row.commitSeq > after).map(([key, row]) => this.entry(key, row, true));
      return { entries, high_water_commit_seq: this.commitSeq };
    }
    if (verb === "emit") {
      this.emits.push(payload);
      if (this.emitOverride !== null) return this.emitOverride(payload, this);
      return this.applyEmit(payload);
    }
    throw new FsTransportError("E_IO_UPSTREAM", `no fake handler for ${verb}`);
  }
}

class Client {
  private socket: Awaited<ReturnType<typeof Bun.connect>> | null = null;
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
    writer.uint32(0).opaqueVariable(new Uint8Array(0)).uint32(0).opaqueVariable(new Uint8Array(0)).raw(args.build());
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
  server: FsNfsServer;
  client: Client;
  root: Uint8Array;
  dir: (name: string) => Promise<Uint8Array>;
  lookup: (dir: Uint8Array, name: string) => Promise<{ status: number; handle: Uint8Array; mode: number | null }>;
  read: (handle: Uint8Array) => Promise<{ status: number; text: string }>;
  lastError: () => Promise<JcsObject>;
  close: () => void;
}

async function makeHarness(mounts: MountConfig, backend = new FakeBackend()): Promise<Harness> {
  const index = new FsStateIndex(backend, { scopeKey: "tenant_a" });
  await index.bootstrap();
  const server = new FsNfsServer(index, {
    port: 0,
    mounts,
    invoker: backend,
    writePlane: { barrierAttempts: 5, barrierSleepMs: 1, sleep: async () => {} },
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
    server,
    client,
    root,
    dir: async (name) => (await lookup(root, name)).handle,
    lookup,
    read,
    lastError: async () => {
      const node = await lookup(root, ".last_error");
      const parsed = parseJcs((await read(node.handle)).text);
      if (!isJcsObject(parsed)) throw new FsTransportError("E_CONTRACT_VIOLATION", ".last_error did not decode to an object");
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

const rename = async (h: Harness, fromDir: Uint8Array, from: string, toDir: Uint8Array, to: string): Promise<number> => {
  const reader = await h.client.nfs(14, new XdrWriter().opaqueVariable(fromDir).string(from).opaqueVariable(toDir).string(to));
  return reader.uint32();
};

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
      expect(emit?.["dedup_key"]).toBe(sha256HexPure(`policy:acct_1.configure1${canonicalizeJcs({ id: "acct_1", limit: 9 })}`));
      const after = await h.lookup(dir, "acct_1.json");
      expect((await h.read(after.handle)).text).toBe('{"id":"acct_1","limit":9}\n');
      expect(await h.lastError()).toEqual({});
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
      const error = await h.lastError();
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
    backend.rows.set("policy/gone", { doc: null, epoch: 5, deletedAt: 5000, commitSeq: 10 });
    try {
      const dir = await h.dir("policy");
      const created = await createFile(h, dir, "gone.json");
      expect(await writeFile(h, created.handle, '{"id":"gone","limit":3}\n', 2)).toBe(70);
      expect(h.backend.emits).toHaveLength(1);
      expect((await h.lastError())["code"]).toBe("E_STALE_FENCE");
    } finally {
      h.close();
    }
    const backend2 = new FakeBackend();
    const h2 = await makeHarness(policyMounts({ recreate: true }), backend2);
    backend2.rows.set("policy/gone", { doc: null, epoch: 5, deletedAt: 5000, commitSeq: 10 });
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
      expect((await h2.lastError())["code"]).toBe("E_IO_UPSTREAM");
    } finally {
      h2.close();
    }
  });

  test("malformed bytes EINVAL zero emits, buffer retained", async () => {
    const h = await makeHarness(policyMounts());
    try {
      const dir = await h.dir("policy");
      const file = await h.lookup(dir, "acct_1.json");
      await h.read(file.handle);
      await createFile(h, dir, "acct_1.json");
      expect(await writeFile(h, file.handle, "not json\n", 2)).toBe(22);
      expect(h.backend.emits).toHaveLength(0);
      expect((await h.read(file.handle)).text).toBe("not json\n");
      expect((await h.lastError())["code"]).toBe("E_CONTRACT_VIOLATION");
    } finally {
      h.close();
    }
  });

  test("secret cell without partial rejected at construction; partial mapper payload", async () => {
    const backend = new FakeBackend();
    const index = new FsStateIndex(backend, { scopeKey: "tenant_a" });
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
    expect(nfsStatusForDiag("E_SOMETHING_UNKNOWN", 1)).toBe(5);
    expect(nfsStatusForDiag("E_SOMETHING_UNKNOWN", 4)).toBe(70);
    expect(nfsStatusForDiag("E_SOMETHING_UNKNOWN", 6)).toBe(10008);
  });
});
