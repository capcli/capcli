import {
  type EngineHandleOptions,
  admitSignalSync,
  deriveStateDirFromDbPathCore,
  engineRegistryViewOf,
  grantPermit,
  markIoOutboxResult,
  readCellJsonState,
  readInstanceConfig,
  runDispatchTick,
  withEngineDb,
} from "@capcli/engine";
import {
  createIoVaultContext,
  deriveWebhookDedupKey,
  extractWebhookFields,
  formatWebhookTarget,
  normalizeIoReplyCore,
  vaultScanText,
} from "@capcli/io-server";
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
import { sha256Hex } from "@capcli/runtime";
import { type ResolvedViewEntry, buildViewDefinition, executeSqlViewQueryInput, executeViewQuery } from "@capcli/sql-view-server";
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
  const emittedSignalIds: string[] = [];
  const pendingDenials: { readonly signalIds: readonly string[]; readonly expectedCode: DiagnosticCode }[] = [];
  const viewCache = new Map<string, ResolvedViewEntry>();
  const stateSchemas: Readonly<Record<string, SchemaNode>> = fromEntries(
    objectEntries(artifacts.cellManifests).flatMap(([id, m]) => (m.state_schema !== null ? [[id, m.state_schema] as const] : [])),
  );

  // Governance composes the io/sql handles for the scenario store itself:
  // vault scan over the staging state dir (ephemeral key, no copied secrets)
  // and read-only SQL view execution. Admission is synchronous, so a denial
  // throws from emit/emitUntrusted and assertDenied catches it directly.
  const vault = createIoVaultContext({
    stateDir: deriveStateDirFromDbPathCore(store.dbPath),
    backend: readInstanceConfig(store).vault.backend,
    vaultRefs: () => Object.values(artifacts.resources).flatMap((resource) => resource.vault_refs ?? []),
  });
  const engineOptions: EngineHandleOptions = {
    vaultScanSync: (text: string) => vaultScanText(vault, text),
    vaultScan: async (text: string) => vaultScanText(vault, text),
    sqlViewQuery: async (input) => withEngineDb(store, "ro", (db) => executeSqlViewQueryInput(db, input)),
  };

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
    emittedSignalIds.push(`scen_sig_${seq}`);
    admitSignalSync(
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
      engineOptions,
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

  // External views are served offline from sim_mock; no provider binary,
  // no bus, no network. Params are validated against the declared schema
  // (limit/cursor are harness pagination, not provider params).
  const queryExternalView = (viewId: string, params: JcsObject): ScenarioQueryResult | null => {
    const spec = artifacts.externalViews[viewId];
    if (spec === undefined) return null;
    const parsed = parseScenarioQueryOpts(params, viewId, false);
    const errs = validateSchemaNode(spec.params, parsed.params);
    if (errs.length > 0) failScenario(`external view ${viewId} params invalid: ${errs.join("; ")}`);
    const offset = parsed.after_key !== undefined ? Number(parsed.after_key) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) failScenario(`invalid cursor for external view ${viewId}`);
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
    let def = viewCache.get(viewId);
    if (def === undefined) {
      const view = artifacts.views[viewId];
      if (view === undefined) failScenario(`unknown scenario view ${viewId}`);
      def = buildViewDefinition(viewId, view.sql, engineRegistryViewOf(parseAndProveViewSqlCore(viewId, view.sql, stateSchemas)));
      viewCache.set(viewId, def);
    }
    const parsed = parseScenarioQueryOpts(params, viewId, def.priorityCol !== undefined);
    const env = withEngineDb(store, "ro", (db) => executeViewQuery(db, def, { scope_key: targetScope, ...parsed }));
    return {
      items: env.items,
      pagination: env.pagination,
      view_sha256: env.view_sha256,
      result_sha256: env.result_sha256,
      read_epoch: env.read_epoch,
    };
  };

  // Admission denials throw synchronously from emit; dispatch denials
  // (cell Fail -> dlq with the diagnostic code) only settle at drain.
  // assertDenied records those and drain flushes the expectation.
  const verifyPendingDenials = (): void => {
    for (const pending of pendingDenials.splice(0)) {
      const rows = withEngineDb(store, "ro", (db) =>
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
        failScenario(
          `expected denial ${pending.expectedCode}, got ${rows.map((row) => `${row?.status ?? "missing"}:${row?.error_code ?? "none"}`).join(",")}`,
        );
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
        const batch = await runDispatchTick(store, bundleDir, clock, artifacts.systemManifest.limits, undefined, engineOptions);
        const ioCount = processOutbox(hold);
        if (batch.claimed === 0 && ioCount === 0) {
          verifyPendingDenials();
          return;
        }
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
      // Embedded scenario settle: kernel-side markIoOutboxResult with the
      // io-server reply normalization (isolated reconcile goes over IPC).
      markIoOutboxResult(
        store,
        ioId,
        resolution === "ok"
          ? {
              status: "done",
              reply_payload: normalizeIoReplyCore(true, payload === undefined ? null : payload, undefined, undefined, ioId),
            }
          : {
              status: "failed",
              error_code: errCode ?? DiagCode.E_IO_UPSTREAM,
              reply_payload: normalizeIoReplyCore(false, undefined, errCode ?? DiagCode.E_IO_UPSTREAM, undefined, ioId),
            },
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
      if (!pred(state)) failScenario(`assertCell failed for ${cellId}:${partitionKey}: state=${canonicalizeJcs(state)}`);
    },
    assertDenied: (fn, expectedCode: DiagnosticCode) => {
      const before = emittedSignalIds.length;
      try {
        fn();
      } catch (err) {
        if (err instanceof CapcliDomainError && err.diagnostic.code === expectedCode) return;
        failScenario(`expected denial ${expectedCode}, got ${err instanceof Error ? err.message : String(err)}`);
      }
      const signalIds = emittedSignalIds.slice(before);
      if (signalIds.length === 0) failScenario(`expected denial ${expectedCode}, but call succeeded without emitting`);
      pendingDenials.push({ signalIds, expectedCode });
    },
    assert: (cond, message) => {
      if (!cond) failScenario(message);
    },
    query: (viewId, params) => queryScoped(scopeKey, viewId, params),
    asScope: (overrideScope, fn) => fn({ query: (viewId, params) => queryScoped(overrideScope, viewId, params) }),
  };
}
