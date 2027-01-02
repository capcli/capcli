import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JcsObject } from "@capcli/protocol";
import { runFsCli } from "../src/cli.wire.js";
import { FsDiagError } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.wire.js";
import { FsNfsServer } from "../src/nfs-server.wire.js";
import type { NfsServerOptions } from "../src/nfs-server.wire.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.core.js";
import { RecordReassembler, XdrReader, XdrWriter, encodeRecord } from "../src/xdr.wire.js";

type Handler = (payload: JcsObject) => unknown;

class FakeInvoker implements RpcInvoker {
  private readonly handlers = new Map<RpcVerb, Handler>();

  on(verb: RpcVerb, handler: Handler): this {
    this.handlers.set(verb, handler);
    return this;
  }

  async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
    const handler = this.handlers.get(verb);
    if (handler === undefined) throw new FsDiagError("E_IO_UPSTREAM", `no fake handler for ${verb}`);
    return handler(payload);
  }
}

const prim = (primitive: string, meta: Record<string, unknown> = {}): unknown => ({ kind: "primitive", primitive, meta });
const schemaNode = (properties: Record<string, unknown>): unknown => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta: {},
});

const bundleSchema = (): unknown => ({
  bundle_sha256: "a".repeat(64),
  cells: {
    buyer: {
      schema_ver: 1,
      concurrency: { mode: "partitioned", partition_by: "id" },
      state_schema: schemaNode({ id: prim("string"), name: prim("string"), secret_key: prim("string", { secret: true }) }),
      meta: {},
      retired: false,
      field_classes: { id: "key", name: "semantic", secret_key: "secret" },
      messages: {},
    },
    policy: {
      schema_ver: 1,
      concurrency: { mode: "singleton" },
      state_schema: schemaNode({ id: prim("string"), limit: prim("int") }),
      meta: { fs: "yaml" },
      retired: false,
      field_classes: { id: "key", limit: "semantic" },
      messages: {},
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

const row = (pk: string, name: string, deleted_at: number | null = null): unknown => ({
  kind: "row",
  commit_seq: 10,
  seq: 10,
  state_epoch: deleted_at === null ? 1 : 3,
  schema_ver: 1,
  cell_type: "buyer",
  partition_key: pk,
  scope_key: "tenant_a",
  taint: "clean",
  deleted_at: deleted_at,
  ctx_ts: 1000,
  post_state: deleted_at === null ? { id: pk, name, secret_key: "shh" } : null,
});

const policyRow = (): unknown => ({
  kind: "row",
  commit_seq: 11,
  seq: 11,
  state_epoch: 1,
  schema_ver: 1,
  cell_type: "policy",
  partition_key: "_singleton",
  scope_key: "tenant_a",
  taint: "clean",
  deleted_at: null,
  ctx_ts: 1000,
  post_state: { id: "_singleton", limit: 5 },
});

const processUid = typeof process.getuid === "function" ? process.getuid() : 0;

class NfsClient {
  uid = processUid;

  constructor(private readonly port: number) {}

  private socket: Bun.Socket<undefined> | null = null;
  private readonly reassembler = new RecordReassembler();
  private readonly waiters: ((record: Uint8Array) => void)[] = [];
  private readonly queued: Uint8Array[] = [];
  private xid = 0;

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
    this.socket = null;
  }

  private nextReply(): Promise<Uint8Array> {
    const queued = this.queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  buildCall(prog: number, vers: number, proc: number, args: XdrWriter, authFlavor = 1): Uint8Array {
    this.xid += 1;
    const writer = new XdrWriter();
    writer.uint32(this.xid).uint32(0).uint32(2).uint32(prog).uint32(vers).uint32(proc);
    if (authFlavor === 1) {
      const cred = new XdrWriter()
        .uint32(123)
        .string("testhost")
        .uint32(this.uid)
        .uint32(1000)
        .array([1000], (item, gid) => item.uint32(gid))
        .build();
      writer.uint32(1).opaqueVariable(cred);
    } else {
      writer.uint32(authFlavor).opaqueVariable(new Uint8Array(0));
    }
    writer.uint32(0).opaqueVariable(new Uint8Array(0)).raw(args.build());
    return writer.build();
  }

  async sendRaw(wire: Uint8Array): Promise<XdrReader> {
    this.socket?.write(wire);
    return new XdrReader(await this.nextReply());
  }

  async call(
    prog: number,
    vers: number,
    proc: number,
    args: XdrWriter,
    authFlavor = 1,
  ): Promise<{ reader: XdrReader; acceptStat: number }> {
    const reader = await this.sendRaw(encodeRecord(this.buildCall(prog, vers, proc, args, authFlavor)));
    reader.uint32();
    expect(reader.uint32()).toBe(1);
    expect(reader.uint32()).toBe(0);
    expect(reader.uint32()).toBe(0);
    reader.opaqueVariable();
    return { reader, acceptStat: reader.uint32() };
  }

  async nfs(proc: number, args: XdrWriter): Promise<XdrReader> {
    const { reader, acceptStat } = await this.call(100003, 3, proc, args);
    expect(acceptStat).toBe(0);
    return reader;
  }

  async mount(proc: number, args: XdrWriter): Promise<XdrReader> {
    const { reader, acceptStat } = await this.call(100005, 3, proc, args);
    expect(acceptStat).toBe(0);
    return reader;
  }
}

const handleArg = (handle: Uint8Array): XdrWriter => new XdrWriter().opaqueVariable(handle);

const readFattr = (reader: XdrReader): { type: number; mode: number; uid: number; gid: number; size: bigint; fileid: bigint } => {
  const type = reader.uint32();
  const mode = reader.uint32();
  reader.uint32();
  const uid = reader.uint32();
  const gid = reader.uint32();
  const size = reader.uint64();
  reader.uint64();
  reader.uint32();
  reader.uint32();
  reader.uint64();
  const fileid = reader.uint64();
  for (let index = 0; index < 6; index += 1) reader.uint32();
  return { type, mode, uid, gid, size, fileid };
};

const readPostOp = (reader: XdrReader): { type: number; mode: number; uid: number; gid: number; size: bigint; fileid: bigint } | null =>
  reader.bool() ? readFattr(reader) : null;

const lookup = async (client: NfsClient, dir: Uint8Array, name: string): Promise<{ status: number; handle: Uint8Array }> => {
  const reader = await client.nfs(3, new XdrWriter().opaqueVariable(dir).string(name));
  const status = reader.uint32();
  if (status !== 0) return { status, handle: new Uint8Array(0) };
  const handle = reader.opaqueVariable();
  readPostOp(reader);
  readPostOp(reader);
  return { status, handle };
};

const readFile = async (
  client: NfsClient,
  handle: Uint8Array,
  offset = 0n,
  count = 1048576,
): Promise<{ status: number; data: Uint8Array; eof: boolean }> => {
  const reader = await client.nfs(6, new XdrWriter().opaqueVariable(handle).uint64(offset).uint32(count));
  const status = reader.uint32();
  readPostOp(reader);
  if (status !== 0) return { status, data: new Uint8Array(0), eof: false };
  reader.uint32();
  const eof = reader.bool();
  return { status, data: reader.opaqueVariable(), eof };
};

const makeInvoker = (): FakeInvoker =>
  new FakeInvoker()
    .on("bundle.schema", () => bundleSchema())
    .on("log.snapshot", () => ({
      entries: [row("acct_1", "Ada"), row("acct_2", "Ben"), row("acct_9", "Gone", 5000), policyRow()],
      snapshot_commit_seq: 10,
      bundle_sha: "a".repeat(64),
      has_more: false,
      next_cursor: null,
    }))
    .on("log.tail", () => ({ entries: [], high_water_commit_seq: 11 }))
    .on("query", () => [{ id: "acct_1", name: "Ada", secret_key: "shh" }]);

async function withNfs(
  run: (client: NfsClient, rootHandle: Uint8Array, server: FsNfsServer) => Promise<void>,
  options: NfsServerOptions = {},
): Promise<void> {
  const invoker = makeInvoker();
  const index = new FsStateIndex(invoker, { scope_key: "tenant_a" });
  await index.bootstrap();
  const server = new FsNfsServer(index, { port: 0, start_time_ms: 1700000000000, invoker, ...options });
  const client = new NfsClient(server.start().port);
  await client.connect();
  try {
    await run(client, server.namespace.handleForPath("/"), server);
  } finally {
    client.close();
    server.stop();
  }
}

describe("nfs mount and lookup", () => {
  test("mount mnt export and root getattr", async () => {
    await withNfs(async (client, _rootHandle, _server) => {
      const mnt = await client.mount(1, new XdrWriter().string(_server.mount_path));
      expect(mnt.uint32()).toBe(0);
      const rootHandle = mnt.opaqueVariable();
      expect(rootHandle.length).toBeGreaterThan(0);
      expect(mnt.array((item) => item.uint32())).toEqual([1]);
      const badMount = await client.mount(1, new XdrWriter().string("/"));
      expect(badMount.uint32()).toBe(2);
      const exp = await client.mount(5, new XdrWriter());
      expect(exp.bool()).toBe(false);
      const dump = await client.mount(2, new XdrWriter());
      expect(dump.bool()).toBe(false);
      const getattr = await client.nfs(1, handleArg(rootHandle));
      expect(getattr.uint32()).toBe(0);
      const attr = readFattr(getattr);
      expect(attr.type).toBe(2);
      expect(attr.mode).toBe(0o555);
    });
  });

  test("lookup chain, dot entries, noent, notdir, name validation", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const buyer = await lookup(client, rootHandle, "buyer");
      expect(buyer.status).toBe(0);
      const file = await lookup(client, buyer.handle, "acct_1.json");
      expect(file.status).toBe(0);
      expect((await lookup(client, buyer.handle, "acct_9.json")).status).toBe(2);
      expect((await lookup(client, buyer.handle, "missing.json")).status).toBe(2);
      const dotdot = await lookup(client, buyer.handle, "..");
      expect(dotdot.status).toBe(0);
      expect([...dotdot.handle]).toEqual([...rootHandle]);
      expect((await lookup(client, file.handle, "child")).status).toBe(20);
      expect((await lookup(client, rootHandle, "a/b")).status).toBe(22);
      expect((await lookup(client, rootHandle, "x".repeat(256))).status).toBe(63);
      const policy = await lookup(client, rootHandle, "policy");
      const singleton = await lookup(client, policy.handle, "_singleton.yaml");
      expect(singleton.status).toBe(0);
      const content = await readFile(client, singleton.handle);
      expect(new TextDecoder().decode(content.data)).toContain("limit: 5");
    });
  });
});

describe("nfs read plane", () => {
  test("read exact bytes, offset, eof, isdir, access bits", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const buyer = await lookup(client, rootHandle, "buyer");
      const file = await lookup(client, buyer.handle, "acct_1.json");
      const full = await readFile(client, file.handle);
      expect(full.status).toBe(0);
      expect(full.eof).toBe(true);
      expect(new TextDecoder().decode(full.data)).toBe('{"id":"acct_1","name":"Ada"}\n');
      const tail = await readFile(client, file.handle, 15n, 5);
      expect(new TextDecoder().decode(tail.data)).toBe('"name');
      expect(tail.eof).toBe(false);
      const beyond = await readFile(client, file.handle, 10000n);
      expect(beyond.data.length).toBe(0);
      expect(beyond.eof).toBe(true);
      expect((await readFile(client, buyer.handle)).status).toBe(21);
      const access = await client.nfs(4, new XdrWriter().opaqueVariable(file.handle).uint32(0x3f));
      expect(access.uint32()).toBe(0);
      readPostOp(access);
      expect(access.uint32()).toBe(0x01);
      const dirAccess = await client.nfs(4, new XdrWriter().opaqueVariable(buyer.handle).uint32(0x3f));
      expect(dirAccess.uint32()).toBe(0);
      readPostOp(dirAccess);
      expect(dirAccess.uint32()).toBe(0x03);
    });
  });

  test("all jsonl toon and view contents strip secrets", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const buyer = await lookup(client, rootHandle, "buyer");
      const jsonl = await lookup(client, buyer.handle, "_all.jsonl");
      const jsonlText = new TextDecoder().decode((await readFile(client, jsonl.handle)).data);
      expect(jsonlText).toBe('{"id":"acct_1","name":"Ada"}\n{"id":"acct_2","name":"Ben"}\n');
      const toon = await lookup(client, buyer.handle, "_all.toon");
      const toonText = new TextDecoder().decode((await readFile(client, toon.handle)).data);
      expect(toonText.startsWith("#!toon/1\n")).toBe(true);
      expect(toonText).toContain("acct_1,Ada");
      expect(toonText).not.toContain("shh");
      const view = await lookup(client, rootHandle, "buyer_queue.toon");
      const viewText = new TextDecoder().decode((await readFile(client, view.handle)).data);
      expect(viewText).toContain("id,name");
      expect(viewText).toContain("acct_1,Ada");
      expect(viewText).not.toContain("secret_key");
    });
  });

  test("readdirplus pagination drains without dup or omission", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const names: string[] = [];
      let cookie = 0n;
      let verifier: Uint8Array = new Uint8Array(8);
      for (let page = 0; page < 20; page += 1) {
        const reader = await client.nfs(
          17,
          new XdrWriter().opaqueVariable(rootHandle).uint64(cookie).opaqueFixed(verifier).uint32(4096).uint32(700),
        );
        expect(reader.uint32()).toBe(0);
        readPostOp(reader);
        verifier = reader.opaqueFixed(8);
        while (reader.bool()) {
          reader.uint64();
          names.push(reader.string());
          cookie = reader.uint64();
          readPostOp(reader);
          expect(reader.bool()).toBe(true);
          reader.opaqueVariable();
        }
        if (reader.bool()) break;
      }
      expect(names).toEqual([".", "..", ".last_error", "buyer", "buyer_queue.toon", "policy"]);
      const buyer = await lookup(client, rootHandle, "buyer");
      const plain = await client.nfs(
        16,
        new XdrWriter().opaqueVariable(buyer.handle).uint64(0n).opaqueFixed(new Uint8Array(8)).uint32(8192).uint32(8192),
      );
      expect(plain.uint32()).toBe(0);
      readPostOp(plain);
      plain.opaqueFixed(8);
      const plainNames: string[] = [];
      while (plain.bool()) {
        plain.uint64();
        plainNames.push(plain.string());
        plain.uint64();
      }
      expect(plain.bool()).toBe(true);
      expect(plainNames).toEqual([".", "..", "_all.jsonl", "_all.toon", "acct_1.json", "acct_2.json"]);
    });
  });

  test("fsinfo fsstat pathconf shapes", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const info = await client.nfs(19, handleArg(rootHandle));
      expect(info.uint32()).toBe(0);
      readPostOp(info);
      expect(info.uint32()).toBe(1048576);
      expect(info.uint32()).toBe(1048576);
      expect(info.uint32()).toBe(4096);
      expect(info.uint32()).toBe(0);
      expect(info.uint32()).toBe(0);
      expect(info.uint32()).toBe(0);
      expect(info.uint64()).toBe(0x7fffffffffffffffn);
      info.uint32();
      info.uint32();
      expect(info.uint32()).toBe(0x0008);
      const stat = await client.nfs(18, handleArg(rootHandle));
      expect(stat.uint32()).toBe(0);
      readPostOp(stat);
      stat.uint64();
      expect(stat.uint64()).toBe(0n);
      expect(stat.uint64()).toBe(0n);
      expect(stat.uint64()).toBeGreaterThan(0n);
      const pathconf = await client.nfs(20, handleArg(rootHandle));
      expect(pathconf.uint32()).toBe(0);
      readPostOp(pathconf);
      expect(pathconf.uint32()).toBe(1);
      expect(pathconf.uint32()).toBe(255);
      expect(pathconf.bool()).toBe(true);
      expect(pathconf.bool()).toBe(true);
      expect(pathconf.bool()).toBe(false);
      expect(pathconf.bool()).toBe(true);
    });
  });

  test("last_error set clear read", async () => {
    await withNfs(async (client, rootHandle, server) => {
      const node = await lookup(client, rootHandle, ".last_error");
      expect(new TextDecoder().decode((await readFile(client, node.handle)).data)).toBe("{}\n");
      server.namespace.setLastError({
        code: "E_STALE_FENCE",
        exit_code: 4,
        path: "/buyer/acct_1.json",
        remedy: "re-read",
        next_command: "cat acct_1.json",
      });
      const text = new TextDecoder().decode((await readFile(client, node.handle)).data);
      expect(text).toContain('"code":"E_STALE_FENCE"');
      expect(text).toContain('"exit_code":4');
      expect(text).toContain('"seq":1');
      expect(server.namespace.last_error?.seq).toBe(1);
      server.namespace.clearLastError();
      expect(new TextDecoder().decode((await readFile(client, node.handle)).data)).toBe("{}\n");
      server.namespace.setLastError({
        code: "E_IO_UPSTREAM",
        exit_code: 5,
        path: "/buyer/acct_2.json",
        remedy: "retry",
        next_command: "cat acct_2.json",
      });
      expect(server.namespace.last_error?.seq).toBe(2);
      expect(new TextDecoder().decode((await readFile(client, node.handle)).data)).toContain('"seq":2');
    });
  });
});

describe("nfs errors and rpc layer", () => {
  test("mutating procs rofs, readlink inval", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const buyer = await lookup(client, rootHandle, "buyer");
      const file = await lookup(client, buyer.handle, "acct_1.json");
      const cases: { proc: number; args: XdrWriter }[] = [
        { proc: 2, args: new XdrWriter().opaqueVariable(file.handle).uint32(0) },
        {
          proc: 7,
          args: new XdrWriter()
            .opaqueVariable(file.handle)
            .uint64(0n)
            .uint32(1)
            .uint32(0)
            .opaqueVariable(new Uint8Array([65])),
        },
        { proc: 8, args: new XdrWriter().opaqueVariable(buyer.handle).string("new.json").uint32(0) },
        { proc: 9, args: new XdrWriter().opaqueVariable(rootHandle).string("newdir") },
        { proc: 12, args: new XdrWriter().opaqueVariable(buyer.handle).string("acct_1.json") },
        {
          proc: 14,
          args: new XdrWriter().opaqueVariable(buyer.handle).string("acct_1.json").opaqueVariable(buyer.handle).string("acct_3.json"),
        },
        { proc: 21, args: new XdrWriter().opaqueVariable(file.handle).uint64(0n).uint32(0) },
      ];
      for (const { proc, args } of cases) {
        const reader = await client.nfs(proc, args);
        expect(reader.uint32()).toBe(30);
      }
      const readlink = await client.nfs(5, handleArg(file.handle));
      expect(readlink.uint32()).toBe(22);
    });
  });

  test("stale and tampered handles", async () => {
    await withNfs(async (client, rootHandle, server) => {
      const tampered = rootHandle.slice();
      tampered[tampered.length - 5] = (tampered[tampered.length - 5] ?? 0) ^ 0xff;
      const reader = await client.nfs(1, handleArg(tampered));
      expect(reader.uint32()).toBe(70);
      const ghost = server.namespace.handleForPath("/buyer/ghost.json");
      const ghostReader = await client.nfs(1, handleArg(ghost));
      expect(ghostReader.uint32()).toBe(70);
    });
  });

  test("unknown program version proc and bad auth flavor", async () => {
    await withNfs(async (client, _rootHandle, _server) => {
      expect((await client.call(999999, 1, 0, new XdrWriter())).acceptStat).toBe(1);
      const mismatch = await client.call(100003, 4, 0, new XdrWriter());
      expect(mismatch.acceptStat).toBe(2);
      expect(mismatch.reader.uint32()).toBe(3);
      expect(mismatch.reader.uint32()).toBe(3);
      expect((await client.call(100003, 3, 99, new XdrWriter())).acceptStat).toBe(3);
      const unix = await client.call(100003, 3, 0, new XdrWriter(), 1);
      expect(unix.acceptStat).toBe(0);
      const denied = await client.sendRaw(encodeRecord(client.buildCall(100003, 3, 0, new XdrWriter(), 6)));
      denied.uint32();
      expect(denied.uint32()).toBe(1);
      expect(denied.uint32()).toBe(1);
      expect(denied.uint32()).toBe(1);
    });
  });

  test("multi-fragment, pipelined, malformed then valid", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const fragmented = await client.sendRaw(encodeRecord(client.buildCall(100003, 3, 1, handleArg(rootHandle)), 7));
      fragmented.uint32();
      expect(fragmented.uint32()).toBe(1);
      fragmented.uint32();
      fragmented.uint32();
      fragmented.opaqueVariable();
      expect(fragmented.uint32()).toBe(0);
      expect(fragmented.uint32()).toBe(0);
      const first = encodeRecord(client.buildCall(100003, 3, 0, new XdrWriter()));
      const second = encodeRecord(client.buildCall(100005, 3, 0, new XdrWriter()));
      const pipelined = new Uint8Array(first.length + second.length);
      pipelined.set(first, 0);
      pipelined.set(second, first.length);
      const replyOne = await client.sendRaw(pipelined);
      replyOne.uint32();
      expect(replyOne.uint32()).toBe(1);
      const replyTwo = await client.sendRaw(new Uint8Array(0));
      replyTwo.uint32();
      expect(replyTwo.uint32()).toBe(1);
      const garbage = await client.sendRaw(encodeRecord(new Uint8Array([0, 0, 0, 9, 0, 0, 0, 0])));
      garbage.uint32();
      expect(garbage.uint32()).toBe(1);
      const stillAlive = await client.nfs(1, handleArg(rootHandle));
      expect(stillAlive.uint32()).toBe(0);
    });
  });
});

describe("nfs owner ids and readdir stat count", () => {
  test("fattr uid gid default to process ids and honor server options", async () => {
    await withNfs(async (client, rootHandle, _server) => {
      const getattr = await client.nfs(1, handleArg(rootHandle));
      expect(getattr.uint32()).toBe(0);
      const attr = readFattr(getattr);
      if (typeof process.getuid === "function") expect(attr.uid).toBe(process.getuid());
      if (typeof process.getgid === "function") expect(attr.gid).toBe(process.getgid());
    });
    await withNfs(
      async (client, rootHandle, _server) => {
        const getattr = await client.nfs(1, handleArg(rootHandle));
        expect(getattr.uint32()).toBe(0);
        const attr = readFattr(getattr);
        expect(attr.uid).toBe(1234);
        expect(attr.gid).toBe(5678);
      },
      { owner_uid: 1234, owner_gid: 5678, allowed_uids: [processUid] },
    );
  });

  test("readdir and readdirplus stat each entry once", async () => {
    await withNfs(async (client, rootHandle, server) => {
      let statCalls = 0;
      const original = server.namespace.statLenient.bind(server.namespace);
      server.namespace.statLenient = async (node) => {
        statCalls += 1;
        return original(node);
      };
      const plus = await client.nfs(
        17,
        new XdrWriter().opaqueVariable(rootHandle).uint64(0n).opaqueFixed(new Uint8Array(8)).uint32(65536).uint32(65536),
      );
      expect(plus.uint32()).toBe(0);
      expect(statCalls).toBe(7);
      statCalls = 0;
      const plain = await client.nfs(
        16,
        new XdrWriter().opaqueVariable(rootHandle).uint64(0n).opaqueFixed(new Uint8Array(8)).uint32(65536).uint32(65536),
      );
      expect(plain.uint32()).toBe(0);
      expect(statCalls).toBe(7);
    });
  });

  test("write offset beyond buffer cap rejects fbig before offset conversion", async () => {
    await withNfs(
      async (client, rootHandle, server) => {
        const policy = await lookup(client, rootHandle, "policy");
        const file = await lookup(client, policy.handle, "_singleton.yaml");
        const writeAt = async (offset: bigint): Promise<number> => {
          const reader = await client.nfs(
            7,
            new XdrWriter()
              .opaqueVariable(file.handle)
              .uint64(offset)
              .uint32(1)
              .uint32(0)
              .opaqueVariable(new Uint8Array([65])),
          );
          return reader.uint32();
        };
        expect(await writeAt(65n)).toBe(27);
        expect(await writeAt(9223372036854775807n)).toBe(27);
        expect(server.namespace.last_error?.code).toBe("E_TOO_LARGE");
        expect(await writeAt(64n)).toBe(27);
      },
      { mounts: { policy: { mode: "rw" } }, write_plane: { max_buffer_bytes: 64 } },
    );
  });
});

describe("fs cli", () => {
  test("cli boots from config, prints mount commands for bound port, stops on shutdown signal", async () => {
    let stdout = "";
    let stderr = "";
    const shutdownRef: { current: (() => Promise<void>) | null } = { current: null };
    const running = runFsCli(["--config", "fs.json", "--mountpoint", "/mnt/capcli"], {
      env: { CAPCLI_FS_PERMIT: "permit-token" },
      platform: "linux",
      read_config_text: () => '{"endpoint":"/state/public/capcli.sock","port":0,"scope_key":"tenant_a"}',
      create_invoker: () => makeInvoker(),
      write_stdout: (text) => {
        stdout += text;
      },
      write_stderr: (text) => {
        stderr += text;
      },
      register_shutdown: (onSignal) => {
        shutdownRef.current = onSignal;
        return () => {};
      },
    });
    for (let attempt = 0; attempt < 200 && shutdownRef.current === null; attempt += 1) await Bun.sleep(5);
    expect(stderr).toBe("");
    const match = /capcli-ext-fs listening on 127\.0\.0\.1:(\d+)/.exec(stdout);
    expect(match).not.toBeNull();
    const port = match?.[1] ?? "";
    expect(Number(port)).toBeGreaterThan(0);
    expect(stdout).toContain(`mount -t nfs -o vers=3,proto=tcp,port=${port},mountport=${port},ro,actimeo=0,noac,nolock 127.0.0.1:/`);
    expect(stdout).toMatch(/127\.0\.0\.1:\/[A-Za-z0-9_-]{32,} \/mnt\/capcli/);
    expect(stdout).not.toContain("mount_nfs");
    if (shutdownRef.current === null) throw new Error("shutdown hook was not registered");
    await shutdownRef.current();
    expect(await running).toBe(0);
  });

  test("cli prints the mount command for the host platform only", async () => {
    const boot = async (platform: string): Promise<string> => {
      let stdout = "";
      const shutdownRef: { current: (() => Promise<void>) | null } = { current: null };
      const running = runFsCli(["--config", "fs.json"], {
        env: { CAPCLI_FS_PERMIT: "permit-token", CAPCLI_FS_ENDPOINT: "/state/public/capcli.sock" },
        read_config_text: () => '{"scope_key":"tenant_a"}',
        platform,
        create_invoker: () => makeInvoker(),
        write_stdout: (text) => {
          stdout += text;
        },
        write_stderr: () => {},
        register_shutdown: (onSignal) => {
          shutdownRef.current = onSignal;
          return () => {};
        },
      });
      for (let attempt = 0; attempt < 200 && shutdownRef.current === null; attempt += 1) await Bun.sleep(5);
      if (shutdownRef.current === null) throw new Error("shutdown hook was not registered");
      await shutdownRef.current();
      expect(await running).toBe(0);
      return stdout;
    };
    const darwin = await boot("darwin");
    expect(darwin).toContain("mount_nfs -o vers=3,proto=tcp,port=");
    expect(darwin).not.toContain("mount -t nfs");
    const win32 = await boot("win32");
    expect(win32).toContain("listening on 127.0.0.1:");
    expect(win32).toContain("no kernel NFS mount command for platform win32");
    expect(win32).not.toContain("mount -t nfs");
    expect(win32).not.toContain("mount_nfs");
  });

  test("cli failure prints no mount command and exits nonzero", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runFsCli(["--config", "fs.json"], {
      env: { CAPCLI_FS_ENDPOINT: "/nonexistent/capcli.sock", CAPCLI_FS_PERMIT: "permit-token" },
      read_config_text: () => '{"scope_key":"tenant_a"}',
      create_invoker: () => ({
        invoke: async () => {
          throw new FsDiagError("E_IO_UPSTREAM", "rpc endpoint unreachable", { exit_code: 5 });
        },
      }),
      write_stdout: (text) => {
        stdout += text;
      },
      write_stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(5);
    expect(stdout).toBe("");
    expect(stderr).toContain("E_IO_UPSTREAM");
    let badStdout = "";
    let badStderr = "";
    const badCode = await runFsCli(["--config", "fs.json"], {
      env: {},
      read_config_text: () => '{"endpoint":"/state/public/capcli.sock","bogus":true}',
      write_stdout: (text) => {
        badStdout += text;
      },
      write_stderr: (text) => {
        badStderr += text;
      },
    });
    expect(badCode).toBe(1);
    expect(badStdout).toBe("");
    expect(badStderr).toContain('unknown config key "bogus"');
  });

  test("cli max_taint untrusted rejects fail-closed clean_only", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runFsCli(["--config", "fs.json"], {
      env: { CAPCLI_FS_PERMIT: "permit-token" },
      read_config_text: () => '{"endpoint":"/state/public/capcli.sock","scope_key":"tenant_a","max_taint":"untrusted"}',
      create_invoker: () => makeInvoker(),
      write_stdout: (text) => {
        stdout += text;
      },
      write_stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("clean_only");
  });

  test("cli bin entrypoint serves help and fails cleanly on unreachable rpc", async () => {
    const cliPath = join(import.meta.dir, "..", "src", "cli.wire.ts");
    const help = Bun.spawnSync([process.execPath, "run", cliPath, "--help"]);
    expect(help.exitCode).toBe(0);
    expect(new TextDecoder().decode(help.stdout)).toContain("usage: capcli-ext-fs");
    const unreachable = Bun.spawnSync([process.execPath, "run", cliPath], {
      env: { ...process.env, CAPCLI_FS_PERMIT: "permit-token", CAPCLI_FS_ENDPOINT: "/nonexistent/capcli.sock" },
    });
    expect(unreachable.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(unreachable.stdout)).not.toContain("mount -t nfs");
    expect(new TextDecoder().decode(unreachable.stderr)).toContain("capcli-ext-fs:");
  });
});

describe("trust boundary", () => {
  test("AUTH_NULL and foreign uid are denied, token mount path is required", async () => {
    await withNfs(async (client, rootHandle, server) => {
      const nullAuth = await client.sendRaw(encodeRecord(client.buildCall(100003, 3, 1, handleArg(rootHandle), 0)));
      nullAuth.uint32();
      expect(nullAuth.uint32()).toBe(1);
      expect(nullAuth.uint32()).toBe(1);
      expect(nullAuth.uint32()).toBe(1);
      client.uid = processUid + 4242;
      const foreign = await client.sendRaw(encodeRecord(client.buildCall(100003, 3, 1, handleArg(rootHandle), 1)));
      foreign.uint32();
      expect(foreign.uint32()).toBe(1);
      expect(foreign.uint32()).toBe(1);
      client.uid = processUid;
      const wrongToken = await client.mount(1, new XdrWriter().string("/wrong-token-wrong-token-wrong-token"));
      expect(wrongToken.uint32()).toBe(2);
      const rightToken = await client.mount(1, new XdrWriter().string(server.mount_path));
      expect(rightToken.uint32()).toBe(0);
    });
  });

  test("forged and foreign-server handles are stale", async () => {
    await withNfs(async (client, rootHandle, server) => {
      const forged = rootHandle.slice();
      forged[forged.length - 1] = (forged[forged.length - 1] ?? 0) ^ 0xff;
      const forgedReader = await client.nfs(1, handleArg(forged));
      expect(forgedReader.uint32()).toBe(70);
      const buyer = await lookup(client, rootHandle, "buyer");
      const guessed = server.namespace.handleForPath("/buyer/acct_1.json");
      const tamperedPath = guessed.slice();
      tamperedPath[9] = (tamperedPath[9] ?? 0) ^ 0x01;
      const tamperedReader = await client.nfs(1, handleArg(tamperedPath));
      expect(tamperedReader.uint32()).toBe(70);
      expect(buyer.status).toBe(0);
    });
  });
});
