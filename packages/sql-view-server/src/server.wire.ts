import {
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type JcsValue,
  MODULE_FIELD_SPEC,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ResolvedViewSpec,
  STRING_ARRAY_SPEC,
  type ServerHealth,
  VIEW_DEF_SPEC_BASE,
  type ViewEnvelope,
  type ViewQueryInput,
  type WireServerHandle,
  type WireTransport,
  canonicalizeJcs,
  contractError,
  decodeIpcRequest,
  decodeModuleFieldsCore,
  decodeStruct,
  isJcsObject,
  stripUndefined,
} from "@capcli/protocol";
import { type SqliteDatabase, type SqliteSession, nowMs, openSqliteDatabase, sleepMs } from "@capcli/runtime";
import { type WireClient, handleIpcFrame } from "@capcli/wire";

import { executeViewQuery } from "./view.wire.js";

interface SqlViewHandle {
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

export function openSqlViewHandle(input: {
  readonly dbPath?: string | undefined;
  readonly db?: SqliteSession | undefined;
}): SqlViewHandle {
  let owned: SqliteDatabase | null = null;
  let db: SqliteSession;
  if (input.db !== undefined) {
    db = input.db;
  } else if (input.dbPath !== undefined) {
    owned = openSqliteDatabase(input.dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });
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
      quarantined_count: 0,
      degraded: false,
      rebuilding: false,
    }),
    repair: () => {
      if (owned !== null && input.dbPath !== undefined) {
        owned.close();
        owned = openSqliteDatabase(input.dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });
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

interface StartSqlViewServerOptions {
  readonly dbPath?: string | undefined;
  readonly db?: SqliteSession | undefined;
  readonly defs: () => Readonly<Record<string, ResolvedViewSpec>>;
  readonly client?: WireClient | undefined;
  readonly serverId?: string | undefined;
  readonly minCommitWaitMs?: number | undefined;
  readonly chan?: Pick<WireTransport, "serve" | "token" | "compareToken"> | undefined;
}

type SqlViewMethod = "query.route" | "health" | "repair";

type SqlViewHandlers = { readonly [M in SqlViewMethod]: (req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]> };

interface SqlViewServerHandle extends WireServerHandle {
  readonly view: SqlViewHandle;
  readonly query: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly handleMethod: <M extends SqlViewMethod>(method: M, params: JcsObject) => Promise<IpcResponseMap[M]>;
}

const waitForCommitSeq = async (view: SqlViewHandle, minCommitSeq: number, waitMs: number): Promise<void> => {
  const deadline = nowMs() + waitMs;
  while (view.commitSeq() < minCommitSeq && nowMs() < deadline) await sleepMs(10);
};

export function validateViewDefParam(raw: JcsValue | undefined): ResolvedViewSpec | undefined {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) throw contractError("query.route def must be an object");
  const def = decodeStruct(
    raw,
    {
      id: { kind: "string", non_empty: true },
      ...MODULE_FIELD_SPEC,
      sql: { kind: "string", non_empty: true },
      key_col: { kind: "string", non_empty: true },
      key_cell: { kind: "string", optional: true, non_empty: true },
      priority_col: { kind: "string", optional: true, non_empty: true },
      ...VIEW_DEF_SPEC_BASE,
      volatile_cols: STRING_ARRAY_SPEC,
      secret_cols: STRING_ARRAY_SPEC,
      root_only: { kind: "boolean" },
    },
    { label: "query.route def" },
  );
  return { ...def, ...decodeModuleFieldsCore(raw, def.id, "query.route def") };
}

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
    const belowMin = req.min_commit_seq !== undefined && envelope.read_epoch < req.min_commit_seq;
    return {
      items: envelope.items,
      pagination: envelope.pagination,
      view_sha256: envelope.view_sha256,
      result_sha256: envelope.result_sha256,
      read_epoch: envelope.read_epoch,
      ...(envelope.stale_snapshot === true || belowMin ? { stale_snapshot: true } : {}),
      ...(envelope.degraded === true || belowMin ? { degraded: true } : {}),
      ...(envelope.quarantined_count !== undefined ? { quarantined_count: envelope.quarantined_count } : {}),
      taint: envelope.taint ?? (envelope.items.some((item) => item["taint"] === "untrusted") ? "untrusted" : "clean"),
    };
  };

  const handlers: SqlViewHandlers = {
    "query.route": async (req) => query(req),
    health: async (req) => {
      if (req.server_id !== undefined && req.server_id !== serverId)
        throw contractError(`sql-view-server health server_id ${req.server_id} does not match ${serverId}`);
      return { ...view.health(), id: serverId };
    },
    repair: async (req) => {
      if (req.provider !== serverId) throw contractError(`unknown sql view provider ${req.provider}`);
      return view.repair();
    },
  };

  const handleMethod = async <M extends SqlViewMethod>(method: M, params: JcsObject): Promise<IpcResponseMap[M]> => {
    if (!Object.hasOwn(handlers, method)) throw contractError(`sql-view-server does not serve ${method}`);
    return handlers[method](decodeIpcRequest(method, params));
  };

  let chanHandle: WireServerHandle | null = null;
  try {
    if (options.chan !== undefined) {
      const chan = options.chan;
      chanHandle = await chan.serve((frame) =>
        handleIpcFrame(
          frame,
          async (request) => {
            if (request.method !== "query.route" && request.method !== "health" && request.method !== "repair")
              throw contractError(`sql-view-server does not serve ${request.method}`);
            return stripUndefined({ ...(await handleMethod(request.method, request.params)) });
          },
          chan,
        ),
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
