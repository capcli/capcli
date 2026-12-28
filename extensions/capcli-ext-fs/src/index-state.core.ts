import { DiagCode, canonicalizeJcs, isArrayOf, isJcsObject, isValidJcsValueCore } from "@capcli/protocol";
import type { ChangefeedEntry, ChangefeedRowEntry, JcsObject, JcsValue, Taint } from "@capcli/protocol";
import { everyMs } from "@capcli/runtime";
import type { TimerHandle } from "@capcli/runtime";
import { decodeBundleSchema, projectDoc, projectViewRow } from "./schema.core.js";
import type { BundleCellSchema, BundleSchema } from "./schema.core.js";
import { FsTransportError, asTransportError } from "./transport.core.js";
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
  readonly scopeKey?: string | undefined;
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

interface IndexState {
  readonly schema: BundleSchema;
  readonly rows: Map<string, IndexRow>;
  readonly cursor: number;
  readonly viewCache: Map<string, ViewCacheEntry>;
}

const rowKey = (cellType: string, scopeKey: string, partitionKey: string): string => `${cellType}\0${scopeKey}\0${partitionKey}`;

function fail(detail: string): never {
  throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, detail);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !isArrayOf<unknown>(value);

const reqInt = (value: unknown, path: string): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(`${path} must be a non-negative integer`);

const reqString = (value: unknown, path: string): string =>
  typeof value === "string" && value.length > 0 ? value : fail(`${path} must be a non-empty string`);

const reqLimit = (value: number, name: string): number =>
  Number.isInteger(value) && value >= 1 && value <= 200 ? value : fail(`${name} must be an integer 1..200`);

function decodeRowEntry(value: unknown, path: string): ChangefeedRowEntry {
  if (!isRecord(value)) return fail(`${path} must be an object`);
  if (value["kind"] !== "row") return fail(`${path}.kind must be "row"`);
  const taint = value["taint"];
  if (taint !== "clean" && taint !== "untrusted") return fail(`${path}.taint must be "clean" or "untrusted"`);
  const deletedAt = value["deleted_at"];
  if (deletedAt !== null && typeof deletedAt !== "number") return fail(`${path}.deleted_at must be a number or null`);
  const postState = value["post_state"];
  if (postState === undefined) return fail(`${path}.post_state is required`);
  if (!isValidJcsValueCore(postState)) return fail(`${path}.post_state must be a JCS value or null`);
  return {
    kind: "row",
    commit_seq: reqInt(value["commit_seq"], `${path}.commit_seq`),
    seq: reqInt(value["seq"], `${path}.seq`),
    state_epoch: reqInt(value["state_epoch"], `${path}.state_epoch`),
    schema_ver: reqInt(value["schema_ver"], `${path}.schema_ver`),
    cell_type: reqString(value["cell_type"], `${path}.cell_type`),
    partition_key: reqString(value["partition_key"], `${path}.partition_key`),
    scope_key: reqString(value["scope_key"], `${path}.scope_key`),
    taint,
    deleted_at: deletedAt,
    ctx_ts: reqInt(value["ctx_ts"], `${path}.ctx_ts`),
    post_state: postState,
  };
}

function decodeTailEntry(value: unknown, path: string): ChangefeedEntry {
  if (!isRecord(value)) return fail(`${path} must be an object`);
  if (value["kind"] === "bundle_changed") {
    const direction = value["direction"];
    if (direction !== "forward" && direction !== "rollback") return fail(`${path}.direction must be "forward" or "rollback"`);
    const fromSha = value["from_sha"];
    if (fromSha !== null && typeof fromSha !== "string") return fail(`${path}.from_sha must be a string or null`);
    return {
      kind: "bundle_changed",
      commit_seq: reqInt(value["commit_seq"], `${path}.commit_seq`),
      from_sha: fromSha,
      to_sha: reqString(value["to_sha"], `${path}.to_sha`),
      direction,
      schema_hash: reqString(value["schema_hash"], `${path}.schema_hash`),
    };
  }
  const row = decodeRowEntry(value, path);
  return { ...row, state_epoch: row.state_epoch + 1 };
}

interface SnapshotPage {
  readonly entries: readonly ChangefeedRowEntry[];
  readonly snapshotCommitSeq: number;
  readonly bundleSha: string | null;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

function decodeSnapshotPage(value: unknown): SnapshotPage {
  if (!isRecord(value)) return fail("log.snapshot response must be an object");
  const entriesRaw = value["entries"];
  if (!isArrayOf<unknown>(entriesRaw)) return fail("log.snapshot entries must be an array");
  const bundleSha = value["bundle_sha"];
  if (bundleSha !== null && typeof bundleSha !== "string") return fail("log.snapshot bundle_sha must be a string or null");
  const nextCursor = value["next_cursor"];
  if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string")
    return fail("log.snapshot next_cursor must be a string or null");
  return {
    entries: entriesRaw.map((entry, index) => decodeRowEntry(entry, `log.snapshot entries[${index}]`)),
    snapshotCommitSeq: reqInt(value["snapshot_commit_seq"], "log.snapshot snapshot_commit_seq"),
    bundleSha,
    hasMore: value["has_more"] === true,
    nextCursor: typeof nextCursor === "string" ? nextCursor : null,
  };
}

interface TailBatch {
  readonly entries: readonly ChangefeedEntry[];
  readonly highWater: number;
}

function decodeTailBatch(value: unknown): TailBatch {
  if (!isRecord(value)) return fail("log.tail response must be an object");
  const entriesRaw = value["entries"];
  if (!isArrayOf<unknown>(entriesRaw)) return fail("log.tail entries must be an array");
  return {
    entries: entriesRaw.map((entry, index) => decodeTailEntry(entry, `log.tail entries[${index}]`)),
    highWater: reqInt(value["high_water_commit_seq"], "log.tail high_water_commit_seq"),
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
  return { doc: projectDoc(cell.field_classes, entry.post_state), evicted: false, orphan: false };
}

function decideRow(
  schema: BundleSchema,
  existing: IndexRow | undefined,
  entry: ChangefeedRowEntry,
  maxTaint: "clean" | "untrusted",
): IndexRow | null {
  const cell = schema.cells[entry.cell_type];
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
  if (isRecord(raw)) {
    for (const key of ["items", "rows", "entities"]) {
      const rows = raw[key];
      if (isArrayOf<unknown>(rows)) return rows;
    }
  }
  return fail("query response must carry an items array");
};

export class FsStateIndex {
  private readonly invoker: RpcInvoker;
  private readonly scopeKey: string | undefined;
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
  lastError: FsTransportError | null = null;

  constructor(invoker: RpcInvoker, options: FsStateIndexOptions = {}) {
    this.invoker = invoker;
    this.scopeKey = options.scopeKey;
    this.maxTaint = options.maxTaint ?? "clean";
    this.pageLimit = reqLimit(options.pageLimit ?? 200, "pageLimit");
    this.tailLimit = reqLimit(options.tailLimit ?? 200, "tailLimit");
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.timer = options.timer ?? defaultTimer;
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
      ...(this.scopeKey !== undefined ? { scope_key: this.scopeKey } : {}),
      ...extra,
    };
  }

  private async buildState(): Promise<IndexState> {
    const schema = decodeBundleSchema(await this.invoke("bundle.schema", {}));
    const rows = new Map<string, IndexRow>();
    let afterKey: string | undefined;
    let pageOneSeq: number | null = null;
    for (;;) {
      const page = decodeSnapshotPage(
        await this.invoke(
          "log.snapshot",
          this.logPayload({ limit: this.pageLimit, ...(afterKey !== undefined ? { after_key: afterKey } : {}) }),
        ),
      );
      if (pageOneSeq === null) pageOneSeq = page.snapshotCommitSeq;
      for (const entry of page.entries) {
        const update = decideEntry(schema, rows, entry, this.maxTaint);
        if (update !== null) rows.set(update.key, update.row);
      }
      if (!page.hasMore) break;
      if (page.nextCursor === null || page.nextCursor.length === 0) fail("log.snapshot has_more without next_cursor");
      afterKey = page.nextCursor;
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
    if (batch.entries.some((entry) => entry.kind === "bundle_changed")) return { applied: 0, needsRebuild: true, state };
    const rows = new Map(state.rows);
    let applied = 0;
    for (const entry of batch.entries) {
      if (entry.kind !== "row") continue;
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
      const fresh = await this.buildState();
      const outcome = await this.syncState(fresh);
      if (outcome.needsRebuild) continue;
      this.swapState(outcome.state);
      this.lastError = null;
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
    this.lastError = null;
    return { applied: outcome.applied, rebuilt: false, cursor: outcome.state.cursor, generation: this.generationValue };
  }

  start(): void {
    if (this.pollHandle !== undefined) return;
    this.pollHandle = this.timer.setInterval(() => {
      if (this.syncing) return;
      this.syncing = true;
      void this.syncOnce()
        .catch((error: unknown) => {
          this.lastError = asTransportError(error);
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

  get(cellType: string, partitionKey: string, scopeKey?: string): IndexRow | undefined {
    if (this.state === null) return undefined;
    if (scopeKey !== undefined) return this.state.rows.get(rowKey(cellType, scopeKey, partitionKey));
    if (this.scopeKey !== undefined) return this.state.rows.get(rowKey(cellType, this.scopeKey, partitionKey));
    for (const row of this.state.rows.values()) if (row.cellType === cellType && row.partitionKey === partitionKey) return row;
    return undefined;
  }

  list(cellType?: string): readonly IndexRow[] {
    if (this.state === null) return [];
    const rows = [...this.state.rows.values()];
    const visible = rows.filter(
      (row) => row.doc !== null && row.deletedAt === null && !row.orphan && (this.maxTaint === "untrusted" || row.taint === "clean"),
    );
    return cellType === undefined ? visible : visible.filter((row) => row.cellType === cellType);
  }

  expectedEpochFor(cellType: string, partitionKey: string, scopeKey?: string): number {
    return this.get(cellType, partitionKey, scopeKey)?.stateEpoch ?? 0;
  }

  async queryView(viewId: string, params: JcsObject = {}): Promise<readonly JcsObject[]> {
    if (this.state === null) await this.bootstrap();
    const state = this.state;
    if (state === null) return fail("state index is not bootstrapped");
    const view = state.schema.views[viewId];
    if (view === undefined) fail(`view ${JSON.stringify(viewId)} is not in bundle.schema for this permit`);
    const cacheKey = `${viewId}\0${canonicalizeJcs(params)}`;
    const cached = state.viewCache.get(cacheKey);
    if (cached !== undefined && cached.bundleSha256 === state.schema.bundle_sha256 && cached.cursor === state.cursor) return cached.rows;
    const cursorAtQuery = state.cursor;
    const raw = await this.invoke("query", { view: viewId, params });
    if (this.state !== state) return this.queryView(viewId, params);
    const rows = queryRows(raw).map((row, index) => {
      if (!isJcsObject(row)) return fail(`query rows[${index}] must be an object`);
      return projectViewRow(view.columns, row);
    });
    state.viewCache.set(cacheKey, { bundleSha256: state.schema.bundle_sha256, cursor: cursorAtQuery, rows });
    return rows;
  }
}
