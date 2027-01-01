import {
  DiagCode,
  canonicalizeJcs,
  isArrayOf,
  isJcsObject,
  isPlainRecord,
  isValidJcsValueCore,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObjArr,
  reqObjValue,
} from "@capcli/protocol";
import type { ChangefeedEntry, ChangefeedRowEntry, JcsObject, JcsValue, Taint } from "@capcli/protocol";
import type { BundleCellSchema, BundleSchema } from "@capcli/protocol";
import { everyMs } from "@capcli/runtime";
import type { TimerHandle } from "@capcli/runtime";
import { decodeBundleSchema, ownValue, projectDoc, projectViewRow } from "./schema.core.js";
import { FsTransportError, asTransportError, decodeOpts, failTransport } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export interface IndexRow {
  readonly cellType: string;
  readonly partitionKey: string;
  readonly scopeKey: string;
  readonly doc: JcsValue | null;
  readonly stateEpoch: number;
  readonly taint: Taint;
  readonly deletedAt: number | null;
  readonly commitSeq: number;
  readonly evicted: boolean;
  readonly orphan: boolean;
}

export interface FsTimer {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface FsStateIndexOptions {
  readonly scopeKey: string;
  readonly maxTaint?: "clean" | "untrusted" | undefined;
  readonly pageLimit?: number | undefined;
  readonly tailLimit?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timer?: FsTimer | undefined;
}

export interface SyncResult {
  readonly applied: number;
  readonly rebuilt: boolean;
  readonly cursor: number;
  readonly generation: number;
}

interface ViewCacheEntry {
  readonly bundleSha256: string | null;
  readonly cursor: number;
  readonly rows: readonly JcsObject[];
}

interface SyncOutcome {
  readonly applied: number;
  readonly needsRebuild: boolean;
  readonly state: IndexState;
}

const MAX_REBUILD_ATTEMPTS = 3;
const MAX_SNAPSHOT_PAGES = 10000;
const MAX_VIEW_CACHE_ENTRIES = 128;

interface IndexState {
  readonly schema: BundleSchema;
  readonly rows: Map<string, IndexRow>;
  readonly cursor: number;
  readonly viewCache: Map<string, ViewCacheEntry>;
}

const rowKey = (cellType: string, scopeKey: string, partitionKey: string): string => `${cellType}\0${scopeKey}\0${partitionKey}`;

const intField = (record: JcsObject, key: string, path: string): number => reqInt(record, key, { ...decodeOpts(`${path}.${key}`), min: 0 });

const strField = (record: JcsObject, key: string, path: string): string => reqNonEmptyStr(record, key, decodeOpts(`${path}.${key}`));

const reqLimit = (value: number, name: string): number =>
  Number.isInteger(value) && value >= 1 && value <= 200 ? value : failTransport(`${name} must be an integer 1..200`);

function decodeRowEntry(value: unknown, path: string): ChangefeedRowEntry {
  const record = reqObjValue(value, path, { fail: failTransport });
  if (record["kind"] !== "row") return failTransport(`${path}.kind must be "row"`);
  const deletedAt = record["deleted_at"];
  if (deletedAt !== null && typeof deletedAt !== "number") return failTransport(`${path}.deleted_at must be a number or null`);
  const postState = record["post_state"];
  if (postState === undefined) return failTransport(`${path}.post_state is required`);
  if (!isValidJcsValueCore(postState)) return failTransport(`${path}.post_state must be a JCS value or null`);
  return {
    kind: "row",
    commit_seq: intField(record, "commit_seq", path),
    seq: intField(record, "seq", path),
    state_epoch: intField(record, "state_epoch", path),
    schema_ver: intField(record, "schema_ver", path),
    cell_type: strField(record, "cell_type", path),
    partition_key: strField(record, "partition_key", path),
    scope_key: strField(record, "scope_key", path),
    taint: reqEnum(record, "taint", ["clean", "untrusted"], decodeOpts(`${path}.taint`)),
    deleted_at: deletedAt,
    ctx_ts: intField(record, "ctx_ts", path),
    post_state: postState,
  };
}

function decodeTailEntry(value: unknown, path: string): ChangefeedEntry {
  const record = reqObjValue(value, path, { fail: failTransport });
  if (record["kind"] !== "bundle_changed") return decodeRowEntry(record, path);
  const fromSha = record["from_sha"];
  if (fromSha !== null && typeof fromSha !== "string") return failTransport(`${path}.from_sha must be a string or null`);
  return {
    kind: "bundle_changed",
    commit_seq: intField(record, "commit_seq", path),
    from_sha: fromSha,
    to_sha: strField(record, "to_sha", path),
    direction: reqEnum(record, "direction", ["forward", "rollback"], decodeOpts(`${path}.direction`)),
    schema_hash: strField(record, "schema_hash", path),
  };
}

interface SnapshotPage {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly snapshotCommitSeq: number;
  readonly bundleSha: string | null;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

function decodeSnapshotPage(value: unknown): SnapshotPage {
  const record = reqObjValue(value, "log.snapshot response", { fail: failTransport });
  const bundleSha = record["bundle_sha"];
  if (bundleSha !== null && typeof bundleSha !== "string") return failTransport("log.snapshot bundle_sha must be a string or null");
  const nextCursor = record["next_cursor"];
  if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string")
    return failTransport("log.snapshot next_cursor must be a string or null");
  return {
    entries: reqObjArr(record, "entries", decodeOpts("log.snapshot entries")).map((entry, index) =>
      decodeRowEntry(entry, `log.snapshot entries[${index}]`),
    ),
    snapshotCommitSeq: intField(record, "snapshot_commit_seq", "log.snapshot"),
    bundleSha,
    hasMore: record["has_more"] === true,
    nextCursor: typeof nextCursor === "string" ? nextCursor : null,
  };
}

interface TailBatch {
  readonly entries: readonly ChangefeedEntry[];
  readonly highWater: number;
}

function decodeTailBatch(value: unknown): TailBatch {
  const record = reqObjValue(value, "log.tail response", { fail: failTransport });
  return {
    entries: reqObjArr(record, "entries", decodeOpts("log.tail entries")).map((entry, index) =>
      decodeTailEntry(entry, `log.tail entries[${index}]`),
    ),
    highWater: intField(record, "high_water_commit_seq", "log.tail"),
  };
}

const isOrphan = (entry: ChangefeedRowEntry): boolean => entry.post_state === null && entry.deleted_at === null && entry.taint === "clean";

const isEviction = (entry: ChangefeedRowEntry): boolean =>
  entry.post_state === null && entry.deleted_at === null && entry.taint === "untrusted";

const isStale = (existing: IndexRow, entry: ChangefeedRowEntry): boolean =>
  entry.state_epoch < existing.stateEpoch ||
  (entry.state_epoch === existing.stateEpoch && !(isEviction(entry) && !existing.evicted && existing.deletedAt === null));

interface RowProjection {
  readonly doc: JcsValue | null;
  readonly evicted: boolean;
  readonly orphan: boolean;
}

function rowProjection(
  cell: BundleCellSchema | undefined,
  entry: ChangefeedRowEntry,
  maxTaint: "clean" | "untrusted",
  orphan: boolean,
): RowProjection {
  if (entry.deleted_at !== null) return { doc: null, evicted: false, orphan: false };
  if (orphan) return { doc: null, evicted: false, orphan: true };
  if (isEviction(entry)) return { doc: null, evicted: true, orphan: false };
  if (entry.taint === "untrusted" && maxTaint === "clean") return { doc: null, evicted: true, orphan: false };
  if (cell === undefined) return { doc: null, evicted: true, orphan: false };
  return { doc: projectDoc(cell, entry.post_state), evicted: false, orphan: false };
}

function decideRow(
  schema: BundleSchema,
  existing: IndexRow | undefined,
  entry: ChangefeedRowEntry,
  maxTaint: "clean" | "untrusted",
): IndexRow | null {
  const cell = ownValue(schema.cells, entry.cell_type);
  const orphan = isOrphan(entry);
  if (orphan && cell === undefined) return null;
  if (existing !== undefined && isStale(existing, entry)) return null;
  const projection = rowProjection(cell, entry, maxTaint, orphan);
  return {
    cellType: entry.cell_type,
    partitionKey: entry.partition_key,
    scopeKey: entry.scope_key,
    doc: projection.doc,
    stateEpoch: entry.state_epoch,
    taint: entry.taint,
    deletedAt: entry.deleted_at,
    commitSeq: entry.commit_seq,
    evicted: projection.evicted,
    orphan: projection.orphan,
  };
}

interface RowUpdate {
  readonly key: string;
  readonly row: IndexRow;
}

function decideEntry(
  schema: BundleSchema,
  rows: ReadonlyMap<string, IndexRow>,
  entry: ChangefeedRowEntry,
  maxTaint: "clean" | "untrusted",
): RowUpdate | null {
  const key = rowKey(entry.cell_type, entry.scope_key, entry.partition_key);
  const row = decideRow(schema, rows.get(key), entry, maxTaint);
  return row === null ? null : { key, row };
}

const isTimerHandle = (value: unknown): value is TimerHandle =>
  typeof value === "object" && value !== null && "cancel" in value && typeof value.cancel === "function";

const defaultTimer: FsTimer = {
  setInterval: (callback, ms) => everyMs(ms, callback),
  clearInterval: (handle) => {
    if (isTimerHandle(handle)) handle.cancel();
  },
};

const queryRows = (raw: unknown): readonly unknown[] => {
  if (isArrayOf<unknown>(raw)) return raw;
  if (isPlainRecord(raw)) {
    for (const key of ["items", "rows", "entities"]) {
      const rows = raw[key];
      if (isArrayOf<unknown>(rows)) return rows;
    }
  }
  return failTransport("state index query response must carry an items array");
};

const progressingIndexCursor = (nextCursor: string | null, seenCursors: Set<string>): string => {
  if (nextCursor === null || nextCursor.length === 0) failTransport("state index log.snapshot has_more without next_cursor");
  if (seenCursors.has(nextCursor))
    failTransport(`state index log.snapshot pagination made no progress: next_cursor ${JSON.stringify(nextCursor)} repeated`);
  seenCursors.add(nextCursor);
  return nextCursor;
};

export class FsStateIndex {
  private readonly invoker: RpcInvoker;
  private readonly scopeKey: string;
  private readonly maxTaint: "clean" | "untrusted";
  private readonly pageLimit: number;
  private readonly tailLimit: number;
  private readonly pollIntervalMs: number;
  private readonly timer: FsTimer;
  private state: IndexState | null = null;
  private generationValue = 1;
  private pollHandle: unknown;
  private syncing = false;
  private inFlightSync: { readonly flight: Promise<SyncResult> } | null = null;
  private lastErrorValue: FsTransportError | null = null;

  constructor(invoker: RpcInvoker, options: FsStateIndexOptions) {
    this.invoker = invoker;
    if (typeof options.scopeKey !== "string" || options.scopeKey.length === 0)
      failTransport("scopeKey is required: the mount serves exactly one scope");
    this.scopeKey = options.scopeKey;
    this.maxTaint = options.maxTaint ?? "clean";
    this.pageLimit = reqLimit(options.pageLimit ?? 200, "pageLimit");
    this.tailLimit = reqLimit(options.tailLimit ?? 200, "tailLimit");
    const pollIntervalMs = options.pollIntervalMs ?? 1000;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 86400000)
      failTransport("pollIntervalMs must be an integer 10..86400000");
    this.pollIntervalMs = pollIntervalMs;
    this.timer = options.timer ?? defaultTimer;
  }

  get lastError(): FsTransportError | null {
    return this.lastErrorValue;
  }

  get schema(): BundleSchema | null {
    return this.state?.schema ?? null;
  }

  get cursor(): number {
    return this.state?.cursor ?? 0;
  }

  get bundleSha256(): string | null {
    return this.state?.schema.bundle_sha256 ?? null;
  }

  get generation(): number {
    return this.generationValue;
  }

  private async invoke(verb: "bundle.schema" | "log.snapshot" | "log.tail" | "query", payload: JcsObject): Promise<unknown> {
    try {
      return await this.invoker.invoke(verb, payload);
    } catch (error) {
      throw asTransportError(error);
    }
  }

  private logPayload(extra: JcsObject): JcsObject {
    return {
      mode: "state",
      max_taint: this.maxTaint,
      scope_key: this.scopeKey,
      ...extra,
    };
  }

  private applySnapshotPage(schema: BundleSchema, rows: Map<string, IndexRow>, page: SnapshotPage): void {
    for (const entry of page.entries) {
      if (entry.scope_key !== this.scopeKey) continue;
      const update = decideEntry(schema, rows, entry, this.maxTaint);
      if (update !== null) rows.set(update.key, update.row);
    }
  }

  private async buildState(): Promise<IndexState> {
    const schema = decodeBundleSchema(await this.invoke("bundle.schema", {}));
    const rows = new Map<string, IndexRow>();
    let afterKey: string | undefined;
    let pageOneSeq: number | null = null;
    const seenCursors = new Set<string>();
    for (let pageIndex = 0; ; pageIndex += 1) {
      if (pageIndex >= MAX_SNAPSHOT_PAGES) failTransport(`state index log.snapshot exceeded ${MAX_SNAPSHOT_PAGES} pages`);
      const page = decodeSnapshotPage(
        await this.invoke(
          "log.snapshot",
          this.logPayload({ limit: this.pageLimit, ...(afterKey !== undefined ? { after_key: afterKey } : {}) }),
        ),
      );
      if (page.bundleSha !== schema.bundle_sha256)
        throw new FsTransportError(
          DiagCode.E_CURSOR_EXPIRED,
          `bundle changed between bundle.schema (${schema.bundle_sha256 ?? "null"}) and log.snapshot (${page.bundleSha ?? "null"}); rebuilding against one bundle`,
        );
      if (pageOneSeq === null) pageOneSeq = page.snapshotCommitSeq;
      this.applySnapshotPage(schema, rows, page);
      if (!page.hasMore) break;
      afterKey = progressingIndexCursor(page.nextCursor, seenCursors);
    }
    return { schema, rows, cursor: pageOneSeq ?? 0, viewCache: new Map() };
  }

  private swapState(fresh: IndexState): void {
    if (this.state !== null) this.generationValue += 1;
    this.state = fresh;
  }

  private async syncState(state: IndexState): Promise<SyncOutcome> {
    let batch: TailBatch;
    try {
      batch = decodeTailBatch(await this.invoke("log.tail", this.logPayload({ limit: this.tailLimit, after_seq: state.cursor })));
    } catch (error) {
      const transport = asTransportError(error);
      if (transport.code === DiagCode.E_CURSOR_EXPIRED) return { applied: 0, needsRebuild: true, state };
      throw transport;
    }
    if (batch.highWater < state.cursor)
      failTransport(`state index log.tail high_water_commit_seq ${batch.highWater} regressed below cursor ${state.cursor}`);
    if (batch.entries.some((entry) => entry.kind === "bundle_changed")) return { applied: 0, needsRebuild: true, state };
    const rows = new Map(state.rows);
    let applied = 0;
    for (const entry of batch.entries) {
      if (entry.kind !== "row" || entry.scope_key !== this.scopeKey) continue;
      const update = decideEntry(state.schema, rows, entry, this.maxTaint);
      if (update === null) continue;
      rows.set(update.key, update.row);
      applied += 1;
    }
    const cursor = Math.max(state.cursor, batch.highWater);
    if (applied === 0 && cursor === state.cursor) return { applied, needsRebuild: false, state };
    return { applied, needsRebuild: false, state: { ...state, rows: applied > 0 ? rows : state.rows, cursor } };
  }

  private async rebuild(): Promise<SyncResult> {
    for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
      let fresh: IndexState;
      try {
        fresh = await this.buildState();
      } catch (error) {
        if (asTransportError(error).code === DiagCode.E_CURSOR_EXPIRED && attempt + 1 < MAX_REBUILD_ATTEMPTS) continue;
        throw error;
      }
      const outcome = await this.syncState(fresh);
      if (outcome.needsRebuild) continue;
      this.swapState(outcome.state);
      this.lastErrorValue = null;
      return { applied: outcome.applied, rebuilt: true, cursor: outcome.state.cursor, generation: this.generationValue };
    }
    throw new FsTransportError(
      DiagCode.E_CURSOR_EXPIRED,
      `state index rebuild did not settle in ${MAX_REBUILD_ATTEMPTS} attempts; previous index generation ${this.generationValue} keeps serving`,
    );
  }

  async bootstrap(): Promise<SyncResult> {
    return this.rebuild();
  }

  async syncOnce(): Promise<SyncResult> {
    while (this.inFlightSync !== null) {
      try {
        await this.inFlightSync.flight;
      } catch {
        break;
      }
    }
    const tracked = {
      flight: this.syncOnceFlight().finally(() => {
        if (this.inFlightSync === tracked) this.inFlightSync = null;
      }),
    };
    this.inFlightSync = tracked;
    return tracked.flight;
  }

  private async syncOnceFlight(): Promise<SyncResult> {
    if (this.state === null) return this.bootstrap();
    const outcome = await this.syncState(this.state);
    if (outcome.needsRebuild) return this.rebuild();
    this.state = outcome.state;
    this.lastErrorValue = null;
    return { applied: outcome.applied, rebuilt: false, cursor: outcome.state.cursor, generation: this.generationValue };
  }

  start(): void {
    if (this.pollHandle !== undefined) return;
    this.pollHandle = this.timer.setInterval(() => {
      if (this.syncing) return;
      this.syncing = true;
      void this.syncOnce()
        .catch((error: unknown) => {
          this.lastErrorValue = asTransportError(error);
        })
        .finally(() => {
          this.syncing = false;
        });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.pollHandle === undefined) return;
    this.timer.clearInterval(this.pollHandle);
    this.pollHandle = undefined;
  }

  get(cellType: string, partitionKey: string): IndexRow | undefined {
    if (this.state === null) return undefined;
    return this.state.rows.get(rowKey(cellType, this.scopeKey, partitionKey));
  }

  list(cellType?: string): readonly IndexRow[] {
    if (this.state === null) return [];
    const rows = [...this.state.rows.values()];
    const visible = rows.filter(
      (row) => row.doc !== null && row.deletedAt === null && !row.orphan && (this.maxTaint === "untrusted" || row.taint === "clean"),
    );
    return cellType === undefined ? visible : visible.filter((row) => row.cellType === cellType);
  }

  expectedEpochFor(cellType: string, partitionKey: string): number {
    return this.get(cellType, partitionKey)?.stateEpoch ?? 0;
  }

  async queryView(viewId: string, params: JcsObject = {}): Promise<readonly JcsObject[]> {
    if (this.state === null) await this.bootstrap();
    const state = this.state;
    if (state === null) return failTransport("state index is not bootstrapped");
    const view = ownValue(state.schema.views, viewId);
    if (view === undefined) return failTransport(`state index view ${JSON.stringify(viewId)} is not in bundle.schema for this permit`);
    const cacheKey = `${viewId}\0${canonicalizeJcs(params)}`;
    const cached = state.viewCache.get(cacheKey);
    if (cached !== undefined && cached.bundleSha256 === state.schema.bundle_sha256 && cached.cursor === state.cursor) return cached.rows;
    const cursorAtQuery = state.cursor;
    const raw = await this.invoke("query", { view: viewId, params });
    if (this.state !== state) return this.queryView(viewId, params);
    const rows = queryRows(raw).map((row, index) => {
      if (!isJcsObject(row)) return failTransport(`state index query rows[${index}] must be an object`);
      return projectViewRow(view.columns, row);
    });
    if (!state.viewCache.has(cacheKey) && state.viewCache.size >= MAX_VIEW_CACHE_ENTRIES) {
      const oldest = state.viewCache.keys().next().value;
      if (oldest !== undefined) state.viewCache.delete(oldest);
    }
    state.viewCache.set(cacheKey, { bundleSha256: state.schema.bundle_sha256, cursor: cursorAtQuery, rows });
    return rows;
  }
}
