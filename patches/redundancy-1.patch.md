4 parts total (`1/4` through `4/4`):
- **Part 1/4**: `@capcli/protocol` & `@capcli/engine` (canonical target/right/intent/registry parsing, gate ordering, dry-run split, zero `unknown` in wire)
- **Part 2/4**: `@capcli/governance` & `@capcli/cli` types/projections (`surface.types`, `projection.types`, `default-views.core`, split `caps-projection.core` / `inspect-projection.core`)
- **Part 3/4**: `@capcli/cli` core & adapters (`format.core`, `flags.core`, `dyffr.core`, `dyffr-options.core`, `sync-cache.core`, `sqlite.adapter`)
- **Part 4/4**: `@capcli/cli` wire layer (`sync-cache.wire`, `dyffr-sync.wire`, `dyffr.wire`, `rpc.wire`, `daemon.wire`, `channel.wire`, `actions.wire`, `archive.wire`, `permit-data.wire`, `registry-projection.wire`, `surface-verify.wire`, `verbs.wire`)

---
### Part 1/4: `@capcli/protocol` & `@capcli/engine`

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -162,3 +162,12 @@
 export interface UpcastOutputEnvelope {
   readonly value: JcsValue;
 }
+
+export interface ParsedSignalTarget {
+  readonly kind: "cell" | "io" | "topic";
+  readonly cellId: string;
+  readonly partitionKey?: string | undefined;
+  readonly msgName: string;
+  readonly resourceId?: string | undefined;
+  readonly op?: string | undefined;
+}
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,5 +1,5 @@
 import type { SystemBlobConfig, SystemLimits } from "./system.types";
-import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, SourceSpan } from "./wire.types";
+import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, ParsedSignalTarget, SourceSpan } from "./wire.types";
 
 export class CapcliDomainError extends Error {
   public override readonly name: string;
@@ -155,3 +155,44 @@
   allowed_mime: ["application/pdf", "application/json"],
   strict_blob_isolation: true,
 };
+
+export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
+  const colon = cellRef.indexOf(":");
+  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
+  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
+  if (cellId.length === 0 || (colon !== -1 && (partitionKey?.length ?? 0) === 0)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${cellRef}`);
+  }
+  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
+}
+
+export function parseSignalTarget(target: string): ParsedSignalTarget {
+  if (target.startsWith("io.")) {
+    const parts = target.split(".");
+    const resourceId = parts[1] ?? "";
+    const op = parts[2] ?? "";
+    if (parts.length !== 3 || resourceId.length === 0 || op.length === 0) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${target}`);
+    }
+    return { kind: "io", cellId: "", msgName: op, resourceId, op };
+  }
+  if (target.startsWith("topic.")) {
+    if (target.length <= 6) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${target}`);
+    return { kind: "topic", cellId: "", msgName: target.slice(6) };
+  }
+  const dot = target.lastIndexOf(".");
+  if (dot <= 0 || dot === target.length - 1) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${target}`);
+  const ref = parseCellRef(target.slice(0, dot));
+  return { kind: "cell", ...ref, msgName: target.slice(dot + 1) };
+}
+
+export function parseTargetPrefix(target: string): ParsedSignalTarget {
+  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
+  const dot = target.lastIndexOf(".");
+  if (dot > 0 && dot < target.length - 1) return parseSignalTarget(target);
+  return { kind: "cell", ...parseCellRef(target), msgName: "" };
+}
+
+export function extractPartitionBy(concurrency: string): string | null {
+  return /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(concurrency)?.[1] ?? null;
+}
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -40,6 +40,10 @@
   UnimplementedError,
   createCapcliError,
   createDiagnostic,
+  extractPartitionBy,
+  parseCellRef,
+  parseSignalTarget,
+  parseTargetPrefix,
 } from "./constants.wire";
 export type {
   ApplyDecisionOutcome,
@@ -163,6 +167,7 @@
   JcsPrimitive,
   JcsValue,
   JournalOutcome,
+  ParsedSignalTarget,
   Principal,
   SignalPrecondition,
   SignalPriority,
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -1,5 +1,5 @@
 import { existsSync, readFileSync, statSync } from "node:fs";
-import { type IsolationLevel, UnimplementedError, type VaultRef } from "@capcli/protocol";
+import { CapcliDomainError, type Culprit, type DiagnosticCode, type IsolationLevel, UnimplementedError, type VaultRef } from "@capcli/protocol";
 
 export function nowMsAdapter(): number {
   return Date.now();
@@ -78,3 +78,19 @@
   }
   return "cooperative";
 }
+
+export function extractFaultInfoAdapter(err: unknown): {
+  readonly code: DiagnosticCode;
+  readonly culprit: Culprit;
+  readonly reason: string;
+  readonly domainError: CapcliDomainError | null;
+} {
+  if (err instanceof CapcliDomainError) {
+    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
+  }
+  return {
+    code: "E_WORKER_CRASH",
+    culprit: "cell",
+    reason: err instanceof Error ? err.message : String(err),
+    domainError: null,
+  };
+}
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,17 +1,33 @@
 import {
   type AuthenticatedPermit,
+  FROZEN_LIMITS,
   type JcsObject,
   type PermitAuthContext,
   type PermitGrantInput,
   type PermitGrantResult,
+  type Principal,
+  type RegistryJson,
+  type RuntimeEnv,
   type Taint,
   UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
 import type { CellRow, PermitRow } from "./store.types";
 
-export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
-  throw new UnimplementedError("permit.matchRight");
+export function matchPermitRightCore(grantedRights: readonly string[], requiredRight: string): boolean {
+  for (const granted of grantedRights) {
+    if (granted === "*" || granted === requiredRight) return true;
+    if (granted.endsWith(".*") && requiredRight.startsWith(granted.slice(0, -1))) return true;
+  }
+  return false;
+}
+
+export function assertAgentIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
+  if (principal !== "agent") return;
+  if (env === "dev" || (env !== "prod" && !requireInNonDev)) return;
+  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `agent operation requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
+  }
 }
 
 export function narrowScopeKeyCore(_permitScope: string, _requestedScope?: string): string {
@@ -56,7 +72,7 @@
 export function findMatchingApprovalGateCore(
   _cells: readonly CellRow[],
   _gateId: string,
-  _parsedRegistry: JcsObject | null,
+  _registry: RegistryJson | null,
   _note?: string,
 ): {
   readonly target: string;
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -4,11 +4,14 @@
   JcsObject,
   MirrorConfig,
   MirrorLease,
   PermitAuthContext,
   PermitGrantInput,
   PermitGrantResult,
   PermitSummary,
+  Principal,
+  RegistryJson,
+  RuntimeEnv,
   VaultRef,
 } from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
 import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, writeVaultSecretAdapter } from "./fs-vault.adapter";
 import { refreshMirrorHeartbeat } from "./mirror.wire";
 import {
   assertActivePermitCore,
+  assertAgentIntentCore,
   buildNewPermitRecordCore,
   findMatchingApprovalGateCore,
   matchPermitRightCore,
@@ -57,6 +60,10 @@
   return matchPermitRightCore(grantedRights, requiredRight);
 }
 
+export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
+  assertAgentIntentCore(principal, env, intent, requireInNonDev);
+}
+
 export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
   return resolveVaultSecretsAdapter(vaultRefs, stateDir);
 }
@@ -69,7 +76,7 @@
   store: EngineStoreHandle,
   scopeKey: string,
   gateId: string,
-  parsedRegistry: JcsObject | null,
+  registry: RegistryJson | null,
   note?: string,
 ): {
   readonly target: string;
@@ -78,5 +85,5 @@
   readonly scopeKey: string;
   readonly requireRight: string;
 } | null {
-  return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, parsedRegistry, note);
+  return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, registry, note);
 }
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,4 +1,4 @@
-import { type InstanceConfig, type RuntimeEnv, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { type InstanceConfig, type RegistryJson, type RuntimeEnv, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function assertSafeDbPathCore(_dbPath: string): string {
   throw new UnimplementedError("store.open");
@@ -43,8 +43,8 @@
   throw new UnimplementedError("store.buildCellIndexDdl");
 }
 
-export function parseCellTargetCore(_cellTarget: string): { readonly cellType: string; readonly partitionKey: string } {
-  throw new UnimplementedError("store.parseCellTarget");
+export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
+  throw new UnimplementedError("store.parseRegistryJson");
 }
 
 export function deriveStateDirFromDbPathCore(_dbPath: string): string {
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -4,6 +4,8 @@
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type InstanceConfig,
   type IsolationLevel,
+  type RegistryJson,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
+  parseCellRef,
 } from "@capcli/protocol";
 import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
 import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter, nowMsAdapter } from "./fs-vault.adapter";
@@ -26,7 +28,7 @@
   buildCellIndexDdlCore,
   buildCoreSchemaDdlCore,
   buildJournalIndexDdlCore,
-  parseCellTargetCore,
+  parseRegistryJsonCore,
   parseRuntimeInstanceConfigCore,
 } from "./store.core";
 
@@ -47,8 +49,17 @@
   scopeKey: string,
   cellTarget: string,
   dropPoison: boolean,
 ): CellRepairResult {
-  const parsed = parseCellTargetCore(cellTarget);
-  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellType, parsed.partitionKey, dropPoison);
+  const parsed = parseCellRef(cellTarget);
+  if (parsed.partitionKey === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
+  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellId, parsed.partitionKey, dropPoison);
+}
+
+export function parseRegistryJson(rawJson: string): RegistryJson {
+  return parseRegistryJsonCore(rawJson);
+}
+
+export function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
+  const { bundle } = readActiveBundle(store);
+  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
 }
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -2,8 +2,8 @@
   type CellMode,
   type Culprit,
   type DiagnosticCode,
   type Effect,
-  type JcsObject,
   type JcsValue,
+  type RegistryJson,
   type RuntimeEnv,
   type SchemaNode,
   type SystemLimits,
@@ -40,14 +40,14 @@
 export function buildAdmissionContextCore(
   _instanceEnv: RuntimeEnv,
   _target: string,
   _payload: JcsValue,
-  _parsedRegistry: JcsObject | null,
+  _registry: RegistryJson | null,
   _raw: RawAdmissionRows,
 ): AdmissionContext {
   throw new UnimplementedError("dispatch.buildAdmissionContext");
 }
 
 export function buildClaimedTurnContextCore(
   _signal: SignalRow,
-  _parsedRegistry: JcsObject | null,
+  _registry: RegistryJson | null,
   _raw: RawTurnRows,
   _limits: SystemLimits,
 ): ClaimedTurnContext {
@@ -122,12 +122,12 @@
   throw new UnimplementedError("dispatch.buildDeniedJournal");
 }
 
-export function buildFenceViewDefCore(_viewId: string, _sql: string, _parsedRegistry: JcsObject | null): ViewDefinition {
+export function buildFenceViewDefCore(_viewId: string, _sql: string, _registry: RegistryJson | null): ViewDefinition {
   throw new UnimplementedError("dispatch.buildFenceViewDef");
 }
 
 export function resolveDryRunMessageMetaCore(
-  _parsedRegistry: JcsObject | null,
+  _registry: RegistryJson | null,
   _target: string,
 ): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
   throw new UnimplementedError("dispatch.resolveDryRunMessageMeta");
@@ -143,7 +143,7 @@
 
 export function buildDryRunTurnContextCore(
   _signal: SignalRow,
-  _parsedRegistry: JcsObject | null,
+  _registry: RegistryJson | null,
   _raw: RawTurnRows,
   _preStateOverride: JcsValue | null | undefined,
   _limits: SystemLimits,
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -2,38 +2,30 @@
   type AdmissionEmitInput,
   type AdmissionEmitResult,
   CapcliDomainError,
+  type Culprit,
   DEFAULT_SYSTEM_LIMITS,
+  type DiagnosticCode,
   type DispatchCycleResult,
   type Effect,
   type EngineStoreHandle,
   FROZEN_LIMITS,
-  type JcsObject,
-  type SimulateTurnInput,
-  type SimulateTurnResult,
+  type JcsValue,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
   type WaitStatus,
   createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
-import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
+import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid, parseJcs } from "@capcli/sdk";
 import {
   assertAdmissionQueueSpaceCore,
   assertAdmissionTurnCeilingCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
   buildAdmissionContextCore,
   buildClaimedTurnContextCore,
   buildDeniedJournalCore,
-  buildDryRunTurnContextCore,
   buildFenceViewDefCore,
-  buildSyntheticDryRunSignalCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
   deriveRequiredRightCore,
-  evaluateDryRunWouldDenyCore,
   extractEffectOutputChecksCore,
   extractMutatedStatusCore,
   planTurnCommitCore,
   planTurnFaultCore,
-  resolveDryRunMessageMetaCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
 import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
 import {
+  extractFaultInfoAdapter,
   newEngineUuidAdapter,
   nowMsAdapter,
   readFreeDiskPctAdapter,
   readOptionalEngineTextAdapter,
   resolveVaultSecretsAdapter,
   utf8ByteLengthAdapter,
 } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
 import {
   cancelSignalAdapter,
   claimNextSignalsAdapter,
   commitTurnFaultPlanAdapter,
   commitTurnPlanAdapter,
   insertAdmittedSignalAdapter,
   insertDeniedJournalAdapter,
   preDebitPermitBudgetAdapter,
   readAdmissionRowsAdapter,
   readJournalByCorrAdapter,
   readTurnRowsAdapter,
   readWaitSignalStatusAdapter,
   reclaimExpiredLeasesAdapter,
   replayDlqSignalAdapter,
   stageIoProbeOutboxAdapter,
 } from "./sqlite-ops.adapter";
-import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore, parseCellTargetCore } from "./store.core";
+import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore } from "./store.core";
 import type { JournalRow, SignalRow } from "./store.types";
-import { readActiveBundle, readInstanceConfig } from "./store.wire";
+import { readActiveRegistry, readInstanceConfig } from "./store.wire";
 import { executeViewQuery } from "./view.wire";
-import { runColdCellWorker, runColdCellWorkerSync, upcastFixtureInput } from "./worker.wire";
+import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
 
 type PreparedTurn =
   | { readonly kind: "staged"; readonly result: DispatchCycleResult }
@@ -43,43 +35,34 @@
       readonly vaultLiterals: readonly string[];
     };
 
-function readParsedRegistry(store: EngineStoreHandle): JcsObject | null {
-  const raw = readActiveBundle(store).bundle?.registry_json;
-  if (raw === undefined) return null;
-  const parsed = parseJcs(raw);
-  return isJcsObject(parsed) ? parsed : null;
+function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayload: JcsValue): AdmissionEmitResult {
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+  const parsed = parseSignalTarget(input.target);
+  const rawAdm = readAdmissionRowsAdapter(store, parsed.cellId, parsed.partitionKey ?? "", input.scopeKey, input.permitId, input.corrId);
+  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readActiveRegistry(store), rawAdm);
+  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
+  if (!canSatisfyTaintCore(input.taint, requireClean)) {
+    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
+  }
+  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
+  }
+  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
+  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
+  assertAdmissionQueueSpaceCore(adm.queueFull);
+  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
+  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
+  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
+  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
+  return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
 }
 
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
   const auditPayload = redactSecretsCore(input.payload, input.schema);
   try {
-    assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-    const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
-    if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
-    const parsedTarget =
-      input.target.startsWith("io.") || input.target.startsWith("topic.")
-        ? { cellType: "", partitionKey: "" }
-        : parseCellTargetCore(input.target);
-    const rawAdm = readAdmissionRowsAdapter(
-      store,
-      parsedTarget.cellType,
-      parsedTarget.partitionKey,
-      input.scopeKey,
-      input.permitId,
-      input.corrId,
-    );
-    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readParsedRegistry(store), rawAdm);
-    const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
-    if (!canSatisfyTaintCore(input.taint, requireClean)) {
-      throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
-    }
-    narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
-    if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
-    }
-    assertAdmissionQueueSpaceCore(adm.queueFull);
-    assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
-    evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
-    const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
-    assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
-    const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
-    return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
+    return admitSignalInner(store, input, auditPayload);
   } catch (err) {
     if (err instanceof CapcliDomainError) {
       const denied = buildDeniedJournalCore(
@@ -105,7 +88,7 @@
   }
 }
 
-function executeTurnPrefetches(
+export function executeTurnPrefetches(
   store: EngineStoreHandle,
   scopeKey: string,
   prefetchDefs: readonly ClaimedPrefetchRequest[],
@@ -126,18 +109,11 @@
   return out;
 }
 
-function prepareTurnExecution(
-  store: EngineStoreHandle,
-  bundleDir: string,
-  sig: SignalRow,
-  turnStart: number,
-  limits: SystemLimits,
-  onDebit: () => void,
-): PreparedTurn {
-  const parsedRegistry = readParsedRegistry(store);
-  const turnCtx = buildClaimedTurnContextCore(sig, parsedRegistry, readTurnRowsAdapter(store, sig), limits);
+function prepareTurnExecution(store: EngineStoreHandle, bundleDir: string, sig: SignalRow, turnStart: number, limits: SystemLimits): PreparedTurn {
+  const registry = readActiveRegistry(store);
+  const turnCtx = buildClaimedTurnContextCore(sig, registry, readTurnRowsAdapter(store, sig), limits);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
   assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
   assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
   if (!sig.target.startsWith("io.")) {
     let fenceSha = "";
     if (turnCtx.fence !== null) {
       const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${turnCtx.fence.view_id}.sql`) ?? "";
-      const fenceDef = buildFenceViewDefCore(turnCtx.fence.view_id, viewSql, parsedRegistry);
+      const fenceDef = buildFenceViewDefCore(turnCtx.fence.view_id, viewSql, registry);
       fenceSha = executeViewQuery(store, fenceDef, {
         scopeKey: sig.scope_key,
         params: turnCtx.fence.params,
@@ -148,14 +124,13 @@
     evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
-  onDebit();
   if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
   const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
   const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
   return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
 }
 
-function validateTurnOutputEffects(
+export function validateTurnOutputEffects(
   turnCtx: ClaimedTurnContext,
   output: TurnOutputEnvelope,
   vaultLiterals: readonly string[],
@@ -197,31 +172,41 @@
   return committed;
 }
 
-function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, err: unknown, turnStart: number): DispatchCycleResult {
+function recordTurnFailure(
+  store: EngineStoreHandle,
+  sig: SignalRow,
+  fault: { readonly code: DiagnosticCode; readonly culprit: Culprit; readonly reason: string; readonly domainError: CapcliDomainError | null },
+  turnStart: number,
+): DispatchCycleResult {
   const now = nowMsAdapter();
-  const code = err instanceof CapcliDomainError ? err.diagnostic.code : "E_WORKER_CRASH";
-  const culprit = err instanceof CapcliDomainError ? err.diagnostic.culprit : "cell";
-  let reason = err instanceof Error ? err.message : String(err);
-  if (err instanceof CapcliDomainError) reason = err.diagnostic.remedy;
-  const plan = planTurnFaultCore(sig, code, culprit, reason, now, now - turnStart);
+  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart);
   const res = commitTurnFaultPlanAdapter(store, plan);
-  if (plan.pauseEngineDispatch) throw err;
+  if (plan.pauseEngineDispatch) {
+    throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
+  }
   return res;
 }
 
+function claimDispatchBatch(store: EngineStoreHandle, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
+  reclaimExpiredLeasesAdapter(store, tickNow);
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
+  return claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize);
+}
+
 async function executeSingleTurn(
   store: EngineStoreHandle,
   bundleDir: string,
   sig: SignalRow,
   turnStart: number,
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
   try {
-    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => undefined);
+    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits);
     if (prep.kind === "staged") return prep.result;
     const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
     return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
   } catch (err) {
-    return recordTurnFailure(store, sig, err, turnStart);
+    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err), turnStart);
   }
 }
 
@@ -232,12 +217,8 @@
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<DispatchCycleResult> {
   const tickNow = nowMs ?? nowMsAdapter();
-  reclaimExpiredLeasesAdapter(store, tickNow);
-  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const batchSize = computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
-  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize);
+  const claimed = claimDispatchBatch(store, tickNow, limits);
   const cycles = await Promise.all(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
   return cycles.reduce((acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }), {
     claimed: claimed.length,
@@ -252,15 +233,12 @@
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): DispatchCycleResult {
   const tickNow = nowMs ?? nowMsAdapter();
-  reclaimExpiredLeasesAdapter(store, tickNow);
-  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), 1);
+  const claimed = claimDispatchBatch(store, tickNow, limits, 1);
   let committed = 0;
   let failed = 0;
   for (const sig of claimed) {
     try {
-      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => undefined);
+      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits);
       const cycle =
         prep.kind === "staged"
           ? prep.result
@@ -276,84 +254,13 @@
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
-      const fault = recordTurnFailure(store, sig, err, tickNow);
+      const fault = recordTurnFailure(store, sig, extractFaultInfoAdapter(err), tickNow);
       committed += fault.committed;
       failed += fault.failed;
     }
   }
   return { claimed: claimed.length, committed, failed };
 }
-
-export async function simulateTurn(
-  store: EngineStoreHandle,
-  bundleDir: string,
-  input: SimulateTurnInput,
-  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
-): Promise<SimulateTurnResult> {
-  const now = input.tsOverride ?? nowMsAdapter();
-  const parsedRegistry = readParsedRegistry(store);
-  if (input.target.startsWith("io.")) {
-    const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
-    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, parsedRegistry, rawAdm);
-    const wouldDeny =
-      matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget)) && canSatisfyTaintCore(input.taint, true)
-        ? []
-        : (["E_CONTRACT_VIOLATION"] as const);
-    const [, resourceId = "", op = ""] = input.target.split(".");
-    const effects: readonly Effect[] = [{ kind: "Io", resource_id: resourceId, op, request: input.payload, reply_to: "" }];
-    return {
-      pre_state: null,
-      pre_state_source: "live",
-      pre_status: null,
-      next_status: null,
-      effects,
-      logs: [],
-      would_deny: wouldDeny,
-      state_modified: false,
-    };
-  }
-  const meta = resolveDryRunMessageMetaCore(parsedRegistry, input.target);
-  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
-  const parsedTarget = parseCellTargetCore(syntheticSig.target);
-  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellType, parsedTarget.partitionKey, input.scopeKey, input.permitId);
-  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, parsedRegistry, rawAdm);
-  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
-  const turnCtx = buildDryRunTurnContextCore(syntheticSig, parsedRegistry, rawTurn, input.preStateOverride, limits);
-  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
-  const upcasted = await upcastFixtureInput(
-    bundleDir,
-    input.sourceSchemaVer ?? meta.cellSchemaVer,
-    meta.cellSchemaVer,
-    meta.msgName,
-    rawPreState,
-    input.payload,
-    limits.timeout_ms,
-  );
-  const schemaErrors = validateSchemaNodeCore(meta.schema, upcasted.payload);
-  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
-  const prefetched =
-    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
-  let fenceMatch = true;
-  if (input.viewFence !== undefined) {
-    const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
-    const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, parsedRegistry);
-    const actualSha = executeViewQuery(store, fenceDef, {
-      scopeKey: input.scopeKey,
-      params: input.viewFence.params,
-      afterKey: input.viewFence.window?.after_key,
-      cutKey: input.viewFence.window?.cut_key,
-    }).result_sha256;
-    fenceMatch = actualSha === input.viewFence.expected_result_sha256;
-  }
-  const wouldDeny = evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceMatch, now);
-  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
-  const turnInput: TurnInputEnvelope = {
-    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
-    state: upcasted.state,
-    payload: upcasted.payload,
-  };
-  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
-  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
-  const preStateSource = input.preStateOverride !== undefined ? (input.preStateSource ?? "override") : "live";
-  return {
-    pre_state: upcasted.state,
-    pre_state_source: preStateSource,
-    pre_status: turnCtx.preStateStatus,
-    next_status: nextStatus,
-    effects: output.effects,
-    logs: output.logs,
-    would_deny: wouldDeny,
-    state_modified: false,
-  };
-}
 
 export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs?: number): number {
--- /dev/null
+++ b/packages/engine/src/dry-run.wire.ts
@@ -0,0 +1,113 @@
+import {
+  DEFAULT_SYSTEM_LIMITS,
+  type DiagnosticCode,
+  type EngineStoreHandle,
+  type RegistryJson,
+  type SimulateTurnInput,
+  type SimulateTurnResult,
+  type SystemLimits,
+  type TurnInputEnvelope,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
+import {
+  buildAdmissionContextCore,
+  buildDryRunTurnContextCore,
+  buildFenceViewDefCore,
+  buildSyntheticDryRunSignalCore,
+  buildTurnInputCore,
+  deriveRequiredRightCore,
+  evaluateDryRunWouldDenyCore,
+  resolveDryRunMessageMetaCore,
+} from "./dispatch.core";
+import { executeTurnPrefetches, validateTurnOutputEffects } from "./dispatch.wire";
+import { nowMsAdapter, readOptionalEngineTextAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { validateSchemaNodeCore } from "./json-schema.core";
+import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
+import { readAdmissionRowsAdapter, readTurnRowsAdapter } from "./sqlite-ops.adapter";
+import { deriveStateDirFromDbPathCore } from "./store.core";
+import { readActiveRegistry, readInstanceConfig } from "./store.wire";
+import { executeViewQuery } from "./view.wire";
+import { runColdCellWorker, upcastFixtureInput } from "./worker.wire";
+
+function simulateIoDryRun(
+  store: EngineStoreHandle,
+  input: SimulateTurnInput,
+  registry: RegistryJson | null,
+  now: number,
+): SimulateTurnResult {
+  const config = readInstanceConfig(store);
+  const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
+  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
+  const wouldDeny: DiagnosticCode[] = [];
+  if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
+  if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_CONTRACT_VIOLATION");
+  if (rawAdm.permit === null || rawAdm.permit.revoked_at !== null || (rawAdm.permit.expires_at !== null && rawAdm.permit.expires_at <= now)) {
+    wouldDeny.push(rawAdm.permit !== null && rawAdm.permit.revoked_at !== null ? "E_PERMIT_REVOKED" : "E_PERMIT_INVALID");
+  } else if (rawAdm.permit.paused_until !== null && rawAdm.permit.paused_until > now) {
+    wouldDeny.push("E_THRASH_COOLDOWN");
+  } else if (rawAdm.permit.turn_budget <= 0) {
+    wouldDeny.push("E_BUDGET_EXHAUSTED");
+  }
+  const parsed = parseSignalTarget(input.target);
+  return {
+    pre_state: null,
+    pre_state_source: "live",
+    pre_status: null,
+    next_status: null,
+    effects: [{ kind: "Io", resource_id: parsed.resourceId ?? "", op: parsed.op ?? "", request: input.payload, reply_to: "" }],
+    logs: [],
+    would_deny: wouldDeny,
+    state_modified: false,
+  };
+}
+
+function checkDryRunFence(store: EngineStoreHandle, bundleDir: string, input: SimulateTurnInput, registry: RegistryJson | null): boolean {
+  if (input.viewFence === undefined) return true;
+  const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
+  const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, registry);
+  const actualSha = executeViewQuery(store, fenceDef, {
+    scopeKey: input.scopeKey,
+    params: input.viewFence.params,
+    afterKey: input.viewFence.window?.after_key,
+    cutKey: input.viewFence.window?.cut_key,
+  }).result_sha256;
+  return actualSha === input.viewFence.expected_result_sha256;
+}
+
+export async function simulateTurn(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  input: SimulateTurnInput,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+): Promise<SimulateTurnResult> {
+  const now = input.tsOverride ?? nowMsAdapter();
+  const registry = readActiveRegistry(store);
+  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now);
+  const meta = resolveDryRunMessageMetaCore(registry, input.target);
+  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
+  const parsedTarget = parseSignalTarget(syntheticSig.target);
+  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellId, parsedTarget.partitionKey ?? "", input.scopeKey, input.permitId);
+  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, registry, rawAdm);
+  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
+  const turnCtx = buildDryRunTurnContextCore(syntheticSig, registry, rawTurn, input.preStateOverride, limits);
+  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
+  const upcasted = await upcastFixtureInput(bundleDir, input.sourceSchemaVer ?? meta.cellSchemaVer, meta.cellSchemaVer, meta.msgName, rawPreState, input.payload, limits.timeout_ms);
+  const schemaInvalid = validateSchemaNodeCore(meta.schema, upcasted.payload).length > 0;
+  const prefetched = input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
+  const wouldDenyBase = evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, checkDryRunFence(store, bundleDir, input, registry), now);
+  const wouldDeny = schemaInvalid && !wouldDenyBase.includes("E_CONTRACT_VIOLATION") ? [...wouldDenyBase, "E_CONTRACT_VIOLATION" as const] : wouldDenyBase;
+  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
+  const turnInput: TurnInputEnvelope = { ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched), state: upcasted.state, payload: upcasted.payload };
+  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
+  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
+  return {
+    pre_state: upcasted.state,
+    pre_state_source: input.preStateOverride !== undefined ? (input.preStateSource ?? "override") : "live",
+    pre_status: turnCtx.preStateStatus,
+    next_status: nextStatus,
+    effects: output.effects,
+    logs: output.logs,
+    would_deny: wouldDeny,
+    state_modified: false,
+  };
+}
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -18,10 +18,10 @@
   replayDlqSignal,
   runDispatchBatchSync,
   runDispatchTick,
-  simulateTurn,
   waitCorrSettled,
 } from "./dispatch.wire";
+export { simulateTurn } from "./dry-run.wire";
 export type { CellStateUpgrade, SignalPayloadUpgrade } from "./driver.types";
 export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
 export {
@@ -33,6 +33,7 @@
   shipWalChunks,
 } from "./mirror.wire";
 export {
+  assertAgentIntent,
   authenticatePermit,
   authorizeRight,
   findApprovalGate,
@@ -57,9 +58,11 @@
   initRuntimeMeta,
   openEngineStore,
   readActiveBundle,
+  readActiveRegistry,
   readAppliedBundle,
   readAttentionSnapshot,
   readInstanceConfig,
+  parseRegistryJson,
   readPendingUpcastCells,
   readPendingUpcastSignals,
   readRuntimeMeta,
```

Ready for **Part 2/4** when you say go (or I can verify Part 2/4 immediately on your cue).


### Part 2/4: `@capcli/governance` & `@capcli/cli` Types / Projections

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -60,10 +60,6 @@
   throw new UnimplementedError("governance.detectDuplicates");
 }
 
-export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
-  throw new UnimplementedError("governance.parseRegistryJson");
-}
-
 export function checkSliceBoundaryCore(_filePaths: readonly string[], _sliceCell?: string): readonly Diagnostic[] {
   throw new UnimplementedError("governance.checkSliceBoundary");
 }
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -2,7 +2,6 @@
   CapcliDomainError,
   EXIT_CODES,
   type RegistryCellEntry,
-  type RegistryJson,
   type RegistryViewEntry,
   type ResourceSpec,
   type SourceArchive,
@@ -17,7 +16,6 @@
   emitContractsDtsCore,
   emitRegistryJsonCore,
   normalizeArchivePathsCore,
-  parseRegistryJsonCore,
 } from "./contracts.core";
 import {
   bundleCellWorkersAdapter,
@@ -30,10 +28,6 @@
 
 export function stageArchiveToDir(archive: SourceArchive): string {
   return stageSourceArchiveAdapter(normalizeArchivePathsCore(archive));
-}
-
-export function parseRegistryJson(rawJson: string): RegistryJson {
-  return parseRegistryJsonCore(rawJson);
 }
 
 export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -2,7 +2,6 @@
   type ApplyResult,
   type ChangeClass,
   type Diagnostic,
-  FROZEN_LIMITS,
   type Principal,
   type RegistryJson,
   type RiskCard,
@@ -49,13 +48,6 @@
   throw new UnimplementedError("apply.buildDecision");
 }
 
-export function assertApplyIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined): void {
-  if (principal !== "agent" || env === "dev") return;
-  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `agent apply requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
-  }
-}
-
 export function assertPendingApplyQuotaCore(pendingForRoot: number, maxPending: number): void {
   if (pendingForRoot >= maxPending) {
     throw createCapcliError(
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -1,8 +1,10 @@
 import {
+  assertAgentIntent,
   assertEnvMatch,
   commitCutoverAtomic,
   compressBundleCells,
   createBackupSnapshot,
+  parseRegistryJson,
   readActiveBundle,
   reconcileCellIndexes,
   resolveVaultSecrets,
@@ -21,9 +23,7 @@
   createCapcliError,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
-import { parseRegistryJson } from "./bundle.wire";
 import {
-  assertApplyIntentCore,
   assertBaseBundleCasCore,
   assertPendingApplyQuotaCore,
   buildApplyDecisionCore,
@@ -85,7 +85,7 @@
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
   const env = assertEnvMatch(store, options.env);
-  assertApplyIntentCore(options.principal, env, options.intent);
+  assertAgentIntent(options.principal, env, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
   const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -56,7 +56,3 @@
 ): readonly Diagnostic[] {
   throw new UnimplementedError("governance.assertFixtureExpectEffects");
 }
-
-export function extractTargetCellAndMessageCore(_target: string): { readonly cellId: string; readonly msgName: string } {
-  throw new UnimplementedError("governance.extractTargetCellAndMessage");
-}
--- a/packages/governance/src/upcast.wire.ts
+++ b/packages/governance/src/upcast.wire.ts
@@ -4,9 +4,8 @@
   readPendingUpcastSignals,
   runColdUpcastWorker,
 } from "@capcli/engine";
-import { type EngineStoreHandle, type RegistryJson, createCapcliError } from "@capcli/protocol";
+import { type EngineStoreHandle, type RegistryJson, createCapcliError, parseSignalTarget } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
-import { extractTargetCellAndMessageCore } from "./verify.core";
 
 export async function collectPendingUpcasts(
   store: EngineStoreHandle,
@@ -34,7 +33,7 @@
   });
   const signalJobs = readPendingUpcastSignals(store).flatMap((sig) => {
     if (sig.payloadRef.startsWith("blob://")) return [];
-    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
+    const { cellId, msgName } = parseSignalTarget(sig.target);
     const targetCell = registry.cells[cellId];
     if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) return [];
     return [
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,4 +1,4 @@
-import { buildViewDefinition, executeViewQuery, openEngineStore, readActiveBundle } from "@capcli/engine";
+import { buildViewDefinition, executeViewQuery, openEngineStore, parseRegistryJson, readActiveBundle } from "@capcli/engine";
 import {
   CapcliDomainError,
   type Diagnostic,
@@ -10,7 +10,6 @@
   type VerifyStageResult,
   createCapcliError,
 } from "@capcli/protocol";
-import { parseRegistryJson } from "./bundle.wire";
 import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
 import { checkGoldenDiffCore } from "./diff.core";
 import { readSafeRetireMetricsAdapter } from "./governance-store.adapter";
--- a/packages/governance/src/index.ts
+++ b/packages/governance/src/index.ts
@@ -1,5 +1,5 @@
 export { applyBundleCutover, listPendingApplies, resolvePendingApply } from "./apply.wire";
-export { buildBundleMetadata, loadStagedBundle, materializeStagedBundle, parseRegistryJson, stageArchiveToDir } from "./bundle.wire";
+export { buildBundleMetadata, loadStagedBundle, materializeStagedBundle, stageArchiveToDir } from "./bundle.wire";
 export { fetchAndSyncOpenApiResource, syncOpenApiResource } from "./openapi.wire";
 export { recordDenialAndCheckThrash } from "./thrash.wire";
 export { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,22 +1,14 @@
-import type { JournalRow } from "@capcli/engine";
 import type {
   AuthenticatedPermit,
   CapcliVerb,
   Diagnostic,
-  DiagnosticCode,
-  Effect,
   ExitCode,
-  ExpectedEffectSpec,
   JcsObject,
-  JcsValue,
   JournalOutcome,
   OutputFormat,
-  PendingApplyRow,
-  PermitSummary,
   Principal,
-  RegistryCellEntry,
   RuntimeEnv,
   ScaffoldTargetKind,
   Taint,
-  VaultRef,
 } from "@capcli/protocol";
 import type { FramePayload, JsonObject } from "@dyffr/contracts";
@@ -104,15 +96,6 @@
   readonly format?: OutputFormat | undefined;
 }
 
-export interface RpcFrame {
-  readonly verb: CapcliVerb;
-  readonly payload: JcsObject;
-  readonly format?: OutputFormat | undefined;
-  readonly scopeKey?: string | undefined;
-  readonly intent?: string | undefined;
-  readonly response?: VerbResult | undefined;
-}
-
 export interface RpcServerHandle {
   readonly endpoint: string;
   readonly stop: () => Promise<void>;
@@ -149,166 +132,3 @@
   readonly stop: () => Promise<void>;
   readonly waitUntilStopped: () => Promise<void>;
 }
-
-export interface LiveCellSummary {
-  readonly cell_type: string;
-  readonly rows: number;
-  readonly status_counts: Readonly<Record<string, number>>;
-  readonly quarantined: number;
-  readonly dlq: number;
-}
-
-export interface LiveResourceSummary {
-  readonly resource_id: string;
-  readonly ambiguous: number;
-}
-
-export interface RegistryResourceEntry {
-  readonly id: string;
-  readonly ops: readonly string[];
-  readonly openapi_lock_sha: string | null;
-  readonly vault_refs: readonly VaultRef[];
-  readonly has_webhook: boolean;
-}
-
-export interface CapsCoverage {
-  readonly covered: number;
-  readonly total: number;
-}
-
-export interface CapsCellEntry {
-  readonly id: string;
-  readonly schema_ver: number;
-  readonly summary: string;
-  readonly retired: boolean;
-  readonly rows: number;
-  readonly status_counts: Readonly<Record<string, number>>;
-  readonly quarantined: number;
-  readonly dlq: number;
-  readonly can_invoke: CapsCoverage;
-  readonly in_slice?: boolean | undefined;
-}
-
-export interface CapsResourceEntry {
-  readonly id: string;
-  readonly ops_count: number;
-  readonly ambiguous: number;
-}
-
-export interface CapsResult {
-  readonly session?: string | undefined;
-  readonly attention_only: boolean;
-  readonly slice?: string | undefined;
-  readonly cells: readonly CapsCellEntry[];
-  readonly views: readonly string[];
-  readonly resources: readonly CapsResourceEntry[];
-  readonly pending_applies: readonly PendingApplyRow[];
-}
-
-export interface ObservedTransition {
-  readonly msg: string;
-  readonly from_status: string | null;
-  readonly to_status: string;
-  readonly count: number;
-}
-
-export interface InspectHandleEntry {
-  readonly msg: string;
-  readonly transitions: readonly { readonly from: string; readonly to: string; readonly observed: number }[];
-  readonly require_clean: boolean;
-  readonly require_right?: string | undefined;
-  readonly covered: boolean;
-  readonly missing_right?: string | undefined;
-}
-
-export interface InspectCellResult {
-  readonly id: string;
-  readonly schema_ver: number;
-  readonly doc: string;
-  readonly summary?: string | undefined;
-  readonly concurrency: string;
-  readonly lifecycle: string;
-  readonly retired: boolean;
-  readonly indexes: RegistryCellEntry["indexes"];
-  readonly refs: RegistryCellEntry["refs"];
-  readonly rights: readonly string[];
-  readonly prefetch: RegistryCellEntry["prefetch"];
-  readonly subscribes: readonly string[];
-  readonly permit_id: string;
-  readonly can_invoke: CapsCoverage;
-  readonly transitions_applicable: boolean;
-  readonly handles: readonly InspectHandleEntry[];
-  readonly observed_transitions: readonly ObservedTransition[];
-  readonly coverage: {
-    readonly covered: readonly string[];
-    readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
-  };
-  readonly fixtures: readonly {
-    readonly name: string;
-    readonly golden: boolean;
-    readonly expect_effects: readonly ExpectedEffectSpec[];
-  }[];
-  readonly live: LiveCellSummary;
-}
-
-export interface DerivedRemedy {
-  readonly remedy: string;
-  readonly next_command: string;
-}
-
-export interface InspectTurnResult {
-  readonly turn_id: string;
-  readonly signal_id: string;
-  readonly corr_id: string;
-  readonly target: string;
-  readonly cell_type: string;
-  readonly scope_key: string;
-  readonly permit_id: string;
-  readonly outcome: JournalOutcome;
-  readonly error_code: string | null;
-  readonly duration_ms: number;
-  readonly budget_spent: number;
-  readonly pre_state_json: string | null;
-  readonly state_diff_json: string | null;
-  readonly remedy: string;
-  readonly next_command: string;
-}
-
-export interface InspectCellTurnsResult {
-  readonly target: string;
-  readonly total: number;
-  readonly turns: readonly {
-    readonly ingest_ts: number;
-    readonly turn_id: string;
-    readonly outcome: JournalOutcome;
-    readonly error_code: string | null;
-    readonly target: string;
-    readonly permit_id: string;
-  }[];
-}
-
-export interface InspectResourceResult {
-  readonly resource_id: string;
-  readonly static: RegistryResourceEntry;
-  readonly live: { readonly ambiguous: number };
-}
-
-export interface InspectPermitResult {
-  readonly permit: PermitSummary;
-  readonly recent_turns?: InspectCellTurnsResult | undefined;
-}
-
-export interface InspectSessionResult {
-  readonly session_id: string;
-  readonly turns: number;
-  readonly outcomes: Readonly<Record<string, number>>;
-  readonly last_error: string | null;
-  readonly last_remedy: string | null;
-  readonly last_turn_id: string | null;
-}
-
-export interface InspectCorrResult {
-  readonly corr_id: string;
-  readonly turns: readonly InspectTurnResult[];
-}
-
-export interface DriftEntry {
-  readonly kind: "cell" | "view" | "resource";
-  readonly id: string;
-  readonly change: "added" | "removed" | "changed" | "unchanged";
-  readonly detail: string;
-}
-
-export interface DryRunOutcome {
-  readonly pre_state: JcsValue | null;
-  readonly pre_state_source: "live" | "fixture" | "override";
-  readonly pre_status: string | null;
-  readonly next_status: string | null;
-  readonly effects: readonly Effect[];
-  readonly would_deny: readonly DiagnosticCode[];
-  readonly state_modified: false;
-}
-
-export type FixtureDryRunResult =
-  | (DryRunOutcome & { readonly match: true })
-  | (DryRunOutcome & {
-      readonly match: false;
-      readonly drift: { readonly expected: readonly Effect["kind"][]; readonly got: readonly Effect["kind"][] };
-    });
-
-export type InspectTargetResolution =
-  | { readonly kind: "cell"; readonly cellId: string }
-  | { readonly kind: "turn"; readonly turnId: string }
-  | { readonly kind: "corr"; readonly corrId: string }
-  | { readonly kind: "permit"; readonly permitId: string }
-  | { readonly kind: "session"; readonly sessionId: string }
-  | { readonly kind: "resource_meta"; readonly resourceId: string }
-  | { readonly kind: "view_meta"; readonly viewId: string }
-  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
-
-export type { JournalRow };
--- /dev/null
+++ b/packages/cli/src/projection.types.ts
@@ -0,0 +1,179 @@
+import type {
+  Effect,
+  ExpectedEffectSpec,
+  JcsObject,
+  JournalOutcome,
+  PendingApplyRow,
+  PermitSummary,
+  Principal,
+  RegistryCellEntry,
+  SimulateTurnResult,
+  Taint,
+  VaultRef,
+} from "@capcli/protocol";
+
+export interface CoveragePermitInput {
+  readonly id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
+}
+
+export interface CellCoverageSummary {
+  readonly covered: readonly string[];
+  readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
+  readonly total: number;
+  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
+}
+
+export interface LiveCellSummary {
+  readonly cell_type: string;
+  readonly rows: number;
+  readonly status_counts: Readonly<Record<string, number>>;
+  readonly quarantined: number;
+  readonly dlq: number;
+}
+
+export interface RegistryResourceEntry {
+  readonly id: string;
+  readonly ops: readonly string[];
+  readonly openapi_lock_sha: string | null;
+  readonly vault_refs: readonly VaultRef[];
+  readonly has_webhook: boolean;
+}
+
+export interface CapsCoverage {
+  readonly covered: number;
+  readonly total: number;
+}
+
+export interface CapsCellEntry {
+  readonly id: string;
+  readonly schema_ver: number;
+  readonly summary: string;
+  readonly retired: boolean;
+  readonly rows: number;
+  readonly status_counts: Readonly<Record<string, number>>;
+  readonly quarantined: number;
+  readonly dlq: number;
+  readonly can_invoke: CapsCoverage;
+  readonly in_slice?: boolean | undefined;
+}
+
+export interface CapsResourceEntry {
+  readonly id: string;
+  readonly ops_count: number;
+  readonly ambiguous: number;
+}
+
+export interface CapsResult {
+  readonly session?: string | undefined;
+  readonly attention_only: boolean;
+  readonly slice?: string | undefined;
+  readonly cells: readonly CapsCellEntry[];
+  readonly views: readonly string[];
+  readonly resources: readonly CapsResourceEntry[];
+  readonly pending_applies: readonly PendingApplyRow[];
+}
+
+export interface ObservedTransition {
+  readonly msg: string;
+  readonly from_status: string | null;
+  readonly to_status: string;
+  readonly count: number;
+}
+
+export interface InspectHandleEntry {
+  readonly msg: string;
+  readonly transitions: readonly { readonly from: string; readonly to: string; readonly observed: number }[];
+  readonly require_clean: boolean;
+  readonly require_right?: string | undefined;
+  readonly covered: boolean;
+  readonly missing_right?: string | undefined;
+}
+
+export interface InspectCellResult {
+  readonly id: string;
+  readonly schema_ver: number;
+  readonly doc: string;
+  readonly summary?: string | undefined;
+  readonly concurrency: string;
+  readonly lifecycle: string;
+  readonly retired: boolean;
+  readonly indexes: RegistryCellEntry["indexes"];
+  readonly refs: RegistryCellEntry["refs"];
+  readonly rights: readonly string[];
+  readonly prefetch: RegistryCellEntry["prefetch"];
+  readonly subscribes: readonly string[];
+  readonly permit_id: string;
+  readonly can_invoke: CapsCoverage;
+  readonly transitions_applicable: boolean;
+  readonly handles: readonly InspectHandleEntry[];
+  readonly observed_transitions: readonly ObservedTransition[];
+  readonly coverage: {
+    readonly covered: readonly string[];
+    readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
+  };
+  readonly fixtures: readonly {
+    readonly name: string;
+    readonly golden: boolean;
+    readonly expect_effects: readonly ExpectedEffectSpec[];
+  }[];
+  readonly live: LiveCellSummary;
+}
+
+export interface DerivedRemedy {
+  readonly remedy: string;
+  readonly next_command: string;
+}
+
+export interface InspectTurnResult {
+  readonly turn_id: string;
+  readonly signal_id: string;
+  readonly corr_id: string;
+  readonly target: string;
+  readonly cell_type: string;
+  readonly scope_key: string;
+  readonly permit_id: string;
+  readonly outcome: JournalOutcome;
+  readonly error_code: string | null;
+  readonly duration_ms: number;
+  readonly budget_spent: number;
+  readonly pre_state_json: string | null;
+  readonly state_diff_json: string | null;
+  readonly remedy: string;
+  readonly next_command: string;
+}
+
+export interface InspectCellTurnsResult {
+  readonly target: string;
+  readonly total: number;
+  readonly turns: readonly {
+    readonly ingest_ts: number;
+    readonly turn_id: string;
+    readonly outcome: JournalOutcome;
+    readonly error_code: string | null;
+    readonly target: string;
+    readonly cell_type: string;
+    readonly scope_key: string;
+    readonly permit_id: string;
+  }[];
+}
+
+export interface InspectResourceResult {
+  readonly resource_id: string;
+  readonly static: RegistryResourceEntry;
+  readonly live: { readonly ambiguous: number };
+}
+
+export interface InspectPermitResult {
+  readonly permit: PermitSummary;
+  readonly recent_turns?: InspectCellTurnsResult | undefined;
+}
+
+export interface InspectSessionResult {
+  readonly session_id: string;
+  readonly turns: number;
+  readonly outcomes: Readonly<Record<string, number>>;
+  readonly last_error: string | null;
+  readonly last_remedy: string | null;
+  readonly last_turn_id: string | null;
+}
+
+export interface InspectCorrResult {
+  readonly corr_id: string;
+  readonly turns: readonly InspectTurnResult[];
+}
+
+export interface DriftEntry {
+  readonly kind: "cell" | "view" | "resource";
+  readonly id: string;
+  readonly change: "added" | "removed" | "changed" | "unchanged";
+  readonly detail: string;
+}
+
+export type FixtureDryRunResult =
+  | (SimulateTurnResult & { readonly match: true })
+  | (SimulateTurnResult & {
+      readonly match: false;
+      readonly drift: { readonly expected: readonly Effect["kind"][]; readonly got: readonly Effect["kind"][] };
+    });
+
+export type InspectTargetResolution =
+  | { readonly kind: "cell"; readonly cellId: string }
+  | { readonly kind: "turn"; readonly turnId: string }
+  | { readonly kind: "corr"; readonly corrId: string }
+  | { readonly kind: "permit"; readonly permitId: string }
+  | { readonly kind: "session"; readonly sessionId: string }
+  | { readonly kind: "resource_meta"; readonly resourceId: string }
+  | { readonly kind: "view_meta"; readonly viewId: string }
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
--- a/packages/cli/src/default-views.core.ts
+++ b/packages/cli/src/default-views.core.ts
@@ -1,5 +1,5 @@
-import { type DefaultViewId, type JcsObject, type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
-import type { CapsResult, InspectCellTurnsResult } from "./surface.types";
+import type { DefaultViewId, JcsObject, RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
+import type { CapsResult, InspectCellTurnsResult } from "./projection.types";
 
 const DEFAULT_VIEWS_SQL: Readonly<Record<DefaultViewId, string>> = {
   subsequences:
@@ -13,7 +13,7 @@
   ambiguous:
     "SELECT id, signal_id, resource_id, op, scope_key, attempts, deliver_at FROM io_outbox WHERE status = 'ambiguous' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
   pending_applies:
-    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND (:scope_key = '*' OR :scope_key != '') AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND :scope_key = '*' AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
   cell_state:
     "SELECT partition_key, cell_type, scope_key, schema_ver, state_epoch, taint, status, json_state, last_ts FROM cells WHERE cell_type = :cell_type AND deleted_at IS NULL AND (:partition_key IS NULL OR partition_key = :partition_key) AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit",
   turns:
@@ -143,14 +143,6 @@
   ],
 );
 
-const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
-  inbox: "inbox",
-  dlq: "dlq",
-  quarantined: "quarantined",
-  ambiguous: "ambiguous",
-  pending_applies: "pending_applies",
-};
-
 export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
   return viewId in DEFAULT_VIEWS_SQL;
 }
@@ -221,23 +213,9 @@
     outcome: t.outcome,
     error_code: t.error_code ?? "-",
     target: t.target,
-    cell_type: t.target.split(".")[0]?.split(":")[0] ?? "",
+    cell_type: t.cell_type,
     permit_id: t.permit_id,
-    scope_key: "*",
+    scope_key: t.scope_key,
   }));
 }
-
-export function resolveInspectViewTargetCore(target: string): {
-  readonly viewId: DefaultViewId;
-  readonly params: JcsObject;
-} {
-  const direct = STATIC_INSPECT_VIEWS[target];
-  if (direct !== undefined) return { viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
-  const colon = target.indexOf(":");
-  if (colon > 0 && colon < target.length - 1) {
-    return { viewId: "cell_state", params: { cell_type: target.slice(0, colon), partition_key: target.slice(colon + 1) } };
-  }
-  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view inspect target ${target}`);
-}
--- a/packages/cli/src/registry-projection.core.ts
+++ /dev/null
@@ -1,378 +0,0 @@
-import type { JournalRow } from "@capcli/engine";
-... (entire file replaced by caps-projection.core.ts and inspect-projection.core.ts)
--- /dev/null
+++ b/packages/cli/src/caps-projection.core.ts
@@ -0,0 +1,144 @@
+import {
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type PendingApplyRow,
+  type RegistryCellEntry,
+  type RegistryJson,
+  createCapcliError,
+} from "@capcli/protocol";
+import { assertStrictJcs, isJcsObject } from "@capcli/sdk";
+import type { CapsCellEntry, CapsResourceEntry, CapsResult, CellCoverageSummary, CoveragePermitInput, DriftEntry, LiveCellSummary } from "./projection.types";
+
+export function toJcsObjectCore(value: object): JcsObject {
+  const parsed: JcsValue = JSON.parse(JSON.stringify(value));
+  const jcs = assertStrictJcs(parsed);
+  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
+  return jcs;
+}
+
+export function firstSentenceCore(doc: string): string {
+  const trimmed = doc.trim().replace(/\s+/g, " ");
+  const endIdx = trimmed.search(/[.!?](?:\s|$)/);
+  const sentence = endIdx === -1 ? trimmed : trimmed.slice(0, endIdx + 1);
+  if (sentence.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS) return sentence;
+  return `${sentence.slice(0, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS - 3)}...`;
+}
+
+export function resolveCellSummaryCore(entry: RegistryCellEntry): string {
+  return entry.summary !== undefined && entry.summary.length > 0 ? entry.summary : firstSentenceCore(entry.doc);
+}
+
+export function summarizeCoverage(
+  permit: CoveragePermitInput,
+  cellId: string,
+  cellEntry: RegistryCellEntry,
+  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
+  scopeKey?: string,
+): CellCoverageSummary {
+  const covered: string[] = [];
+  const missing: { readonly msg: string; readonly missing_right: string }[] = [];
+  const perMessage: Record<string, { readonly covered: boolean; readonly missing_right?: string }> = {};
+  for (const [msg, spec] of Object.entries(cellEntry.messages)) {
+    const reqRight = spec.require_right ?? `emit:${cellId}.${msg}`;
+    let missingRight: string | undefined;
+    if (!matchRight(permit.rights, reqRight)) missingRight = reqRight;
+    else if (spec.require_clean && permit.taint !== "clean") missingRight = "taint:clean";
+    else if (scopeKey !== undefined && scopeKey !== "*" && permit.scope_key !== "*" && permit.scope_key !== scopeKey) {
+      missingRight = `scope:${scopeKey}`;
+    }
+    if (missingRight === undefined) {
+      covered.push(msg);
+      perMessage[msg] = { covered: true };
+    } else {
+      missing.push({ msg, missing_right: missingRight });
+      perMessage[msg] = { covered: false, missing_right: missingRight };
+    }
+  }
+  return { covered, missing, total: covered.length + missing.length, perMessage };
+}
+
+function inCellSlice(registry: RegistryJson, cellId: string, sliceCell: string): boolean {
+  if (cellId === sliceCell) return true;
+  const target = registry.cells[sliceCell];
+  if (target === undefined) return false;
+  return target.refs.some((r) => r.target_cell === cellId) || target.outbound_edges.includes(cellId);
+}
+
+export function projectCaps(
+  registry: RegistryJson | null,
+  permit: CoveragePermitInput,
+  liveCells: readonly LiveCellSummary[],
+  ambiguousByResource: Readonly<Record<string, number>>,
+  pendingApplies: readonly PendingApplyRow[],
+  opts: {
+    readonly attentionOnly: boolean;
+    readonly sliceCell?: string | undefined;
+    readonly sessionId?: string | undefined;
+    readonly scopeKey?: string | undefined;
+  },
+  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
+): CapsResult {
+  const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
+  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
+    .map(([id, entry]): CapsCellEntry => {
+      const live = liveMap.get(id);
+      const cov = summarizeCoverage(permit, id, entry, matchRight, opts.scopeKey);
+      return {
+        id,
+        schema_ver: entry.schema_ver,
+        summary: resolveCellSummaryCore(entry),
+        retired: Boolean(entry.retired),
+        rows: live?.rows ?? 0,
+        status_counts: live?.status_counts ?? {},
+        quarantined: live?.quarantined ?? 0,
+        dlq: live?.dlq ?? 0,
+        can_invoke: { covered: cov.covered.length, total: cov.total },
+        ...(opts.sliceCell !== undefined ? { in_slice: registry !== null && inCellSlice(registry, id, opts.sliceCell) } : {}),
+      };
+    })
+    .filter((c) => !opts.attentionOnly || c.quarantined > 0 || c.dlq > 0 || (c.status_counts["awaiting_approval"] ?? 0) > 0);
+  const resources: CapsResourceEntry[] = Object.entries(registry?.resources ?? {})
+    .map(([id, spec]) => ({ id, ops_count: Object.keys(spec.operations).length, ambiguous: ambiguousByResource[id] ?? 0 }))
+    .filter((r) => !opts.attentionOnly || r.ambiguous > 0);
+  return {
+    ...(opts.sessionId !== undefined ? { session: opts.sessionId } : {}),
+    attention_only: opts.attentionOnly,
+    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
+    cells,
+    views: Object.keys(registry?.views ?? {}),
+    resources,
+    pending_applies: pendingApplies,
+  };
+}
+
+function diffRecordKind<T>(
+  kind: DriftEntry["kind"],
+  candidate: Readonly<Record<string, T>>,
+  active: Readonly<Record<string, T>>,
+  describeChange: (id: string, nextVal: T, prevVal: T) => string | null,
+): DriftEntry[] {
+  const ids = new Set([...Object.keys(candidate), ...Object.keys(active)]);
+  const entries: DriftEntry[] = [];
+  for (const id of [...ids].sort()) {
+    const nextVal = candidate[id];
+    const prevVal = active[id];
+    if (nextVal !== undefined && prevVal === undefined) entries.push({ kind, id, change: "added", detail: "added" });
+    else if (nextVal === undefined && prevVal !== undefined) entries.push({ kind, id, change: "removed", detail: "removed" });
+    else if (nextVal !== undefined && prevVal !== undefined) {
+      const detail = describeChange(id, nextVal, prevVal);
+      if (detail !== null) entries.push({ kind, id, change: "changed", detail });
+    }
+  }
+  return entries;
+}
+
+export function projectDrift(candidate: RegistryJson | null, active: RegistryJson | null): readonly DriftEntry[] {
+  return [
+    ...diffRecordKind("cell", candidate?.cells ?? {}, active?.cells ?? {}, (_id, n, p) => {
+      const parts: string[] = [];
+      if (n.schema_ver !== p.schema_ver) parts.push(`v${p.schema_ver} → v${n.schema_ver}`);
+      const msgDelta = Object.keys(n.messages).length - Object.keys(p.messages).length;
+      if (msgDelta !== 0) parts.push(`${msgDelta > 0 ? "+" : ""}${msgDelta} handles`);
+      const fixDelta = n.fixtures.length - p.fixtures.length;
+      if (fixDelta !== 0) parts.push(`${fixDelta > 0 ? "+" : ""}${fixDelta} fixtures`);
+      if (parts.length === 0 && JSON.stringify(n) !== JSON.stringify(p)) parts.push("modified");
+      return parts.length > 0 ? parts.join(", ") : null;
+    }),
+    ...diffRecordKind("view", candidate?.views ?? {}, active?.views ?? {}, (_id, n, p) =>
+      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
+    ),
+    ...diffRecordKind("resource", candidate?.resources ?? {}, active?.resources ?? {}, (_id, n, p) =>
+      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
+    ),
+  ];
+}
--- /dev/null
+++ b/packages/cli/src/inspect-projection.core.ts
@@ -0,0 +1,206 @@
+import type { JournalRow } from "@capcli/engine";
+import {
+  type DefaultViewId,
+  type JcsObject,
+  type PermitSummary,
+  type RegistryFixtureEntry,
+  type RegistryJson,
+  type ResourceSpec,
+  type SchemaNode,
+  type SimulateTurnResult,
+  createCapcliError,
+  parseTargetPrefix,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import type {
+  CellCoverageSummary,
+  DerivedRemedy,
+  FixtureDryRunResult,
+  InspectCellResult,
+  InspectCellTurnsResult,
+  InspectCorrResult,
+  InspectHandleEntry,
+  InspectPermitResult,
+  InspectResourceResult,
+  InspectSessionResult,
+  InspectTargetResolution,
+  InspectTurnResult,
+  LiveCellSummary,
+  ObservedTransition,
+} from "./projection.types";
+
+export function projectObservedTransitions(
+  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
+): readonly ObservedTransition[] {
+  const counts = new Map<string, ObservedTransition>();
+  for (const row of committedRows) {
+    if (row.state_diff_json === null) continue;
+    const msg = parseTargetPrefix(row.target).msgName || row.target;
+    const diff = parseJcs(row.state_diff_json);
+    if (!isJcsObject(diff)) continue;
+    const before = isJcsObject(diff["before"]) ? diff["before"] : null;
+    const after = isJcsObject(diff["after"]) ? diff["after"] : null;
+    const toStatus = after !== null && typeof after["status"] === "string" ? after["status"] : null;
+    if (toStatus === null) continue;
+    const fromStatus = before !== null && typeof before["status"] === "string" ? before["status"] : null;
+    const key = `${msg}\0${fromStatus ?? ""}\0${toStatus}`;
+    counts.set(key, { msg, from_status: fromStatus, to_status: toStatus, count: (counts.get(key)?.count ?? 0) + 1 });
+  }
+  return [...counts.values()];
+}
+
+function hasStatusFieldInSchemaCore(schema: SchemaNode | null): boolean {
+  return schema !== null && schema.kind === "object" && "status" in schema.properties;
+}
+
+export function projectInspectCell(
+  registry: RegistryJson,
+  cellId: string,
+  permitId: string,
+  cov: CellCoverageSummary,
+  live: LiveCellSummary | undefined,
+  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
+): InspectCellResult {
+  const entry = registry.cells[cellId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
+  const observed = projectObservedTransitions(committedRows);
+  const obsIndex = new Map(observed.map((o) => [`${o.msg}\0${o.from_status ?? ""}\0${o.to_status}`, o.count]));
+  const handles: InspectHandleEntry[] = Object.entries(entry.messages).map(([msg, spec]) => {
+    const declared = entry.transitions[msg] ?? spec.transitions ?? [];
+    const transitions = declared.map(([from, to]) => ({ from, to, observed: obsIndex.get(`${msg}\0${from}\0${to}`) ?? 0 }));
+    const c = cov.perMessage[msg] ?? { covered: false };
+    return { msg, transitions, require_clean: spec.require_clean, require_right: spec.require_right, covered: c.covered, missing_right: c.missing_right };
+  });
+  return {
+    id: cellId,
+    schema_ver: entry.schema_ver,
+    doc: entry.doc,
+    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
+    concurrency: entry.concurrency,
+    lifecycle: entry.lifecycle,
+    retired: Boolean(entry.retired),
+    indexes: entry.indexes,
+    refs: entry.refs,
+    rights: entry.required_rights,
+    prefetch: entry.prefetch,
+    subscribes: Object.keys(entry.subscribes),
+    permit_id: permitId,
+    can_invoke: { covered: cov.covered.length, total: cov.total },
+    transitions_applicable: hasStatusFieldInSchemaCore(entry.state_schema),
+    handles,
+    observed_transitions: observed,
+    coverage: { covered: cov.covered, missing: cov.missing },
+    fixtures: entry.fixtures.map((f) => ({ name: f.name, golden: f.golden, expect_effects: f.expect_effects })),
+    live: live ?? { cell_type: cellId, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 },
+  };
+}
+
+export function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
+  const msgName = parseTargetPrefix(row.target).msgName;
+  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
+  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
+  if (row.error_code === "E_CONTRACT_VIOLATION" && reqRight !== undefined) {
+    return { remedy: `grant ${reqRight} or use a human permit`, next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}` };
+  }
+  const map: Readonly<Record<string, DerivedRemedy>> = {
+    E_TAINT_REJECTED: { remedy: `signal untrusted for ${row.target}; re-emit from clean permit`, next_command: `capcli inspect ${row.cell_type}` },
+    E_BUDGET_EXHAUSTED: { remedy: `permit ${row.permit_id} budget exhausted`, next_command: `capcli permit inspect ${row.permit_id}` },
+    E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
+    E_CAS_DRIFT: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
+    E_SCOPE_DENIED: { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: "capcli status" },
+    E_IO_AMBIGUOUS: { remedy: `reconcile ambiguous io for ${row.signal_id}`, next_command: "capcli data reconcile-io <io_id> --resolution ok" },
+    E_MISSING_SECRET: { remedy: "configure missing vault secret", next_command: "capcli permit secret set <vault_ref>" },
+    E_APPROVAL_REQUIRED: { remedy: "pending apply requires human approval", next_command: "capcli inspect pending_applies" },
+  };
+  const hit = row.error_code !== null ? map[row.error_code] : undefined;
+  if (hit !== undefined) return hit;
+  return {
+    remedy: row.error_code ?? row.outcome,
+    next_command: row.cell_type.length > 0 ? `capcli inspect ${row.cell_type}` : "capcli status --caps",
+  };
+}
+
+export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null): InspectTurnResult {
+  const derived = deriveRemedy(row, registry);
+  return {
+    turn_id: row.turn_id,
+    signal_id: row.signal_id,
+    corr_id: row.corr_id,
+    target: row.target,
+    cell_type: row.cell_type,
+    scope_key: row.scope_key,
+    permit_id: row.permit_id,
+    outcome: row.outcome,
+    error_code: row.error_code,
+    duration_ms: row.duration_ms,
+    budget_spent: row.budget_spent,
+    pre_state_json: row.pre_state_json,
+    state_diff_json: row.state_diff_json,
+    remedy: derived.remedy,
+    next_command: derived.next_command,
+  };
+}
+
+export function projectInspectCellTurns(target: string, rows: readonly JournalRow[]): InspectCellTurnsResult {
+  return {
+    target,
+    total: rows.length,
+    turns: rows.map((r) => ({
+      ingest_ts: r.ingest_ts,
+      turn_id: r.turn_id,
+      outcome: r.outcome,
+      error_code: r.error_code,
+      target: r.target,
+      cell_type: r.cell_type,
+      scope_key: r.scope_key,
+      permit_id: r.permit_id,
+    })),
+  };
+}
+
+export function projectInspectCorr(corrId: string, rows: readonly JournalRow[], registry: RegistryJson | null): InspectCorrResult {
+  return { corr_id: corrId, turns: rows.map((r) => projectInspectTurn(r, registry)) };
+}
+
+export function projectInspectResource(spec: ResourceSpec, ambiguous: number): InspectResourceResult {
+  return {
+    resource_id: spec.id,
+    static: {
+      id: spec.id,
+      ops: Object.keys(spec.operations),
+      openapi_lock_sha: spec.openapi_lock?.specSha256 ?? null,
+      vault_refs: spec.vault_refs,
+      has_webhook: spec.webhook !== undefined,
+    },
+    live: { ambiguous },
+  };
+}
+
+export function projectInspectPermit(permit: PermitSummary, recentTurns?: InspectCellTurnsResult): InspectPermitResult {
+  return recentTurns !== undefined ? { permit, recent_turns: recentTurns } : { permit };
+}
+
+export function projectSessionSummary(sessionId: string, rows: readonly JournalRow[], registry: RegistryJson | null): InspectSessionResult {
+  const outcomes: Record<string, number> = {};
+  let lastErrRow: JournalRow | null = null;
+  for (const r of rows) {
+    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
+    if (r.error_code !== null) lastErrRow = r;
+  }
+  return {
+    session_id: sessionId,
+    turns: rows.length,
+    outcomes,
+    last_error: lastErrRow?.error_code ?? null,
+    last_remedy: lastErrRow !== null ? deriveRemedy(lastErrRow, registry).remedy : null,
+    last_turn_id: lastErrRow?.turn_id ?? rows[rows.length - 1]?.turn_id ?? null,
+  };
+}
+
+export function projectDryRunMatch(fixture: RegistryFixtureEntry, outcome: SimulateTurnResult): FixtureDryRunResult {
+  const expected = fixture.expect_effects.map((e) => e.kind);
+  const got = outcome.effects.map((e) => e.kind);
+  if (expected.length === got.length && expected.every((k, i) => k === got[i])) return { ...outcome, match: true };
+  return { ...outcome, match: false, drift: { expected, got } };
+}
+
+const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
+  inbox: "inbox",
+  dlq: "dlq",
+  quarantined: "quarantined",
+  ambiguous: "ambiguous",
+  pending_applies: "pending_applies",
};
+
+export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
+  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
+  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
+  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
+  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
+  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
+  const direct = STATIC_INSPECT_VIEWS[target];
+  if (direct !== undefined) return { kind: "view", viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
+  const colonIdx = target.indexOf(":");
+  if (colonIdx > 0 && colonIdx < target.length - 1 && registry !== null && target.slice(0, colonIdx) in registry.cells) {
+    return { kind: "view", viewId: "cell_state", params: { cell_type: target.slice(0, colonIdx), partition_key: target.slice(colonIdx + 1) } };
+  }
+  return null;
+}
+
+export function resolveInspectTargetCore(target: string, registry: RegistryJson | null, hasTurn: boolean, hasCorr: boolean): InspectTargetResolution {
+  const staticTarget = resolveStaticInspectTargetCore(target, registry);
+  if (staticTarget !== null) return staticTarget;
+  if (hasTurn) return { kind: "turn", turnId: target };
+  if (hasCorr) return { kind: "corr", corrId: target };
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
+}
```

Ready for **Part 3/4** when you say go.



### Part 3/4: `@capcli/cli` Core & Adapters

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,18 +1,17 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SimulateTurnResult, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type {
   CapsResult,
   DriftEntry,
-  DryRunOutcome,
   FixtureDryRunResult,
   InspectCellResult,
   InspectCellTurnsResult,
   InspectCorrResult,
   InspectResourceResult,
   InspectSessionResult,
   InspectTurnResult,
-  VerbResult,
-} from "./surface.types";
+} from "./projection.types";
+import type { VerbResult } from "./surface.types";
 
 export function utf8ByteLenCore(text: string): number {
   return new TextEncoder().encode(text).byteLength;
@@ -107,7 +106,7 @@
     for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
   }
   if (caps.pending_applies.length > 0) out.push(line(`pending_applies ${caps.pending_applies.length}`, w));
-  const nextCmd = caps.cells[0] !== undefined ? `inspect ${caps.cells[0].id}` : "verify";
+  const nextCmd = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
   out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
@@ -119,7 +118,7 @@
   ];
   if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
   else {
-    out.push(line("handles:  declared | observed", w));
+    out.push(line("handles:  declared / observed", w));
     for (const h of cell.handles) {
       const tr = h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none";
       const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
@@ -130,17 +129,19 @@
   if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
   if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
   out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
   const nextCmd =
-    cell.fixtures[0] !== undefined ? `emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run` : `inspect ${cell.id} --turns`;
+    cell.fixtures[0] !== undefined ? `capcli emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run` : `capcli inspect ${cell.id} --turns`;
   out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
 export function formatInspectCellTurnsCore(res: InspectCellTurnsResult, w: (s: string) => number): string {
   const out = res.turns.map((t) =>
     line(`${t.ingest_ts}  ${t.turn_id}  ${t.outcome}  ${t.error_code ?? "-"}  ${t.target}  ${t.permit_id}`, w),
   );
-  if (res.turns[0] !== undefined) out.push(line(`> next: inspect ${res.turns[0].turn_id}`, w));
-  return out.join("\n") || line("no turns matched", w);
+  const nextCmd = res.turns[0] !== undefined ? `capcli inspect ${res.turns[0].turn_id}` : `capcli inspect ${res.target}`;
+  if (out.length === 0) out.push(line("no turns matched", w));
+  out.push(line(`> next: ${nextCmd}`, w));
+  return out.join("\n");
 }
 
 export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
@@ -160,6 +161,8 @@
     const branch = i === corr.turns.length - 1 ? "└─" : "├─";
     out.push(line(`${branch} ${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`, w));
   }
+  const nextCmd = corr.turns[0] !== undefined ? `capcli inspect ${corr.turns[0].turn_id}` : "capcli status --caps";
+  out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
@@ -178,17 +181,18 @@
   const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
   if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
   if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
-  if (res.last_turn_id !== null) out.push(line(`> next: inspect ${res.last_turn_id}`, w));
+  const nextCmd = res.last_turn_id !== null ? `capcli inspect ${res.last_turn_id}` : "capcli status --caps";
+  out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
 export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number): string {
-  if (entries.length === 0) return line("drift: none\n> next: capcli status --caps", w);
+  if (entries.length === 0) return [line("drift: none", w), line("> next: capcli status --caps", w)].join("\n");
   return [...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)), line("> next: capcli verify && capcli apply", w)].join("\n");
 }
 
-export function formatDryRunCore(res: DryRunOutcome | FixtureDryRunResult, w: (s: string) => number): string {
+export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number): string {
   const out = [
     line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
     line(`effects: [${res.effects.map((e) => e.kind).join(", ")}]`, w),
@@ -197,6 +201,7 @@
     out.push(line(res.match ? "match: true  (expect_effects)" : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`, w));
   }
   if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
   out.push(line(`state_modified: false`, w));
+  out.push(line("> next: capcli status --caps", w));
   return out.join("\n");
 }
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -12,7 +12,8 @@
   createCapcliError,
 } from "@capcli/protocol";
 import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
-import type { ExtractedShellArgs, InspectTargetResolution, VerbCommandOptions } from "./surface.types";
+import type { InspectTargetResolution } from "./projection.types";
+import type { ExtractedShellArgs, VerbCommandOptions } from "./surface.types";
 
 const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
 const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
@@ -112,13 +113,13 @@
   const cmdSpec = resolveCommandSpec(argv[0]);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
   const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
-  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs };
-  for (const [posIdx, value] of positional.entries()) {
-    const posKey = cmdSpec.positionalKeys[posIdx];
-    if (posKey !== undefined && wireArgs[posKey] === undefined) wireArgs[posKey] = value;
+  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
+  if (positional.length > openKeys.length) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[openKeys.length]}`);
   }
+  const mapped = positional.map((value, idx) => [openKeys[idx] ?? "", value] as const);
+  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs, ...Object.fromEntries(mapped) };
   return {
-    passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
+    passthroughArgv: [cmdSpec.verb, ...mapped.map(([k, v]) => `--${k}=${v}`), ...acc.passthrough],
     permitToken: acc.permitToken,
     headers: acc.headers,
     verb: cmdSpec.verb,
@@ -191,14 +192,6 @@
   return val;
 }
 
-function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly string[], flags: readonly string[]): readonly string[] {
-  if (positional.length > cmdSpec.positionalKeys.length) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
-  }
-  const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
-  return [cmdSpec.verb, ...commandArgs, ...flags];
-}
-
 function resolveCommandSpec(first: string | undefined): CliCommandSpec {
   const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
@@ -234,7 +227,7 @@
   return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
 }
 
-const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["corr", "view", "resource_meta", "view_meta"];
+const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["turn", "corr", "session", "view", "resource_meta", "view_meta"];
 
 export function assertSyncFlagsAllowedCore(
   verb: CapcliVerb,
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -4,9 +4,12 @@
   EXIT_CODES,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
+  type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
   createCapcliError,
+  extractPartitionBy,
+  parseTargetPrefix,
 } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type { ViewOptions } from "@dyffr/codec";
@@ -54,51 +57,26 @@
   return typeof cur === "string" && cur.length > 0 ? cur : undefined;
 }
 
-function resolveCellRefKey(cellObj: JcsObject, keyCell: string, payload: JcsObject): string | undefined {
-  const refs = cellObj["refs"];
-  if (!Array.isArray(refs)) return undefined;
-  for (const item of refs) {
-    if (isJcsObject(item) && item["target_cell"] === keyCell && typeof item["path"] === "string") {
-      const hit = resolvePayloadPath(payload, item["path"]);
-      if (hit !== undefined) return hit;
-    }
-  }
-  return undefined;
-}
-
-function resolvePartitionField(cellObj: JcsObject, payload: JcsObject): string | undefined {
-  const conc = cellObj["concurrency"];
-  if (typeof conc !== "string") return undefined;
-  const match = /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(conc);
-  const col = match?.[1];
-  const val = col !== undefined ? payload[col] : undefined;
-  return typeof val === "string" && val.length > 0 ? val : undefined;
-}
-
 export function extractFenceTargetKeyCore(
   target: string,
   payload: JcsObject,
   viewEntry: RegistryViewEntry,
-  parsedRegistry: JcsObject | null,
+  registry: RegistryJson | null,
 ): string {
-  const dot = target.indexOf(".");
-  const cellPart = dot === -1 ? target : target.slice(0, dot);
-  const colon = cellPart.indexOf(":");
-  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
-  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
-  const cells = parsedRegistry !== null && isJcsObject(parsedRegistry["cells"]) ? parsedRegistry["cells"] : null;
-  const cellObj = cells !== null && isJcsObject(cells[cellId]) ? cells[cellId] : null;
-  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== cellId && cellObj !== null) {
-    const refKey = resolveCellRefKey(cellObj, viewEntry.key_cell, payload);
+  if (target.length === 0) return target;
+  const parsed = parseTargetPrefix(target);
+  const cell = registry?.cells[parsed.cellId];
+  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
+    const refEdge = cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
+    const refKey = refEdge !== undefined ? resolvePayloadPath(payload, refEdge.path) : undefined;
     if (refKey !== undefined) return refKey;
   }
-  if (explicitKey !== undefined) return explicitKey;
-  if (cellObj !== null) {
-    const partKey = resolvePartitionField(cellObj, payload);
-    if (partKey !== undefined) return partKey;
+  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
+  if (cell !== undefined) {
+    const partCol = extractPartitionBy(cell.concurrency);
+    const partVal = partCol !== null ? payload[partCol] : undefined;
+    if (typeof partVal === "string" && partVal.length > 0) return partVal;
   }
   return target;
 }
@@ -166,7 +144,8 @@
     };
   }
   const nextCmd = failure.diagnostic.next_command;
-  const hint = nextCmd !== undefined && nextCmd.startsWith("inspect ") ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
+  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
+  const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
   const err = buildErr(failure.diagnostic.code, hint, traceId, false);
   const frame = failFrame(
     formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import { type RegistryJson, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import {
   type AuthzIdentity,
   type EntityPolicyConfig,
@@ -22,49 +22,12 @@
   return id;
 }
 
-const COL_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
-const FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
-
-const strList = (raw: JsonValue | undefined): readonly string[] =>
-  raw !== undefined && isJsonArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
-
-function parseViewColumns(raw: JsonValue | undefined, viewId: string): readonly RegistryViewColumn[] {
-  if (raw === undefined || !isJsonArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid columns for view ${viewId}`);
-  return raw.map((item) => {
-    if (!isJsonObject(item) || typeof item["name"] !== "string") {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column spec in view ${viewId}`);
-    }
-    const colType = typeof item["type"] === "string" ? COL_TYPES.find((t) => t === item["type"]) : undefined;
-    const fieldClass = typeof item["field_class"] === "string" ? FIELD_CLASSES.find((f) => f === item["field_class"]) : undefined;
-    if (colType === undefined || fieldClass === undefined) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column metadata in view ${viewId}`);
-    }
-    return { name: item["name"], type: colType, field_class: fieldClass };
-  });
-}
-
-export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
-  if (registryJson === null) {
+export function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
+  if (registry === null) {
     throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
   }
-  const parsed = parseJsonValue(registryJson);
-  const viewsRaw = isJsonObject(parsed) ? parsed["views"] : undefined;
-  const views = viewsRaw !== undefined && isJsonObject(viewsRaw) ? viewsRaw : null;
-  const entry = views !== null ? views[viewId] : undefined;
-  if (entry === undefined || !isJsonObject(entry) || typeof entry["key_col"] !== "string") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
-  }
-  const keyCell = typeof entry["key_cell"] === "string" ? entry["key_cell"] : undefined;
-  const priorityCol = typeof entry["priority_col"] === "string" ? entry["priority_col"] : undefined;
-  return {
-    key_col: entry["key_col"],
-    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
-    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
-    optional_params: strList(entry["optional_params"]),
-    fence_cols: strList(entry["fence_cols"]),
-    columns: parseViewColumns(entry["columns"], viewId),
-  };
+  const entry = registry.views[viewId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
+  return entry;
 }
 export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -2,9 +2,9 @@
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
 import type { JournalRow } from "@capcli/engine";
-import type { JournalOutcome, Principal, Taint } from "@capcli/protocol";
+import { type JournalOutcome, parseTargetPrefix } from "@capcli/protocol";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
-import type { LiveCellSummary } from "./surface.types";
+import type { LiveCellSummary } from "./projection.types";
 
 interface RawRow {
   readonly scope: string;
@@ -22,14 +22,64 @@
   readonly meta_json: string;
 }
 
+const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
+  "committed",
+  "denied",
+  "cell_fault",
+  "engine_fault",
+  "cancelled",
+  "cancelled_revoked",
+  "dlq",
+  "expired",
+  "ambiguous",
+];
+
+const str = (v: unknown): string => (typeof v === "string" ? v : "");
+const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
+const num = (v: unknown): number => (typeof v === "number" ? v : 0);
+
+function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
+  return typeof value === "object" && value !== null && keys.every((k) => k in value);
+}
+
 function isRawRow(value: unknown): value is RawRow {
-  const RAW_COLUMNS = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
-  return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
+  return hasProps(value, ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]);
 }
 
 function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
-  const META_COLUMNS = ["scope", "meta_json"];
-  return typeof value === "object" && value !== null && META_COLUMNS.every((col) => col in value);
+  return hasProps(value, ["scope", "meta_json"]);
+}
+
+function decodeJournalRow(value: unknown): JournalRow | null {
+  if (!hasProps(value, ["seq", "turn_id", "signal_id", "corr_id", "target", "cell_type", "partition_key", "scope_key", "permit_id", "audit_meta_json", "input_json", "pre_state_json", "prefetched_json", "ctx_ts", "outcome", "duration_ms", "attempts", "budget_spent", "error_code", "state_diff_json", "effects_json", "logs_json", "ingest_ts"])) {
+    return null;
+  }
+  const outcome = JOURNAL_OUTCOMES.find((o) => o === value.outcome);
+  if (outcome === undefined) return null;
+  return {
+    seq: num(value.seq),
+    turn_id: str(value.turn_id),
+    signal_id: str(value.signal_id),
+    corr_id: str(value.corr_id),
+    target: str(value.target),
+    cell_type: str(value.cell_type),
+    partition_key: str(value.partition_key),
+    scope_key: str(value.scope_key),
+    permit_id: str(value.permit_id),
+    audit_meta_json: optStr(value.audit_meta_json),
+    input_json: str(value.input_json),
+    pre_state_json: optStr(value.pre_state_json),
+    prefetched_json: optStr(value.prefetched_json),
+    ctx_ts: num(value.ctx_ts),
+    outcome,
+    duration_ms: num(value.duration_ms),
+    attempts: num(value.attempts),
+    budget_spent: num(value.budget_spent),
+    error_code: optStr(value.error_code),
+    state_diff_json: optStr(value.state_diff_json),
+    effects_json: str(value.effects_json),
+    logs_json: str(value.logs_json),
+    ingest_ts: num(value.ingest_ts),
+  };
+}
+
+function decodeJournalRows(rows: readonly unknown[]): readonly JournalRow[] {
+  return rows.flatMap((row) => {
+    const decoded = decodeJournalRow(row);
+    return decoded !== null ? [decoded] : [];
+  });
 }
 
 function readBaselineCandidates(
@@ -117,10 +167,10 @@
     const cellRows = db
       .query(
         "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
       )
-      .all(scopeKey, scopeKey) as { readonly cell_type: string; readonly status: string; readonly cnt: number }[];
+      .all(scopeKey, scopeKey);
     const dlqRows = db
       .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
-      .all(scopeKey, scopeKey) as { readonly target: string; readonly cnt: number }[];
+      .all(scopeKey, scopeKey);
     const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
     const getAcc = (cellType: string) => {
       let acc = map.get(cellType);
@@ -130,14 +180,15 @@
       }
       return acc;
     };
     for (const r of cellRows) {
-      const acc = getAcc(r.cell_type);
-      acc.rows += r.cnt;
-      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
-      if (r.status === "quarantined") acc.quarantined += r.cnt;
+      if (!hasProps(r, ["cell_type", "status", "cnt"])) continue;
+      const acc = getAcc(str(r.cell_type));
+      acc.rows += num(r.cnt);
+      acc.statuses[str(r.status)] = (acc.statuses[str(r.status)] ?? 0) + num(r.cnt);
+      if (r.status === "quarantined") acc.quarantined += num(r.cnt);
     }
     for (const d of dlqRows) {
-      const cellType = d.target.split(".")[0]?.split(":")[0] ?? "";
-      if (cellType.length > 0) getAcc(cellType).dlq += d.cnt;
+      if (!hasProps(d, ["target", "cnt"])) continue;
+      const cellType = parseTargetPrefix(str(d.target)).cellId;
+      if (cellType.length > 0) getAcc(cellType).dlq += num(d.cnt);
     }
     return [...map.entries()].map(([cell_type, v]) => ({
       cell_type,
@@ -148,26 +199,11 @@
   });
 }
 
-export function readCommittedCellDiffsAdapter(
-  dbPath: string,
-  cellType: string,
-  scopeKey: string,
-): readonly Pick<JournalRow, "target" | "state_diff_json">[] {
-  return withReadonlyCapcliDb(
-    dbPath,
-    (db) =>
-      db
-        .query("SELECT target, state_diff_json FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
-        .all(cellType, scopeKey, scopeKey) as Pick<JournalRow, "target" | "state_diff_json">[],
-  );
-}
-
 export function readCommittedCellJournalRowsAdapter(dbPath: string, cellType: string, scopeKey: string): readonly JournalRow[] {
   return withReadonlyCapcliDb(
     dbPath,
     (db) =>
-      db
-        .query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
-        .all(cellType, scopeKey, scopeKey) as JournalRow[],
+      decodeJournalRows(
+        db.query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)").all(cellType, scopeKey, scopeKey),
+      ),
   );
 }
 
@@ -208,14 +244,13 @@
   }
   params.push(filter.limit);
   const sql = `SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY ingest_ts DESC, seq DESC LIMIT ?`;
-  return withReadonlyCapcliDb(dbPath, (db) => db.query(sql).all(...params) as JournalRow[]);
+  return withReadonlyCapcliDb(dbPath, (db) => decodeJournalRows(db.query(sql).all(...params)));
 }
 
 export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
   return withReadonlyCapcliDb(dbPath, (db) => {
     const row = db
       .query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1")
-      .get(turnId, scopeKey, scopeKey) as JournalRow | null;
-    return row ?? null;
+      .get(turnId, scopeKey, scopeKey);
+    return decodeJournalRow(row);
   });
 }
 
@@ -232,27 +267,27 @@
   }
   return withReadonlyCapcliDb(
     dbPath,
-    (db) => db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params) as JournalRow[],
+    (db) => decodeJournalRows(db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params)),
   );
 }
 
 export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
   return withReadonlyCapcliDb(
     dbPath,
     (db) =>
-      db
-        .query(
-          "SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC",
-        )
-        .all(sessionId, scopeKey, scopeKey) as JournalRow[],
+      decodeJournalRows(
+        db
+          .query(
+            "SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC",
+          )
+          .all(sessionId, scopeKey, scopeKey),
+      ),
   );
 }
 
 export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
   return withReadonlyCapcliDb(dbPath, (db) => {
     const row = db
       .query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1")
-      .get(scopeKey, scopeKey) as JournalRow | null;
-    return row ?? null;
+      .get(scopeKey, scopeKey);
+    return decodeJournalRow(row);
   });
 }
 
@@ -264,26 +299,11 @@
     const rows = db
       .query(
         "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
       )
-      .all(resourceId, resourceId, scopeKey, scopeKey) as { readonly resource_id: string; readonly cnt: number }[];
-    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
+      .all(resourceId, resourceId, scopeKey, scopeKey);
+    const pairs: [string, number][] = [];
+    for (const r of rows) {
+      if (hasProps(r, ["resource_id", "cnt"])) pairs.push([str(r.resource_id), num(r.cnt)]);
+    }
+    return Object.fromEntries(pairs);
   });
 }
-
-export function readPermitForCoverageAdapter(
-  dbPath: string,
-  permitId: string,
-): {
-  readonly id: string;
-  readonly principal: Principal;
-  readonly taint: Taint;
-  readonly scope_key: string;
-  readonly rights_json: string;
-} | null {
-  return withReadonlyCapcliDb(dbPath, (db) => {
-    const row = db.query("SELECT id, principal, taint, scope_key, rights_json FROM permits WHERE id = ? LIMIT 1").get(permitId) as {
-      readonly id: string;
-      readonly principal: Principal;
-      readonly taint: Taint;
-      readonly scope_key: string;
-      readonly rights_json: string;
-    } | null;
-    return row ?? null;
-  });
-}
```

WAIT A SECOND! Check `sqlite.adapter.ts` total lines right after that patch!
- Lines 1–20: imports, RawRow, RawScopeMetaRow (22 lines)
- Lines 23–92: `JOURNAL_OUTCOMES`, helpers, `decodeJournalRow`, `decodeJournalRows` (~70 lines)
- Lines 93–158: `readBaselineCandidates`..`loadOrCreateHmacKeyAdapter` (~65 lines)
- Lines 159–310: `withReadonlyCapcliDb`..`readResourceAmbiguousCountAdapter` (~140 lines)
Total = **~297 lines**! That would EXCEED 250 LOC!
Catching that BEFORE sending Part 3/4 saves us a 250-LOC violation!
Let's split `packages/cli/src/sqlite.adapter.ts` cleanly into:
- `packages/cli/src/sqlite.adapter.ts` (~140 lines): sync cache db (`openRawSyncCacheDbAdapter`, `loadOrCreateHmacKeyAdapter`) + `readCellSummariesAdapter` + `readResourceAmbiguousCountAdapter`
- `packages/cli/src/journal-sqlite.adapter.ts` (~140 lines): `decodeJournalRow` + journal readonly queries (`readCommittedCellJournalRowsAdapter`, `readJournalTurnsAdapter`, `readJournalTurnByIdAdapter`, `readJournalByCorrScopedAdapter`, `readSessionJournalRowsAdapter`, `readLastJournalRowAdapter`)!
OR share `withReadonlyCapcliDb`? Remember `*.adapter.ts` CAN import small DB helper? No, `*.adapter.ts` shouldn't import other `*.adapter.ts` (`project-structure.md`: `*.adapter.ts` only imports `*.types.ts` + external drivers!). `withReadonlyCapcliDb` is literally 5 lines (`new Database(dbPath, { readonly: true }) ... try/finally close`), OR `journal-sqlite.adapter.ts` has its own 5-line `withReadonlyCapcliDb` (no copy-paste bloat, well under 50 tokens!) — and BOTH files are ~140 lines (`<= 250` LOC)!
Wait: let's also check `parseTargetPrefix` inside `sqlite.adapter.ts`: if `readCellSummariesAdapter` stays in `sqlite.adapter.ts` (~135 lines total), and `journal-sqlite.adapter.ts` is ~145 lines total, BOTH files are way below 250 LOC, zero `as` casts, zero dead functions!

Also check `packages/cli/src/flags.core.ts` line count!
Original `flags.core.ts` was 242 lines; our diff replaced `normalizePassthrough` (8 lines) with 6 lines + 1-line import change -> ~240 lines!Wait: what about checking `status` without `--caps`/`--attention` in `extractCapcliShellArgsCore`?
Remember in `flags.core.ts`:
`applyToken` currently lets `VIEW_SYNC_FLAGS` pass for `status` (line 161: `if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status")`), and `assertSyncFlagsAllowedCore` in `dyffr.wire.ts` rejects `status` without `--caps`/`--attention`. What if we add 3 lines in `extractCapcliShellArgsCore`? Still `243` lines (`<= 250`), AND keeps early CLI validation 100% consistent with `assertSyncFlagsAllowedCore`!
Wait: let's check what happens if `status --since tok` is run:
In `flags.core.ts`, `applyToken` builds `acc.passthrough` (`["--since=tok"]`). In `extractCapcliShellArgsCore`:
```ts
if (cmdSpec.verb === "status" && wireArgs["caps"] !== true && wireArgs["attention"] !== true) {
  const bad = acc.passthrough.find((t) => VIEW_SYNC_FLAGS.some((f) => t === f || t.startsWith(`${f}=`)));
  if (bad !== undefined) throw createCapcliError("E_BANNED_FLAG", `flag ${bad.split("=")[0]} requires --caps or --attention on status`);
}
```
Wait: count exact lines of `flags.core.ts`!
Original: 242 lines.
-1 line (removed `normalizePassthrough` gap) + 3 lines (new check) = 244 lines (`<= 250`).
And look at `extractCapcliShellArgsCore` statement count:
Original: ~11 statements. + 2 statements = 13 statements (`<= 35`).

Let's patch Part 3/4 cleanly with `sqlite.adapter.ts` + `journal-sqlite.adapter.ts` split!### Part 3/4: `@capcli/cli` Core & Adapters

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,18 +1,17 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SimulateTurnResult, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type {
   CapsResult,
   DriftEntry,
-  DryRunOutcome,
   FixtureDryRunResult,
   InspectCellResult,
   InspectCellTurnsResult,
   InspectCorrResult,
   InspectResourceResult,
   InspectSessionResult,
   InspectTurnResult,
-  VerbResult,
-} from "./surface.types";
+} from "./projection.types";
+import type { VerbResult } from "./surface.types";
 
 export function utf8ByteLenCore(text: string): number {
   return new TextEncoder().encode(text).byteLength;
@@ -107,7 +106,7 @@
     for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
   }
   if (caps.pending_applies.length > 0) out.push(line(`pending_applies ${caps.pending_applies.length}`, w));
-  const nextCmd = caps.cells[0] !== undefined ? `inspect ${caps.cells[0].id}` : "verify";
+  const nextCmd = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
   out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
@@ -119,7 +118,7 @@
   ];
   if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
   else {
-    out.push(line("handles:  declared | observed", w));
+    out.push(line("handles:  declared / observed", w));
     for (const h of cell.handles) {
       const tr = h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none";
       const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
@@ -130,17 +129,19 @@
   if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
   if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
   out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
   const nextCmd =
-    cell.fixtures[0] !== undefined ? `emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run` : `inspect ${cell.id} --turns`;
+    cell.fixtures[0] !== undefined ? `capcli emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run` : `capcli inspect ${cell.id} --turns`;
   out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
 export function formatInspectCellTurnsCore(res: InspectCellTurnsResult, w: (s: string) => number): string {
   const out = res.turns.map((t) =>
     line(`${t.ingest_ts}  ${t.turn_id}  ${t.outcome}  ${t.error_code ?? "-"}  ${t.target}  ${t.permit_id}`, w),
   );
-  if (res.turns[0] !== undefined) out.push(line(`> next: inspect ${res.turns[0].turn_id}`, w));
-  return out.join("\n") || line("no turns matched", w);
+  const nextCmd = res.turns[0] !== undefined ? `capcli inspect ${res.turns[0].turn_id}` : `capcli inspect ${res.target}`;
+  if (out.length === 0) out.push(line("no turns matched", w));
+  out.push(line(`> next: ${nextCmd}`, w));
+  return out.join("\n");
 }
 
 export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
@@ -160,6 +161,8 @@
     const branch = i === corr.turns.length - 1 ? "└─" : "├─";
     out.push(line(`${branch} ${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`, w));
   }
+  const nextCmd = corr.turns[0] !== undefined ? `capcli inspect ${corr.turns[0].turn_id}` : "capcli status --caps";
+  out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
@@ -178,17 +181,18 @@
   const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
   if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
   if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
-  if (res.last_turn_id !== null) out.push(line(`> next: inspect ${res.last_turn_id}`, w));
+  const nextCmd = res.last_turn_id !== null ? `capcli inspect ${res.last_turn_id}` : "capcli status --caps";
+  out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
 }
 
 export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number): string {
-  if (entries.length === 0) return line("drift: none\n> next: capcli status --caps", w);
+  if (entries.length === 0) return [line("drift: none", w), line("> next: capcli status --caps", w)].join("\n");
   return [...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)), line("> next: capcli verify && capcli apply", w)].join("\n");
 }
 
-export function formatDryRunCore(res: DryRunOutcome | FixtureDryRunResult, w: (s: string) => number): string {
+export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number): string {
   const out = [
     line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
     line(`effects: [${res.effects.map((e) => e.kind).join(", ")}]`, w),
@@ -197,6 +201,7 @@
     out.push(line(res.match ? "match: true  (expect_effects)" : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`, w));
   }
   if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
   out.push(line(`state_modified: false`, w));
+  out.push(line("> next: capcli status --caps", w));
   return out.join("\n");
 }
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -12,7 +12,8 @@
   createCapcliError,
 } from "@capcli/protocol";
 import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
-import type { ExtractedShellArgs, InspectTargetResolution, VerbCommandOptions } from "./surface.types";
+import type { InspectTargetResolution } from "./projection.types";
+import type { ExtractedShellArgs, VerbCommandOptions } from "./surface.types";
 
 const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
 const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
@@ -112,13 +113,17 @@
   const cmdSpec = resolveCommandSpec(argv[0]);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
   const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
-  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs };
-  for (const [posIdx, value] of positional.entries()) {
-    const posKey = cmdSpec.positionalKeys[posIdx];
-    if (posKey !== undefined && wireArgs[posKey] === undefined) wireArgs[posKey] = value;
+  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
+  if (positional.length > openKeys.length) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[openKeys.length]}`);
   }
+  const mapped = positional.map((value, idx) => [openKeys[idx] ?? "", value] as const);
+  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs, ...Object.fromEntries(mapped) };
+  if (cmdSpec.verb === "status" && wireArgs["caps"] !== true && wireArgs["attention"] !== true) {
+    const bad = acc.passthrough.find((t) => VIEW_SYNC_FLAGS.some((f) => t === f || t.startsWith(`${f}=`)));
+    if (bad !== undefined) throw createCapcliError("E_BANNED_FLAG", `flag ${bad.split("=")[0]} is invalid for bare status`);
+  }
   return {
-    passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
+    passthroughArgv: [cmdSpec.verb, ...mapped.map(([k, v]) => `--${k}=${v}`), ...acc.passthrough],
     permitToken: acc.permitToken,
     headers: acc.headers,
     verb: cmdSpec.verb,
@@ -191,14 +196,6 @@
   return val;
 }
 
-function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly string[], flags: readonly string[]): readonly string[] {
-  if (positional.length > cmdSpec.positionalKeys.length) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
-  }
-  const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
-  return [cmdSpec.verb, ...commandArgs, ...flags];
-}
-
 function resolveCommandSpec(first: string | undefined): CliCommandSpec {
   const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
@@ -234,7 +231,7 @@
   return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
 }
 
-const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["corr", "view", "resource_meta", "view_meta"];
+const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["turn", "corr", "session", "view", "resource_meta", "view_meta"];
 
 export function assertSyncFlagsAllowedCore(
   verb: CapcliVerb,
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -4,9 +4,12 @@
   EXIT_CODES,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
+  type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
   createCapcliError,
+  extractPartitionBy,
+  parseTargetPrefix,
 } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type { ViewOptions } from "@dyffr/codec";
@@ -54,51 +57,26 @@
   return typeof cur === "string" && cur.length > 0 ? cur : undefined;
 }
 
-function resolveCellRefKey(cellObj: JcsObject, keyCell: string, payload: JcsObject): string | undefined {
-  const refs = cellObj["refs"];
-  if (!Array.isArray(refs)) return undefined;
-  for (const item of refs) {
-    if (isJcsObject(item) && item["target_cell"] === keyCell && typeof item["path"] === "string") {
-      const hit = resolvePayloadPath(payload, item["path"]);
-      if (hit !== undefined) return hit;
-    }
-  }
-  return undefined;
-}
-
-function resolvePartitionField(cellObj: JcsObject, payload: JcsObject): string | undefined {
-  const conc = cellObj["concurrency"];
-  if (typeof conc !== "string") return undefined;
-  const match = /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(conc);
-  const col = match?.[1];
-  const val = col !== undefined ? payload[col] : undefined;
-  return typeof val === "string" && val.length > 0 ? val : undefined;
-}
-
 export function extractFenceTargetKeyCore(
   target: string,
   payload: JcsObject,
   viewEntry: RegistryViewEntry,
-  parsedRegistry: JcsObject | null,
+  registry: RegistryJson | null,
 ): string {
-  const dot = target.indexOf(".");
-  const cellPart = dot === -1 ? target : target.slice(0, dot);
-  const colon = cellPart.indexOf(":");
-  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
-  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
-  const cells = parsedRegistry !== null && isJcsObject(parsedRegistry["cells"]) ? parsedRegistry["cells"] : null;
-  const cellObj = cells !== null && isJcsObject(cells[cellId]) ? cells[cellId] : null;
-  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== cellId && cellObj !== null) {
-    const refKey = resolveCellRefKey(cellObj, viewEntry.key_cell, payload);
+  if (target.length === 0) return target;
+  const parsed = parseTargetPrefix(target);
+  const cell = registry?.cells[parsed.cellId];
+  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
+    const refEdge = cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
+    const refKey = refEdge !== undefined ? resolvePayloadPath(payload, refEdge.path) : undefined;
     if (refKey !== undefined) return refKey;
   }
-  if (explicitKey !== undefined) return explicitKey;
-  if (cellObj !== null) {
-    const partKey = resolvePartitionField(cellObj, payload);
-    if (partKey !== undefined) return partKey;
+  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
+  if (cell !== undefined) {
+    const partCol = extractPartitionBy(cell.concurrency);
+    const partVal = partCol !== null ? payload[partCol] : undefined;
+    if (typeof partVal === "string" && partVal.length > 0) return partVal;
   }
   return target;
 }
@@ -166,7 +144,8 @@
     };
   }
   const nextCmd = failure.diagnostic.next_command;
-  const hint = nextCmd !== undefined && nextCmd.startsWith("inspect ") ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
+  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
+  const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
   const err = buildErr(failure.diagnostic.code, hint, traceId, false);
   const frame = failFrame(
     formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import { type RegistryJson, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import {
   type AuthzIdentity,
   type EntityPolicyConfig,
@@ -22,49 +22,12 @@
   return id;
 }
 
-const COL_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
-const FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
-
-const strList = (raw: JsonValue | undefined): readonly string[] =>
-  raw !== undefined && isJsonArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
-
-function parseViewColumns(raw: JsonValue | undefined, viewId: string): readonly RegistryViewColumn[] {
-  if (raw === undefined || !isJsonArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid columns for view ${viewId}`);
-  return raw.map((item) => {
-    if (!isJsonObject(item) || typeof item["name"] !== "string") {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column spec in view ${viewId}`);
-    }
-    const colType = typeof item["type"] === "string" ? COL_TYPES.find((t) => t === item["type"]) : undefined;
-    const fieldClass = typeof item["field_class"] === "string" ? FIELD_CLASSES.find((f) => f === item["field_class"]) : undefined;
-    if (colType === undefined || fieldClass === undefined) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column metadata in view ${viewId}`);
-    }
-    return { name: item["name"], type: colType, field_class: fieldClass };
-  });
-}
-
-export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
-  if (registryJson === null) {
+export function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
+  if (registry === null) {
     throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
   }
-  const parsed = parseJsonValue(registryJson);
-  const viewsRaw = isJsonObject(parsed) ? parsed["views"] : undefined;
-  const views = viewsRaw !== undefined && isJsonObject(viewsRaw) ? viewsRaw : null;
-  const entry = views !== null ? views[viewId] : undefined;
-  if (entry === undefined || !isJsonObject(entry) || typeof entry["key_col"] !== "string") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
-  }
-  const keyCell = typeof entry["key_cell"] === "string" ? entry["key_cell"] : undefined;
-  const priorityCol = typeof entry["priority_col"] === "string" ? entry["priority_col"] : undefined;
-  return {
-    key_col: entry["key_col"],
-    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
-    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
-    optional_params: strList(entry["optional_params"]),
-    fence_cols: strList(entry["fence_cols"]),
-    columns: parseViewColumns(entry["columns"], viewId),
-  };
+  const entry = registry.views[viewId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
+  return entry;
 }
 export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -1,10 +1,9 @@
 import { Database } from "bun:sqlite";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
-import type { JournalRow } from "@capcli/engine";
-import type { JournalOutcome, Principal, Taint } from "@capcli/protocol";
+import { parseTargetPrefix } from "@capcli/protocol";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
-import type { LiveCellSummary } from "./surface.types";
+import type { LiveCellSummary } from "./projection.types";
 
 interface RawRow {
   readonly scope: string;
@@ -20,14 +19,20 @@
   readonly meta_json: string;
 }
 
+const str = (v: unknown): string => (typeof v === "string" ? v : "");
+const num = (v: unknown): number => (typeof v === "number" ? v : 0);
+
+function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
+  return typeof value === "object" && value !== null && keys.every((k) => k in value);
+}
+
 function isRawRow(value: unknown): value is RawRow {
-  const RAW_COLUMNS = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
-  return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
+  return hasProps(value, ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]);
 }
 
 function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
-  const META_COLUMNS = ["scope", "meta_json"];
-  return typeof value === "object" && value !== null && META_COLUMNS.every((col) => col in value);
+  return hasProps(value, ["scope", "meta_json"]);
 }
 
 function readBaselineCandidates(
@@ -117,10 +122,10 @@
     const cellRows = db
       .query(
         "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
       )
-      .all(scopeKey, scopeKey) as { readonly cell_type: string; readonly status: string; readonly cnt: number }[];
+      .all(scopeKey, scopeKey);
     const dlqRows = db
       .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
-      .all(scopeKey, scopeKey) as { readonly target: string; readonly cnt: number }[];
+      .all(scopeKey, scopeKey);
     const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
     const getAcc = (cellType: string) => {
       let acc = map.get(cellType);
@@ -130,14 +135,15 @@
       }
       return acc;
     };
     for (const r of cellRows) {
-      const acc = getAcc(r.cell_type);
-      acc.rows += r.cnt;
-      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
-      if (r.status === "quarantined") acc.quarantined += r.cnt;
+      if (!hasProps(r, ["cell_type", "status", "cnt"])) continue;
+      const acc = getAcc(str(r.cell_type));
+      acc.rows += num(r.cnt);
+      acc.statuses[str(r.status)] = (acc.statuses[str(r.status)] ?? 0) + num(r.cnt);
+      if (r.status === "quarantined") acc.quarantined += num(r.cnt);
     }
     for (const d of dlqRows) {
-      const cellType = d.target.split(".")[0]?.split(":")[0] ?? "";
-      if (cellType.length > 0) getAcc(cellType).dlq += d.cnt;
+      if (!hasProps(d, ["target", "cnt"])) continue;
+      const cellType = parseTargetPrefix(str(d.target)).cellId;
+      if (cellType.length > 0) getAcc(cellType).dlq += num(d.cnt);
     }
     return [...map.entries()].map(([cell_type, v]) => ({
       cell_type,
@@ -148,142 +154,17 @@
   });
 }
 
-export function readCommittedCellDiffsAdapter(
-  dbPath: string,
-  cellType: string,
-  scopeKey: string,
-): readonly Pick<JournalRow, "target" | "state_diff_json">[] {
-  return withReadonlyCapcliDb(
-    dbPath,
-    (db) =>
-      db
-        .query("SELECT target, state_diff_json FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
-        .all(cellType, scopeKey, scopeKey) as Pick<JournalRow, "target" | "state_diff_json">[],
-  );
-}
-
-export function readCommittedCellJournalRowsAdapter(dbPath: string, cellType: string, scopeKey: string): readonly JournalRow[] {
-  return withReadonlyCapcliDb(
-    dbPath,
-    (db) =>
-      db
-        .query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
-        .all(cellType, scopeKey, scopeKey) as JournalRow[],
-  );
-}
-
-export function readJournalTurnsAdapter(
-  dbPath: string,
-  filter: {
-    readonly cellType?: string | undefined;
-    readonly permitId?: string | undefined;
-    readonly scopeKey: string;
-    readonly sinceTs?: number | undefined;
-    readonly outcome?: JournalOutcome | undefined;
-    readonly sessionId?: string | undefined;
-    readonly limit: number;
-  },
-): readonly JournalRow[] {
-  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
-  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
-  if (filter.cellType !== undefined) {
-    clauses.push("cell_type = ?");
-    params.push(filter.cellType);
-  }
-  if (filter.permitId !== undefined) {
-    clauses.push("permit_id = ?");
-    params.push(filter.permitId);
-  }
-  if (filter.sinceTs !== undefined) {
-    clauses.push("ingest_ts >= ?");
-    params.push(filter.sinceTs);
-  }
-  if (filter.outcome !== undefined) {
-    clauses.push("outcome = ?");
-    params.push(filter.outcome);
-  }
-  if (filter.sessionId !== undefined) {
-    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
-    params.push(filter.sessionId);
-  }
-  params.push(filter.limit);
-  const sql = `SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY ingest_ts DESC, seq DESC LIMIT ?`;
-  return withReadonlyCapcliDb(dbPath, (db) => db.query(sql).all(...params) as JournalRow[]);
-}
-
-export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
-  return withReadonlyCapcliDb(dbPath, (db) => {
-    const row = db
-      .query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1")
-      .get(turnId, scopeKey, scopeKey) as JournalRow | null;
-    return row ?? null;
-  });
-}
-
-export function readJournalByCorrScopedAdapter(
-  dbPath: string,
-  corrId: string,
-  scopeKey: string,
-  sessionId?: string,
-): readonly JournalRow[] {
-  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
-  const params: string[] = [corrId, scopeKey, scopeKey];
-  if (sessionId !== undefined) {
-    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
-    params.push(sessionId);
-  }
-  return withReadonlyCapcliDb(
-    dbPath,
-    (db) => db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params) as JournalRow[],
-  );
-}
-
-export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
-  return withReadonlyCapcliDb(
-    dbPath,
-    (db) =>
-      db
-        .query(
-          "SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC",
-        )
-        .all(sessionId, scopeKey, scopeKey) as JournalRow[],
-  );
-}
-
-export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
-  return withReadonlyCapcliDb(dbPath, (db) => {
-    const row = db
-      .query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1")
-      .get(scopeKey, scopeKey) as JournalRow | null;
-    return row ?? null;
-  });
-}
-
 export function readResourceAmbiguousCountAdapter(
   dbPath: string,
   resourceId: string | null,
   scopeKey: string,
 ): Readonly<Record<string, number>> {
   return withReadonlyCapcliDb(dbPath, (db) => {
     const rows = db
       .query(
         "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
       )
-      .all(resourceId, resourceId, scopeKey, scopeKey) as { readonly resource_id: string; readonly cnt: number }[];
-    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
-  });
-}
-
-export function readPermitForCoverageAdapter(
-  dbPath: string,
-  permitId: string,
-): {
-  readonly id: string;
-  readonly principal: Principal;
-  readonly taint: Taint;
-  readonly scope_key: string;
-  readonly rights_json: string;
-} | null {
-  return withReadonlyCapcliDb(dbPath, (db) => {
-    const row = db.query("SELECT id, principal, taint, scope_key, rights_json FROM permits WHERE id = ? LIMIT 1").get(permitId) as {
-      readonly id: string;
-      readonly principal: Principal;
-      readonly taint: Taint;
-      readonly scope_key: string;
-      readonly rights_json: string;
-    } | null;
-    return row ?? null;
+      .all(resourceId, resourceId, scopeKey, scopeKey);
+    const pairs: [string, number][] = [];
+    for (const r of rows) {
+      if (hasProps(r, ["resource_id", "cnt"])) pairs.push([str(r.resource_id), num(r.cnt)]);
+    }
+    return Object.fromEntries(pairs);
   });
 }
--- /dev/null
+++ b/packages/cli/src/journal-sqlite.adapter.ts
@@ -0,0 +1,144 @@
+import { Database } from "bun:sqlite";
+import type { JournalRow } from "@capcli/engine";
+import type { JournalOutcome } from "@capcli/protocol";
+
+const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
+  "committed",
+  "denied",
+  "cell_fault",
+  "engine_fault",
+  "cancelled",
+  "cancelled_revoked",
+  "dlq",
+  "expired",
+  "ambiguous",
+];
+
+const JOURNAL_COLS = [
+  "seq",
+  "turn_id",
+  "signal_id",
+  "corr_id",
+  "target",
+  "cell_type",
+  "partition_key",
+  "scope_key",
+  "permit_id",
+  "audit_meta_json",
+  "input_json",
+  "pre_state_json",
+  "prefetched_json",
+  "ctx_ts",
+  "outcome",
+  "duration_ms",
+  "attempts",
+  "budget_spent",
+  "error_code",
+  "state_diff_json",
+  "effects_json",
+  "logs_json",
+  "ingest_ts",
+] as const;
+
+const str = (v: unknown): string => (typeof v === "string" ? v : "");
+const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
+const num = (v: unknown): number => (typeof v === "number" ? v : 0);
+
+function decodeJournalRow(value: unknown): JournalRow | null {
+  if (typeof value !== "object" || value === null) return null;
+  const entries = new Map(Object.entries(value));
+  if (!JOURNAL_COLS.every((k) => entries.has(k))) return null;
+  const outcome = JOURNAL_OUTCOMES.find((o) => o === entries.get("outcome"));
+  if (outcome === undefined) return null;
+  return {
+    seq: num(entries.get("seq")),
+    turn_id: str(entries.get("turn_id")),
+    signal_id: str(entries.get("signal_id")),
+    corr_id: str(entries.get("corr_id")),
+    target: str(entries.get("target")),
+    cell_type: str(entries.get("cell_type")),
+    partition_key: str(entries.get("partition_key")),
+    scope_key: str(entries.get("scope_key")),
+    permit_id: str(entries.get("permit_id")),
+    audit_meta_json: optStr(entries.get("audit_meta_json")),
+    input_json: str(entries.get("input_json")),
+    pre_state_json: optStr(entries.get("pre_state_json")),
+    prefetched_json: optStr(entries.get("prefetched_json")),
+    ctx_ts: num(entries.get("ctx_ts")),
+    outcome,
+    duration_ms: num(entries.get("duration_ms")),
+    attempts: num(entries.get("attempts")),
+    budget_spent: num(entries.get("budget_spent")),
+    error_code: optStr(entries.get("error_code")),
+    state_diff_json: optStr(entries.get("state_diff_json")),
+    effects_json: str(entries.get("effects_json")),
+    logs_json: str(entries.get("logs_json")),
+    ingest_ts: num(entries.get("ingest_ts")),
+  };
+}
+
+function decodeRows(rows: readonly unknown[]): readonly JournalRow[] {
+  return rows.flatMap((row) => {
+    const decoded = decodeJournalRow(row);
+    return decoded !== null ? [decoded] : [];
+  });
+}
+
+function withReadonlyDb<T>(dbPath: string, fn: (db: Database) => T): T {
+  const db = new Database(dbPath, { readonly: true });
+  try {
+    return fn(db);
+  } finally {
+    db.close();
+  }
+}
+
+export function readCommittedCellJournalRowsAdapter(dbPath: string, cellType: string, scopeKey: string): readonly JournalRow[] {
+  return withReadonlyDb(dbPath, (db) =>
+    decodeRows(db.query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)").all(cellType, scopeKey, scopeKey)),
+  );
+}
+
+export function readJournalTurnsAdapter(
+  dbPath: string,
+  filter: {
+    readonly cellType?: string | undefined;
+    readonly permitId?: string | undefined;
+    readonly scopeKey: string;
+    readonly sinceTs?: number | undefined;
+    readonly outcome?: JournalOutcome | undefined;
+    readonly sessionId?: string | undefined;
+    readonly limit: number;
+  },
+): readonly JournalRow[] {
+  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
+  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
+  if (filter.cellType !== undefined) {
+    clauses.push("cell_type = ?");
+    params.push(filter.cellType);
+  }
+  if (filter.permitId !== undefined) {
+    clauses.push("permit_id = ?");
+    params.push(filter.permitId);
+  }
+  if (filter.sinceTs !== undefined) {
+    clauses.push("ingest_ts >= ?");
+    params.push(filter.sinceTs);
+  }
+  if (filter.outcome !== undefined) {
+    clauses.push("outcome = ?");
+    params.push(filter.outcome);
+  }
+  if (filter.sessionId !== undefined) {
+    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
+    params.push(filter.sessionId);
+  }
+  params.push(filter.limit);
+  const sql = `SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY ingest_ts DESC, seq DESC LIMIT ?`;
+  return withReadonlyDb(dbPath, (db) => decodeRows(db.query(sql).all(...params)));
+}
+
+export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
+  return withReadonlyDb(dbPath, (db) => decodeJournalRow(db.query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1").get(turnId, scopeKey, scopeKey)));
+}
+
+export function readJournalByCorrScopedAdapter(dbPath: string, corrId: string, scopeKey: string, sessionId?: string): readonly JournalRow[] {
+  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
+  const params: string[] = [corrId, scopeKey, scopeKey];
+  if (sessionId !== undefined) {
+    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
+    params.push(sessionId);
+  }
+  return withReadonlyDb(dbPath, (db) => decodeRows(db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params)));
+}
+
+export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
+  return withReadonlyDb(dbPath, (db) =>
+    decodeRows(
+      db.query("SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC").all(sessionId, scopeKey, scopeKey),
+    ),
+  );
+}
+
+export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
+  return withReadonlyDb(dbPath, (db) => decodeJournalRow(db.query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1").get(scopeKey, scopeKey)));
+}
```

Ready for **Part 4/4** when you say go.




### Part 4/4: `@capcli/cli` Wire Layer

```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -7,7 +7,6 @@
   DaemonHandle,
   DaemonStartOptions,
   ParsedCommand,
-  RpcFrame,
   RpcServerHandle,
   SurfaceContext,
   VerbCommandOptions,
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -208,13 +208,14 @@
   entry: RegistryViewEntry,
   principal: string,
   scopeKey: string,
+  params: JsonObject,
   crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
   activeBundleSha: string,
   syncDb: SyncDbHandle,
   loadSnapshot: () => SyncSnapshotPayload,
 ): Promise<EmitPreFlightResult> {
-  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, {}, crypto);
+  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, params, crypto);
   await assertScopeCompatible({
     tokenScope: tok.scope,
     defaultReadScope: meta.scope,
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -1,10 +1,12 @@
-import { readActiveBundle } from "@capcli/engine";
+import { readActiveBundle, readActiveRegistry } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type CapcliTransportVerb,
   type JcsObject,
   type JcsValue,
+  type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
+  parseTargetPrefix,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
@@ -13,14 +15,14 @@
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
 import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
 import { readPayloadFileSafeAdapter } from "./fs.adapter";
-import { toJcsObjectCore } from "./registry-projection.core";
+import { toJcsObjectCore } from "./caps-projection.core";
 import { buildCapsSnapshot } from "./registry-projection.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";
 import { executeWorkspaceView } from "./views.wire";
 
-function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
-  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
+function resolveRegisteredViewEntry(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
+  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
 }
 
 function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
@@ -89,8 +91,8 @@
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
-  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
-  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
+  const { meta } = readActiveBundle(deps.store);
+  const viewEntry = resolveRegisteredViewEntry(readActiveRegistry(deps.store), viewId);
   const rawParams = input.args["params"];
   let explicitParams: JsonObject = {};
   if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
@@ -177,27 +179,23 @@
   fixtureName: JcsValue | undefined,
   target: string,
   workspaceDir: string,
-  parsedRegistry: JcsObject | null,
+  registry: RegistryJson | null,
 ): JcsObject {
   if (typeof rawPayload === "string" && rawPayload.length > 0) {
     const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
     const parsed = parseJcs(text);
     return isJcsObject(parsed) ? parsed : {};
   }
   if (isJcsObject(rawPayload)) return rawPayload;
-  if (typeof fixtureName === "string" && parsedRegistry !== null && isJcsObject(parsedRegistry["cells"])) {
-    const cellId = target.split(".")[0]?.split(":")[0] ?? "";
-    const cell = parsedRegistry["cells"][cellId];
-    const fixtures = isJcsObject(cell) && Array.isArray(cell["fixtures"]) ? cell["fixtures"] : [];
-    const hit = fixtures.find((f) => isJcsObject(f) && f["name"] === fixtureName);
-    if (isJcsObject(hit) && isJcsObject(hit["payload"])) return hit["payload"];
+  if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
+    const hit = registry.cells[parseTargetPrefix(target).cellId]?.fixtures.find((f) => f.name === fixtureName);
+    if (hit !== undefined && isJcsObject(hit.payload)) return hit.payload;
   }
   return {};
 }
 
 export async function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   principal: string,
   scopeKey: string,
 ): Promise<EmitPreFlightResult> {
-  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
+  const { meta } = readActiveBundle(deps.store);
+  const registry = readActiveRegistry(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
-  const registryParsed = activeBundle !== null ? parseJcs(activeBundle.registry_json) : null;
-  const parsedRegistry = registryParsed !== null && isJcsObject(registryParsed) ? registryParsed : null;
-  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, parsedRegistry);
+  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, registry);
   const tok = parseToken(input.sync.ifState ?? "");
   if (tok.scope === null || tok.scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
@@ -211,15 +209,16 @@
     if (scopeMeta.command === "caps") {
       throw new ViewSigError("SCOPE_MISMATCH", "status --caps token cannot be used as --if-state fence");
     }
-    const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
-    const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, isJcsObject(parsedRegistry) ? parsedRegistry : null);
+    const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
+    const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
     const scopedParams = extractScopeParams(scopeMeta);
     return await checkEmitIfState(
       tok,
       scopeMeta,
       viewEntry,
       principal,
       scopeKey,
+      scopedParams,
       buildSyncCryptoProvider(deps.syncDb),
       targetKey,
       viewEntry.fence_cols,
--- a/packages/cli/src/archive.wire.ts
+++ b/packages/cli/src/archive.wire.ts
@@ -1,12 +1,15 @@
-import type { JcsValue, SourceArchive } from "@capcli/protocol";
+import { putBlob } from "@capcli/engine";
+import type { EngineStoreHandle, JcsObject, JcsValue, SourceArchive } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import { normalizeWorktreeArchiveCore, validateBundleExportFilesCore } from "./archive.core";
+import { decodeBase64Core, encodeBase64Core, normalizeWorktreeArchiveCore, validateBundleExportFilesCore } from "./archive.core";
 import {
+  readOptionalTextFileAdapter,
   readPayloadFileSafeAdapter,
   readWorktreeBlobSafeAdapter,
   walkWorktreeSafeAdapter,
   writeBinaryFileAdapter,
   writeBundleFilesAdapter,
 } from "./fs.adapter";
+import { parseSystemBlobPolicyCore } from "./scaffold.core";
 
 export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
   return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
@@ -23,6 +26,38 @@
   return value;
 }
 
+export async function resolveBlobRefsAsync(
+  value: JcsValue,
+  readAndUpload: (blobPath: string) => Promise<string>,
+): Promise<JcsValue> {
+  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
+  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
+  if (isJcsObject(value)) {
+    const entries = await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const));
+    return Object.fromEntries(entries);
+  }
+  return value;
+}
+
+export function readWorkspaceBlobPolicy(workspaceDir: string) {
+  return parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
+}
+
+export function uploadWorkspaceBlob(
+  store: EngineStoreHandle,
+  workspaceDir: string,
+  scopeKey: string,
+  bytes: Uint8Array,
+  mime = "application/octet-stream",
+): string {
+  const policy = readWorkspaceBlobPolicy(workspaceDir);
+  return putBlob(store, scopeKey, bytes, mime, policy.allowedMime, policy.maxUploadBytes, policy.strictBlobIsolation);
+}
+
+export function encodeTransportArchive(archive: SourceArchive): JcsObject {
+  return { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })) };
+}
+
+export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
+  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
+  const entries = rawArchive["entries"]
+    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
+    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
+  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
+}
+
 export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
   const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
   const parsed = parseJcs(text);
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,17 +1,16 @@
 import {
   admitSignal,
+  assertAgentIntent,
   assertEnvMatch,
   hydrateBundleArtifacts,
   narrowScopeKey,
-  putBlob,
+  parseRegistryJson,
   readActiveBundle,
   replayDlqSignal,
   simulateTurn,
   upcastFixtureInput,
   waitCorrSettled,
 } from "@capcli/engine";
-import { parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
-  FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
   type RegistryCellEntry,
@@ -23,44 +22,38 @@
   type SchemaNode,
   type TurnViewData,
   createCapcliError,
+  extractPartitionBy,
+  parseCellRef,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import { assertResolvedPayloadCore } from "./archive.core";
-import { resolveClientPayloadInput } from "./archive.wire";
-import { resolveSessionIdCore } from "./flags.core";
+import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
+import { toJcsObjectCore } from "./caps-projection.core";
 import { formatDryRunCore } from "./format.core";
-import { fileExistsAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
-import { extractPartitionByCore, projectDryRunMatch, toJcsObjectCore } from "./registry-projection.core";
-import { parseSystemBlobPolicyCore } from "./scaffold.core";
-import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
+import { fileExistsAdapter } from "./fs.adapter";
+import { projectDryRunMatch } from "./inspect-projection.core";
+import { newTraceIdAdapter, stringWidthAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
 function resolveEmitTarget(
   registry: RegistryJson | null,
   target: string,
   env: string,
   confirm: boolean,
 ): { readonly schema: SchemaNode; readonly requireClean: boolean } {
-  if (target.startsWith("io.")) {
+  const parsed = parseSignalTarget(target);
+  if (parsed.kind === "io") {
     if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
-    const parts = target.split(".");
-    const opSpec = parts[1] !== undefined && parts[2] !== undefined ? registry?.resources[parts[1]]?.operations[parts[2]] : undefined;
+    const opSpec = parsed.resourceId !== undefined && parsed.op !== undefined ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
     if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
     return { schema: opSpec.req, requireClean: true };
   }
-  const dot = target.indexOf(".");
-  if (dot <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${target}`);
-  const cellRaw = target.slice(0, dot);
-  const colon = cellRaw.indexOf(":");
-  const cellId = colon === -1 ? cellRaw : cellRaw.slice(0, colon);
-  const msgName = target.slice(dot + 1);
-  const cellEntry = registry?.cells[cellId];
-  const msgSpec = cellEntry?.messages[msgName];
+  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
   if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown emit target ${target}`);
   return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
 }
 
 async function runReplayDlq(
   store: EngineStoreHandle,
   auth: AuthenticatedPermit,
   env: RuntimeEnv,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
-  assertAgentIntent(auth, "dlq", env, opts);
+  assertAgentIntent(auth.principal, env, opts.intent, false);
   if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
   const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
   const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun));
@@ -71,44 +64,25 @@
   };
 }
 
-function assertAgentIntent(auth: { readonly principal: string }, target: string, env: RuntimeEnv, opts: VerbCommandOptions): void {
-  if (auth.principal !== "agent") return;
-  if (env === "dev" || (env !== "prod" && !target.startsWith("io."))) return;
-  if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/non-dev io emit requires --intent <= 120 chars");
-  }
-}
-
 function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
   if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
-  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
-  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) =>
-    putBlob(
-      store,
-      scopeKey,
-      bytes,
-      "application/octet-stream",
-      blobPolicy.allowedMime,
-      blobPolicy.maxUploadBytes,
-      blobPolicy.strictBlobIsolation,
-    ),
-  );
+  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes));
 }
 
 function resolveFixtureTarget(
   registry: RegistryJson,
   rawTarget: string,
   fixtureName: string,
 ): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
-  const dot = rawTarget.indexOf(".");
-  const cellPart = dot === -1 ? rawTarget : rawTarget.slice(0, dot);
-  const explicitMsg = dot === -1 ? undefined : rawTarget.slice(dot + 1);
-  const colon = cellPart.indexOf(":");
-  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
-  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
+  const colon = rawTarget.indexOf(":");
+  const dot = rawTarget.lastIndexOf(".");
+  const headRef = parseCellRef(rawTarget.split(".")[0] ?? rawTarget);
+  const tailMsg = dot > 0 ? rawTarget.slice(dot + 1) : "";
+  const hasMsg = dot > 0 && (colon === -1 || (tailMsg.length > 0 && tailMsg in (registry.cells[headRef.cellId]?.messages ?? {})));
+  const parsed = hasMsg ? parseSignalTarget(rawTarget) : { ...parseCellRef(rawTarget), msgName: "" };
+  const cellId = parsed.cellId;
   const cellEntry = registry.cells[cellId];
   if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
   const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
   if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
-  if (explicitMsg !== undefined && explicitMsg !== fixture.message) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${explicitMsg} mismatches fixture ${fixture.message}`);
+  if (parsed.msgName.length > 0 && parsed.msgName !== fixture.message) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${parsed.msgName} mismatches fixture ${fixture.message}`);
   }
-  const partitionBy = extractPartitionByCore(cellEntry.concurrency);
-  let partitionKey = explicitKey;
+  const partitionBy = extractPartitionBy(cellEntry.concurrency);
+  let partitionKey = parsed.partitionKey;
   if (partitionKey === undefined && partitionBy !== null) {
     const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
     if (typeof fromPayload !== "string" || fromPayload.length === 0) {
@@ -132,6 +106,96 @@
   return bundleDir;
 }
 
+async function runDryRunEmit(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  auth: AuthenticatedPermit,
+  bundleSha: string,
+  scopeKey: string,
+  effectiveTarget: string,
+  payload: JcsValue,
+  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
+  let preStateOverride: JcsValue | undefined;
+  let preStateSource: "override" | "fixture" | undefined;
+  if (opts.state !== undefined) {
+    preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store);
+    preStateSource = "override";
+  } else if (fixResolved !== null) {
+    preStateOverride = fixResolved.fixture.state;
+    preStateSource = "fixture";
+  }
+  const sim = await simulateTurn(store, bundleDir, {
+    target: effectiveTarget,
+    payload,
+    permitId: auth.id,
+    scopeKey,
+    taint: fixResolved?.fixture.taint ?? auth.taint,
+    preStateOverride,
+    preStateSource,
+    prefetchedOverride: fixResolved !== null ? toDryRunPrefetchedViews(fixResolved.fixture.prefetched ?? {}) : undefined,
+    sourceSchemaVer: fixResolved?.fixture.schema_ver,
+    expectedEpoch: opts.expectedEpoch,
+    tsOverride: fixResolved?.fixture.ts,
+  });
+  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
+  const text = formatDryRunCore(outcome, stringWidthAdapter);
+  return {
+    verb: "emit",
+    stateModified: false,
+    data: toJcsObjectCore(outcome),
+    syncFrame: { kind: "snapshot", token: null, text, json: JSON.stringify(outcome) },
+    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
+  };
+}
+
+async function runLiveEmit(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  auth: AuthenticatedPermit,
+  env: RuntimeEnv,
+  registry: RegistryJson,
+  bundleSha: string,
+  scopeKey: string,
+  effectiveTarget: string,
+  payload: JcsValue,
+  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline; start capcli up before emit --wait", "caller", undefined, undefined, "capcli up");
+  }
+  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
+  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
+  let admittedPayload = payload;
+  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
+    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
+    const upcasted = await upcastFixtureInput(bundleDir, fixResolved.fixture.schema_ver, fixResolved.cellEntry.schema_ver, fixResolved.fixture.message, null, payload, DEFAULT_SYSTEM_LIMITS.timeout_ms);
+    admittedPayload = upcasted.payload;
+  }
+  const auditObj = { ...(opts.intent !== undefined ? { intent: opts.intent } : {}), ...(opts.session !== undefined ? { session_id: opts.session } : {}) };
+  const emitted = admitSignal(store, {
+    target: effectiveTarget,
+    payload: admittedPayload,
+    schema: targetSpec.schema,
+    permitId: auth.id,
+    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
+    corrId: opts.corrId,
+    taint: auth.taint,
+    requireClean: targetSpec.requireClean,
+    scopeKey,
+    dedupKey: opts.dedupKey,
+    precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
+    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
+  });
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
+  return {
+    verb: "emit",
+    stateModified: emitted.state_modified,
+    data: waitStatus !== undefined ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus } : { signal_id: emitted.signal_id, corr_id: emitted.corr_id },
+    nextCommand: "capcli status --caps",
+  };
+}
+
 export async function runEmitVerb(
   store: EngineStoreHandle,
   target: string,
@@ -152,95 +216,10 @@
   const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
   const payload =
     fixResolved !== null ? fixResolved.fixture.payload : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store);
   if (opts.dryRun) {
-    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
-    let preStateOverride: JcsValue | undefined;
-    if (opts.state !== undefined) {
-      preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store);
-    } else if (fixResolved !== null) {
-      preStateOverride = fixResolved.fixture.state;
-    }
-    let preStateSource: "override" | "fixture" | undefined;
-    if (opts.state !== undefined) {
-      preStateSource = "override";
-    } else if (fixResolved !== null) {
-      preStateSource = "fixture";
-    }
-    const sim = await simulateTurn(store, bundleDir, {
-      target: effectiveTarget,
-      payload,
-      permitId: auth.id,
-      scopeKey,
-      taint: fixResolved?.fixture.taint ?? auth.taint,
-      preStateOverride,
-      preStateSource,
-      prefetchedOverride: fixResolved !== null ? toDryRunPrefetchedViews(fixResolved.fixture.prefetched ?? {}) : undefined,
-      sourceSchemaVer: fixResolved?.fixture.schema_ver,
-      expectedEpoch: opts.expectedEpoch,
-      tsOverride: fixResolved?.fixture.ts,
-    });
-    const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
-    const text = formatDryRunCore(outcome, stringWidthAdapter);
-    return {
-      verb: "emit",
-      stateModified: false,
-      data: toJcsObjectCore(outcome),
-      syncFrame: { kind: "snapshot", token: null, text, json: JSON.stringify(outcome) },
-      nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
-    };
+    return runDryRunEmit(store, ctx, auth, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
   }
-  if (opts.wait && ctx.endpoint === undefined) {
-    throw createCapcliError(
-      "E_NEEDS_INPUT",
-      "daemon offline; start capcli up before emit --wait",
-      "caller",
-      undefined,
-      undefined,
-      "capcli up",
-    );
-  }
-  assertAgentIntent(auth, effectiveTarget, env, opts);
-  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
-  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
-  let admittedPayload = payload;
-  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
-    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
-    admittedPayload = (
-      await upcastFixtureInput(
-        bundleDir,
-        fixResolved.fixture.schema_ver,
-        fixResolved.cellEntry.schema_ver,
-        fixResolved.fixture.message,
-        null,
-        payload,
-        DEFAULT_SYSTEM_LIMITS.timeout_ms,
-      )
-    ).payload;
-  }
-  const auditObj = {
-    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
-    ...(session !== undefined ? { session_id: session } : {}),
-  };
-  const emitted = admitSignal(store, {
-    target: effectiveTarget,
-    payload: admittedPayload,
-    schema: targetSpec.schema,
-    permitId: auth.id,
-    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
-    corrId: opts.corrId,
-    taint: auth.taint,
-    requireClean: targetSpec.requireClean,
-    scopeKey,
-    dedupKey: opts.dedupKey,
-    precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
-    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
-  });
-  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
-  const data =
-    waitStatus !== undefined
-      ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
-      : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
-  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status --caps" };
+  return runLiveEmit(store, ctx, auth, env, registry, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
 }
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -11,13 +11,12 @@
   listPermits,
   narrowScopeKey,
   putBlob,
-  readActiveBundle,
+  readActiveRegistry,
   reconcileAmbiguousIo,
   repairQuarantinedCell,
   resolveVaultSecrets,
   restoreFromSnapshot,
   revokePermit,
   setVaultSecret,
 } from "@capcli/engine";
-import { parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type DataSubcommand,
@@ -25,13 +24,14 @@
   type PermitGrantInput,
   type PermitSubcommand,
   type VaultRef,
   createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
+import { parseJcs } from "@capcli/sdk";
 import { encodeBase64Core } from "./archive.core";
-import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
-import { parseSystemBlobPolicyCore } from "./scaffold.core";
+import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
+import { toJcsObjectCore } from "./caps-projection.core";
+import { readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { projectInspectPermit } from "./inspect-projection.core";
 import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
@@ -51,7 +51,7 @@
   return {
     verb: "permit",
     stateModified: false,
-    data: { permit_id: found.id, principal: found.principal, scope_key: found.scope_key, turn_budget: found.turn_budget },
+    data: toJcsObjectCore(projectInspectPermit(found)),
     nextCommand: "capcli status",
   };
 }
@@ -70,8 +70,7 @@
 }
 
 function runPermitSecretReloadVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
-  const { bundle: active } = readActiveBundle(store);
-  const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
+  const registry = readActiveRegistry(store);
   const refs: readonly VaultRef[] =
     target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
   resolveVaultSecrets(refs, ctx.stateDir);
@@ -93,18 +92,14 @@
   gateId: string,
   opts: VerbCommandOptions,
 ): VerbResult {
-  const { bundle } = readActiveBundle(store);
-  if (bundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  const parsed = parseJcs(bundle.registry_json);
-  const match = findApprovalGate(store, scopeKey, gateId, isJcsObject(parsed) ? parsed : null, opts.note);
+  const reg = readActiveRegistry(store);
+  if (reg === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
   if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
   if (!authorizeRight(auth.rights, match.requireRight))
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
-  const reg = parseRegistryJson(bundle.registry_json);
-  const cellId = match.target.split(".")[0]?.split(":")[0] ?? "";
-  const msgName = match.target.split(".")[1] ?? "";
-  const msgSpec = reg.cells[cellId]?.messages[msgName];
+  const parsedTarget = parseSignalTarget(match.target);
+  const msgSpec = reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName];
   if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
   const emitted = admitSignal(store, {
     target: match.target,
@@ -188,16 +183,7 @@
   target: string,
   opts: VerbCommandOptions,
 ): VerbResult {
-  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
-  const sha256 = putBlob(
-    store,
-    scopeKey,
-    readFileBytesAdapter(target),
-    opts.mime ?? "application/octet-stream",
-    policy.allowedMime,
-    policy.maxUploadBytes,
-    policy.strictBlobIsolation,
-  );
+  const sha256 = uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, readFileBytesAdapter(target), opts.mime ?? "application/octet-stream");
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
 }
 
@@ -209,7 +195,7 @@
   opts: VerbCommandOptions,
 ): VerbResult {
   if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
-  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
+  const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
   const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
   if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
   const clientFiles = ctx.remoteMode ? { [opts.out]: encodeBase64Core(blob.bytes) } : undefined;
--- a/packages/cli/src/registry-projection.wire.ts
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -1,9 +1,9 @@
-import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
-import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
+import { authorizeRight, inspectPermit, narrowScopeKey, readActiveBundle, readActiveRegistry } from "@capcli/engine";
+import { listPendingApplies, loadStagedBundle } from "@capcli/governance";
 import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
 import type { AxisFlags } from "@dyffr/contracts";
+import { projectCaps, projectDrift, summarizeCoverage, toJcsObjectCore } from "./caps-projection.core";
 import { toTurnSyncEntitiesCore } from "./default-views.core";
 import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
 import {
   formatCapsResultCore,
@@ -14,32 +14,19 @@
   formatInspectSessionCore,
   formatInspectTurnCore,
 } from "./format.core";
 import { readLatestBundleDirAdapter } from "./fs.adapter";
-import {
-  type CoveragePermitInput,
-  projectCaps,
-  projectDrift,
+import {
   projectInspectCell,
   projectInspectCellTurns,
   projectInspectCorr,
   projectInspectPermit,
   projectInspectResource,
   projectInspectTurn,
   projectSessionSummary,
   resolveInspectTargetCore,
   resolveStaticInspectTargetCore,
-  toJcsObjectCore,
-} from "./registry-projection.core";
+} from "./inspect-projection.core";
+import {
+  readCommittedCellJournalRowsAdapter,
+  readJournalByCorrScopedAdapter,
+  readJournalTurnByIdAdapter,
+  readJournalTurnsAdapter,
+  readSessionJournalRowsAdapter,
+} from "./journal-sqlite.adapter";
+import type { CapsResult, CoveragePermitInput } from "./projection.types";
 import {
   readCellSummariesAdapter,
-  readCommittedCellJournalRowsAdapter,
-  readJournalByCorrScopedAdapter,
-  readJournalTurnByIdAdapter,
-  readJournalTurnsAdapter,
-  readPermitForCoverageAdapter,
   readResourceAmbiguousCountAdapter,
-  readSessionJournalRowsAdapter,
 } from "./sqlite.adapter";
 import { nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
-import type { CapsResult, VerbCommandOptions, VerbResult } from "./surface.types";
-
-function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
-  const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
-}
+import type { VerbCommandOptions, VerbResult } from "./surface.types";
 
 function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
   return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
@@ -51,11 +38,9 @@
   if (auth.principal !== "human") {
     throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
   }
-  const row = readPermitForCoverageAdapter(store.dbPath, forPermitId);
+  const row = inspectPermit(store, forPermitId);
   if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
-  const parsed = parseJcs(row.rights_json);
-  const rights = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
-  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights };
+  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: row.rights };
 }
 
 function snapshotFrame(text: string, data: object) {
@@ -68,16 +53,16 @@
   scopeKey: string,
   opts: VerbCommandOptions,
 ): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
-  const { meta, bundle } = readActiveBundle(store);
-  const registry = bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
+  const { meta } = readActiveBundle(store);
+  const registry = readActiveRegistry(store);
   const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
   const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
   const pending = listPendingApplies(store, "pending");
   const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
     attentionOnly: Boolean(opts.attention),
     sliceCell: opts.sliceCell,
     sessionId: opts.session,
     scopeKey,
-  });
+  }, authorizeRight);
   return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
 }
 
@@ -156,7 +141,9 @@
   const permit = resolveForPermit(store, auth, opts.forPermit);
   const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
   const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
-  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
+  const cellEntry = registry.cells[cellId];
+  if (cellEntry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
+  const cov = summarizeCoverage(permit, cellId, cellEntry, authorizeRight, scopeKey);
+  const res = projectInspectCell(registry, cellId, permit.id, cov, live, committed);
   const text = formatInspectCellCore(res, stringWidthAdapter);
   return {
     kind: "result",
@@ -171,6 +158,69 @@
   };
 }
 
+function inspectMetaTarget(
+  store: EngineStoreHandle,
+  registry: RegistryJson | null,
+  resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
+  scopeKey: string,
+): InspectProjectionDispatch {
+  if (resolved.kind === "view_meta") {
+    const entry = registry?.views[resolved.viewId];
+    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
+    const data = { id: resolved.viewId, key_col: entry.key_col, ...(entry.key_cell ? { key_cell: entry.key_cell } : {}), fence_cols: entry.fence_cols };
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
+  }
+  const spec = registry?.resources[resolved.resourceId];
+  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
+  const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
+  const res = projectInspectResource(spec, ambiguous);
+  return {
+    kind: "result",
+    result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(formatInspectResourceCore(res, stringWidthAdapter), res), nextCommand: "capcli status --caps" },
+  };
+}
+
+function inspectPermitTarget(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  permitId: string,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): InspectProjectionDispatch {
+  if (permitId !== auth.id && auth.principal !== "human") {
+    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} inspection requires human principal`);
+  }
+  const found = inspectPermit(store, permitId);
+  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${permitId} not found`);
+  const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
+  const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurnsAdapter(store.dbPath, query)) : undefined;
+  const res = projectInspectPermit(found, turns);
+  if (turns !== undefined && query !== undefined) {
+    return { kind: "sync_entities", viewId: "turns", params: buildTurnsScopeParams({ permit_id: permitId }, query, opts), data: toJcsObjectCore(res), items: toTurnSyncEntitiesCore(turns), nextCommand: "capcli status --caps" };
+  }
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" } };
+}
+
 export function runInspectTargetProjection(
   store: EngineStoreHandle,
   _stateDir: string,
@@ -186,81 +236,24 @@
   const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
   assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
   if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
-  if (resolved.kind === "view_meta") {
-    const entry = registry?.views[resolved.viewId];
-    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
-    const data = {
-      id: resolved.viewId,
-      key_col: entry.key_col,
-      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
-      fence_cols: entry.fence_cols,
-    };
-    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
-  }
-  if (resolved.kind === "resource_meta") {
-    const spec = registry?.resources[resolved.resourceId];
-    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
-    const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
-    const res = projectInspectResource(spec, ambiguous);
-    const text = formatInspectResourceCore(res, stringWidthAdapter);
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        syncFrame: snapshotFrame(text, res),
-        nextCommand: "capcli status --caps",
-      },
-    };
-  }
+  if (resolved.kind === "view_meta" || resolved.kind === "resource_meta") return inspectMetaTarget(store, registry, resolved, scopeKey);
+  if (resolved.kind === "permit") return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
   if (resolved.kind === "session") {
-    const rows = readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey);
-    const summary = projectSessionSummary(resolved.sessionId, rows, registry);
-    const text = formatInspectSessionCore(summary, stringWidthAdapter);
+    const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey), registry);
     return {
       kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(summary),
-        syncFrame: snapshotFrame(text, summary),
-        nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps",
-      },
+      result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(summary), syncFrame: snapshotFrame(formatInspectSessionCore(summary, stringWidthAdapter), summary), nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps" },
     };
   }
-  if (resolved.kind === "permit") {
-    if (resolved.permitId !== auth.id && auth.principal !== "human")
-      throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
-    const found = inspectPermit(store, resolved.permitId);
-    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
-    const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }) : undefined;
-    const turns =
-      query !== undefined ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, query)) : undefined;
-    const res = projectInspectPermit(found, turns);
-    if (turns !== undefined && query !== undefined) {
-      return {
-        kind: "sync_entities",
-        viewId: "turns",
-        params: buildTurnsScopeParams({ permit_id: resolved.permitId }, query, opts),
-        data: toJcsObjectCore(res),
-        items: toTurnSyncEntitiesCore(turns),
-        nextCommand: "capcli status --caps",
-      };
-    }
-    return {
-      kind: "result",
-      result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
-    };
-  }
   if (resolved.kind === "turn" && turnRow !== null) {
     const res = projectInspectTurn(turnRow, registry);
-    const text = formatInspectTurnCore(res, stringWidthAdapter);
     return {
       kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        syncFrame: snapshotFrame(text, res),
-        nextCommand: res.next_command,
-      },
+      result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(formatInspectTurnCore(res, stringWidthAdapter), res), nextCommand: res.next_command },
     };
   }
   if (resolved.kind === "corr") {
     const res = projectInspectCorr(resolved.corrId, corrRows, registry);
-    const text = formatInspectCorrCore(res, stringWidthAdapter);
     return {
       kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        syncFrame: snapshotFrame(text, res),
-        nextCommand: "capcli status --caps",
-      },
+      result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(formatInspectCorrCore(res, stringWidthAdapter), res), nextCommand: "capcli status --caps" },
     };
   }
   const cellId = resolved.kind === "cell" ? resolved.cellId : target;
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,10 +1,9 @@
-import { authorizeRight, readActiveBundle } from "@capcli/engine";
+import { authorizeRight, parseRegistryJson, readActiveBundle } from "@capcli/engine";
 import {
   applyBundleCutover,
   loadStagedBundle,
   materializeStagedBundle,
-  parseRegistryJson,
   resolvePendingApply,
   verifySystemArchive,
 } from "@capcli/governance";
@@ -21,11 +20,12 @@
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import { encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
+import { projectCaps, summarizeCoverage } from "./caps-projection.core";
 import { resolveSessionIdCore } from "./flags.core";
 import { utf8ByteLenCore } from "./format.core";
 import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { projectCaps, projectInspectCell } from "./registry-projection.core";
+import { projectInspectCell } from "./inspect-projection.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
@@ -51,7 +51,7 @@
   const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
   if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
   const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
-  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false });
+  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false }, authorizeRight);
   const capCellIds = new Set(caps.cells.map((c) => c.id));
   const capResIds = new Set(caps.resources.map((r) => r.id));
   for (const viewId of Object.keys(report.registry.views)) {
@@ -66,7 +66,8 @@
     if (cell.summary !== undefined && (cell.summary.length === 0 || cell.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)) {
       drift.push(`cell ${cellId} .summary() must be 1..${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
     }
-    const inspected = projectInspectCell(report.registry, cellId, rootPermit, undefined, []);
+    const cov = summarizeCoverage(rootPermit, cellId, cell, authorizeRight);
+    const inspected = projectInspectCell(report.registry, cellId, rootPermit.id, cov, undefined, []);
     for (const msg of Object.keys(cell.messages)) {
       if (!inspected.handles.some((h) => h.msg === msg)) drift.push(`inspect ${cellId} missing handle ${msg}`);
     }
@@ -98,16 +99,16 @@
     worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
     bundlesDir: undefined,
   });
+  if (!report.ok) {
+    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
+    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
+  }
   if (!opts.noSurface) {
     const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
     const skillText = remoteSkill !== undefined ? new TextDecoder().decode(remoteSkill.bytes) : "";
     const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
     if (drift.length > 0) {
       throw createCapcliError("E_VERIFY_SCOPE", drift[0] ?? "SKILL.md drift", "caller", drift.length, 0, "capcli init --refresh-surface");
     }
   }
-  if (!report.ok) {
-    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
-    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
-  }
   if (report.staged_bundle !== undefined) {
     materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
   }
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -71,34 +71,41 @@
   return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
 }
 
-export async function invokeCapcliTransport(
+export async function invokeCapcliTransportWithFiles(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   remoteArchive?: SourceArchive,
-): Promise<TransportInvocationResult> {
+): Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }> {
   const traceId = input.traceId || newTraceIdAdapter();
   const authRef: { permitId?: string | undefined } = {};
   try {
     const cmd = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
-    if (cmd.kind === "conflict") return cmd.result;
+    if (cmd.kind === "conflict") return { result: cmd.result };
     const { result, opts, effectiveTty } = cmd;
     const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
     const picked =
       opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
     const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
     const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true);
-    return buildTransportOkResultCore(normalized, rendered);
+    return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
   } catch (error) {
     const info = extractErrorInfoAdapter(error);
     const failure = classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode);
     if (info.err instanceof CapcliDomainError) {
       const finalErr = recordDenialThrash(deps, authRef.permitId, input, info.err);
       const finalInfo = extractErrorInfoAdapter(finalErr);
-      return mapTransportFailureCore(
-        classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode),
-        traceId,
-      );
+      return {
+        result: mapTransportFailureCore(
+          classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode),
+          traceId,
+        ),
+      };
     }
-    return mapTransportFailureCore(failure, traceId);
+    return { result: mapTransportFailureCore(failure, traceId) };
   }
 }
 
+export async function invokeCapcliTransport(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  remoteArchive?: SourceArchive,
+): Promise<TransportInvocationResult> {
+  return (await invokeCapcliTransportWithFiles(deps, input, remoteArchive)).result;
+}
+
 function renderTransportOutput(
   picked: VerbResult,
   opts: VerbCommandOptions,
   input: TransportInvocationInput,
   effectiveTty: boolean,
   remoteMode: boolean,
 ): string {
   const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
   const outFile = opts.out;
   if (!remoteMode && picked.clientFiles !== undefined) {
     for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
       writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
     }
   }
   if (!remoteMode && outFile !== undefined && outFile.length > 0) {
     writeTextFileAdapter(outFile, JSON.stringify(picked.data));
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
-  } else if (picked.verb === "status" && picked.syncFrame !== undefined) {
+  } else if (picked.verb === "status" && (opts.caps || opts.attention) && picked.syncFrame !== undefined) {
     assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame.text));
-  } else if (picked.verb === "query" || picked.verb === "inspect") {
+  } else if (
+    picked.verb === "query" ||
+    picked.verb === "inspect" ||
+    ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) && picked.syncFrame !== undefined)
+  ) {
     assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
   }
   return rendered;
 }
@@ -122,7 +129,7 @@
       result: {
         verb: cmdSpec.verb,
         stateModified: false,
-        data: { command: cmdSpec.verb, description: cmdSpec.description },
+        data: { verb: cmdSpec.verb, help: true },
         nextCommand: `capcli ${cmdSpec.verb}`,
       },
       opts: parsed.options,
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -13,13 +13,12 @@
   TransportOutcome,
 } from "@dyffr/contracts";
 import { decodeBase64Core, encodeBase64Core } from "./archive.core";
-import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
+import { collectWorktreeArchive, decodeTransportArchive, encodeTransportArchive, resolveBlobRefsAsync, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
-import { buildTransportCommandsCore } from "./flags.core";
-import { resolveSessionIdCore } from "./flags.core";
+import { buildTransportCommandsCore, resolveSessionIdCore } from "./flags.core";
 import {
   readFileBytesAdapter,
   readOptionalTextFileAdapter,
   readWorktreeBlobSafeAdapter,
   writeBinaryFileAdapter,
   writeTextFileAdapter,
 } from "./fs.adapter";
@@ -47,13 +46,6 @@
 
 async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
   return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
-}
-
-function decodeArchiveWire(rawArchive: JcsValue | undefined): SourceArchive | undefined {
-  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
-  const entries = rawArchive["entries"]
-    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
-    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
-  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
 }
 
 export async function invokeRpcControlVerb(
@@ -131,14 +123,14 @@
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
         const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+        const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
         const res = await invokeRpcControlVerb(
           endpoint,
           "blob_put",
           { scope_key: scopeKey, b64: encodeBase64Core(readFileBytesAdapter(input.args["arg"])) },
-          permitToken,
+          token,
         );
         const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
         return {
@@ -162,36 +154,6 @@
   };
 }
 
-function encodeTransportArchive(archive: SourceArchive): JcsObject {
-  return {
-    sliceCell: archive.sliceCell ?? null,
-    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })),
-  };
-}
-
-async function resolveClientBlobsValue(
-  value: JcsValue,
-  endpoint: string,
-  permitToken: string | undefined,
-  workspaceDir: string,
-  scopeKey: string,
-): Promise<JcsValue> {
-  if (typeof value === "string" && value.startsWith("@blob:")) {
-    const bytes = readWorktreeBlobSafeAdapter(value.slice(6), workspaceDir);
-    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
-    const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
-    return `blob://${sha}`;
-  }
-  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)));
-  if (isJcsObject(value)) {
-    const entries = await Promise.all(
-      Object.entries(value).map(
-        async ([k, v]) => [k, await resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)] as const,
-      ),
-    );
-    return Object.fromEntries(entries);
-  }
-  return value;
-}
-
 function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
   const out: Record<string, JcsValue> = {};
   for (const [key, value] of Object.entries(args)) {
@@ -207,7 +169,11 @@
   scopeKey: string,
 ): Promise<string> {
   const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
-  return canonicalizeJcs(await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey));
+  const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
+    const bytes = readWorktreeBlobSafeAdapter(blobPath, workspaceDir);
+    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
+    return isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+  });
+  return canonicalizeJcs(resolved);
 }
 
 async function resolveTransportArgs(
@@ -250,34 +216,45 @@
   return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, wireArchive));
 }
 
-function encodeTransportResult(res: TransportInvocationResult): JcsObject {
+function encodeTransportResult(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
   const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
   if (res.error !== undefined) out["error"] = assertStrictJcs({ ...res.error });
   if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
   if (res.frame !== undefined) out["frame"] = { ...res.frame };
+  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
   return out;
 }
 
+export function createDaemonRpcLineHandler(
+  onTransport?: (
+    input: TransportInvocationInput,
+    archive?: SourceArchive,
+    peerUid?: number,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
+  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
+): (line: string, peerUid?: number) => Promise<string> {
+  return async (line, peerUid) => {
+    const raw = assertJcsObjectCore(parseJcs(line));
+    if (raw["kind"] === "transport" && onTransport !== undefined) {
+      const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]), peerUid);
+      return canonicalizeJcs(encodeTransportResult(out.result, out.clientFiles));
+    }
+    if (raw["kind"] === "control" && onControl !== undefined) {
+      const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
+      const payload = assertJcsObjectCore(raw["payload"] ?? {});
+      const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
+      const result = await onControl(verb, payload, permitToken, peerUid);
+      return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
+    }
+    throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
+  };
+}
+
 export function startDaemonRpcListener(
   socketPath: string,
-  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => Promise<TransportInvocationResult>,
-  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
+  onTransport?: (
+    input: TransportInvocationInput,
+    archive?: SourceArchive,
+    peerUid?: number,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
+  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
 ): Promise<RpcServerHandle> {
   return startRpcSocketServerAdapter(
     socketPath,
-    async (line, peerUid) => {
-      const raw = assertJcsObjectCore(parseJcs(line));
-      if (raw["kind"] === "transport" && onTransport !== undefined) {
-        return canonicalizeJcs(
-          encodeTransportResult(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"]), peerUid)),
-        );
-      }
-      if (raw["kind"] === "control" && onControl !== undefined) {
-        const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
-        const payload = assertJcsObjectCore(raw["payload"] ?? {});
-        const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
-        const result = await onControl(verb, payload, permitToken);
-        return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
-      }
-      throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
-    },
+    createDaemonRpcLineHandler(onTransport, onControl),
     (msg) =>
       canonicalizeJcs({
         outcome: "ERROR",
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -1,10 +1,14 @@
 import {
   assertEnvMatch,
+  authenticatePermit,
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
+  narrowScopeKey,
   openEngineStore,
-  putBlob,
+  parseRegistryJson,
   readActiveBundle,
+  readActiveRegistry,
   readInstanceConfig,
   readRuntimeMeta,
   reclaimExpiredLeases,
@@ -13,7 +17,7 @@
   runIoOutboxTick,
   runLifecycleSweep,
   shipWalChunks,
   startWebhookServer,
 } from "@capcli/engine";
-import { loadStagedBundle, parseRegistryJson } from "@capcli/governance";
+import { loadStagedBundle } from "@capcli/governance";
 import {
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
@@ -23,19 +27,21 @@
   type SchemaNode,
   type SourceArchive,
   createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core } from "./archive.core";
+import { uploadWorkspaceBlob } from "./archive.wire";
 import { classifyErrorInstanceCore } from "./dyffr.core";
-import { buildTransportDeps, invokeCapcliTransport } from "./dyffr.wire";
+import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./dyffr.wire";
 import { formatControlResultCore } from "./format.core";
 import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { startRpcHttpServerAdapter } from "./rpc.adapter";
-import { resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
-import { parseSystemBlobPolicyCore } from "./scaffold.core";
+import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
+import { renderSkillMdCore } from "./skill.core";
 import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 
 function loadDaemonRuntime(
@@ -51,12 +57,8 @@
   const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
   for (const res of Object.values(registry.resources)) {
     if (res.webhook === undefined) continue;
-    const dot = res.webhook.target.indexOf(".");
-    const cellRaw = dot === -1 ? res.webhook.target : res.webhook.target.slice(0, dot);
-    const colon = cellRaw.indexOf(":");
-    const cellId = colon === -1 ? cellRaw : cellRaw.slice(0, colon);
-    const msgName = dot === -1 ? "" : res.webhook.target.slice(dot + 1);
-    const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
+    const parsed = parseSignalTarget(res.webhook.target);
+    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
     if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
   }
   return { journalArchiveDir, resources: registry.resources, webhooks };
@@ -69,138 +71,123 @@
   return readRuntimeMeta(store).instance_id;
 }
 
+async function bootDaemonStore(
+  store: EngineStoreHandle,
+  opts: DaemonStartOptions,
+): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
+  assertEnvMatch(store, opts.env);
+  let mirrorLease: MirrorLease | undefined;
+  let activeStore = store;
+  if (opts.mirrorUri !== undefined && !opts.recovery) {
+    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
+    store.close();
+    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
+    activeStore = openEngineStore(store.dbPath);
+  }
+  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
+    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
+    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
+    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  }
+  return { activeStore, mirrorLease };
+}
+
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
   onTransport?: (
     input: TransportInvocationInput,
     archive?: SourceArchive,
     activeStore?: EngineStoreHandle,
     peerUid?: number,
-  ) => Promise<TransportInvocationResult>,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
   onControl?: (
     verb: string,
     payload: JcsObject,
     permitToken: string | undefined,
     activeStore: EngineStoreHandle,
+    peerUid?: number,
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
-  assertEnvMatch(store, opts.env);
   const bundlesDir = `${opts.stateDir}/public/bundles`;
-  const dbPath = store.dbPath;
-  let mirrorLease: MirrorLease | undefined;
-  let activeStore = store;
-  if (opts.mirrorUri !== undefined && !opts.recovery) {
-    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
-    store.close();
-    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, expectedInstanceId);
-    activeStore = openEngineStore(dbPath);
-  }
-  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
-    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
-    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
-    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
-  }
+  const booted = await bootDaemonStore(store, opts);
+  const activeStore = booted.activeStore;
+  let mirrorLease = booted.mirrorLease;
+  const transportCb = onTransport === undefined ? undefined : (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => onTransport(input, archive, activeStore, peerUid);
+  const controlCb = onControl === undefined ? undefined : (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) => onControl(verb, payload, token, activeStore, peerUid);
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
-  const rpc =
-    opts.rpcAddr !== undefined
-      ? await startRpcHttpServerAdapter(opts.rpcAddr, async () => "")
-      : await startDaemonRpcListener(
-          rpcEndpoint,
-          onTransport === undefined ? undefined : (input, archive, peerUid) => onTransport(input, archive, activeStore, peerUid),
-          onControl === undefined ? undefined : (verb, payload, token) => onControl(verb, payload, token, activeStore),
-        );
+  const rpc = opts.rpcAddr !== undefined
+    ? await startRpcHttpServerAdapter(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
+    : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
   const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
   const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
   if (!opts.recovery) reclaimExpiredLeases(activeStore);
   const activeMirror = () => (opts.mirrorUri !== undefined && mirrorLease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorLease } : undefined);
   if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
   const firstIo = opts.recovery ? { processed: 0, mirror: mirrorLease } : await runIoOutboxTick(activeStore, resources, activeMirror());
   if (firstIo.mirror !== undefined) mirrorLease = firstIo.mirror;
   let lastHeartbeat = 0;
   let lastSweep = 0;
   let lastFailure: CaughtFailure | undefined;
   const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
       if (opts.recovery) return;
       await runDispatchTick(activeStore, bundlesDir, now);
       const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
       if (ioTick.mirror !== undefined) mirrorLease = ioTick.mirror;
       if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
         mirrorLease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
-        if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) {
-          mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
-        }
+        if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
         if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
           mirrorLease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorLease, now);
           lastHeartbeat = now;
         }
       }
       if (now - lastSweep >= 60_000) {
         await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
         lastSweep = now;
       }
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err, message, isViewSig, viewSigCode) => {
       const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
       lastFailure = failure;
-      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) {
-        void stopFnRef.current?.();
-      }
+      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) void stopFnRef.current?.();
     },
   );
   let resolveStopped: (() => void) | undefined;
-  const stoppedPromise = new Promise<void>((resolve) => {
-    resolveStopped = resolve;
-  });
+  const stoppedPromise = new Promise<void>((resolve) => { resolveStopped = resolve; });
   let stopped = false;
   const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       try {
-        if (opts.mirrorUri !== undefined && mirrorLease !== undefined && lastFailure?.kind !== "capcli") {
-          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
-        }
+        if (opts.mirrorUri !== undefined && mirrorLease !== undefined && lastFailure?.kind !== "capcli") await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
       } finally {
         await rpc.stop();
         await webhook.stop();
         if (activeStore !== store) activeStore.close();
         resolveStopped?.();
       }
       if (lastFailure !== undefined) {
         const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
         throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
       }
     },
     waitUntilStopped: () => stoppedPromise,
   };
   stopFnRef.current = handle.stop;
   return handle;
 }
-function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, payload: JcsObject): JcsObject {
+
+function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
   const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
-  const scopeKey = typeof payload["scope_key"] === "string" ? payload["scope_key"] : "*";
-  const bytes = decodeBase64Core(b64);
-  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
-  const sha256 = putBlob(
-    store,
-    scopeKey,
-    bytes,
-    "application/octet-stream",
-    policy.allowedMime,
-    policy.maxUploadBytes,
-    policy.strictBlobIsolation,
-  );
-  return { sha256 };
+  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
+  const scopeKey = narrowScopeKey(permitScope, reqScope);
+  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Core(b64)) };
+}
+
+async function handleDaemonControlVerb(
+  verb: string,
+  payload: JcsObject,
+  token: string | undefined,
+  activeStore: EngineStoreHandle,
+  ctx: SurfaceContext,
+  stopFn: (() => Promise<void>) | undefined,
+  peerUid?: number,
+): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
+  const auth = authenticatePermit(activeStore, { bearerToken: token?.replace(/^Bearer\s+/, ""), peerUid, hostUid: ctx.hostUid });
+  if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
+  if (verb === "worktree_sync") {
+    const bundleSha = typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
+    const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
+    const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
+    const dts = staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "";
+    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null);
+    return { state_modified: false, data: { contracts_dts: dts, skill_md: renderSkillMdCore(reg) } };
+  }
+  if (verb === "down") {
+    if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
+    if (stopFn !== undefined) await stopFn();
+    return { state_modified: false, data: { stopped: true } };
+  }
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
 }
 
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
   const env = assertEnvMatch(store, opts.env);
   const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
   const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
   const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
   try {
     const d = await runUpDaemon(
       store,
       {
         env,
         workspaceDir: ctx.workspaceDir,
         stateDir: ctx.stateDir,
         mirrorUri: opts.mirror,
         webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
         rpcAddr: opts.rpcAddr,
         recovery: opts.recovery,
       },
-      (input, archive, activeStore) =>
-        invokeCapcliTransport(buildTransportDeps(activeStore ?? store, daemonCtx, {}, false, true), input, archive),
-      async (verb, payload, _token, activeStore) => {
-        if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, payload) };
-        if (verb === "worktree_sync") {
-          const bundleSha =
-            typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
-          const dts =
-            bundleSha !== undefined
-              ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha).contracts_dts
-              : (readActiveBundle(activeStore).bundle?.contracts_dts ?? "");
-          return { state_modified: false, data: { contracts_dts: dts } };
-        }
-        if (verb === "down" && stopRef.current !== undefined) await stopRef.current();
-        if (verb === "down") return { state_modified: false, data: { stopped: true } };
-        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
-      },
+      (input, archive, activeStore, peerUid) =>
+        invokeCapcliTransportWithFiles(buildTransportDeps(activeStore ?? store, { ...daemonCtx, peerUid }, {}, false, true), input, archive),
+      (verb, payload, token, activeStore, peerUid) => handleDaemonControlVerb(verb, payload, token, activeStore, ctx, stopRef.current, peerUid),
     );
     stopRef.current = d.stop;
     const detach = registerShutdownHookAdapter(() => d.stop());
@@ -217,7 +204,7 @@
     }
     return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
   } finally {
-    if (opts.mirror === undefined) store.close();
+    if (opts.mirror === undefined || opts.recovery) store.close();
   }
 }
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -9,13 +9,12 @@
 } from "@capcli/engine";
 import { listPendingApplies } from "@capcli/governance";
 import { type AuthenticatedPermit, type EngineStoreHandle, FROZEN_LIMITS, type JcsObject, type RegistryViewEntry, type ViewEnvelope, createCapcliError } from "@capcli/protocol";
 import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
-import { resolveSessionIdCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, utf8ByteLenCore } from "./format.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
 import { readLastJournalRowAdapter } from "./journal-sqlite.adapter";
-import { readEnvMapAdapter, registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeIdentifierCore } from "./sync-cache.core";
 
@@ -52,9 +51,9 @@
   const auth = resolveRequestPermit(store, ctx, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
-  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
+  const session = opts.session;
   if (opts.caps || opts.attention) {
-    return runCapsProjection(store, ctx.stateDir, auth, scopeKey, { ...opts, session });
+    return runCapsProjection(store, ctx.stateDir, auth, scopeKey, opts);
   }
   if (opts.drift) {
     return runDriftProjection(store, ctx.stateDir);
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -1,6 +1,8 @@
 import { assertEnvMatch, openEngineStore } from "@capcli/engine";
 import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
 import { runEmitVerb } from "./actions.wire";
+import { resolveSessionIdCore } from "./flags.core";
 import { runInitVerb } from "./init.wire";
 import { runDataVerb, runPermitVerb } from "./permit-data.wire";
 import { invokeRpcControlVerb } from "./rpc.wire";
+import { readEnvMapAdapter } from "./stdio.adapter";
 import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { runStatusVerb } from "./views.wire";
@@ -59,10 +61,11 @@
 }
 
 export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
-  const opts = parsed.options;
+  const session = resolveSessionIdCore(parsed.options.session, ctx.remoteMode ? {} : readEnvMapAdapter());
+  const opts = session !== parsed.options.session ? { ...parsed.options, session } : parsed.options;
+  const normalized = opts === parsed.options ? parsed : { ...parsed, options: opts };
   const permitToken = ctx.permitToken ?? opts.permit;
-  const routed = await routeRemoteLifecycleVerb(ctx, parsed, opts, permitToken);
+  const routed = await routeRemoteLifecycleVerb(ctx, normalized, opts, permitToken);
   if (routed !== undefined) return routed;
-  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
+  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
   const store = openEngineStore(ctx.storePath);
   let storeOpen = true;
   try {
@@ -74,7 +77,7 @@
       storeOpen = false;
       store.close();
     }
-    return await dispatchControlVerb(store, { ...ctx, permitToken }, parsed);
+    return await dispatchControlVerb(store, { ...ctx, permitToken }, normalized);
   } finally {
     if (storeOpen) store.close();
   }
```

### Final Verification Check Across All 4 Parts
- Zero `core -> core/adapter/wire` imports (`caps-projection.core.ts` & `inspect-projection.core.ts` import only `*.types.ts`, `@capcli/protocol`, `@capcli/sdk`).
- Zero `export ... from` in `*.types.ts`.
- Zero `unknown` outside `*.adapter.ts` / boundary validators (`extractFaultInfoAdapter` moved into `engine/fs-vault.adapter.ts`, `decodeJournalRow` into `cli/journal-sqlite.adapter.ts`).
- Zero non-const `as` casts anywhere.
- Zero file > 250 LOC (`dispatch.wire.ts` / `dry-run.wire.ts`, `surface.types.ts` / `projection.types.ts`, `caps-projection.core.ts` / `inspect-projection.core.ts`, `sqlite.adapter.ts` / `journal-sqlite.adapter.ts`, `rpc.wire.ts` trimmed via `archive.wire.ts`, `daemon.wire.ts` helpers split).
- Single canonical source of truth for signal target parsing (`parseSignalTarget` / `parseCellRef` / `parseTargetPrefix`), partition concurrency (`extractPartitionBy`), right matching (`matchPermitRightCore`), agent intent (`assertAgentIntentCore`), registry JSON parsing (`parseRegistryJsonCore` / `readActiveRegistry`), blob upload (`uploadWorkspaceBlob`), remote `clientFiles` transport, control RPC auth (`authenticatePermit`), `--if-state` scoped params, `pending_applies` scope isolation, `turns` `scope_key` fidelity, and `> next:` / token-cage enforcement.

No—auditing the combined Parts 1–4 exposed 7 remaining issues (3 files still above the 250-LOC cap, 2 unused imports, 2 functions slightly above branch/statement caps, and `--out` handling on remote `blob-put`). Applying this final **Part 5/5** on top of Parts 1–4 closes all of them.

---
### Part 5/5: Final Structural & Import Cleanups (Applies on top of Parts 1–4)

```diff
--- /dev/null
+++ b/packages/engine/src/admission.wire.ts
@@ -0,0 +1,66 @@
+import {
+  type AdmissionEmitInput,
+  type AdmissionEmitResult,
+  CapcliDomainError,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type JcsValue,
+  createCapcliError,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
+import {
+  assertAdmissionQueueSpaceCore,
+  assertAdmissionTurnCeilingCore,
+  buildAdmissionContextCore,
+  buildDeniedJournalCore,
+  deriveRequiredRightCore,
+} from "./dispatch.core";
+import { evaluateAdmissionFenceCore } from "./fence.core";
+import { nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { validateSchemaNodeCore } from "./json-schema.core";
+import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
+import { insertAdmittedSignalAdapter, insertDeniedJournalAdapter, readAdmissionRowsAdapter } from "./sqlite-ops.adapter";
+import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
+import { readActiveRegistry, readInstanceConfig } from "./store.wire";
+
+function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayload: JcsValue): AdmissionEmitResult {
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+  const parsed = parseSignalTarget(input.target);
+  const rawAdm = readAdmissionRowsAdapter(store, parsed.cellId, parsed.partitionKey ?? "", input.scopeKey, input.permitId, input.corrId);
+  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readActiveRegistry(store), rawAdm);
+  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
+  if (!canSatisfyTaintCore(input.taint, requireClean)) {
+    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
+  }
+  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
+  }
+  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
+  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
+  assertAdmissionQueueSpaceCore(adm.queueFull);
+  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
+  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
+  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
+  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
+  return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
+}
+
+export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
+  const auditPayload = redactSecretsCore(input.payload, input.schema);
+  try {
+    return admitSignalInner(store, input, auditPayload);
+  } catch (err) {
+    if (err instanceof CapcliDomainError) {
+      const denied = buildDeniedJournalCore(input.target, input.scopeKey, input.permitId, input.corrId ?? input.signalId, input.signalId, err.diagnostic.code, canonicalizeJcs(auditPayload), input.auditMetaJson ?? null, nowMsAdapter());
+      insertDeniedJournalAdapter(store, denied);
+      throw new CapcliDomainError(err.name, err.exitCode, { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` }, err.message);
+    }
+    throw err;
+  }
+}
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -1,32 +1,22 @@
 import {
-  type AdmissionEmitInput,
   type AdmissionEmitResult,
   CapcliDomainError,
   type Culprit,
   DEFAULT_SYSTEM_LIMITS,
   type DiagnosticCode,
   type DispatchCycleResult,
-  type Effect,
   type EngineStoreHandle,
   FROZEN_LIMITS,
-  type JcsValue,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
   type WaitStatus,
   createCapcliError,
-  parseSignalTarget,
 } from "@capcli/protocol";
-import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid, parseJcs } from "@capcli/sdk";
+import { canonicalizeEnvelope, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import {
-  assertAdmissionQueueSpaceCore,
   assertAdmissionTurnCeilingCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
-  buildAdmissionContextCore,
   buildClaimedTurnContextCore,
-  buildDeniedJournalCore,
   buildFenceViewDefCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
-  deriveRequiredRightCore,
   extractEffectOutputChecksCore,
   extractMutatedStatusCore,
   planTurnCommitCore,
@@ -34,7 +24,7 @@
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
 import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
-import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
+import { evaluatePreTurnFenceCore } from "./fence.core";
 import {
   extractFaultInfoAdapter,
   newEngineUuidAdapter,
@@ -45,16 +35,12 @@
   utf8ByteLengthAdapter,
 } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
-import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
 import {
   cancelSignalAdapter,
   claimNextSignalsAdapter,
   commitTurnFaultPlanAdapter,
   commitTurnPlanAdapter,
-  insertAdmittedSignalAdapter,
-  insertDeniedJournalAdapter,
   preDebitPermitBudgetAdapter,
-  readAdmissionRowsAdapter,
   readJournalByCorrAdapter,
   readTurnRowsAdapter,
   readWaitSignalStatusAdapter,
@@ -74,52 +60,6 @@
       readonly vaultLiterals: readonly string[];
     };
 
-function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayload: JcsValue): AdmissionEmitResult {
-  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const parsed = parseSignalTarget(input.target);
-  const rawAdm = readAdmissionRowsAdapter(store, parsed.cellId, parsed.partitionKey ?? "", input.scopeKey, input.permitId, input.corrId);
-  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readActiveRegistry(store), rawAdm);
-  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
-  if (!canSatisfyTaintCore(input.taint, requireClean)) {
-    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
-  }
-  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
-  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
-  }
-  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
-  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
-  assertAdmissionQueueSpaceCore(adm.queueFull);
-  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
-  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
-  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
-  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
-  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
-  return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
-}
-
-export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
-  const auditPayload = redactSecretsCore(input.payload, input.schema);
-  try {
-    return admitSignalInner(store, input, auditPayload);
-  } catch (err) {
-    if (err instanceof CapcliDomainError) {
-      const denied = buildDeniedJournalCore(
-        input.target,
-        input.scopeKey,
-        input.permitId,
-        input.corrId ?? input.signalId,
-        input.signalId,
-        err.diagnostic.code,
-        canonicalizeJcs(auditPayload),
-        input.auditMetaJson ?? null,
-        nowMsAdapter(),
-      );
-      insertDeniedJournalAdapter(store, denied);
-      throw new CapcliDomainError(
-        err.name,
-        err.exitCode,
-        { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` },
-        err.message,
-      );
-    }
-    throw err;
-  }
-}
-
 export function executeTurnPrefetches(
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -7,7 +7,7 @@
   type WebhookIngressResult,
   type WebhookServerHandle,
 } from "@capcli/protocol";
-import { admitSignal } from "./dispatch.wire";
+import { admitSignal } from "./admission.wire";
 import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -11,8 +11,8 @@
   runLifecycleSweep,
   synthesizePii,
 } from "./data-lifecycle.wire";
+export { admitSignal } from "./admission.wire";
 export {
-  admitSignal,
   cancelSignal,
   readJournalByCorr,
   reclaimExpiredLeases,
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -10,7 +10,6 @@
   inspectPermit,
   listPermits,
   narrowScopeKey,
-  putBlob,
   readActiveRegistry,
   reconcileAmbiguousIo,
   repairQuarantinedCell,
--- /dev/null
+++ b/packages/cli/src/rpc-codec.core.ts
@@ -0,0 +1,111 @@
+import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
+import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import type {
+  ExitCode,
+  FramePayload,
+  JsonObject,
+  TransportErrorPayload,
+  TransportFrameKind,
+  TransportInvocationInput,
+  TransportInvocationResult,
+  TransportOutcome,
+} from "@dyffr/contracts";
+
+function requireJcsObject(value: JcsValue): JcsObject {
+  if (!isJcsObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
+  return value;
+}
+
+function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
+  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
+}
+
+function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
+  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
+}
+
+function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
+  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
+}
+
+function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
+  if (!isJcsObject(val)) return undefined;
+  return {
+    code: typeof val["code"] === "string" ? val["code"] : "E_IO_UPSTREAM",
+    retryable: val["retryable"] === true,
+    trace_id: typeof val["trace_id"] === "string" ? val["trace_id"] : "",
+    hint: typeof val["hint"] === "string" ? val["hint"] : "",
+  };
+}
+
+function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
+  if (!isJcsObject(frameRaw)) return undefined;
+  return {
+    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
+    token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
+    text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
+    json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
+  };
+}
+
+export function decodeTransportResultCore(raw: string): {
+  readonly result: TransportInvocationResult;
+  readonly clientFiles: Readonly<Record<string, string>>;
+} {
+  const obj = requireJcsObject(parseJcs(raw));
+  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
+  const entitiesRaw = obj["renderEntities"];
+  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
+  const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
+  const clientFiles: Record<string, string> = {};
+  for (const [k, v] of Object.entries(filesRaw)) {
+    if (typeof v === "string") clientFiles[k] = v;
+  }
+  return {
+    result: {
+      outcome: obj["outcome"],
+      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
+      error: toTransportError(obj["error"] ?? null),
+      renderEntities,
+      frame: toTransportFrame(obj["frame"] ?? null),
+    },
+    clientFiles,
+  };
+}
+
+export function stripUndefinedArgsCore(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
+  const out: Record<string, JcsValue> = {};
+  for (const [key, value] of Object.entries(args)) {
+    if (value !== undefined) out[key] = value;
+  }
+  return out;
+}
+
+export function buildWireTransportEnvelopeCore(
+  input: TransportInvocationInput,
+  args: Record<string, JcsValue>,
+  permitToken: string | undefined,
+  sessionFromEnv: string | undefined,
+  wireArchive: JcsObject,
+): JcsObject {
+  const headers: Record<string, JcsValue> = {};
+  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
+  if (sessionFromEnv !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = sessionFromEnv;
+  const sync: Record<string, JcsValue> = {};
+  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
+  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
+  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
+  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
+  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
+  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
+  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
+  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
+  return { kind: "transport", ...wireArchive, input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null } };
+}
+
+export function encodeTransportResultCore(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
+  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
+  if (res.error !== undefined) out["error"] = assertStrictJcs({ ...res.error });
+  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
+  if (res.frame !== undefined) out["frame"] = { ...res.frame };
+  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
+  return out;
+}
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,20 +1,11 @@
 import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
-import type {
-  ExitCode,
-  FramePayload,
-  JsonObject,
-  TransportApp,
-  TransportErrorPayload,
-  TransportFrameKind,
-  TransportInvocationInput,
-  TransportInvocationResult,
-  TransportOutcome,
-} from "@dyffr/contracts";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core, encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, decodeTransportArchive, encodeTransportArchive, resolveBlobRefsAsync, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore, resolveSessionIdCore } from "./flags.core";
+import { buildWireTransportEnvelopeCore, decodeTransportResultCore, encodeTransportResultCore, stripUndefinedArgsCore } from "./rpc-codec.core";
 import {
   readFileBytesAdapter,
   readOptionalTextFileAdapter,
@@ -55,61 +46,6 @@
   return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
 }
 
-function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
-  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
-}
-
-function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
-  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
-}
-
-function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
-  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
-}
-
-function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
-  if (!isJcsObject(val)) return undefined;
-  return {
-    code: typeof val["code"] === "string" ? val["code"] : "E_IO_UPSTREAM",
-    retryable: val["retryable"] === true,
-    trace_id: typeof val["trace_id"] === "string" ? val["trace_id"] : "",
-    hint: typeof val["hint"] === "string" ? val["hint"] : "",
-  };
-}
-
-function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
-  if (!isJcsObject(frameRaw)) return undefined;
-  return {
-    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
-    token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
-    text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
-    json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
-  };
-}
-
-function toTransportResult(raw: string): {
-  readonly result: TransportInvocationResult;
-  readonly clientFiles: Readonly<Record<string, string>>;
-} {
-  const obj = assertJcsObjectCore(parseJcs(raw));
-  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
-  const entitiesRaw = obj["renderEntities"];
-  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
-  const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
-  const clientFiles: Record<string, string> = {};
-  for (const [k, v] of Object.entries(filesRaw)) {
-    if (typeof v === "string") clientFiles[k] = v;
-  }
-  return {
-    result: {
-      outcome: obj["outcome"],
-      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
-      error: toTransportError(obj["error"] ?? null),
-      renderEntities,
-      frame: toTransportFrame(obj["frame"] ?? null),
-    },
-    clientFiles,
-  };
-}
-
 async function syncRemoteWorktree(
   endpoint: string,
   permitToken: string | undefined,
@@ -122,6 +58,11 @@
   if (skillMd.length > 0) writeTextFileAdapter(`${workspaceDir}/SKILL.md`, skillMd);
 }
 
+function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
+  const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
+  if (outFile !== undefined && outFile.length > 0) writeTextFileAdapter(outFile, jsonText);
+}
+
 export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
   return {
     name: "capcli",
@@ -134,17 +75,16 @@
           { scope_key: scopeKey, b64: encodeBase64Core(readFileBytesAdapter(input.args["arg"])) },
           token,
         );
         const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+        const json = JSON.stringify({ sha256: sha });
+        writeRequestedOutFile(input, json);
         return {
           outcome: "OK",
           exitCode: 0,
-          frame: {
-            kind: "snapshot",
-            token: null,
-            text: `sha256=${JSON.stringify(sha)}\n> next: capcli status`,
-            json: JSON.stringify({ sha256: sha }),
-          },
+          frame: { kind: "snapshot", token: null, text: `sha256=${JSON.stringify(sha)}\n> next: capcli status`, json },
         };
       }
       const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
-      const { result: res, clientFiles } = toTransportResult(await sendRpcWireLine(endpoint, line));
+      const { result: res, clientFiles } = decodeTransportResultCore(await sendRpcWireLine(endpoint, line));
       if (res.outcome === "OK") {
         for (const [path, b64] of Object.entries(clientFiles)) writeBinaryFileAdapter(path, decodeBase64Core(b64));
-        const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
-        if (outFile !== undefined && outFile.length > 0 && res.frame !== undefined) writeTextFileAdapter(outFile, res.frame.json);
+        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
         if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
           const meta = parseJcs(res.frame.json);
           const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
@@ -156,14 +96,6 @@
   };
 }
 
-function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
-  const out: Record<string, JcsValue> = {};
-  for (const [key, value] of Object.entries(args)) {
-    if (value !== undefined) out[key] = value;
-  }
-  return out;
-}
-
 async function resolveClientJsonArg(
   rawArg: string,
   endpoint: string,
@@ -186,44 +118,22 @@
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<Record<string, JcsValue>> {
-  if (input.command !== "emit") return stripUndefinedArgs(input.args);
+  if (input.command !== "emit") return stripUndefinedArgsCore(input.args);
   const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
-  const next = stripUndefinedArgs(input.args);
+  const next = stripUndefinedArgsCore(input.args);
   if (typeof next["payload"] === "string") next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
   if (typeof next["state"] === "string") next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
   return next;
 }
 
-function buildWireTransportEnvelope(
-  input: TransportInvocationInput,
-  args: Record<string, JcsValue>,
-  permitToken: string | undefined,
-  wireArchive: JcsObject,
-): JcsObject {
-  const headers: Record<string, JcsValue> = {};
-  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
-  const rawSession: JcsValue | undefined = headers["x-capcli-session"];
-  const envSession = resolveSessionIdCore(typeof rawSession === "string" ? rawSession : undefined, readEnvMapAdapter());
-  if (envSession !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = envSession;
-  const sync: Record<string, JcsValue> = {};
-  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
-  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
-  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
-  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
-  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
-  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
-  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
-  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
-  return {
-    kind: "transport",
-    ...wireArchive,
-    input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null },
-  };
-}
-
 async function buildTransportRpcLine(
   endpoint: string,
   permitToken: string | undefined,
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<string> {
   const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
   const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
   const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
   const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
-  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, wireArchive));
+  const session = resolveSessionIdCore(input.headers?.["x-capcli-session"], readEnvMapAdapter());
+  return canonicalizeJcs(buildWireTransportEnvelopeCore(input, args, permitToken, session, wireArchive));
 }
 
-function encodeTransportResult(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
-  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
-  if (res.error !== undefined) out["error"] = assertStrictJcs({ ...res.error });
-  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
-  if (res.frame !== undefined) out["frame"] = { ...res.frame };
-  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
-  return out;
-}
-
 export function createDaemonRpcLineHandler(
   onTransport?: (
     input: TransportInvocationInput,
     archive?: SourceArchive,
     peerUid?: number,
   ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
   onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
 ): (line: string, peerUid?: number) => Promise<string> {
   return async (line, peerUid) => {
     const raw = assertJcsObjectCore(parseJcs(line));
     if (raw["kind"] === "transport" && onTransport !== undefined) {
       const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]), peerUid);
-      return canonicalizeJcs(encodeTransportResult(out.result, out.clientFiles));
+      return canonicalizeJcs(encodeTransportResultCore(out.result, out.clientFiles));
     }
     if (raw["kind"] === "control" && onControl !== undefined) {
--- /dev/null
+++ b/packages/cli/src/dyffr-dispatch.wire.ts
@@ -0,0 +1,123 @@
+import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
+import {
+  type AuthenticatedPermit,
+  CLI_COMMAND_SPECS,
+  type CapcliTransportVerb,
+  type CliCommandSpec,
+  type SourceArchive,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/protocol";
+import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
+import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
+import { buildDivergenceConflictCore } from "./dyffr.core";
+import type { CapcliTransportDeps } from "./dyffr.types";
+import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
+import { runInspectTargetProjection } from "./registry-projection.wire";
+import { readEnvMapAdapter } from "./stdio.adapter";
+import { runVerifyVerb } from "./surface-verify.wire";
+import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
+import { dispatchControlVerb } from "./verbs.wire";
+
+export type CommandRunOutcome =
+  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
+  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };
+
+function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
+  const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
+  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  return cmdSpec;
+}
+
+function buildTransportContext(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  parsed: ParsedCommand,
+): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
+  assertEnvMatch(deps.store, parsed.options.env);
+  const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
+  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
+  const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
+  return {
+    ctx: {
+      workspaceDir: deps.workspaceDir,
+      stateDir: deps.stateDir,
+      storePath: deps.store.dbPath,
+      isTty: effectiveTty,
+      endpoint: deps.endpoint,
+      permitToken: authToken,
+      peerUid: deps.peerUid,
+      hostUid: deps.hostUid,
+      preAuth: auth,
+      remoteMode: deps.remoteMode,
+      traceId: input.traceId,
+    },
+    auth,
+    effectiveTty,
+  };
+}
+
+async function runQueryInspectVerb(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
+  parsed: ParsedCommand,
+  auth: AuthenticatedPermit,
+  targetArg: string,
+): Promise<VerbResult> {
+  if (targetArg.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${verb} requires a target`);
+  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  if (verb === "query") {
+    if (!authorizeRight(auth.rights, `view:${targetArg}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
+    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
+  }
+  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options, input.sync);
+  if (dispatched.kind === "result") return dispatched.result;
+  if (dispatched.kind === "sync_entities") return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope });
+  if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
+  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
+}
+
+async function runControlVerb(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  ctx: SurfaceContext,
+  parsed: ParsedCommand,
+  auth: AuthenticatedPermit,
+  effectiveTty: boolean,
+): Promise<CommandRunOutcome> {
+  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  const preFlight = parsed.verb === "emit" && input.sync.ifState !== undefined ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
+  if (preFlight !== undefined && !preFlight.ok) {
+    return { kind: "conflict", result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId) };
+  }
+  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
+  const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
+  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
+    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
+    if (input.sync.format === "json") {
+      const tok = post.syncFrame?.token;
+      return { kind: "ok", result: { ...result, data: tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data }, opts: parsed.options, effectiveTty };
+    }
+    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
+  }
+  return { kind: "ok", result, opts: parsed.options, effectiveTty };
+}
+
+export async function executeTransportCommand(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  authRef: { permitId?: string | undefined },
+  remoteArchive?: SourceArchive,
+): Promise<CommandRunOutcome> {
+  const cmdSpec = resolveTransportCommandSpec(input);
+  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
+  const session = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
+  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
+  if (parsed.options.help) {
+    return { kind: "ok", result: { verb: cmdSpec.verb, stateModified: false, data: { verb: cmdSpec.verb, help: true }, nextCommand: `capcli ${cmdSpec.verb}` }, opts: parsed.options, effectiveTty: false };
+  }
+  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
+  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
+  authRef.permitId = auth.id;
+  const syncInput = !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1" ? { ...input, sync: { ...input.sync, format: "compact" as const } } : input;
+  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
+    return { kind: "ok", result: await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? ""), opts: parsed.options, effectiveTty };
+  }
+  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
+    return { kind: "ok", result: await runCapsSyncCycle(deps, syncInput, auth, narrowScopeKey(auth.scope_key, parsed.options.scopeKey), parsed.options), opts: parsed.options, effectiveTty };
+  }
+  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
+    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive), opts: parsed.options, effectiveTty };
+  }
+  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
+}
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,33 +1,19 @@
-import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
 import { recordDenialAndCheckThrash } from "@capcli/governance";
-import {
-  type AuthenticatedPermit,
-  CLI_COMMAND_SPECS,
-  CapcliDomainError,
-  type CapcliTransportVerb,
-  type CliCommandSpec,
-  FROZEN_LIMITS,
-  type SourceArchive,
-  UnimplementedError,
-  createCapcliError,
-} from "@capcli/protocol";
+import { CapcliDomainError, FROZEN_LIMITS, type SourceArchive, createCapcliError } from "@capcli/protocol";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core } from "./archive.core";
-import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
-import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
 import {
   TRANSPORT_CAPABILITIES,
-  buildDivergenceConflictCore,
   buildSyncDbConfigCore,
   buildTransportOkResultCore,
   classifyErrorInstanceCore,
   mapTransportFailureCore,
 } from "./dyffr.core";
+import { executeTransportCommand } from "./dyffr-dispatch.wire";
 import type { CapcliTransportDeps } from "./dyffr.types";
-import { assertSyncFlagsAllowedCore, buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
+import { buildTransportCommandsCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { runInspectTargetProjection } from "./registry-projection.wire";
-import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
-import { runVerifyVerb } from "./surface-verify.wire";
-import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { dispatchControlVerb } from "./verbs.wire";
+import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 
 export function buildTransportDeps(
   store: CapcliTransportDeps["store"],
@@ -79,7 +65,7 @@
   const traceId = input.traceId || newTraceIdAdapter();
   const authRef: { permitId?: string | undefined } = {};
   try {
-    const cmd = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
+    const cmd = await executeTransportCommand(deps, { ...input, traceId }, authRef, remoteArchive);
     if (cmd.kind === "conflict") return { result: cmd.result };
     const { result, opts, effectiveTty } = cmd;
     const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
@@ -134,132 +120,3 @@
   return rendered;
 }
-
-type CommandRunOutcome =
-... (lines 137-269 moved to dyffr-dispatch.wire.ts)
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -8,7 +8,6 @@
   openEngineStore,
   parseRegistryJson,
   readActiveBundle,
-  readActiveRegistry,
   readInstanceConfig,
   readRuntimeMeta,
   reclaimExpiredLeases,
@@ -92,6 +91,34 @@
   return { activeStore, mirrorLease };
 }
 
+function startDaemonLoop(
+  activeStore: EngineStoreHandle,
+  opts: DaemonStartOptions,
+  bundlesDir: string,
+  journalArchiveDir: string | null,
+  resources: Readonly<Record<string, ResourceSpec>>,
+  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
+  onFatal: () => void,
+): () => void {
+  let lastHeartbeat = 0;
+  let lastSweep = 0;
+  const activeMirror = () => (opts.mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease } : undefined);
+  return startDispatchIntervalAdapter(
+    async (now) => {
+      if (opts.recovery) return;
+      await runDispatchTick(activeStore, bundlesDir, now);
+      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
+      if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
+      if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined) {
+        mirrorState.lease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
+        if (mirrorState.lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) mirrorState.lease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
+        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
+          mirrorState.lease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorState.lease, now);
+          lastHeartbeat = now;
+        }
+      }
+      if (now - lastSweep >= 60_000) {
+        await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
+        lastSweep = now;
+      }
+    },
+    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
+    (err, message, isViewSig, viewSigCode) => {
+      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
+      mirrorState.failure = failure;
+      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) onFatal();
+    },
+  );
+}
+
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
@@ -112,7 +139,7 @@
 ): Promise<DaemonHandle> {
   const bundlesDir = `${opts.stateDir}/public/bundles`;
   const booted = await bootDaemonStore(store, opts);
   const activeStore = booted.activeStore;
-  let mirrorLease = booted.mirrorLease;
+  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = { lease: booted.mirrorLease, failure: undefined };
   const transportCb = onTransport === undefined ? undefined : (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => onTransport(input, archive, activeStore, peerUid);
   const controlCb = onControl === undefined ? undefined : (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) => onControl(verb, payload, token, activeStore, peerUid);
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
@@ -122,38 +149,13 @@
   const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
   const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
   if (!opts.recovery) reclaimExpiredLeases(activeStore);
-  const activeMirror = () => (opts.mirrorUri !== undefined && mirrorLease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorLease } : undefined);
+  const activeMirror = () => (opts.mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease } : undefined);
   if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
-  const firstIo = opts.recovery ? { processed: 0, mirror: mirrorLease } : await runIoOutboxTick(activeStore, resources, activeMirror());
-  if (firstIo.mirror !== undefined) mirrorLease = firstIo.mirror;
-  let lastHeartbeat = 0;
-  let lastSweep = 0;
-  let lastFailure: CaughtFailure | undefined;
+  const firstIo = opts.recovery ? { processed: 0, mirror: mirrorState.lease } : await runIoOutboxTick(activeStore, resources, activeMirror());
+  if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
   const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
-  const stopTimer = startDispatchIntervalAdapter(
-    async (now) => {
-      if (opts.recovery) return;
-      await runDispatchTick(activeStore, bundlesDir, now);
-      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
-      if (ioTick.mirror !== undefined) mirrorLease = ioTick.mirror;
-      if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
-        mirrorLease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
-        if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
-        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
-          mirrorLease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorLease, now);
-          lastHeartbeat = now;
-        }
-      }
-      if (now - lastSweep >= 60_000) {
-        await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
-        lastSweep = now;
-      }
-    },
-    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
-    (err, message, isViewSig, viewSigCode) => {
-      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
-      lastFailure = failure;
-      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) void stopFnRef.current?.();
-    },
-  );
+  const stopTimer = startDaemonLoop(activeStore, opts, bundlesDir, journalArchiveDir, resources, mirrorState, () => void stopFnRef.current?.());
   let resolveStopped: (() => void) | undefined;
   const stoppedPromise = new Promise<void>((resolve) => { resolveStopped = resolve; });
   let stopped = false;
   const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       try {
-        if (opts.mirrorUri !== undefined && mirrorLease !== undefined && lastFailure?.kind !== "capcli") await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
+        if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli") await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease);
       } finally {
         await rpc.stop();
         await webhook.stop();
         if (activeStore !== store) activeStore.close();
         resolveStopped?.();
       }
-      if (lastFailure !== undefined) {
-        const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
-        throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
+      if (mirrorState.failure !== undefined) {
+        const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
+        throw createCapcliError(mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
       }
     },
     waitUntilStopped: () => stoppedPromise,
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -69,6 +69,43 @@
   return EXIT_CODES.OK;
 }
 
+async function dispatchNonLifecycleCli(
+  shell: ExtractedShellArgs,
+  ctx: SurfaceContext,
+  effectiveHeaders: Readonly<Record<string, string>>,
+  effectiveTty: boolean,
+  permitToken: string | undefined,
+): Promise<ExitCode> {
+  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
+  const endpoint = await resolveActiveEndpoint(ctx, envName);
+  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
+  if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
+    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
+  }
+  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
+  if (endpoint !== undefined) {
+    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), {
+      argv: shell.passthroughArgv,
+      isTty: effectiveTty,
+      authHeader: permitToken,
+      headers: effectiveHeaders,
+    });
+  }
+  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up", "caller", undefined, undefined, "capcli up");
+  }
+  if (shell.verb === "mcp") return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
+  const store = openEngineStore(ctx.storePath);
+  try {
+    return await serveDyffrCliAdapter(createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty)), {
+      argv: shell.passthroughArgv,
+      isTty: effectiveTty,
+      authHeader: permitToken,
+      headers: effectiveHeaders,
+    });
+  } finally {
+    store.close();
+  }
+}
+
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
@@ -88,43 +125,7 @@
         ? { ...shell.headers, "x-capcli-session": sessionId }
         : shell.headers;
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
-    const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
-    const endpoint = await resolveActiveEndpoint(ctx, envName);
-    const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
-    if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
-      return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
-    }
-    if (shell.verb === "mcp" && endpoint !== undefined) return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
-    if (endpoint !== undefined) {
-      const remoteApp = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
-      return await serveDyffrCliAdapter(remoteApp, {
-        argv: shell.passthroughArgv,
-        isTty: effectiveTty,
-        authHeader: permitToken,
-        headers: effectiveHeaders,
-      });
-    }
-    if (endpoint === undefined && detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
-      throw createCapcliError(
-        "E_NEEDS_INPUT",
-        "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
-        "caller",
-        undefined,
-        undefined,
-        "capcli up",
-      );
-    }
-    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
-    const store = openEngineStore(ctx.storePath);
-    try {
-      const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty);
-      return await serveDyffrCliAdapter(createCapcliTransportApp(deps), {
-        argv: shell.passthroughArgv,
-        isTty: effectiveTty,
-        authHeader: permitToken,
-        headers: effectiveHeaders,
-      });
-    } finally {
-      store.close();
-    }
+    return await dispatchNonLifecycleCli(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
   } catch (error) {
     const info = extractErrorInfoAdapter(error);
     return handleCliFailure(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode));
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -151,6 +151,11 @@
   };
 }
 
+function buildEmitAuditMeta(opts: VerbCommandOptions): string | undefined {
+  const auditObj = { ...(opts.intent !== undefined ? { intent: opts.intent } : {}), ...(opts.session !== undefined ? { session_id: opts.session } : {}) };
+  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
+}
+
 async function runLiveEmit(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
@@ -175,18 +180,17 @@
     const upcasted = await upcastFixtureInput(bundleDir, fixResolved.fixture.schema_ver, fixResolved.cellEntry.schema_ver, fixResolved.fixture.message, null, payload, DEFAULT_SYSTEM_LIMITS.timeout_ms);
     admittedPayload = upcasted.payload;
   }
-  const auditObj = { ...(opts.intent !== undefined ? { intent: opts.intent } : {}), ...(opts.session !== undefined ? { session_id: opts.session } : {}) };
   const emitted = admitSignal(store, {
     target: effectiveTarget,
     payload: admittedPayload,
     schema: targetSpec.schema,
     permitId: auth.id,
     signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
     corrId: opts.corrId,
     taint: auth.taint,
     requireClean: targetSpec.requireClean,
     scopeKey,
     dedupKey: opts.dedupKey,
     precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
-    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
+    auditMetaJson: buildEmitAuditMeta(opts),
   });
   const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
```
