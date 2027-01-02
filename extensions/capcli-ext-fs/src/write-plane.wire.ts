import { DiagCode, joinPosix } from "@capcli/protocol";
import type { JcsValue } from "@capcli/protocol";
import { jsonCodec } from "./codec-json.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import { lenientCodecOptions } from "./codec.core.js";
import {
  FsDiagError,
  NFS3ERR_EXIST,
  NFS3ERR_FBIG,
  NFS3ERR_INVAL,
  NFS3ERR_IO,
  NFS3ERR_NOENT,
  NFS3ERR_NOTDIR,
  NFS3ERR_ROFS,
} from "./errno.core.js";
import type { CellMountConfig } from "./mount-config.core.js";
import { decodePk, encodePk, isWindowsReservedStem } from "./namespace-nodes.core.js";
import type { FsNode, WriteBufferStore } from "./namespace-nodes.core.js";
import { FsWriteEmitPlane } from "./write-emit.wire.js";
import type { TargetRef, WritePlaneArgs } from "./write-emit.wire.js";

const mountPathOf = (dirPath: string, name: string): string => {
  if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0"))
    throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, `entry name ${JSON.stringify(name)} is not a single path component`, {
      nfs_status: NFS3ERR_INVAL,
      exit_code: 1,
    });
  return `/${joinPosix(dirPath, name)}`;
};

const seedJson = jsonCodec<JcsValue>(lenientCodecOptions);
const seedYaml = yamlCodec<JcsValue>(lenientCodecOptions);

export class FsWritePlane implements WriteBufferStore {
  private readonly emit: FsWriteEmitPlane;

  constructor(...args: WritePlaneArgs) {
    this.emit = new FsWriteEmitPlane(...args);
    args[1].attachWriteStore(this);
  }

  onBaseline(node: FsNode): void {
    this.emit.onBaseline(node);
  }

  isRw(cell_type: string | undefined): boolean {
    return this.emit.isRw(cell_type);
  }

  configFor(cell_type: string): CellMountConfig | undefined {
    return this.emit.configFor(cell_type);
  }

  targetRefForPath(path: string): TargetRef | null {
    return this.emit.targetRefForPath(path);
  }

  targetPath(cell_type: string, partition_key: string): string {
    return this.emit.targetPath(cell_type, partition_key);
  }

  flush(path: string, op: string, holdInvalid = false): Promise<boolean> {
    return this.emit.flush(path, op, holdInvalid);
  }

  bufferBytes(path: string): Uint8Array | undefined {
    return this.emit.buffers.get(path);
  }

  bufferNames(cell_type: string): readonly string[] {
    const prefix = `/${cell_type}/`;
    const names: string[] = [];
    for (const path of this.emit.buffers.keys()) if (path.startsWith(prefix)) names.push(path.slice(prefix.length));
    return names.sort();
  }

  private totalBufferBytes(): number {
    let total = 0;
    for (const buffer of this.emit.buffers.values()) total += buffer.length;
    return total;
  }

  private assertBufferCapacity(path: string, nextLength: number): void {
    const existing = this.emit.buffers.get(path);
    if (existing === undefined && this.emit.buffers.size >= this.emit.max_buffers)
      this.emit.fail(
        path,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        1,
        `write buffer count cap ${this.emit.max_buffers} reached; flush or remove a buffered file first`,
      );
    const total = this.totalBufferBytes() - (existing?.length ?? 0) + nextLength;
    if (total > this.emit.max_total_buffer_bytes)
      this.emit.fail(path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `total write buffer bytes ${total} exceeds ${this.emit.max_total_buffer_bytes}`);
  }

  private setBuffer(path: string, bytes: Uint8Array): void {
    this.assertBufferCapacity(path, bytes.length);
    this.emit.buffers.set(path, bytes);
  }

  private seedFor(cell_type: string, partition_key: string): Uint8Array {
    const row = this.emit.index.get(cell_type, partition_key);
    if (row === undefined || row.doc === null) return new Uint8Array(0);
    const schema = this.emit.stateSchema(cell_type);
    return this.emit.namespace.formatFor(cell_type) === "yaml" ? seedYaml.encode(row.doc, schema) : seedJson.encode(row.doc, schema);
  }

  private createSeed(dir: FsNode, existing: FsNode | null): Uint8Array {
    if (existing === null || existing.kind !== "row_file" || dir.cell_type === undefined || existing.partition_key === undefined)
      return new Uint8Array(0);
    return this.seedFor(dir.cell_type, existing.partition_key);
  }

  private resizeBuffer(path: string, size: number): void {
    const buffer = this.emit.buffers.get(path);
    if (buffer === undefined) return;
    const next = new Uint8Array(size);
    next.set(buffer.slice(0, size), 0);
    this.setBuffer(path, next);
  }

  private nonCanonicalRowName(cell_type: string, name: string): boolean {
    const suffix = `.${this.emit.namespace.formatFor(cell_type)}`;
    if (!name.endsWith(suffix)) return false;
    const stem = name.slice(0, -suffix.length);
    const pk = decodePk(stem);
    return pk === null || pk.length === 0 || encodePk(pk) !== stem;
  }

  private assertNotReservedName(name: string, path: string): void {
    const stem = name.includes(".") ? name.slice(0, name.indexOf(".")) : name;
    if (
      name === "_all.jsonl" ||
      name === "_all.toon" ||
      name === ".last_error" ||
      isWindowsReservedStem(stem) ||
      name.endsWith(".") ||
      name.endsWith(" ")
    )
      this.emit.failInvalid(path, `${path} is a reserved entry name on this filesystem`);
  }

  private assertCreateAllowed(dir: FsNode, name: string, path: string): void {
    this.assertNotReservedName(name, path);
    if (!dir.is_dir) this.emit.fail(path, NFS3ERR_NOTDIR, "E_NOTDIR", 1, `${dir.path} is not a directory`);
    if (dir.kind !== "cell_dir" || !this.emit.isRw(dir.cell_type))
      this.emit.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${dir.path} is read-only; configure the cell rw in mount config to write`);
    if (dir.cell_type !== undefined && this.nonCanonicalRowName(dir.cell_type, name))
      this.emit.failInvalid(path, `${path} is not a canonical row file name; partition keys are percent-escaped in row file names`);
  }

  create(dir: FsNode, name: string, mode: number, size?: number): FsNode {
    const path = mountPathOf(dir.path, name);
    this.assertCreateAllowed(dir, name, path);
    this.emit.flushedLengths.delete(path);
    const existing = this.emit.namespace.resolvePath(path);
    const buffered = this.emit.buffers.has(path);
    if ((mode === 1 || mode === 2) && (existing !== null || buffered))
      this.emit.fail(path, NFS3ERR_EXIST, "E_EXIST", 1, `${path} already exists`);
    if (!buffered) this.setBuffer(path, this.createSeed(dir, existing));
    if (size !== undefined) this.resizeBuffer(path, size);
    const node = this.emit.namespace.resolvePath(path);
    if (node === null) this.emit.fail(path, NFS3ERR_IO, DiagCode.E_IO_UPSTREAM, 5, `buffer for ${path} did not resolve`);
    return node;
  }

  private ensureBuffer(node: FsNode): Uint8Array {
    const existing = this.emit.buffers.get(node.path);
    if (existing !== undefined) return existing;
    if (node.kind === "row_file" && this.emit.isRw(node.cell_type)) {
      const seed =
        node.cell_type !== undefined && node.partition_key !== undefined
          ? this.seedFor(node.cell_type, node.partition_key)
          : new Uint8Array(0);
      this.setBuffer(node.path, seed);
      return seed;
    }
    this.emit.failReadOnly(node.path);
  }

  private isFlushedTrailingWhitespace(node: FsNode, offset: number, data: Uint8Array): boolean {
    const flushedLength = this.emit.flushedLengths.get(node.path);
    if (flushedLength === undefined || offset !== flushedLength) return false;
    if (this.emit.buffers.has(node.path) || this.emit.targetRefForPath(node.path) === null) return false;
    return data.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d);
  }

  async write(node: FsNode, offset: number, data: Uint8Array, stableHow: number): Promise<{ count: number; committed: boolean }> {
    if (node.is_dir) this.emit.fail(node.path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, `${node.path} is a directory`);
    if (this.isFlushedTrailingWhitespace(node, offset, data)) return { count: data.length, committed: true };
    const flushedLength = this.emit.flushedLengths.get(node.path);
    if (flushedLength !== undefined && offset <= flushedLength) this.emit.flushedLengths.delete(node.path);
    const buffer = this.ensureBuffer(node);
    const end = offset + data.length;
    if (end > this.emit.max_buffer_bytes)
      this.emit.fail(
        node.path,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        1,
        `write buffer for ${node.path} exceeds ${this.emit.max_buffer_bytes} bytes`,
      );
    const next = new Uint8Array(Math.max(buffer.length, end));
    next.set(buffer, 0);
    next.set(data, offset);
    this.setBuffer(node.path, next);
    if (stableHow >= 1 && this.emit.targetRefForPath(node.path) !== null && end >= next.length) {
      const flushed = await this.emit.flush(node.path, "write", true);
      return { count: data.length, committed: flushed };
    }
    return { count: data.length, committed: false };
  }

  setattr(node: FsNode, size: number | undefined): void {
    if (size === undefined) {
      if (node.kind === "buffer_file" || (node.kind === "row_file" && this.emit.isRw(node.cell_type))) return;
      this.emit.failReadOnly(node.path);
    }
    if (size > this.emit.max_buffer_bytes)
      this.emit.fail(node.path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `size for ${node.path} exceeds ${this.emit.max_buffer_bytes} bytes`);
    this.ensureBuffer(node);
    this.resizeBuffer(node.path, size);
  }

  async commit(node: FsNode): Promise<void> {
    if (this.emit.targetRefForPath(node.path) === null) {
      if (node.cell_type !== undefined && this.emit.isRw(node.cell_type) && this.nonCanonicalRowName(node.cell_type, node.name))
        this.emit.failNonCanonical(node.path);
      if (this.emit.buffers.has(node.path)) return;
      this.emit.failReadOnly(node.path);
    }
    if (!this.emit.buffers.has(node.path)) return;
    await this.emit.flush(node.path, "commit");
  }

  private renameBufferOnly(fromDir: FsNode, fromPath: string, fromBuffer: Uint8Array, toDir: FsNode, toName: string, toPath: string): void {
    if (toDir.cell_type !== undefined && this.emit.isRw(toDir.cell_type) && this.nonCanonicalRowName(toDir.cell_type, toName))
      this.emit.failNonCanonical(toPath);
    if (toDir.kind === "cell_dir" && this.emit.isRw(toDir.cell_type) && fromDir.cell_type === toDir.cell_type) {
      this.emit.buffers.delete(fromPath);
      this.emit.buffers.set(toPath, fromBuffer);
      return;
    }
    this.emit.failUnmapped(toPath, `rename target ${toPath} is not a rw cell row file`);
  }

  async rename(fromDir: FsNode, fromName: string, toDir: FsNode, toName: string): Promise<void> {
    const fromPath = mountPathOf(fromDir.path, fromName);
    const toPath = mountPathOf(toDir.path, toName);
    this.assertNotReservedName(toName, toPath);
    return this.emit.withPathLocks([fromPath, toPath], () => this.renameLocked(fromDir, fromName, toDir, toName, fromPath, toPath));
  }

  private async renameLocked(
    fromDir: FsNode,
    _fromName: string,
    toDir: FsNode,
    toName: string,
    fromPath: string,
    toPath: string,
  ): Promise<void> {
    const fromBuffer = this.emit.buffers.get(fromPath);
    const toRef = this.emit.targetRefForPath(toPath);
    if (fromBuffer === undefined) {
      const fromNode = this.emit.namespace.resolvePath(fromPath);
      if (fromNode === null) this.emit.fail(fromPath, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${fromPath}`);
      this.emit.failUnmapped(
        fromPath,
        `rename of committed ${fromPath} to ${toPath} is not atomic and has no mapper; write the target file and remove the source instead`,
      );
    }
    if (toRef === null) {
      this.renameBufferOnly(fromDir, fromPath, fromBuffer, toDir, toName, toPath);
      return;
    }
    if (fromDir.cell_type !== toRef.cell_type) this.emit.failUnmapped(toPath, `cross-cell rename ${fromPath} -> ${toPath} has no mapper`);
    const priorTarget = this.emit.buffers.get(toPath);
    this.emit.buffers.delete(fromPath);
    this.emit.buffers.set(toPath, fromBuffer);
    try {
      await this.emit.flushLocked(toPath, "rename");
    } catch (error) {
      const retained = this.emit.buffers.get(toPath);
      if (retained !== undefined) {
        this.emit.buffers.delete(toPath);
        if (priorTarget !== undefined) this.emit.buffers.set(toPath, priorTarget);
        this.emit.buffers.set(fromPath, retained);
      }
      throw error;
    }
  }

  async remove(dir: FsNode, name: string): Promise<void> {
    const path = mountPathOf(dir.path, name);
    return this.emit.withPathLocks([path], () => this.removeLocked(dir, name, path));
  }

  private async removeLocked(_dir: FsNode, _name: string, path: string): Promise<void> {
    if (this.emit.buffers.has(path) && this.emit.targetRefForPath(path) === null) {
      this.emit.buffers.delete(path);
      this.emit.namespace.clearLastError();
      return;
    }
    const ref = this.emit.targetRefForPath(path);
    if (ref === null) {
      const node = this.emit.namespace.resolvePath(path);
      if (node === null) this.emit.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
      this.emit.failReadOnly(path);
    }
    const row = this.emit.liveRow(ref);
    if (row === undefined) {
      if (this.emit.buffers.delete(path)) {
        this.emit.namespace.clearLastError();
        return;
      }
      this.emit.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
    }
    const baseline = this.emit.requireBaseline(ref, row, "removing");
    await this.emit.emitMapped({ ref, op: "delete", prev: baseline.doc, next: null, expected_epoch: baseline.epoch, intent_op: "remove" });
    this.emit.buffers.delete(path);
    this.emit.baselines.delete(path);
  }
}
