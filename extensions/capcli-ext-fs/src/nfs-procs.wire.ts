import { DiagCode, utf8Bytes } from "@capcli/protocol";
import {
  FsDiagError,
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
import type { FsNode, FsNodeStat } from "./namespace-nodes.core.js";
import type { FsNamespace } from "./namespace.wire.js";
import type { FsWritePlane } from "./write-plane.wire.js";
import { ACCEPT_PROC_UNAVAIL, ACCEPT_SUCCESS, RpcReply, type XdrReader, XdrWriter } from "./xdr.wire.js";
import type { RpcCall } from "./xdr.wire.js";

const RTMAX = 1048576;
const ACCESS_READ = 0x0001;
const ACCESS_LOOKUP = 0x0002;
const ACCESS_MODIFY = 0x0004;
const ACCESS_EXTEND = 0x0008;
const ACCESS_DELETE = 0x0010;
const ACCESS_EXECUTE = 0x0020;

const writeTime = (writer: XdrWriter, sec: number, nsec: number): void => {
  writer.uint32(sec >>> 0).uint32(nsec >>> 0);
};

const writeStatTimes = (writer: XdrWriter, stat: FsNodeStat, count: number): void => {
  for (let index = 0; index < count; index += 1) writeTime(writer, stat.mtime_sec, stat.mtime_nsec);
};

export const procUnavail = (call: RpcCall): Uint8Array => new RpcReply(call.xid).accepted(ACCEPT_PROC_UNAVAIL).build();

const grantedAccess = (node: FsNode, rw: boolean): number => {
  if (node.is_dir) return ACCESS_READ | ACCESS_LOOKUP | (rw ? ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE : 0);
  if (rw && (node.kind === "row_file" || node.kind === "buffer_file")) return ACCESS_READ | ACCESS_MODIFY | ACCESS_EXTEND | ACCESS_DELETE;
  return ACCESS_READ;
};

export class FsNfsProcs {
  constructor(
    readonly namespace: FsNamespace,
    readonly write_plane: FsWritePlane | null,
    readonly mount_path: string,
    protected readonly owner_uid: number,
    protected readonly owner_gid: number,
    protected readonly max_buffer_bytes: number,
  ) {}

  protected writeFattr(writer: XdrWriter, stat: FsNodeStat): void {
    writer
      .uint32(stat.node.is_dir ? 2 : 1)
      .uint32(stat.mode)
      .uint32(stat.nlink)
      .uint32(this.owner_uid)
      .uint32(this.owner_gid)
      .uint64(BigInt(stat.size))
      .uint64(BigInt(stat.size))
      .uint32(0)
      .uint32(0)
      .uint64(stat.fsid)
      .uint64(stat.fileid);
    writeStatTimes(writer, stat, 3);
  }

  protected writePostOpAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) this.writeFattr(writer, stat);
  }

  protected writeWccData(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) {
      writer.uint64(BigInt(stat.size));
      writeStatTimes(writer, stat, 2);
    }
    this.writePostOpAttr(writer, stat);
  }

  protected async statOrNull(node: FsNode): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(node);
    } catch {
      return null;
    }
  }

  protected readHandleArg(reader: XdrReader): FsNode {
    return this.namespace.resolveHandle(reader.opaqueVariable(64));
  }

  protected statusOf(error: unknown): number {
    if (error instanceof FsDiagError) return error.nfs_status;
    return NFS3ERR_IO;
  }

  protected writeOkAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.uint32(NFS3_OK);
    this.writePostOpAttr(writer, stat);
  }

  protected statusReply(writer: XdrWriter, status: number, stat: FsNodeStat | null): Uint8Array {
    writer.uint32(status);
    this.writePostOpAttr(writer, stat);
    return writer.build();
  }

  protected errorReply(writer: XdrWriter, error: unknown, stat: FsNodeStat | null): Uint8Array {
    return this.statusReply(writer, this.statusOf(error), stat);
  }

  protected async writeOkWcc(writer: XdrWriter, node: FsNode): Promise<void> {
    writer.uint32(NFS3_OK);
    this.writeWccData(writer, await this.statOrNull(node));
  }

  protected async okWccReply(writer: XdrWriter, node: FsNode): Promise<Uint8Array> {
    await this.writeOkWcc(writer, node);
    return writer.build();
  }

  protected readDirName(call: RpcCall): { readonly dir: FsNode; readonly name: string } {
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

  protected resolveOrReply(writer: XdrWriter, handle: Uint8Array): FsNode | Uint8Array {
    try {
      return this.namespace.resolveHandle(handle);
    } catch (error) {
      return this.errorReply(writer, error, null);
    }
  }

  protected async nodeStatReply(
    writer: XdrWriter,
    handle: Uint8Array,
    fill: (node: FsNode, stat: FsNodeStat) => void,
  ): Promise<Uint8Array> {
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

  protected failWrite(node: FsNode, nfs_status: number, code: string, remedy: string): never {
    this.namespace.setLastError({ code, exit_code: 1, path: node.path, remedy, next_command: `cat ${node.path}` });
    throw new FsDiagError(code, remedy, { nfs_status, exit_code: 1, remedy, next_command: `cat ${node.path}`, reported: true });
  }

  protected async procGetattr(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    try {
      const node = this.readHandleArg(call.args);
      const stat = await this.namespace.stat(node);
      writer.uint32(NFS3_OK);
      this.writeFattr(writer, stat);
    } catch (error) {
      if (error instanceof FsDiagError && error.garbage_args) throw error;
      writer.uint32(this.statusOf(error));
    }
    return writer.build();
  }

  protected async procLookup(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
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

  protected async procAccess(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const requested = call.args.uint32();
    return this.nodeStatReply(writer, handle, (node) => {
      const granted = grantedAccess(node, this.write_plane?.isRw(node.cell_type) ?? false);
      writer.uint32(requested & granted & ~ACCESS_EXECUTE);
    });
  }

  protected async procReadlink(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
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

  protected async procRead(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const offset = call.args.uint64();
    const count = call.args.uint32();
    const node = this.resolveOrReply(writer, handle);
    if (node instanceof Uint8Array) return node;
    const stat = await this.statOrNull(node);
    if (node.is_dir) {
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

  protected readdirStartIndex(cookie: bigint, verifier: Uint8Array, currentVerifier: Uint8Array, entryCount: number): number | null {
    if (cookie !== 0n && !verifier.every((byte, index) => byte === currentVerifier[index])) return null;
    const startIndex = cookie === 0n ? 0 : Number(cookie);
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex > entryCount) return null;
    return startIndex;
  }

  protected async encodeReaddirEntry(entry: FsNode, index: number, plus: boolean): Promise<Uint8Array> {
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

  protected async encodeReaddirEntries(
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

  protected async procReaddir(call: RpcCall, writer: XdrWriter, plus: boolean): Promise<Uint8Array> {
    const handle = call.args.opaqueVariable(64);
    const cookie = call.args.uint64();
    const verifier = call.args.opaqueFixed(8);
    const dircount = call.args.uint32();
    const maxcount = call.args.uint32();
    const dir = this.resolveOrReply(writer, handle);
    if (dir instanceof Uint8Array) return dir;
    const dirStat = await this.statOrNull(dir);
    if (!dir.is_dir) {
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

  protected async procHandleStat(call: RpcCall, writer: XdrWriter, fill: (writer: XdrWriter) => void): Promise<Uint8Array> {
    return this.nodeStatReply(writer, call.args.opaqueVariable(64), () => fill(writer));
  }

  protected procFsstat(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      const totals = this.namespace.totalBytesAndFiles();
      out.uint64(BigInt(totals.bytes)).uint64(0n).uint64(0n).uint64(BigInt(totals.files)).uint64(0n).uint64(0n).uint32(0);
    });
  }

  protected procFsinfo(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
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

  protected procPathconf(call: RpcCall, writer: XdrWriter): Promise<Uint8Array> {
    return this.procHandleStat(call, writer, (out) => {
      out.uint32(1).uint32(255).bool(true).bool(true).bool(false).bool(true);
    });
  }

  protected async statForHandleBytes(handle: Uint8Array): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(this.namespace.resolveHandle(handle));
    } catch {
      return null;
    }
  }

  protected readSattr(reader: XdrReader): { readonly size: number | undefined } {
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

  protected writeVerifier(): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(this.namespace.hasRwMounts() ? 0x6361706677726974n : 0x63617066726f0000n), false);
    return out;
  }

  protected async mutSetattr(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.readHandleArg(call.args);
    const sattr = this.readSattr(call.args);
    if (call.args.bool()) {
      call.args.uint32();
      call.args.uint32();
    }
    plane.setattr(node, sattr.size);
    return this.okWccReply(writer, node);
  }

  protected async mutWrite(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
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
    if (offset > BigInt(this.max_buffer_bytes))
      this.failWrite(
        node,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        `write offset ${offset} for ${node.path} exceeds the ${this.max_buffer_bytes} byte buffer cap`,
      );
    const result = await plane.write(node, Number(offset), data, stableHow);
    await this.writeOkWcc(writer, node);
    writer
      .uint32(result.count)
      .uint32(result.committed ? 2 : 0)
      .opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  protected async mutCreate(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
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

  protected async mutRemove(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const { dir, name } = this.readDirName(call);
    await plane.remove(dir, name);
    return this.okWccReply(writer, dir);
  }

  protected async mutRename(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const from = this.readDirName(call);
    const to = this.readDirName(call);
    await plane.rename(from.dir, from.name, to.dir, to.name);
    await this.writeOkWcc(writer, from.dir);
    this.writeWccData(writer, await this.statOrNull(to.dir));
    return writer.build();
  }

  protected async mutCommit(call: RpcCall, writer: XdrWriter, plane: FsWritePlane): Promise<Uint8Array> {
    const node = this.readHandleArg(call.args);
    call.args.uint64();
    call.args.uint32();
    await plane.commit(node);
    await this.writeOkWcc(writer, node);
    writer.opaqueFixed(this.writeVerifier());
    return writer.build();
  }

  protected mutatingError(call: RpcCall, writer: XdrWriter, error: unknown): Uint8Array {
    if (!(error instanceof FsDiagError && error.reported)) {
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

  protected async handleMutating(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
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

  protected async handleMutatingRofs(call: RpcCall, writer: XdrWriter, setLastError = false): Promise<Uint8Array> {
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
