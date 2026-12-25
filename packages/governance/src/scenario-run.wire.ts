import {
  type ResolvedViewEntry,
  admitSignal,
  buildViewDefinition,
  deriveWebhookDedupKey,
  engineRegistryViewOf,
  executeViewQuery,
  extractWebhookFields,
  formatWebhookTarget,
  grantPermit,
  readCellJsonState,
  reconcileAmbiguousIo,
  runDispatchTick,
  withEngineDb,
} from "@capcli/engine";
import {
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type ScenarioDrainOptions,
  type ScenarioHarness,
  type ScenarioQueryResult,
  type SchemaNode,
  type Taint,
  canonicalizeJcs,
  createCapcliError,
  findDiagnosticCode,
  fromEntries,
  objectEntries,
  parseSignalTarget,
  validateSchemaNode,
} from "@capcli/protocol";
import type { GovernanceStore } from "./engine-store.wire.js";
import { type ScenarioMockState, ioKey, processScenarioOutbox } from "./scenario-outbox.wire.js";
import { parseAndProveViewSqlCore } from "./sql-proof.core.js";
import type { ScenarioHarnessArtifacts } from "./verify.types.js";

const MAX_DRAIN_CYCLES = 1_000;
const failScenario: (msg: string) => never = (msg) => {
  throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: msg, culprit: "cell" });
};

const parseScenarioViewLimit = (rawLimit: JcsValue | undefined, viewId: string): number | undefined => {
  if (rawLimit === undefined) return undefined;
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
    failScenario(`view ${viewId} limit must be integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`);
  return rawLimit;
};

const parsePriorityCursorParams = (afterKey: string, queryParams: JcsObject, viewId: string): JcsObject => {
  const match = /^(-?\d+(?:\.\d+)?):(.+)$/.exec(afterKey);
  if (match === null || match[1] === undefined || match[2] === undefined)
    failScenario(`invalid priority cursor ${JSON.stringify(afterKey)} for view ${viewId}`);
  return { ...queryParams, cursor_priority: Number(match[1]) };
};

const parseScenarioQueryOpts = (
  params: JcsObject,
  viewId: string,
  hasPriorityCol: boolean,
): { readonly params: JcsObject; readonly limit?: number; readonly after_key?: string } => {
  const limit = parseScenarioViewLimit(params["limit"], viewId);
  const rawCursor = params["cursor"];
  const afterKey = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : undefined;
  const queryParams = fromEntries(objectEntries(params).filter(([k]) => k !== "limit" && k !== "cursor"));
  const boundParams = afterKey !== undefined && hasPriorityCol ? parsePriorityCursorParams(afterKey, queryParams, viewId) : queryParams;
  return {
    params: boundParams,
    ...(limit !== undefined ? { limit } : {}),
    ...(afterKey !== undefined ? { after_key: afterKey } : {}),
  };
};

export function createScenarioHarness(
  store: GovernanceStore,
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
  const viewCache = new Map<string, ResolvedViewEntry>();
  const stateSchemas: Readonly<Record<string, SchemaNode>> = fromEntries(
    objectEntries(artifacts.cellManifests).flatMap(([id, m]) => (m.state_schema !== null ? [[id, m.state_schema] as const] : [])),
  );

  const emitTarget = (target: string, payload: JcsValue, taint: Taint, activeScope: string, dedupKey?: string): void => {
    const parsed = parseSignalTarget(target);
    const opSpec = parsed.kind === "io" ? artifacts.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
    const msgSpec = parsed.kind === "cell" ? artifacts.registryCells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    let schema: SchemaNode;
    let require_clean: boolean;
    if (opSpec !== undefined) {
      schema = opSpec.req;
      require_clean = true;
    } else if (msgSpec !== undefined) {
      schema = msgSpec.schema;
      require_clean = msgSpec.require_clean ?? false;
    } else {
      failScenario(`unknown scenario target ${target}`);
    }
    seq += 1;
    admitSignal(
      store,
      {
        target,
        payload,
        schema,
        permit_id: taint === "clean" ? cleanPermit.permit_id : untrustedPermit.permit_id,
        signal_id: `scen_sig_${seq}`,
        corr_id: `scen_corr_${seq}`,
        taint,
        require_clean,
        scope_key: activeScope,
        now_ms: clock,
        ...(dedupKey !== undefined ? { dedup_key: dedupKey, dedup_global: true } : {}),
      },
      clock,
    );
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
      def = buildViewDefinition(viewId, view.sql, engineRegistryViewOf(parseAndProveViewSqlCore(viewId, view.sql, stateSchemas)));
      viewCache.set(viewId, def);
    }
    const parsed = parseScenarioQueryOpts(params, viewId, def.priorityCol !== undefined);
    const env = executeViewQuery(store, def, { scope_key: targetScope, ...parsed });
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
      if (resolution === "ok") assertIoOp(resourceId, op, payload);
      const ioId = withEngineDb(store, "ro", (db) => {
        const row = db.get<{ readonly id: string }>(
          "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
          [resourceId, op],
        );
        return row === undefined || row === null ? null : row.id;
      });
      if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
      reconcileAmbiguousIo(
        store,
        resolution === "ok"
          ? { io_id: ioId, resolution: "ok", ...(payload !== undefined ? { payload } : {}) }
          : { io_id: ioId, resolution: "fail", ...(errCode !== undefined ? { error_code: errCode } : {}) },
        clock,
      );
    },
    injectWebhook: (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined) failScenario(`resource ${resourceId} has no webhook`);
      const rawBody = canonicalizeJcs(body);
      const extracted = extractWebhookFields(rawBody, hook.scope_key, hook.scope_key_from, hook.partition_key_from, hook.payload_map);
      if (extracted.scopeKey.length === 0) failScenario(`webhook ${resourceId} missing scope_key at ${hook.scope_key_from ?? "scope_key"}`);
      const target = formatWebhookTarget(hook.target, extracted.partitionKey);
      emitTarget(target, extracted.payload, "untrusted", extracted.scopeKey, deriveWebhookDedupKey(resourceId, rawBody));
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
