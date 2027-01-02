import {
  type EngineExecDeps,
  type EngineStore,
  type IoOutboxRow,
  type SqlViewQueryInput,
  admitSignal,
  claimPendingScenarioOutbox,
  deriveStateDirFromDbPathCore,
  grantPermit,
  initRuntimeMeta,
  markIoOutboxResult,
  openEngineStore,
  readCellJsonState,
  readInstanceConfig,
  readRuntimeMeta,
  reconcileAmbiguousIoRow,
  runDispatchTick,
  settleScenarioOutboxItem,
  withReadonlyViewDb,
} from "@capcli/engine";
import {
  classifyMockOutboxSettlement,
  createIoVaultContext,
  deriveWebhookDedupKey,
  ensureVaultKeyFile,
  extractWebhookFields,
  formatWebhookTarget,
  vaultScanText,
} from "@capcli/io-server";
import {
  CapcliDomainError,
  DiagCode,
  type Diagnostic,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type IoDeliveryMode,
  type JcsObject,
  type JcsValue,
  type OutboxGeneration,
  type ResolvedViewSpec,
  type ScenarioDrainOptions,
  type ScenarioHarness,
  type ScenarioIoFault,
  type ScenarioIoSequenceStep,
  type ScenarioQueryResult,
  type SchemaNode,
  type StagedBundleArtifact,
  type Taint,
  assertViewRowLimitCore,
  buildViewDefinition,
  canonicalizeJcs,
  createDiagnostic,
  errorMessageOfCore,
  failCore,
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
import { executeViewQuery } from "@capcli/sql-view-server";
import { commitStagedBundleCutover } from "./apply.wire.js";
import { runScenarioBundle } from "./bundler.wire.js";
import { buildModuleIndexCore, isPrivateModuleEntityCore } from "./modules.core.js";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";
import type { ExtractedBundleArtifacts, ScenarioHarnessArtifacts } from "./verify.types.js";

const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const generationOfRow = (row: IoOutboxRow): OutboxGeneration => {
  if (row.leased_until === null)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `io_outbox ${row.id} settle requires a claimed lease generation; leased_until is null`,
      "engine",
    );
  return { attempts: row.attempts, leased_until: row.leased_until };
};

const settleFaultRow = (store: EngineStore, row: IoOutboxRow, fault: ScenarioIoFault, clock: number): void => {
  const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
  if (ambiguous) {
    settleScenarioOutboxItem(store, row.id, "ambiguous", null, clock);
    return;
  }
  markIoOutboxResult(
    store,
    row.id,
    {
      status: "failed",
      error_code: DiagCode.E_IO_UPSTREAM,
      ...optField("http_status", fault.status),
      reply_payload: {
        ok: false,
        error_code: DiagCode.E_IO_UPSTREAM,
        ...optField("http_status", fault.status),
        io_id: row.id,
      },
    },
    clock,
    generationOfRow(row),
  );
};

const resolveMockInput = (
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
): { readonly queued: ScenarioIoSequenceStep | undefined; readonly defBody: JcsValue | undefined } => {
  const key = ioKey(row.resource_id, row.op);
  const queue = mocks.queues.get(key);
  const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
  const defBody = mocks.defaults.has(key) ? mocks.defaults.get(key) : artifacts.resources[row.resource_id]?.operations[row.op]?.sim_mock;
  if (queued === undefined && defBody === undefined) {
    failCore(DiagCode.E_VERIFY_SCENARIO, `missing mockIo for ${key}`, "cell");
  }
  return { queued, defBody };
};

const mockDelivery = (row: IoOutboxRow, artifacts: ScenarioHarnessArtifacts): IoDeliveryMode =>
  artifacts.resources[row.resource_id]?.operations[row.op]?.delivery ?? "idempotent";

const mockRetryAfter = (queued: ScenarioIoSequenceStep | undefined): string | null =>
  queued?.headers?.["retry-after"] ?? queued?.headers?.["Retry-After"] ?? null;

const settleMockRow = (
  store: EngineStore,
  row: IoOutboxRow,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
): void => {
  let queued: ScenarioIoSequenceStep | undefined;
  let defBody: JcsValue | undefined;
  try {
    ({ queued, defBody } = resolveMockInput(row, artifacts, mocks));
  } catch (err) {
    settleScenarioOutboxItem(store, row.id, "failed", null, clock);
    throw err;
  }
  const result = classifyMockOutboxSettlement({
    status: queued?.status ?? 200,
    delivery: mockDelivery(row, artifacts),
    nowMs: clock,
    retryAfterHeader: mockRetryAfter(queued),
    attempts: row.attempts,
    maxAttempts: artifacts.system_manifest.limits.max_attempts,
    body: queued?.body ?? defBody,
    outboxId: row.id,
  });
  markIoOutboxResult(store, row.id, result, clock, generationOfRow(row));
};

function processScenarioOutbox(
  store: EngineStore,
  hold: ReadonlySet<string>,
  artifacts: ScenarioHarnessArtifacts,
  mocks: ScenarioMockState,
  clock: number,
): number {
  let processed = 0;
  for (const row of claimPendingScenarioOutbox(store, hold, clock)) {
    const key = ioKey(row.resource_id, row.op);
    if (hold.has(key)) continue;
    processed += 1;
    const fault = mocks.faults.get(key);
    if (fault !== undefined) settleFaultRow(store, row, fault, clock);
    else settleMockRow(store, row, artifacts, mocks, clock);
  }
  return processed;
}

export async function buildScenarioStorePath(
  stagingDir: string,
  snap_store: EngineStore,
  staged: StagedBundleArtifact,
  nowMs: number,
): Promise<string> {
  const scenarioPath = `${stagingDir}/scenario.db`;
  if (readInstanceConfig(snap_store).vault.backend === "aes256gcm") ensureVaultKeyFile(stagingDir);
  const meta = readRuntimeMeta(snap_store);
  const scenarioStore = openEngineStore(scenarioPath, { kind: "bootstrap" });
  try {
    initRuntimeMeta(scenarioStore, meta.instance_id, meta.instance_config_json);
    await commitStagedBundleCutover({
      store: scenarioStore,
      staged,
      expected_base_sha: null,
      cell_upgrades: [],
      signal_upgrades: [],
      now_ms: nowMs,
    });
  } finally {
    scenarioStore.close();
  }
  return scenarioPath;
}

function buildScenarioHarnessArtifacts(artifacts: ExtractedBundleArtifacts): ScenarioHarnessArtifacts {
  const cell_manifests = fromEntries(objectEntries(artifacts.cell_modules).map(([id, e]) => [id, e.module.manifest]));
  return {
    system_manifest: artifacts.system_manifest,
    registry_cells: artifacts.registry_cells,
    views: artifacts.views,
    resources: artifacts.resources,
    external_views: artifacts.external_views,
    resource_owners: fromEntries(objectEntries(artifacts.resource_owners).map(([id, owner]) => [id, owner ?? null])),
    cell_manifests,
  };
}

export async function runBundleScenarios(
  stagingDir: string,
  bundle_dir: string,
  snap_path: string,
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): Promise<readonly Diagnostic[]> {
  const outcomes = await runScenarioBundle({
    stagingDir,
    bundle_dir,
    snap_path,
    scenario_files: artifacts.scenario_files,
    harnessArtifacts: buildScenarioHarnessArtifacts(artifacts),
    startMs,
  });
  return outcomes
    .filter((o) => !o.ok)
    .map((o) => {
      const label = o.id.split("/").pop() ?? o.id;
      return createDiagnostic({
        code: findDiagnosticCode(o.code) ?? DiagCode.E_VERIFY_SCENARIO,
        remedy: `scenario ${label}: ${o.message}`,
        culprit: "cell",
      });
    });
}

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
      failCore(DiagCode.E_VERIFY_SCENARIO, `invalid priority cursor ${JSON.stringify(afterKey)} for view ${viewId}`, "cell");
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
  bundle_dir: string,
  artifacts: ScenarioHarnessArtifacts,
  scopeKey: string,
  startMs: number,
  scenarioModule?: string,
): ScenarioHarness {
  const moduleIndex = buildModuleIndexCore(artifacts.system_manifest.modules);
  if (scenarioModule !== undefined && !moduleIndex.by_id.has(scenarioModule))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `scenario module ${scenarioModule} is not declared in system.manifest modules[]`, "caller");
  const assertScenarioAccess = (kind: "cells" | "views" | "external_views" | "resources", key: string): void => {
    if (isPrivateModuleEntityCore(moduleIndex, kind, key, scenarioModule))
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `private module target ${key} is not callable from ${scenarioModule ?? "external"}`,
        "caller",
      );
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
    objectEntries(artifacts.cell_manifests).flatMap(([id, m]) => (m.state_schema !== null ? [[id, m.state_schema] as const] : [])),
  );

  const vault = createIoVaultContext({
    state_dir: deriveStateDirFromDbPathCore(store.db_path),
    backend: readInstanceConfig(store).vault.backend,
    vaultRefs: () => Object.values(artifacts.resources).flatMap((resource) => resource.vault_refs ?? []),
  });
  const sqlViewQuery = async (input: SqlViewQueryInput) => withReadonlyViewDb(store, (db) => executeViewQuery(db, input.def, input));
  const dispatchDeps: EngineExecDeps = {
    mode: "governance_snapshot",
    mirror: null,
    vault_scan: async (text: string) => vaultScanText(vault, text),
    sql_view_query: sqlViewQuery,
    require_vault_scan: false,
  };
  const admitDeps: EngineExecDeps = {
    mode: "governance_snapshot",
    mirror: null,
    vault_scan: null,
    sql_view_query: sqlViewQuery,
    require_vault_scan: false,
  };

  const emitTarget = async (target: string, payload: JcsValue, taint: Taint, activeScope: string, dedupKey?: string): Promise<void> => {
    const parsed = parseSignalTarget(target);
    const opSpec = parsed.kind === "io" ? artifacts.resources[parsed.resource_id]?.operations[parsed.op] : undefined;
    const msgSpec = parsed.kind === "cell" ? artifacts.registry_cells[parsed.cell_id]?.messages[parsed.msg_name] : undefined;
    let schema: SchemaNode;
    let require_clean: boolean;
    if (opSpec !== undefined) {
      schema = opSpec.req;
      require_clean = true;
    } else if (msgSpec !== undefined) {
      schema = msgSpec.schema;
      require_clean = msgSpec.require_clean ?? false;
    } else {
      failCore(DiagCode.E_VERIFY_SCENARIO, `unknown scenario target ${target}`, "cell");
    }
    if (parsed.kind === "io") assertScenarioAccess("resources", parsed.resource_id);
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
      scenarioModule,
    );
  };

  const assertIoOp = (resourceId: string, op: string, body?: JcsValue): void => {
    assertScenarioAccess("resources", resourceId);
    const spec = artifacts.resources[resourceId]?.operations[op];
    if (spec === undefined) failCore(DiagCode.E_VERIFY_SCENARIO, `unknown scenario io op ${resourceId}.${op}`, "cell");
    if (body !== undefined) {
      const errs = validateSchemaNode(spec.res, body, (rid, o) => artifacts.resources[rid]?.operations[o]?.res);
      if (errs.length > 0) failCore(DiagCode.E_VERIFY_SCENARIO, `mock body for ${resourceId}.${op} invalid: ${errs.join("; ")}`, "cell");
    }
  };

  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock);

  const queryExternalView = (viewId: string, params: JcsObject): ScenarioQueryResult | null => {
    const spec = artifacts.external_views[viewId];
    if (spec === undefined) return null;
    assertScenarioAccess("external_views", viewId);
    const parsed = parseScenarioQueryOpts(params, viewId, false);
    const errs = validateSchemaNode(spec.params, parsed.params);
    if (errs.length > 0) failCore(DiagCode.E_VERIFY_SCENARIO, `external view ${viewId} params invalid: ${errs.join("; ")}`, "cell");
    const offset = parsed.after_key !== undefined ? Number(parsed.after_key) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0)
      failCore(DiagCode.E_VERIFY_SCENARIO, `invalid cursor for external view ${viewId}`, "cell");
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
      if (view === undefined) failCore(DiagCode.E_VERIFY_SCENARIO, `unknown scenario view ${viewId}`, "cell");
      def = buildViewDefinition(viewId, view.sql, proveViewEntryWithRefsCore(viewId, view.sql, stateSchemas).entry);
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
        failCore(
          DiagCode.E_VERIFY_SCENARIO,
          `expected denial ${pending.expectedCode}, got ${rows.map((row) => `${row?.status ?? "missing"}:${row?.error_code ?? "none"}`).join(",")}`,
          "cell",
        );
    }
  };

  return {
    nowMs: () => clock,
    emit: (target, payload) => emitTarget(target, payload, "clean", scopeKey),
    emitUntrusted: (target, payload) => emitTarget(target, payload, "untrusted", scopeKey),
    drain: async (opts?: ScenarioDrainOptions) => {
      for (const [r, o] of opts?.hold_io ?? []) assertIoOp(r, o);
      const hold = new Set((opts?.hold_io ?? []).map(([r, o]) => ioKey(r, o)));
      for (let cycle = 0; cycle < MAX_DRAIN_CYCLES; cycle += 1) {
        const batch = await runDispatchTick(store, bundle_dir, clock, artifacts.system_manifest.limits, dispatchDeps);
        const ioCount = processOutbox(hold);
        if (batch.claimed === 0 && ioCount === 0) {
          verifyPendingDenials();
          return;
        }
      }
      failCore(DiagCode.E_VERIFY_SCENARIO, `drain exceeded ${MAX_DRAIN_CYCLES} cycles`, "cell");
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
      if (ioId === null) failCore(DiagCode.E_VERIFY_SCENARIO, `no ambiguous io_outbox row for ${ioKey(resourceId, op)}`, "cell");
      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
      const reconciled = reconcileAmbiguousIoRow(
        store,
        resolution === "ok"
          ? { io_id: ioId, resolution: "ok", ...(payload !== undefined ? { payload } : {}) }
          : { io_id: ioId, resolution: "fail", ...optField("error_code", errCode) },
        normalizeIoReplyCore(
          resolution === "ok",
          resolution === "ok" ? (payload === undefined ? null : payload) : undefined,
          resolution === "ok" ? undefined : (errCode ?? DiagCode.E_IO_UPSTREAM),
          undefined,
          ioId,
        ),
        clock,
      );
      if (!reconciled) failCore(DiagCode.E_VERIFY_SCENARIO, `ambiguous io_outbox row ${ioId} was not reconciled`, "cell");
    },
    injectWebhook: async (resourceId, body) => {
      const hook = artifacts.resources[resourceId]?.webhook;
      if (hook === undefined) failCore(DiagCode.E_VERIFY_SCENARIO, `resource ${resourceId} has no webhook`, "cell");
      const rawBody = canonicalizeJcs(body);
      const extracted = extractWebhookFields(rawBody, hook.scope_key, hook.scope_key_from, hook.partition_key_from, hook.payload_map);
      if (extracted.scope_key.length === 0)
        failCore(DiagCode.E_VERIFY_SCENARIO, `webhook ${resourceId} missing scope_key at ${hook.scope_key_from ?? "scope_key"}`, "cell");
      const target = formatWebhookTarget(hook.target, extracted.partition_key);
      await emitTarget(target, extracted.payload, "untrusted", extracted.scope_key, deriveWebhookDedupKey(resourceId, {}, rawBody));
    },
    assertCell: (cellId, partitionKey, pred) => {
      assertScenarioAccess("cells", cellId);
      if (artifacts.registry_cells[cellId] === undefined) failCore(DiagCode.E_VERIFY_SCENARIO, `unknown scenario cell ${cellId}`, "cell");
      const state = readCellJsonState(store, cellId, scopeKey, partitionKey);
      if (!pred(state))
        failCore(DiagCode.E_VERIFY_SCENARIO, `assertCell failed for ${cellId}:${partitionKey}: state=${canonicalizeJcs(state)}`, "cell");
    },
    assertDenied: async (fn, expectedCode: DiagnosticCode) => {
      const before = emittedSignalIds.length;
      try {
        await fn();
      } catch (err) {
        if (err instanceof CapcliDomainError && err.diagnostic.code === expectedCode) return;
        failCore(DiagCode.E_VERIFY_SCENARIO, `expected denial ${expectedCode}, got ${errorMessageOfCore(err)}`, "cell");
      }
      const signalIds = emittedSignalIds.slice(before);
      if (signalIds.length === 0)
        failCore(DiagCode.E_VERIFY_SCENARIO, `expected denial ${expectedCode}, but call succeeded without emitting`, "cell");
      pendingDenials.push({ signalIds, expectedCode });
    },
    assert: (cond, message) => {
      if (!cond) failCore(DiagCode.E_VERIFY_SCENARIO, message, "cell");
    },
    query: (viewId, params) => queryScoped(scopeKey, viewId, params),
    asScope: (overrideScope, fn) => fn({ query: (viewId, params) => queryScoped(overrideScope, viewId, params) }),
  };
}
