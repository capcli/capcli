import { DiagCode, canonicalizeJcs, fromEntries, isArrayOf, isJcsObject, sha256HexPure } from "@capcli/protocol";
import type { JcsObject, JcsValue, RegistryFieldClass, SchemaNode } from "@capcli/protocol";
import { nowMs, sleepMs } from "@capcli/runtime";
import { jsonCodec } from "./codec-json.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import { assertValidValue, partialSchemaNode } from "./codec.core.js";
import { CodecError } from "./codec.core.js";
import {
  NFS3ERR_EXIST,
  NFS3ERR_FBIG,
  NFS3ERR_INVAL,
  NFS3ERR_IO,
  NFS3ERR_JUKEBOX,
  NFS3ERR_NOENT,
  NFS3ERR_NOTDIR,
  NFS3ERR_PERM,
  NFS3ERR_ROFS,
  NFS3ERR_STALE,
  exitCodeForDiag,
  nfsStatusForDiag,
} from "./errno.core.js";
import type { FsStateIndex, IndexRow } from "./index-state.wire.js";
import { isRwMount, resolveMapper, validateMountConfig } from "./mount-config.core.js";
import type { CellMapper, CellMountConfig, MountConfig } from "./mount-config.core.js";
import { FsNamespaceError, decodePk, encodePk, isWindowsReservedStem } from "./namespace.wire.js";
import type { CellFormat, FsNamespace, FsNode, WriteBufferStore } from "./namespace.wire.js";
import { isPickFieldClass, isStripFieldClass, ownValue } from "./schema.core.js";
import { asTransportError } from "./transport.core.js";
import { FsTransportError } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export const DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES = 4194304;

export interface WritePlaneOptions {
  readonly baselineTtlMs?: number | undefined;
  readonly maxBufferBytes?: number | undefined;
  readonly maxBuffers?: number | undefined;
  readonly maxTotalBufferBytes?: number | undefined;
  readonly barrierAttempts?: number | undefined;
  readonly barrierSleepMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

export class FsWriteError extends FsNamespaceError {
  readonly code: string;
  readonly exitCode: number;
  readonly remedy: string;
  readonly nextCommand: string;

  constructor(nfsStatus: number, code: string, exitCode: number, remedy: string, nextCommand: string) {
    super(nfsStatus, remedy);
    this.name = "FsWriteError";
    this.code = code;
    this.exitCode = exitCode;
    this.remedy = remedy;
    this.nextCommand = nextCommand;
  }
}

interface Baseline {
  readonly epoch: number;
  readonly doc: JcsValue;
  readonly hash: string;
  readonly capturedAt: number;
}

interface TargetRef {
  readonly cellType: string;
  readonly partitionKey: string;
  readonly path: string;
}

const joinPath = (dirPath: string, name: string): string => (dirPath === "/" ? `/${name}` : `${dirPath}/${name}`);

const lenient = { validate: (): readonly string[] => [] };
const seedJson = jsonCodec<JcsValue>(lenient);
const seedYaml = yamlCodec<JcsValue>(lenient);
const strictJson = jsonCodec<JcsValue>();
const strictYaml = yamlCodec<JcsValue>();

type EmitOp = "create" | "update" | "delete";

interface EmitInput {
  readonly ref: TargetRef;
  readonly op: EmitOp;
  readonly prev: JcsValue | null;
  readonly next: JcsValue | null;
}

export class FsWritePlane implements WriteBufferStore {
  private readonly index: FsStateIndex;
  private readonly namespace: FsNamespace;
  private readonly invoker: RpcInvoker;
  private readonly mounts: MountConfig;
  private readonly baselineTtlMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxBuffers: number;
  private readonly maxTotalBufferBytes: number;
  private readonly pathLocks = new Map<string, Promise<void>>();
  private readonly barrierAttempts: number;
  private readonly barrierSleepMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly buffers = new Map<string, Uint8Array>();
  private readonly baselines = new Map<string, Baseline>();
  private readonly flushedLengths = new Map<string, number>();
  private seenGeneration: number;

  constructor(index: FsStateIndex, namespace: FsNamespace, invoker: RpcInvoker, mounts: MountConfig, options: WritePlaneOptions = {}) {
    this.index = index;
    this.namespace = namespace;
    this.invoker = invoker;
    this.mounts = mounts;
    validateMountConfig(mounts, index.schema);
    this.baselineTtlMs = options.baselineTtlMs ?? 60000;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES;
    this.maxBuffers = options.maxBuffers ?? 1024;
    this.maxTotalBufferBytes = options.maxTotalBufferBytes ?? 67108864;
    this.barrierAttempts = options.barrierAttempts ?? 50;
    this.barrierSleepMs = options.barrierSleepMs ?? 20;
    const bounded: readonly (readonly [string, number, number, number])[] = [
      ["baselineTtlMs", this.baselineTtlMs, 1, 86400000],
      ["maxBufferBytes", this.maxBufferBytes, 1, 268435456],
      ["maxBuffers", this.maxBuffers, 1, 65536],
      ["maxTotalBufferBytes", this.maxTotalBufferBytes, 1, 1073741824],
      ["barrierAttempts", this.barrierAttempts, 1, 10000],
      ["barrierSleepMs", this.barrierSleepMs, 0, 60000],
    ];
    for (const [name, value, min, max] of bounded)
      if (!Number.isInteger(value) || value < min || value > max)
        throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, `${name} must be an integer ${min}..${max}`);
    this.now = options.now ?? nowMs;
    this.sleep = options.sleep ?? sleepMs;
    this.seenGeneration = index.generation;
    namespace.attachWriteStore(this);
  }

  bufferBytes(path: string): Uint8Array | undefined {
    return this.buffers.get(path);
  }

  bufferNames(cellType: string): readonly string[] {
    const prefix = `/${cellType}/`;
    const names: string[] = [];
    for (const path of this.buffers.keys()) if (path.startsWith(prefix)) names.push(path.slice(prefix.length));
    return names.sort();
  }

  private totalBufferBytes(): number {
    let total = 0;
    for (const buffer of this.buffers.values()) total += buffer.length;
    return total;
  }

  private assertBufferCapacity(path: string, nextLength: number): void {
    const existing = this.buffers.get(path);
    if (existing === undefined && this.buffers.size >= this.maxBuffers)
      this.fail(
        path,
        NFS3ERR_FBIG,
        "E_TOO_LARGE",
        1,
        `write buffer count cap ${this.maxBuffers} reached; flush or remove a buffered file first`,
      );
    const total = this.totalBufferBytes() - (existing?.length ?? 0) + nextLength;
    if (total > this.maxTotalBufferBytes)
      this.fail(path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `total write buffer bytes ${total} exceeds ${this.maxTotalBufferBytes}`);
  }

  private setBuffer(path: string, bytes: Uint8Array): void {
    this.assertBufferCapacity(path, bytes.length);
    this.buffers.set(path, bytes);
  }

  private async withPathLocks<Value>(paths: readonly string[], run: () => Promise<Value>): Promise<Value> {
    const ordered = [...new Set(paths)].sort();
    const releases: (() => void)[] = [];
    try {
      for (const path of ordered) {
        const prior = this.pathLocks.get(path) ?? Promise.resolve();
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const chained = prior.then(() => gate);
        this.pathLocks.set(path, chained);
        await prior;
        releases.push(() => {
          release();
          if (this.pathLocks.get(path) === chained) this.pathLocks.delete(path);
        });
      }
      return await run();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  private syncGeneration(): void {
    if (this.seenGeneration === this.index.generation) return;
    this.seenGeneration = this.index.generation;
    this.baselines.clear();
  }

  onBaseline(node: FsNode): void {
    this.syncGeneration();
    if (node.kind !== "row_file" || node.cellType === undefined || node.partitionKey === undefined) return;
    if (!this.isRw(node.cellType)) return;
    if (this.buffers.has(node.path)) return;
    const row = this.index.get(node.cellType, node.partitionKey);
    if (row === undefined || row.doc === null || row.deletedAt !== null) return;
    if (!this.baselines.has(node.path) && this.baselines.size >= 4096) {
      const oldest = this.baselines.keys().next().value;
      if (oldest !== undefined) this.baselines.delete(oldest);
    }
    this.baselines.set(node.path, {
      epoch: row.stateEpoch,
      doc: row.doc,
      hash: sha256HexPure(canonicalizeJcs(row.doc)),
      capturedAt: this.now(),
    });
  }

  isRw(cellType: string | undefined): boolean {
    return isRwMount(this.mounts, cellType);
  }

  configFor(cellType: string): CellMountConfig | undefined {
    return ownValue(this.mounts, cellType);
  }

  private fail(path: string, nfsStatus: number, code: string, exitCode: number, remedy: string, nextCommand?: string): never {
    const next = nextCommand ?? `cat ${path}`;
    this.namespace.setLastError({ code, exit_code: exitCode, path, remedy, next_command: next });
    throw new FsWriteError(nfsStatus, code, exitCode, remedy, next);
  }

  private failTransport(path: string, error: FsTransportError): never {
    const remedy =
      error.code === DiagCode.E_STALE_FENCE && error.expected !== undefined && error.actual !== undefined
        ? `${error.remedy ?? error.message} (expected_epoch ${error.expected}, live epoch ${error.actual}); re-read the file before writing`
        : (error.remedy ?? error.message);
    this.fail(
      path,
      nfsStatusForDiag(error.code, error.exitCode),
      error.code,
      exitCodeForDiag(error.code, error.exitCode),
      remedy,
      error.nextCommand,
    );
  }

  private failReadOnly(path: string): never {
    return this.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${path} is read-only`);
  }

  private failInvalid(path: string, remedy: string): never {
    return this.fail(path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, remedy);
  }

  private failUnmapped(path: string, remedy: string): never {
    return this.fail(path, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, remedy);
  }

  private failNonCanonical(path: string): never {
    return this.failInvalid(path, `${path} is not a canonical row file name`);
  }

  private failCodec(path: string, error: unknown, context: string): never {
    if (error instanceof CodecError) return this.failInvalid(path, `${context}: ${error.message}`);
    throw error;
  }

  private requireBaseline(ref: TargetRef, row: IndexRow, action: "removing" | "writing"): Baseline {
    const baseline = this.baselineFor(ref);
    const stale = (detail: string): never => {
      this.baselines.delete(ref.path);
      return this.fail(ref.path, NFS3ERR_STALE, DiagCode.E_STALE_FENCE, 4, `${detail}; re-read the file before ${action} it`);
    };
    if (baseline === undefined) return stale(`missing read baseline for ${ref.path}`);
    if (baseline.epoch !== row.stateEpoch)
      stale(`stale read baseline for ${ref.path} (expected_epoch ${baseline.epoch}, live epoch ${row.stateEpoch})`);
    return baseline;
  }

  private requireMapper(ref: TargetRef, op: EmitOp, mapper: CellMapper | undefined): CellMapper {
    if (mapper === undefined)
      return this.failUnmapped(
        ref.path,
        `no ${op} mapper configured for rw cell ${ref.cellType}; valid messages: ${this.validMessages(ref.cellType)}`,
      );
    return mapper;
  }

  targetRefForPath(path: string): TargetRef | null {
    const parts = path.split("/").filter((part) => part.length > 0);
    const [cellType, name] = parts;
    if (parts.length !== 2 || cellType === undefined || name === undefined) return null;
    if (!this.isRw(cellType)) return null;
    const format = this.namespace.formatFor(cellType);
    const suffix = `.${format}`;
    if (!name.endsWith(suffix)) return null;
    const pk = decodePk(name.slice(0, -suffix.length));
    if (pk === null || pk.length === 0 || encodePk(pk) !== name.slice(0, -suffix.length)) return null;
    return { cellType, partitionKey: pk, path };
  }

  targetPath(cellType: string, partitionKey: string): string {
    return `/${cellType}/${encodePk(partitionKey)}.${this.namespace.formatFor(cellType)}`;
  }

  private liveRow(ref: TargetRef): IndexRow | undefined {
    const row = this.index.get(ref.cellType, ref.partitionKey);
    return row !== undefined && row.doc !== null && row.deletedAt === null && !row.evicted && !row.orphan ? row : undefined;
  }

  private baselineFor(ref: TargetRef): Baseline | undefined {
    this.syncGeneration();
    const baseline = this.baselines.get(ref.path);
    if (baseline === undefined) return undefined;
    if (this.now() - baseline.capturedAt > this.baselineTtlMs) {
      this.baselines.delete(ref.path);
      return undefined;
    }
    return baseline;
  }

  private seedFor(cellType: string, partitionKey: string): Uint8Array {
    const row = this.index.get(cellType, partitionKey);
    if (row === undefined || row.doc === null) return new Uint8Array(0);
    const schema = this.stateSchema(cellType);
    return this.namespace.formatFor(cellType) === "yaml" ? seedYaml.encode(row.doc, schema) : seedJson.encode(row.doc, schema);
  }

  private createSeed(dir: FsNode, existing: FsNode | null): Uint8Array {
    if (existing === null || existing.kind !== "row_file" || dir.cellType === undefined || existing.partitionKey === undefined)
      return new Uint8Array(0);
    return this.seedFor(dir.cellType, existing.partitionKey);
  }

  private resizeBuffer(path: string, size: number): void {
    const buffer = this.buffers.get(path);
    if (buffer === undefined) return;
    const next = new Uint8Array(size);
    next.set(buffer.slice(0, size), 0);
    this.setBuffer(path, next);
  }

  private nonCanonicalRowName(cellType: string, name: string): boolean {
    const suffix = `.${this.namespace.formatFor(cellType)}`;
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
      this.failInvalid(path, `${path} is a reserved entry name on this filesystem`);
  }

  private assertCreateAllowed(dir: FsNode, name: string, path: string): void {
    this.assertNotReservedName(name, path);
    if (!dir.isDir) this.fail(path, NFS3ERR_NOTDIR, "E_NOTDIR", 1, `${dir.path} is not a directory`);
    if (dir.kind !== "cell_dir" || !this.isRw(dir.cellType))
      this.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${dir.path} is read-only; configure the cell rw in mount config to write`);
    if (dir.cellType !== undefined && this.nonCanonicalRowName(dir.cellType, name))
      this.failInvalid(path, `${path} is not a canonical row file name; partition keys are percent-escaped in row file names`);
  }

  create(dir: FsNode, name: string, mode: number, size?: number): FsNode {
    const path = joinPath(dir.path, name);
    this.assertCreateAllowed(dir, name, path);
    this.flushedLengths.delete(path);
    const existing = this.namespace.resolvePath(path);
    const buffered = this.buffers.has(path);
    if ((mode === 1 || mode === 2) && (existing !== null || buffered))
      this.fail(path, NFS3ERR_EXIST, "E_EXIST", 1, `${path} already exists`);
    if (!buffered) this.setBuffer(path, this.createSeed(dir, existing));
    if (size !== undefined) this.resizeBuffer(path, size);
    const node = this.namespace.resolvePath(path);
    if (node === null) this.fail(path, NFS3ERR_IO, DiagCode.E_IO_UPSTREAM, 5, `buffer for ${path} did not resolve`);
    return node;
  }

  private stateSchema(cellType: string): SchemaNode {
    const cell = ownValue(this.index.schema?.cells, cellType);
    if (cell === undefined || cell.state_schema === null) {
      const properties = fromEntries(
        Object.keys(cell?.field_classes ?? {}).map((key): readonly [string, SchemaNode] => [key, { kind: "opaque", meta: {} }]),
      );
      return { kind: "object", properties, required: [], additional_properties: false, meta: {} };
    }
    return cell.state_schema;
  }

  private ensureBuffer(node: FsNode): Uint8Array {
    const existing = this.buffers.get(node.path);
    if (existing !== undefined) return existing;
    if (node.kind === "row_file" && this.isRw(node.cellType)) {
      const seed =
        node.cellType !== undefined && node.partitionKey !== undefined ? this.seedFor(node.cellType, node.partitionKey) : new Uint8Array(0);
      this.setBuffer(node.path, seed);
      return seed;
    }
    this.failReadOnly(node.path);
  }

  private isFlushedTrailingWhitespace(node: FsNode, offset: number, data: Uint8Array): boolean {
    const flushedLength = this.flushedLengths.get(node.path);
    if (flushedLength === undefined || offset !== flushedLength) return false;
    if (this.buffers.has(node.path) || this.targetRefForPath(node.path) === null) return false;
    return data.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d);
  }

  async write(node: FsNode, offset: number, data: Uint8Array, stableHow: number): Promise<{ count: number; committed: boolean }> {
    if (node.isDir) this.fail(node.path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, `${node.path} is a directory`);
    if (this.isFlushedTrailingWhitespace(node, offset, data)) return { count: data.length, committed: true };
    const flushedLength = this.flushedLengths.get(node.path);
    if (flushedLength !== undefined && offset <= flushedLength) this.flushedLengths.delete(node.path);
    const buffer = this.ensureBuffer(node);
    const end = offset + data.length;
    if (end > this.maxBufferBytes)
      this.fail(node.path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `write buffer for ${node.path} exceeds ${this.maxBufferBytes} bytes`);
    const next = new Uint8Array(Math.max(buffer.length, end));
    next.set(buffer, 0);
    next.set(data, offset);
    this.setBuffer(node.path, next);
    if (stableHow >= 1 && this.targetRefForPath(node.path) !== null && end >= next.length) {
      const flushed = await this.flush(node.path, "write", true);
      return { count: data.length, committed: flushed };
    }
    return { count: data.length, committed: false };
  }

  setattr(node: FsNode, size: number | undefined): void {
    if (size === undefined) {
      if (node.kind === "buffer_file" || (node.kind === "row_file" && this.isRw(node.cellType))) return;
      this.failReadOnly(node.path);
    }
    if (size > this.maxBufferBytes)
      this.fail(node.path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `size for ${node.path} exceeds ${this.maxBufferBytes} bytes`);
    this.ensureBuffer(node);
    this.resizeBuffer(node.path, size);
  }

  async commit(node: FsNode): Promise<void> {
    if (this.targetRefForPath(node.path) === null) {
      if (node.cellType !== undefined && this.isRw(node.cellType) && this.nonCanonicalRowName(node.cellType, node.name))
        this.failNonCanonical(node.path);
      if (this.buffers.has(node.path)) return;
      this.failReadOnly(node.path);
    }
    if (!this.buffers.has(node.path)) return;
    await this.flush(node.path, "commit");
  }

  private renameBufferOnly(fromDir: FsNode, fromPath: string, fromBuffer: Uint8Array, toDir: FsNode, toName: string, toPath: string): void {
    if (toDir.cellType !== undefined && this.isRw(toDir.cellType) && this.nonCanonicalRowName(toDir.cellType, toName))
      this.failNonCanonical(toPath);
    if (toDir.kind === "cell_dir" && this.isRw(toDir.cellType) && fromDir.cellType === toDir.cellType) {
      this.buffers.delete(fromPath);
      this.buffers.set(toPath, fromBuffer);
      return;
    }
    this.failUnmapped(toPath, `rename target ${toPath} is not a rw cell row file`);
  }

  async rename(fromDir: FsNode, fromName: string, toDir: FsNode, toName: string): Promise<void> {
    const fromPath = joinPath(fromDir.path, fromName);
    const toPath = joinPath(toDir.path, toName);
    this.assertNotReservedName(toName, toPath);
    return this.withPathLocks([fromPath, toPath], () => this.renameLocked(fromDir, fromName, toDir, toName, fromPath, toPath));
  }

  private async renameLocked(
    fromDir: FsNode,
    _fromName: string,
    toDir: FsNode,
    toName: string,
    fromPath: string,
    toPath: string,
  ): Promise<void> {
    const fromBuffer = this.buffers.get(fromPath);
    const toRef = this.targetRefForPath(toPath);
    if (fromBuffer === undefined) {
      const fromNode = this.namespace.resolvePath(fromPath);
      if (fromNode === null) this.fail(fromPath, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${fromPath}`);
      this.failUnmapped(
        fromPath,
        `rename of committed ${fromPath} to ${toPath} is not atomic and has no mapper; write the target file and remove the source instead`,
      );
    }
    if (toRef === null) {
      this.renameBufferOnly(fromDir, fromPath, fromBuffer, toDir, toName, toPath);
      return;
    }
    if (fromDir.cellType !== toRef.cellType) this.failUnmapped(toPath, `cross-cell rename ${fromPath} -> ${toPath} has no mapper`);
    const priorTarget = this.buffers.get(toPath);
    this.buffers.delete(fromPath);
    this.buffers.set(toPath, fromBuffer);
    try {
      await this.flushLocked(toPath, "rename");
    } catch (error) {
      const retained = this.buffers.get(toPath);
      if (retained !== undefined) {
        this.buffers.delete(toPath);
        if (priorTarget !== undefined) this.buffers.set(toPath, priorTarget);
        this.buffers.set(fromPath, retained);
      }
      throw error;
    }
  }

  async remove(dir: FsNode, name: string): Promise<void> {
    const path = joinPath(dir.path, name);
    return this.withPathLocks([path], () => this.removeLocked(dir, name, path));
  }

  private async removeLocked(_dir: FsNode, _name: string, path: string): Promise<void> {
    if (this.buffers.has(path) && this.targetRefForPath(path) === null) {
      this.buffers.delete(path);
      this.namespace.clearLastError();
      return;
    }
    const ref = this.targetRefForPath(path);
    if (ref === null) {
      const node = this.namespace.resolvePath(path);
      if (node === null) this.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
      this.failReadOnly(path);
    }
    const row = this.liveRow(ref);
    if (row === undefined) {
      if (this.buffers.delete(path)) {
        this.namespace.clearLastError();
        return;
      }
      this.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
    }
    const baseline = this.requireBaseline(ref, row, "removing");
    await this.emitMapped({ ref, op: "delete", prev: baseline.doc, next: null, expectedEpoch: baseline.epoch, intentOp: "remove" });
    this.buffers.delete(path);
    this.baselines.delete(path);
  }

  private requireConfig(ref: TargetRef): CellMountConfig {
    const config = ownValue(this.mounts, ref.cellType);
    if (config === undefined) this.failUnmapped(ref.path, `${ref.path} is not a rw cell row file`);
    return config;
  }

  private validMessages(cellType: string): string {
    return (
      Object.keys(ownValue(this.index.schema?.cells, cellType)?.messages ?? {})
        .sort()
        .join(", ") || "none"
    );
  }

  private mapperFor(ref: TargetRef, config: CellMountConfig, isCreate: boolean): CellMapper {
    const op: EmitOp = isCreate ? "create" : "update";
    return this.requireMapper(ref, op, config[op]);
  }

  private isHeldInvalid(error: unknown, holdInvalid: boolean): boolean {
    if (!holdInvalid || !(error instanceof FsWriteError) || error.nfsStatus !== NFS3ERR_INVAL) return false;
    this.namespace.clearLastError();
    return true;
  }

  private decodeOrHold(ref: TargetRef, buffer: Uint8Array, config: CellMountConfig, holdInvalid: boolean): JcsValue | null {
    try {
      return this.decodeBuffer(ref, buffer, config);
    } catch (error) {
      if (this.isHeldInvalid(error, holdInvalid)) return null;
      throw error;
    }
  }

  private fenceFor(ref: TargetRef, row: IndexRow | undefined): { readonly expectedEpoch: number; readonly prev: JcsValue | null } {
    if (row === undefined) return { expectedEpoch: this.index.expectedEpochFor(ref.cellType, ref.partitionKey), prev: null };
    const baseline = this.requireBaseline(ref, row, "writing");
    return { expectedEpoch: baseline.epoch, prev: baseline.doc };
  }

  async flush(path: string, op: string, holdInvalid = false): Promise<boolean> {
    return this.withPathLocks([path], () => this.flushLocked(path, op, holdInvalid));
  }

  private async flushLocked(path: string, op: string, holdInvalid = false): Promise<boolean> {
    this.syncGeneration();
    const ref = this.targetRefForPath(path);
    if (ref === null) this.failUnmapped(path, `${path} is not a rw cell row file`);
    const buffer = this.buffers.get(path);
    if (buffer === undefined) return false;
    validateMountConfig(this.mounts, this.index.schema);
    const config = this.requireConfig(ref);
    const row = this.liveRow(ref);
    const isCreate = row === undefined;
    const mapper = this.mapperFor(ref, config, isCreate);
    const next = this.decodeOrHold(ref, buffer, config, holdInvalid);
    if (next === null) return false;
    const fence = this.fenceFor(ref, row);
    try {
      await this.emitMapped({
        ref,
        op: isCreate ? "create" : "update",
        prev: fence.prev,
        next,
        expectedEpoch: fence.expectedEpoch,
        intentOp: op,
        mapperOverride: mapper,
      });
    } catch (error) {
      if (this.isHeldInvalid(error, holdInvalid)) return false;
      throw error;
    }
    if (this.buffers.get(path) === buffer) {
      this.buffers.delete(path);
      if (!this.flushedLengths.has(path) && this.flushedLengths.size >= 4096) {
        const oldest = this.flushedLengths.keys().next().value;
        if (oldest !== undefined) this.flushedLengths.delete(oldest);
      }
      this.flushedLengths.set(path, buffer.length);
    }
    this.baselines.delete(path);
    return true;
  }

  private decodeBytes(
    ref: TargetRef,
    buffer: Uint8Array,
    format: CellFormat,
    config: CellMountConfig,
  ): JcsValue | readonly JcsValue[] | undefined {
    const codec = format === "yaml" ? strictYaml : strictJson;
    const stateSchema = this.stateSchema(ref.cellType);
    const schema = config.partial === true ? partialSchemaNode(stateSchema) : stateSchema;
    try {
      return codec.decode?.(buffer, schema);
    } catch (error) {
      return this.failCodec(ref.path, error, `invalid ${format} for ${ref.path}`);
    }
  }

  private assertWritableValue(
    ref: TargetRef,
    classes: Readonly<Record<string, RegistryFieldClass>>,
    path: string,
    value: JcsValue,
    ancestorPick: boolean,
  ): void {
    const fieldClass = path.length === 0 ? undefined : ownValue(classes, path);
    const reject = (): never =>
      this.failInvalid(
        ref.path,
        `field ${JSON.stringify(path)} in ${ref.path} is not a writable key|identity|semantic field of ${ref.cellType}`,
      );
    if (isStripFieldClass(fieldClass)) reject();
    const pick = ancestorPick || isPickFieldClass(fieldClass);
    if (isArrayOf<JcsValue>(value)) {
      for (const item of value) this.assertWritableValue(ref, classes, path, item, pick);
      return;
    }
    if (isJcsObject(value)) {
      for (const [key, child] of Object.entries(value))
        this.assertWritableValue(ref, classes, path.length === 0 ? key : `${path}.${key}`, child, pick);
      return;
    }
    if (!pick) reject();
  }

  private assertWritableFields(ref: TargetRef, decoded: JcsObject): void {
    const classes = ownValue(this.index.schema?.cells, ref.cellType)?.field_classes ?? {};
    this.assertWritableValue(ref, classes, "", decoded, false);
  }

  private decodeBuffer(ref: TargetRef, buffer: Uint8Array, config: CellMountConfig): JcsValue {
    const format = this.namespace.formatFor(ref.cellType);
    const decoded = this.decodeBytes(ref, buffer, format, config);
    if (!isJcsObject(decoded)) this.failInvalid(ref.path, `${ref.path} must contain a JSON/YAML object document`);
    this.assertWritableFields(ref, decoded);
    return decoded;
  }

  private resolveEmitMessage(
    input: EmitInput,
    config: CellMountConfig,
    mapperOverride: CellMapper | undefined,
  ): readonly [string, JcsValue] {
    const { ref, op, prev, next } = input;
    const mapper = this.requireMapper(ref, op, mapperOverride ?? config[op]);
    let message: string;
    let mappedPayload: JcsValue;
    try {
      [message, mappedPayload] = resolveMapper(mapper, op, prev, next);
    } catch (error) {
      this.failUnmapped(ref.path, `mapper for ${ref.cellType}.${op} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const messageSchema = ownValue(ownValue(this.index.schema?.cells, ref.cellType)?.messages, message);
    if (messageSchema === undefined)
      this.failUnmapped(
        ref.path,
        `mapper for ${ref.cellType}.${op} names message ${JSON.stringify(message)} absent from bundle.schema messages: ${this.validMessages(ref.cellType)}`,
      );
    try {
      return [message, assertValidValue(messageSchema.schema, mappedPayload)];
    } catch (error) {
      return this.failCodec(ref.path, error, `payload for ${ref.cellType}.${message} is invalid`);
    }
  }

  private async attemptEmit(target: string, payload: JcsValue, intent: string, epoch: number): Promise<JcsObject> {
    const dedupKey = sha256HexPure(`${target}${epoch}${canonicalizeJcs(payload)}`);
    const raw = await this.invoker.invoke("emit", {
      target,
      payload,
      expected_epoch: epoch,
      dedup_key: dedupKey,
      intent,
      wait: true,
    });
    if (!isJcsObject(raw)) throw new FsTransportError(DiagCode.E_IO_UPSTREAM, "emit response is not an object");
    const errorCode = raw["error_code"];
    const waitStatus = raw["wait_status"];
    if (typeof errorCode === "string" && errorCode.length > 0) {
      const reason = typeof raw["reason"] === "string" ? raw["reason"] : undefined;
      throw new FsTransportError(errorCode, reason ?? errorCode, reason);
    }
    if (waitStatus !== undefined && waitStatus !== "settled")
      throw new FsTransportError(DiagCode.E_WAIT_PARKED, `emit wait_status ${String(waitStatus)} for ${target}`);
    return raw;
  }

  private async emitWithRetry(input: {
    readonly ref: TargetRef;
    readonly op: EmitOp;
    readonly config: CellMountConfig;
    readonly target: string;
    readonly payload: JcsValue;
    readonly intent: string;
    readonly expectedEpoch: number;
  }): Promise<JcsObject> {
    const { ref, op, config, target, payload, intent, expectedEpoch } = input;
    try {
      return await this.attemptEmit(target, payload, intent, expectedEpoch);
    } catch (error) {
      const transport = asTransportError(error);
      const actual = transport.actual !== undefined ? Number(transport.actual) : Number.NaN;
      if (
        transport.code === DiagCode.E_STALE_FENCE &&
        op === "create" &&
        config.recreate === true &&
        Number.isInteger(actual) &&
        actual >= 0
      ) {
        try {
          return await this.attemptEmit(target, payload, intent, actual);
        } catch (retryError) {
          this.baselines.delete(ref.path);
          return this.failTransport(ref.path, asTransportError(retryError));
        }
      }
      if (transport.code === DiagCode.E_STALE_FENCE || nfsStatusForDiag(transport.code, transport.exitCode) === NFS3ERR_STALE)
        this.baselines.delete(ref.path);
      return this.failTransport(ref.path, transport);
    }
  }

  private async awaitBarrier(ref: TargetRef, target: string, commitSeq: number): Promise<void> {
    let reached = this.index.cursor >= commitSeq;
    for (let attemptIndex = 0; !reached && attemptIndex < this.barrierAttempts; attemptIndex += 1) {
      try {
        await this.index.syncOnce();
      } catch (error) {
        this.fail(
          ref.path,
          NFS3ERR_JUKEBOX,
          DiagCode.E_IO_UPSTREAM,
          5,
          `emit for ${target} committed at commit_seq ${commitSeq} but index sync failed: ${asTransportError(error).message}; next read returns committed truth`,
        );
      }
      reached = this.index.cursor >= commitSeq;
      if (!reached && attemptIndex + 1 < this.barrierAttempts) await this.sleep(this.barrierSleepMs);
    }
    if (!reached)
      this.fail(
        ref.path,
        NFS3ERR_JUKEBOX,
        DiagCode.E_IO_UPSTREAM,
        5,
        `emit for ${target} committed at commit_seq ${commitSeq} but index cursor ${this.index.cursor} did not reach it in ${this.barrierAttempts} sync attempts; next read returns committed truth`,
      );
  }

  private async emitMapped(
    input: EmitInput & {
      readonly expectedEpoch: number;
      readonly intentOp: string;
      readonly mapperOverride?: CellMapper | undefined;
    },
  ): Promise<void> {
    const { ref, op } = input;
    const config = this.requireConfig(ref);
    const [message, payload] = this.resolveEmitMessage(input, config, input.mapperOverride);
    const target = `${ref.cellType}:${ref.partitionKey}.${message}`;
    const intent = `fs:${input.intentOp}:${ref.path}`;
    const result = await this.emitWithRetry({ ref, op, config, target, payload, intent, expectedEpoch: input.expectedEpoch });
    if (result["deduplicated"] !== true) {
      const commitSeq = result["commit_seq"];
      if (typeof commitSeq === "number" && Number.isInteger(commitSeq)) await this.awaitBarrier(ref, target, commitSeq);
    }
    this.namespace.clearLastError();
  }
}
