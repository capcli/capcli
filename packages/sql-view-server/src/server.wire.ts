import {
  type IpcMethod,
  type JcsObject,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ResolvedViewSpec,
  type ServerHealth,
  type ViewEnvelope,
  type ViewQueryInput,
  type WireServerHandle,
  type WireTransport,
  assertClosedKeys,
  canonicalizeJcs,
  contractError,
  isJcsObject,
  queryRouteRequestOfParamsCore,
  resolvedViewSpecOfJcsCore,
  stripUndefined,
  unknownArrayOf,
} from "@capcli/protocol";
import { type SqliteDatabase, type SqliteSession, nowMs, openSqliteDatabase, sleepMs } from "@capcli/runtime";
import { type WireClient, handleIpcFrame } from "@capcli/wire";

import { executeViewQuery } from "./view.wire.js";

export interface SqlViewHandle {
  readonly db: SqliteSession;
  readonly execute: (def: ResolvedViewSpec, input: ViewQueryInput) => ViewEnvelope;
  readonly prefetch: (input: {
    readonly def: ResolvedViewSpec;
    readonly scope_key: string;
    readonly params: JcsObject;
  }) => Promise<ViewEnvelope>;
  readonly commitSeq: () => number;
  readonly health: () => ServerHealth;
  readonly repair: () => RepairResponse;
  readonly close: () => void;
}

const commitSeqOf = (db: SqliteSession): number =>
  db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;

const openReadonlyDb = (dbPath: string): SqliteDatabase =>
  openSqliteDatabase(dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });

export function openSqlViewHandle(input: {
  readonly dbPath?: string | undefined;
  readonly db?: SqliteSession | undefined;
}): SqlViewHandle {
  let owned: SqliteDatabase | null = null;
  let db: SqliteSession;
  if (input.db !== undefined) {
    db = input.db;
  } else if (input.dbPath !== undefined) {
    owned = openReadonlyDb(input.dbPath);
    db = owned.session;
  } else {
    throw contractError("sql-view-server requires dbPath or an injected readonly session");
  }
  return {
    get db() {
      return db;
    },
    execute: (def, query) => executeViewQuery(db, def, query),
    prefetch: async ({ def, scope_key, params }) => executeViewQuery(db, def, { scope_key, params }),
    commitSeq: () => commitSeqOf(db),
    health: () => ({
      ok: true,
      status: "up",
      high_water_commit_seq: commitSeqOf(db),
      lag_commit_seq: 0,
    }),
    repair: () => {
      if (owned !== null && input.dbPath !== undefined) {
        owned.close();
        owned = openReadonlyDb(input.dbPath);
        db = owned.session;
        return { rebuilt: true, high_water_commit_seq: commitSeqOf(db), quarantined_count: 0 };
      }
      return { rebuilt: false, high_water_commit_seq: commitSeqOf(db), quarantined_count: 0 };
    },
    close: () => {
      owned?.close();
      owned = null;
    },
  };
}

export interface StartSqlViewServerOptions {
  readonly dbPath?: string | undefined;
  readonly db?: SqliteSession | undefined;
  readonly defs: () => Readonly<Record<string, ResolvedViewSpec>>;
  readonly client?: WireClient | undefined;
  readonly serverId?: string | undefined;
  readonly minCommitWaitMs?: number | undefined;
  readonly chan?: Pick<WireTransport, "serve" | "token" | "compareToken"> | undefined;
}

export interface SqlViewServerHandle extends WireServerHandle {
  readonly view: SqlViewHandle;
  readonly query: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly handleMethod: (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
}

const waitForCommitSeq = async (view: SqlViewHandle, minCommitSeq: number, waitMs: number): Promise<void> => {
  const deadline = nowMs() + waitMs;
  while (view.commitSeq() < minCommitSeq && nowMs() < deadline) await sleepMs(10);
};

const DEF_KEYS: readonly string[] = [
  "id",
  "sql",
  "key_col",
  "key_cell",
  "priority_col",
  "optional_params",
  "params",
  "columns",
  "fence_cols",
  "volatile_cols",
  "secret_cols",
  "root_only",
];

const COLUMN_KEYS: readonly string[] = ["name", "type", "field_class", "nullable", "values"];

const PARAM_KEYS: readonly string[] = ["name", "type", "optional"];

const assertClosedEntryKeys = (entries: JcsValue | undefined, allowed: readonly string[], label: string): void => {
  for (const entry of unknownArrayOf(entries)) {
    if (isJcsObject(entry)) assertClosedKeys(entry, allowed, `query.route def ${label}`);
  }
};

export function validateViewDefParam(raw: JcsValue | undefined): ResolvedViewSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) throw contractError("query.route def must be an object");
  assertClosedKeys(raw, DEF_KEYS, "query.route def");
  assertClosedEntryKeys(raw["columns"], COLUMN_KEYS, "columns entry");
  assertClosedEntryKeys(raw["params"], PARAM_KEYS, "params entry");
  const def = resolvedViewSpecOfJcsCore(raw);
  if (def === undefined)
    throw contractError("query.route def must carry id, sql, key_col, string-array cols, column records, and root_only");
  return def;
}

const queryResultOf = (envelope: ViewEnvelope, readEpoch: number, minCommitSeq: number | undefined): QueryRouteResult => {
  const belowMin = minCommitSeq !== undefined && readEpoch < minCommitSeq;
  return {
    items: envelope.items,
    pagination: envelope.pagination,
    view_sha256: envelope.view_sha256,
    result_sha256: envelope.result_sha256,
    read_epoch: readEpoch,
    ...(envelope.stale_snapshot === true || belowMin ? { stale_snapshot: true } : {}),
    ...(envelope.degraded === true || belowMin ? { degraded: true } : {}),
    ...(envelope.quarantined_count !== undefined ? { quarantined_count: envelope.quarantined_count } : {}),
    taint: envelope.taint ?? (envelope.items.some((item) => item["taint"] === "untrusted") ? "untrusted" : "clean"),
  };
};

export async function startSqlViewServer(options: StartSqlViewServerOptions): Promise<SqlViewServerHandle> {
  const view = openSqlViewHandle({
    ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
    ...(options.db !== undefined ? { db: options.db } : {}),
  });
  const serverId = options.serverId ?? "view";

  const resolveQueryDef = (req: QueryRouteRequest) => {
    if (req.provider !== serverId) throw contractError(`unknown sql view provider ${req.provider}`);
    const defs = options.defs();
    const def = Object.hasOwn(defs, req.view) ? defs[req.view] : undefined;
    if (def === undefined) throw contractError(`unknown sql view ${req.provider}.${req.view}`);
    if (req.def !== undefined) {
      const callerDef = validateViewDefParam(stripUndefined({ ...req.def }));
      if (callerDef === undefined || canonicalizeJcs(stripUndefined({ ...callerDef })) !== canonicalizeJcs(stripUndefined({ ...def })))
        throw contractError(`query.route def for ${req.provider}.${req.view} does not match the registered view definition`);
    }
    return def;
  };

  const query = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    const def = resolveQueryDef(req);
    if (req.min_commit_seq !== undefined) await waitForCommitSeq(view, req.min_commit_seq, options.minCommitWaitMs ?? 2_000);
    const afterKey = req.after_key ?? req.cursor;
    const envelope = view.execute(def, {
      scope_key: req.scope_key,
      params: req.params,
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(afterKey !== undefined ? { after_key: afterKey } : {}),
      ...(req.cut_key !== undefined ? { cut_key: req.cut_key } : {}),
    });
    return queryResultOf(envelope, envelope.read_epoch, req.min_commit_seq);
  };

  const queryMethod = async (params: JcsObject): Promise<JcsValue> => {
    validateViewDefParam(params["def"]);
    const req: QueryRouteRequest = queryRouteRequestOfParamsCore(params);
    return stripUndefined({ ...(await query(req)) });
  };

  const methodHandlers: Partial<Record<IpcMethod, (params: JcsObject) => Promise<JcsValue>>> = {
    health: async () => stripUndefined({ ...view.health(), id: serverId }),
    repair: async () => stripUndefined({ ...view.repair() }),
    "query.route": queryMethod,
  };

  const handleMethod = async (method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    const handler = Object.hasOwn(methodHandlers, method) ? methodHandlers[method] : undefined;
    if (handler === undefined) throw contractError(`sql-view-server does not serve ${method}`);
    return handler(params);
  };

  let chanHandle: WireServerHandle | null = null;
  try {
    if (options.chan !== undefined) {
      const chan = options.chan;
      chanHandle = await chan.serve((frame) => handleIpcFrame(frame, (request) => handleMethod(request.method, request.params), chan));
    }

    if (options.client !== undefined) {
      await options.client.serverRegister({
        id: serverId,
        kind: "sql_view",
        views: Object.keys(options.defs()),
        health: view.health(),
      });
    }
  } catch (err) {
    if (chanHandle !== null) await chanHandle.stop().catch(() => undefined);
    view.close();
    throw err;
  }

  return {
    view,
    query,
    handleMethod,
    stop: async () => {
      if (chanHandle !== null) await chanHandle.stop();
      view.close();
    },
  };
}
