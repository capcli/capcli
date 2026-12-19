Total parts: **4** (`1/4`: `@capcli/protocol`, `@capcli/engine`, `@capcli/governance`; `2/4`: `@capcli/surface` types/views/projections; `3/4`: `@capcli/surface` daemon/verify/permit-data/dyffr; `4/4`: `@capcli/cli`).

### Part 1/4 — `@capcli/protocol`, `@capcli/engine`, `@capcli/governance`

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -79,7 +79,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--target", "target", "string", ["emit"], "explicit target"),
   f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
   f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
-  f("--wait", "wait", "boolean", ["emit"], "wait for settle"),
+  f("--wait", "wait", "boolean", ["emit", "permit"], "wait for settle"),
   f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
   f("--fixture", "fixture", "string", ["emit"], "cell fixture name"),
   f("--state", "state", "string", ["emit"], "dry-run pre-state json or @file"),
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -22,9 +22,13 @@ import { readActiveRegistry, readInstanceConfig } from "./store.wire";
 
 function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayload: JcsValue): AdmissionEmitResult {
   assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+  const config = readInstanceConfig(store);
+  if (config.topology_mode === "sharded" && input.scopeKey === "*") {
+    throw createCapcliError("E_SCOPE_DENIED", "wildcard scope_key disabled in sharded mode", "caller");
+  }
   const parsed = parseSignalTarget(input.target);
   const rawAdm = readAdmissionRowsAdapter(store, parsed.cellId, parsed.partitionKey ?? "", input.scopeKey, input.permitId, input.corrId);
-  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readActiveRegistry(store), rawAdm);
+  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, readActiveRegistry(store), rawAdm);
   const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
   if (!canSatisfyTaintCore(input.taint, requireClean)) {
     throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -6,6 +6,7 @@ import {
   type SimulateTurnInput,
   type SimulateTurnResult,
   type SystemLimits,
   type TurnInputEnvelope,
+  createCapcliError,
   parseSignalTarget,
 } from "@capcli/protocol";
 import { parseJcs } from "@capcli/sdk";
@@ -31,11 +32,19 @@ function simulateIoDryRun(
   registry: RegistryJson | null,
   now: number,
 ): SimulateTurnResult {
+  const parsed = parseSignalTarget(input.target);
+  const opSpec =
+    parsed.resourceId !== undefined && parsed.op !== undefined
+      ? registry?.resources[parsed.resourceId]?.operations[parsed.op]
+      : undefined;
+  if (opSpec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown io target ${input.target}`, "caller");
   const config = readInstanceConfig(store);
   const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
   const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
   const wouldDeny: DiagnosticCode[] = [];
   if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
+  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) wouldDeny.push("E_SCOPE_DENIED");
   if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
   if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_CONTRACT_VIOLATION");
+  if (validateSchemaNodeCore(opSpec.req, input.payload).length > 0 && !wouldDeny.includes("E_CONTRACT_VIOLATION")) {
+    wouldDeny.push("E_CONTRACT_VIOLATION");
+  }
   if (
     rawAdm.permit === null ||
     rawAdm.permit.revoked_at !== null ||
@@ -47,7 +56,6 @@ function simulateIoDryRun(
   } else if (rawAdm.permit.turn_budget <= 0) {
     wouldDeny.push("E_BUDGET_EXHAUSTED");
   }
-  const parsed = parseSignalTarget(input.target);
   return {
     pre_state: null,
     pre_state_source: "live",
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -74,9 +74,11 @@ export function repairQuarantinedCell(
   dropPoison: boolean,
 ): CellRepairResult {
   const parsed = parseCellRef(cellTarget);
-  if (parsed.partitionKey === undefined)
+  const partitionKey =
+    parsed.partitionKey ?? (readActiveRegistry(store)?.cells[parsed.cellId]?.concurrency === "singleton" ? "_singleton" : undefined);
+  if (partitionKey === undefined) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
-  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellId, parsed.partitionKey, dropPoison);
+  }
+  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellId, partitionKey, dropPoison);
 }
 
 export function parseRegistryJson(rawJson: string): RegistryJson {
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -6,6 +6,8 @@ import {
   type DiagnosticCode,
   type DispatchCycleResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type MirrorConfig,
+  type MirrorLease,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
@@ -54,6 +56,7 @@ import {
 import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore } from "./store.core";
 import type { JournalRow, SignalRow } from "./store.types";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
+import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
 import { executeViewQuery } from "./view.wire";
 import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
 
@@ -177,13 +180,20 @@ export async function runDispatchTick(
   bundleDir: string,
   nowMs?: number,
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
-): Promise<DispatchCycleResult> {
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
+): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
   const tickNow = nowMs ?? nowMsAdapter();
   const claimed = claimDispatchBatch(store, tickNow, limits);
   const cycles = await Promise.all(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
-  return cycles.reduce((acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }), {
+  const summary = cycles.reduce((acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }), {
     claimed: claimed.length,
     committed: 0,
     failed: 0,
   });
+  if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
+    const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
+    return { ...summary, mirror: await refreshMirrorHeartbeat(mirror.config, shipped, tickNow) };
+  }
+  return summary;
 }
 
 export function runDispatchBatchSync(
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -77,16 +77,20 @@ export function startWebhookServer(
     (resourceId, input) => {
       const found = byId.get(resourceId);
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
-      const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
-      const secrets = Object.values(resolveVaultSecretsAdapter(refs, deriveStateDirFromDbPathCore(store.dbPath)));
-      return handleWebhookIngress(
-        store,
-        found.resource,
-        { ...input, nowMs: nowMsAdapter() },
-        secrets,
-        found.targetSchema,
-        found.requireClean,
-        maxWebhookBytes,
-      );
+      try {
+        const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
+        const secrets = Object.values(resolveVaultSecretsAdapter(refs, deriveStateDirFromDbPathCore(store.dbPath)));
+        return handleWebhookIngress(
+          store,
+          found.resource,
+          { ...input, nowMs: nowMsAdapter() },
+          secrets,
+          found.targetSchema,
+          found.requireClean,
+          maxWebhookBytes,
+        );
+      } catch (err) {
+        return { httpStatus: mapWebhookErrorStatus(err) };
+      }
     },
     () => renderPrometheusMetrics(store),
   );
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -6,6 +6,7 @@ import {
   createBackupSnapshot,
   parseRegistryJson,
   readActiveBundle,
+  openEngineStore,
   reconcileCellIndexes,
   resolveVaultSecrets,
 } from "@capcli/engine";
@@ -50,16 +51,25 @@ export function listPendingApplies(store: EngineStoreHandle, status?: PendingApp
   return listPendingAppliesAdapter(store, status);
 }
 
-function stagePendingApply(
+async function stagePendingApply(
   store: EngineStoreHandle,
   bundle: StagedBundleArtifact,
   env: RuntimeEnv,
   options: ApplyOptions,
   changeClass: ChangeClass,
   riskCard: RiskCard,
   maxPendingApplies: number,
-): ApplyResult {
+  timeoutMs: number,
+): Promise<ApplyResult> {
   const createdAt = nowMsGovAdapter();
   const stageSnap = createBackupSnapshot(store, options.snapshotDir);
   materializeBundleDirAdapter(options.bundlesDir, bundle);
+  if (options.stageOnly) {
+    const snapStore = openEngineStore(stageSnap.filePath);
+    try {
+      await collectPendingUpcasts(snapStore, bundle.bundle_dir, bundle.registry, timeoutMs);
+    } finally {
+      snapStore.close();
+    }
+  }
   assertPendingApplyQuotaCore(countPendingAppliesForRootAdapter(store, options.rootId), maxPendingApplies);
   const pending = insertPendingApplyAdapter(store, {
     id: `${bundle.bundle_sha256.slice(0, 12)}_${createdAt}`,
@@ -91,7 +101,7 @@ export async function applyBundleCutover(
   const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
   const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies);
+    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies, limits.timeout_ms);
   }
   resolveVaultSecrets(bundle.vault_refs, options.bundlesDir.replace(/\/public\/bundles$/, ""));
   const snap = createBackupSnapshot(store, options.snapshotDir);
```


Say `next` for **Part 2/4** (`@capcli/surface` types, runtime, & views/projections).




### Part 2/4 — `@capcli/surface` Types, Runtime, Views, & Projections

```diff
--- a/packages/surface/src/projection.types.ts
+++ b/packages/surface/src/projection.types.ts
@@ -8,6 +8,7 @@ import type {
   Principal,
   RegistryCellEntry,
   SimulateTurnResult,
   Taint,
   VaultRef,
+  VerifyStageResult,
 } from "@capcli/protocol";
 
 export interface CoveragePermitInput {
@@ -112,6 +113,15 @@ export interface InspectTurnResult {
   readonly state_diff_json: string | null;
   readonly remedy: string;
   readonly next_command: string;
+  readonly required_right?: string | undefined;
+  readonly held_rights?: readonly string[] | undefined;
+}
+
+export interface VerifyPresentation {
+  readonly bundle_sha256: string;
+  readonly ok: boolean;
+  readonly stages: readonly VerifyStageResult[];
+  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
 }
 
 export interface InspectCellTurnsResult {
--- a/packages/surface/src/surface.types.ts
+++ b/packages/surface/src/surface.types.ts
@@ -18,6 +18,7 @@ import type {
   InspectResourceResult,
   InspectSessionResult,
   InspectTurnResult,
+  VerifyPresentation,
 } from "./projection.types";
 
 export type SurfacePresentation =
@@ -28,7 +29,8 @@ export type SurfacePresentation =
   | { readonly kind: "inspect_session"; readonly value: InspectSessionResult }
   | { readonly kind: "inspect_corr"; readonly value: InspectCorrResult }
   | { readonly kind: "inspect_resource"; readonly value: InspectResourceResult }
-  | { readonly kind: "dry_run"; readonly value: SimulateTurnResult | FixtureDryRunResult };
+  | { readonly kind: "dry_run"; readonly value: SimulateTurnResult | FixtureDryRunResult }
+  | { readonly kind: "verify"; readonly value: VerifyPresentation };
 
 export interface VerbResult {
   readonly verb: CapcliVerb;
--- a/packages/surface/src/runtime.adapter.ts
+++ b/packages/surface/src/runtime.adapter.ts
@@ -76,3 +76,7 @@ export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () =>
     process.off("SIGTERM", handler);
   };
 }
+
+export function scheduleAfterReplyAdapter(fn: () => void, delayMs = 10): void {
+  setTimeout(fn, delayMs);
+}
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -9,7 +9,7 @@ import {
   TOKEN_CAGE,
   createCapcliError,
 } from "@capcli/protocol";
-import { isJcsObject } from "@capcli/sdk";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, TransportCommandSpec } from "@dyffr/contracts";
 import type { InspectTargetResolution } from "./projection.types";
 import type { VerbCommandOptions } from "./surface.types";
@@ -172,3 +172,19 @@ export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", u
       break;
   }
 }
+
+export function resolveMirrorUriCore(
+  explicitMirror: string | undefined,
+  envMirror: string | undefined,
+  rootConfigJson: string | null,
+): string | undefined {
+  const fromFlag = explicitMirror !== undefined && explicitMirror.length > 0 ? explicitMirror : undefined;
+  const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
+  let fromRoot: string | undefined;
+  if (rootConfigJson !== null) {
+    const parsed = parseJcs(rootConfigJson);
+    if (isJcsObject(parsed) && typeof parsed["mirror"] === "string" && parsed["mirror"].length > 0) fromRoot = parsed["mirror"];
+  }
+  const chosen = fromFlag ?? fromEnv ?? fromRoot;
+  return chosen === "none" ? undefined : chosen;
+}
--- a/packages/surface/src/surface-policy.wire.ts
+++ b/packages/surface/src/surface-policy.wire.ts
@@ -2,11 +2,14 @@ import type { CapcliVerb, JcsObject, JcsValue, Principal } from "@capcli/protoco
 import type { TransportCommandSpec, TransportInvocationInput } from "@dyffr/contracts";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
 import { assertJcsObjectCore, resolveStateDirCore } from "./dyffr.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { readEnvVarAdapter } from "./runtime.adapter";
 import {
   assertTokenCageCore,
   buildTransportCommandsCore,
   pickJsonFieldCore,
   resolveEffectiveTtyCore,
+  resolveMirrorUriCore,
   resolveSessionIdCore,
   utf8ByteLenCore,
 } from "./surface-policy.core";
@@ -47,3 +50,11 @@ export function assertJcsObject(value: JcsValue): JcsObject {
 export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
   return resolveStateDirCore(envStateDir, workspaceDir);
 }
+
+export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
+  return resolveMirrorUriCore(
+    explicitMirror,
+    readEnvVarAdapter("CAPCLI_MIRROR"),
+    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
+  );
+}
--- a/packages/surface/src/default-views.core.ts
+++ b/packages/surface/src/default-views.core.ts
@@ -11,7 +11,7 @@ const DEFAULT_VIEWS_SQL: Readonly<Record<DefaultViewId, string>> = {
   ambiguous:
     "SELECT id, signal_id, resource_id, op, scope_key, attempts, deliver_at FROM io_outbox WHERE status = 'ambiguous' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
   pending_applies:
-    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND :scope_key = '*' AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
   cell_state:
     "SELECT partition_key, cell_type, scope_key, schema_ver, state_epoch, taint, status, json_state, last_ts FROM cells WHERE cell_type = :cell_type AND deleted_at IS NULL AND (:partition_key IS NULL OR partition_key = :partition_key) AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit",
   turns:
@@ -134,7 +134,7 @@ const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, RegistryViewEntry>> =
 const CAPS_VIEW_ENTRY: RegistryViewEntry = viewDef(
   "id",
   ["attention", "slice", "permit_id"],
-  ["kind", "rows", "quarantined", "dlq", "ambiguous", "can_invoke"],
+  ["kind", "rows", "awaiting_approval", "quarantined", "dlq", "ambiguous", "can_invoke"],
   [
     col("id", "string", "key"),
     col("kind", "string", "semantic"),
@@ -142,6 +142,7 @@ const CAPS_VIEW_ENTRY: RegistryViewEntry = viewDef(
     col("schema_ver", "int", "semantic"),
     col("summary", "string", "semantic"),
     col("retired", "boolean", "semantic"),
     col("rows", "int", "semantic"),
+    col("awaiting_approval", "int", "semantic"),
     col("quarantined", "int", "semantic"),
     col("dlq", "int", "semantic"),
     col("ambiguous", "int", "semantic"),
@@ -171,6 +172,7 @@ export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
     summary: c.summary,
     retired: c.retired,
     rows: c.rows,
+    awaiting_approval: c.status_counts["awaiting_approval"] ?? 0,
     quarantined: c.quarantined,
     dlq: c.dlq,
     ambiguous: 0,
@@ -185,6 +187,7 @@ export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
     summary: `${r.ops_count} ops`,
     retired: false,
     rows: r.ops_count,
+    awaiting_approval: 0,
     quarantined: 0,
     dlq: 0,
     ambiguous: r.ambiguous,
@@ -199,6 +202,7 @@ export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
     summary: "view",
     retired: false,
     rows: 0,
+    awaiting_approval: 0,
     quarantined: 0,
     dlq: 0,
     ambiguous: 0,
@@ -213,6 +217,7 @@ export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
     summary: `${p.change_class} ${p.env}`,
     retired: false,
     rows: 1,
+    awaiting_approval: 0,
     quarantined: 0,
     dlq: 0,
     ambiguous: 0,
--- a/packages/surface/src/views.wire.ts
+++ b/packages/surface/src/views.wire.ts
@@ -23,9 +23,11 @@ export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceConte
 }
 
 function resolveViewSql(stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
-  if (isDefaultViewIdCore(safeId)) return getDefaultViewsSqlCore()[safeId];
-  if (activeBundleSha === null) return null;
-  return readOptionalTextFileAdapter(`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql`);
+  if (activeBundleSha !== null) {
+    const overrideSql = readOptionalTextFileAdapter(`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql`);
+    if (overrideSql !== null && overrideSql.length > 0) return overrideSql;
+  }
+  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
 }
 
 export function executeWorkspaceView(
@@ -75,6 +77,7 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
     blocking_reasons: blockingReasons,
     active_bundle_sha: meta.active_bundle_sha,
     write_seq: meta.write_seq,
+    heartbeat_ts: meta.heartbeat_ts,
     pending_applies: pending.length,
     approval_gates: snapshot.awaitingApproval,
     quarantined: snapshot.quarantined,
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -116,8 +116,10 @@ function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRe
   };
 }
 
-export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null): InspectTurnResult {
+export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null, permit?: PermitSummary | null): InspectTurnResult {
   const derived = deriveRemedy(row, registry);
+  const msgName = parseTargetPrefix(row.target).msgName;
+  const reqRight = row.error_code === "E_CONTRACT_VIOLATION" ? registry?.cells[row.cell_type]?.messages[msgName]?.require_right : undefined;
   return {
     turn_id: row.turn_id,
     signal_id: row.signal_id,
@@ -133,6 +135,7 @@ export function projectInspectTurn(row: JournalRow, registry: RegistryJson | nul
     state_diff_json: row.state_diff_json,
     remedy: derived.remedy,
     next_command: derived.next_command,
+    ...(reqRight !== undefined ? { required_right: reqRight, ...(permit != null ? { held_rights: permit.rights } : {}) } : {}),
   };
 }
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -43,14 +43,7 @@ export function buildCapsSnapshot(
   const liveCells = readCellSummaries(store, scopeKey);
   const ambiguousByRes = readResourceAmbiguousCounts(store, null, scopeKey);
   const pending = listPendingApplies(store, "pending");
-  const caps = projectCaps(
-    registry,
-    toCoveragePermit(auth),
-    liveCells,
-    ambiguousByRes,
-    pending,
-    {
-      attentionOnly: Boolean(opts.attention),
-      sliceCell: opts.sliceCell,
-      sessionId: opts.session,
-      scopeKey,
-    },
-    authorizeRight,
-  );
+  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey }, authorizeRight);
   return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
 }
 
@@ -62,13 +55,7 @@ export function runCapsProjection(
   opts: VerbCommandOptions,
 ): VerbResult {
   const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
-  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
-  return {
-    verb: "status",
-    stateModified: false,
-    data: toJcsObjectCore(caps),
-    presentation: { kind: "caps", value: caps },
-    nextCommand,
-  };
+  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
+  return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), presentation: { kind: "caps", value: caps }, nextCommand };
 }
 
 export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
@@ -76,12 +63,7 @@ export function runDriftProjection(store: EngineStoreHandle, stateDir: string):
   const bundlesDir = `${stateDir}/public/bundles`;
   const latestSha = readLatestBundleDirAdapter(bundlesDir);
   const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
   const entries = projectDrift(candidate, active);
-  return {
-    verb: "status",
-    stateModified: false,
-    data: toJcsObjectCore({ entries }),
-    presentation: { kind: "drift", value: entries },
-    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
-  };
+  return { verb: "status", stateModified: false, data: toJcsObjectCore({ entries }), presentation: { kind: "drift", value: entries }, nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps" };
 }
 
 type InspectProjectionDispatch =
@@ -98,23 +80,15 @@ type InspectProjectionDispatch =
     };
 
 function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
   const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
-  return {
-    ...extra,
-    scopeKey,
-    sinceTs,
-    outcome: opts.outcome,
-    sessionId: opts.session,
-    limit: normalizeTurnsLimitCore(opts.limit),
-  };
+  return { ...extra, scopeKey, sinceTs, outcome: opts.outcome, sessionId: opts.session, limit: normalizeTurnsLimitCore(opts.limit) };
 }
 
 function buildTurnsScopeParams(base: JcsObject, query: ReturnType<typeof buildTurnsQuery>, opts: VerbCommandOptions): JcsObject {
   return {
     ...base,
-    limit: query.limit,
-    ...(opts.within !== undefined ? { within: opts.within } : {}),
+    ...(query.sinceTs !== undefined ? { since_ts: query.sinceTs } : {}),
     ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
-    ...(opts.session !== undefined ? { session: opts.session } : {}),
+    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
   };
 }
 
@@ -131,14 +105,7 @@ function dispatchCellInspect(
     const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
     const turns = projectInspectCellTurns(cellId, readJournalTurns(store, query));
     const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
-    return {
-      kind: "sync_entities",
-      viewId: "turns",
-      params: buildTurnsScopeParams({ cell_type: cellId }, query, opts),
-      data: toJcsObjectCore(turns),
-      items: toTurnSyncEntitiesCore(turns),
-      nextCommand,
-    };
+    return { kind: "sync_entities", viewId: "turns", params: buildTurnsScopeParams({ cell_type: cellId }, query, opts), data: toJcsObjectCore(turns), items: toTurnSyncEntitiesCore(turns), nextCommand };
   }
   const permit = resolveForPermit(store, auth, opts.forPermit);
   const live = readCellSummaries(store, scopeKey).find((c) => c.cell_type === cellId);
@@ -147,16 +114,8 @@ function dispatchCellInspect(
   if (cellEntry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
   const cov = summarizeCoverage(permit, cellId, cellEntry, authorizeRight, scopeKey);
   const res = projectInspectCell(registry, cellId, permit.id, cov, live, committed);
-  return {
-    kind: "result",
-    result: {
-      verb: "inspect",
-      stateModified: false,
-      data: toJcsObjectCore(res),
-      presentation: { kind: "inspect_cell", value: res },
-      nextCommand: res.fixtures[0]
-        ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run`
-        : `capcli inspect ${cellId} --turns`,
-    },
-  };
+  const nextCommand = res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns`;
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), presentation: { kind: "inspect_cell", value: res }, nextCommand } };
 }
 
 function inspectMetaTarget(
@@ -168,26 +127,13 @@ function inspectMetaTarget(
   if (resolved.kind === "view_meta") {
     const entry = registry?.views[resolved.viewId];
     if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
-    const data = {
-      id: resolved.viewId,
-      key_col: entry.key_col,
-      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
-      fence_cols: entry.fence_cols,
-    };
+    const data = { id: resolved.viewId, key_col: entry.key_col, ...(entry.key_cell ? { key_cell: entry.key_cell } : {}), fence_cols: entry.fence_cols };
     return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
   }
   const spec = registry?.resources[resolved.resourceId];
   if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
   const ambiguous = readResourceAmbiguousCounts(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
   const res = projectInspectResource(spec, ambiguous);
-  return {
-    kind: "result",
-    result: {
-      verb: "inspect",
-      stateModified: false,
-      data: toJcsObjectCore(res),
-      presentation: { kind: "inspect_resource", value: res },
-      nextCommand: "capcli status --caps",
-    },
-  };
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), presentation: { kind: "inspect_resource", value: res }, nextCommand: "capcli status --caps" } };
 }
 
 function inspectPermitTarget(
@@ -205,19 +151,10 @@ function inspectPermitTarget(
   const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurns(store, query)) : undefined;
   const res = projectInspectPermit(found, turns);
   if (turns !== undefined && query !== undefined) {
-    return {
-      kind: "sync_entities",
-      viewId: "turns",
-      params: buildTurnsScopeParams({ permit_id: permitId }, query, opts),
-      data: toJcsObjectCore(res),
-      items: toTurnSyncEntitiesCore(turns),
-      nextCommand: "capcli status --caps",
-    };
+    return { kind: "sync_entities", viewId: "turns", params: buildTurnsScopeParams({ permit_id: permitId }, query, opts), data: toJcsObjectCore(res), items: toTurnSyncEntitiesCore(turns), nextCommand: "capcli status --caps" };
   }
-  return {
-    kind: "result",
-    result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
-  };
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" } };
 }
 
 export function runInspectTargetProjection(
@@ -240,37 +177,15 @@ export function runInspectTargetProjection(
   if (resolved.kind === "permit") return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
   if (resolved.kind === "session") {
     const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRows(store, resolved.sessionId, scopeKey), registry);
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(summary),
-        presentation: { kind: "inspect_session", value: summary },
-        nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps",
-      },
-    };
+    const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(summary), presentation: { kind: "inspect_session", value: summary }, nextCommand } };
   }
   if (resolved.kind === "turn" && turnRow !== null) {
-    const res = projectInspectTurn(turnRow, registry);
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        presentation: { kind: "inspect_turn", value: res },
-        nextCommand: res.next_command,
-      },
-    };
+    const res = projectInspectTurn(turnRow, registry, inspectPermit(store, turnRow.permit_id));
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), presentation: { kind: "inspect_turn", value: res }, nextCommand: res.next_command } };
   }
   if (resolved.kind === "corr") {
     const res = projectInspectCorr(resolved.corrId, corrRows, registry);
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        presentation: { kind: "inspect_corr", value: res },
-        nextCommand: "capcli status --caps",
-      },
-    };
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), presentation: { kind: "inspect_corr", value: res }, nextCommand: "capcli status --caps" } };
   }
-  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
-  return dispatchCellInspect(store, registry, auth, cellId, scopeKey, opts);
+  return dispatchCellInspect(store, registry, auth, resolved.kind === "cell" ? resolved.cellId : target, scopeKey, opts);
 }
--- a/packages/surface/src/index.ts
+++ b/packages/surface/src/index.ts
@@ -28,6 +28,7 @@ export type {
   InspectTargetResolution,
   InspectTurnResult,
   ObservedTransition,
   RegistryResourceEntry,
+  VerifyPresentation,
 } from "./projection.types";
 export {
   type RpcRemoteResult,
@@ -63,6 +64,7 @@ export {
   resolveEffectiveTty,
   resolveSessionId,
   resolveStateDir,
+  resolveWorkspaceMirror,
   utf8ByteLen,
 } from "./surface-policy.wire";
```

Say `next` for **Part 3/4** (`@capcli/surface` daemon, verify/apply, permit/data, & dyffr transport).


### Part 3/4 — `@capcli/surface` Daemon, Verify/Apply, Permit/Data, & Dyffr Transport

```diff
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -1,4 +1,4 @@
-import { type SourceArchiveEntry, UnimplementedError } from "@capcli/protocol";
+import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
 
 export function fileExistsAdapter(_filePath: string): boolean {
   throw new UnimplementedError("fs.fileExists");
@@ -43,3 +43,7 @@ export function readWorktreeBlobSafeAdapter(_rawPath: string, _worktreeDir: str
 export function readLatestBundleDirAdapter(_bundlesDir: string): string | null {
   throw new UnimplementedError("fs.readLatestBundleDir");
 }
+
+export function readExportedBundleDirAdapter(_bundleDir: string): StagedBundleArtifact {
+  throw new UnimplementedError("fs.readExportedBundleDir");
+}
--- a/packages/surface/src/daemon.wire.ts
+++ b/packages/surface/src/daemon.wire.ts
@@ -34,19 +34,21 @@ import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core } from "./archive.core";
 import { uploadWorkspaceBlob } from "./archive.wire";
 import { classifyErrorInstanceCore } from "./dyffr.core";
 import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
-import { startDispatchIntervalAdapter } from "./runtime.adapter";
+import { scheduleAfterReplyAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
 import { renderSkillMdCore } from "./skill.core";
+import { resolveWorkspaceMirror } from "./surface-policy.wire";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbResult } from "./surface.types";
 
 function loadDaemonRuntime(
   store: EngineStoreHandle,
   stateDir: string,
 ): {
+  readonly activeBundleSha: string | null;
   readonly journalArchiveDir: string | null;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
   readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
 } {
   const bundlesDir = `${stateDir}/public/bundles`;
   const config = readInstanceConfig(store);
   const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
   const { meta, bundle } = readActiveBundle(store);
-  if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
+  if (meta.active_bundle_sha === null || bundle === null) return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
   hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
   const registry = parseRegistryJson(bundle.registry_json);
   const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
@@ -56,7 +58,7 @@ function loadDaemonRuntime(
     const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
     if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
   }
-  return { journalArchiveDir, resources: registry.resources, webhooks };
+  return { activeBundleSha: meta.active_bundle_sha, journalArchiveDir, resources: registry.resources, webhooks };
 }
 
 function readRootInstanceId(workspaceDir: string, store: EngineStoreHandle): string {
@@ -81,34 +83,46 @@ async function bootDaemonStore(
   return { activeStore, mirrorLease };
 }
 
+async function syncMirrorOnCommit(
+  store: EngineStoreHandle,
+  mirrorUri: string | undefined,
+  mirrorState: { lease: MirrorLease | undefined },
+): Promise<void> {
+  if (mirrorUri !== undefined && mirrorState.lease !== undefined && readInstanceConfig(store).mirror_sync) {
+    mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
+  }
+}
+
 function startDaemonLoop(
   activeStore: EngineStoreHandle,
   opts: DaemonStartOptions,
   bundlesDir: string,
   journalArchiveDir: string | null,
-  resources: Readonly<Record<string, ResourceSpec>>,
+  initialBundleSha: string | null,
+  initialResources: Readonly<Record<string, ResourceSpec>>,
   mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
   onFatal: () => void,
-): () => void {
+): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
   let lastHeartbeat = 0;
   let lastSweep = 0;
+  const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
   const activeMirror = () =>
-    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
-      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
-      : undefined;
-  return startDispatchIntervalAdapter(
+    opts.mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease } : undefined;
+  const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
       if (opts.recovery) return;
-      await runDispatchTick(activeStore, bundlesDir, now);
-      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
+      const tick = (async () => {
+        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
+        if (currSha !== rt.bundleSha) {
+          const reloaded = loadDaemonRuntime(activeStore, opts.stateDir);
+          rt.bundleSha = reloaded.activeBundleSha;
+          rt.resources = reloaded.resources;
+        }
+        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
+        const disp = await runDispatchTick(activeStore, bundleDir, now, undefined, activeMirror());
+        if (disp.mirror !== undefined) mirrorState.lease = disp.mirror;
+        const ioTick = await runIoOutboxTick(activeStore, rt.resources, activeMirror(), now);
       if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
       if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined) {
         mirrorState.lease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
         if (mirrorState.lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
           mirrorState.lease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
         if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
           mirrorState.lease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorState.lease, now);
           lastHeartbeat = now;
         }
       }
       if (now - lastSweep >= 60_000) {
         await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
         lastSweep = now;
       }
+      })();
+      rt.activeTick = tick;
+      await tick;
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err, message, isViewSig, viewSigCode) => {
       const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
       mirrorState.failure = failure;
       if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine"))
         onFatal();
     },
   );
+  return { stop: stopTimer, waitActive: () => rt.activeTick };
 }
 
 export async function runUpDaemon(
@@ -129,43 +143,43 @@ export async function runUpDaemon(
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
   const bundlesDir = `${opts.stateDir}/public/bundles`;
-  const booted = await bootDaemonStore(store, opts);
+  const mirrorUri = resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
+  const effectiveOpts: DaemonStartOptions = { ...opts, mirrorUri };
+  const booted = await bootDaemonStore(store, effectiveOpts);
   const activeStore = booted.activeStore;
-  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
-    lease: booted.mirrorLease,
-    failure: undefined,
-  };
+  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = { lease: booted.mirrorLease, failure: undefined };
   const transportCb =
     onTransport === undefined
       ? undefined
-      : (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => onTransport(input, archive, activeStore, peerUid);
+      : async (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => {
+          const out = await onTransport(input, archive, activeStore, peerUid);
+          if (out.result.outcome === "OK") await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState);
+          return out;
+        };
   const controlCb =
     onControl === undefined
       ? undefined
-      : (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) =>
-          onControl(verb, payload, token, activeStore, peerUid);
+      : async (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) => {
+          const out = await onControl(verb, payload, token, activeStore, peerUid);
+          if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState);
+          return out;
+        };
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
   const rpc =
     opts.rpcAddr !== undefined
       ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
       : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
-  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
+  const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
   const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
   if (!opts.recovery) reclaimExpiredLeases(activeStore);
   const activeMirror = () =>
-    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
-      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
-      : undefined;
-  if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
-  const firstIo = opts.recovery
-    ? { processed: 0, mirror: mirrorState.lease }
-    : await runIoOutboxTick(activeStore, resources, activeMirror());
+    mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
+  const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
+  if (!opts.recovery) await runDispatchTick(activeStore, initialBundleDir, undefined, undefined, activeMirror());
+  const firstIo = opts.recovery ? { processed: 0, mirror: mirrorState.lease } : await runIoOutboxTick(activeStore, resources, activeMirror());
   if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
   const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
-  const stopTimer = startDaemonLoop(
-    activeStore,
-    opts,
-    bundlesDir,
-    journalArchiveDir,
-    resources,
-    mirrorState,
-    () => void stopFnRef.current?.(),
-  );
+  const loop = startDaemonLoop(activeStore, effectiveOpts, bundlesDir, journalArchiveDir, activeBundleSha, resources, mirrorState, () => void stopFnRef.current?.());
   let resolveStopped: (() => void) | undefined;
   const stoppedPromise = new Promise<void>((resolve) => {
     resolveStopped = resolve;
@@ -174,10 +188,11 @@ export async function runUpDaemon(
     stop: async () => {
       if (stopped) return;
       stopped = true;
-      stopTimer();
+      loop.stop();
+      await loop.waitActive();
       try {
-        if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli")
-          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease);
+        if (mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli")
+          await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
       } finally {
         await rpc.stop();
         await webhook.stop();
@@ -217,7 +232,7 @@ export async function handleDaemonControlVerb(
   }
   if (verb === "down") {
     if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
-    if (stopFn !== undefined) await stopFn();
+    if (stopFn !== undefined) scheduleAfterReplyAdapter(() => void stopFn());
     return { state_modified: false, data: { stopped: true } };
   }
   throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -15,12 +15,19 @@ import {
   type RegistryJson,
   type SourceArchive,
+  type StagedBundleArtifact,
   TOKEN_CAGE,
   type VerifyReport,
   createCapcliError,
   createDiagnostic,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import { encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { projectCaps, summarizeCoverage } from "./caps-projection.core";
-import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import {
+  fileExistsAdapter,
+  readExportedBundleDirAdapter,
+  readLatestBundleDirAdapter,
+  readOptionalTextFileAdapter,
+  writeTextFileAdapter,
+} from "./fs.adapter";
 import { projectInspectCell } from "./inspect-projection.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import { resolveSessionIdCore, utf8ByteLenCore } from "./surface-policy.core";
@@ -122,11 +129,21 @@ export async function runVerifyVerb(
       writeBundleExportFiles(opts.bundleOut, exportFiles);
     }
   }
+  const presentationVal = {
+    bundle_sha256: report.bundle_sha256,
+    ok: report.ok,
+    stages: report.stages,
+    ...(report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {}),
+  };
   return {
     verb: "verify",
     stateModified: false,
-    data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
+    data: {
+      ok: report.ok,
+      bundle_sha256: report.bundle_sha256,
+      stages: report.stages.map((st) => ({ stage: st.stage, ok: st.ok, duration_ms: st.duration_ms })),
+      ...(report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {}),
+    },
+    presentation: { kind: "verify", value: presentationVal },
     clientFiles,
     nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
   };
@@ -158,11 +175,14 @@ async function resolvePendingApplyVerb(
   return undefined;
 }
 
-function resolveTargetBundleSha(target: string, bundlesDir: string): string {
+function resolveApplyTargetBundle(target: string, bundlesDir: string): StagedBundleArtifact {
+  if (target.length > 0 && !/^[a-f0-9]{12,64}$/.test(target)) {
+    if (fileExistsAdapter(`${target}/registry.json`)) return readExportedBundleDirAdapter(target);
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha or missing bundle_dir ${target}`);
+  }
   const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
   if (bundleSha === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
-  if (!/^[a-f0-9]{12,64}$/.test(bundleSha)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha ${bundleSha}`);
-  return bundleSha;
+  return loadStagedBundle(bundlesDir, bundleSha);
 }
 
 export async function runApplyVerb(
@@ -179,8 +199,7 @@ export async function runApplyVerb(
   const snapshotDir = `${ctx.stateDir}/private/snapshots`;
   const pending = await resolvePendingApplyVerb(store, opts, auth.principal, bundlesDir, snapshotDir);
   if (pending !== undefined) return pending;
-  const bundleSha = resolveTargetBundleSha(target, bundlesDir);
-  const stagedBundle = loadStagedBundle(bundlesDir, bundleSha);
+  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir);
   const { bundle: activeBundle } = readActiveBundle(store);
   const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
   const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
@@ -208,7 +227,13 @@ export async function runApplyVerb(
   return {
     verb: "apply",
     stateModified: res.outcome === "applied",
-    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
+    data: {
+      outcome: res.outcome,
+      bundle_sha256: res.bundle_sha256,
+      change_class: res.change_class,
+      risk_card: { ...res.risk_card },
+      ...(res.pending_id !== undefined ? { pending_id: res.pending_id } : {}),
+      ...(res.snapshot_id !== undefined ? { snapshot_id: res.snapshot_id } : {}),
+    },
     nextCommand: "capcli status",
   };
 }
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -13,17 +13,20 @@ import {
   restoreFromSnapshot,
   revokePermit,
   setVaultSecret,
+  waitCorrSettled,
 } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type DataSubcommand,
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   type PermitGrantInput,
   type PermitSubcommand,
   type VaultRef,
   createCapcliError,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
+import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import { encodeBase64Core } from "./archive.core";
 import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
 import { toJcsObjectCore } from "./caps-projection.core";
-import { readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { fileExistsAdapter, readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
 import { projectInspectPermit } from "./inspect-projection.core";
 import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./runtime.adapter";
+import { resolveWorkspaceMirror } from "./surface-policy.wire";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
@@ -76,12 +79,19 @@ function runPermitSecretSetVerb(ctx: SurfaceContext, target: string): VerbResult
   return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
 }
 
-function runPermitApproveVerb(
+async function runPermitApproveVerb(
   store: EngineStoreHandle,
+  ctx: SurfaceContext,
   auth: AuthenticatedPermit,
   scopeKey: string,
   gateId: string,
   opts: VerbCommandOptions,
-): VerbResult {
+): Promise<VerbResult> {
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline; start capcli up before permit approve --wait", "caller", undefined, undefined, "capcli up");
+  }
   const reg = readActiveRegistry(store);
   if (reg === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
   const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
@@ -91,6 +101,11 @@ function runPermitApproveVerb(
   const parsedTarget = parseSignalTarget(match.target);
   const msgSpec = reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName];
   if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
+  const auditObj = {
+    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
+    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
+    ...(opts.note !== undefined ? { note: opts.note } : {}),
+  };
   const emitted = admitSignal(store, {
     target: match.target,
     payload: match.payload,
@@ -100,11 +115,17 @@ function runPermitApproveVerb(
     requireClean: msgSpec.require_clean,
     scopeKey: match.scopeKey,
     precondition: { expected_epoch: match.expectedEpoch },
+    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
   });
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
   return {
     verb: "permit",
     stateModified: emitted.state_modified,
-    data: { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId },
+    data:
+      waitStatus !== undefined
+        ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId, wait_status: waitStatus }
+        : { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId },
     nextCommand: "capcli status",
   };
 }
@@ -125,7 +146,7 @@ export async function runPermitVerb(
   if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
   if (sub === "secret-reload") return runPermitSecretReloadVerb(store, ctx, target);
   if (sub === "secret-set") return runPermitSecretSetVerb(ctx, target);
-  return runPermitApproveVerb(store, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
+  return runPermitApproveVerb(store, ctx, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
 }
 
 function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
@@ -162,7 +183,10 @@ async function runDataRestoreVerb(
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
-  await restoreFromSnapshot(store.dbPath, target, opts.mirror !== undefined ? { uri: opts.mirror } : undefined);
+  const snapPath =
+    !fileExistsAdapter(target) && !target.includes("/") && !target.endsWith(".db")
+      ? `${ctx.stateDir}/private/snapshots/${target}.db`
+      : target;
+  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
+  await restoreFromSnapshot(store.dbPath, snapPath, mirrorUri !== undefined ? { uri: mirrorUri } : undefined);
   return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
 }
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -8,6 +8,7 @@ import {
   type Taint,
   createCapcliError,
 } from "@capcli/protocol";
+import { canonicalizeJcs, isJcsObject } from "@capcli/sdk";
 import type { TransportInvocationInput } from "@dyffr/contracts";
 import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
 
@@ -47,6 +48,11 @@ const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
 
 const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);
 
+const posStrOpt = (val: JcsValue | undefined): string | undefined => {
+  if (typeof val === "string") return val.length > 0 ? val : undefined;
+  return isJcsObject(val) ? canonicalizeJcs(val) : undefined;
+};
+
 function boolOpt(val: JcsValue | undefined): boolean | undefined {
   if (typeof val === "boolean") return val;
   if (val === "true") return true;
@@ -167,7 +173,7 @@ function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOpti
     mime: strOpt(a["mime"]),
     dropPoison: boolOpt(a["drop_poison"]),
     resolution: parseResolution(strOpt(a["resolution"])),
-    payload: strOpt(a["payload"]),
+    payload: posStrOpt(a["payload"]),
   };
 }
 
@@ -176,7 +182,7 @@ export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: Tra
   const posKeys = CLI_COMMAND_SPECS.find((c) => c.verb === verb)?.positionalKeys ?? [];
   const positional: string[] = [];
   for (const key of posKeys) {
-    const v = strOpt(a[key]);
+    const v = posStrOpt(a[key]);
     if (v !== undefined) positional.push(v);
   }
   return { verb, positional, options: buildOptionsFromInput(input) };
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -38,7 +38,8 @@ function buildTransportContext(
 ): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
   assertEnvMatch(deps.store, parsed.options.env);
   const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
-  const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
+  const clientTty = input.headers?.["x-capcli-tty"] !== undefined ? input.headers["x-capcli-tty"] === "1" : deps.isTty;
+  const effectiveTty = resolveEffectiveTtyCore(clientTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
   return {
     ctx: {
       workspaceDir: deps.workspaceDir,
@@ -122,7 +123,7 @@ export async function executeTransportCommand(
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
   authRef.permitId = auth.id;
   const syncInput =
-    !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
+    !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1" && input.sync.format === undefined
       ? { ...input, sync: { ...input.sync, format: "compact" as const } }
       : input;
   if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
@@ -141,7 +142,8 @@ export async function executeTransportCommand(
     };
   }
   if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
-    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive), opts: parsed.options, effectiveTty };
+    const sliceCell = parsed.options.sliceCell ?? (parsed.positional[0] !== undefined && parsed.positional[0].length > 0 ? parsed.positional[0] : undefined);
+    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, { ...parsed.options, sliceCell }, remoteArchive), opts: parsed.options, effectiveTty };
   }
   return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
 }
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -110,12 +110,17 @@ function renderTransportOutput(
     for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
       writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
     }
   }
-  if (!remoteMode && opts.out !== undefined && opts.out.length > 0) {
-    writeTextFileAdapter(opts.out, JSON.stringify(picked.data));
+  const hasOut = opts.out !== undefined && opts.out.length > 0;
+  if (hasOut) {
+    if (!remoteMode && opts.out !== undefined) {
+      const outJson = picked.syncFrame?.json ?? (picked.entities !== undefined ? JSON.stringify({ ...picked.data, items: picked.entities }) : JSON.stringify(picked.data));
+      writeTextFileAdapter(opts.out, outJson);
+    }
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
+  } else if (picked.verb === "status" && !opts.caps && !opts.attention && !opts.drift && !opts.quiet) {
+    assertTokenCageCore("status", utf8ByteLenCore(rendered));
   } else if (
     picked.verb === "status" &&
     (opts.caps || opts.attention) &&
```

Say `next` for **Part 4/4** (`@capcli/cli`: `rpc-client.wire.ts`, `lifecycle.wire.ts`, `init.wire.ts`, `channel.wire.ts`, `format.core.ts`).


### Part 4/4 — `@capcli/cli`

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -77,11 +77,11 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
     commands: buildTransportCommands(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
-        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
         const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
         const res = await invokeRpcControlVerb(
           endpoint,
           "blob_put",
-          { scope_key: scopeKey, b64: encodeBase64(readFileBytes(input.args["arg"])) },
+          { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), b64: encodeBase64(readFileBytes(input.args["arg"])) },
           token,
         );
         const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
@@ -112,18 +112,18 @@ async function resolveClientJsonArg(
   permitToken: string | undefined,
   workspaceDir: string,
-  scopeKey: string,
+  scopeKey: string | undefined,
 ): Promise<string> {
   const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
   const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
     const bytes = readWorktreeBlobSafe(blobPath, workspaceDir);
-    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64(bytes) }, permitToken);
+    const res = await invokeRpcControlVerb(endpoint, "blob_put", { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), b64: encodeBase64(bytes) }, permitToken);
     return isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
   });
   return canonicalizeJcs(resolved);
 }
 
 async function resolveTransportArgs(
   endpoint: string,
   permitToken: string | undefined,
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<Record<string, JcsValue>> {
   if (input.command !== "emit") return stripUndefinedArgs(input.args);
-  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
   const next = stripUndefinedArgs(input.args);
   if (typeof next["payload"] === "string")
     next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -12,6 +12,7 @@ import {
   readEnvMap,
   registerShutdownHook,
   resolveDaemonBindSocket,
   resolveSessionId,
+  resolveWorkspaceMirror,
   runUpDaemon,
 } from "@capcli/surface";
 import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
@@ -22,6 +23,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
   const store = openEngineStore(ctx.storePath);
   const env = assertEnvMatch(store, opts.env);
   const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
+  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
   const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
   const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
   const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
@@ -31,7 +33,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
         env,
         workspaceDir: ctx.workspaceDir,
         stateDir: ctx.stateDir,
-        mirrorUri: opts.mirror,
+        mirrorUri,
         webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
         rpcAddr: opts.rpcAddr,
         recovery: opts.recovery,
@@ -56,7 +58,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
     }
     return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
   } finally {
-    if (opts.mirror === undefined || opts.recovery) store.close();
+    if (mirrorUri === undefined || opts.recovery) store.close();
   }
 }
 
@@ -69,7 +71,8 @@ async function routeRemoteLifecycleVerb(
   if (parsed.verb === "init") return runInitVerb(ctx, opts, parsed.positional);
   if (parsed.verb === "down") {
     if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
-    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
+    const mirror = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
+    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: mirror ?? null }, permitToken);
     return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
   }
   if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -12,6 +12,7 @@ import {
   materializeEmbeddedSdk,
   newTraceId,
   readOptionalTextFile,
+  resolveWorkspaceMirror,
   writeTextFile,
 } from "@capcli/surface";
 import { invokeRpcControlVerb } from "./rpc-client.wire";
@@ -24,6 +25,9 @@ import {
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
 
+const STARTER_CONTRACTS_DTS =
+  "export interface CellMessages {}\nexport interface TopicMessages {}\nexport interface IoOperations {}\nexport interface Views {}\n";
+
 async function runInitResourceVerb(
   workspaceDir: string,
   resourceId: string,
@@ -70,13 +74,17 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
   if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
   }
   const instanceId = newTraceId();
-  writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
-  writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
+  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
+  writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
+  writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, mirrorUri));
   writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
   writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
   materializeEmbeddedSdk(`${stateDir}/public`);
-  if (stateDir !== `${workspaceDir}/.capcli`) materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
+  writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+  if (stateDir !== `${workspaceDir}/.capcli`) {
+    materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
+    writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+  }
   const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
   writeTextFile(`${stateDir}/private/instance.json`, instanceConfigJson);
   if (options.seed) {
@@ -87,7 +95,7 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
   const store = openEngineStore(ctx.storePath);
   try {
     initRuntimeMeta(store, instanceId, instanceConfigJson);
-    if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, instanceId);
+    if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
     const granted = grantPermit(store, {
       root_id: "root",
       principal: "human",
@@ -95,6 +103,16 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
       scope_key: "*",
       rights: ["*"],
       turn_budget: 1_000_000,
     });
+    const agentGranted = grantPermit(store, {
+      root_id: granted.permit_id,
+      principal: "agent",
+      taint: "clean",
+      scope_key: "*",
+      rights: ["view:*"],
+      turn_budget: 1_000,
+    });
+    writeTextFile(`${stateDir}/private/keys/root.key`, granted.token);
+    writeTextFile(`${stateDir}/private/keys/agent.key`, agentGranted.token);
     return {
       verb: "init",
       stateModified: true,
@@ -126,7 +144,9 @@ async function routeInitSubVerb(
 ): Promise<VerbResult | undefined> {
   const workspaceDir = ctx.workspaceDir;
   if (positional[0] === "scaffold" && options.fromCorr === undefined) {
-    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), positional[2] ?? "draft");
+    const hasKindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
+    const name = hasKindPos ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
+    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
   }
   if (options.openapi !== undefined) {
     return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -13,6 +13,7 @@ import {
   readEnvMap,
   readEnvVar,
   readHostUid,
+  readOptionalTextFile,
   resolveEffectiveTty,
   resolveSessionId,
   resolveStateDir,
@@ -39,6 +40,15 @@ export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions)
 const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
 const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));
 
+function readOptionalRootKey(stateDir: string): string | undefined {
+  try {
+    const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
+    return raw !== undefined && raw.length > 0 ? raw : undefined;
+  } catch {
+    return undefined;
+  }
+}
+
 async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
   const parsed = buildParsedCommandFromTransport(shell.verb, {
     command: shell.verb,
@@ -122,15 +132,16 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
       return EXIT_CODES.OK;
     }
     const env = readEnvMap();
-    const permitToken = shell.permitToken ?? readEnvVar("CAPCLI_PERMIT");
+    const permitToken = shell.permitToken ?? readEnvVar("CAPCLI_PERMIT") ?? readOptionalRootKey(ctx.stateDir);
     const sessionId = resolveSessionId(
       shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
       env,
     );
-    const effectiveHeaders =
-      sessionId !== undefined && shell.headers["x-capcli-session"] === undefined
-        ? { ...shell.headers, "x-capcli-session": sessionId }
-        : shell.headers;
     const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
+    const effectiveHeaders: Readonly<Record<string, string>> = {
+      ...shell.headers,
+      "x-capcli-tty": effectiveTty ? "1" : "0",
+      ...(sessionId !== undefined && shell.headers["x-capcli-session"] === undefined ? { "x-capcli-session": sessionId } : {}),
+    };
     return await dispatchNonLifecycleCli(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
   } catch (error) {
     return handleCliFailure(error);
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -4,11 +4,13 @@ import type {
   DriftEntry,
   FixtureDryRunResult,
   InspectCellResult,
   InspectCorrResult,
+  InspectHandleEntry,
   InspectResourceResult,
   InspectSessionResult,
   InspectTurnResult,
   SurfacePresentation,
   VerbResult,
+  VerifyPresentation,
 } from "@capcli/surface";
 
 function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
@@ -62,25 +64,28 @@ export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number)
   return out.join("\n");
 }
 
+function formatInspectHandleLine(h: InspectHandleEntry, transitionsApplicable: boolean, w: (s: string) => number): string {
+  const tr = transitionsApplicable ? h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none" : "-";
+  const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
+  const cleanTag = h.require_clean ? "" : " [taint any]";
+  return line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w);
+}
+
 export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number): string {
   const out: string[] = [
     line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
     line(
       `${cell.concurrency}, ${cell.lifecycle}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
       w,
     ),
   ];
   if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
-  else {
-    out.push(line("handles:  declared / observed", w));
-    for (const h of cell.handles) {
-      const tr = h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none";
-      const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
-      const cleanTag = h.require_clean ? "" : " [taint any]";
-      out.push(line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w));
-    }
-  }
+  out.push(line("handles:  declared / observed", w));
+  for (const h of cell.handles) out.push(formatInspectHandleLine(h, cell.transitions_applicable, w));
   if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
   if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
   out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
@@ -94,7 +99,11 @@ export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) =>
   return [
     line(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
     line(`signal:  ${turn.target}  (${turn.signal_id})`, w),
     line(`permit:  ${turn.permit_id}  scope=${turn.scope_key}  budget_spent=${turn.budget_spent}`, w),
+    ...(turn.required_right !== undefined ? [line(`  required: ${turn.required_right}`, w)] : []),
+    ...(turn.held_rights !== undefined ? [line(`  held:     ${turn.held_rights.length > 0 ? turn.held_rights.join(",") : "—"}`, w)] : []),
     ...(turn.pre_state_json !== null ? [line(`pre_state: ${turn.pre_state_json}`, w)] : []),
+    ...(turn.state_diff_json !== null ? [line(`state_diff: ${turn.state_diff_json}`, w)] : []),
     line(`remedy:  ${turn.remedy}`, w),
     line(`> next: ${turn.next_command}`, w),
   ].join("\n");
@@ -134,7 +143,7 @@ export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) =>
   ].join("\n");
 }
 
-export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number): string {
+export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number, nextCommand = "capcli status --caps"): string {
   const out = [
     line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
     line(`effects: [${res.effects.map((e) => e.kind).join(", ")}]`, w),
@@ -149,11 +158,23 @@ export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult,
   }
   if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
   out.push(line("state_modified: false", w));
-  out.push(line("> next: capcli status --caps", w));
+  out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
-function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number): string {
+export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number, nextCommand = "capcli apply"): string {
+  const out = [line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w)];
+  for (const [idx, st] of v.stages.entries()) {
+    const branch = idx === v.stages.length - 1 ? "└─" : "├─";
+    out.push(line(`${branch} ${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`, w));
+  }
+  if (v.inferred_rights !== undefined) out.push(line(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
+  out.push(line(`> next: ${nextCommand}`, w));
+  return out.join("\n");
+}
+
+function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number, nextCommand: string): string {
   switch (p.kind) {
     case "caps":
       return formatCapsResultCore(p.value, w);
@@ -168,11 +189,13 @@ function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number
     case "inspect_resource":
       return formatInspectResourceCore(p.value, w);
     case "dry_run":
-      return formatDryRunCore(p.value, w);
+      return formatDryRunCore(p.value, w, nextCommand);
+    case "verify":
+      return formatVerifyCore(p.value, w, nextCommand);
   }
 }
 
 export function formatSurfaceResultCore(result: VerbResult, isTty: boolean, w: (s: string) => number): string {
-  return result.presentation !== undefined ? formatPresentationCore(result.presentation, w) : formatControlResultCore(result, isTty, w);
+  return result.presentation !== undefined ? formatPresentationCore(result.presentation, w, result.nextCommand) : formatControlResultCore(result, isTty, w);
 }
```

All 4 parts complete (`4/4`).
