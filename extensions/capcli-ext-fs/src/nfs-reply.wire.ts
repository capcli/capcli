import { DiagCode, utf8Bytes } from "@capcli/protocol";
import { FsDiagError, NFS3ERR_INVAL, NFS3ERR_IO, NFS3ERR_NAMETOOLONG, NFS3_OK } from "./errno.core.js";
import type { FsDiagCode } from "./errno.core.js";
import type { FsNode, FsNodeStat } from "./namespace-nodes.core.js";
import type { FsNamespace } from "./namespace.wire.js";
import type { RpcCall, XdrReader, XdrWriter } from "./xdr.wire.js";

export const writeTime = (writer: XdrWriter, sec: number, nsec: number): void => {
  writer.uint32(sec >>> 0).uint32(nsec >>> 0);
};

const writeStatTimes = (writer: XdrWriter, stat: FsNodeStat, count: number): void => {
  for (let index = 0; index < count; index += 1) writeTime(writer, stat.mtime_sec, stat.mtime_nsec);
};

export class FsNfsReply {
  constructor(
    readonly namespace: FsNamespace,
    readonly owner_uid: number,
    readonly owner_gid: number,
  ) {}

  writeFattr(writer: XdrWriter, stat: FsNodeStat): void {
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

  writePostOpAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) this.writeFattr(writer, stat);
  }

  writeWccData(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.bool(stat !== null);
    if (stat !== null) {
      writer.uint64(BigInt(stat.size));
      writeStatTimes(writer, stat, 2);
    }
    this.writePostOpAttr(writer, stat);
  }

  async statOrNull(node: FsNode): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(node);
    } catch {
      return null;
    }
  }

  readHandleArg(reader: XdrReader): FsNode {
    return this.namespace.resolveHandle(reader.opaqueVariable(64));
  }

  statusOf(error: unknown): number {
    if (error instanceof FsDiagError) return error.nfs_status;
    return NFS3ERR_IO;
  }

  writeOkAttr(writer: XdrWriter, stat: FsNodeStat | null): void {
    writer.uint32(NFS3_OK);
    this.writePostOpAttr(writer, stat);
  }

  statusReply(writer: XdrWriter, status: number, stat: FsNodeStat | null): Uint8Array {
    writer.uint32(status);
    this.writePostOpAttr(writer, stat);
    return writer.build();
  }

  errorReply(writer: XdrWriter, error: unknown, stat: FsNodeStat | null): Uint8Array {
    return this.statusReply(writer, this.statusOf(error), stat);
  }

  async writeOkWcc(writer: XdrWriter, node: FsNode): Promise<void> {
    writer.uint32(NFS3_OK);
    this.writeWccData(writer, await this.statOrNull(node));
  }

  async okWccReply(writer: XdrWriter, node: FsNode): Promise<Uint8Array> {
    await this.writeOkWcc(writer, node);
    return writer.build();
  }

  readDirName(call: RpcCall): { readonly dir: FsNode; readonly name: string } {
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

  resolveOrReply(writer: XdrWriter, handle: Uint8Array): FsNode | Uint8Array {
    try {
      return this.namespace.resolveHandle(handle);
    } catch (error) {
      return this.errorReply(writer, error, null);
    }
  }

  async nodeStatReply(writer: XdrWriter, handle: Uint8Array, fill: (node: FsNode, stat: FsNodeStat) => void): Promise<Uint8Array> {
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

  failWrite(node: FsNode, nfs_status: number, code: FsDiagCode, remedy: string): never {
    this.namespace.setLastError({ code, exit_code: 1, path: node.path, remedy, next_command: `cat ${node.path}` });
    throw new FsDiagError(code, remedy, { nfs_status, exit_code: 1, remedy, next_command: `cat ${node.path}`, reported: true });
  }

  async statForHandleBytes(handle: Uint8Array): Promise<FsNodeStat | null> {
    try {
      return await this.namespace.statLenient(this.namespace.resolveHandle(handle));
    } catch {
      return null;
    }
  }
}
