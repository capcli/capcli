import { DiagCode, canonicalizeJcs, isJcsObject, sha256HexPure } from "@capcli/protocol";
import type { JcsObject, JcsValue, SchemaNode } from "@capcli/protocol";
import { nowMs, sleepMs } from "@capcli/runtime";
import { jsonCodec } from "./codec-json.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import { assertValidValue } from "./codec.core.js";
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
import type { FsStateIndex, IndexRow } from "./index-state.core.js";
import { resolveMapper, validateMountConfig } from "./mount-config.core.js";
import type { CellMapper, CellMountConfig, MountConfig } from "./mount-config.core.js";
import { FsNamespaceError, decodePk, encodePk } from "./namespace.core.js";
import type { CellFormat, FsNamespace, FsNode, WriteBufferStore } from "./namespace.core.js";
import { asTransportError } from "./transport.core.js";
import { FsTransportError } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export interface WritePlaneOptions {
  readonly baselineTtlMs?: number | undefined;
  readonly maxBufferBytes?: number | undefined;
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
const json = jsonCodec<JcsValue>(lenient);
const yaml = yamlCodec<JcsValue>(lenient);
const strictJson = jsonCodec<JcsValue>();
const strictYaml = yamlCodec<JcsValue>();

export class FsWritePlane implements WriteBufferStore {
  private readonly index: FsStateIndex;
  private readonly namespace: FsNamespace;
  private readonly invoker: RpcInvoker;
  private readonly mounts: MountConfig;
  private readonly baselineTtlMs: number;
  private readonly maxBufferBytes: number;
  private readonly barrierAttempts: number;
  private readonly barrierSleepMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly buffers = new Map<string, Uint8Array>();
  private readonly baselines = new Map<string, Baseline>();

  constructor(index: FsStateIndex, namespace: FsNamespace, invoker: RpcInvoker, mounts: MountConfig, options: WritePlaneOptions = {}) {
    this.index = index;
    this.namespace = namespace;
    this.invoker = invoker;
    this.mounts = mounts;
    validateMountConfig(mounts, index.schema);
    this.baselineTtlMs = options.baselineTtlMs ?? 60000;
    this.maxBufferBytes = options.maxBufferBytes ?? 4194304;
    this.barrierAttempts = options.barrierAttempts ?? 50;
    this.barrierSleepMs = options.barrierSleepMs ?? 20;
    this.now = options.now ?? nowMs;
    this.sleep = options.sleep ?? sleepMs;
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

  onBaseline(node: FsNode): void {
    if (node.kind !== "row_file" || node.cellType === undefined || node.partitionKey === undefined) return;
    if (!this.isRw(node.cellType)) return;
    const row = this.index.get(node.cellType, node.partitionKey);
    if (row === undefined || row.doc === null || row.deletedAt !== null) return;
    this.baselines.set(node.path, {
      epoch: row.stateEpoch,
      doc: row.doc,
      hash: sha256HexPure(canonicalizeJcs(row.doc)),
      capturedAt: this.now(),
    });
  }

  isRw(cellType: string | undefined): boolean {
    return cellType !== undefined && this.mounts[cellType]?.mode === "rw";
  }

  configFor(cellType: string): CellMountConfig | undefined {
    return this.mounts[cellType];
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
    return row !== undefined && row.doc !== null && row.deletedAt === null && !row.evicted ? row : undefined;
  }

  private baselineFor(ref: TargetRef): Baseline | undefined {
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
    return this.namespace.formatFor(cellType) === "yaml" ? yaml.encode(row.doc, schema) : json.encode(row.doc, schema);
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
    this.buffers.set(path, next);
  }

  create(dir: FsNode, name: string, mode: number, size?: number): FsNode {
    const path = joinPath(dir.path, name);
    if (!dir.isDir) this.fail(path, NFS3ERR_NOTDIR, "E_NOTDIR", 1, `${dir.path} is not a directory`);
    if (dir.kind !== "cell_dir" || !this.isRw(dir.cellType))
      this.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${dir.path} is read-only; configure the cell rw in mount config to write`);
    const existing = this.namespace.resolvePath(path);
    const buffered = this.buffers.has(path);
    if ((mode === 1 || mode === 2) && (existing !== null || buffered))
      this.fail(path, NFS3ERR_EXIST, "E_EXIST", 1, `${path} already exists`);
    if (!buffered) this.buffers.set(path, this.createSeed(dir, existing));
    if (size !== undefined) this.resizeBuffer(path, size);
    const node = this.namespace.resolvePath(path);
    if (node === null) this.fail(path, NFS3ERR_IO, DiagCode.E_IO_UPSTREAM, 5, `buffer for ${path} did not resolve`);
    return node;
  }

  private stateSchema(cellType: string): SchemaNode {
    const cell = this.index.schema?.cells[cellType];
    if (cell === undefined || cell.state_schema === null) {
      const properties: Record<string, SchemaNode> = {};
      for (const key of Object.keys(cell?.field_classes ?? {})) properties[key] = { kind: "opaque", meta: {} };
      return { kind: "object", properties, required: [], additionalProperties: false, meta: {} };
    }
    return cell.state_schema;
  }

  private ensureBuffer(node: FsNode): Uint8Array {
    const existing = this.buffers.get(node.path);
    if (existing !== undefined) return existing;
    if (node.kind === "row_file" && this.isRw(node.cellType)) {
      const seed =
        node.cellType !== undefined && node.partitionKey !== undefined ? this.seedFor(node.cellType, node.partitionKey) : new Uint8Array(0);
      this.buffers.set(node.path, seed);
      return seed;
    }
    this.fail(node.path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${node.path} is read-only`);
  }

  async write(node: FsNode, offset: number, data: Uint8Array, stableHow: number): Promise<{ count: number; committed: boolean }> {
    if (node.isDir) this.fail(node.path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, `${node.path} is a directory`);
    const buffer = this.ensureBuffer(node);
    const end = offset + data.length;
    if (end > this.maxBufferBytes)
      this.fail(node.path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `write buffer for ${node.path} exceeds ${this.maxBufferBytes} bytes`);
    const next = new Uint8Array(Math.max(buffer.length, end));
    next.set(buffer, 0);
    next.set(data, offset);
    this.buffers.set(node.path, next);
    if (stableHow === 2 && this.targetRefForPath(node.path) !== null) {
      await this.flush(node.path, "write");
      return { count: data.length, committed: true };
    }
    return { count: data.length, committed: stableHow === 2 };
  }

  setattr(node: FsNode, size: number | undefined): void {
    if (size === undefined) {
      if (node.kind === "buffer_file" || (node.kind === "row_file" && this.isRw(node.cellType))) return;
      this.fail(node.path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${node.path} is read-only`);
    }
    if (size > this.maxBufferBytes)
      this.fail(node.path, NFS3ERR_FBIG, "E_TOO_LARGE", 1, `size for ${node.path} exceeds ${this.maxBufferBytes} bytes`);
    this.ensureBuffer(node);
    this.resizeBuffer(node.path, size);
  }

  async commit(node: FsNode): Promise<void> {
    if (this.targetRefForPath(node.path) === null) {
      if (this.buffers.has(node.path)) return;
      this.fail(node.path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${node.path} is read-only`);
    }
    if (!this.buffers.has(node.path)) return;
    await this.flush(node.path, "commit");
  }

  async rename(fromDir: FsNode, fromName: string, toDir: FsNode, toName: string): Promise<void> {
    const fromPath = joinPath(fromDir.path, fromName);
    const toPath = joinPath(toDir.path, toName);
    const fromBuffer = this.buffers.get(fromPath);
    const toRef = this.targetRefForPath(toPath);
    if (fromBuffer === undefined) {
      const fromNode = this.namespace.resolvePath(fromPath);
      if (fromNode === null) this.fail(fromPath, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${fromPath}`);
      this.fail(
        fromPath,
        NFS3ERR_PERM,
        "E_UNMAPPED_EDIT",
        1,
        `rename of committed ${fromPath} to ${toPath} is not atomic and has no mapper; write the target file and remove the source instead`,
      );
    }
    if (toRef === null) {
      if (toDir.kind === "cell_dir" && this.isRw(toDir.cellType) && fromDir.cellType === toDir.cellType) {
        this.buffers.delete(fromPath);
        this.buffers.set(toPath, fromBuffer);
        return;
      }
      this.fail(toPath, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, `rename target ${toPath} is not a rw cell row file`);
    }
    if (fromDir.cellType !== toRef.cellType)
      this.fail(toPath, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, `cross-cell rename ${fromPath} -> ${toPath} has no mapper`);
    const priorTarget = this.buffers.get(toPath);
    this.buffers.delete(fromPath);
    this.buffers.set(toPath, fromBuffer);
    try {
      await this.flush(toPath, "rename");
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
    if (this.buffers.has(path) && this.targetRefForPath(path) === null) {
      this.buffers.delete(path);
      this.namespace.clearLastError();
      return;
    }
    const ref = this.targetRefForPath(path);
    if (ref === null) {
      const node = this.namespace.resolvePath(path);
      if (node === null) this.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
      this.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${path} is read-only`);
    }
    const row = this.liveRow(ref);
    if (row === undefined) {
      if (this.buffers.delete(path)) {
        this.namespace.clearLastError();
        return;
      }
      this.fail(path, NFS3ERR_NOENT, "E_NOENT", 1, `no such entry: ${path}`);
    }
    const baseline = this.baselineFor(ref);
    if (baseline === undefined)
      this.fail(path, NFS3ERR_STALE, DiagCode.E_STALE_FENCE, 4, `missing read baseline for ${path}; re-read the file before removing it`);
    await this.emitMapped(ref, "delete", baseline.doc, null, baseline.epoch, "remove");
    this.buffers.delete(path);
    this.baselines.delete(path);
  }

  private requireConfig(ref: TargetRef): CellMountConfig {
    const config = this.mounts[ref.cellType];
    if (config === undefined) this.fail(ref.path, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, `${ref.path} is not a rw cell row file`);
    return config;
  }

  private validMessages(cellType: string): string {
    return (
      Object.keys(this.index.schema?.cells[cellType]?.messages ?? {})
        .sort()
        .join(", ") || "none"
    );
  }

  async flush(path: string, op: string): Promise<void> {
    const ref = this.targetRefForPath(path);
    if (ref === null) this.fail(path, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, `${path} is not a rw cell row file`);
    const buffer = this.buffers.get(path);
    if (buffer === undefined) return;
    validateMountConfig(this.mounts, this.index.schema);
    const config = this.requireConfig(ref);
    const row = this.liveRow(ref);
    const isCreate = row === undefined;
    const mapper = isCreate ? config.create : config.update;
    if (mapper === undefined)
      this.fail(
        path,
        NFS3ERR_PERM,
        "E_UNMAPPED_EDIT",
        1,
        `no ${isCreate ? "create" : "update"} mapper configured for rw cell ${ref.cellType}; valid messages: ${this.validMessages(ref.cellType)}`,
      );
    let baseline: Baseline | undefined;
    let expectedEpoch: number;
    let prev: JcsValue | null;
    if (isCreate) {
      expectedEpoch = this.index.expectedEpochFor(ref.cellType, ref.partitionKey);
      prev = null;
    } else {
      baseline = this.baselineFor(ref);
      if (baseline === undefined) {
        this.baselines.delete(path);
        this.fail(path, NFS3ERR_STALE, DiagCode.E_STALE_FENCE, 4, `missing read baseline for ${path}; re-read the file before writing it`);
      }
      expectedEpoch = baseline.epoch;
      prev = baseline.doc;
    }
    const next = this.decodeBuffer(ref, buffer, config);
    await this.emitMapped(ref, isCreate ? "create" : "update", prev, next, expectedEpoch, op, mapper);
    this.buffers.delete(path);
    this.baselines.delete(path);
  }

  private decodeBytes(
    ref: TargetRef,
    buffer: Uint8Array,
    format: CellFormat,
    config: CellMountConfig,
  ): JcsValue | readonly JcsValue[] | undefined {
    let codec = strictJson;
    if (format === "yaml") codec = config.partial === true ? yaml : strictYaml;
    else if (config.partial === true) codec = json;
    try {
      return codec.decode?.(buffer, this.stateSchema(ref.cellType));
    } catch (error) {
      if (error instanceof CodecError)
        this.fail(ref.path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, `invalid ${format} for ${ref.path}: ${error.message}`);
      throw error;
    }
  }

  private assertWritableFields(ref: TargetRef, decoded: JcsObject): void {
    const classes = this.index.schema?.cells[ref.cellType]?.field_classes ?? {};
    for (const key of Object.keys(decoded)) {
      const fieldClass = classes[key];
      if (fieldClass === undefined || fieldClass === "secret" || fieldClass === "noise" || fieldClass === "volatile")
        this.fail(
          ref.path,
          NFS3ERR_INVAL,
          DiagCode.E_CONTRACT_VIOLATION,
          1,
          `field ${JSON.stringify(key)} in ${ref.path} is not a writable key|identity|semantic field of ${ref.cellType}`,
        );
    }
  }

  private decodeBuffer(ref: TargetRef, buffer: Uint8Array, config: CellMountConfig): JcsValue {
    const format = this.namespace.formatFor(ref.cellType);
    const decoded = this.decodeBytes(ref, buffer, format, config);
    if (!isJcsObject(decoded))
      this.fail(ref.path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, `${ref.path} must contain a JSON/YAML object document`);
    this.assertWritableFields(ref, decoded);
    return decoded;
  }

  private resolveEmitMessage(
    ref: TargetRef,
    op: "create" | "update" | "delete",
    prev: JcsValue | null,
    next: JcsValue | null,
    config: CellMountConfig,
    mapperOverride: CellMapper | undefined,
  ): readonly [string, JcsValue] {
    const mapper = mapperOverride ?? config[op];
    if (mapper === undefined)
      this.fail(
        ref.path,
        NFS3ERR_PERM,
        "E_UNMAPPED_EDIT",
        1,
        `no ${op} mapper configured for rw cell ${ref.cellType}; valid messages: ${this.validMessages(ref.cellType)}`,
      );
    let message: string;
    let mappedPayload: JcsValue;
    try {
      [message, mappedPayload] = resolveMapper(mapper, op, prev, next);
    } catch (error) {
      this.fail(
        ref.path,
        NFS3ERR_PERM,
        "E_UNMAPPED_EDIT",
        1,
        `mapper for ${ref.cellType}.${op} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const messageSchema = this.index.schema?.cells[ref.cellType]?.messages[message];
    if (messageSchema === undefined)
      this.fail(
        ref.path,
        NFS3ERR_PERM,
        "E_UNMAPPED_EDIT",
        1,
        `mapper for ${ref.cellType}.${op} names message ${JSON.stringify(message)} absent from bundle.schema messages: ${this.validMessages(ref.cellType)}`,
      );
    let payload: JcsValue;
    try {
      payload = assertValidValue(messageSchema.schema, mappedPayload);
    } catch (error) {
      if (error instanceof CodecError)
        this.fail(
          ref.path,
          NFS3ERR_INVAL,
          DiagCode.E_CONTRACT_VIOLATION,
          1,
          `payload for ${ref.cellType}.${message} is invalid: ${error.message}`,
        );
      throw error;
    }
    return [message, payload];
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

  private async emitWithRetry(
    ref: TargetRef,
    op: "create" | "update" | "delete",
    config: CellMountConfig,
    target: string,
    payload: JcsValue,
    intent: string,
    expectedEpoch: number,
  ): Promise<JcsObject> {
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
    ref: TargetRef,
    op: "create" | "update" | "delete",
    prev: JcsValue | null,
    next: JcsValue | null,
    expectedEpoch: number,
    intentOp: string,
    mapperOverride?: CellMapper,
  ): Promise<void> {
    const config = this.requireConfig(ref);
    const [message, payload] = this.resolveEmitMessage(ref, op, prev, next, config, mapperOverride);
    const target = `${ref.cellType}:${ref.partitionKey}.${message}`;
    const intent = `fs:${intentOp}:${ref.path}`;
    const result = await this.emitWithRetry(ref, op, config, target, payload, intent, expectedEpoch);
    if (result["deduplicated"] === true) {
      this.namespace.clearLastError();
      return;
    }
    const commitSeq = result["commit_seq"];
    if (typeof commitSeq === "number" && Number.isInteger(commitSeq)) await this.awaitBarrier(ref, target, commitSeq);
    this.namespace.clearLastError();
  }
}
