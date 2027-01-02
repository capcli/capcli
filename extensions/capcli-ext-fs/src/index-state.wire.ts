import {
  DiagCode,
  canonicalizeJcs,
  decodeChangefeedEntry,
  decodeIpcResponse,
  decodeStruct,
  hasOwn,
  isArrayOf,
  isJcsObject,
} from "@capcli/protocol";
import type { BundleCellSchema, BundleSchema, ChangefeedEntry, ChangefeedRowEntry, JcsObject, JcsValue, Taint } from "@capcli/protocol";
import { everyMs } from "@capcli/runtime";
import type { TimerHandle } from "@capcli/runtime";
import { collectSnapshotPages } from "@capcli/wire";
import { FsDiagError } from "./errno.core.js";
import { decodeBundleSchema, projectDoc, projectViewRow } from "./schema.core.js";
import { asFsDiagError, cursorExpiredDiag, failDiag, reqIntRange } from "./transport.core.js";
import type { RpcInvoker } from "./transport.core.js";

export interface IndexRow {
  readonly cell_type: string;
  readonly partition_key: string;
  readonly scope_key: string;
  readonly doc: JcsValue | null;
  readonly state_epoch: number;
  readonly taint: Taint;
  readonly deleted_at: number | null;
  readonly commit_seq: number;
  readonly evicted: boolean;
  readonly orphan: boolean;
}

export interface FsTimer {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface FsStateIndexOptions {
  readonly scope_key: string;
  readonly page_limit?: number | undefined;
  readonly tail_limit?: number | undefined;
  readonly poll_interval_ms?: number | undefined;
  readonly max_rows?: number | undefined;
  readonly timer?: FsTimer | undefined;
}

export interface SyncResult {
  readonly applied: number;
  readonly rebuilt: boolean;
  readonly cursor: number;
  readonly generation: number;
}

interface ViewCacheEntry {
  readonly bundle_sha256: string | null;
  readonly stamp: number;
  readonly rows: readonly JcsObject[];
}

interface SyncOutcome {
  readonly applied: number;
  readonly needs_rebuild: boolean;
  readonly state: IndexState;
}

const MAX_REBUILD_ATTEMPTS = 3;
const MAX_SNAPSHOT_PAGES = 10000;
const MAX_VIEW_CACHE_ENTRIES = 128;
export const DEFAULT_MAX_INDEX_ROWS = 100000;

interface IndexState {
  readonly schema: BundleSchema;
  readonly rows: Map<string, IndexRow>;
  readonly cell_cursor: Map<string, number>;
  readonly cursor: number;
  readonly view_cache: Map<string, ViewCacheEntry>;
}

const rowKey = (cell_type: string, scope_key: string, partition_key: string): string => `${cell_type}\0${scope_key}\0${partition_key}`;

const reqLimit = (value: number, name: string): number => reqIntRange(value, name, 1, 200);

interface TailBatch {
  readonly entries: readonly ChangefeedEntry[];
  readonly high_water_commit_seq: number;
}

function decodeTailBatch(value: unknown): TailBatch {
  return decodeStruct(
    value,
    {
      entries: {
        kind: "array",
        label: "log.tail entries",
        items: { kind: "custom", decode: (entry, label) => decodeChangefeedEntry(entry, label, failDiag) },
      },
      high_water_commit_seq: { kind: "int", min: 0, label: "log.tail.high_water_commit_seq" },
    },
    { label: "log.tail response", fail: failDiag },
  );
}

const isOrphan = (entry: ChangefeedRowEntry): boolean => entry.post_state === null && entry.deleted_at === null && entry.taint === "clean";

const isEviction = (entry: ChangefeedRowEntry): boolean =>
  entry.post_state === null && entry.deleted_at === null && entry.taint === "untrusted";

const isStale = (existing: IndexRow, entry: ChangefeedRowEntry): boolean =>
  entry.state_epoch < existing.state_epoch ||
  (entry.state_epoch === existing.state_epoch && !(isEviction(entry) && !existing.evicted && existing.deleted_at === null));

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
    cell_type: entry.cell_type,
    partition_key: entry.partition_key,
    scope_key: entry.scope_key,
    doc: projection.doc,
    state_epoch: entry.state_epoch,
    taint: entry.taint,
    deleted_at: entry.deleted_at,
    commit_seq: entry.commit_seq,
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
  private readonly scope_key: string;
  private readonly page_limit: number;
  private readonly tail_limit: number;
  private readonly poll_interval_ms: number;
  private readonly max_rows: number;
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
    this.scope_key = options.scope_key;
    this.page_limit = reqLimit(options.page_limit ?? 200, "page_limit");
    this.tail_limit = reqLimit(options.tail_limit ?? 200, "tail_limit");
    this.poll_interval_ms = reqIntRange(options.poll_interval_ms ?? 1000, "poll_interval_ms", 10, 86400000);
    this.max_rows = reqIntRange(options.max_rows ?? DEFAULT_MAX_INDEX_ROWS, "max_rows", 1, 1000000);
    this.timer = options.timer ?? defaultTimer;
  }

  get last_error(): FsDiagError | null {
    return this.lastErrorValue;
  }

  get schema(): BundleSchema | null {
    return this.state?.schema ?? null;
  }

  get cursor(): number {
    return this.state?.cursor ?? 0;
  }

  get bundle_sha256(): string | null {
    return this.state?.schema.bundle_sha256 ?? null;
  }

  get generation(): number {
    return this.generationValue;
  }

  get row_count(): number {
    return this.state?.rows.size ?? 0;
  }

  viewStamp(view_id: string): number {
    const state = this.state;
    if (state === null) return 0;
    const view = hasOwn(state.schema.views, view_id) ? state.schema.views[view_id] : undefined;
    if (view?.key_cell === undefined) return state.cursor;
    return state.cell_cursor.get(view.key_cell) ?? 0;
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
      scope_key: this.scope_key,
      ...extra,
    };
  }

  private applyEntry(
    schema: BundleSchema,
    rows: Map<string, IndexRow>,
    cell_cursor: Map<string, number>,
    entry: ChangefeedRowEntry,
  ): boolean {
    if (entry.scope_key !== this.scope_key) return false;
    const key = rowKey(entry.cell_type, entry.scope_key, entry.partition_key);
    const row = decideRow(schema, rows.get(key), entry);
    if (row === null) return false;
    if (!rows.has(key) && rows.size >= this.max_rows)
      throw new FsDiagError(
        DiagCode.E_CURSOR_EXPIRED,
        `state index row ceiling ${this.max_rows} reached at ${entry.cell_type}/${entry.partition_key}; narrow the mount scope or raise max_rows`,
      );
    rows.set(key, row);
    cell_cursor.set(entry.cell_type, Math.max(cell_cursor.get(entry.cell_type) ?? 0, entry.commit_seq));
    return true;
  }

  private async buildState(): Promise<IndexState> {
    const schema = decodeBundleSchema(await this.invoke("bundle.schema", {}));
    const rows = new Map<string, IndexRow>();
    const cell_cursor = new Map<string, number>();
    const snapshot = await collectSnapshotPages(
      async (req) => {
        const raw = await this.invoke(
          "log.snapshot",
          this.logPayload({ limit: req.limit ?? this.page_limit, ...(req.after_key !== undefined ? { after_key: req.after_key } : {}) }),
        );
        if (!isJcsObject(raw)) return failDiag("log.snapshot response must be an object");
        try {
          return decodeIpcResponse("log.snapshot", raw);
        } catch (error) {
          throw asFsDiagError(error);
        }
      },
      { mode: "state", max_taint: "clean", scope_keys: [this.scope_key] },
      {
        page_limit: this.page_limit,
        max_pages: MAX_SNAPSHOT_PAGES,
        max_entries: this.max_rows,
        expected_bundle_sha: schema.bundle_sha256,
        on_page: (page) => {
          for (const entry of page.entries) this.applyEntry(schema, rows, cell_cursor, entry);
        },
      },
    );
    return { schema, rows, cell_cursor, cursor: snapshot.snapshot_commit_seq, view_cache: new Map() };
  }

  private swapState(fresh: IndexState): void {
    if (this.state !== null) this.generationValue += 1;
    this.state = fresh;
  }

  private async syncState(state: IndexState): Promise<SyncOutcome> {
    let batch: TailBatch;
    try {
      batch = decodeTailBatch(await this.invoke("log.tail", this.logPayload({ limit: this.tail_limit, after_seq: state.cursor })));
    } catch (error) {
      cursorExpiredDiag(error);
      return { applied: 0, needs_rebuild: true, state };
    }
    if (batch.high_water_commit_seq < state.cursor)
      failDiag(`state index log.tail high_water_commit_seq ${batch.high_water_commit_seq} regressed below cursor ${state.cursor}`);
    if (batch.entries.some((entry) => entry.kind === "bundle_changed")) return { applied: 0, needs_rebuild: true, state };
    const rows = new Map(state.rows);
    const cell_cursor = new Map(state.cell_cursor);
    let applied = 0;
    for (const entry of batch.entries) {
      if (entry.kind !== "row") continue;
      if (this.applyEntry(state.schema, rows, cell_cursor, entry)) applied += 1;
    }
    const cursor = Math.max(state.cursor, batch.high_water_commit_seq);
    if (applied === 0 && cursor === state.cursor) return { applied, needs_rebuild: false, state };
    return {
      applied,
      needs_rebuild: false,
      state: { ...state, rows: applied > 0 ? rows : state.rows, cell_cursor: applied > 0 ? cell_cursor : state.cell_cursor, cursor },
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
      if (outcome.needs_rebuild) continue;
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
    if (outcome.needs_rebuild) return this.rebuild();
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
    }, this.poll_interval_ms);
  }

  stop(): void {
    if (this.pollHandle === undefined) return;
    this.timer.clearInterval(this.pollHandle);
    this.pollHandle = undefined;
  }

  get(cell_type: string, partition_key: string): IndexRow | undefined {
    if (this.state === null) return undefined;
    return this.state.rows.get(rowKey(cell_type, this.scope_key, partition_key));
  }

  list(cell_type?: string): readonly IndexRow[] {
    if (this.state === null) return [];
    const rows = [...this.state.rows.values()];
    const visible = rows.filter((row) => row.doc !== null && row.deleted_at === null && !row.orphan && row.taint === "clean");
    return cell_type === undefined ? visible : visible.filter((row) => row.cell_type === cell_type);
  }

  expectedEpochFor(cell_type: string, partition_key: string): number {
    return this.get(cell_type, partition_key)?.state_epoch ?? 0;
  }

  async queryView(view_id: string, params: JcsObject = {}): Promise<readonly JcsObject[]> {
    if (this.state === null) await this.bootstrap();
    const state = this.state;
    if (state === null) return failDiag("state index is not bootstrapped");
    const view = hasOwn(state.schema.views, view_id) ? state.schema.views[view_id] : undefined;
    if (view === undefined) return failDiag(`state index view ${JSON.stringify(view_id)} is not in bundle.schema for this permit`);
    const cacheKey = `${view_id}\0${canonicalizeJcs(params)}`;
    const stamp = this.viewStamp(view_id);
    const cached = state.view_cache.get(cacheKey);
    if (cached !== undefined && cached.bundle_sha256 === state.schema.bundle_sha256 && cached.stamp === stamp) return cached.rows;
    const raw = await this.invoke("query", { view: view_id, params });
    if (this.state !== state) return this.queryView(view_id, params);
    if (!isArrayOf<unknown>(raw)) return failDiag("state index query response must carry an items array");
    const rows = raw.map((row, index) => {
      if (!isJcsObject(row)) return failDiag(`state index query rows[${index}] must be an object`);
      return projectViewRow(view.columns, row);
    });
    if (!state.view_cache.has(cacheKey) && state.view_cache.size >= MAX_VIEW_CACHE_ENTRIES) {
      const oldest = state.view_cache.keys().next().value;
      if (oldest !== undefined) state.view_cache.delete(oldest);
    }
    state.view_cache.set(cacheKey, { bundle_sha256: state.schema.bundle_sha256, stamp, rows });
    return rows;
  }
}
