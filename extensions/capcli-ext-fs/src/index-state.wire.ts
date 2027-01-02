import {
  DiagCode,
  assertClosedKeys,
  canonicalizeJcs,
  decodeChangefeedEntry,
  decodeIpcResponse,
  hasOwn,
  isArrayOf,
  isJcsObject,
  reqInt,
  reqObjArr,
  reqObjValue,
} from "@capcli/protocol";
import type { BundleCellSchema, BundleSchema, ChangefeedEntry, ChangefeedRowEntry, JcsObject, JcsValue, Taint } from "@capcli/protocol";
import { everyMs } from "@capcli/runtime";
import type { TimerHandle } from "@capcli/runtime";
import { collectSnapshotPages } from "@capcli/wire";
import { FsDiagError } from "./errno.core.js";
import { decodeBundleSchema, projectDoc, projectViewRow } from "./schema.core.js";
import { asFsDiagError, cursorExpiredDiag, decodeOpts, failDiag, reqIntRange } from "./transport.core.js";
import type { RpcInvoker } from "./transport.core.js";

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
  readonly scope_key: string;
  readonly pageLimit?: number | undefined;
  readonly tailLimit?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly maxRows?: number | undefined;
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
  readonly stamp: number;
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
export const DEFAULT_MAX_INDEX_ROWS = 100000;

interface IndexState {
  readonly schema: BundleSchema;
  readonly rows: Map<string, IndexRow>;
  readonly cellCursor: Map<string, number>;
  readonly cursor: number;
  readonly viewCache: Map<string, ViewCacheEntry>;
}

const rowKey = (cellType: string, scopeKey: string, partitionKey: string): string => `${cellType}\0${scopeKey}\0${partitionKey}`;

const reqLimit = (value: number, name: string): number => reqIntRange(value, name, 1, 200);

interface TailBatch {
  readonly entries: readonly ChangefeedEntry[];
  readonly highWater: number;
}

function decodeTailBatch(value: unknown): TailBatch {
  const record = reqObjValue(value, "log.tail response", { fail: failDiag });
  assertClosedKeys(record, ["entries", "high_water_commit_seq"], "log.tail response", { fail: failDiag });
  return {
    entries: reqObjArr(record, "entries", decodeOpts("log.tail entries")).map((entry, index) =>
      decodeChangefeedEntry(entry, `log.tail entries[${index}]`, failDiag),
    ),
    highWater: reqInt(record, "high_water_commit_seq", { ...decodeOpts("log.tail.high_water_commit_seq"), min: 0 }),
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

function rowProjection(cell: BundleCellSchema | undefined, entry: ChangefeedRowEntry, orphan: boolean): RowProjection {
  if (entry.deleted_at !== null) return { doc: null, evicted: false, orphan: false };
  if (orphan) return { doc: null, evicted: false, orphan: true };
  if (entry.taint === "untrusted") return { doc: null, evicted: true, orphan: false };
  if (cell === undefined) return { doc: null, evicted: true, orphan: false };
  return { doc: projectDoc(cell, entry.post_state), evicted: false, orphan: false };
}

function decideRow(schema: BundleSchema, existing: IndexRow | undefined, entry: ChangefeedRowEntry): IndexRow | null {
  const cell = hasOwn(schema.cells, entry.cell_type) ? schema.cells[entry.cell_type] : undefined;
  const orphan = isOrphan(entry);
  if (orphan && cell === undefined) return null;
  if (existing !== undefined && isStale(existing, entry)) return null;
  const projection = rowProjection(cell, entry, orphan);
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

const isTimerHandle = (value: unknown): value is TimerHandle =>
  typeof value === "object" && value !== null && "cancel" in value && typeof value.cancel === "function";

const defaultTimer: FsTimer = {
  setInterval: (callback, ms) => everyMs(ms, callback),
  clearInterval: (handle) => {
    if (isTimerHandle(handle)) handle.cancel();
  },
};

export class FsStateIndex {
  private readonly invoker: RpcInvoker;
  private readonly scopeKey: string;
  private readonly pageLimit: number;
  private readonly tailLimit: number;
  private readonly pollIntervalMs: number;
  private readonly maxRows: number;
  private readonly timer: FsTimer;
  private state: IndexState | null = null;
  private generationValue = 1;
  private pollHandle: unknown;
  private syncing = false;
  private inFlightSync: { readonly flight: Promise<SyncResult> } | null = null;
  private lastErrorValue: FsDiagError | null = null;

  constructor(invoker: RpcInvoker, options: FsStateIndexOptions) {
    this.invoker = invoker;
    if (typeof options.scope_key !== "string" || options.scope_key.length === 0)
      failDiag("scope_key is required: the mount serves exactly one scope");
    this.scopeKey = options.scope_key;
    this.pageLimit = reqLimit(options.pageLimit ?? 200, "pageLimit");
    this.tailLimit = reqLimit(options.tailLimit ?? 200, "tailLimit");
    this.pollIntervalMs = reqIntRange(options.pollIntervalMs ?? 1000, "pollIntervalMs", 10, 86400000);
    this.maxRows = reqIntRange(options.maxRows ?? DEFAULT_MAX_INDEX_ROWS, "maxRows", 1, 1000000);
    this.timer = options.timer ?? defaultTimer;
  }

  get lastError(): FsDiagError | null {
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

  get rowCount(): number {
    return this.state?.rows.size ?? 0;
  }

  viewStamp(viewId: string): number {
    const state = this.state;
    if (state === null) return 0;
    const view = hasOwn(state.schema.views, viewId) ? state.schema.views[viewId] : undefined;
    if (view?.key_cell === undefined) return state.cursor;
    return state.cellCursor.get(view.key_cell) ?? 0;
  }

  private async invoke(verb: "bundle.schema" | "log.snapshot" | "log.tail" | "query", payload: JcsObject): Promise<unknown> {
    try {
      return await this.invoker.invoke(verb, payload);
    } catch (error) {
      throw asFsDiagError(error);
    }
  }

  private logPayload(extra: JcsObject): JcsObject {
    return {
      mode: "state",
      max_taint: "clean",
      scope_key: this.scopeKey,
      ...extra,
    };
  }

  private applyEntry(
    schema: BundleSchema,
    rows: Map<string, IndexRow>,
    cellCursor: Map<string, number>,
    entry: ChangefeedRowEntry,
  ): boolean {
    if (entry.scope_key !== this.scopeKey) return false;
    const key = rowKey(entry.cell_type, entry.scope_key, entry.partition_key);
    const row = decideRow(schema, rows.get(key), entry);
    if (row === null) return false;
    if (!rows.has(key) && rows.size >= this.maxRows)
      throw new FsDiagError(
        DiagCode.E_CURSOR_EXPIRED,
        `state index row ceiling ${this.maxRows} reached at ${entry.cell_type}/${entry.partition_key}; narrow the mount scope or raise maxRows`,
      );
    rows.set(key, row);
    cellCursor.set(entry.cell_type, Math.max(cellCursor.get(entry.cell_type) ?? 0, entry.commit_seq));
    return true;
  }

  private async buildState(): Promise<IndexState> {
    const schema = decodeBundleSchema(await this.invoke("bundle.schema", {}));
    const rows = new Map<string, IndexRow>();
    const cellCursor = new Map<string, number>();
    const snapshot = await collectSnapshotPages(
      async (req) => {
        const raw = await this.invoke(
          "log.snapshot",
          this.logPayload({ limit: req.limit ?? this.pageLimit, ...(req.after_key !== undefined ? { after_key: req.after_key } : {}) }),
        );
        if (!isJcsObject(raw)) return failDiag("log.snapshot response must be an object");
        try {
          return decodeIpcResponse("log.snapshot", raw);
        } catch (error) {
          throw asFsDiagError(error);
        }
      },
      { mode: "state", max_taint: "clean", scope_keys: [this.scopeKey] },
      {
        page_limit: this.pageLimit,
        max_pages: MAX_SNAPSHOT_PAGES,
        max_entries: this.maxRows,
        expected_bundle_sha: schema.bundle_sha256,
        on_page: (page) => {
          for (const entry of page.entries) this.applyEntry(schema, rows, cellCursor, entry);
        },
      },
    );
    return { schema, rows, cellCursor, cursor: snapshot.snapshot_commit_seq, viewCache: new Map() };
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
      cursorExpiredDiag(error);
      return { applied: 0, needsRebuild: true, state };
    }
    if (batch.highWater < state.cursor)
      failDiag(`state index log.tail high_water_commit_seq ${batch.highWater} regressed below cursor ${state.cursor}`);
    if (batch.entries.some((entry) => entry.kind === "bundle_changed")) return { applied: 0, needsRebuild: true, state };
    const rows = new Map(state.rows);
    const cellCursor = new Map(state.cellCursor);
    let applied = 0;
    for (const entry of batch.entries) {
      if (entry.kind !== "row") continue;
      if (this.applyEntry(state.schema, rows, cellCursor, entry)) applied += 1;
    }
    const cursor = Math.max(state.cursor, batch.highWater);
    if (applied === 0 && cursor === state.cursor) return { applied, needsRebuild: false, state };
    return {
      applied,
      needsRebuild: false,
      state: { ...state, rows: applied > 0 ? rows : state.rows, cellCursor: applied > 0 ? cellCursor : state.cellCursor, cursor },
    };
  }

  private async rebuild(): Promise<SyncResult> {
    for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
      let fresh: IndexState;
      try {
        fresh = await this.buildState();
      } catch (error) {
        const diag = cursorExpiredDiag(error);
        if (attempt + 1 < MAX_REBUILD_ATTEMPTS) continue;
        throw diag;
      }
      const outcome = await this.syncState(fresh);
      if (outcome.needsRebuild) continue;
      this.swapState(outcome.state);
      this.lastErrorValue = null;
      return { applied: outcome.applied, rebuilt: true, cursor: outcome.state.cursor, generation: this.generationValue };
    }
    throw new FsDiagError(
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
          this.lastErrorValue = asFsDiagError(error);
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
    const visible = rows.filter((row) => row.doc !== null && row.deletedAt === null && !row.orphan && row.taint === "clean");
    return cellType === undefined ? visible : visible.filter((row) => row.cellType === cellType);
  }

  expectedEpochFor(cellType: string, partitionKey: string): number {
    return this.get(cellType, partitionKey)?.stateEpoch ?? 0;
  }

  async queryView(viewId: string, params: JcsObject = {}): Promise<readonly JcsObject[]> {
    if (this.state === null) await this.bootstrap();
    const state = this.state;
    if (state === null) return failDiag("state index is not bootstrapped");
    const view = hasOwn(state.schema.views, viewId) ? state.schema.views[viewId] : undefined;
    if (view === undefined) return failDiag(`state index view ${JSON.stringify(viewId)} is not in bundle.schema for this permit`);
    const cacheKey = `${viewId}\0${canonicalizeJcs(params)}`;
    const stamp = this.viewStamp(viewId);
    const cached = state.viewCache.get(cacheKey);
    if (cached !== undefined && cached.bundleSha256 === state.schema.bundle_sha256 && cached.stamp === stamp) return cached.rows;
    const raw = await this.invoke("query", { view: viewId, params });
    if (this.state !== state) return this.queryView(viewId, params);
    if (!isArrayOf<unknown>(raw)) return failDiag("state index query response must carry an items array");
    const rows = raw.map((row, index) => {
      if (!isJcsObject(row)) return failDiag(`state index query rows[${index}] must be an object`);
      return projectViewRow(view.columns, row);
    });
    if (!state.viewCache.has(cacheKey) && state.viewCache.size >= MAX_VIEW_CACHE_ENTRIES) {
      const oldest = state.viewCache.keys().next().value;
      if (oldest !== undefined) state.viewCache.delete(oldest);
    }
    state.viewCache.set(cacheKey, { bundleSha256: state.schema.bundle_sha256, stamp, rows });
    return rows;
  }
}
