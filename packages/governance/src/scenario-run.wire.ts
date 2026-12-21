import {
  admitSignal,
  buildViewDefinition,
  executeViewQuery,
  formatWebhookTarget,
  grantPermit,
  readCellJsonState,
  reconcileAmbiguousIo,
  runDispatchTick,
  withEngineDb,
} from "@capcli/engine";
import {
  CapcliDomainError,
  type DiagnosticCode,
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type ScenarioDrainOptions,
  type ScenarioHarness,
  type ScenarioQueryResult,
  type SchemaNode,
  type Taint,
  type ViewDefinition,
  createCapcliError,
  getDotPath,
  parseSignalTarget,
  validateSchemaNode,
} from "@capcli/protocol";
import { type ScenarioMockState, processScenarioOutbox } from "./scenario-outbox.wire";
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
  if (typeof hit.value === "string" && hit.value.length > 0) return hit.value;
  return typeof hit.value === "number" && Number.isFinite(hit.value) ? String(hit.value) : undefined;
};

const dotGetRaw = (obj: JcsValue, path: string): JcsValue | undefined => {
  const hit = getDotPath(obj, path);
  return hit.found ? hit.value : undefined;
};

export function createScenarioHarness(
  store: EngineStoreHandle,
  bundleDir: string,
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
  const mocks: ScenarioMockState = { defaults: new Map(), queues: new Map(), faults: new Map() };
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
      nowMs: clock,
    });
  };

  const assertIoOp = (resourceId: string, op: string, body?: JcsValue): void => {
    const spec = artifacts.resources[resourceId]?.operations[op];
    if (spec === undefined) failScenario(`unknown scenario io op ${resourceId}.${op}`);
    if (body !== undefined) {
      const errs = validateSchemaNode(spec.res, body, (rid, o) => artifacts.resources[rid]?.operations[o]?.res);
      if (errs.length > 0) failScenario(`mock body for ${resourceId}.${op} invalid: ${errs.join("; ")}`);
    }
  };

  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock);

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
    drain: async (opts?: ScenarioDrainOptions) => {
      for (const [r, o] of opts?.holdIo ?? []) assertIoOp(r, o);
      const hold = new Set((opts?.holdIo ?? []).map(([r, o]) => ioKey(r, o)));
      for (let cycle = 0; cycle < MAX_DRAIN_CYCLES; cycle += 1) {
        const batch = await runDispatchTick(store, bundleDir, clock, artifacts.systemManifest.limits);
        const ioCount = processOutbox(hold);
        if (batch.claimed === 0 && ioCount === 0) return;
      }
      failScenario(`drain exceeded ${MAX_DRAIN_CYCLES} cycles`);
    },
    advanceClockMs: (ms) => {
      clock += ms;
    },
    mockIo: (resourceId, op, body) => {
      assertIoOp(resourceId, op, body);
      mocks.faults.delete(ioKey(resourceId, op));
      mocks.queues.delete(ioKey(resourceId, op));
      mocks.defaults.set(ioKey(resourceId, op), body);
    },
    mockIoSequence: (resourceId, op, steps) => {
      assertIoOp(resourceId, op);
      for (const step of steps) if (step.body !== undefined) assertIoOp(resourceId, op, step.body);
      mocks.faults.delete(ioKey(resourceId, op));
      mocks.queues.set(ioKey(resourceId, op), [...steps]);
    },
    mockIoFault: (resourceId, op, fault) => {
      assertIoOp(resourceId, op);
      mocks.faults.set(ioKey(resourceId, op), fault);
    },
    reconcileIo: (resourceId, op, resolution, payload) => {
      assertIoOp(resourceId, op, payload);
      const ioId = withEngineDb(store, "ro", (db) => {
        const row = db.get<{ readonly id: string }>(
          "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
          [resourceId, op],
        );
        return row === undefined || row === null ? null : row.id;
      });
      if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
      reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) }, clock);
    },
    injectWebhook: (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined) failScenario(`resource ${resourceId} has no webhook`);
      const fromScope = hook.scopeKeyFrom !== undefined ? dotGetStr(body, hook.scopeKeyFrom) : undefined;
      const targetScope = hook.scopeKey ?? fromScope;
      if (targetScope === undefined) failScenario(`webhook ${resourceId} missing scope_key at ${hook.scopeKeyFrom ?? "scopeKey"}`);
      const partKey = hook.partitionKeyFrom !== undefined ? dotGetStr(body, hook.partitionKeyFrom) : undefined;
      const target = formatWebhookTarget(hook.target, partKey);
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
      if (artifacts.registryCells[cellId] === undefined) failScenario(`unknown scenario cell ${cellId}`);
      const state = readCellJsonState(store, cellId, scopeKey, partitionKey);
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
