import {
  type EngineExecDeps,
  type EngineStore,
  type SqlViewQueryInput,
  admitSignal,
  deriveStateDirFromDbPathCore,
  grantPermit,
  readCellJsonState,
  readInstanceConfig,
  reconcileAmbiguousIoRow,
  runDispatchTick,
  withReadonlyViewDb,
} from "@capcli/engine";
import { createIoVaultContext, deriveWebhookDedupKey, extractWebhookFields, formatWebhookTarget, vaultScanText } from "@capcli/io-server";
import {
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type ResolvedViewSpec,
  type ScenarioDrainOptions,
  type ScenarioHarness,
  type ScenarioQueryResult,
  type SchemaNode,
  type Taint,
  assertViewRowLimitCore,
  canonicalizeJcs,
  createCapcliError,
  errorMessageOfCore,
  findDiagnosticCode,
  fromEntries,
  normalizeIoReplyCore,
  objectEntries,
  optField,
  parseKeysetCursor,
  parseSignalTarget,
  validateSchemaNode,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { buildViewDefinition, executeSqlViewQueryInput, executeViewQuery } from "@capcli/sql-view-server";
import { buildModuleIndexCore, isPrivateModuleEntityCore } from "./modules.core.js";
import { type ScenarioMockState, ioKey, processScenarioOutbox } from "./scenario-outbox.wire.js";
import { proveViewEntryCore } from "./sql-proof.core.js";
import type { ScenarioHarnessArtifacts } from "./verify.types.js";

const MAX_DRAIN_CYCLES = 1_000;
const parseScenarioViewLimit = (rawLimit: JcsValue | undefined, viewId: string): number | undefined =>
  rawLimit === undefined
    ? undefined
    : assertViewRowLimitCore(
        rawLimit,
        DiagCode.E_VERIFY_SCENARIO,
        `view ${viewId} limit must be integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`,
        "cell",
      );

const parseScenarioQueryOpts = (
  params: JcsObject,
  viewId: string,
  hasPriorityCol: boolean,
): { readonly params: JcsObject; readonly limit?: number; readonly after_key?: string } => {
  const limit = parseScenarioViewLimit(params["limit"], viewId);
  const rawCursor = params["cursor"];
  const afterKey = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : undefined;
  const queryParams = fromEntries(objectEntries(params).filter(([k]) => k !== "limit" && k !== "cursor"));
  let boundParams = queryParams;
  if (afterKey !== undefined && hasPriorityCol) {
    const cursor = parseKeysetCursor(afterKey);
    if (cursor === null || cursor.priority === null)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_SCENARIO,
        remedy: `invalid priority cursor ${JSON.stringify(afterKey)} for view ${viewId}`,
        culprit: "cell",
      });
    boundParams = { ...queryParams, cursor_priority: cursor.priority };
  }
  return {
    params: boundParams,
    ...optField("limit", limit),
    ...optField("after_key", afterKey),
  };
};

export function createScenarioHarness(
  store: EngineStore,
  bundleDir: string,
  artifacts: ScenarioHarnessArtifacts,
  scopeKey: string,
  startMs: number,
  scenarioModule?: string,
): ScenarioHarness {
  const moduleIndex = buildModuleIndexCore(artifacts.systemManifest.modules);
  if (scenarioModule !== undefined && !moduleIndex.by_id.has(scenarioModule))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `scenario module ${scenarioModule} is not declared in system.manifest modules[]`,
      culprit: "caller",
    });
  const assertScenarioAccess = (kind: "cells" | "views" | "external_views" | "resources", key: string): void => {
    if (isPrivateModuleEntityCore(moduleIndex, kind, key, scenarioModule))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `private module target ${key} is not callable from ${scenarioModule ?? "external"}`,
        culprit: "caller",
      });
  };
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
  const emittedSignalIds: string[] = [];
  const pendingDenials: { readonly signalIds: readonly string[]; readonly expectedCode: DiagnosticCode }[] = [];
  const viewCache = new Map<string, ResolvedViewSpec>();
  const stateSchemas: Readonly<Record<string, SchemaNode>> = fromEntries(
    objectEntries(artifacts.cellManifests).flatMap(([id, m]) => (m.state_schema !== null ? [[id, m.state_schema] as const] : [])),
  );

  const vault = createIoVaultContext({
    stateDir: deriveStateDirFromDbPathCore(store.dbPath),
    backend: readInstanceConfig(store).vault.backend,
    vaultRefs: () => Object.values(artifacts.resources).flatMap((resource) => resource.vault_refs ?? []),
  });
  const sqlViewQuery = async (input: SqlViewQueryInput) => withReadonlyViewDb(store, (db) => executeSqlViewQueryInput(db, input));
  const dispatchDeps: EngineExecDeps = {
    mode: "governance_snapshot",
    mirror: null,
    vaultScan: async (text: string) => vaultScanText(vault, text),
    sqlViewQuery,
    requireVaultScan: false,
  };
  const admitDeps: EngineExecDeps = {
    mode: "governance_snapshot",
    mirror: null,
    vaultScan: null,
    sqlViewQuery,
    requireVaultScan: false,
  };

  const emitTarget = async (target: string, payload: JcsValue, taint: Taint, activeScope: string, dedupKey?: string): Promise<void> => {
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
      throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `unknown scenario target ${target}`, culprit: "cell" });
    }
    if (parsed.kind === "io") assertScenarioAccess("resources", parsed.resourceId);
    seq += 1;
    emittedSignalIds.push(`scen_sig_${seq}`);
    await admitSignal(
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
      admitDeps,
      { callerModule: scenarioModule },
    );
  };

  const assertIoOp = (resourceId: string, op: string, body?: JcsValue): void => {
    assertScenarioAccess("resources", resourceId);
    const spec = artifacts.resources[resourceId]?.operations[op];
    if (spec === undefined)
      throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `unknown scenario io op ${resourceId}.${op}`, culprit: "cell" });
    if (body !== undefined) {
      const errs = validateSchemaNode(spec.res, body, (rid, o) => artifacts.resources[rid]?.operations[o]?.res);
      if (errs.length > 0)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `mock body for ${resourceId}.${op} invalid: ${errs.join("; ")}`,
          culprit: "cell",
        });
    }
  };

  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock);

  const queryExternalView = (viewId: string, params: JcsObject): ScenarioQueryResult | null => {
    const spec = artifacts.externalViews[viewId];
    if (spec === undefined) return null;
    assertScenarioAccess("external_views", viewId);
    const parsed = parseScenarioQueryOpts(params, viewId, false);
    const errs = validateSchemaNode(spec.params, parsed.params);
    if (errs.length > 0)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_SCENARIO,
        remedy: `external view ${viewId} params invalid: ${errs.join("; ")}`,
        culprit: "cell",
      });
    const offset = parsed.after_key !== undefined ? Number(parsed.after_key) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `invalid cursor for external view ${viewId}`, culprit: "cell" });
    const limit = parsed.limit ?? spec.sim_mock.length;
    const items = spec.sim_mock.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    return {
      items,
      pagination: {
        has_more: nextOffset < spec.sim_mock.length,
        next_cursor: nextOffset < spec.sim_mock.length ? String(nextOffset) : null,
      },
      view_sha256: sha256Hex(canonicalizeJcs(spec)),
      result_sha256: sha256Hex(canonicalizeJcs(items)),
      read_epoch: 0,
    };
  };

  const queryScoped = (targetScope: string, viewId: string, params: JcsObject): ScenarioQueryResult => {
    const external = queryExternalView(viewId, params);
    if (external !== null) return external;
    assertScenarioAccess("views", viewId);
    let def = viewCache.get(viewId);
    if (def === undefined) {
      const view = artifacts.views[viewId];
      if (view === undefined)
        throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `unknown scenario view ${viewId}`, culprit: "cell" });
      def = buildViewDefinition(viewId, view.sql, proveViewEntryCore(viewId, view.sql, stateSchemas));
      viewCache.set(viewId, def);
    }
    const parsed = parseScenarioQueryOpts(params, viewId, def.priority_col !== undefined);
    const env = withReadonlyViewDb(store, (db) => executeViewQuery(db, def, { scope_key: targetScope, ...parsed }));
    return {
      items: env.items,
      pagination: env.pagination,
      view_sha256: env.view_sha256,
      result_sha256: env.result_sha256,
      read_epoch: env.read_epoch,
    };
  };

  const verifyPendingDenials = (): void => {
    for (const pending of pendingDenials.splice(0)) {
      const rows = withReadonlyViewDb(store, (db) =>
        pending.signalIds.map((id) =>
          db.get<{ readonly status: string; readonly error_code: string | null }>(
            "SELECT s.status AS status, j.error_code AS error_code FROM signals s LEFT JOIN journal j ON j.signal_id = s.id WHERE s.id = ? ORDER BY j.seq DESC LIMIT 1",
            [id],
          ),
        ),
      );
      const denied = rows.some(
        (row) => row !== null && row !== undefined && row.status !== "committed" && row.error_code === pending.expectedCode,
      );
      if (!denied)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `expected denial ${pending.expectedCode}, got ${rows.map((row) => `${row?.status ?? "missing"}:${row?.error_code ?? "none"}`).join(",")}`,
          culprit: "cell",
        });
    }
  };

  return {
    nowMs: () => clock,
    emit: (target, payload) => emitTarget(target, payload, "clean", scopeKey),
    emitUntrusted: (target, payload) => emitTarget(target, payload, "untrusted", scopeKey),
    drain: async (opts?: ScenarioDrainOptions) => {
      for (const [r, o] of opts?.holdIo ?? []) assertIoOp(r, o);
      const hold = new Set((opts?.holdIo ?? []).map(([r, o]) => ioKey(r, o)));
      for (let cycle = 0; cycle < MAX_DRAIN_CYCLES; cycle += 1) {
        const batch = await runDispatchTick(store, bundleDir, clock, artifacts.systemManifest.limits, dispatchDeps);
        const ioCount = processOutbox(hold);
        if (batch.claimed === 0 && ioCount === 0) {
          verifyPendingDenials();
          return;
        }
      }
      throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `drain exceeded ${MAX_DRAIN_CYCLES} cycles`, culprit: "cell" });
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
      const ioId = withReadonlyViewDb(store, (db) => {
        const row = db.get<{ readonly id: string }>(
          "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
          [resourceId, op],
        );
        return row === undefined || row === null ? null : row.id;
      });
      if (ioId === null)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `no ambiguous io_outbox row for ${ioKey(resourceId, op)}`,
          culprit: "cell",
        });
      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
      const reconciled = reconcileAmbiguousIoRow(
        store,
        resolution === "ok"
          ? { io_id: ioId, resolution: "ok", ...(payload !== undefined ? { payload } : {}) }
          : { io_id: ioId, resolution: "fail", ...(errCode !== undefined ? { error_code: errCode } : {}) },
        normalizeIoReplyCore(
          resolution === "ok",
          resolution === "ok" ? (payload === undefined ? null : payload) : undefined,
          resolution === "ok" ? undefined : (errCode ?? DiagCode.E_IO_UPSTREAM),
          undefined,
          ioId,
        ),
        clock,
      );
      if (!reconciled)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `ambiguous io_outbox row ${ioId} was not reconciled`,
          culprit: "cell",
        });
    },
    injectWebhook: async (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined)
        throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `resource ${resourceId} has no webhook`, culprit: "cell" });
      const rawBody = canonicalizeJcs(body);
      const extracted = extractWebhookFields(rawBody, hook.scope_key, hook.scope_key_from, hook.partition_key_from, hook.payload_map);
      if (extracted.scopeKey.length === 0)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `webhook ${resourceId} missing scope_key at ${hook.scope_key_from ?? "scope_key"}`,
          culprit: "cell",
        });
      const target = formatWebhookTarget(hook.target, extracted.partitionKey);
      await emitTarget(target, extracted.payload, "untrusted", extracted.scopeKey, deriveWebhookDedupKey(resourceId, rawBody));
    },
    assertCell: (cellId, partitionKey, pred) => {
      assertScenarioAccess("cells", cellId);
      if (artifacts.registryCells[cellId] === undefined)
        throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: `unknown scenario cell ${cellId}`, culprit: "cell" });
      const state = readCellJsonState(store, cellId, scopeKey, partitionKey);
      if (!pred(state))
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `assertCell failed for ${cellId}:${partitionKey}: state=${canonicalizeJcs(state)}`,
          culprit: "cell",
        });
    },
    assertDenied: async (fn, expectedCode: DiagnosticCode) => {
      const before = emittedSignalIds.length;
      try {
        await fn();
      } catch (err) {
        if (err instanceof CapcliDomainError && err.diagnostic.code === expectedCode) return;
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `expected denial ${expectedCode}, got ${errorMessageOfCore(err)}`,
          culprit: "cell",
        });
      }
      const signalIds = emittedSignalIds.slice(before);
      if (signalIds.length === 0)
        throw createCapcliError({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `expected denial ${expectedCode}, but call succeeded without emitting`,
          culprit: "cell",
        });
      pendingDenials.push({ signalIds, expectedCode });
    },
    assert: (cond, message) => {
      if (!cond) throw createCapcliError({ code: DiagCode.E_VERIFY_SCENARIO, remedy: message, culprit: "cell" });
    },
    query: (viewId, params) => queryScoped(scopeKey, viewId, params),
    asScope: (overrideScope, fn) => fn({ query: (viewId, params) => queryScoped(overrideScope, viewId, params) }),
  };
}
