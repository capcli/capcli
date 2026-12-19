import {
  admitSignal,
  buildViewDefinition,
  claimPendingScenarioOutboxAdapter,
  executeViewQuery,
  grantPermit,
  reconcileAmbiguousIo,
  readCellJsonStateAdapter,
  runDispatchBatchSync,
  settleScenarioOutboxItemAdapter,
  withEngineDb,
} from "@capcli/engine";
import {
  type DiagnosticCode,
  type EngineStoreHandle,
  CapcliDomainError,
  getDotPath,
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
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import type { ScenarioHarnessArtifacts } from "./verify.types";

const MAX_DRAIN_CYCLES = 1_000;
const failScenario: (msg: string) => never = (msg) => {
  throw createCapcliError("E_VERIFY_SCENARIO", msg, "cell");
};
const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

const dotGetStr = (obj: JcsValue, path: string): string | undefined => {
  const hit = getDotPath(obj, path);
  if (!hit.found) return undefined;
  const v = hit.value;
  return typeof v === "string" && v.length > 0 ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
};

const dotGetRaw = (obj: JcsValue, path: string): JcsValue | undefined => {
  const hit = getDotPath(obj, path);
  return hit.found ? hit.value : undefined;
};

export function createScenarioHarness(
  store: EngineStoreHandle,
  stagingDir: string,
  artifacts: ScenarioHarnessArtifacts,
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
  const stateSchemas: Readonly<Record<string, SchemaNode>> = Object.fromEntries(
    Object.entries(artifacts.cellManifests).flatMap(([id, m]) => (m.state_schema !== null ? [[id, m.state_schema] as const] : [])),
  );

  const emitTarget = (target: string, payload: JcsValue, taint: Taint, activeScope: string): void => {
    const parsed = parseSignalTarget(target);
    const opSpec = parsed.kind === "io" ? artifacts.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
    const msgSpec = parsed.kind === "cell" ? artifacts.registryCells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    let schema: SchemaNode;
    let requireClean: boolean;
    if (opSpec !== undefined) {
      schema = opSpec.req;
      requireClean = true;
    } else if (msgSpec !== undefined) {
      schema = msgSpec.schema;
      requireClean = msgSpec.require_clean ?? false;
    } else {
      failScenario(`unknown scenario target ${target}`);
    }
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

  const processOutbox = (hold: ReadonlySet<string>): number => {
    const rows = claimPendingScenarioOutboxAdapter(store, hold);
    let processed = 0;
    for (const r of rows) {
      const id = r.id;
      const key = ioKey(r.resource_id, r.op);
      if (hold.has(key)) continue;
      processed += 1;
      const replyTo = r.reply_to;
      const rowScope = r.scope_key;
      const fault = mockFaults.get(key);
      if (fault !== undefined) {
        const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
        settleScenarioOutboxItemAdapter(store, id, ambiguous ? "ambiguous" : "failed", null, clock);
        if (!ambiguous && replyTo.length > 0) {
          const reply: JcsObject = {
            ok: false,
            error_code: "E_IO_UPSTREAM",
            ...(fault.status !== undefined ? { http_status: fault.status } : {}),
            io_id: id,
          };
          emitTarget(replyTo, reply, "untrusted", rowScope);
        }
        continue;
      }
      const queue = mockQueues.get(key);
      const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
      const defBody = mockDefaults.has(key) ? mockDefaults.get(key) : artifacts.resources[r.resource_id]?.operations[r.op]?.simMock;
      if (queued === undefined && defBody === undefined) {
        settleScenarioOutboxItemAdapter(store, id, "failed", null, clock);
        failScenario(`missing mockIo for ${key}`);
      }
      const status = queued?.status ?? 200;
      const body = queued?.body ?? defBody;
      const ok = status >= 200 && status < 300;
      settleScenarioOutboxItemAdapter(store, id, ok ? "done" : "failed", null, clock);
      if (replyTo.length > 0) {
        const reply: JcsObject = {
          ok,
          ...(body !== undefined ? { data: body } : {}),
          ...(ok ? {} : { error_code: "E_IO_UPSTREAM" }),
          http_status: status,
          io_id: id,
        };
        emitTarget(replyTo, reply, "untrusted", rowScope);
      }
    }
    return processed;
  };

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
      const ioId = withEngineDb(store, "ro", (db) => {
        const row = db
          .query<{ readonly id: string }, [string, string]>(
            "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
          )
          .get(resourceId, op);
        return row === undefined || row === null ? null : row.id;
      });
      if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
      reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) });
    },
    injectWebhook: (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined) failScenario(`resource ${resourceId} has no webhook`);
      const fromScope = hook.scopeKeyFrom !== undefined ? dotGetStr(body, hook.scopeKeyFrom) : undefined;
      const targetScope = hook.scopeKey ?? fromScope;
      if (targetScope === undefined) failScenario(`webhook ${resourceId} missing scope_key at ${hook.scopeKeyFrom ?? "scopeKey"}`);
      const partKey = hook.partitionKeyFrom !== undefined ? dotGetStr(body, hook.partitionKeyFrom) : undefined;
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
      const state = readCellJsonStateAdapter(store, cellId, scopeKey, partitionKey);
      if (!pred(state)) failScenario(`assertCell failed for ${cellId}:${partitionKey}`);
    },
    assertDenied: (fn, expectedCode: DiagnosticCode) => {
      try {
        fn();
      } catch (err) {
        if (err instanceof CapcliDomainError && err.diagnostic.code === expectedCode) return;
        failScenario(`expected denial ${expectedCode}, got ${err instanceof Error ? err.message : String(err)}`);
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
