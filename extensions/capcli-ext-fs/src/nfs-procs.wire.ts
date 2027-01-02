import { DiagCode, utf8Bytes } from "@capcli/protocol";
import {
  FsDiagError,
  NFS3ERR_BAD_COOKIE,
  NFS3ERR_FBIG,
  NFS3ERR_INVAL,
  NFS3ERR_ISDIR,
  NFS3ERR_NAMETOOLONG,
  NFS3ERR_NOTDIR,
  NFS3ERR_ROFS,
  NFS3ERR_TOOSMALL,
  NFS3_OK,
} from "./errno.core.js";
import type { FsNode, FsNodeStat } from "./namespace-nodes.core.js";
import type { FsNamespace } from "./namespace.wire.js";
import { FsNfsReply, writeTime } from "./nfs-reply.wire.js";
import type { FsWritePlane } from "./write-plane.wire.js";
import { ACCEPT_PROC_UNAVAIL, ACCEPT_SUCCESS, AUTH_UNIX, RpcReply, type XdrReader, XdrWriter } from "./xdr.wire.js";
import type { RpcCall } from "./xdr.wire.js";

const RTMAX = 1048576;
const ACCESS_READ = 0x0001;
const ACCESS_LOOKUP = 0x0002;
const ACCESS_MODIFY = 0x0004;
const ACCESS_EXTEND = 0x0008;
const ACCESS_DELETE = 0x0010;
const MUTATING_PROCS: readonly number[] = [2, 7, 8, 9, 10, 11, 12, 13, 14, 15, 21];
const ACCESS_EXECUTE = 0x0020;

const procUnavail = (call: RpcCall): Uint8Array => new RpcReply(call.xid).accepted(ACCEPT_PROC_UNAVAIL).build();

const grantedAccess = (node: FsNode, rw: boolean): number => {
  if (node.is_dir) return ACCESS_READ | ACCESS_LOOKUP | (rw ? ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE : 0);
  if (rw && (node.kind === "row_file" || node.kind === "buffer_file")) return ACCESS_READ | ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE;
  return ACCESS_READ;
};

export class FsNfsProcs {
  readonly reply: FsNfsReply;

  constructor(
    readonly namespace: FsNamespace,
    readonly write_plane: FsWritePlane | null,
    readonly mount_path: string,
    readonly owner_uid: number,
    readonly owner_gid: number,
    readonly max_buffer_bytes: number,
  ) {
    this.reply = new FsNfsReply(namespace, owner_uid, owner_gid);
  }

  async procGetattr(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    try {
      const node = this.reply.readHandleArg(call.args);
      const stat = await this.namespace.stat(node);
      writer.uint32(NFS3_OK);
      this.reply.writeFattr(writer, stat);
    } catch (error) {
      if (error instanceof FsDiagError && error.garbage_args) throw error;
      writer.uint32(this.reply.statusOf(error));
    }
    return writer.build();
  }

  async procLookup(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const dirHandle = call.args.opaqueVariable(64);
    const name = call.args.string(4096);
    const dir = this.reply.resolveOrReply(writer, dirHandle);
    if (dir instanceof Uint8Array) return dir;
    const dirStat = await this.reply.statOrNull(dir);
    const nameBytes = utf8Bytes(name).length;
    if (nameBytes > 255) {
      return this.reply.statusReply(writer, NFS3ERR_NAMETOOLONG, dirStat);
    }
    if (name.length === 0 || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      return this.reply.statusReply(writer, NFS3ERR_INVAL, dirStat);
    }
    try {
      const node = this.namespace.lookup(dir, name);
      const stat = await this.namespace.statLenient(node);
      writer.uint32(NFS3_OK).opaqueVariable(this.namespace.handleForPath(node.path));
      this.reply.writePostOpAttr(writer, stat);
      this.reply.writePostOpAttr(writer, dirStat);
    } catch (error) {
      return this.reply.errorReply(writer, error, dirStat);
    }
    return writer.build();
  }

  async procAccess(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const requested = call.args.uint32();
    return this.reply.nodeStatReply(writer, handle, (node) => {
      const granted = grantedAccess(node, this.write_plane?.isRw(node.cell_type) ?? false);
      writer.uint32(requested & granted & ~ACCESS_EXECUTE);
    });
  }

  async procReadlink(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    let stat: FsNodeStat | null = null;
    let status = NFS3ERR_INVAL;
    try {
      const node = this.namespace.resolveHandle(handle);
      stat = await this.reply.statOrNull(node);
    } catch (error) {
      status = this.reply.statusOf(error);
    }
    return this.reply.statusReply(writer, status, stat);
  }

  async procRead(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const offset = call.args.uint64();
    const count = call.args.uint32();
    const node = this.reply.resolveOrReply(writer, handle);
    if (node instanceof Uint8Array) return node;
    const stat = await this.reply.statOrNull(node);
    if (node.is_dir) {
      return this.reply.statusReply(writer, NFS3ERR_ISDIR, stat);
    }
    try {
      const content = await this.namespace.readContent(node);
      const start = offset > BigInt(content.length) ? content.length : Number(offset);
      const wanted = Math.min(count, RTMAX);
      const slice = content.slice(start, start + wanted);
      const eof = start + slice.length >= content.length;
      this.reply.writeOkAttr(writer, stat);
      writer.uint32(slice.length).bool(eof).opaqueVariable(slice);
    } catch (error) {
      return this.reply.errorReply(writer, error, stat);
    }
    return writer.build();
  }

  readdirStartIndex(cookie: bigint, verifier: Uint8Array, currentVerifier: Uint8Array, entryCount: number): number | null {
    if (cookie !== 0n && !verifier.every((byte, index) => byte === currentVerifier[index])) return null;
    const startIndex = cookie === 0n ? 0 : Number(cookie);
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex > entryCount) return null;
    return startIndex;
  }

  async encodeReaddirEntry(entry: FsNode, index: number, plus: boolean): Promise<Uint8Array> {
    const stat = await this.namespace.statLenient(entry);
    const entryWriter = new XdrWriter();
    entryWriter
      .bool(true)
      .uint64(stat.fileid)
      .string(entry.name)
      .uint64(BigInt(index + 1));
    if (plus) {
      this.reply.writePostOpAttr(entryWriter, stat);
      entryWriter.bool(true).opaqueVariable(this.namespace.handleForPath(entry.path));
    }
    return entryWriter.build();
  }

  async encodeReaddirEntries(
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

  async procReaddir(call: RpcCall, writer: XdrWriter, plus: boolean): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const cookie = call.args.uint64();
    const verifier = call.args.opaqueFixed(8);
    const dircount = call.args.uint32();
    const maxcount = call.args.uint32();
    const dir = this.reply.resolveOrReply(writer, handle);
    if (dir instanceof Uint8Array) return dir;
    const dirStat = await this.reply.statOrNull(dir);
    if (!dir.is_dir) {
      return this.reply.statusReply(writer, NFS3ERR_NOTDIR, dirStat);
    }
    const parent = dir.kind === "root" ? dir : this.namespace.rootNode();
    const entries = [{ ...dir, name: "." }, { ...parent, name: ".." }, ...this.namespace.list(dir)];
    const currentVerifier = this.namespace.directoryVerifier(dir, entries);
    const startIndex = this.readdirStartIndex(cookie, verifier, currentVerifier, entries.length);
    if (startIndex === null) {
      return this.reply.statusReply(writer, NFS3ERR_BAD_COOKIE, dirStat);
    }
    const budget = Math.max(0, Math.min(maxcount, plus ? maxcount : Math.max(dircount, maxcount)));
    const page = await this.encodeReaddirEntries(entries, startIndex, budget, plus);
    if (page === null) {
      return this.reply.statusReply(writer, NFS3ERR_TOOSMALL, dirStat);
    }
    this.reply.writeOkAttr(writer, dirStat);
    writer.opaqueFixed(currentVerifier);
    for (const bytes of page.encoded) writer.raw(bytes);
    writer.bool(false).bool(page.index >= entries.length);
    return writer.build();
  }

  async procHandleStat(call: RpcCall, writer: XdrWriter, fill: (writer: XdrWriter) => void): Promise<Uint8Array> {
    return this.reply.nodeStatReply(writer, call.args.opaqueVariable(64), () => fill(writer));
  }

  procFsstat(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      const totals = this.namespace.totalBytesAndFiles();
      out.uint64(BigInt(totals.bytes)).uint64(0n).uint64(0n).uint64(BigInt(totals.files)).uint64(0n).uint64(0n).uint32(0);
    });
  }

  procFsinfo(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      const wt = this.write_plane !== null ? RTMAX : 0;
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

  procPathconf(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      out.uint32(1).uint32(255).bool(true).bool(true).bool(false).bool(true);
    });
  }

  readSattr(reader: XdrReader): { readonly size: number | undefined } {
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

  writeVerifier(): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(this.namespace.hasRwMounts() ? 0x6361706677726974n : 0x63617066726f0000n), false);
    return out;
  }

  async mutSetattr(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.reply.readHandleArg(call.args);
    const sattr = this.readSattr(call.args);
    if (call.args.bool()) {
      call.args.uint32();
      call.args.uint32();
    }
    plane.setattr(node, sattr.size);
    return this.reply.okWccReply(writer, node);
  }

  async mutWrite(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.reply.readHandleArg(call.args);
    const offset = call.args.uint64();
    call.args.uint32();
    const stableHow = call.args.uint32();
    const data = call.args.opaqueVariable(1048576 + 4096);
    if (stableHow > 2)
      this.reply.failWrite(
        node,
        NFS3ERR_INVAL,
        DiagCode.E_CONTRACT_VIOLATION,
        `write stable_how ${stableHow} for ${node.path} is invalid; stable_how must be 0 (UNSTABLE), 1 (DATA_SYNC), or 2 (FILE_SYNC)`,
      );
    if (offset > BigInt(this.max_buffer_bytes))
      this.reply.failWrite(
        node,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        `write offset ${offset} for ${node.path} exceeds the ${this.max_buffer_bytes} byte buffer cap`,
      );
    const result = await plane.write(node, Number(offset), data, stableHow);
    await this.reply.writeOkWcc(writer, node);
    writer
      .uint32(result.count)
      .uint32(result.committed ? 2 : 0)
      .opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  async mutCreate(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const { dir, name } = this.reply.readDirName(call);
    const createMode = call.args.uint32();
    let createSize: number | undefined;
    if (createMode === 2) call.args.opaqueFixed(8);
    else createSize = this.readSattr(call.args).size;
    const node = plane.create(dir, name, createMode, createSize);
    writer.uint32(NFS3_OK).bool(true).opaqueVariable(this.namespace.handleForPath(node.path));
    this.reply.writePostOpAttr(writer, await this.reply.statOrNull(node));
    this.reply.writeWccData(writer, await this.reply.statOrNull(dir));
    return writer.build();
  }

  async mutRemove(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const { dir, name } = this.reply.readDirName(call);
    await plane.remove(dir, name);
    return this.reply.okWccReply(writer, dir);
  }

  async mutRename(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const from = this.reply.readDirName(call);
    const to = this.reply.readDirName(call);
    await plane.rename(from.dir, from.name, to.dir, to.name);
    await this.reply.writeOkWcc(writer, from.dir);
    this.reply.writeWccData(writer, await this.reply.statOrNull(to.dir));
    return writer.build();
  }

  async mutCommit(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.reply.readHandleArg(call.args);
    call.args.uint64();
    call.args.uint32();
    await plane.commit(node);
    await this.reply.writeOkWcc(writer, node);
    writer.opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  mutatingError(call: RpcCall, writer: XdrWriter, error: unknown): Uint8Array {
    if (!(error instanceof FsDiagError && error.reported)) {
      this.namespace.setLastError({
        code: DiagCode.E_IO_UPSTREAM,
        exit_code: 5,
        path: "/",
        remedy: error instanceof Error ? error.message : String(error),
        next_command: "cat .last_error",
      });
    }
    writer.uint32(this.reply.statusOf(error));
    if (call.proc === 14) {
      for (let index = 0; index < 2; index += 1) this.reply.writeWccData(writer, null);
    } else if (call.proc === 15) {
      this.reply.writePostOpAttr(writer, null);
      this.reply.writeWccData(writer, null);
    } else {
      this.reply.writeWccData(writer, null);
    }
    return writer.build();
  }

  async handleMutating(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    const plane = this.write_plane;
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
      if (error instanceof FsDiagError && error.garbage_args) throw error;
      return this.mutatingError(call, writer, error);
    }
  }

  async handleMutatingRofs(call: RpcCall, writer: XdrWriter, setLastError = false): Promise<Uint8Array> {
    const firstHandle = call.args.opaqueVariable(64);
    const firstStat = await this.reply.statForHandleBytes(firstHandle);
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
      this.reply.writeWccData(writer, firstStat);
      return writer.build();
    }
    let secondStat: FsNodeStat | null = null;
    try {
      call.args.string(4096);
      secondStat = await this.reply.statForHandleBytes(call.args.opaqueVariable(64));
    } catch {
      secondStat = null;
    }
    if (call.proc === 15) this.reply.writePostOpAttr(writer, firstStat);
    else this.reply.writeWccData(writer, firstStat);
    this.reply.writeWccData(writer, secondStat);
    return writer.build();
  }

  async handleMount(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    switch (call.proc) {
      case 0:
        return writer.build();
      case 1: {
        const dirpath = call.args.string(1024);
        if (dirpath !== this.mount_path) {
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

  async handleNfs(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    if (call.proc === 0) return reply.accepted(ACCEPT_SUCCESS).build();
    if (call.proc > 21) return procUnavail(call);
    if (MUTATING_PROCS.includes(call.proc)) return this.handleMutating(call, reply);
    return this.dispatchReadProc(call, reply);
  }

  dispatchReadProc(call: RpcCall, reply: RpcReply): Promise<Uint8Array> | Uint8Array {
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
}
