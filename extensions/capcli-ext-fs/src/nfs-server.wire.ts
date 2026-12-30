import { DiagCode, utf8Bytes } from "@capcli/protocol";
import { listenSocket, processIds, randomBytes } from "@capcli/runtime";
import type { RuntimeListener, RuntimeSocket } from "@capcli/runtime";
import {
  NFS3ERR_BAD_COOKIE,
  NFS3ERR_FBIG,
  NFS3ERR_INVAL,
  NFS3ERR_IO,
  NFS3ERR_ISDIR,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_NOTDIR,
  NFS3ERR_ROFS,
  NFS3ERR_TOOSMALL,
  NFS3_OK,
} from "./errno.core.js";
import type { FsStateIndex } from "./index-state.wire.js";
import type { MountConfig } from "./mount-config.core.js";
import { FsNamespace, FsNamespaceError } from "./namespace.wire.js";
import type { FsNamespaceOptions, FsNode, FsNodeStat } from "./namespace.wire.js";
import { FsTransportError } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";
import { DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES, FsWriteError, FsWritePlane } from "./write-plane.wire.js";
import type { WritePlaneOptions } from "./write-plane.wire.js";
import { RecordReassembler, XdrError, XdrReader, XdrWriter, encodeRecord } from "./xdr.wire.js";

const RPC_VERSION = 2;
const MSG_CALL = 0;
const MSG_REPLY = 1;
const REPLY_ACCEPTED = 0;
const REPLY_DENIED = 1;
const AUTH_NULL = 0;
const AUTH_UNIX = 1;
const ACCEPT_SUCCESS = 0;
const ACCEPT_PROG_UNAVAIL = 1;
const ACCEPT_PROG_MISMATCH = 2;
const ACCEPT_PROC_UNAVAIL = 3;
const ACCEPT_GARBAGE_ARGS = 4;
const ACCEPT_SYSTEM_ERR = 5;
const REJECT_RPC_MISMATCH = 0;
const REJECT_AUTH_ERROR = 1;
const AUTH_BADCRED = 1;

const PROG_MOUNT = 100005;
const PROG_NFS = 100003;
const MOUNT_VERSION = 3;
const NFS_VERSION = 3;

const RTMAX = 1048576;
const ACCESS_READ = 0x0001;
const ACCESS_LOOKUP = 0x0002;
const ACCESS_MODIFY = 0x0004;
const ACCESS_EXTEND = 0x0008;
const ACCESS_DELETE = 0x0010;
const ACCESS_EXECUTE = 0x0020;

export interface NfsServerOptions extends FsNamespaceOptions {
  readonly port?: number | undefined;
  readonly maxRecordSize?: number | undefined;
  readonly invoker?: RpcInvoker | undefined;
  readonly writePlane?: WritePlaneOptions | undefined;
  readonly ownerUid?: number | undefined;
  readonly ownerGid?: number | undefined;
  readonly mountToken?: string | undefined;
  readonly allowedUids?: readonly number[] | undefined;
  readonly maxConnections?: number | undefined;
}

export interface NfsServerAddress {
  readonly hostname: string;
  readonly port: number;
}

interface RpcCall {
  readonly uid: number;
  readonly xid: number;
  readonly prog: number;
  readonly vers: number;
  readonly proc: number;
  readonly args: XdrReader;
}

class RpcReply {
  readonly writer = new XdrWriter();

  constructor(xid: number) {
    this.writer.uint32(xid).uint32(MSG_REPLY);
  }

  accepted(acceptStat: number): XdrWriter {
    this.writer.uint32(REPLY_ACCEPTED).uint32(AUTH_NULL).opaqueVariable(new Uint8Array(0)).uint32(acceptStat);
    return this.writer;
  }

  deniedRpcMismatch(): Uint8Array {
    this.writer.uint32(REPLY_DENIED).uint32(REJECT_RPC_MISMATCH).uint32(RPC_VERSION).uint32(RPC_VERSION);
    return this.writer.build();
  }

  deniedAuth(): Uint8Array {
    this.writer.uint32(REPLY_DENIED).uint32(REJECT_AUTH_ERROR).uint32(AUTH_BADCRED);
    return this.writer.build();
  }
}

const writeTime = (writer: XdrWriter, sec: number, nsec: number): void => {
  writer.uint32(sec >>> 0).uint32(nsec >>> 0);
};

const writeStatTimes = (writer: XdrWriter, stat: FsNodeStat, count: number): void => {
  for (let index = 0; index < count; index += 1) writeTime(writer, stat.mtimeSec, stat.mtimeNsec);
};

const procUnavail = (call: RpcCall): Uint8Array => new RpcReply(call.xid).accepted(ACCEPT_PROC_UNAVAIL).build();

const MUTATING_PROCS: readonly number[] = [2, 7, 8, 9, 10, 11, 12, 13, 14, 15, 21];

const grantedAccess = (node: FsNode, rw: boolean): number => {
  if (node.isDir) return ACCESS_READ | ACCESS_LOOKUP | (rw ? ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE : 0);
  if (rw && (node.kind === "row_file" || node.kind === "buffer_file")) return ACCESS_READ | ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE;
  return ACCESS_READ;
};

const ownerId = (override: number | undefined, fallback: number | undefined, name: string): number => {
  const value = override ?? fallback ?? 0;
  if (!Number.isInteger(value) || value < 0 || value > 4294967295)
    throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, `${name} must be an integer 0..4294967295`);
  return value;
};

export class FsNfsServer {
  readonly namespace: FsNamespace;
  readonly writePlane: FsWritePlane | null;
  private readonly port: number;
  private readonly maxRecordSize: number | undefined;
  private readonly ownerUid: number;
  private readonly ownerGid: number;
  private readonly maxBufferBytes: number;
  private readonly allowedUids: ReadonlySet<number>;
  private readonly maxConnections: number;
  readonly mountPath: string;
  private server: RuntimeListener | null = null;

  constructor(index: FsStateIndex, options: NfsServerOptions = {}) {
    this.namespace = new FsNamespace(index, options);
    const mounts: MountConfig = options.mounts ?? {};
    if (Object.values(mounts).some((config) => config.mode === "rw")) {
      if (options.invoker === undefined)
        throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "rw mount config requires an RpcInvoker for the emit write plane");
      this.writePlane = new FsWritePlane(index, this.namespace, options.invoker, mounts, options.writePlane);
    } else {
      this.writePlane = null;
    }
    this.port = options.port ?? 0;
    if (!Number.isInteger(this.port) || this.port < 0 || this.port > 65535)
      throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "port must be an integer 0..65535");
    if (
      options.maxRecordSize !== undefined &&
      (!Number.isInteger(options.maxRecordSize) || options.maxRecordSize < 65536 || options.maxRecordSize > 16777216)
    )
      throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "maxRecordSize must be an integer 65536..16777216");
    this.maxRecordSize = options.maxRecordSize;
    const ids = processIds();
    if (options.ownerUid === undefined && options.allowedUids === undefined && ids?.uid === undefined)
      throw new FsTransportError(
        DiagCode.E_CONTRACT_VIOLATION,
        "allowedUids or ownerUid is required on a platform without a process uid: AUTH_UNIX uid admission fails closed",
      );
    this.ownerUid = ownerId(options.ownerUid, ids?.uid, "ownerUid");
    this.ownerGid = ownerId(options.ownerGid, ids?.gid, "ownerGid");
    const allowedUids = options.allowedUids ?? [this.ownerUid];
    if (allowedUids.length === 0) throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "allowedUids must not be empty");
    for (const uid of allowedUids) ownerId(uid, undefined, "allowedUids entry");
    this.allowedUids = new Set(allowedUids);
    const mountToken = options.mountToken ?? [...randomBytes(24)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(mountToken))
      throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "mountToken must be 32..128 path-safe characters");
    this.mountPath = `/${mountToken}`;
    const maxConnections = options.maxConnections ?? 64;
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 1024)
      throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "maxConnections must be an integer 1..1024");
    this.maxConnections = maxConnections;
    this.maxBufferBytes = options.writePlane?.maxBufferBytes ?? DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES;
    if (!Number.isInteger(this.maxBufferBytes) || this.maxBufferBytes < 1 || this.maxBufferBytes > 268435456)
      throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "maxBufferBytes must be an integer 1..268435456");
  }

  private writeFattr(writer: XdrWriter, stat: FsNodeStat): void {
    writer
      .uint32(stat.node.isDir ? 2 : 1)
      .uint32(stat.mode)
      .uint32(stat.nlink)
      .uint32(this.ownerUid)
      .uint32(this.ownerGid)
      .uint64(BigInt(stat.size))
      .uint64(BigInt(stat.size))
      .uint32(0)
      .uint32(0)
      .uint64(stat.fsid)
      .uint64(stat.fileid);
    writeStatTimes(writer, stat, 3);
  }

  private writePostOpAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) this.writeFattr(writer, stat);
  }

  private writeWccData(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) {
      writer.uint64(BigInt(stat.size));
      writeStatTimes(writer, stat, 2);
    }
    this.writePostOpAttr(writer, stat);
  }

  start(): NfsServerAddress {
    if (this.server !== null) return this.address();
    const reassemblers = new WeakMap<RuntimeSocket, RecordReassembler>();
    const queues = new WeakMap<RuntimeSocket, Promise<void>>();
    const openSockets = new Set<RuntimeSocket>();
    this.server = listenSocket({
      hostname: "127.0.0.1",
      port: this.port,
      socket: {
        open: (socket: RuntimeSocket) => {
          if (openSockets.size >= this.maxConnections) {
            socket.end();
            return;
          }
          openSockets.add(socket);
          reassemblers.set(socket, new RecordReassembler(this.maxRecordSize));
          queues.set(socket, Promise.resolve());
        },
        data: (socket: RuntimeSocket, chunk: Uint8Array) => {
          const reassembler = reassemblers.get(socket) ?? new RecordReassembler(this.maxRecordSize);
          reassemblers.set(socket, reassembler);
          let records: Uint8Array[];
          try {
            records = reassembler.push(new Uint8Array(chunk));
          } catch {
            socket.end();
            return;
          }
          const prior = queues.get(socket) ?? Promise.resolve();
          const next = prior.then(async () => {
            for (const record of records) {
              const reply = await this.handleRecord(record);
              if (reply !== null) socket.write(encodeRecord(reply));
            }
          });
          queues.set(
            socket,
            next.catch(() => {
              socket.end();
            }),
          );
        },
        close: (socket: RuntimeSocket) => {
          openSockets.delete(socket);
          reassemblers.delete(socket);
          queues.delete(socket);
        },
        error: () => {},
      },
    });
    return this.address();
  }

  address(): NfsServerAddress {
    if (this.server === null) throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "NFS server is not started");
    return { hostname: this.server.hostname ?? "127.0.0.1", port: this.server.port ?? this.port };
  }

  stop(): void {
    void this.server?.stop(true);
    this.server = null;
  }

  private parseCall(record: Uint8Array): { readonly call: RpcCall } | { readonly reply: Uint8Array } | null {
    const reader = new XdrReader(record);
    let xid: number;
    try {
      xid = reader.uint32();
    } catch {
      return null;
    }
    const reply = new RpcReply(xid);
    try {
      const msgType = reader.uint32();
      if (msgType !== MSG_CALL) return null;
      const rpcVers = reader.uint32();
      if (rpcVers !== RPC_VERSION) return { reply: reply.deniedRpcMismatch() };
      const prog = reader.uint32();
      const vers = reader.uint32();
      const proc = reader.uint32();
      const credFlavor = reader.uint32();
      const credBody = reader.opaqueVariable(4096);
      if (credFlavor !== AUTH_UNIX) return { reply: reply.deniedAuth() };
      const cred = new XdrReader(credBody);
      cred.uint32();
      cred.string(255);
      const uid = cred.uint32();
      cred.uint32();
      cred.array((item) => item.uint32(), 64);
      if (!this.allowedUids.has(uid)) return { reply: reply.deniedAuth() };
      const verifierFlavor = reader.uint32();
      reader.opaqueVariable(4096);
      if (verifierFlavor !== AUTH_NULL) return { reply: reply.deniedAuth() };
      return { call: { uid, xid, prog, vers, proc, args: reader } };
    } catch (error) {
      if (error instanceof XdrError) {
        const writer = reply.accepted(ACCEPT_GARBAGE_ARGS);
        return { reply: writer.build() };
      }
      throw error;
    }
  }

  private async handleRecord(record: Uint8Array): Promise<Uint8Array | null> {
    const parsed = this.parseCall(record);
    if (parsed === null) return null;
    if ("reply" in parsed) return parsed.reply;
    const call = parsed.call;
    const reply = new RpcReply(call.xid);
    try {
      if (call.prog === PROG_MOUNT) {
        if (call.vers !== MOUNT_VERSION) return this.progMismatch(reply, MOUNT_VERSION);
        return await this.handleMount(call, reply);
      }
      if (call.prog === PROG_NFS) {
        if (call.vers !== NFS_VERSION) return this.progMismatch(reply, NFS_VERSION);
        return await this.handleNfs(call, reply);
      }
      return reply.accepted(ACCEPT_PROG_UNAVAIL).build();
    } catch (error) {
      if (error instanceof XdrError) return new RpcReply(call.xid).accepted(ACCEPT_GARBAGE_ARGS).build();
      return new RpcReply(call.xid).accepted(ACCEPT_SYSTEM_ERR).build();
    }
  }

  private progMismatch(reply: RpcReply, version: number): Uint8Array {
    const writer = reply.accepted(ACCEPT_PROG_MISMATCH);
    writer.uint32(version).uint32(version);
    return writer.build();
  }

  private async statOrNull(node: FsNode): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(node);
    } catch {
      return null;
    }
  }

  private async handleMount(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    switch (call.proc) {
      case 0:
        return writer.build();
      case 1: {
        const dirpath = call.args.string(1024);
        if (dirpath !== this.mountPath) {
          writer.uint32(2);
          return writer.build();
        }
        writer
          .uint32(0)
          .opaqueVariable(this.namespace.handleForPath("/"))
          .array([AUTH_UNIX], (item, flavor) => item.uint32(flavor));
        return writer.build();
      }
      case 2:
        writer.bool(false);
        return writer.build();
      case 3:
        call.args.string(1024);
        return writer.build();
      case 4:
        return writer.build();
      case 5:
        writer.bool(false);
        return writer.build();
      default:
        return procUnavail(call);
    }
  }

  private readHandleArg(reader: XdrReader): FsNode {
    return this.namespace.resolveHandle(reader.opaqueVariable(64));
  }

  private async handleNfs(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    if (call.proc === 0) return reply.accepted(ACCEPT_SUCCESS).build();
    if (call.proc > 21) return procUnavail(call);
    if (MUTATING_PROCS.includes(call.proc)) return this.handleMutating(call, reply);
    return this.dispatchReadProc(call, reply);
  }

  private dispatchReadProc(call: RpcCall, reply: RpcReply): Promise<Uint8Array> | Uint8Array {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    switch (call.proc) {
      case 1:
        return this.procGetattr(call, writer);
      case 3:
        return this.procLookup(call, writer);
      case 4:
        return this.procAccess(call, writer);
      case 5:
        return this.procReadlink(call, writer);
      case 6:
        return this.procRead(call, writer);
      case 16:
        return this.procReaddir(call, writer, false);
      case 17:
        return this.procReaddir(call, writer, true);
      case 18:
        return this.procFsstat(call, writer);
      case 19:
        return this.procFsinfo(call, writer);
      case 20:
        return this.procPathconf(call, writer);
      default:
        return procUnavail(call);
    }
  }

  private statusOf(error: unknown): number {
    if (error instanceof FsNamespaceError) return error.nfsStatus;
    return NFS3ERR_IO;
  }

  private writeOkAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.uint32(NFS3_OK);
    this.writePostOpAttr(writer, stat);
  }

  private statusReply(writer: XdrWriter, status: number, stat: FsNodeStat | null): Uint8Array {
    writer.uint32(status);
    this.writePostOpAttr(writer, stat);
    return writer.build();
  }

  private errorReply(writer: XdrWriter, error: unknown, stat: FsNodeStat | null): Uint8Array {
    return this.statusReply(writer, this.statusOf(error), stat);
  }

  private async writeOkWcc(writer: XdrWriter, node: FsNode): Promise<void> {
    writer.uint32(NFS3_OK);
    this.writeWccData(writer, await this.statOrNull(node));
  }

  private async okWccReply(writer: XdrWriter, node: FsNode): Promise<Uint8Array> {
    await this.writeOkWcc(writer, node);
    return writer.build();
  }

  private readDirName(call: RpcCall): { readonly dir: FsNode; readonly name: string } {
    const dir = this.readHandleArg(call.args);
    const name = call.args.string(4096);
    if (utf8Bytes(name).length > 255)
      this.failWrite(dir, NFS3ERR_NAMETOOLONG, DiagCode.E_CONTRACT_VIOLATION, `entry name in ${dir.path} exceeds 255 bytes`);
    if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0"))
      this.failWrite(
        dir,
        NFS3ERR_INVAL,
        DiagCode.E_CONTRACT_VIOLATION,
        `entry name ${JSON.stringify(name)} in ${dir.path} is not a single path component`,
      );
    return { dir, name };
  }

  private resolveOrReply(writer: XdrWriter, handle: Uint8Array): FsNode | Uint8Array {
    try {
      return this.namespace.resolveHandle(handle);
    } catch (error) {
      return this.errorReply(writer, error, null);
    }
  }

  private async nodeStatReply(writer: XdrWriter, handle: Uint8Array, fill: (node: FsNode, stat: FsNodeStat) => void): Promise<Uint8Array> {
    try {
      const node = this.namespace.resolveHandle(handle);
      const stat = await this.namespace.statLenient(node);
      this.writeOkAttr(writer, stat);
      fill(node, stat);
    } catch (error) {
      return this.errorReply(writer, error, null);
    }
    return writer.build();
  }

  private failWrite(node: FsNode, nfsStatus: number, code: string, remedy: string): never {
    this.namespace.setLastError({ code, exit_code: 1, path: node.path, remedy, next_command: `cat ${node.path}` });
    throw new FsWriteError(nfsStatus, code, 1, remedy, `cat ${node.path}`);
  }

  private async procGetattr(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    try {
      const node = this.readHandleArg(call.args);
      const stat = await this.namespace.stat(node);
      writer.uint32(NFS3_OK);
      this.writeFattr(writer, stat);
    } catch (error) {
      if (error instanceof XdrError) throw error;
      writer.uint32(this.statusOf(error));
    }
    return writer.build();
  }

  private async procLookup(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const dirHandle = call.args.opaqueVariable(64);
    const name = call.args.string(4096);
    const dir = this.resolveOrReply(writer, dirHandle);
    if (dir instanceof Uint8Array) return dir;
    const dirStat = await this.statOrNull(dir);
    const nameBytes = utf8Bytes(name).length;
    if (nameBytes > 255) {
      return this.statusReply(writer, NFS3ERR_NAMETOOLONG, dirStat);
    }
    if (name.length === 0 || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      return this.statusReply(writer, NFS3ERR_INVAL, dirStat);
    }
    try {
      const node = this.namespace.lookup(dir, name);
      const stat = await this.namespace.statLenient(node);
      writer.uint32(NFS3_OK).opaqueVariable(this.namespace.handleForPath(node.path));
      this.writePostOpAttr(writer, stat);
      this.writePostOpAttr(writer, dirStat);
    } catch (error) {
      return this.errorReply(writer, error, dirStat);
    }
    return writer.build();
  }

  private async procAccess(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const requested = call.args.uint32();
    return this.nodeStatReply(writer, handle, (node) => {
      const granted = grantedAccess(node, this.writePlane?.isRw(node.cellType) ?? false);
      writer.uint32(requested & granted & ~ACCESS_EXECUTE);
    });
  }

  private async procReadlink(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    let stat: FsNodeStat | null = null;
    let status = NFS3ERR_INVAL;
    try {
      const node = this.namespace.resolveHandle(handle);
      stat = await this.statOrNull(node);
    } catch (error) {
      status = this.statusOf(error);
    }
    return this.statusReply(writer, status, stat);
  }

  private async procRead(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const offset = call.args.uint64();
    const count = call.args.uint32();
    const node = this.resolveOrReply(writer, handle);
    if (node instanceof Uint8Array) return node;
    const stat = await this.statOrNull(node);
    if (node.isDir) {
      return this.statusReply(writer, NFS3ERR_ISDIR, stat);
    }
    try {
      const content = await this.namespace.readContent(node);
      const start = offset > BigInt(content.length) ? content.length : Number(offset);
      const wanted = Math.min(count, RTMAX);
      const slice = content.slice(start, start + wanted);
      const eof = start + slice.length >= content.length;
      this.writeOkAttr(writer, stat);
      writer.uint32(slice.length).bool(eof).opaqueVariable(slice);
    } catch (error) {
      return this.errorReply(writer, error, stat);
    }
    return writer.build();
  }

  private readdirStartIndex(cookie: bigint, verifier: Uint8Array, currentVerifier: Uint8Array, entryCount: number): number | null {
    if (cookie !== 0n && !verifier.every((byte, index) => byte === currentVerifier[index])) return null;
    const startIndex = cookie === 0n ? 0 : Number(cookie);
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex > entryCount) return null;
    return startIndex;
  }

  private async encodeReaddirEntry(entry: FsNode, index: number, plus: boolean): Promise<Uint8Array> {
    const stat = await this.namespace.statLenient(entry);
    const entryWriter = new XdrWriter();
    entryWriter
      .bool(true)
      .uint64(stat.fileid)
      .string(entry.name)
      .uint64(BigInt(index + 1));
    if (plus) {
      this.writePostOpAttr(entryWriter, stat);
      entryWriter.bool(true).opaqueVariable(this.namespace.handleForPath(entry.path));
    }
    return entryWriter.build();
  }

  private async encodeReaddirEntries(
    entries: readonly FsNode[],
    startIndex: number,
    budget: number,
    plus: boolean,
  ): Promise<{ readonly encoded: Uint8Array[]; readonly index: number } | null> {
    const encoded: Uint8Array[] = [];
    let used = 256;
    let index = startIndex;
    for (; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) break;
      const bytes = await this.encodeReaddirEntry(entry, index, plus);
      if (used + bytes.length > budget && encoded.length > 0) break;
      if (used + bytes.length > budget && encoded.length === 0) return null;
      encoded.push(bytes);
      used += bytes.length;
    }
    return { encoded, index };
  }

  private async procReaddir(call: RpcCall, writer: XdrWriter, plus: boolean): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const cookie = call.args.uint64();
    const verifier = call.args.opaqueFixed(8);
    const dircount = call.args.uint32();
    const maxcount = call.args.uint32();
    const dir = this.resolveOrReply(writer, handle);
    if (dir instanceof Uint8Array) return dir;
    const dirStat = await this.statOrNull(dir);
    if (!dir.isDir) {
      return this.statusReply(writer, NFS3ERR_NOTDIR, dirStat);
    }
    const parent = dir.kind === "root" ? dir : this.namespace.rootNode();
    const entries = [{ ...dir, name: "." }, { ...parent, name: ".." }, ...this.namespace.list(dir)];
    const currentVerifier = this.namespace.directoryVerifier(dir, entries);
    const startIndex = this.readdirStartIndex(cookie, verifier, currentVerifier, entries.length);
    if (startIndex === null) {
      return this.statusReply(writer, NFS3ERR_BAD_COOKIE, dirStat);
    }
    const budget = Math.max(0, Math.min(maxcount, plus ? maxcount : Math.max(dircount, maxcount)));
    const page = await this.encodeReaddirEntries(entries, startIndex, budget, plus);
    if (page === null) {
      return this.statusReply(writer, NFS3ERR_TOOSMALL, dirStat);
    }
    this.writeOkAttr(writer, dirStat);
    writer.opaqueFixed(currentVerifier);
    for (const bytes of page.encoded) writer.raw(bytes);
    writer.bool(false).bool(page.index >= entries.length);
    return writer.build();
  }

  private async procHandleStat(call: RpcCall, writer: XdrWriter, fill: (writer: XdrWriter) => void): Promise<Uint8Array> {
    return this.nodeStatReply(writer, call.args.opaqueVariable(64), () => fill(writer));
  }

  private procFsstat(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      const totals = this.namespace.totalBytesAndFiles();
      out.uint64(BigInt(totals.bytes)).uint64(0n).uint64(0n).uint64(BigInt(totals.files)).uint64(0n).uint64(0n).uint32(0);
    });
  }

  private procFsinfo(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      const wt = this.writePlane !== null ? RTMAX : 0;
      out
        .uint32(RTMAX)
        .uint32(RTMAX)
        .uint32(4096)
        .uint32(wt)
        .uint32(wt)
        .uint32(wt === 0 ? 0 : 4096)
        .uint64(0x7fffffffffffffffn);
      writeTime(out, 0, 1);
      out.uint32(0x0008);
    });
  }

  private procPathconf(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      out.uint32(1).uint32(255).bool(true).bool(true).bool(false).bool(true);
    });
  }

  private async statForHandleBytes(handle: Uint8Array): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(this.namespace.resolveHandle(handle));
    } catch {
      return null;
    }
  }

  private readSattr(reader: XdrReader): { readonly size: number | undefined } {
    if (reader.bool()) reader.uint32();
    if (reader.bool()) reader.uint32();
    if (reader.bool()) reader.uint32();
    const size = reader.bool() ? Number(reader.uint64()) : undefined;
    const atimeHow = reader.uint32();
    if (atimeHow === 2) {
      reader.uint32();
      reader.uint32();
    }
    const mtimeHow = reader.uint32();
    if (mtimeHow === 2) {
      reader.uint32();
      reader.uint32();
    }
    return { size };
  }

  private writeVerifier(): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(this.namespace.hasRwMounts() ? 0x6361706677726974n : 0x63617066726f0000n), false);
    return out;
  }

  private async mutSetattr(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.readHandleArg(call.args);
    const sattr = this.readSattr(call.args);
    if (call.args.bool()) {
      call.args.uint32();
      call.args.uint32();
    }
    plane.setattr(node, sattr.size);
    return this.okWccReply(writer, node);
  }

  private async mutWrite(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.readHandleArg(call.args);
    const offset = call.args.uint64();
    call.args.uint32();
    const stableHow = call.args.uint32();
    const data = call.args.opaqueVariable(1048576 + 4096);
    if (stableHow > 2)
      this.failWrite(
        node,
        NFS3ERR_INVAL,
        DiagCode.E_CONTRACT_VIOLATION,
        `write stable_how ${stableHow} for ${node.path} is invalid; stable_how must be 0 (UNSTABLE), 1 (DATA_SYNC), or 2 (FILE_SYNC)`,
      );
    if (offset > BigInt(this.maxBufferBytes))
      this.failWrite(
        node,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        `write offset ${offset} for ${node.path} exceeds the ${this.maxBufferBytes} byte buffer cap`,
      );
    const result = await plane.write(node, Number(offset), data, stableHow);
    await this.writeOkWcc(writer, node);
    writer
      .uint32(result.count)
      .uint32(result.committed ? 2 : 0)
      .opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  private async mutCreate(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const { dir, name } = this.readDirName(call);
    const createMode = call.args.uint32();
    let createSize: number | undefined;
    if (createMode === 2) call.args.opaqueFixed(8);
    else createSize = this.readSattr(call.args).size;
    const node = plane.create(dir, name, createMode, createSize);
    writer.uint32(NFS3_OK).bool(true).opaqueVariable(this.namespace.handleForPath(node.path));
    this.writePostOpAttr(writer, await this.statOrNull(node));
    this.writeWccData(writer, await this.statOrNull(dir));
    return writer.build();
  }

  private async mutRemove(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const { dir, name } = this.readDirName(call);
    await plane.remove(dir, name);
    return this.okWccReply(writer, dir);
  }

  private async mutRename(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const from = this.readDirName(call);
    const to = this.readDirName(call);
    await plane.rename(from.dir, from.name, to.dir, to.name);
    await this.writeOkWcc(writer, from.dir);
    this.writeWccData(writer, await this.statOrNull(to.dir));
    return writer.build();
  }

  private async mutCommit(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.readHandleArg(call.args);
    call.args.uint64();
    call.args.uint32();
    await plane.commit(node);
    await this.writeOkWcc(writer, node);
    writer.opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  private mutatingError(call: RpcCall, writer: XdrWriter, error: unknown): Uint8Array {
    if (!(error instanceof FsWriteError)) {
      this.namespace.setLastError({
        code: DiagCode.E_IO_UPSTREAM,
        exit_code: 5,
        path: "/",
        remedy: error instanceof Error ? error.message : String(error),
        next_command: "cat .last_error",
      });
    }
    writer.uint32(this.statusOf(error));
    if (call.proc === 14) {
      for (let index = 0; index < 2; index += 1) this.writeWccData(writer, null);
    } else if (call.proc === 15) {
      this.writePostOpAttr(writer, null);
      this.writeWccData(writer, null);
    } else {
      this.writeWccData(writer, null);
    }
    return writer.build();
  }

  private async handleMutating(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    const plane = this.writePlane;
    if (plane === null) return this.handleMutatingRofs(call, writer);
    try {
      switch (call.proc) {
        case 2:
          return await this.mutSetattr(call, writer, plane);
        case 7:
          return await this.mutWrite(call, writer, plane);
        case 8:
          return await this.mutCreate(call, writer, plane);
        case 12:
          return await this.mutRemove(call, writer, plane);
        case 14:
          return await this.mutRename(call, writer, plane);
        case 21:
          return await this.mutCommit(call, writer, plane);
        default:
          return await this.handleMutatingRofs(call, writer, true);
      }
    } catch (error) {
      if (error instanceof XdrError) throw error;
      return this.mutatingError(call, writer, error);
    }
  }

  private async handleMutatingRofs(call: RpcCall, writer: XdrWriter, setLastError = false): Promise<Uint8Array> {
    const firstHandle = call.args.opaqueVariable(64);
    const firstStat = await this.statForHandleBytes(firstHandle);
    if (setLastError) {
      this.namespace.setLastError({
        code: "E_READ_ONLY",
        exit_code: 1,
        path: firstStat?.node.path ?? "/",
        remedy: "operation is not supported on this synthetic filesystem",
        next_command: "cat .last_error",
      });
    }
    writer.uint32(NFS3ERR_ROFS);
    if (call.proc !== 14 && call.proc !== 15) {
      this.writeWccData(writer, firstStat);
      return writer.build();
    }
    let secondStat: FsNodeStat | null = null;
    try {
      call.args.string(4096);
      secondStat = await this.statForHandleBytes(call.args.opaqueVariable(64));
    } catch {
      secondStat = null;
    }
    if (call.proc === 15) this.writePostOpAttr(writer, firstStat);
    else this.writeWccData(writer, firstStat);
    this.writeWccData(writer, secondStat);
    return writer.build();
  }
}
