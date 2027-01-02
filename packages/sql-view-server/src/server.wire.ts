import {
  type IpcResponseMap,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairResponse,
  type ResolvedViewSpec,
  type ServerHealth,
  type ViewEnvelope,
  type ViewQueryInput,
  type WireServerHandle,
  type WireTransport,
  canonicalizeJcs,
  contractError,
  stripUndefined,
} from "@capcli/protocol";
import { type SqliteDatabase, type SqliteSession, afterMs, nowMs, openSqliteDatabase } from "@capcli/runtime";
import { type WireClient, createIpcServerRouter } from "@capcli/wire";

import { commitSeqOf, executeViewQuery } from "./view.wire.js";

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

const openReadonly = (dbPath: string): SqliteDatabase =>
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
    owned = openReadonly(input.dbPath);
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
      if (owned === null || input.dbPath === undefined)
        return { rebuilt: false, high_water_commit_seq: commitSeqOf(db), quarantined_count: 0 };
      owned.close();
      owned = openReadonly(input.dbPath);
      db = owned.session;
      return { rebuilt: true, high_water_commit_seq: commitSeqOf(db), quarantined_count: 0 };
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
  readonly chan?: Pick<WireTransport, "serve" | "token" | "compare_token"> | undefined;
}

type SqlViewMethod = "query.route" | "health" | "repair";

interface SqlViewServerHandle extends WireServerHandle {
  readonly view: SqlViewHandle;
  readonly query: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly handleMethod: <M extends SqlViewMethod>(method: M, params: JcsObject) => Promise<IpcResponseMap[M]>;
}

const waitForCommitSeq = (view: SqlViewHandle, minCommitSeq: number, waitMs: number): Promise<void> =>
  new Promise((resolveWait) => {
    const deadline = nowMs() + waitMs;
    const poll = (backoffMs: number): void => {
      const remainingMs = deadline - nowMs();
      if (view.commitSeq() >= minCommitSeq || remainingMs <= 0) {
        resolveWait();
        return;
      }
      afterMs(Math.min(backoffMs, remainingMs), () => poll(Math.min(backoffMs * 2, 100)));
    };
    poll(10);
  });

export async function startSqlViewServer(options: StartSqlViewServerOptions): Promise<SqlViewServerHandle> {
  const view = openSqlViewHandle({
    ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
    ...(options.db !== undefined ? { db: options.db } : {}),
  });
  const serverId = options.serverId ?? "view";

  const resolveQueryDef = (req: QueryRouteRequest): ResolvedViewSpec => {
    if (req.provider !== serverId) throw contractError(`unknown sql view provider ${req.provider}`);
    const defs = options.defs();
    const def = Object.hasOwn(defs, req.view) ? defs[req.view] : undefined;
    if (def === undefined) throw contractError(`unknown sql view ${req.provider}.${req.view}`);
    if (req.def !== undefined && canonicalizeJcs(stripUndefined({ ...req.def })) !== canonicalizeJcs(stripUndefined({ ...def })))
      throw contractError(`query.route def for ${req.provider}.${req.view} does not match the registered view definition`);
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

  const router = createIpcServerRouter(
    {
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
    },
    { server_label: "sql-view-server", token: options.chan?.token, compare_token: options.chan?.compare_token },
  );

  const handleMethod = async <M extends SqlViewMethod>(method: M, params: JcsObject): Promise<IpcResponseMap[M]> => {
    if (method !== "query.route" && method !== "health" && method !== "repair")
      throw contractError(`sql-view-server does not serve ${method}`);
    return router.handle(method, params);
  };

  let chanHandle: WireServerHandle | null = null;
  try {
    if (options.chan !== undefined) chanHandle = await options.chan.serve((frame) => router.handle_frame(frame));
    if (options.client !== undefined)
      await options.client.server_register({
        id: serverId,
        kind: "sql_view",
        views: Object.keys(options.defs()),
        health: view.health(),
      });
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
