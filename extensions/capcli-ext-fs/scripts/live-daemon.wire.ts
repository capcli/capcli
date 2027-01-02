import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DiagCode, isJcsObject, parseJcs } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import { makeSocketSafeTempDir } from "@capcli/runtime";
import { FsDiagError } from "../src/errno.core.js";
import { FsStateIndex } from "../src/index-state.wire.js";
import type { MountConfig } from "../src/mount-config.core.js";
import { FsNfsServer } from "../src/nfs-server.wire.js";
import { createRpcInvoker } from "../src/rpc-client.wire.js";
import type { RpcInvoker, RpcVerb } from "../src/transport.core.js";
import { RecordReassembler, XdrReader, XdrWriter, encodeRecord } from "../src/xdr.wire.js";

if (process.env["CAPCLI_EXT_FS_LIVE"] !== "1" && !process.argv.includes("--live")) {
  process.stdout.write(
    "live-daemon e2e SKIPPED: run bun run e2e:live (or set CAPCLI_EXT_FS_LIVE=1 and CAPCLI_BIN) against a real capcli daemon\n",
  );
  process.exit(0);
}

const bin = process.env["CAPCLI_BIN"] ?? resolve(import.meta.dir, "../../../dist", process.platform === "win32" ? "capcli.exe" : "capcli");
const binCmd = (args: string[]): string[] =>
  process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin) ? ["cmd.exe", "/d", "/s", "/c", bin, ...args] : [bin, ...args];
if (!existsSync(bin)) {
  process.stderr.write(`live-daemon e2e FAILED: capcli binary not found at ${bin}; build capcli first (bun run compile)\n`);
  process.exit(1);
}

const results: string[] = [];
let failures = 0;
const check = (name: string, condition: boolean, detail = ""): void => {
  results.push(`${condition ? "PASS" : "FAIL"} ${name}${detail.length > 0 ? ` (${detail})` : ""}`);
  if (!condition) failures += 1;
};

const liveError = (message: string): FsDiagError => new FsDiagError(DiagCode.E_IO_UPSTREAM, message);

const mustObject = (value: unknown, label: string): JcsObject => {
  if (!isJcsObject(value)) throw liveError(`${label} is not a JSON object`);
  return value;
};

const pickWorkDir = (): string => makeSocketSafeTempDir("capcli-ext-fs-live-", "capfs-");
const work = pickWorkDir();
const stateDir = join(work, ".capcli");
const sock = join(stateDir, "public", "capcli.sock");
let daemon: Bun.Subprocess | null = null;

const run = (args: string[], permit?: string): { rc: number; stdout: string; stderr: string } => {
  const proc = Bun.spawnSync(binCmd(args), {
    cwd: work,
    env: { ...process.env, CAPCLI_STATE_DIR: stateDir, ...(permit !== undefined ? { CAPCLI_PERMIT: permit } : {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { rc: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
};
const runJson = (args: string[], permit?: string): JcsObject => {
  const result = run([...args, "--format", "json"], permit);
  if (result.rc !== 0) throw liveError(`${args.join(" ")} rc=${result.rc} stdout=${result.stdout} stderr=${result.stderr}`);
  return mustObject(parseJcs(result.stdout), args.join(" "));
};
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function startDaemon(root: string): Promise<void> {
  const log = Bun.file(join(work, "daemon.log"));
  daemon = Bun.spawn(binCmd(["up", "--env", "sim"]), {
    cwd: work,
    env: { ...process.env, CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: root },
    stdout: log,
    stderr: log,
  });
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const status = run(["status", "--format", "json"], root);
    if (status.rc === 0 && status.stdout.includes('"can_invoke_now":true')) return;
    await sleep(100);
  }
  throw liveError(`daemon did not become ready; log: ${readFileSync(join(work, "daemon.log"), "utf8")}`);
}

async function stopDaemon(root: string): Promise<void> {
  run(["down"], root);
  if (daemon !== null) {
    const exited = await Promise.race([daemon.exited.then(() => true), sleep(5000).then(() => false)]);
    if (!exited) {
      daemon.kill();
      await Promise.race([daemon.exited.then(() => true), sleep(5000).then(() => false)]);
    }
    daemon = null;
  }
  await sleep(300);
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
      .string("livehost")
      .uint32(uid)
      .uint32(1000)
      .array([1000], (item, gid) => item.uint32(gid))
      .build();
    writer.uint32(1).opaqueVariable(cred).uint32(0).opaqueVariable(new Uint8Array(0)).raw(args.build());
    this.socket?.write(encodeRecord(writer.build()));
    const queued = this.queued.shift();
    const record = queued ?? (await new Promise<Uint8Array>((done) => this.waiters.push(done)));
    const reader = new XdrReader(record);
    reader.uint32();
    reader.uint32();
    reader.uint32();
    reader.uint32();
    reader.opaqueVariable();
    const acceptStat = reader.uint32();
    if (acceptStat !== 0) throw liveError(`rpc accept stat ${acceptStat} proc ${proc}`);
    return reader;
  }
}

const skipFattr = (reader: XdrReader): void => {
  for (let index = 0; index < 5; index += 1) reader.uint32();
  reader.uint64();
  reader.uint64();
  reader.uint32();
  reader.uint32();
  reader.uint64();
  reader.uint64();
  for (let index = 0; index < 6; index += 1) reader.uint32();
};
const skipPostOp = (reader: XdrReader): void => {
  if (reader.bool()) skipFattr(reader);
};
const sattr = (size?: number): XdrWriter => {
  const writer = new XdrWriter();
  writer.bool(false).bool(false).bool(false);
  if (size === undefined) writer.bool(false);
  else writer.bool(true).uint64(BigInt(size));
  writer.uint32(0).uint32(0);
  return writer;
};

const NOTE_CELL = `import { cell, s } from "@capcli/sdk";
const noteState = s.object({ id: s.string(), title: s.string(), body: s.string(), api_key: s.string().secret() });
export const { manifest, handle, fixtures } = cell("note")
  .doc("Tenant note with secret api key")
  .summary("Tenant notes")
  .partitioned("id")
  .state(noteState)
  .rights([])
  .messages({
    create: { schema: noteState, require_clean: true },
    patch: { schema: s.object({ title: s.string().optional(), body: s.string().optional() }), require_clean: true },
    bridge_patch: { schema: s.object({ title: s.string().optional(), body: s.string().optional() }), require_clean: false },
    remove: { schema: s.object({}), require_clean: true },
  })
  .handlers({
    create: ({ payload, ctx }) => (payload.id !== ctx.partition_key ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })]),
    patch: ({ state, payload, ctx }) =>
      state ? [ctx.mutate({ ...state, title: payload.title ?? state.title, body: payload.body ?? state.body })] : [ctx.fail("note_missing")],
    bridge_patch: ({ state, payload, ctx }) =>
      state ? [ctx.mutate({ ...state, title: payload.title ?? state.title, body: payload.body ?? state.body })] : [ctx.fail("note_missing")],
    remove: ({ state, ctx }) => (state ? [ctx.delete()] : []),
  })
  .fixtures((f) => [
    f.turn({ name: "note_create", golden: false, state: null, message: "create", payload: { id: "n1", title: "T", body: "B", api_key: "k" }, expect_effects: [{ kind: "Mutate" }] }),
  ])
  .build();
`;
const AUDIT_CELL = `import { cell, s } from "@capcli/sdk";
const auditState = s.object({ id: s.string(), event: s.string() });
export const { manifest, handle, fixtures } = cell("audit_log")
  .doc("Read-only audit entries")
  .summary("Audit entries")
  .partitioned("id")
  .state(auditState)
  .rights([])
  .messages({ record: { schema: auditState, require_clean: true } })
  .handlers({
    record: ({ payload, ctx }) => (payload.id !== ctx.partition_key ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })]),
  })
  .fixtures((f) => [
    f.turn({ name: "audit_record", golden: false, state: null, message: "record", payload: { id: "a1", event: "boot" }, expect_effects: [{ kind: "Mutate" }] }),
  ])
  .build();
`;
const SETTINGS_CELL = `import { cell, int, s } from "@capcli/sdk";
const settingsState = s.object({ id: s.string(), label: s.string(), limit: s.int() });
export const { manifest, handle, fixtures } = cell("settings")
  .doc("Operator settings")
  .summary("Settings")
  .partitioned("id")
  .state(settingsState)
  .rights([])
  .messages({
    configure: { schema: settingsState, require_clean: true },
    remove: { schema: s.object({}), require_clean: true },
  })
  .handlers({
    configure: ({ payload, ctx }) => (payload.id !== ctx.partition_key ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })]),
    remove: ({ state, ctx }) => (state ? [ctx.delete()] : []),
  })
  .fixtures((f) => [
    f.turn({ name: "settings_configure", golden: false, state: null, message: "configure", payload: { id: "cfg1", label: "Main", limit: int(5) }, expect_effects: [{ kind: "Mutate" }] }),
  ])
  .build();
`;
const NOTE_VIEW = `-- @cell note
-- @key id
SELECT
  partition_key AS id,
  json_extract(json_state, '$.title') AS title,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'note'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY id ASC
LIMIT :limit;
`;
const MANIFEST = JSON.stringify({
  capcli_version: "1.0.0",
  limits: {
    timeout_ms: 10000,
    lease_ttl_ms: 30000,
    max_attempts: 3,
    max_prefetch_bytes: 1048576,
    max_call_egress_bytes: 5242880,
    max_indexes: 8,
    max_webhook_payload_bytes: 1048576,
    dedup_ttl_ms: 604800000,
    max_pending_applies: 3,
    max_journal_hot_days: 30,
  },
  blobs: { max_upload_bytes: 10485760, allowed_mime: ["application/pdf", "application/json"], strict_blob_isolation: true },
});
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ESNext",
    module: "ESNext",
    moduleResolution: "bundler",
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    skipLibCheck: true,
    paths: {
      "@capcli/protocol": ["./.capcli/worktree/protocol/index.ts", "./.capcli/public/protocol/index.ts"],
      "@capcli/sdk": ["./.capcli/worktree/sdk/index.ts", "./.capcli/public/sdk/index.ts"],
    },
  },
  include: ["cells/**/*.ts", "contracts.d.ts"],
});

interface LiveTokens {
  readonly root: string;
  readonly fsToken: string;
  readonly noJournalToken: string;
  readonly otherToken: string;
  readonly untrustedToken: string;
}

interface LiveCtx extends LiveTokens {
  readonly emits: JcsObject[];
  readonly invoker: RpcInvoker;
  readonly mounts: MountConfig;
  readonly index: FsStateIndex;
  readonly noJournalInvoker: RpcInvoker;
}

interface NfsHelpers {
  readonly rootHandle: Uint8Array;
  readonly lookup: (dir: Uint8Array, name: string) => Promise<{ status: number; handle: Uint8Array }>;
  readonly read: (handle: Uint8Array) => Promise<{ status: number; text: string }>;
  readonly readdir: (dir: Uint8Array) => Promise<string[]>;
  readonly createFile: (dir: Uint8Array, name: string) => Promise<{ status: number; handle: Uint8Array }>;
  readonly writeFile: (handle: Uint8Array, text: string, stableHow?: number) => Promise<number>;
  readonly writeReply: (handle: Uint8Array, text: string, stableHow: number) => Promise<{ status: number; stable: number }>;
  readonly rename: (fromDir: Uint8Array, from: string, toDir: Uint8Array, to: string) => Promise<number>;
  readonly remove: (dir: Uint8Array, name: string) => Promise<number>;
  readonly commit: (handle: Uint8Array) => Promise<number>;
  readonly last_error: () => Promise<JcsObject>;
}

function setupWorkspace(): void {
  mkdirSync(join(work, "cells"), { recursive: true });
  mkdirSync(join(work, "views"), { recursive: true });
  writeFileSync(join(work, "cells", "note.ts"), NOTE_CELL);
  writeFileSync(join(work, "cells", "audit_log.ts"), AUDIT_CELL);
  writeFileSync(join(work, "cells", "settings.ts"), SETTINGS_CELL);
  writeFileSync(join(work, "views", "note_list.sql"), NOTE_VIEW);
  writeFileSync(join(work, "system.manifest"), MANIFEST);
  writeFileSync(join(work, "tsconfig.json"), TSCONFIG);
}

function initBundle(): LiveTokens {
  const init = run(["init", "--env", "sim"]);
  if (init.rc !== 0) throw liveError(`init rc=${init.rc} ${init.stdout} ${init.stderr}`);
  const root = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
  run(["init", "--refresh-surface"], root);
  const verify = runJson(["verify"], root);
  check("bundle verify", verify["ok"] === true, `bundle_sha256=${String(verify["bundle_sha256"]).slice(0, 12)}`);
  const applied = runJson(["apply", "--env", "sim", "--intent", "boot fs live bundle"], root);
  check("bundle apply", applied["outcome"] === "applied");
  const grant = (scope: string, rights: string, taint?: string): string =>
    String(
      runJson(
        [
          "permit",
          "grant",
          "--principal",
          "agent",
          "--scope-key",
          scope,
          "--turn-budget",
          "500",
          "--rights",
          rights,
          ...(taint !== undefined ? ["--taint", taint] : []),
        ],
        root,
      )["token"],
    );
  const fsToken = grant(
    "tenant_a",
    "view:journal,emit:note.create,emit:note.patch,emit:note.remove,emit:settings.configure,emit:settings.remove,view:note_list",
  );
  const otherToken = grant("tenant_b", "emit:note.create,emit:audit_log.record");
  const noJournalToken = grant("tenant_a", "emit:note.create");
  const untrustedToken = grant("tenant_a", "emit:note.create,emit:note.bridge_patch", "untrusted");
  return { root, fsToken, noJournalToken, otherToken, untrustedToken };
}

async function seedAndBootstrap(tokens: LiveTokens): Promise<LiveCtx> {
  await startDaemon(tokens.root);
  const seed = runJson(
    [
      "emit",
      "note:seed1.create",
      '{"id":"seed1","title":"Seed","body":"hello","api_key":"sk-secret-1"}',
      "--wait",
      "--intent",
      "seed note",
    ],
    tokens.fsToken,
  );
  check("seed tenant_a note", seed["wait_status"] === "settled", `commit_seq=${seed["commit_seq"]} epoch=${seed["state_epoch"]}`);
  runJson(
    [
      "emit",
      "note:other1.create",
      '{"id":"other1","title":"Other","body":"tenant b","api_key":"sk-secret-b"}',
      "--wait",
      "--intent",
      "seed other",
    ],
    tokens.otherToken,
  );
  runJson(
    ["emit", "audit_log:a2.record", '{"id":"a2","event":"tenant a"}', "--wait", "--intent", "seed audit", "--scope-key", "tenant_a"],
    tokens.root,
  );
  const emits: JcsObject[] = [];
  const realInvoker = createRpcInvoker({ endpoint: sock, permit_token: tokens.fsToken });
  const invoker: RpcInvoker = {
    invoke: async (verb: RpcVerb, payload: JcsObject): Promise<unknown> => {
      if (verb === "emit") emits.push(payload);
      return realInvoker.invoke(verb, payload);
    },
  };
  const mounts: MountConfig = {
    note: {
      mode: "rw",
      partial: true,
      create: (doc) => ["create", isJcsObject(doc) ? { ...doc, api_key: "fs-created-secret" } : { api_key: "fs-created-secret" }],
      update: (_prev, next) => {
        const payload: Record<string, string> = {};
        if (isJcsObject(next)) {
          const title = next["title"];
          const body = next["body"];
          if (typeof title === "string") payload["title"] = title;
          if (typeof body === "string") payload["body"] = body;
        }
        return ["patch", payload];
      },
      delete: () => ["remove", {}],
    },
    settings: { mode: "rw", format: "yaml", create: "configure", update: "configure", delete: "remove" },
  };
  const index = new FsStateIndex(invoker, { scope_key: "tenant_a" });
  await index.bootstrap();
  const schema = index.schema;
  check(
    "1 bundle.schema filtered",
    schema !== null &&
      Object.keys(schema.cells).sort().join(",") === "audit_log,note,settings" &&
      Object.keys(schema.views).join(",") === "note_list",
    `cells=${schema === null ? "null" : Object.keys(schema.cells).join(",")} views=${schema === null ? "null" : Object.keys(schema.views).join(",")}`,
  );
  const noJournalInvoker = createRpcInvoker({ endpoint: sock, permit_token: tokens.noJournalToken });
  const noJournalSchema = mustObject(await noJournalInvoker.invoke("bundle.schema", {}), "bundle.schema");
  const njCells = Object.keys(mustObject(noJournalSchema["cells"], "bundle.schema cells")).join(",");
  const njViews = Object.keys(mustObject(noJournalSchema["views"], "bundle.schema views")).join(",");
  check(
    "1 bundle.schema emit-only permit sees only note, no views",
    njCells === "note" && njViews === "",
    `cells=${njCells} views=${njViews}`,
  );
  return { ...tokens, emits, invoker, mounts, index, noJournalInvoker };
}

const handleResult = (reader: XdrReader, status: number, postHandleBool = false): { status: number; handle: Uint8Array } => {
  if (status !== 0) return { status, handle: new Uint8Array(0) };
  if (postHandleBool) reader.bool();
  const handle = reader.opaqueVariable();
  skipPostOp(reader);
  skipPostOp(reader);
  return { status, handle };
};

async function lookupHandle(client: Client, dir: Uint8Array, name: string): Promise<{ status: number; handle: Uint8Array }> {
  const reader = await client.nfs(3, new XdrWriter().opaqueVariable(dir).string(name));
  return handleResult(reader, reader.uint32());
}

function makeHelpers(client: Client, server: FsNfsServer): NfsHelpers {
  const rootHandle = server.namespace.handleForPath("/");
  const lookup = (dir: Uint8Array, name: string) => lookupHandle(client, dir, name);
  const read = async (handle: Uint8Array): Promise<{ status: number; text: string }> => {
    const reader = await client.nfs(6, new XdrWriter().opaqueVariable(handle).uint64(0n).uint32(1048576));
    const status = reader.uint32();
    skipPostOp(reader);
    if (status !== 0) return { status, text: "" };
    reader.uint32();
    reader.bool();
    return { status, text: new TextDecoder().decode(reader.opaqueVariable()) };
  };
  const readdir = async (dir: Uint8Array): Promise<string[]> => {
    const reader = await client.nfs(
      16,
      new XdrWriter().opaqueVariable(dir).uint64(0n).opaqueFixed(new Uint8Array(8)).uint32(65536).uint32(65536),
    );
    const status = reader.uint32();
    skipPostOp(reader);
    if (status !== 0) throw liveError(`readdir status ${status}`);
    reader.opaqueFixed(8);
    const names: string[] = [];
    while (reader.bool()) {
      reader.uint64();
      names.push(reader.string());
      reader.uint64();
    }
    return names;
  };
  const createFile = async (dir: Uint8Array, name: string): Promise<{ status: number; handle: Uint8Array }> => {
    const reader = await client.nfs(8, new XdrWriter().opaqueVariable(dir).string(name).uint32(0).raw(sattr(0).build()));
    return handleResult(reader, reader.uint32(), true);
  };
  const writeRaw = async (handle: Uint8Array, text: string, stableHow: number): Promise<XdrReader> => {
    const data = new TextEncoder().encode(text);
    return client.nfs(7, new XdrWriter().opaqueVariable(handle).uint64(0n).uint32(data.length).uint32(stableHow).opaqueVariable(data));
  };
  const writeFile = async (handle: Uint8Array, text: string, stableHow = 0): Promise<number> =>
    (await writeRaw(handle, text, stableHow)).uint32();
  const writeReply = async (handle: Uint8Array, text: string, stableHow: number): Promise<{ status: number; stable: number }> => {
    const reader = await writeRaw(handle, text, stableHow);
    const status = reader.uint32();
    if (reader.bool()) {
      reader.uint64();
      for (let index = 0; index < 4; index += 1) reader.uint32();
    }
    skipPostOp(reader);
    if (status !== 0) return { status, stable: -1 };
    reader.uint32();
    return { status, stable: reader.uint32() };
  };
  const rename = async (fromDir: Uint8Array, from: string, toDir: Uint8Array, to: string): Promise<number> => {
    const reader = await client.nfs(14, new XdrWriter().opaqueVariable(fromDir).string(from).opaqueVariable(toDir).string(to));
    return reader.uint32();
  };
  const remove = async (dir: Uint8Array, name: string): Promise<number> => {
    const reader = await client.nfs(12, new XdrWriter().opaqueVariable(dir).string(name));
    return reader.uint32();
  };
  const commit = async (handle: Uint8Array): Promise<number> => {
    const reader = await client.nfs(21, new XdrWriter().opaqueVariable(handle).uint64(0n).uint32(0));
    return reader.uint32();
  };
  const last_error = async (): Promise<JcsObject> => {
    const node = await lookup(server.namespace.handleForPath("/"), ".last_error");
    return mustObject(parseJcs((await read(node.handle)).text), ".last_error");
  };
  return { rootHandle, lookup, read, readdir, createFile, writeFile, writeReply, rename, remove, commit, last_error };
}

async function flowReadPlane(h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const listing = await h.readdir(noteDir);
  check(
    "1 cell dir listing",
    listing.includes("seed1.json") && listing.includes("_all.jsonl") && listing.includes("_all.toon"),
    listing.join(","),
  );
  check("7 tenant_b row invisible in listing", !listing.some((name) => name.includes("other1")));
  const seedFile = await h.lookup(noteDir, "seed1.json");
  const seedText = (await h.read(seedFile.handle)).text;
  check(
    "1 seeded row exact projected bytes, secret absent",
    seedText === '{"body":"hello","id":"seed1","title":"Seed"}\n',
    seedText.trim(),
  );
  const allJsonl = (await h.read((await h.lookup(noteDir, "_all.jsonl")).handle)).text;
  check(
    "1 _all.jsonl secret-free, tenant-scoped",
    allJsonl.includes('"seed1"') && !allJsonl.includes("sk-secret") && !allJsonl.includes("other1"),
  );
  const allToon = (await h.read((await h.lookup(noteDir, "_all.toon")).handle)).text;
  check("1 _all.toon", allToon.startsWith("#!toon/1") && allToon.includes("seed1") && !allToon.includes("sk-secret"));
  const viewText = (await h.read((await h.lookup(h.rootHandle, "note_list.toon")).handle)).text;
  check(
    "1 view .toon via real query",
    viewText.includes("seed1") && viewText.includes("Seed") && !viewText.includes("other1"),
    viewText.replaceAll("\n", " | "),
  );
}

async function flowCreateCommit(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const created = await h.createFile(noteDir, "new1.json");
  check("2 create new pk", created.status === 0);
  check("2 write unstable", (await h.writeFile(created.handle, '{"body":"fresh","id":"new1","title":"New"}\n')) === 0);
  check("2 commit flush", (await h.commit(created.handle)) === 0);
  const newRow = ctx.index.get("note", "new1");
  check(
    "2 epoch 1 after commit barrier",
    newRow?.state_epoch === 1,
    `epoch=${newRow?.state_epoch} commit_seq=${newRow?.commit_seq} cursor=${ctx.index.cursor}`,
  );
  check(
    "2 read back new doc",
    (await h.read((await h.lookup(noteDir, "new1.json")).handle)).text === '{"body":"fresh","id":"new1","title":"New"}\n',
  );
}

async function flowRename(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const seedAgain = await h.lookup(noteDir, "seed1.json");
  await h.read(seedAgain.handle);
  const temp = await h.createFile(noteDir, "sedLive123");
  await h.writeFile(temp.handle, '{"body":"hello v2","id":"seed1","title":"Seed v2"}\n');
  check("3 sed-i rename flush", (await h.rename(noteDir, "sedLive123", noteDir, "seed1.json")) === 0);
  check("3 epoch 2", ctx.index.get("note", "seed1")?.state_epoch === 2, `epoch=${ctx.index.get("note", "seed1")?.state_epoch}`);
  check(
    "3 read-your-writes immediate",
    (await h.read((await h.lookup(noteDir, "seed1.json")).handle)).text === '{"body":"hello v2","id":"seed1","title":"Seed v2"}\n',
  );
}

async function flowStale(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const staleBase = await h.lookup(noteDir, "seed1.json");
  await h.read(staleBase.handle);
  const bump = mustObject(
    await ctx.invoker.invoke("emit", {
      target: "note:seed1.patch",
      payload: { title: "Seed v3" },
      expected_epoch: 2,
      dedup_key: "live-stale-bump-1",
      intent: "fs:live-stale-bump",
    }),
    "emit",
  );
  check("4 direct emit bumps epoch behind index", bump["state_epoch"] === 3, `commit_seq=${bump["commit_seq"]}`);
  const staleTemp = await h.createFile(noteDir, "sedStale456");
  await h.writeFile(staleTemp.handle, '{"body":"stale write","id":"seed1","title":"Stale"}\n');
  const staleStatus = await h.rename(noteDir, "sedStale456", noteDir, "seed1.json");
  check("4 stale rename NFS STALE", staleStatus === 70, `status=${staleStatus}`);
  const staleError = await h.last_error();
  check(
    "4 .last_error E_STALE_FENCE expected/actual",
    staleError["code"] === "E_STALE_FENCE" &&
      String(staleError["remedy"]).includes("expected_epoch 2") &&
      String(staleError["remedy"]).includes("live epoch 3"),
    JSON.stringify(staleError),
  );
  await ctx.index.syncOnce();
  check("4 index converges to epoch 3, stale write absent", ctx.index.get("note", "seed1")?.state_epoch === 3);
  check(
    "4 read shows v3 not stale",
    (await h.read((await h.lookup(noteDir, "seed1.json")).handle)).text === '{"body":"hello v2","id":"seed1","title":"Seed v3"}\n',
  );
}

async function flowRemoveRecreate(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const removeBase = await h.lookup(noteDir, "seed1.json");
  await h.read(removeBase.handle);
  check("5 REMOVE", (await h.remove(noteDir, "seed1.json")) === 0);
  const tombstone = ctx.index.get("note", "seed1");
  check("5 tombstone epoch 4 retained", tombstone?.state_epoch === 4 && tombstone.deleted_at !== null, `epoch=${tombstone?.state_epoch}`);
  check("5 tombstone absent from namespace", (await h.lookup(noteDir, "seed1.json")).status === 2);
  const recreated = await h.createFile(noteDir, "seed1.json");
  check(
    "5 recreate FILE_SYNC flush",
    (await h.writeFile(recreated.handle, '{"body":"reborn","id":"seed1","title":"Seed reborn"}\n', 2)) === 0,
  );
  check(
    "5 recreate epoch 5 monotonic",
    ctx.index.get("note", "seed1")?.state_epoch === 5,
    `epoch=${ctx.index.get("note", "seed1")?.state_epoch}`,
  );
  check("5 success clears .last_error", JSON.stringify(await h.last_error()) === "{}");
}

async function flowDedupPermit(ctx: LiveCtx): Promise<void> {
  const createEmit = ctx.emits.find((emit) => emit["target"] === "note:new1.create");
  if (createEmit === undefined) throw liveError("recorded create emit missing");
  const replay = mustObject(await ctx.invoker.invoke("emit", createEmit), "emit replay");
  check("6 dedup replay deduplicated, no epoch bump", replay["deduplicated"] === true && ctx.index.get("note", "new1")?.state_epoch === 1);
  const noJournalIndex = new FsStateIndex(ctx.noJournalInvoker, { scope_key: "tenant_a" });
  let deniedCode = "";
  try {
    await noJournalIndex.bootstrap();
  } catch (error) {
    deniedCode = error instanceof FsDiagError ? error.code : "";
  }
  check("7 permit without view:journal bootstrap rejects", deniedCode === "E_PERMISSION_DENIED", deniedCode);
  check("7 tenant_b row absent from index", ctx.index.get("note", "other1") === undefined);
}

async function flowMalformed(ctx: LiveCtx, h: NfsHelpers, client: Client, noteDir: Uint8Array): Promise<void> {
  const bad = await h.createFile(noteDir, "bad1.json");
  const held = await h.writeReply(bad.handle, "{not json", 2);
  check(
    "8 malformed FILE_SYNC held status 0 unstable",
    held.status === 0 && held.stable === 0,
    `status=${held.status} stable=${held.stable}`,
  );
  check("8 daemon state unchanged while held", ctx.index.get("note", "bad1") === undefined);
  check("8 .last_error clear while held", JSON.stringify(await h.last_error()) === "{}");
  check("8 COMMIT malformed EINVAL", (await h.commit(bad.handle)) === 22);
  check("8 .last_error set on COMMIT", (await h.last_error())["code"] !== undefined);
  await h.writeFile(bad.handle, '{"body":"fixed","id":"bad1","title":"Bad fixed"}\n');
  const truncReader = await client.nfs(2, new XdrWriter().opaqueVariable(bad.handle).raw(sattr(49).build()).bool(false));
  check("8 setattr truncate buffer", truncReader.uint32() === 0);
  check("8 fixed buffer commits", (await h.commit(bad.handle)) === 0);
  check(
    "8 bad1 epoch 1, .last_error cleared",
    ctx.index.get("note", "bad1")?.state_epoch === 1 && JSON.stringify(await h.last_error()) === "{}",
  );
  const badBase = await h.lookup(noteDir, "bad1.json");
  await h.read(badBase.handle);
  check("9 pre-restart REMOVE bad1", (await h.remove(noteDir, "bad1.json")) === 0);
  check("9 pre-restart tombstone epoch 2", ctx.index.get("note", "bad1")?.state_epoch === 2);
}

async function flowHumanViewLookup(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const viewBefore = (await h.read((await h.lookup(h.rootHandle, "note_list.toon")).handle)).text;
  check(
    "10 view before human edit shows New",
    viewBefore.includes("new1") && viewBefore.includes(",New,"),
    viewBefore.replaceAll("\n", " | "),
  );
  const base = await h.lookup(noteDir, "new1.json");
  await h.read(base.handle);
  const temp = await h.createFile(noteDir, "sedPretty789");
  await h.writeFile(temp.handle, '{\n  "title": "New v2",\n  "id": "new1",\n  "body": "fresh"\n}\n');
  check("10 pretty unsorted JSON rename save", (await h.rename(noteDir, "sedPretty789", noteDir, "new1.json")) === 0);
  check("10 human edit epoch 2 canonical read-back", ctx.index.get("note", "new1")?.state_epoch === 2);
  check(
    "10 read-back canonical bytes",
    (await h.read((await h.lookup(noteDir, "new1.json")).handle)).text === '{"body":"fresh","id":"new1","title":"New v2"}\n',
  );
  await ctx.index.syncOnce();
  const viewAfter = (await h.read((await h.lookup(h.rootHandle, "note_list.toon")).handle)).text;
  check(
    "10 note_list.toon reflects write after sync",
    viewAfter.includes("New v2") && !viewAfter.includes(",New,"),
    viewAfter.replaceAll("\n", " | "),
  );
  await h.lookup(noteDir, "new1.json");
  const bump = mustObject(
    await ctx.invoker.invoke("emit", {
      target: "note:new1.patch",
      payload: { title: "Other writer" },
      expected_epoch: 2,
      dedup_key: "live-lookup-bump-1",
      intent: "fs:live-lookup-bump",
    }),
    "emit",
  );
  check("11 direct emit bumps epoch behind index", bump["state_epoch"] === 3, `commit_seq=${bump["commit_seq"]}`);
  await ctx.index.syncOnce();
  await h.lookup(noteDir, "new1.json");
  const staleTemp = await h.createFile(noteDir, "sedLookup012");
  await h.writeFile(staleTemp.handle, '{"body":"fresh","id":"new1","title":"Lookup stale"}\n');
  const staleStatus = await h.rename(noteDir, "sedLookup012", noteDir, "new1.json");
  check("11 LOOKUP-only baseline stale rename ESTALE", staleStatus === 70, `status=${staleStatus}`);
  check(
    "11 other commit intact after stale rename",
    ctx.index.get("note", "new1")?.state_epoch === 3 &&
      (await h.read((await h.lookup(noteDir, "new1.json")).handle)).text === '{"body":"fresh","id":"new1","title":"Other writer"}\n',
  );
}

async function flowYaml(ctx: LiveCtx, h: NfsHelpers): Promise<void> {
  const settingsDir = (await h.lookup(h.rootHandle, "settings")).handle;
  const created = await h.createFile(settingsDir, "cfg1.yaml");
  check(
    "12 yaml create FILE_SYNC committed stable",
    (await h.writeReply(created.handle, "limit: 5\nlabel: Main\nid: cfg1\n", 2)).stable === 2,
  );
  check("12 yaml epoch 1", ctx.index.get("settings", "cfg1")?.state_epoch === 1);
  const base = await h.lookup(settingsDir, "cfg1.yaml");
  check("12 yaml canonical sorted read-back", (await h.read(base.handle)).text === "id: cfg1\nlabel: Main\nlimit: 5\n");
  const temp = await h.createFile(settingsDir, "sedYaml345");
  await h.writeFile(temp.handle, "limit: 7\nid: cfg1\nlabel: Main v2\n");
  check("12 yaml rename update", (await h.rename(settingsDir, "sedYaml345", settingsDir, "cfg1.yaml")) === 0);
  check(
    "12 yaml round-trip epoch 2 exact bytes",
    ctx.index.get("settings", "cfg1")?.state_epoch === 2 &&
      (await h.read((await h.lookup(settingsDir, "cfg1.yaml")).handle)).text === "id: cfg1\nlabel: Main v2\nlimit: 7\n",
  );
}

async function flowTaint(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array): Promise<void> {
  const untrustedInvoker = createRpcInvoker({ endpoint: sock, permit_token: ctx.untrustedToken });
  const taintEmit = (dedup_key: string, intent: string) => ({
    target: "note:taint1.create",
    payload: { id: "taint1", title: "Clean", body: "clean body", api_key: "sk-taint" },
    expected_epoch: 0,
    dedup_key,
    intent,
    wait: true,
  });
  let taintCode = "";
  try {
    await untrustedInvoker.invoke("emit", taintEmit("live-taint-reject-1", "fs:live-taint-reject"));
  } catch (error) {
    taintCode = error instanceof FsDiagError ? error.code : "";
  }
  check("13 untrusted emit to require_clean target E_TAINT_REJECTED", taintCode === "E_TAINT_REJECTED", taintCode);
  check("13 rejected emit created nothing", ctx.index.get("note", "taint1") === undefined);
  const clean = mustObject(await ctx.invoker.invoke("emit", taintEmit("live-taint-clean-1", "fs:live-taint-clean")), "emit");
  check("14 clean create settled epoch 1", clean["state_epoch"] === 1, `commit_seq=${clean["commit_seq"]}`);
  await ctx.index.syncOnce();
  check(
    "14 clean row visible before flip",
    (await h.read((await h.lookup(noteDir, "taint1.json")).handle)).text === '{"body":"clean body","id":"taint1","title":"Clean"}\n',
  );
  const bridged = mustObject(
    await untrustedInvoker.invoke("emit", {
      target: "note:taint1.bridge_patch",
      payload: { title: "Poisoned" },
      expected_epoch: 1,
      dedup_key: "live-taint-bridge-1",
      intent: "fs:live-taint-bridge",
      wait: true,
    }),
    "emit",
  );
  check("14 untrusted bridge emit settled epoch 2", bridged["state_epoch"] === 2, `commit_seq=${bridged["commit_seq"]}`);
  await ctx.index.syncOnce();
  const evicted = ctx.index.get("note", "taint1");
  check(
    "14 clean-to-untrusted tail eviction marker retained",
    evicted?.evicted === true && evicted.doc === null && evicted.state_epoch === 2 && evicted.taint === "untrusted",
    `epoch=${evicted?.state_epoch} evicted=${evicted?.evicted}`,
  );
  check("14 evicted row absent from namespace", (await h.lookup(noteDir, "taint1.json")).status === 2);
  check("14 evicted row absent from listing", !(await h.readdir(noteDir)).includes("taint1.json"));
}

async function flowBundleRebuild(ctx: LiveCtx, h: NfsHelpers, noteDir: Uint8Array, server: FsNfsServer): Promise<void> {
  const created = await h.createFile(noteDir, "reb1.json");
  check("15 pre-rebuild create flush", (await h.writeFile(created.handle, '{"body":"reb","id":"reb1","title":"Reb"}\n', 2)) === 0);
  const oldFile = await h.lookup(noteDir, "reb1.json");
  await h.read(oldFile.handle);
  const generationBefore = ctx.index.generation;
  const notePath = join(work, "cells", "note.ts");
  writeFileSync(notePath, readFileSync(notePath, "utf8").replace('summary("Tenant notes")', 'summary("Tenant notes v2")'));
  const verify = runJson(["verify", "--fast"], ctx.root);
  check("15 bundle variant verify", verify["ok"] === true);
  const applied = runJson(["apply", String(verify["bundle_sha256"]), "--env", "sim", "--intent", "fs live bundle variant"], ctx.root);
  check("15 bundle variant apply", applied["outcome"] === "applied", `outcome=${String(applied["outcome"])}`);
  const synced = await ctx.index.syncOnce();
  check(
    "15 bundle_changed rebuild increments generation",
    synced.rebuilt && ctx.index.generation === generationBefore + 1,
    `generation ${generationBefore}->${ctx.index.generation}`,
  );
  check("15 old handle STALE after rebuild", (await h.read(oldFile.handle)).status === 70);
  const freshRoot = server.namespace.handleForPath("/");
  const freshNoteDir = (await h.lookup(freshRoot, "note")).handle;
  const staleTemp = await h.createFile(freshNoteDir, "sedReb678");
  await h.writeFile(staleTemp.handle, '{"body":"reb","id":"reb1","title":"Reb stale"}\n');
  check("15 old baseline rename ESTALE after rebuild", (await h.rename(freshNoteDir, "sedReb678", freshNoteDir, "reb1.json")) === 70);
  check("15 .last_error E_STALE_FENCE after rebuild rename", (await h.last_error())["code"] === "E_STALE_FENCE");
  const freshFile = await h.lookup(freshNoteDir, "reb1.json");
  await h.read(freshFile.handle);
  const freshTemp = await h.createFile(freshNoteDir, "sedReb901");
  await h.writeFile(freshTemp.handle, '{"body":"reb v2","id":"reb1","title":"Reb v2"}\n');
  check("15 fresh read and rename works after rebuild", (await h.rename(freshNoteDir, "sedReb901", freshNoteDir, "reb1.json")) === 0);
  check(
    "15 post-rebuild epoch 2 read-back, .last_error cleared",
    ctx.index.get("note", "reb1")?.state_epoch === 2 &&
      (await h.read((await h.lookup(freshNoteDir, "reb1.json")).handle)).text === '{"body":"reb v2","id":"reb1","title":"Reb v2"}\n' &&
      JSON.stringify(await h.last_error()) === "{}",
  );
}

async function restartPhase(ctx: LiveCtx): Promise<void> {
  await stopDaemon(ctx.root);
  await startDaemon(ctx.root);
  const index2 = new FsStateIndex(ctx.invoker, { scope_key: "tenant_a" });
  await index2.bootstrap();
  check("9 restart data survives", index2.get("note", "seed1")?.state_epoch === 5 && index2.get("note", "new1")?.state_epoch === 3);
  check(
    "9 restart tombstone epoch survives",
    index2.expectedEpochFor("note", "bad1") === 2,
    `expected=${index2.expectedEpochFor("note", "bad1")}`,
  );
  const server2 = new FsNfsServer(index2, { port: 0, mounts: ctx.mounts, invoker: ctx.invoker });
  const client2 = new Client(server2.start().port);
  await client2.connect();
  try {
    const root2 = server2.namespace.handleForPath("/");
    const lookup2 = (dir: Uint8Array, name: string) => lookupHandle(client2, dir, name);
    const noteDir2 = (await lookup2(root2, "note")).handle;
    const createReader = await client2.nfs(8, new XdrWriter().opaqueVariable(noteDir2).string("bad1.json").uint32(0).raw(sattr(0).build()));
    const createStatus = createReader.uint32();
    createReader.bool();
    const badHandle = createReader.opaqueVariable();
    const data = new TextEncoder().encode('{"body":"after restart","id":"bad1","title":"Bad reborn"}\n');
    const writeReader = await client2.nfs(
      7,
      new XdrWriter().opaqueVariable(badHandle).uint64(0n).uint32(data.length).uint32(2).opaqueVariable(data),
    );
    check("9 post-restart recreate flush", createStatus === 0 && writeReader.uint32() === 0);
    check(
      "9 post-restart recreate epoch 3",
      index2.get("note", "bad1")?.state_epoch === 3,
      `epoch=${index2.get("note", "bad1")?.state_epoch}`,
    );
  } finally {
    client2.close();
    server2.stop();
  }
  await stopDaemon(ctx.root);
}

async function main(): Promise<void> {
  setupWorkspace();
  const ctx = await seedAndBootstrap(initBundle());
  const server = new FsNfsServer(ctx.index, { port: 0, mounts: ctx.mounts, invoker: ctx.invoker });
  const client = new Client(server.start().port);
  await client.connect();
  const h = makeHelpers(client, server);
  try {
    const noteDir = (await h.lookup(h.rootHandle, "note")).handle;
    await flowReadPlane(h, noteDir);
    await flowCreateCommit(ctx, h, noteDir);
    await flowRename(ctx, h, noteDir);
    await flowStale(ctx, h, noteDir);
    await flowRemoveRecreate(ctx, h, noteDir);
    await flowDedupPermit(ctx);
    await flowMalformed(ctx, h, client, noteDir);
    await flowHumanViewLookup(ctx, h, noteDir);
    await flowYaml(ctx, h);
    await flowTaint(ctx, h, noteDir);
    await flowBundleRebuild(ctx, h, noteDir, server);
  } finally {
    client.close();
    server.stop();
  }
  await restartPhase(ctx);
}

try {
  await main();
} catch (error) {
  failures += 1;
  results.push(`FAIL harness error: ${error instanceof Error ? error.message : String(error)}`);
  try {
    const root = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
    await stopDaemon(root);
  } catch {
    const running = ((): Bun.Subprocess | null => daemon)();
    if (running !== null) running.kill();
  }
} finally {
  let removed = false;
  for (let attempt = 0; attempt < 20 && !removed; attempt += 1) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      await sleep(200);
    }
    removed = !existsSync(work);
  }
  if (!removed) {
    failures += 1;
    results.push(`FAIL cleanup survivor ${work} still exists after rmSync retries`);
  }
}
for (const line of results) process.stdout.write(`${line}\n`);
process.stdout.write(
  `${failures === 0 ? `live-daemon e2e PASS (${results.length} checks)` : `live-daemon e2e FAIL (${failures} failures)`}\n`,
);
process.exit(failures === 0 ? 0 : 1);
