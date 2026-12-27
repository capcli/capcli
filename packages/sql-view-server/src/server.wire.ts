import {
  DiagCode,
  type IpcMethod,
  type JcsObject,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ResolvedViewEntry,
  type ServerHealth,
  type ViewEnvelope,
  type ViewQueryInput,
  createCapcliError,
  isJcsObject,
  queryRouteRequestOfParamsCore,
  resolvedViewEntryOfJcsCore,
  stripUndefined,
} from "@capcli/protocol";
import {
  type SqliteDatabase,
  type SqliteSession,
  ensurePrivateSocketDir,
  kernelSocketTransport,
  nowMs,
  openSqliteDatabase,
  serveIpcSocket,
  sleepMs,
  timingSafeTokenEq,
} from "@capcli/runtime";
import { type WireClient, createWireClient, handleIpcFrame } from "@capcli/wire";

import { executeViewQuery } from "./view.wire.js";

export interface SqlViewHandle {
  readonly db: SqliteSession;
  readonly execute: (def: ResolvedViewEntry, input: ViewQueryInput) => ViewEnvelope;
  readonly prefetch: (input: {
    readonly def: ResolvedViewEntry;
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

export function openSqlViewHandle(input: {
  readonly dbPath?: string | undefined;
  readonly db?: SqliteSession | undefined;
}): SqlViewHandle {
  let owned: SqliteDatabase | null = null;
  let db: SqliteSession;
  if (input.db !== undefined) {
    db = input.db;
  } else if (input.dbPath !== undefined) {
    owned = openSqliteDatabase(input.dbPath, {
      readonly: true,
      pragmas: { queryOnly: true, busyTimeoutMs: 500 },
    });
    db = owned.session;
  } else {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "sql-view-server requires dbPath or an injected readonly session",
      culprit: "caller",
    });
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
        owned = openSqliteDatabase(input.dbPath, {
          readonly: true,
          pragmas: { queryOnly: true, busyTimeoutMs: 500 },
        });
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
  readonly defs: () => Readonly<Record<string, ResolvedViewEntry>>;
  readonly client?: WireClient | undefined;
  readonly serverId?: string | undefined;
  readonly chanSocketPath?: string | undefined;
  readonly chanToken?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly minCommitWaitMs?: number | undefined;
}

export interface SqlViewServerHandle {
  readonly view: SqlViewHandle;
  readonly query: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly handleMethod: (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
  readonly stop: () => Promise<void>;
}

const waitForCommitSeq = async (view: SqlViewHandle, minCommitSeq: number, waitMs: number): Promise<void> => {
  const deadline = nowMs() + waitMs;
  while (view.commitSeq() < minCommitSeq && nowMs() < deadline) await sleepMs(10);
};

const DEF_KEYS: readonly string[] = [
  "id",
  "sql",
  "keyCol",
  "keyCell",
  "priorityCol",
  "optionalParams",
  "params",
  "columns",
  "fenceCols",
  "volatileCols",
  "secretCols",
  "rootOnly",
];

export function validateViewDefParam(raw: JcsValue | undefined): ResolvedViewEntry | undefined {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "query.route def must be an object", culprit: "caller" });
  for (const key of Object.keys(raw)) {
    if (!DEF_KEYS.includes(key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `query.route def has unknown key ${key}`, culprit: "caller" });
  }
  const def = resolvedViewEntryOfJcsCore(raw);
  if (def === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "query.route def must carry id, sql, keyCol, string-array cols, column records, and rootOnly",
      culprit: "caller",
    });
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

  const query = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    const def = req.def !== undefined ? validateViewDefParam(stripUndefined({ ...req.def })) : options.defs()[req.view];
    if (def === undefined)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown sql view ${req.provider}.${req.view}`,
        culprit: "caller",
      });
    if (req.min_commit_seq !== undefined) await waitForCommitSeq(view, req.min_commit_seq, options.minCommitWaitMs ?? 2_000);
    const afterKey = req.after_key ?? req.cursor;
    const envelope = view.execute(def, {
      scope_key: req.scope_key,
      params: req.params,
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(afterKey !== undefined ? { after_key: afterKey } : {}),
      ...(req.cut_key !== undefined ? { cut_key: req.cut_key } : {}),
    });
    return queryResultOf(envelope, view.commitSeq(), req.min_commit_seq);
  };

  const queryMethod = async (params: JcsObject): Promise<JcsValue> => {
    const def = validateViewDefParam(params["def"]);
    const parsed = queryRouteRequestOfParamsCore(params, false);
    const req: QueryRouteRequest = { ...parsed, ...(def !== undefined ? { def } : {}) };
    return stripUndefined({ ...(await query(req)) });
  };

  const methodHandlers: Partial<Record<IpcMethod, (params: JcsObject) => Promise<JcsValue>>> = {
    health: async () => stripUndefined({ ...view.health(), id: serverId }),
    repair: async () => stripUndefined({ ...view.repair() }),
    "query.route": queryMethod,
  };

  const handleMethod = async (method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    const handler = methodHandlers[method];
    if (handler === undefined)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `sql-view-server does not serve ${method}`,
        culprit: "caller",
      });
    return handler(params);
  };

  let chanHandle: { readonly stop: () => Promise<void> } | null = null;
  if (options.chanSocketPath !== undefined) {
    ensurePrivateSocketDir(options.dataDir ?? ".");
    chanHandle = await serveIpcSocket(options.chanSocketPath, (frame) =>
      handleIpcFrame(frame, (request) => handleMethod(request.method, request.params), {
        ...(options.chanToken !== undefined ? { token: options.chanToken } : {}),
        compareToken: timingSafeTokenEq,
      }),
    );
  }

  if (options.client !== undefined) {
    await options.client.serverRegister({
      id: serverId,
      kind: "sql_view",
      views: Object.keys(options.defs()),
      health: view.health(),
    });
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

export function createSqlViewKernelClient(input: {
  readonly kernelSocketPath: string;
  readonly dataDir: string;
  readonly token?: string | undefined;
}): WireClient {
  return createWireClient(kernelSocketTransport(input));
}
