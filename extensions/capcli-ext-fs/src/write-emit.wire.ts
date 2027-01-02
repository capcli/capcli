import { DiagCode, canonicalizeJcs, fromEntries, hasOwn, isArrayOf, isJcsObject } from "@capcli/protocol";
import type { BundleCellSchema, JcsObject, JcsValue, RegistryFieldClass, SchemaNode } from "@capcli/protocol";
import { nowMs, sha256Hex, sleepMs } from "@capcli/runtime";
import { jsonCodec } from "./codec-json.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import { assertValidValue, partialSchemaNode } from "./codec.core.js";
import {
  FsDiagError,
  NFS3ERR_INVAL,
  NFS3ERR_JUKEBOX,
  NFS3ERR_PERM,
  NFS3ERR_ROFS,
  NFS3ERR_STALE,
  exitCodeForDiag,
  nfsStatusForDiag,
} from "./errno.core.js";
import type { FsStateIndex, IndexRow } from "./index-state.wire.js";
import { isRwMount, resolveMapper, validateMountConfig } from "./mount-config.core.js";
import type { CellMapper, CellMountConfig, MountConfig } from "./mount-config.core.js";
import { decodePk, encodePk, evictOldest } from "./namespace-nodes.core.js";
import type { CellFormat, FsNode } from "./namespace-nodes.core.js";
import type { FsNamespace } from "./namespace.wire.js";
import { isPickFieldClass, isStripFieldClass } from "./schema.core.js";
import { asFsDiagError, reqIntRange } from "./transport.core.js";
import type { RpcInvoker } from "./transport.core.js";

export const DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES = 4194304;

export interface WritePlaneOptions {
  readonly baseline_ttl_ms?: number | undefined;
  readonly max_buffer_bytes?: number | undefined;
  readonly max_buffers?: number | undefined;
  readonly max_total_buffer_bytes?: number | undefined;
  readonly barrier_attempts?: number | undefined;
  readonly barrier_sleep_ms?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

interface Baseline {
  readonly epoch: number;
  readonly doc: JcsValue;
  readonly hash: string;
  readonly captured_at: number;
}

interface TargetRef {
  readonly cell_type: string;
  readonly partition_key: string;
  readonly path: string;
}

const strictJson = jsonCodec<JcsValue>();
const strictYaml = yamlCodec<JcsValue>();

type EmitOp = "create" | "update" | "delete";

interface EmitInput {
  readonly ref: TargetRef;
  readonly op: EmitOp;
  readonly prev: JcsValue | null;
  readonly next: JcsValue | null;
}

export class FsWriteEmitPlane {
  protected readonly index: FsStateIndex;
  protected readonly namespace: FsNamespace;
  protected readonly invoker: RpcInvoker;
  protected readonly mounts: MountConfig;
  protected readonly baseline_ttl_ms: number;
  protected readonly max_buffer_bytes: number;
  protected readonly max_buffers: number;
  protected readonly max_total_buffer_bytes: number;
  protected readonly pathLocks: Map<string, Promise<void>> = new Map();
  protected readonly barrier_attempts: number;
  protected readonly barrier_sleep_ms: number;
  protected readonly now: () => number;
  protected readonly sleep: (ms: number) => Promise<void>;
  protected readonly buffers: Map<string, Uint8Array> = new Map();
  protected readonly baselines: Map<string, Baseline> = new Map();
  protected readonly flushedLengths: Map<string, number> = new Map();
  protected seenGeneration: number;

  constructor(index: FsStateIndex, namespace: FsNamespace, invoker: RpcInvoker, mounts: MountConfig, options: WritePlaneOptions = {}) {
    this.index = index;
    this.namespace = namespace;
    this.invoker = invoker;
    this.mounts = mounts;
    validateMountConfig(mounts, index.schema);
    this.baseline_ttl_ms = options.baseline_ttl_ms ?? 60000;
    this.max_buffer_bytes = options.max_buffer_bytes ?? DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES;
    this.max_buffers = options.max_buffers ?? 1024;
    this.max_total_buffer_bytes = options.max_total_buffer_bytes ?? 67108864;
    this.barrier_attempts = options.barrier_attempts ?? 50;
    this.barrier_sleep_ms = options.barrier_sleep_ms ?? 20;
    const bounded: readonly (readonly [string, number, number, number])[] = [
      ["baseline_ttl_ms", this.baseline_ttl_ms, 1, 86400000],
      ["max_buffer_bytes", this.max_buffer_bytes, 1, 268435456],
      ["max_buffers", this.max_buffers, 1, 65536],
      ["max_total_buffer_bytes", this.max_total_buffer_bytes, 1, 1073741824],
      ["barrier_attempts", this.barrier_attempts, 1, 10000],
      ["barrier_sleep_ms", this.barrier_sleep_ms, 0, 60000],
    ];
    for (const [name, value, min, max] of bounded) reqIntRange(value, name, min, max);
    this.now = options.now ?? nowMs;
    this.sleep = options.sleep ?? sleepMs;
    this.seenGeneration = index.generation;
  }

  protected async withPathLocks<Value>(paths: readonly string[], run: () => Promise<Value>): Promise<Value> {
    const ordered = [...new Set(paths)].sort();
    const releases: (() => void)[] = [];
    try {
      for (const path of ordered) {
        const prior = this.pathLocks.get(path) ?? Promise.resolve();
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const chained = prior.then(() => gate);
        this.pathLocks.set(path, chained);
        await prior;
        releases.push(() => {
          release?.();
          if (this.pathLocks.get(path) === chained) this.pathLocks.delete(path);
        });
      }
      return await run();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  protected syncGeneration(): void {
    if (this.seenGeneration === this.index.generation) return;
    this.seenGeneration = this.index.generation;
    this.baselines.clear();
  }

  onBaseline(node: FsNode): void {
    this.syncGeneration();
    if ((node.kind !== "row_file" && node.kind !== "buffer_file") || node.cell_type === undefined) return;
    if (!this.isRw(node.cell_type)) return;
    const ref = this.targetRefForPath(node.path);
    if (ref === null) return;
    const row = this.index.get(ref.cell_type, ref.partition_key);
    if (row === undefined || row.doc === null || row.deleted_at !== null) return;
    evictOldest(this.baselines, node.path, 4096);
    this.baselines.set(node.path, {
      epoch: row.state_epoch,
      doc: row.doc,
      hash: sha256Hex(canonicalizeJcs(row.doc)),
      captured_at: this.now(),
    });
  }

  isRw(cell_type: string | undefined): boolean {
    return isRwMount(this.mounts, cell_type);
  }

  configFor(cell_type: string): CellMountConfig | undefined {
    return hasOwn(this.mounts, cell_type) ? this.mounts[cell_type] : undefined;
  }

  protected fail(path: string, nfs_status: number, code: string, exit_code: number, remedy: string, next_command?: string): never {
    const next = next_command ?? `cat ${path}`;
    this.namespace.setLastError({ code, exit_code: exit_code, path, remedy, next_command: next });
    throw new FsDiagError(code, remedy, { nfs_status, exit_code, remedy, next_command: next, reported: true });
  }

  protected failDiagError(path: string, error: FsDiagError): never {
    const remedy =
      error.code === DiagCode.E_STALE_FENCE && error.expected !== undefined && error.actual !== undefined
        ? `${error.remedy ?? error.message} (expected_epoch ${error.expected}, live epoch ${error.actual}); re-read the file before writing`
        : (error.remedy ?? error.message);
    this.fail(
      path,
      nfsStatusForDiag(error.code, error.exit_code),
      error.code,
      exitCodeForDiag(error.code, error.exit_code),
      remedy,
      error.next_command,
    );
  }

  protected failReadOnly(path: string): never {
    return this.fail(path, NFS3ERR_ROFS, "E_READ_ONLY", 1, `${path} is read-only`);
  }

  protected failInvalid(path: string, remedy: string): never {
    return this.fail(path, NFS3ERR_INVAL, DiagCode.E_CONTRACT_VIOLATION, 1, remedy);
  }

  protected failUnmapped(path: string, remedy: string): never {
    return this.fail(path, NFS3ERR_PERM, "E_UNMAPPED_EDIT", 1, remedy);
  }

  protected failNonCanonical(path: string): never {
    return this.failInvalid(path, `${path} is not a canonical row file name`);
  }

  protected failCodec(path: string, error: unknown, context: string): never {
    if (error instanceof FsDiagError && error.nfs_status === NFS3ERR_INVAL) return this.failInvalid(path, `${context}: ${error.message}`);
    throw error;
  }

  protected requireBaseline(ref: TargetRef, row: IndexRow, action: "removing" | "writing"): Baseline {
    const baseline = this.baselineFor(ref);
    const stale = (detail: string): never => {
      this.baselines.delete(ref.path);
      return this.fail(ref.path, NFS3ERR_STALE, DiagCode.E_STALE_FENCE, 4, `${detail}; re-read the file before ${action} it`);
    };
    if (baseline === undefined) return stale(`missing read baseline for ${ref.path}`);
    if (baseline.epoch !== row.state_epoch)
      stale(`stale read baseline for ${ref.path} (expected_epoch ${baseline.epoch}, live epoch ${row.state_epoch})`);
    return baseline;
  }

  protected requireMapper(ref: TargetRef, op: EmitOp, mapper: CellMapper | undefined): CellMapper {
    if (mapper === undefined)
      return this.failUnmapped(
        ref.path,
        `no ${op} mapper configured for rw cell ${ref.cell_type}; valid messages: ${this.validMessages(ref.cell_type)}`,
      );
    return mapper;
  }

  targetRefForPath(path: string): TargetRef | null {
    const parts = path.split("/").filter((part) => part.length > 0);
    const [cell_type, name] = parts;
    if (parts.length !== 2 || cell_type === undefined || name === undefined) return null;
    if (!this.isRw(cell_type)) return null;
    const format = this.namespace.formatFor(cell_type);
    const suffix = `.${format}`;
    if (!name.endsWith(suffix)) return null;
    const pk = decodePk(name.slice(0, -suffix.length));
    if (pk === null || pk.length === 0 || encodePk(pk) !== name.slice(0, -suffix.length)) return null;
    return { cell_type, partition_key: pk, path };
  }

  targetPath(cell_type: string, partition_key: string): string {
    return `/${cell_type}/${encodePk(partition_key)}.${this.namespace.formatFor(cell_type)}`;
  }

  protected liveRow(ref: TargetRef): IndexRow | undefined {
    const row = this.index.get(ref.cell_type, ref.partition_key);
    return row !== undefined && row.doc !== null && row.deleted_at === null && !row.evicted && !row.orphan ? row : undefined;
  }

  protected baselineFor(ref: TargetRef): Baseline | undefined {
    this.syncGeneration();
    const baseline = this.baselines.get(ref.path);
    if (baseline === undefined) return undefined;
    if (this.now() - baseline.captured_at > this.baseline_ttl_ms) {
      this.baselines.delete(ref.path);
      return undefined;
    }
    return baseline;
  }

  protected cellSchemaOf(cell_type: string): BundleCellSchema | undefined {
    const cells = this.index.schema?.cells;
    return cells !== undefined && hasOwn(cells, cell_type) ? cells[cell_type] : undefined;
  }

  protected stateSchema(cell_type: string): SchemaNode {
    const cells = this.index.schema?.cells;
    const cell = cells !== undefined && hasOwn(cells, cell_type) ? cells[cell_type] : undefined;
    if (cell === undefined || cell.state_schema === null) {
      const properties = fromEntries(
        Object.keys(cell?.field_classes ?? {}).map((key): readonly [string, SchemaNode] => [key, { kind: "opaque", meta: {} }]),
      );
      return { kind: "object", properties, required: [], additional_properties: false, meta: {} };
    }
    return cell.state_schema;
  }

  protected requireConfig(ref: TargetRef): CellMountConfig {
    const config = hasOwn(this.mounts, ref.cell_type) ? this.mounts[ref.cell_type] : undefined;
    if (config === undefined) this.failUnmapped(ref.path, `${ref.path} is not a rw cell row file`);
    return config;
  }

  protected validMessages(cell_type: string): string {
    return (
      Object.keys(this.cellSchemaOf(cell_type)?.messages ?? {})
        .sort()
        .join(", ") || "none"
    );
  }

  protected mapperFor(ref: TargetRef, config: CellMountConfig, isCreate: boolean): CellMapper {
    const op: EmitOp = isCreate ? "create" : "update";
    return this.requireMapper(ref, op, config[op]);
  }

  protected isHeldInvalid(error: unknown, holdInvalid: boolean): boolean {
    if (!holdInvalid || !(error instanceof FsDiagError) || !error.reported || error.nfs_status !== NFS3ERR_INVAL) return false;
    this.namespace.clearLastError();
    return true;
  }

  protected decodeOrHold(ref: TargetRef, buffer: Uint8Array, config: CellMountConfig, holdInvalid: boolean): JcsValue | null {
    try {
      return this.decodeBuffer(ref, buffer, config);
    } catch (error) {
      if (this.isHeldInvalid(error, holdInvalid)) return null;
      throw error;
    }
  }

  protected fenceFor(ref: TargetRef, row: IndexRow | undefined): { readonly expected_epoch: number; readonly prev: JcsValue | null } {
    if (row === undefined) return { expected_epoch: this.index.expectedEpochFor(ref.cell_type, ref.partition_key), prev: null };
    const baseline = this.requireBaseline(ref, row, "writing");
    return { expected_epoch: baseline.epoch, prev: baseline.doc };
  }

  async flush(path: string, op: string, holdInvalid = false): Promise<boolean> {
    return this.withPathLocks([path], () => this.flushLocked(path, op, holdInvalid));
  }

  protected async flushLocked(path: string, op: string, holdInvalid = false): Promise<boolean> {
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
        expected_epoch: fence.expected_epoch,
        intent_op: op,
        mapper_override: mapper,
      });
    } catch (error) {
      if (this.isHeldInvalid(error, holdInvalid)) return false;
      throw error;
    }
    if (this.buffers.get(path) === buffer) {
      this.buffers.delete(path);
      evictOldest(this.flushedLengths, path, 4096);
      this.flushedLengths.set(path, buffer.length);
    }
    this.baselines.delete(path);
    return true;
  }

  protected decodeBytes(
    ref: TargetRef,
    buffer: Uint8Array,
    format: CellFormat,
    config: CellMountConfig,
  ): JcsValue | readonly JcsValue[] | undefined {
    const codec = format === "yaml" ? strictYaml : strictJson;
    const stateSchema = this.stateSchema(ref.cell_type);
    const schema = config.partial === true ? partialSchemaNode(stateSchema) : stateSchema;
    try {
      return codec.decode?.(buffer, schema);
    } catch (error) {
      return this.failCodec(ref.path, error, `invalid ${format} for ${ref.path}`);
    }
  }

  protected assertWritableValue(
    ref: TargetRef,
    classes: Readonly<Record<string, RegistryFieldClass>>,
    path: string,
    value: JcsValue,
    ancestorPick: boolean,
  ): void {
    const fieldClass = path.length === 0 ? undefined : hasOwn(classes, path) ? classes[path] : undefined;
    const reject = (): never =>
      this.failInvalid(
        ref.path,
        `field ${JSON.stringify(path)} in ${ref.path} is not a writable key|identity|semantic field of ${ref.cell_type}`,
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

  protected assertWritableFields(ref: TargetRef, decoded: JcsObject): void {
    const classes = this.cellSchemaOf(ref.cell_type)?.field_classes ?? {};
    this.assertWritableValue(ref, classes, "", decoded, false);
  }

  protected decodeBuffer(ref: TargetRef, buffer: Uint8Array, config: CellMountConfig): JcsValue {
    const format = this.namespace.formatFor(ref.cell_type);
    const decoded = this.decodeBytes(ref, buffer, format, config);
    if (!isJcsObject(decoded)) this.failInvalid(ref.path, `${ref.path} must contain a JSON/YAML object document`);
    this.assertWritableFields(ref, decoded);
    return decoded;
  }

  protected resolveEmitMessage(
    input: EmitInput,
    config: CellMountConfig,
    mapper_override: CellMapper | undefined,
  ): readonly [string, JcsValue] {
    const { ref, op, prev, next } = input;
    const mapper = this.requireMapper(ref, op, mapper_override ?? config[op]);
    let message: string;
    let mappedPayload: JcsValue;
    try {
      [message, mappedPayload] = resolveMapper(mapper, op, prev, next);
    } catch (error) {
      this.failUnmapped(ref.path, `mapper for ${ref.cell_type}.${op} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const messages = this.cellSchemaOf(ref.cell_type)?.messages;
    const messageSchema = messages !== undefined && hasOwn(messages, message) ? messages[message] : undefined;
    if (messageSchema === undefined)
      this.failUnmapped(
        ref.path,
        `mapper for ${ref.cell_type}.${op} names message ${JSON.stringify(message)} absent from bundle.schema messages: ${this.validMessages(ref.cell_type)}`,
      );
    try {
      return [message, assertValidValue(messageSchema.schema, mappedPayload)];
    } catch (error) {
      return this.failCodec(ref.path, error, `payload for ${ref.cell_type}.${message} is invalid`);
    }
  }

  protected async attemptEmit(target: string, payload: JcsValue, intent: string, epoch: number): Promise<JcsObject> {
    const dedupKey = sha256Hex(`${target}${epoch}${canonicalizeJcs(payload)}`);
    const raw = await this.invoker.invoke("emit", {
      target,
      payload,
      expected_epoch: epoch,
      dedup_key: dedupKey,
      intent,
      wait: true,
    });
    if (!isJcsObject(raw)) throw new FsDiagError(DiagCode.E_IO_UPSTREAM, "emit response is not an object");
    const errorCode = raw["error_code"];
    const waitStatus = raw["wait_status"];
    if (typeof errorCode === "string" && errorCode.length > 0) {
      const reason = typeof raw["reason"] === "string" ? raw["reason"] : undefined;
      throw new FsDiagError(errorCode, reason ?? errorCode, { remedy: reason });
    }
    if (waitStatus !== undefined && waitStatus !== "settled")
      throw new FsDiagError(DiagCode.E_WAIT_PARKED, `emit wait_status ${String(waitStatus)} for ${target}`);
    return raw;
  }

  protected async emitWithRetry(input: {
    readonly ref: TargetRef;
    readonly op: EmitOp;
    readonly config: CellMountConfig;
    readonly target: string;
    readonly payload: JcsValue;
    readonly intent: string;
    readonly expected_epoch: number;
  }): Promise<JcsObject> {
    const { ref, op, config, target, payload, intent, expected_epoch } = input;
    try {
      return await this.attemptEmit(target, payload, intent, expected_epoch);
    } catch (error) {
      const transport = asFsDiagError(error);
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
          return this.failDiagError(ref.path, asFsDiagError(retryError));
        }
      }
      if (transport.code === DiagCode.E_STALE_FENCE || nfsStatusForDiag(transport.code, transport.exit_code) === NFS3ERR_STALE)
        this.baselines.delete(ref.path);
      return this.failDiagError(ref.path, transport);
    }
  }

  protected async awaitBarrier(ref: TargetRef, target: string, commit_seq: number): Promise<void> {
    let reached = this.index.cursor >= commit_seq;
    for (let attemptIndex = 0; !reached && attemptIndex < this.barrier_attempts; attemptIndex += 1) {
      try {
        await this.index.syncOnce();
      } catch (error) {
        this.fail(
          ref.path,
          NFS3ERR_JUKEBOX,
          DiagCode.E_IO_UPSTREAM,
          5,
          `emit for ${target} committed at commit_seq ${commit_seq} but index sync failed: ${asFsDiagError(error).message}; next read returns committed truth`,
        );
      }
      reached = this.index.cursor >= commit_seq;
      if (!reached && attemptIndex + 1 < this.barrier_attempts) await this.sleep(this.barrier_sleep_ms);
    }
    if (!reached)
      this.fail(
        ref.path,
        NFS3ERR_JUKEBOX,
        DiagCode.E_IO_UPSTREAM,
        5,
        `emit for ${target} committed at commit_seq ${commit_seq} but index cursor ${this.index.cursor} did not reach it in ${this.barrier_attempts} sync attempts; next read returns committed truth`,
      );
  }

  protected async emitMapped(
    input: EmitInput & {
      readonly expected_epoch: number;
      readonly intent_op: string;
      readonly mapper_override?: CellMapper | undefined;
    },
  ): Promise<void> {
    const { ref, op } = input;
    const config = this.requireConfig(ref);
    const [message, payload] = this.resolveEmitMessage(input, config, input.mapper_override);
    const target = `${ref.cell_type}:${ref.partition_key}.${message}`;
    const intent = `fs:${input.intent_op}:${ref.path}`;
    const result = await this.emitWithRetry({ ref, op, config, target, payload, intent, expected_epoch: input.expected_epoch });
    if (result["deduplicated"] !== true) {
      const commit_seq = result["commit_seq"];
      if (typeof commit_seq === "number" && Number.isInteger(commit_seq)) await this.awaitBarrier(ref, target, commit_seq);
    }
    this.namespace.clearLastError();
  }
}
