import { Database } from "bun:sqlite";
import {
  admitSignal,
  asSqlRecord,
  buildViewDefinition,
  executeViewQuery,
  grantPermit,
  optSqlStr,
  reconcileAmbiguousIo,
  reqSqlStr,
  runDispatchBatchSync,
} from "@capcli/engine";
import {
  CapcliDomainError,
  type DiagnosticCode,
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type ScenarioDrainOptions,
  type ScenarioHarness,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  type ScenarioQueryResult,
  type SchemaNode,
  type Taint,
  type ViewDefinition,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import type { ExtractedBundleArtifacts } from "./verify.types";

const MAX_DRAIN_CYCLES = 1_000;
const failScenario: (msg: string) => never = (msg) => {
  throw createCapcliError("E_VERIFY_SCENARIO", msg, "cell");
};
const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

const dotGetRaw = (obj: JcsValue, path: string): JcsValue | undefined => {
  let cur: JcsValue = obj;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    if (!isJcsObject(cur)) return undefined;
    const next = cur[seg];
    if (next === undefined) return undefined;
    cur = next;
  }
  return cur;
};
const dotGet = (obj: JcsValue, path: string): string | undefined => {
  const cur = dotGetRaw(obj, path);
  return typeof cur === "string" && cur.length > 0 ? cur : typeof cur === "number" && Number.isFinite(cur) ? String(cur) : undefined;
};

const stateSchemasOf = (artifacts: ExtractedBundleArtifacts): Readonly<Record<string, SchemaNode>> =>
  Object.fromEntries(
    Object.entries(artifacts.cellModules).flatMap(([id, e]) =>
      e.module.manifest.state_schema !== null ? [[id, e.module.manifest.state_schema]] : [],
    ),
  );

function withScenarioDb<T>(store: EngineStoreHandle, fn: (db: Database) => T): T {
  const db = new Database(store.dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return fn(db);
  } finally {
    db.close();
  }
}

export function createScenarioHarness(
  store: EngineStoreHandle,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  scopeKey: string,
  startMs: number,
): ScenarioHarness {
  let clock = startMs;
  let seq = 0;
  const cleanPermit = grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: scopeKey,
    rights: ["*"],
    turn_budget: 1_000_000,
  });
  const untrustedPermit = grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "untrusted",
    scope_key: scopeKey,
    rights: ["*"],
    turn_budget: 1_000_000,
  });
  const mockDefaults = new Map<string, JcsValue>();
  const mockQueues = new Map<string, ScenarioIoSequenceStep[]>();
  const mockFaults = new Map<string, ScenarioIoFault>();
  const viewCache = new Map<string, ViewDefinition>();
  const stateSchemas = stateSchemasOf(artifacts);

  const emitTarget = (target: string, payload: JcsValue, taint: Taint, activeScope: string): void => {
    const parsed = parseSignalTarget(target);
    const spec =
      parsed.kind === "io"
        ? parsed.resourceId !== undefined && parsed.op !== undefined
          ? artifacts.resources[parsed.resourceId]?.operations[parsed.op]
          : undefined
        : artifacts.registryCells[parsed.cellId]?.messages[parsed.msgName];
    if (spec === undefined) failScenario(`unknown scenario target ${target}`);
    const schema =
      parsed.kind === "io" && "req" in spec ? spec.req : "schema" in spec ? spec.schema : failScenario(`missing schema for ${target}`);
    const requireClean = parsed.kind === "io" ? true : "require_clean" in spec ? spec.require_clean : false;
    seq += 1;
    admitSignal(store, {
      target,
      payload,
      schema,
      permitId: taint === "clean" ? cleanPermit.permit_id : untrustedPermit.permit_id,
      signalId: `scen_sig_${seq}`,
      corrId: `scen_corr_${seq}`,
      taint,
      requireClean,
      scopeKey: activeScope,
    });
  };

  const processOutbox = (hold: ReadonlySet<string>): number =>
    withScenarioDb(store, (db) => {
      let processed = 0;
      for (const raw of db
        .query("SELECT id, resource_id, op, reply_to, scope_key FROM io_outbox WHERE status = 'pending' ORDER BY deliver_at ASC, id ASC")
        .all()) {
        const r = asSqlRecord(raw, "io_outbox");
        const id = reqSqlStr(r, "id", "io_outbox");
        const resourceId = reqSqlStr(r, "resource_id", "io_outbox");
        const op = reqSqlStr(r, "op", "io_outbox");
        const replyTo = optSqlStr(r, "reply_to", "io_outbox") ?? "";
        const rowScope = reqSqlStr(r, "scope_key", "io_outbox");
        const key = ioKey(resourceId, op);
        if (hold.has(key)) continue;
        processed += 1;
        const fault = mockFaults.get(key);
        if (fault !== undefined) {
          const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
          db.run("UPDATE io_outbox SET status = ? WHERE id = ?", [ambiguous ? "ambiguous" : "failed", id]);
          if (!ambiguous && replyTo.length > 0)
            emitTarget(
              replyTo,
              { ok: false, error_code: "E_IO_UPSTREAM", ...(fault.status !== undefined ? { http_status: fault.status } : {}), io_id: id },
              "clean",
              rowScope,
            );
          continue;
        }
        const queue = mockQueues.get(key);
        const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
        const defBody = mockDefaults.has(key) ? mockDefaults.get(key) : artifacts.resources[resourceId]?.operations[op]?.simMock;
        if (queued === undefined && defBody === undefined) {
          db.run("UPDATE io_outbox SET status = 'failed' WHERE id = ?", [id]);
          failScenario(`missing mockIo for ${key}`);
        }
        const status = queued?.status ?? 200;
        const body = queued?.body ?? defBody;
        const ok = status >= 200 && status < 300;
        db.run("UPDATE io_outbox SET status = ? WHERE id = ?", [ok ? "done" : "failed", id]);
        if (replyTo.length > 0)
          emitTarget(
            replyTo,
            {
              ok,
              ...(body !== undefined ? { data: body } : {}),
              ...(ok ? {} : { error_code: "E_IO_UPSTREAM" }),
              http_status: status,
              io_id: id,
            },
            "clean",
            rowScope,
          );
      }
      return processed;
    });

  const queryScoped = (targetScope: string, viewId: string, params: JcsObject): ScenarioQueryResult => {
    let def = viewCache.get(viewId);
    if (def === undefined) {
      const view = artifacts.views[viewId];
      if (view === undefined) failScenario(`unknown scenario view ${viewId}`);
      def = buildViewDefinition(viewId, view.sql, parseAndProveViewSqlCore(viewId, view.sql, stateSchemas));
      viewCache.set(viewId, def);
    }
    const env = executeViewQuery(store, def, { scopeKey: targetScope, params });
    return {
      items: env.items,
      pagination: env.pagination,
      view_sha256: env.view_sha256,
      result_sha256: env.result_sha256,
      read_epoch: env.read_epoch,
    };
  };

  return {
    nowMs: () => clock,
    emit: (target, payload) => emitTarget(target, payload, "clean", scopeKey),
    emitUntrusted: (target, payload) => emitTarget(target, payload, "untrusted", scopeKey),
    drain: (opts?: ScenarioDrainOptions) => {
      const hold = new Set((opts?.holdIo ?? []).map(([r, o]) => ioKey(r, o)));
      for (let cycle = 0; cycle < MAX_DRAIN_CYCLES; cycle += 1) {
        const batch = runDispatchBatchSync(store, stagingDir, clock, artifacts.systemManifest.limits);
        const ioCount = processOutbox(hold);
        if (batch.claimed === 0 && ioCount === 0) return;
      }
      failScenario(`drain exceeded ${MAX_DRAIN_CYCLES} cycles`);
    },
    advanceClockMs: (ms) => {
      clock += ms;
    },
    mockIo: (resourceId, op, body) => {
      mockFaults.delete(ioKey(resourceId, op));
      mockQueues.delete(ioKey(resourceId, op));
      mockDefaults.set(ioKey(resourceId, op), body);
    },
    mockIoSequence: (resourceId, op, steps) => {
      mockFaults.delete(ioKey(resourceId, op));
      mockQueues.set(ioKey(resourceId, op), [...steps]);
    },
    mockIoFault: (resourceId, op, fault) => {
      mockFaults.set(ioKey(resourceId, op), fault);
    },
    reconcileIo: (resourceId, op, resolution, payload) => {
      const ioId = withScenarioDb(store, (db) => {
        const row = db
          .query(
            "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
          )
          .get(resourceId, op);
        return row === null || row === undefined ? null : reqSqlStr(asSqlRecord(row, "io_outbox"), "id", "io_outbox");
      });
      if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
      reconcileAmbiguousIo(store, { ioId, resolution, payload });
    },
    injectWebhook: (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined) failScenario(`resource ${resourceId} has no webhook`);
      const targetScope = hook.scopeKey ?? (hook.scopeKeyFrom !== undefined ? dotGet(body, hook.scopeKeyFrom) : undefined);
      if (targetScope === undefined) failScenario(`webhook ${resourceId} missing scope_key at ${hook.scopeKeyFrom ?? "scopeKey"}`);
      const partKey = hook.partitionKeyFrom !== undefined ? dotGet(body, hook.partitionKeyFrom) : undefined;
      const dot = hook.target.lastIndexOf(".");
      const target =
        partKey !== undefined && !hook.target.includes(":") && dot > 0
          ? `${hook.target.slice(0, dot)}:${partKey}${hook.target.slice(dot)}`
          : hook.target;
      const mapped =
        hook.payloadMap === undefined
          ? body
          : Object.fromEntries(
              Object.entries(hook.payloadMap).flatMap(([k, path]) => {
                const v = dotGetRaw(body, path);
                return v !== undefined ? [[k, v]] : [];
              }),
            );
      emitTarget(target, mapped, "untrusted", targetScope);
    },
    assertCell: (cellId, partitionKey, pred) => {
      const state = withScenarioDb(store, (db) => {
        const row = db
          .query("SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL")
          .get(cellId, scopeKey, partitionKey);
        if (row === null || row === undefined) return null;
        const parsed = parseJcs(reqSqlStr(asSqlRecord(row, "cells"), "json_state", "cells"));
        return isJcsObject(parsed) ? parsed : null;
      });
      if (!pred(state)) failScenario(`assertCell failed for ${cellId}:${partitionKey}`);
    },
    assertDenied: (fn, expectedCode: DiagnosticCode) => {
      try {
        fn();
      } catch (err) {
        if (err instanceof CapcliDomainError && err.diagnostic.code === expectedCode) return;
        failScenario(`expected denial ${expectedCode}, got ${err instanceof CapcliDomainError ? err.diagnostic.code : String(err)}`);
      }
      failScenario(`expected denial ${expectedCode}, but call succeeded`);
    },
    assert: (cond, message) => {
      if (!cond) failScenario(message);
    },
    query: (viewId, params) => queryScoped(scopeKey, viewId, params),
    asScope: (overrideScope, fn) => fn({ query: (viewId, params) => queryScoped(overrideScope, viewId, params) }),
  };
}
