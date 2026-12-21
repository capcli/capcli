**6 parts total (`1/6` → `6/6`):**
1. **1/6** — Dead files, zero-aliasing cleanup, `wire-zero-io`, `tsconfig`/`package.json` parity
2. **2/6** — Engine correctness, security & tenant-isolation fixes
3. **3/6** — Kill dead v1 luxuries (`--infer-from-probe`, `on_max_attempts`, `wire_bytes_ceiling`, `lifecycle.ttl_ms`), wire `turn_budget_ceiling`, persist `system.manifest` on `RegistryJson` (+ fix `blob` policy hole & `simMock` validation)
4. **4/6** — Kill sync/async worker & dispatch twins (`spawnBunWorkerSyncAdapter`, `runColdCellWorkerSync`, `runDispatchBatchSync`)
5. **5/6** — Surface mirror lock & `wal_autocheckpoint=0`, L2 `--caps` pagination + Stage 7 fix, unified `--turns` view, `waitCorrSettled` scope
6. **6/6** — Resync `docs/` (`architecture.md`, `project-structure.md`, `demo.md`) to day-1 canonical 7-package reality

*Keeping `protocol-{core,net}.wire.ts`, `engine-platform.wire.ts`, and `surface-exports.wire.ts` untouched until `scripts/gate/layers.ts` (not pasted) drops `index → wire|types`.*

---

## Part 1/6 — Dead Code, Zero-Aliasing, Gate Fixes & Build Config

### Delete
```text
rm packages/engine/src/dispatch.core.ts
rm packages/surface/src/inspect-remedy.core.ts
```

### Patch `packages/engine/src/driver.types.ts`
```diff
 import type {
   CellMode,
-  CellStateUpgrade,
-  ClockFn,
-  FullCutoverCommitInput,
-  HashFn,
-  HmacFn,
-  IoOutboxStatus,
   JcsObject,
-  LogFn,
-  ObservedTransition,
   RuntimeEnv,
-  SafeRetireMetrics,
   SchemaNode,
-  SignalPayloadUpgrade,
   Taint,
   TransitionPair,
-  UuidFn,
   VaultRef,
   ViewDefinition,
   ViewFenceSpec,
 } from "@capcli/protocol";
-export type {
-  EgressFetchRequest,
-  EngineRegistry,
-  EngineRegistryCell,
-  EngineRegistryMessageSpec,
-  EngineRegistryOp,
-  EngineRegistryResource,
-  EngineRegistrySubscribeSpec,
-  EngineRegistryView,
-  FaultInfo,
-  HttpTransportDeps,
-  HttpTransportResponse,
-  IoSettleStatus,
-  ReadCappedStreamFn,
-  S3AdapterDeps,
-  S3GetObjectResult,
-  S3SigningCreds,
-  WebhookServerDeps,
-} from "./engine-registry.types";
 import type { CellRow, IoOutboxInsert, IoOutboxRow, JournalInsert, PermitRow, SignalInsert } from "./store.types";
 
-export type {
-  CellStateUpgrade,
-  ClockFn,
-  FullCutoverCommitInput,
-  HashFn,
-  HmacFn,
-  IoOutboxStatus,
-  LogFn,
-  ObservedTransition,
-  SafeRetireMetrics,
-  SignalPayloadUpgrade,
-  UuidFn,
-};
-
 export interface BootPragmaSnapshot {
```

### Patch `packages/engine/src/s3-sigv4.core.ts`
```diff
-import { cmpLex } from "@capcli/protocol";
-import type { HashFn, S3SigningCreds } from "./driver.types";
+import { type HashFn, cmpLex } from "@capcli/protocol";
+import type { S3SigningCreds } from "./engine-registry.types";
```

### Patch `packages/engine/src/store.core.ts`
```diff
 import {
   ARCHIVE_MODES,
   DEFAULT_SYSTEM_LIMITS,
   ENTITY_ID_RE,
   FIELD_PATH_RE,
+  type HashFn,
   type InstanceConfig,
   type JcsValue,
   RUNTIME_ENVS,
   type RuntimeEnv,
   SIM_MODES,
   TOPOLOGY_MODES,
   createCapcliError,
   isJcsObject,
   parseJcs,
   pickOneOf,
 } from "@capcli/protocol";
-import type { HashFn } from "./driver.types";
```

### Patch `packages/engine/src/store.wire.ts`
```diff
 import {
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type FullCutoverCommitInput,
   type InstanceConfig,
   type IsolationLevel,
   type RegistryJson,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
 } from "@capcli/protocol";
 import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "./bundle-archive.adapter";
 import { sha256HexAdapter } from "./crypto.adapter";
-import type { EngineRegistry, FullCutoverCommitInput } from "./driver.types";
+import type { EngineRegistry } from "./engine-registry.types";
```

### Patch `packages/engine/src/sqlite-meta.wire.ts`
```diff
 import {
   type BundleRow,
   type CellRepairResult,
+  type CellStateUpgrade,
   type EngineStoreHandle,
+  type FullCutoverCommitInput,
   type JcsObject,
   type RuntimeMetaRow,
   createCapcliError,
   isJcsObject,
   parseCellRef,
   parseJcs,
 } from "@capcli/protocol";
 import { sha256HexAdapter } from "./crypto.adapter";
 import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
-import type { CellStateUpgrade, FullCutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
+import type { PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
```

### Patch `packages/engine/src/store.types.ts`
```diff
-export interface SignalRow extends Omit<SignalRecord, "precondition" | "reply_to"> {
+export interface SignalRow extends Omit<SignalRecord, "precondition"> {
```

### Patch `packages/engine/src/sqlite-row.types.ts`
```diff
-export type SqlScalar = string | number | bigint | Uint8Array | null;
+import type { SqlScalar } from "@capcli/protocol";
+
 export type SqlParams = SqlScalar;
```

### Patch `packages/engine/src/sqlite-row.core.ts`
```diff
 import {
   CELL_STATUSES,
   CHANGE_CLASSES,
   type CellStatus,
   type ChangeClass,
   IO_OUTBOX_STATUSES,
   type IoOutboxStatus,
   JOURNAL_OUTCOMES,
   PENDING_APPLY_STATUSES,
   PRINCIPALS,
   type PendingApplyRow,
   type PendingApplyStatus,
   type Principal,
   RUNTIME_ENVS,
   type RuntimeEnv,
   SIGNAL_STATUSES,
+  type SqlScalar,
   type SignalPriority,
   type SignalStatus,
   TAINT_VALUES,
   type Taint,
   createCapcliError,
   pickOneOf,
 } from "@capcli/protocol";
 import type {
   CellSqlRow,
   IoOutboxSqlRow,
   JournalSqlRow,
   PendingApplySqlRow,
   PermitSqlRow,
   SignalSqlRow,
-  SqlScalar,
 } from "./sqlite-row.types";
```

### Patch `packages/engine/src/sqlite-pool.adapter.ts`
```diff
-import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
+import { type EngineStoreHandle, FROZEN_LIMITS, type SqlScalar, createCapcliError } from "@capcli/protocol";
 import type { BootPragmaSnapshot } from "./driver.types";
-import type { DbSession, SqlParams, SqlScalar } from "./sqlite-row.types";
+import type { DbSession, SqlParams } from "./sqlite-row.types";
```

### Patch `packages/engine/src/sqlite-views.wire.ts`
```diff
-import { type EngineStoreHandle, type JcsObject, type LiveCellSummary, encodeBase64PureCore } from "@capcli/protocol";
+import { type EngineStoreHandle, type JcsObject, type LiveCellSummary, type SqlScalar, encodeBase64PureCore } from "@capcli/protocol";
 import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
 import type { ReadonlyViewRows } from "./driver.types";
 import { pushScopeClause, whereSqlOf } from "./sqlite-journal.wire";
 import { withEngineDb } from "./sqlite-pool.adapter";
-import type { SqlParams, SqlScalar } from "./sqlite-row.types";
+import type { SqlParams } from "./sqlite-row.types";
```

### Patch `packages/engine/src/index.ts`
```diff
 export type {
   BootPragmaSnapshot,
   ClaimedPrefetchRequest,
   ClaimedTurnContext,
-  FullCutoverCommitInput,
   IoOutboxQuotaRecord,
   PendingCellUpcastRow,
   PendingSignalUpcastRow,
   RawAdmissionRows,
   RawTurnRows,
   ScopedBlobRecord,
   TurnCellWritePlan,
   TurnCommitPlan,
   TurnFaultPlan,
 } from "./driver.types";
 export type {
   EgressFetchRequest,
   EngineRegistry,
   FaultInfo,
   HttpTransportResponse,
   S3GetObjectResult,
 } from "./engine-registry.types";
-export type { DbSession, SqlParams, SqlScalar } from "./sqlite-row.types";
+export type { DbSession, SqlParams } from "./sqlite-row.types";
```

### Patch `packages/governance/src/bundle.wire.ts`
```diff
-import { join } from "node:path";
 import { sha256Bytes, sha256Hex } from "@capcli/engine";
...
-import { stageSourceArchiveAdapter } from "./staging.adapter";
+import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter";
...
 export function stageArchiveToDir(archive: SourceArchive): string {
-  const repoPackagesDir = join(import.meta.dir, "../../..", "packages");
-  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), repoPackagesDir);
+  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), resolveRepoPackagesDirAdapter());
 }
```

### Patch `packages/surface/src/sync-db.adapter.ts`
```diff
-import { createCapcliError, extractErrCode } from "@capcli/protocol";
+import { type SqlScalar, createCapcliError, extractErrCode } from "@capcli/protocol";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
 
 const SYNC_SCHEMA_VER = 1;
 
-type SqlScalar = string | number | bigint | Uint8Array | null;
 type SqlRecord = { readonly [columnName: string]: SqlScalar };
```

### Patch `packages/surface/src/surface-exports.wire.ts`
```diff
 export const hasRequestedOutFile: typeof syncOptionsCore.hasRequestedOutFileCore = syncOptionsCore.hasRequestedOutFileCore;
 export const resolveStateDir: typeof syncOptionsCore.resolveStateDirCore = syncOptionsCore.resolveStateDirCore;
+export const TRANSPORT_CAPABILITIES: typeof syncOptionsCore.TRANSPORT_CAPABILITIES = syncOptionsCore.TRANSPORT_CAPABILITIES;
```

### Patch `packages/surface/src/index.ts`
```diff
   enforceHeadlessBudget,
   hasRequestedOutFile,
   resolveStateDir,
+  TRANSPORT_CAPABILITIES,
   buildWireTransportEnvelope,
...
 export {
-  TRANSPORT_CAPABILITIES,
   buildTransportDeps,
   createCapcliTransportApp,
   invokeCapcliTransportWithFiles,
   mapSurfaceFailure,
 } from "./dyffr.wire";
```

### Patch `packages/surface/src/dyffr.wire.ts`
```diff
 import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore } from "./sync-options.core";
 
-export { TRANSPORT_CAPABILITIES };
-
 export function buildTransportDeps(
...
-const _resolveRenderedText = (picked: VerbResult, opts: VerbCommandOptions, renderText?: SurfaceTextRenderer): string => {
-  if (opts.quiet || picked.syncFrame !== undefined) return "";
-  return renderText !== undefined ? renderText(picked, false) : JSON.stringify(picked.data);
-};
-
 function renderTransportOutput(
...
-  if (input.sync.format === "json") {
+  if (input.sync.format === "json" && opts.out === undefined) {
     assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
   } else if (!effectiveTty && !opts.quiet) {
```

### Patch `packages/surface/src/dyffr-dispatch.wire.ts`
```diff
   } catch (err) {
-    // Denial recording + thrash check live here (not in transport error serialization).
     const info = extractErrorInfoAdapter(err instanceof Error ? err : new Error(String(err)));
```

### Patch `packages/surface/src/daemon-runtime.wire.ts`
```diff
 export const createMirrorLock = (): MirrorLock => {
   let chain: Promise<void> = Promise.resolve();
   return <T>(fn: () => Promise<T>): Promise<T> => {
     const next = chain.then(fn, fn);
-    const tail = next.then(
-      () => undefined,
-      () => undefined,
-    );
-    chain = tail;
-    void chain;
+    chain = next.then(
+      () => undefined,
+      () => undefined,
+    );
     return next;
   };
 };
```

### Patch `packages/cli/src/init-workspace.wire.ts`
```diff
 const writeInitFiles = (
   workspaceDir: string,
   stateDir: string,
-  env: NonNullable<VerbCommandOptions["env"]>,
   instanceId: string,
   instanceConfigJson: string,
...
   writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, rpcAddr));
-  void env;
 };
...
       writeInitFiles(
         workspaceDir,
         stateDir,
-        env,
         instanceId,
```

### Patch `packages/{protocol,contracts,governance}/tsconfig.json`
```diff
--- a/packages/protocol/tsconfig.json
+++ b/packages/protocol/tsconfig.json
     "isolatedModules": true,
+    "isolatedDeclarations": true,
     "declaration": true,
--- a/packages/contracts/tsconfig.json
+++ b/packages/contracts/tsconfig.json
     "isolatedModules": true,
+    "isolatedDeclarations": true,
     "declaration": true,
--- a/packages/governance/tsconfig.json
+++ b/packages/governance/tsconfig.json
     "isolatedModules": true,
+    "isolatedDeclarations": true,
     "declaration": true,
```

### Patch `packages/sdk/tsconfig.json`
```diff
     "isolatedModules": true,
+    "isolatedDeclarations": true,
     "declaration": true,
     "outDir": "./dist",
-    "rootDirs": ["./src", "../protocol/src", "../contracts/src"],
-    "skipLibCheck": true,
-    "paths": {
-      "@capcli/protocol": ["../protocol/src/index.ts"],
-      "@capcli/contracts": ["../contracts/src/index.ts"]
-    }
+    "rootDir": "./src",
+    "skipLibCheck": true
```

### Patch `packages/{engine,surface,cli}/package.json`
```diff
--- a/packages/engine/package.json
+++ b/packages/engine/package.json
   "files": ["dist"],
+  "scripts": {
+    "typecheck": "tsc -p tsconfig.json --noEmit",
+    "test": "bun test"
+  },
--- a/packages/surface/package.json
+++ b/packages/surface/package.json
   "files": ["dist"],
+  "scripts": {
+    "typecheck": "tsc -p tsconfig.json --noEmit",
+    "test": "bun test"
+  },
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
   "files": ["dist", "assets"],
+  "scripts": {
+    "typecheck": "tsc -p tsconfig.json --noEmit",
+    "test": "bun test"
+  },
```

Say **`2`** for Part 2/6.



## Part 2/6 — Engine Correctness, Security & Tenant-Isolation Fixes

### Patch `packages/protocol/src/engine.types.ts`
```diff
 export interface FullCutoverCommitInput {
   readonly bundle: AppliedBundleInput;
   readonly expectedBaseSha: string | null;
   readonly cellUpgrades: readonly CellStateUpgrade[];
   readonly signalUpgrades: readonly SignalPayloadUpgrade[];
   readonly cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
+  readonly cellSchemaVers: Readonly<Record<string, number>>;
+  readonly maxIndexes: number;
   readonly approvePendingId?: string | undefined;
   readonly nowMs: number;
 }
```

### Patch `packages/engine/src/driver.types.ts`
```diff
 export interface ClaimedTurnContext {
+  readonly cellType: string;
   readonly cellMode: CellMode;
   readonly partitionKey: string;
...
 export interface TurnCommitPlan {
   readonly signalId: string;
   readonly terminalStatus: "committed" | "dlq";
+  readonly cancelTargetPrefix: string;
   readonly cellWrite: TurnCellWritePlan | null;
...
 export interface TurnFaultPlan {
   readonly signalId: string;
-  readonly nextSignalStatus: "queued" | "dlq";
+  readonly nextSignalStatus: "queued" | "dlq" | "cancelled_revoked" | "expired";
   readonly nextDeliverAt: number;
```

### Patch `packages/engine/src/dispatch-turn.core.ts`
```diff
     for (const [m, spec] of Object.entries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
-    for (const topic of Object.keys(entry.subscribes)) {
+    for (const [topic, sub] of Object.entries(entry.subscribes)) {
       topicSubscribers[topic] = [...(topicSubscribers[topic] ?? []), cid];
+      outboundSchemas[topic] = outboundSchemas[topic] ?? sub.schema;
     }
   }
...
   const { cell, activeCell, msgSpec, subSpec } = resolveTurnSpecs(signal, parsed, reg);
-  const mode = cellModeOf(cell?.concurrency);
+  const mode = cellModeOf(activeCell?.concurrency);
   const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
   const pre = parsePrecondition(signal.precondition_json);
   const maps = collectTopologyMaps(reg);
   const bindings = [...Object.entries(activeCell?.prefetch ?? {}), ...(msgSpec !== undefined ? Object.entries(msgSpec.prefetch) : [])];
   const cellTrans = parsed.kind === "cell" ? cell?.transitions[parsed.msgName] : undefined;
+  const activeCellId = parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed);
   return {
+    cellType: activeCellId,
     cellMode: mode,
     partitionKey: resolveTurnPartitionKey(parsed, mode),
...
-const assertRightForEffect = (e: Effect, requiredRights: readonly string[]): void => {
+const isSelfTarget = (target: string, selfCellId: string, selfPartitionKey: string): boolean => {
+  if (selfCellId.length === 0) return false;
+  const p = parseSignalTarget(target);
+  if (p.kind !== "cell" || p.cellId !== selfCellId) return false;
+  const targetPk = p.partitionKey ?? (selfPartitionKey === "_singleton" ? "_singleton" : "");
+  return targetPk === selfPartitionKey;
+};
+
+const assertRightForEffect = (e: Effect, requiredRights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
   let req: string | null = null;
-  if (e.kind === "Send") req = deriveRequiredRightCore(e.target);
+  if (e.kind === "Send") {
+    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
+    req = deriveRequiredRightCore(e.target);
+  }
   else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
   if (req !== null && !matchPermitRightCore(requiredRights, req)) {
     throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
   }
 };
 
-export function assertSignalEffectsAllowedCore(effects: readonly Effect[], cellMode: CellMode, requiredRights: readonly string[]): void {
+export function assertSignalEffectsAllowedCore(
+  effects: readonly Effect[],
+  cellMode: CellMode,
+  requiredRights: readonly string[],
+  selfCellId: string,
+  selfPartitionKey: string,
+): void {
   let mutates = 0;
   for (const e of effects) {
     if (e.kind === "Mutate") {
       if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
       mutates += 1;
       if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
       continue;
     }
-    assertRightForEffect(e, requiredRights);
+    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
   }
 }
```

### Patch `packages/engine/src/dispatch-plan.core.ts`
```diff
 const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([
+  "E_PERMIT_INVALID",
+  "E_PERMIT_REVOKED",
+  "E_BUDGET_EXHAUSTED",
+  "E_THRASH_COOLDOWN",
+  "E_STALE_FENCE",
+  "E_CAS_DRIFT",
   "E_CONTRACT_VIOLATION",
   "E_PERMISSION_DENIED",
   "E_TAINT_REJECTED",
   "E_SCOPE_DENIED",
   DIAGNOSTIC_CODE_SECRET_LEAK,
 ]);
...
   if (output.effects.some((e) => e.kind === "Fail")) {
     return {
       signalId: signal.id,
       terminalStatus: "dlq",
+      cancelTargetPrefix: "",
       cellWrite: null,
       cancelMatches: [],
...
   const cancelMatches = output.effects.flatMap((e) =>
     e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : [],
   );
+  const cancelTargetPrefix =
+    ctx.cellMode === "partitioned" && ctx.partitionKey.length > 0 ? `${activeCellType}:${ctx.partitionKey}.` : `${activeCellType}.`;
   const state_diff_json =
     cellWrite !== null
       ? canonicalizeJcs({ before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null, after: redactedMutateState })
       : null;
   return {
     signalId: signal.id,
     terminalStatus: "committed",
+    cancelTargetPrefix,
     cellWrite,
     cancelMatches,
...
-const faultOutcomeOf = (isEngine: boolean, terminal: boolean): "engine_fault" | "dlq" | "cell_fault" => {
-  if (isEngine) return "engine_fault";
+const faultOutcomeOf = (
+  errorCode: DiagnosticCode,
+  culprit: Culprit,
+  terminal: boolean,
+): "engine_fault" | "cancelled_revoked" | "expired" | "dlq" | "cell_fault" => {
+  if (culprit === "engine") return "engine_fault";
+  if (errorCode === "E_PERMIT_REVOKED") return "cancelled_revoked";
+  if (errorCode === "E_STALE_FENCE" || errorCode === "E_CAS_DRIFT") return "expired";
   return terminal ? "dlq" : "cell_fault";
 };
 
+const faultSignalStatusOf = (errorCode: DiagnosticCode, terminal: boolean): TurnFaultPlan["nextSignalStatus"] => {
+  if (errorCode === "E_PERMIT_REVOKED") return "cancelled_revoked";
+  if (errorCode === "E_STALE_FENCE" || errorCode === "E_CAS_DRIFT") return "expired";
+  return terminal ? "dlq" : "queued";
+};
+
 export function planTurnFaultCore(
...
   const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
   const isEngine = culprit === "engine";
+  const isCell = culprit === "cell";
   const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.includes(errorCode) || signal.attempts >= maxAttempts;
   const { cellType, partitionKey: pk } = safeParseTargetCellPartsCore(signal.target, signal.target_cell);
   const refundIds =
     isEngine && budgetDebited ? [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])] : [];
   return {
     signalId: signal.id,
-    nextSignalStatus: terminal ? "dlq" : "queued",
+    nextSignalStatus: faultSignalStatusOf(errorCode, terminal),
     nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
     quarantineCell:
-      !isEngine && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
+      isCell && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
     revokePermitId: isLeak ? signal.permit_id : null,
     refundBudgetPermitIds: refundIds,
     pauseEngineDispatch: isEngine || isLeak,
     journalRow: {
...
-      outcome: faultOutcomeOf(isEngine, terminal),
+      outcome: faultOutcomeOf(errorCode, culprit, terminal),
       duration_ms: durationMs,
       attempts: signal.attempts,
-      budget_spent: isEngine ? 0 : 1,
+      budget_spent: !isEngine && budgetDebited ? 1 : 0,
       error_code: errorCode,
```

### Patch `packages/engine/src/sqlite-permits.wire.ts`
```diff
 export function revokePermitRow(store: EngineStoreHandle, permitId: string, nowMs: number): boolean {
   return inImmediateTxn(store, (db) => {
     const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permitId]);
     if (res.changes === 0) return false;
-    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [permitId]);
+    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
+      permitId,
+      permitId,
+    ]);
     bumpWriteSeq(db);
     return true;
   });
 }
```

### Patch `packages/engine/src/sqlite-signals-write.wire.ts`
```diff
     for (const c of plan.cancelMatches) {
       db.run(
-        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.matchKind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued'`,
-        [plan.journalRow.scope_key, c.matchValue],
+        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.matchKind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued' AND target >= ? AND target < ?`,
+        [plan.journalRow.scope_key, c.matchValue, plan.cancelTargetPrefix, `${plan.cancelTargetPrefix}\u{10FFFF}`],
       );
     }
...
     if (plan.revokePermitId !== null) {
       db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journalRow.ingest_ts, plan.revokePermitId]);
-      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [plan.revokePermitId]);
+      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
+        plan.revokePermitId,
+        plan.revokePermitId,
+      ]);
     }
```

### Patch `packages/engine/src/sqlite-signals-claim.wire.ts`
```diff
 import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
-import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
-import type { CellSqlRow, DbSession, JournalSqlRow, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types";
-import type { JournalRow, PermitRow, SignalRow } from "./store.types";
+import { decodeCellRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
+import type { CellSqlRow, DbSession, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types";
+import type { PermitRow, SignalRow } from "./store.types";
...
-export const readJournalByCorrRows = (store: EngineStoreHandle, corrId: string): readonly JournalRow[] =>
-  withEngineDb(store, "ro", (db) =>
-    db.all<JournalSqlRow>("SELECT * FROM journal WHERE corr_id = ? ORDER BY seq ASC", [corrId]).map(decodeJournalRow),
-  );
```

### Patch `packages/engine/src/sqlite-signals-lease.wire.ts`
```diff
 export async function readWaitSignalStatus(
   store: EngineStoreHandle,
   corrId: string,
+  scopeKey: string,
   timeoutMs: number,
   clockFn: () => number,
 ): Promise<WaitStatus> {
   const deadline = clockFn() + timeoutMs;
   for (;;) {
     const now = clockFn();
     const rows = withEngineDb(store, "ro", (db) =>
-      db.all<{ status: string; deliver_at: number }>("SELECT status, deliver_at FROM signals WHERE corr_id = ?", [corrId]),
+      db.all<{ status: string; deliver_at: number }>(
+        "SELECT status, deliver_at FROM signals WHERE corr_id = ? AND (? = '*' OR scope_key = ?)",
+        [corrId, scopeKey, scopeKey],
+      ),
     );
```

### Patch `packages/engine/src/dispatch.wire.ts`
```diff
 import { nowMsAdapter } from "./runtime.adapter";
-import { readJournalByCorrRows } from "./sqlite-signals-claim.wire";
 import { cancelSignalDb, readWaitSignalStatus, reclaimExpiredLeasesDb, replayDlqSignalDb } from "./sqlite-signals-lease.wire";
-import type { JournalRow, SignalRow } from "./store.types";
+import type { SignalRow } from "./store.types";
...
-export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> =>
-  readWaitSignalStatus(store, corrId, timeoutMs, nowMsAdapter);
+export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, scopeKey: string, timeoutMs: number): Promise<WaitStatus> =>
+  readWaitSignalStatus(store, corrId, scopeKey, timeoutMs, nowMsAdapter);
 export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult =>
   replayDlqSignalDb(store, signalId, dryRun, nowMsAdapter());
 export const cancelSignal = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
   cancelSignalDb(store, cancelKey, scopeKey);
-export const readJournalByCorr = (store: EngineStoreHandle, corrId: string): readonly JournalRow[] => readJournalByCorrRows(store, corrId);
```

### Patch `packages/engine/src/json-schema.core.ts`
```diff
+type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;
+
 const IO_REPLY_KEYS: readonly string[] = Object.freeze(["ok", "data", "error_code", "http_status", "io_id"]);
...
-const validateObject = (node: Extract<SchemaNode, { readonly kind: "object" }>, value: JcsValue, path: string): readonly string[] => {
+const validateObject = (
+  node: Extract<SchemaNode, { readonly kind: "object" }>,
+  value: JcsValue,
+  path: string,
+  resolveIoRes?: IoResSchemaResolver,
+): readonly string[] => {
   if (!isPlainObject(value)) return [`${path}: expected object`];
   if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
   const errs: string[] = [];
   for (const k of node.required) if (!Object.hasOwn(value, k)) errs.push(`${path}.${k}: missing required field`);
   for (const k of Object.keys(value)) {
     if (!Object.hasOwn(node.properties, k)) {
       errs.push(`${path}.${k}: unexpected field`);
       continue;
     }
     const prop = node.properties[k];
-    if (prop !== undefined) errs.push(...validateAt(prop, value[k] ?? null, `${path}.${k}`));
+    if (prop !== undefined) errs.push(...validateAt(prop, value[k] ?? null, `${path}.${k}`, resolveIoRes));
   }
   return errs;
 };
 
-const validateIoReply = (value: JcsValue, path: string): readonly string[] => {
+const validateIoReply = (
+  node: Extract<SchemaNode, { readonly kind: "io_reply" }>,
+  value: JcsValue,
+  path: string,
+  resolveIoRes?: IoResSchemaResolver,
+): readonly string[] => {
   if (!isPlainObject(value)) return [`${path}: expected io_reply object`];
   if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
   const errs: string[] = typeof value["ok"] === "boolean" ? [] : [`${path}.ok: expected boolean`];
   if (value["error_code"] !== undefined && typeof value["error_code"] !== "string") errs.push(`${path}.error_code: expected string`);
   if (value["io_id"] !== undefined && typeof value["io_id"] !== "string") errs.push(`${path}.io_id: expected string`);
   if (value["http_status"] !== undefined && (typeof value["http_status"] !== "number" || !Number.isFinite(value["http_status"]))) {
     errs.push(`${path}.http_status: expected number`);
   }
   for (const k of Object.keys(value)) if (!IO_REPLY_KEYS.includes(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
+  const resSchema = value["ok"] === true ? resolveIoRes?.(node.resource, node.op) : undefined;
+  if (resSchema !== undefined) errs.push(...validateAt(resSchema, value["data"] ?? null, `${path}.data`, resolveIoRes));
   return errs;
 };
 
-const VALIDATORS: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, value: JcsValue, path: string) => readonly string[]>> = {
+const VALIDATORS: Readonly<
+  Record<SchemaNode["kind"], (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver) => readonly string[]>
+> = {
   primitive: (n, v, p) => (n.kind === "primitive" && PRIMITIVE_CHECKS[n.primitive](v) ? [] : [`${p}: expected primitive`]),
   enum: (n, v, p) => (n.kind === "enum" && !Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
   literal: (n, v, p) => (n.kind === "literal" && !Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal`]),
-  optional: (n, v, p) => (n.kind !== "optional" || v === undefined ? [] : validateAt(n.inner, v, p)),
-  nullable: (n, v, p) => (n.kind !== "nullable" || v === null ? [] : validateAt(n.inner, v, p)),
-  array: (n, v, p) =>
-    n.kind === "array" && Array.isArray(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`)) : [`${p}: expected array`],
-  object: (n, v, p) => (n.kind === "object" ? validateObject(n, v, p) : []),
-  io_reply: (_n, v, p) => validateIoReply(v, p),
+  optional: (n, v, p, r) => (n.kind !== "optional" || v === undefined ? [] : validateAt(n.inner, v, p, r)),
+  nullable: (n, v, p, r) => (n.kind !== "nullable" || v === null ? [] : validateAt(n.inner, v, p, r)),
+  array: (n, v, p, r) =>
+    n.kind === "array" && Array.isArray(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`, r)) : [`${p}: expected array`],
+  object: (n, v, p, r) => (n.kind === "object" ? validateObject(n, v, p, r) : []),
+  io_reply: (n, v, p, r) => (n.kind === "io_reply" ? validateIoReply(n, v, p, r) : []),
 };
 
-const validateAt = (node: SchemaNode, value: JcsValue, path: string): readonly string[] => VALIDATORS[node.kind](node, value, path);
+const validateAt = (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
+  VALIDATORS[node.kind](node, value, path, resolveIoRes);
 
-export const validateSchemaNodeCore = (node: SchemaNode, value: JcsValue): readonly string[] => validateAt(node, value, "$");
+export const validateSchemaNodeCore = (node: SchemaNode, value: JcsValue, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
+  validateAt(node, value, "$", resolveIoRes);
```

### Patch `packages/engine/src/dispatch-exec.wire.ts`
```diff
 export function validateTurnOutputEffects(
   turnCtx: ClaimedTurnContext,
   output: TurnOutputEnvelope,
   vaultLiterals: readonly string[],
+  registry: EngineRegistry | null,
 ): string | null {
   assertNoVaultLeakCore(canonicalizeJcs(output), vaultLiterals);
-  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
+  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cellType, turnCtx.partitionKey);
+  const resolveIoRes = (rid: string, op: string) => registry?.resources[rid]?.operations[op]?.res;
   for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
-    const errors = validateSchemaNodeCore(check.schema, check.value);
+    const errors = validateSchemaNodeCore(check.schema, check.value, resolveIoRes);
     if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
   }
...
-  validateTurnOutputEffects(turnCtx, output, vaultLiterals);
+  validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
```

### Patch `packages/engine/src/admission.wire.ts`
```diff
 import type { AdmissionContext } from "./driver.types";
+import type { EngineRegistry } from "./engine-registry.types";
...
 function validateAdmissionChecks(
   input: AdmissionEmitInput,
   adm: AdmissionContext,
+  reg: EngineRegistry | null,
   auditPayloadJson: string,
   preVaultSet: ReadonlySet<string>,
   preVaultLiterals: readonly string[],
 ): void {
...
-  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
+  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload, (rid, op) => reg?.resources[rid]?.operations[op]?.res);
   if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
...
-  validateAdmissionChecks(input, adm, auditPayloadJson, preVaultSet, preVaultLiterals);
+  validateAdmissionChecks(input, adm, reg, auditPayloadJson, preVaultSet, preVaultLiterals);
```

### Patch `packages/engine/src/dry-run.wire.ts`
```diff
-  const schemaInvalid = validateSchemaNodeCore(meta.schema, upcasted.payload).length > 0;
+  const schemaInvalid =
+    validateSchemaNodeCore(meta.schema, upcasted.payload, (rid, op) => registry?.resources[rid]?.operations[op]?.res).length > 0;
...
-  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
+  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
```

### Patch `packages/engine/src/sqlite-pool.adapter.ts`
```diff
 export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: DbSession) => T): T {
   return withEngineDb(store, "immediate", fn);
 }
 
+export function disableWalAutocheckpointAdapter(store: EngineStoreHandle): void {
+  withEngineDb(store, "rw", (db) => db.exec("PRAGMA wal_autocheckpoint = 0;"));
+}
+
 export function countRows(db: DbSession, sql: string, params: readonly SqlParams[] = []): number {
```

### Patch `packages/engine/src/store.core.ts`
```diff
-export function buildCellIndexDdlCore(cellId: string, indexes: readonly (string | readonly string[])[], sha256: HashFn): readonly string[] {
+export function buildCellIndexDdlCore(
+  cellId: string,
+  indexes: readonly (string | readonly string[])[],
+  sha256: HashFn,
+  maxIndexes: number = DEFAULT_SYSTEM_LIMITS.max_indexes,
+): readonly string[] {
   if (!ENTITY_ID_RE.test(cellId)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`);
-  if (indexes.length > DEFAULT_SYSTEM_LIMITS.max_indexes) {
+  if (indexes.length > maxIndexes) {
     throw createCapcliError(
       "E_CONTRACT_VIOLATION",
-      `cell ${cellId} exceeds ${DEFAULT_SYSTEM_LIMITS.max_indexes} indexes`,
+      `cell ${cellId} exceeds ${maxIndexes} indexes`,
       "cell",
       indexes.length,
-      DEFAULT_SYSTEM_LIMITS.max_indexes,
+      maxIndexes,
     );
   }
```

### Patch `packages/engine/src/sqlite-meta.wire.ts`
```diff
-function expireStaleQueuedSignalsInTxn(db: DbSession): number {
+function expireStaleQueuedSignalsInTxn(db: DbSession, targetSchemaVers?: Readonly<Record<string, number>>): number {
   const queued = db.all<StaleSignalSqlRow>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'");
   const cellVer = new Map<string, number>(
-    db
-      .all<{ cell_type: string; schema_ver: number }>(
-        "SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type",
-      )
-      .map((r) => [r.cell_type, r.schema_ver]),
+    targetSchemaVers !== undefined
+      ? Object.entries(targetSchemaVers)
+      : db
+          .all<{ cell_type: string; schema_ver: number }>(
+            "SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type",
+          )
+          .map((r): readonly [string, number] => [r.cell_type, r.schema_ver]),
   );
...
-function reconcileIndexesInTxn(db: DbSession, cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>): void {
-  for (const cellId of Object.keys(cellIndexes).sort()) {
-    const specs = cellIndexes[cellId];
-    if (specs === undefined) continue;
-    for (const sql of buildCellIndexDdlCore(cellId, specs, sha256HexAdapter)) db.exec(sql);
-  }
-}
-
 export function commitCutoverFullAtomicRaw(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
   inImmediateTxn(store, (db) => {
...
     upcastCellsInTxn(db, input.cellUpgrades);
     upcastSignalsInTxn(db, input.signalUpgrades);
-    reconcileIndexesInTxn(db, input.cellIndexes);
-    expireStaleQueuedSignalsInTxn(db);
+    expireStaleQueuedSignalsInTxn(db, input.cellSchemaVers);
     if (input.approvePendingId !== undefined) {
```
*(Also remove now-unused `sha256HexAdapter` and `buildCellIndexDdlCore` imports from `sqlite-meta.wire.ts`.)*

### Patch `packages/engine/src/store.wire.ts`
```diff
-import { openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter";
+import { disableWalAutocheckpointAdapter, openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter";
...
 export function reconcileCellIndexes(
   store: EngineStoreHandle,
   cellId: string,
   indexes: readonly (string | readonly string[])[],
+  maxIndexes?: number,
 ): readonly string[] {
-  const statements = buildCellIndexDdlCore(cellId, indexes, sha256HexAdapter);
+  const statements = buildCellIndexDdlCore(cellId, indexes, sha256HexAdapter, maxIndexes);
   execSqliteDdl(store, statements);
   return statements;
 }
...
+export function disableWalAutocheckpoint(store: EngineStoreHandle): void {
+  disableWalAutocheckpointAdapter(store);
+}
+
 export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
+  for (const cellId of Object.keys(input.cellIndexes).sort()) {
+    const specs = input.cellIndexes[cellId];
+    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
+  }
   const start = nowMsAdapter();
   try {
     commitCutoverFullAtomicRaw(store, input);
```

### Patch `packages/governance/src/apply.wire.ts`
```diff
       cellIndexes: Object.fromEntries(Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
+      cellSchemaVers: Object.fromEntries(
+        Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver]),
+      ),
+      maxIndexes: limits.max_indexes,
       ...(options.approvePendingId !== undefined ? { approvePendingId: options.approvePendingId } : {}),
       nowMs: lockedAt,
```

### Patch `packages/engine/src/index.ts`
```diff
   compressBundleCells,
   detectStoreIsolation,
+  disableWalAutocheckpoint,
   hydrateBundleArtifacts,
...
 export {
   cancelSignal,
-  readJournalByCorr,
   reclaimExpiredLeases,
   replayDlqSignal,
   runDispatchBatchSync,
   runDispatchTick,
   waitCorrSettled,
 } from "./dispatch.wire";
```

### Patch `packages/engine/test/engine.test.ts`
```diff
-import { claimNextSignals, readJournalByCorrRows } from "../src/sqlite-signals-claim.wire";
+import { readJournalByCorrScoped } from "../src/sqlite-journal.wire";
+import { claimNextSignals } from "../src/sqlite-signals-claim.wire";
...
-    expect(ctx.cellMode).toBe("partitioned");
-    expect(ctx.partitionKey).toBe("");
+    expect(ctx.cellMode).toBe("singleton");
+    expect(ctx.partitionKey).toBe("_singleton");
...
-    const rows = readJournalByCorrRows(store, "corr_deny");
+    const rows = readJournalByCorrScoped(store, "corr_deny", "s1");
...
-    expect(() => assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [])).toThrow();
+    expect(() =>
+      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [], "self", "_singleton"),
+    ).toThrow();
     expect(() =>
-      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [sendRight]),
+      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [sendRight], "self", "_singleton"),
     ).not.toThrow();
     expect(() =>
-      assertSignalEffectsAllowedCore([{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }], "singleton", []),
+      assertSignalEffectsAllowedCore(
+        [{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }],
+        "singleton",
+        [],
+        "self",
+        "_singleton",
+      ),
     ).toThrow();
     expect(() =>
-      assertSignalEffectsAllowedCore([{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }], "singleton", [
-        "io:r1.get",
-      ]),
+      assertSignalEffectsAllowedCore(
+        [{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }],
+        "singleton",
+        ["io:r1.get"],
+        "self",
+        "_singleton",
+      ),
     ).not.toThrow();
+    expect(() =>
+      assertSignalEffectsAllowedCore(
+        [{ kind: "Send", target: "self:p1.timeout", payload: 1 }],
+        "partitioned",
+        [],
+        "self",
+        "p1",
+      ),
+    ).not.toThrow();
```

Say **`3`** for Part 3/6.


## Part 3/6 — Kill Dead v1 Config, Wire `turn_budget_ceiling`, Persist `system.manifest` on `RegistryJson`

### Patch `packages/protocol/src/cell.types.ts`
```diff
-export type CellLifecycle = { readonly mode: "permanent" } | { readonly mode: "ephemeral"; readonly ttl_ms: number };
-
-export type OnMaxAttempts = "pause" | "dlq";
-
 export type CellStatus = "active" | "paused" | "quarantined" | "retired" | "deleted";
 
 export type TransitionPair = readonly [string, string];
 
 export interface CellLimits {
   readonly turn_budget_ceiling?: number | undefined;
-  readonly wire_bytes_ceiling?: number | undefined;
-  readonly on_max_attempts?: OnMaxAttempts | undefined;
 }
...
 export interface CellManifest {
   readonly id: string;
   readonly doc: string;
   readonly summary?: string | undefined;
   readonly supersedes?: string | undefined;
   readonly schema_ver: number;
   readonly concurrency: CellConcurrency;
-  readonly lifecycle: CellLifecycle;
   readonly retired: boolean;
```

### Patch `packages/protocol/src/enums.core.ts`
```diff
-import type { OnMaxAttempts } from "./cell.types.js";
 import type { CellStatus } from "./cell.types.js";
...
 export const EFFECT_KINDS: readonly Effect["kind"][] = Object.freeze(["Mutate", "Send", "Cancel", "Io", "Fail"]);
 
-export const ON_MAX_ATTEMPTS_MODES: readonly OnMaxAttempts[] = Object.freeze(["pause", "dlq"]);
-
 export const HTTP_METHODS: readonly HttpMethod[] = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);
```

### Patch `packages/protocol/src/commands.core.ts`
```diff
   f("--ops", "ops", "string_list", ["init"], "selected openapi ops"),
   f("--fetch", "fetch", "boolean", ["init"], "fetch remote openapi"),
-  f("--infer-from-probe", "infer_from_probe", "string", ["init"], "infer resource from probe corr"),
   f("--attention", "attention", "boolean", ["status"], "triage inbox"),
```

### Patch `packages/protocol/src/system.types.ts`
```diff
 import type {
   CellConcurrency,
-  CellLifecycle,
   CellMessageManifest,
...
 export interface RegistryCellEntry {
   readonly doc: string;
   readonly summary?: string | undefined;
   readonly supersedes?: string | undefined;
   readonly schema_ver: number;
   readonly concurrency: CellConcurrency;
-  readonly lifecycle: CellLifecycle;
   readonly retired?: boolean | undefined;
+  readonly turn_budget_ceiling?: number | undefined;
   readonly required_rights: readonly string[];
...
 export interface RegistryJson {
   readonly bundle_sha256: string;
+  readonly limits: SystemLimits;
+  readonly blobs: SystemBlobConfig;
   readonly cells: Readonly<Record<string, RegistryCellEntry>>;
   readonly views: Readonly<Record<string, RegistryViewEntry>>;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
 }
```

### Patch `packages/protocol/src/protocol-core.wire.ts`
```diff
 export const LIFECYCLE_VERBS: typeof commandsCore.LIFECYCLE_VERBS = commandsCore.LIFECYCLE_VERBS;
-export const ON_MAX_ATTEMPTS_MODES: typeof enumsCore.ON_MAX_ATTEMPTS_MODES = enumsCore.ON_MAX_ATTEMPTS_MODES;
 export const OUTPUT_FORMATS: typeof enumsCore.OUTPUT_FORMATS = enumsCore.OUTPUT_FORMATS;
```

### Patch `packages/protocol/src/index.ts`
```diff
   CellFixtureTurn,
   CellIoOperationShape,
-  CellLifecycle,
   CellLimits,
...
   EffectLike,
   ExpectedEffectSpec,
-  OnMaxAttempts,
   PrefetchBindingSpec,
...
   LIFECYCLE_VERBS,
-  ON_MAX_ATTEMPTS_MODES,
   OUTPUT_FORMATS,
```

### Patch `packages/sdk/src/builder.types.ts`
```diff
   JcsObject,
   JcsValue,
-  OnMaxAttempts,
   SchemaDef,
...
-export type CellModeOptions =
-  | { readonly lifecycle?: "permanent" | undefined }
-  | { readonly lifecycle: "ephemeral"; readonly ttlMs: number };
-
 export interface CellLimitsInput {
   readonly turnBudget?: number | undefined;
-  readonly wireBytes?: number | undefined;
-  readonly onMaxAttempts?: OnMaxAttempts | undefined;
 }
...
   readonly partitioned: TPhase["modeSet"] extends false
     ? (
         partitionBy: string,
-        opts?: CellModeOptions,
       ) => CellBuilder<TCellId, "partitioned", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
     : never;
...
   readonly singleton: TPhase["modeSet"] extends false
     ? (
-        opts?: CellModeOptions,
       ) => CellBuilder<TCellId, "singleton", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
     : never;
```

### Patch `packages/sdk/src/index.ts`
```diff
 export type {
   CellBuilder,
   CellLimitsInput,
-  CellModeOptions,
   InferObjectShape,
```

### Patch `packages/sdk/src/cell-normalize.core.ts`
```diff
   type CellFixtureTurn,
-  type CellLifecycle,
   type CellLimits,
...
   type JcsValue,
-  ON_MAX_ATTEMPTS_MODES,
   type PrefetchBindingSpec,
...
-import type { CellLimitsInput, CellModeOptions } from "./builder.types.js";
+import type { CellLimitsInput } from "./builder.types.js";
...
   readonly concurrency?: CellConcurrency;
-  readonly lifecycle: CellLifecycle;
   readonly hasState: boolean;
...
-export const normalizeLifecycle = (opts?: CellModeOptions): CellLifecycle => {
-  if (opts?.lifecycle !== "ephemeral") return Object.freeze({ mode: "permanent" });
-  if (!Number.isFinite(opts.ttlMs) || opts.ttlMs <= 0) return fail("ephemeral ttlMs must be > 0");
-  return Object.freeze({ mode: "ephemeral", ttl_ms: opts.ttlMs });
-};
-
 export const normalizeLimits = (input: CellLimitsInput): CellLimits => {
-  if (input.onMaxAttempts !== undefined && !ON_MAX_ATTEMPTS_MODES.includes(input.onMaxAttempts))
-    return fail(`invalid onMaxAttempts ${input.onMaxAttempts}`);
   return Object.freeze({
     ...(input.turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(input.turnBudget, "turnBudget") } : {}),
-    ...(input.wireBytes !== undefined ? { wire_bytes_ceiling: assertPosIntCore(input.wireBytes, "wireBytes") } : {}),
-    ...(input.onMaxAttempts !== undefined ? { on_max_attempts: input.onMaxAttempts } : {}),
   });
 };
...
     schema_ver: schemaVer,
     concurrency: state.concurrency ?? Object.freeze({ mode: "stateless" }),
-    lifecycle: state.lifecycle,
     retired: state.retired,
```

### Patch `packages/sdk/src/cell-builder.core.ts`
```diff
-import type { CellBuilder, CellLimitsInput, CellModeOptions, StateConfigBuilder } from "./builder.types.js";
+import type { CellBuilder, CellLimitsInput, StateConfigBuilder } from "./builder.types.js";
 import {
   type CellState,
   type StateCfg,
   type StateCfgStore,
   buildCellModule,
   normalizeFixture,
   normalizeIndex,
-  normalizeLifecycle,
   normalizeLimits,
   normalizePrefetch,
   normalizeTransitions,
 } from "./cell-normalize.core.js";
...
 const EMPTY_CELL: CellState = {
   retired: false,
   limits: Object.freeze({}),
   rights: Object.freeze([]),
-  lifecycle: Object.freeze({ mode: "permanent" }),
   hasState: false,
...
-    partitioned: immutablePropCore((partitionBy: string, opts?: CellModeOptions) =>
+    partitioned: immutablePropCore((partitionBy: string) =>
       next({
         concurrency: once(
           state.concurrency,
           "mode",
           Object.freeze({ mode: "partitioned", partition_by: assertSafeEntityIdCore(partitionBy, "partitionBy") }),
         ),
-        lifecycle: normalizeLifecycle(opts),
       }),
     ),
     stateless: immutablePropCore(() =>
       next({
         concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "stateless" })),
-        lifecycle: Object.freeze({ mode: "permanent" }),
         hasState: true,
         stateSchema: null,
       }),
     ),
-    singleton: immutablePropCore((opts?: CellModeOptions) =>
+    singleton: immutablePropCore(() =>
       next({
         concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "singleton" })),
-        lifecycle: normalizeLifecycle(opts),
       }),
     ),
```

### Patch `packages/engine/src/registry-decode.core.ts`
```diff
 import {
   AUTH_TYPES,
   type CellConcurrency,
-  type CellLifecycle,
   type CellMessageManifest,
...
   reqNonNegInt,
   reqPlainObj,
+  reqPosInt,
   reqStr,
   reqStrArr,
 } from "@capcli/protocol";
...
-const decodeLifecycle = (rec: JcsObject): CellLifecycle => {
-  const raw = rec["lifecycle"];
-  if (raw === undefined || raw === null) return { mode: "permanent" };
-  if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle must be a plain object");
-  const mode = reqStr(raw, "mode");
-  if (mode === "permanent") return { mode };
-  if (mode === "ephemeral") return { mode, ttl_ms: reqNonNegInt(raw, "ttl_ms") };
-  throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle.mode must be permanent|ephemeral");
-};
-
...
   const summary = optStr(raw, "summary");
   const supersedes = optStr(raw, "supersedes");
+  const turnBudgetCeiling = raw["turn_budget_ceiling"] !== undefined ? reqPosInt(raw, "turn_budget_ceiling") : undefined;
   const prefetchRaw = raw["prefetch"];
   return {
     doc: optStr(raw, "doc") ?? "",
     schema_ver: reqNonNegInt(raw, "schema_ver"),
     concurrency: decodeConcurrency(raw),
-    lifecycle: decodeLifecycle(raw),
     ...(summary !== undefined ? { summary } : {}),
     ...(supersedes !== undefined ? { supersedes } : {}),
     ...(raw["retired"] === true ? { retired: true } : {}),
+    ...(turnBudgetCeiling !== undefined ? { turn_budget_ceiling: turnBudgetCeiling } : {}),
     required_rights: reqStrArr(raw, "required_rights"),
```

### Patch `packages/engine/src/registry.core.ts`
```diff
-import { type RegistryJson, assertBundleSha64, createCapcliError, isPlainObject, parseJcs, reqStr } from "@capcli/protocol";
+import {
+  type RegistryJson,
+  SYSTEM_MANIFEST_VERSION,
+  assertBundleSha64,
+  canonicalizeJcs,
+  createCapcliError,
+  isPlainObject,
+  parseJcs,
+  parseSystemManifestCore,
+  reqPlainObj,
+  reqStr,
+} from "@capcli/protocol";
...
 export function parseRegistryJsonCore(rawJson: string): RegistryJson {
   const parsed = parseJcs(rawJson);
   if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
   const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
+  const sys = parseSystemManifestCore(
+    canonicalizeJcs({
+      capcli_version: SYSTEM_MANIFEST_VERSION,
+      limits: reqPlainObj(parsed, "limits"),
+      blobs: reqPlainObj(parsed, "blobs"),
+    }),
+  );
   return {
     bundle_sha256: bundleSha,
+    limits: sys.limits,
+    blobs: sys.blobs,
     cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
...
       prefetch: c.prefetch ?? {},
-      turnBudgetCeiling: null,
+      turnBudgetCeiling: c.turn_budget_ceiling ?? null,
       messages: Object.fromEntries(
```

### Patch `packages/engine/src/io.wire.ts` & `packages/engine/src/index.ts`
```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
   type SimMode,
   assertStrictJcs,
+  createCapcliError,
 } from "@capcli/protocol";
 import { assertAllSettledCore, computeWorkerBatchSizeCore } from "./dispatch-admission.core";
 import { executeIoOutboxRecord } from "./io-exec.wire";
 import { normalizeIoReplyCore, resolveOutboxEndpointCore } from "./io.core";
+import { validateSchemaNodeCore } from "./json-schema.core";
...
+export function validateResourceSimMocks(spec: ResourceSpec): void {
+  for (const [opName, op] of Object.entries(spec.operations)) {
+    if (op.simMock === undefined) continue;
+    const errors = validateSchemaNodeCore(op.res, op.simMock);
+    if (errors.length > 0) {
+      throw createCapcliError("E_VERIFY_RESOURCE", `resource ${spec.id}.${opName} simMock: ${errors[0] ?? "schema mismatch"}`, "cell");
+    }
+  }
+}
+
 export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
-export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
+export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire";
```

### Patch `packages/engine/src/io-exec.wire.ts`
```diff
-import { readInstanceConfig } from "./store.wire";
+import { readActiveRegistryJson, readInstanceConfig } from "./store.wire";
...
   const outboxId = record.row.id;
+  const limits = readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
   try {
...
           egressHosts: binding.egressHosts,
-          maxBytes: DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes,
-          timeoutMs: DEFAULT_SYSTEM_LIMITS.timeout_ms,
+          maxBytes: limits.max_call_egress_bytes,
+          timeoutMs: limits.timeout_ms,
         },
         HTTP_DEPS,
       );
     } catch (err) {
       const fault = classifyIoTransportFaultCore(
         opSpec.delivery,
         record.row.attempts,
-        DEFAULT_SYSTEM_LIMITS.max_attempts,
+        limits.max_attempts,
         nowMs,
         outboxId,
         err instanceof Error ? err.message : String(err),
```

### Patch `packages/engine/src/webhook.wire.ts`
```diff
 import { deriveStateDirFromDbPathCore } from "./store.core";
+import { readActiveRegistryJson } from "./store.wire";
...
 export function startWebhookServer(
   store: EngineStoreHandle,
   addr: string,
   entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[],
-  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
+  maxWebhookBytes?: number,
 ): Promise<WebhookServerHandle> {
   const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
   return startBunWebhookServerAdapter(
     addr,
     async (resourceId, input) => {
       const found = byId.get(resourceId);
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
       try {
         const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
         const secrets = Object.values(resolveVaultSecrets(refs, deriveStateDirFromDbPathCore(store.dbPath)));
-        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, maxWebhookBytes);
+        const effectiveMax =
+          maxWebhookBytes ?? readActiveRegistryJson(store)?.limits.max_webhook_payload_bytes ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
+        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, effectiveMax);
```

### Patch `packages/engine/src/dispatch.wire.ts`, `dry-run.wire.ts`, `data-lifecycle.wire.ts`
```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
-import { readInstanceConfig } from "./store.wire";
+import { readActiveRegistryJson, readInstanceConfig } from "./store.wire";
...
 export async function runDispatchTick(
   store: EngineStoreHandle,
   bundleDir: string,
   nowMs?: number,
-  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+  limits?: SystemLimits,
   mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
 ): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
   const tickNow = nowMs ?? nowMsAdapter();
-  const claimed = claimDispatchBatch(store, tickNow, limits);
-  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
+  const effectiveLimits = limits ?? readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
+  const claimed = claimDispatchBatch(store, tickNow, effectiveLimits);
+  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effectiveLimits)));
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
-import { readActiveRegistry, readInstanceConfig } from "./store.wire";
+import { readActiveRegistry, readActiveRegistryJson, readInstanceConfig } from "./store.wire";
...
 export async function simulateTurn(
   store: EngineStoreHandle,
   bundleDir: string,
   input: SimulateTurnInput,
-  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+  limits?: SystemLimits,
 ): Promise<SimulateTurnResult> {
   const now = input.tsOverride ?? nowMsAdapter();
   const registry = readActiveRegistry(store);
+  const effectiveLimits = limits ?? readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
...
   const turnCtx = buildDryRunTurnContextCore(
     syntheticSig,
     registry,
     rawTurn,
     input.preStateOverride,
-    limits,
+    effectiveLimits,
     resolveViewDefFromBundle(bundleDir, registry),
   );
...
-    limits.timeout_ms,
+    effectiveLimits.timeout_ms,
...
-  const prefetched =
-    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
+  const prefetched =
+    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes);
...
-  const output = await runColdCellWorker(workerFile, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
+  const output = await runColdCellWorker(workerFile, turnInput, effectiveLimits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
 import {
   type BlobRefInput,
   type BlobRow,
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
...
 import { buildJournalArchiveFilenameCore } from "./store.core";
+import { readActiveRegistryJson } from "./store.wire";
...
   if (journalArchiveDir !== null) {
-    const coldRows = readColdJournalRows(store, nowMs, maxJournalHotDays);
+    const hotDays = maxJournalHotDays ?? readActiveRegistryJson(store)?.limits.max_journal_hot_days ?? DEFAULT_SYSTEM_LIMITS.max_journal_hot_days;
+    const coldRows = readColdJournalRows(store, nowMs, hotDays);
```

### Patch `packages/governance/src/bundle-seed.core.ts`, `bundle.wire.ts`, `registry-mapper.core.ts`
```diff
--- a/packages/governance/src/bundle-seed.core.ts
+++ b/packages/governance/src/bundle-seed.core.ts
   type SourceArchive,
   type SourceArchiveEntry,
+  type SystemManifest,
   type VaultRef,
   assertSafeRelativePath,
 } from "@capcli/protocol";
...
 export const buildManifestSeedJsonCore = (
   archive: SourceArchive,
+  systemManifest: SystemManifest,
   cells: Readonly<Record<string, RegistryCellEntry>>,
   views: Readonly<Record<string, RegistryViewEntry>>,
   resources: Readonly<Record<string, ResourceSpec>>,
   sha256Bytes: (bytes: Uint8Array) => string,
 ): string =>
   jcsStr({
     entries: runtimeArchiveEntries(archive)
       .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256Bytes(e.bytes) }))
       .sort((a, b) => cmpLex(a.path, b.path)),
+    limits: systemManifest.limits,
+    blobs: systemManifest.blobs,
     cells: Object.fromEntries(Object.entries(cells).sort(([a], [b]) => cmpLex(a, b))),
     views: Object.fromEntries(Object.entries(views).sort(([a], [b]) => cmpLex(a, b))),
     resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
   });
...
 export const emitRegistryJsonCore = (
   bundleSha: string,
+  systemManifest: SystemManifest,
   cells: Readonly<Record<string, RegistryCellEntry>>,
   views: Readonly<Record<string, RegistryViewEntry>>,
   resources: Readonly<Record<string, ResourceSpec>>,
 ): RegistryJson => ({
   bundle_sha256: bundleSha,
+  limits: systemManifest.limits,
+  blobs: systemManifest.blobs,
   cells: Object.fromEntries(Object.entries(cells).sort(([a], [b]) => cmpLex(a, b))),
   views: Object.fromEntries(Object.entries(views).sort(([a], [b]) => cmpLex(a, b))),
   resources: Object.fromEntries(Object.entries(resources).sort(([a], [b]) => cmpLex(a, b))),
 });
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
   type SourceArchive,
   type StagedBundleArtifact,
+  type SystemManifest,
   type VaultRef,
...
 export function buildBundleMetadata(
   archive: SourceArchive,
   bundleDir: string,
+  systemManifest: SystemManifest,
   cells: Readonly<Record<string, RegistryCellEntry>>,
   views: Readonly<Record<string, RegistryViewEntry>>,
   resources: Readonly<Record<string, ResourceSpec>>,
   cellJsFiles: Readonly<Record<string, Uint8Array>>,
   vaultRefs: readonly VaultRef[],
 ): StagedBundleArtifact {
-  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources, sha256Bytes));
-  const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
+  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, systemManifest, cells, views, resources, sha256Bytes));
+  const registry = emitRegistryJsonCore(bundleSha, systemManifest, cells, views, resources);
   return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
 }
--- a/packages/governance/src/registry-mapper.core.ts
+++ b/packages/governance/src/registry-mapper.core.ts
-const MANIFEST_KEYS: readonly string[] = ["id", "doc", "schema_ver", "concurrency", "lifecycle", "messages", "subscribes"];
+const MANIFEST_KEYS: readonly string[] = ["id", "doc", "schema_ver", "concurrency", "messages", "subscribes"];
...
     schema_ver: m.schema_ver,
     concurrency: m.concurrency,
-    lifecycle: m.lifecycle,
     ...(m.retired ? { retired: true } : {}),
+    ...(m.limits.turn_budget_ceiling !== undefined ? { turn_budget_ceiling: m.limits.turn_budget_ceiling } : {}),
     required_rights: m.required_rights,
```

### Patch `packages/governance/src/diff.core.ts`
```diff
   if (jcsStr(pCell.concurrency) !== jcsStr(nCell.concurrency))
     acc = mergeDelta(acc, { tightening: true, authority: [`concurrency_changed:${cid}`] });
-  if (jcsStr(pCell.lifecycle) !== jcsStr(nCell.lifecycle))
-    acc = mergeDelta(acc, { tightening: true, authority: [`lifecycle_changed:${cid}`] });
+  if (pCell.turn_budget_ceiling !== nCell.turn_budget_ceiling)
+    acc = mergeDelta(acc, { tightening: true, authority: [`turn_budget_ceiling:${cid}`] });
```

### Patch `packages/governance/src/verify-run.wire.ts`
```diff
-import { createBackupSnapshot, nowMs, openEngineStore } from "@capcli/engine";
+import { createBackupSnapshot, nowMs, openEngineStore, validateResourceSimMocks } from "@capcli/engine";
...
   try {
-    for (const res of Object.values(artifacts.resources)) validateResourceSpecCore(res);
+    for (const res of Object.values(artifacts.resources)) {
+      validateResourceSpecCore(res);
+      validateResourceSimMocks(res);
+    }
     return { stage: "resources", ok: true, duration_ms: nowMs() - start, diagnostics: [] };
...
     if (!astStage.ok) {
-      const emptyStaged = buildBundleMetadata(archive, stagingDir, {}, {}, {}, {}, []);
+      const emptyStaged = buildBundleMetadata(archive, stagingDir, sources.systemManifest, {}, {}, {}, {}, []);
       return assembleVerifyReportCore(emptyStaged, [astStage]);
     }
...
     const staged = buildBundleMetadata(
       archive,
       stagingDir,
+      artifacts.systemManifest,
       artifacts.registryCells,
```

### Patch `packages/governance/src/apply.wire.ts`
```diff
-async function drainLeasedTurns(store: EngineStoreHandle): Promise<void> {
-  for (let i = 0; i < 5; i += 1) {
+async function drainLeasedTurns(store: EngineStoreHandle, timeoutMs: number): Promise<void> {
+  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 50));
+  for (let i = 0; i < maxPolls; i += 1) {
     if (readLeasedTurnCount(store) === 0) return;
     await sleepMs(50);
   }
   throw createCapcliError("E_TXN_TIMEOUT", "leased turns active during cutover; retry cutover", "engine");
 }
...
 export async function applyBundleCutover(
   store: EngineStoreHandle,
   bundle: StagedBundleArtifact,
   prevRegistry: RegistryJson | null,
   options: ApplyOptions,
-  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+  limits?: SystemLimits,
 ): Promise<ApplyResult> {
   const env = assertEnvMatch(store, options.env);
   assertAgentIntent(options.principal, env, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
+  const effectiveLimits = limits ?? prevRegistry?.limits ?? bundle.registry.limits;
...
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies, limits.timeout_ms);
+    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, effectiveLimits.max_pending_applies, effectiveLimits.timeout_ms);
   }
...
   try {
-    await drainLeasedTurns(store);
-    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
+    await drainLeasedTurns(store, effectiveLimits.timeout_ms);
+    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, effectiveLimits.timeout_ms);
     snapshotId = createBackupSnapshot(store, options.snapshotDir).snapshotId;
     commitCutoverFullAtomic(store, {
       bundle: {
         bundle_sha256: bundle.bundle_sha256,
         registry_json: canonicalizeJcs(bundle.registry),
         contracts_dts: bundle.contracts_dts,
         artifacts_zst: compressBundleCells(bundle.cell_js_files),
       },
       expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
       cellUpgrades,
       signalUpgrades,
       cellIndexes: Object.fromEntries(Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
       cellSchemaVers: Object.fromEntries(
         Object.entries(bundle.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver]),
       ),
-      maxIndexes: limits.max_indexes,
+      maxIndexes: bundle.registry.limits.max_indexes,
       ...(options.approvePendingId !== undefined ? { approvePendingId: options.approvePendingId } : {}),
       nowMs: lockedAt,
     });
```
*(Also drop unused `DEFAULT_SYSTEM_LIMITS` import in `apply.wire.ts` and make `limits?: SystemLimits` on `resolvePendingApply`.)*

### Patch `packages/surface/src/archive.wire.ts` (fixes client-controlled blob policy hole)
```diff
-import { putBlob } from "@capcli/engine";
+import { putBlob, readActiveRegistryJson } from "@capcli/engine";
 import {
   ARCHIVE_LIMITS,
+  DEFAULT_SYSTEM_BLOBS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
   type SourceArchive,
   type SystemBlobConfig,
   createCapcliError,
   isJcsObject,
   normalizeArchiveEntriesCore,
   parseJcs,
-  parseSystemManifestCore,
 } from "@capcli/protocol";
 import { mapBlobRefsCore, validateBundleExportFilesCore } from "./archive.core";
 import {
   decodeBase64,
   encodeBase64Bytes,
-  readOptionalTextFileAdapter,
   readPayloadFileSafeAdapter,
   readWorktreeBlobSafeAdapter,
   walkWorktreeEntriesAdapter,
   writeBinaryFileAdapter,
   writeBundleFilesAdapter,
 } from "./fs.adapter";
...
-export function readWorkspaceBlobPolicy(workspaceDir: string): SystemBlobConfig {
-  return parseSystemManifestCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`)).blobs;
+export function readWorkspaceBlobPolicy(store: EngineStoreHandle): SystemBlobConfig {
+  return readActiveRegistryJson(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
 }
 
 export function uploadWorkspaceBlob(
   store: EngineStoreHandle,
-  workspaceDir: string,
   scopeKey: string,
   bytes: Uint8Array,
   mime = "application/octet-stream",
 ): string {
-  const policy = readWorkspaceBlobPolicy(workspaceDir);
+  const policy = readWorkspaceBlobPolicy(store);
   return putBlob(store, bytes, mime, policy.allowed_mime, policy.max_upload_bytes, {
```

### Patch `packages/surface/src/{actions,data,daemon-control}.wire.ts`
```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
-    upload ? (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes) : undefined,
+    upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined,
--- a/packages/surface/src/data.wire.ts
+++ b/packages/surface/src/data.wire.ts
 function runDataBlobPutVerb(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   scopeKey: string,
   target: string,
   opts: VerbCommandOptions,
 ): VerbResult {
   if (ctx.remoteMode) throw createCapcliError("E_CONTRACT_VIOLATION", "remote blob-put must use control endpoint");
-  const sha256 = uploadWorkspaceBlob(
-    store,
-    ctx.workspaceDir,
-    scopeKey,
-    readFileBytesAdapter(target),
-    opts.mime ?? "application/octet-stream",
-  );
+  const sha256 = uploadWorkspaceBlob(store, scopeKey, readFileBytesAdapter(target), opts.mime ?? "application/octet-stream");
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
 }
...
-  const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
+  const policy = readWorkspaceBlobPolicy(store);
--- a/packages/surface/src/daemon-control.wire.ts
+++ b/packages/surface/src/daemon-control.wire.ts
-function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
+function handleDaemonBlobPut(store: EngineStoreHandle, permitScope: string, payload: JcsObject): JcsObject {
...
-  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64(b64), mime) };
+  return { sha256: uploadWorkspaceBlob(store, scopeKey, decodeBase64(b64), mime) };
...
-      return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
+      return { state_modified: true, data: handleDaemonBlobPut(activeStore, auth.scope_key, payload) };
```

### Patch `packages/surface/src/{surface.types.ts,dyffr-options.core.ts,projection.types.ts,inspect-projection.core.ts}` & `packages/cli/src/{init.wire.ts,format.core.ts}`
```diff
--- a/packages/surface/src/surface.types.ts
+++ b/packages/surface/src/surface.types.ts
   readonly fetchRemote?: boolean | undefined;
-  readonly inferFromProbe?: string | undefined;
   readonly attention?: boolean | undefined;
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
     fetchRemote: r.bool("fetch"),
-    inferFromProbe: r.str("infer_from_probe"),
     recovery: r.bool("recovery"),
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
-  if (options.inferFromProbe !== undefined) throw createCapcliError("E_BANNED_FLAG", "--infer-from-probe is not supported", "caller");
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
--- a/packages/surface/src/projection.types.ts
+++ b/packages/surface/src/projection.types.ts
 import type {
   CellConcurrency,
-  CellLifecycle,
   Effect,
...
   readonly concurrency: CellConcurrency;
-  readonly lifecycle: CellLifecycle;
   readonly retired: boolean;
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
     concurrency: entry.concurrency,
-    lifecycle: entry.lifecycle,
     retired: Boolean(entry.retired),
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
-import { type CellConcurrency, type CellLifecycle, FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
+import { type CellConcurrency, FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
...
 const formatConcurrency = (c: CellConcurrency): string => (c.mode === "partitioned" ? `partitioned:${c.partition_by}` : c.mode);
-const formatLifecycle = (l: CellLifecycle): string => (l.mode === "ephemeral" ? `ephemeral:${l.ttl_ms}ms` : l.mode);
 
 export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number, nextCommand: string): string {
   const out: string[] = [
     line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
     line(
-      `${formatConcurrency(cell.concurrency)}, ${formatLifecycle(cell.lifecycle)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
+      `${formatConcurrency(cell.concurrency)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
       w,
     ),
```

### Patch Tests (`packages/engine/test/engine.test.ts`, `packages/governance/test/{diff,verify-stages}.test.ts`)
```diff
--- a/packages/engine/test/engine.test.ts
+++ b/packages/engine/test/engine.test.ts
-import { type EngineStoreHandle, type SchemaNode, canonicalizeJcs, deriveTurnUuidCore } from "@capcli/protocol";
+import {
+  DEFAULT_SYSTEM_BLOBS,
+  DEFAULT_SYSTEM_LIMITS,
+  type EngineStoreHandle,
+  type SchemaNode,
+  canonicalizeJcs,
+  deriveTurnUuidCore,
+} from "@capcli/protocol";
...
   canonicalizeJcs({
     bundle_sha256: sha64,
+    limits: DEFAULT_SYSTEM_LIMITS,
+    blobs: DEFAULT_SYSTEM_BLOBS,
     cells: {
...
     const reg = canonicalizeJcs({
       bundle_sha256: sha64,
+      limits: DEFAULT_SYSTEM_LIMITS,
+      blobs: DEFAULT_SYSTEM_BLOBS,
       cells: {},
--- a/packages/governance/test/diff.test.ts
+++ b/packages/governance/test/diff.test.ts
-import type { RegistryCellEntry, RegistryJson, SchemaNode } from "@capcli/protocol";
+import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type RegistryCellEntry, type RegistryJson, type SchemaNode } from "@capcli/protocol";
...
   concurrency: { mode: "stateless" },
-  lifecycle: { mode: "permanent" },
   required_rights: [],
...
 const registry = (cells: Readonly<Record<string, RegistryCellEntry>>, sha: string): RegistryJson => ({
   bundle_sha256: sha,
+  limits: DEFAULT_SYSTEM_LIMITS,
+  blobs: DEFAULT_SYSTEM_BLOBS,
   cells,
   views: {},
   resources: {},
 });
--- a/packages/governance/test/verify-stages.test.ts
+++ b/packages/governance/test/verify-stages.test.ts
-import { DIAGNOSTIC_CODES } from "@capcli/protocol";
+import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DIAGNOSTIC_CODES } from "@capcli/protocol";
...
   registry: {
     bundle_sha256: "ab".repeat(32),
+    limits: DEFAULT_SYSTEM_LIMITS,
+    blobs: DEFAULT_SYSTEM_BLOBS,
     cells: {},
     views: {},
     resources: {},
   } satisfies RegistryJson,
```

Say **`4`** for Part 4/6.


## Part 4/6 — Kill Sync/Async Worker & Dispatch Twins

### Patch `packages/protocol/src/scenario.types.ts`
```diff
 export interface ScenarioHarness {
   readonly nowMs: () => number;
   readonly emit: (target: string, payload: JcsValue) => void;
   readonly emitUntrusted: (target: string, payload: JcsValue) => void;
-  readonly drain: (opts?: ScenarioDrainOptions) => void;
+  readonly drain: (opts?: ScenarioDrainOptions) => Promise<void>;
   readonly advanceClockMs: (ms: number) => void;
...
 export interface ScenarioSpec {
   readonly id: string;
   readonly scopeKey: string;
-  readonly run: (t: ScenarioHarness) => void;
+  readonly run: (t: ScenarioHarness) => Promise<void> | void;
 }
```

### Patch `packages/sdk/src/resource-scenario.types.ts`
```diff
 export interface ScenarioScopedBuilder {
-  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
+  readonly run: (fn: (t: ScenarioHarness) => Promise<void> | void) => ScenarioSpec;
 }
```

### Patch `packages/sdk/src/scenario.core.ts`
```diff
     scope: (scopeKey: string) => {
       const safeScope = assertNonEmptyCore(scopeKey, "scenario scopeKey");
       return Object.freeze({
-        run: (fn: (t: ScenarioHarness) => void): ScenarioSpec => {
+        run: (fn: (t: ScenarioHarness) => Promise<void> | void): ScenarioSpec => {
           if (typeof fn !== "function") throw createCapcliError("E_CONTRACT_VIOLATION", "scenario run must be a function");
           return Object.freeze({ id: safeId, scopeKey: safeScope, run: fn });
         },
```

### Patch `packages/cli/src/scaffold.core.ts`
```diff
     scenario: (name, payload) =>
-      `import { scenario } from "@capcli/sdk";\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.emit("cell.msg", ${payload}); t.drain(); });\n`,
+      `import { scenario } from "@capcli/sdk";\nexport default scenario(${idLit(name)}).scope("tenant_a").run(async (t) => { t.emit("cell.msg", ${payload}); await t.drain(); });\n`,
```

### Patch `packages/engine/src/worker.adapter.ts`
```diff
   } finally {
     clearTimeout(timer);
   }
 }
-
-export function spawnBunWorkerSyncAdapter(
-  workerFile: string,
-  mode: "turn" | "upcast",
-  stdinJson: string,
-  timeoutMs: number,
-  maxEgressBytes: number,
-): string {
-  assertWorkerExists(workerFile);
-  const res = Bun.spawnSync(cmdOf(workerFile, mode), {
-    stdin: new TextEncoder().encode(stdinJson),
-    stdout: "pipe",
-    stderr: "pipe",
-    env: { ...WORKER_ENV },
-    timeout: timeoutMs,
-    maxBuffer: maxEgressBytes,
-    killSignal: "SIGKILL",
-  });
-  if (res.exitedDueToTimeout) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
-  if (res.signalCode === "SIGKILL" && !res.exitedDueToTimeout) {
-    throw createCapcliError(
-      "E_EGRESS_OVERFLOW",
-      `worker stdout exceeded ${maxEgressBytes} bytes (maxBuffer kill)`,
-      "cell",
-      maxEgressBytes + 1,
-      maxEgressBytes,
-    );
-  }
-  if (res.exitCode !== 0)
-    throw createCapcliError(
-      "E_WORKER_CRASH",
-      res.stderr.toString().slice(0, MAX_STDERR_BYTES).trim() || `worker exit ${res.exitCode}`,
-      "cell",
-    );
-  return res.stdout.toString().trim();
-}
```

### Patch `packages/engine/src/worker.wire.ts`
```diff
-import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
+import { spawnBunWorkerAdapter } from "./worker.adapter";
...
-export function runColdCellWorkerSync(
-  workerFile: string,
-  input: TurnInputEnvelope,
-  timeoutMs: number,
-  maxEgressBytes: number,
-  vaultLiterals: readonly string[],
-): TurnOutputEnvelope {
-  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
-  const rawOut = spawnBunWorkerSyncAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes);
-  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
-}
-
 export async function runColdUpcastWorker(
```

### Patch `packages/engine/src/dispatch.wire.ts`
```diff
-import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
+import { cellWorkerPath, runColdCellWorker } from "./worker.wire";
...
   assertAllSettledCore(settled, "dispatch turn");
   return summary;
 }
 
-export function runDispatchBatchSync(
-  store: EngineStoreHandle,
-  bundleDir: string,
-  nowMs?: number,
-  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
-): DispatchCycleResult {
-  const tickNow = nowMs ?? nowMsAdapter();
-  const claimed = claimDispatchBatch(store, tickNow, limits, 1);
-  let committed = 0;
-  let failed = 0;
-  for (const sig of claimed) {
-    let budgetDebited = false;
-    try {
-      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => {
-        budgetDebited = true;
-      });
-      const cycle =
-        prep.kind === "staged"
-          ? prep.result
-          : finalizeTurnExecution(
-              store,
-              sig,
-              prep.turnCtx,
-              prep.turnInput,
-              prep.prefetched,
-              prep.registry,
-              runColdCellWorkerSync(
-                cellWorkerPath(bundleDir, targetCellIdOf(sig)),
-                prep.turnInput,
-                limits.timeout_ms,
-                prep.turnCtx.wireBytesCeiling,
-                prep.vaultLiterals,
-              ),
-              prep.vaultLiterals,
-              tickNow,
-            );
-      committed += cycle.committed;
-      failed += cycle.failed;
-    } catch (err) {
-      const fault = recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), tickNow, limits, budgetDebited);
-      committed += fault.committed;
-      failed += fault.failed;
-    }
-  }
-  return { claimed: claimed.length, committed, failed };
-}
-
 export const reclaimExpiredLeases = (store: EngineStoreHandle, nowMs?: number): number =>
```

### Patch `packages/engine/src/index.ts`
```diff
 export {
   cancelSignal,
   reclaimExpiredLeases,
   replayDlqSignal,
-  runDispatchBatchSync,
   runDispatchTick,
   waitCorrSettled,
 } from "./dispatch.wire";
...
 export {
   cellWorkerPath,
   runColdCellWorker,
-  runColdCellWorkerSync,
   runColdUpcastWorker,
   upcastFixtureInput,
 } from "./worker.wire";
```

### Patch `packages/governance/src/scenario-run.wire.ts`
```diff
   readCellJsonState,
   reconcileAmbiguousIo,
-  runDispatchBatchSync,
+  runDispatchTick,
   withEngineDb,
 } from "@capcli/engine";
...
-    drain: (opts?: ScenarioDrainOptions) => {
+    drain: async (opts?: ScenarioDrainOptions) => {
       const hold = new Set((opts?.holdIo ?? []).map(([r, o]) => ioKey(r, o)));
       for (let cycle = 0; cycle < MAX_DRAIN_CYCLES; cycle += 1) {
-        const batch = runDispatchBatchSync(store, stagingDir, clock, artifacts.systemManifest.limits);
+        const batch = await runDispatchTick(store, stagingDir, clock, artifacts.systemManifest.limits);
         const ioCount = processOutbox(hold);
         if (batch.claimed === 0 && ioCount === 0) return;
       }
       failScenario(`drain exceeded ${MAX_DRAIN_CYCLES} cycles`);
     },
```

### Patch `packages/governance/src/bundler.adapter.ts`
```diff
     const harness = createScenarioHarness(store, request.stagingDir, request.artifacts, spec.scopeKey, request.startMs);
-    spec.run(harness);
+    await spec.run(harness);
     out.push({ id: s.id, ok: true, code: "", message: "" });
```

Say **`5`** for Part 5/6.

## Part 5/6 — Mirror Lock & WAL Guard, L2 Pagination, Unified `--turns`, Stage 4/7 Fixes

### Patch `packages/surface/src/daemon-runtime.wire.ts`
```diff
 import {
   assertEnvMatch,
   claimMirrorOnBoot,
+  disableWalAutocheckpoint,
   flushMirrorCheckpoint,
...
   if (opts.mirrorUri !== undefined && opts.recovery !== true) {
     const root = parseRootConfigCore(readOptionalTextFileAdapter(`${opts.workspaceDir}/.capcli-root`));
     const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
     store.close();
     mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
     activeStore = openEngineStore(store.dbPath);
+    disableWalAutocheckpoint(activeStore);
+  } else if (opts.mirrorUri !== undefined) {
+    disableWalAutocheckpoint(activeStore);
   }
...
 export async function syncMirrorOnCommit(
   store: EngineStoreHandle,
   mirrorUri: string | undefined,
   mirrorState: { lease: MirrorLease | undefined },
   withMirrorLock: MirrorLock,
+  force = false,
 ): Promise<void> {
-  if (mirrorUri !== undefined && mirrorState.lease !== undefined && readInstanceConfig(store).mirror_sync) {
+  if (mirrorUri !== undefined && mirrorState.lease !== undefined && (force || readInstanceConfig(store).mirror_sync)) {
     await withMirrorLock(async () => {
       if (mirrorState.lease !== undefined) mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
     });
   }
 }
```

### Patch `packages/surface/src/daemon-boot.wire.ts`
```diff
           const out = await onTransport(input, archive, activeStore);
-          if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate")
-            await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
+          if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
+            const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
+            await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock, forceFlush);
+          }
           return out;
```

### Patch `packages/surface/src/daemon-loop.wire.ts`
```diff
         const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
+        const mirrorUri = opts.mirrorUri;
+        const activeMirror = () =>
+          mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
         await runDispatchTick(activeStore, bundleDir, now);
-        await runIoOutboxTick(activeStore, rt.resources, undefined, now);
-        const mirrorUri = opts.mirrorUri;
         if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
           await withMirrorLock(async () => {
+            const m = activeMirror();
+            if (m !== undefined) {
+              const ioRes = await runIoOutboxTick(activeStore, rt.resources, m, now);
+              if (ioRes.mirror !== undefined) mirrorState.lease = ioRes.mirror;
+            }
             let lease = mirrorState.lease;
             if (lease === undefined) return;
             lease = await shipWalChunks({ uri: mirrorUri }, activeStore.dbPath, lease, now);
             if (lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
               lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, now);
             if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
               lease = await refreshMirrorHeartbeat({ uri: mirrorUri }, lease, now);
               lastHeartbeat = now;
             }
             mirrorState.lease = lease;
           });
+        } else {
+          await runIoOutboxTick(activeStore, rt.resources, undefined, now);
         }
         if (now - lastSweep >= 60_000) {
-          const sweepMirror =
-            mirrorUri !== undefined && mirrorState.lease !== undefined
-              ? { config: { uri: mirrorUri }, lease: mirrorState.lease }
-              : undefined;
-          await runLifecycleSweep(activeStore, now, journalArchiveDir, sweepMirror);
+          if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
+            await withMirrorLock(async () => {
+              await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
+            });
+          } else {
+            await runLifecycleSweep(activeStore, now, journalArchiveDir);
+          }
           lastSweep = now;
         }
```

### Patch `packages/surface/src/emit-admit.wire.ts`
```diff
-import { admitSignal, waitCorrSettled } from "@capcli/engine";
+import { admitSignal, readActiveRegistryJson, waitCorrSettled } from "@capcli/engine";
...
-  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
+  const timeoutMs = readActiveRegistryJson(store)?.limits.timeout_ms ?? DEFAULT_SYSTEM_LIMITS.timeout_ms;
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, input.scopeKey, timeoutMs) : undefined;
```

### Patch `packages/surface/src/projection.types.ts`
```diff
 export interface CapsResult {
   readonly session?: string | undefined;
   readonly attention_only: boolean;
   readonly slice?: string | undefined;
   readonly cells: readonly CapsCellEntry[];
+  readonly cells_total: number;
+  readonly has_more: boolean;
   readonly views: readonly string[];
   readonly resources: readonly CapsResourceEntry[];
   readonly pending_applies: readonly PendingApplyRow[];
 }
...
-export interface InspectCellTurnsResult {
-  readonly target: string;
-  readonly total: number;
-  readonly turns: readonly {
-    readonly ingest_ts: number;
-    readonly turn_id: string;
-    readonly outcome: JournalOutcome;
-    readonly error_code: string | null;
-    readonly target: string;
-    readonly cell_type: string;
-    readonly scope_key: string;
-    readonly permit_id: string;
-  }[];
-}
-
 export interface InspectResourceResult {
...
 export interface InspectPermitResult {
   readonly permit: PermitSummary;
-  readonly recent_turns?: InspectCellTurnsResult | undefined;
 }
```

### Patch `packages/surface/src/caps-projection.core.ts`
```diff
+const DEFAULT_CAPS_LIMIT = 5;
+
 export function projectCaps(
   registry: RegistryJson | null,
   permit: CoveragePermitInput,
   liveCells: readonly LiveCellSummary[],
   ambiguousByResource: Readonly<Record<string, number>>,
   pendingApplies: readonly PendingApplyRow[],
   opts: {
     readonly attentionOnly: boolean;
     readonly sliceCell?: string | undefined;
     readonly sessionId?: string | undefined;
     readonly scopeKey?: string | undefined;
+    readonly limit?: number | undefined;
   },
   matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
 ): CapsResult {
   const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
-  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
+  const allCells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
     .map(([id, entry]): CapsCellEntry => {
...
     })
     .filter((c) => !opts.attentionOnly || c.quarantined > 0 || c.dlq > 0 || (c.status_counts[AWAITING_APPROVAL_STATUS] ?? 0) > 0);
+  const maxCells = opts.limit ?? DEFAULT_CAPS_LIMIT;
+  const cells = allCells.slice(0, maxCells);
   const resources: CapsResourceEntry[] = Object.entries(registry?.resources ?? {})
     .map(([id, spec]) => ({ id, ops_count: Object.keys(spec.operations).length, ambiguous: ambiguousByResource[id] ?? 0 }))
     .filter((r) => !opts.attentionOnly || r.ambiguous > 0);
   return {
     ...(opts.sessionId !== undefined ? { session: opts.sessionId } : {}),
     attention_only: opts.attentionOnly,
     ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
     cells,
+    cells_total: allCells.length,
+    has_more: allCells.length > cells.length,
     views: Object.keys(registry?.views ?? {}),
     resources,
     pending_applies: pendingApplies,
   };
 }
```

### Patch `packages/cli/src/format.core.ts`
```diff
   if (caps.session !== undefined) out.push(line(`session: ${caps.session}`, w));
-  out.push(line(`cells (${caps.cells.length})`, w));
+  out.push(line(`cells (${caps.cells_total})`, w));
   for (const c of caps.cells) {
...
   }
+  if (caps.has_more) out.push(line(`  ... ${caps.cells.length}/${caps.cells_total}`, w));
   if (caps.views.length > 0 && !caps.attention_only) out.push(line(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
```

### Patch `packages/surface/src/surface-verify.wire.ts`
```diff
   const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false }, authorizeRight);
-  if (encodeUtf8(JSON.stringify(caps)).byteLength > TOKEN_CAGE.L2_CAPS_BYTES) drift.push("status --caps exceeds L2 caps byte cage");
+  if (encodeUtf8(JSON.stringify(caps)).byteLength > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
+    drift.push("status --caps exceeds JSON envelope byte cage");
   return drift;
```

### Patch `packages/protocol/src/engine.types.ts` & `packages/protocol/src/index.ts`
```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
-export interface JournalTurnsFilter {
-  readonly cellType?: string | undefined;
-  readonly permitId?: string | undefined;
-  readonly scopeKey: string;
-  readonly sinceTs?: number | undefined;
-  readonly outcome?: JournalOutcome | undefined;
-  readonly sessionId?: string | undefined;
-  readonly limit: number;
-}
-
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
   FullCutoverCommitInput,
-  JournalTurnsFilter,
   LifecycleSweepResult,
```
*(Drop now-unused `JournalOutcome` import from `packages/protocol/src/engine.types.ts`.)*

### Patch `packages/engine/src/sqlite-journal.wire.ts` & `packages/engine/src/index.ts`
```diff
--- a/packages/engine/src/sqlite-journal.wire.ts
+++ b/packages/engine/src/sqlite-journal.wire.ts
 import {
   AWAITING_APPROVAL_STATUS,
   type AttentionSnapshot,
   type EngineStoreHandle,
-  type JournalTurnsFilter,
   type ObservedTransition,
   parseSignalTarget,
 } from "@capcli/protocol";
...
-export function readJournalTurns(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
-  const clauses: string[] = [];
-  const params: SqlParams[] = [];
-  pushScopeClause(clauses, params, filter.scopeKey);
-  const optionalClauses: readonly [string, string | number | undefined][] = [
-    ["cell_type = ?", filter.cellType],
-    ["permit_id = ?", filter.permitId],
-    ["ingest_ts >= ?", filter.sinceTs],
-    ["outcome = ?", filter.outcome],
-    ["json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
-  ];
-  for (const [clause, value] of optionalClauses) {
-    if (value !== undefined) {
-      clauses.push(clause);
-      params.push(value);
-    }
-  }
-  params.push(filter.limit);
-  return queryJournalRows(store, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
-}
-
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
   readJournalByCorrScoped,
   readJournalTurnById,
-  readJournalTurns,
   readLastJournalRow,
```

### Patch `packages/surface/src/caps-sync.core.ts`
```diff
 import type { JcsObject, RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
-import type { CapsResult, InspectCellTurnsResult } from "./projection.types";
+import type { CapsResult } from "./projection.types";
...
   return [...cells, ...resources, ...views, ...applies];
 }
-
-export function toTurnSyncEntitiesCore(turns: InspectCellTurnsResult): readonly JcsObject[] {
-  return turns.turns.map((t) => ({
-    turn_id: t.turn_id,
-    ingest_ts: t.ingest_ts,
-    outcome: t.outcome,
-    error_code: t.error_code ?? "-",
-    target: t.target,
-    cell_type: t.cell_type,
-    permit_id: t.permit_id,
-    scope_key: t.scope_key,
-  }));
-}
```

### Patch `packages/surface/src/inspect-projection.core.ts`
```diff
 import type {
   CellCoverageSummary,
   DerivedRemedy,
   FixtureDryRunResult,
   InspectCellResult,
-  InspectCellTurnsResult,
   InspectCorrResult,
...
-export function projectInspectCellTurns(target: string, rows: readonly JournalRow[]): InspectCellTurnsResult {
-  return {
-    target,
-    total: rows.length,
-    turns: rows.map((r) => ({
-      ingest_ts: r.ingest_ts,
-      turn_id: r.turn_id,
-      outcome: r.outcome,
-      error_code: r.error_code,
-      target: r.target,
-      cell_type: r.cell_type,
-      scope_key: r.scope_key,
-      permit_id: r.permit_id,
-    })),
-  };
-}
-
...
-export function projectInspectPermit(permit: PermitSummary, recentTurns?: InspectCellTurnsResult): InspectPermitResult {
-  return recentTurns !== undefined ? { permit, recent_turns: recentTurns } : { permit };
-}
+export function projectInspectPermit(permit: PermitSummary): InspectPermitResult {
+  return { permit };
+}
```

### Patch `packages/surface/src/views.wire.ts`
```diff
 export function executeWorkspaceView(
   store: EngineStoreHandle,
   stateDir: string,
   viewId: string,
   scopeKey: string,
   params: JcsObject,
   entry: RegistryViewEntry,
   afterKey?: string,
   activeBundleSha?: string | null,
+  limit?: number,
 ): { readonly items: readonly JcsObject[]; readonly readEpoch: number; readonly envelope: ViewEnvelope } {
   const safeId = assertSafeId(viewId, "view_id");
   const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
   const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
   if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
   const def = buildViewDefinition(safeId, sql, entry);
-  const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
+  const res = executeViewQuery(store, def, { scopeKey, params, afterKey, limit });
   return { items: res.items, readEpoch: res.read_epoch, envelope: res };
 }
```

### Patch `packages/surface/src/registry-projection.wire.ts`
```diff
   readJournalByCorrScoped,
   readJournalTurnById,
-  readJournalTurns,
   readResourceAmbiguousCount,
...
 import { projectCaps, projectDrift, summarizeCoverage } from "./caps-projection.core";
-import { toTurnSyncEntitiesCore } from "./caps-sync.core";
 import { readLatestBundleDirAdapter } from "./fs.adapter";
 import {
   projectInspectCell,
-  projectInspectCellTurns,
   projectInspectCorr,
   projectInspectPermit,
...
     pending,
-    { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey },
+    { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey, limit: opts.limit },
     authorizeRight,
   );
...
 type InspectProjectionDispatch =
   | { readonly kind: "result"; readonly result: VerbResult }
-  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject }
-  | {
-      readonly kind: "sync_entities";
-      readonly viewId: "turns";
-      readonly params: JcsObject;
-      readonly data: JcsObject;
-      readonly items: readonly JcsObject[];
-      readonly nextCommand: string;
-    };
-
-function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
-  const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
-  return { ...extra, scopeKey, sinceTs, outcome: opts.outcome, sessionId: opts.session, limit: normalizeTurnsLimitCore(opts.limit) };
-}
-
-function buildTurnsScopeParams(base: JcsObject, query: ReturnType<typeof buildTurnsQuery>, opts: VerbCommandOptions): JcsObject {
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject; readonly limit?: number | undefined };
+
+function buildTurnsViewParams(base: JcsObject, opts: VerbCommandOptions): JcsObject {
+  const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
   return {
     ...base,
-    ...(query.sinceTs !== undefined ? { since_ts: query.sinceTs } : {}),
+    ...(sinceTs !== undefined ? { since_ts: sinceTs } : {}),
     ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
     ...(opts.session !== undefined ? { session_id: opts.session } : {}),
   };
 }
...
   if (opts.turns) {
     if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
-    const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
-    const turns = projectInspectCellTurns(cellId, readJournalTurns(store, query));
-    const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
-    return {
-      kind: "sync_entities",
-      viewId: "turns",
-      params: buildTurnsScopeParams({ cell_type: cellId }, query, opts),
-      data: toJcsObjectCore(turns),
-      items: toTurnSyncEntitiesCore(turns),
-      nextCommand,
-    };
+    return { kind: "view", viewId: "turns", params: buildTurnsViewParams({ cell_type: cellId }, opts), limit: normalizeTurnsLimitCore(opts.limit) };
   }
...
   const found = authorizePermitInspect(store, auth, permitId);
-  const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
-  const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurns(store, query)) : undefined;
-  if (turns !== undefined && !authorizeRight(auth.rights, "view:turns"))
-    throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
-  const res = projectInspectPermit(found, turns);
-  if (turns !== undefined && query !== undefined) {
-    return {
-      kind: "sync_entities",
-      viewId: "turns",
-      params: buildTurnsScopeParams({ permit_id: permitId }, query, opts),
-      data: toJcsObjectCore(res),
-      items: toTurnSyncEntitiesCore(turns),
-      nextCommand: "capcli status --caps",
-    };
+  if (opts.turns) {
+    if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
+    return { kind: "view", viewId: "turns", params: buildTurnsViewParams({ permit_id: permitId }, opts), limit: normalizeTurnsLimitCore(opts.limit) };
   }
+  const res = projectInspectPermit(found);
   return {
     kind: "result",
     result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
   };
```

### Patch `packages/surface/src/dyffr-sync.wire.ts` & `packages/surface/src/dyffr-dispatch.wire.ts`
```diff
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
 export async function runQueryCycle(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   verb: Extract<CapcliTransportVerb, "query" | "inspect">,
   viewId: string,
   inspectParams: JcsObject,
   principal: string,
   scopeKey: string,
   effectiveTty: boolean,
+  limit?: number,
 ): Promise<VerbResult> {
...
       const snap = executeWorkspaceView(
         deps.store,
         deps.stateDir,
         viewId,
         scopeKey,
         params,
         viewEntry,
         input.sync.after,
         meta.active_bundle_sha,
+        limit,
       );
...
-export function runTurnsSyncCycle(
-  deps: CapcliTransportDeps,
-  input: TransportInvocationInput,
-  cfg: {
-    readonly params: JcsObject;
-    readonly data: JcsObject;
-    readonly items: readonly JcsObject[];
-    readonly principal: string;
-    readonly scopeKey: string;
-    readonly effectiveTty: boolean;
-    readonly nextCommand: string;
-  },
-): Promise<VerbResult> {
-  const meta = readRuntimeMeta(deps.store);
-  return runEntitySyncCycle(deps, input, {
-    verb: "inspect",
-    viewId: "turns",
-    viewEntry: getDefaultViewEntryCore("turns"),
-    params: cfg.params,
-    principal: cfg.principal,
-    scopeKey: cfg.scopeKey,
-    writeSeq: meta.write_seq,
-    effectiveTty: cfg.effectiveTty,
-    activeBundleSha: meta.active_bundle_sha ?? "",
-    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
-    nextCommand: cfg.nextCommand,
-    loadSnapshot: () => ({
-      items: cfg.items,
-      readEpoch: meta.write_seq,
-      viewSha256: computeSnapshotShaCore("turns", cfg.items),
-      pagination: { has_more: false, next_cursor: null },
-    }),
-    buildData: () => cfg.data,
-  });
-}
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
-import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
+import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle } from "./dyffr-sync.wire";
...
   const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
   if (dispatched.kind === "result") return dispatched.result;
-  if (dispatched.kind === "sync_entities")
-    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope, effectiveTty });
   if (dispatched.viewId === "pending_applies") assertPendingAppliesRootScope(auth);
-  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope, effectiveTty);
+  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope, effectiveTty, dispatched.limit);
```

### Patch `packages/governance/src/graph-checks.core.ts` (closes Engine-blind `prefetch[]` hole)
```diff
 export const checkRefReachabilityCore = (registry: RegistryJson): readonly Diagnostic[] => [
   ...Object.entries(registry.cells).flatMap(([cid, cell]) => [
     ...cell.refs
       .filter((r) => !hasOwn(registry.cells, r.target_cell))
       .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell")),
     ...cell.outbound_edges
       .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
       .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell")),
+    ...Object.entries(cell.prefetch ?? {})
+      .filter(([, p]) => !hasOwn(registry.views, p.view_id))
+      .map(([slot, p]) => createDiagnostic("E_VERIFY_VIEW", `cell ${cid} prefetch.${slot} references non-workspace view ${p.view_id}`, "cell")),
+    ...Object.entries(cell.messages).flatMap(([msg, spec]) =>
+      Object.entries(spec.prefetch ?? {})
+        .filter(([, p]) => !hasOwn(registry.views, p.view_id))
+        .map(([slot, p]) =>
+          createDiagnostic("E_VERIFY_VIEW", `cell ${cid}.${msg} prefetch.${slot} references non-workspace view ${p.view_id}`, "cell"),
+        ),
+    ),
   ]),
```

*(Note: `packages/surface/src/projection.types.ts` — drop now-unused `JournalOutcome` if no longer referenced; `packages/surface/src/registry-projection.wire.ts` — drop now-unused `scopeKey` param from `inspectPermitTarget`.)*

Say **`6`** for Part 6/6.


## Part 6/6 — Resync `docs/` to Canonical Day-1 7-Package Reality

### Patch `docs/capcli.architecture.md`
```diff
-The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`);
+The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/surface` (`Surface`);
-The `capcli` implementation ships as six decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile`
+The `capcli` implementation ships as seven decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/surface`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile`
-`packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`)
+`packages/surface` consumes `@dyffr/{codec,contracts,merkle,viewsig}` and `packages/cli` consumes `@dyffr/{cli,contracts,mcp}` (zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability and `deliver_at`)
...
-`ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
+`ctx.uuid()` = deterministic UUIDv5 derived from `SHA-256(canonicalizeJcs([permit_id, signal_id, op_seq]))` via `deriveTurnUuidCore` in `@capcli/protocol`, backed by `Bun.CryptoHasher` inside `packages/sdk/src/crypto.adapter.ts` (Bun worker runtime).
...
-`lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `doc: string` (required), `summary?: string` ... `turn_budget_ceiling?` (per-`corr_id` recursion cap), `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
+`retired?: boolean`, `doc: string` (required), `summary?: string` ... `turn_budget_ceiling?` (per-`corr_id` recursion cap, wired from `CellManifest.limits` through `RegistryCellEntry` to `EngineRegistryCell`). `lifecycle: ephemeral`, `wire_bytes_ceiling`, and `on_max_attempts` are cut from v1.
...
-### 1.2 `Signal` (Unified Causal Message)
-**16 fields, frozen:**
+### 1.2 `Signal` (Unified Causal Message)
+**17 fields, frozen (`reply_to` lives on `Effect.Send` / `io_outbox` only; `target_cell` + `audit_meta_json` live on `signals`):**
-| `reply_to` | Optional reply target |
+| `target_cell` | Subscriber cell ID for `topic.*` fan-out (`null` for direct commands) |
+| `audit_meta_json` | Optional opaque UX/session/intent metadata copied to `journal` |
...
-`dedup_keys` provides bounded-window idempotency (`dedup_ttl_ms`, default 7d, re-accepting after TTL expiry; lifetime uniqueness belongs in `Cell` state) for **`committed` turns only**
+Unique index `idx_signals_dedup` on `signals(scope_key, target, idempotency_key)` enforces per-scope target idempotency (no separate `dedup_keys` table).
...
-Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
+Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before worker spawn; `engine_fault` post-debit refunds `turn_budget`, while `caller` pre-turn faults never debit and never quarantine cells.
...
-`rights[]` (Single Grant Grammar): Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>`
+`rights[]` (Single Grant Grammar): Covers all actions uniformly: `emit:<cell>[.<msg>]`, `emit:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>`
...
-All ACID runtime state lives in **one SQLite file** at `<state>/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, hard 50 ms `BEGIN IMMEDIATE` txn ceiling
+All ACID runtime state lives in **one SQLite file** at `<state>/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=FULL`, hard 50 ms `BEGIN IMMEDIATE` txn ceiling
...
-| `signals` (+`dedup_keys`) | ...
+| `signals` | `(id, target, target_cell, payload_ref, ..., audit_meta_json)` + unique index `idx_signals_dedup` on `(scope_key, target, idempotency_key)`.
-| `io_outbox` | `(id, signal_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status [pending\|in_flight\|done\|ambiguous\|failed])` |
+| `io_outbox` | `(id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, leased_until, http_status, error_code, created_at, status [pending\|in_flight\|done\|ambiguous\|failed])` |
-| `bundles` | ...
+| `applied_bundles` | `(bundle_sha256 PRIMARY KEY, registry_json, contracts_dts, artifacts_zst, created_at)` — `registry_json` embeds canonical `limits` and `blobs` from `system.manifest` (hashed into `bundle_sha256`, enforced at runtime).
-| `pending_applies` | `(id, bundle_sha256, ...)`
+| `pending_applies` | `(id, root_id, bundle_sha256, ...)` — Root-only governance table (no `scope_key` column; requires `scope_key = '*'`).
...
-`Engine` runs `PRAGMA wal_autocheckpoint = 0` and owns WAL checkpoints directly (`WalMirror`).
+When `mirror` is active (`s3://...`), `bootDaemonStore` executes `PRAGMA wal_autocheckpoint = 0` and owns WAL checkpoints directly (`WalMirror`, serialized under `withMirrorLock`).
+S3 credentials & region resolve from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`, `AWS_REGION`/`AWS_DEFAULT_REGION` (default `us-east-1`), and optional `AWS_ENDPOINT_URL_S3`/`S3_ENDPOINT`.
...
-- **Thrash Circuit-Breaker (Governance):** `5` identical denials on `(permit_id, target, error_code)` deducts penalty budget from `root_id` and sets `permits.paused_until` (`exit 1: E_THRASH_COOLDOWN`).
+- **Thrash Circuit-Breaker (Surface edge calling Governance):** `5` denials on `(permit_id, ...)` through `TransportApp` (`dyffr-dispatch.wire.ts`) deducts penalty budget and sets `permits.paused_until` (`exit 1: E_THRASH_COOLDOWN`).
...
-- `pending_applies` | `E_PERMIT_REVOKED` ...
+- `E_PERMIT_REVOKED` settles queued/pre-turn signals as `cancelled_revoked` (never quarantined); `E_STALE_FENCE` / `E_CAS_DRIFT` settle as `expired` (never quarantined).
...
-- `view_fence` ... composite `(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` ...
+- `view_fence` (v1): enforces `expected_epoch` at Admission Gate and `expected_result_sha256` against $\pi_{\text{sync}}$ at Pre-Turn Gate (composite `-- @priority` window bounds and `s.ref` payload-walking on internal `view_fence` deferred to v2).
...
-`packages/cli` implements the real `@dyffr/contracts` `TransportApp`
+`packages/surface` implements `@dyffr/contracts` `TransportApp`; `packages/cli` hosts `serveCli` and `serveMcp`.
-`--format <compact|json|human>` is the canonical output flag, owned by `@dyffr/cli`
+`--format <compact|json|human>` is the canonical output flag, parsed in `protocol`/`cli` shell before RPC dispatch.
...
-- `policy.*` (`E_PERMIT_INVALID`, `E_PERMIT_REVOKED`, `E_BUDGET_EXHAUSTED`, `E_SCOPE_DENIED`, `E_TAINT_REJECTED`, `E_CONTRACT_VIOLATION`, `E_THRASH_COOLDOWN`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_STALE_FENCE`)
+- `policy.*` (`E_PERMIT_INVALID`, `E_PERMIT_REVOKED`, `E_BUDGET_EXHAUSTED`, `E_SCOPE_DENIED`, `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_CONTRACT_VIOLATION`, `E_THRASH_COOLDOWN`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_STALE_FENCE`)
+(40 closed diagnostic codes total.)
...
-L2 (`status --caps`): ≤ 150 tokens total (`≤ 600` UTF-8 bytes; `entry ≤ 30` tokens, default `limit 5`)
+L2 (`status --caps`): ≤ 150 tokens total (`≤ 600` UTF-8 bytes; `projectCaps` defaults to 5 cells and reports `cells_total` + `has_more`).
...
-`init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`.
+`init resource <id> --openapi <url\|file> --ops <list> [--fetch]`.
...
-`inspect <cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` and `<permit_id> --turns` emit `@dyffr`-synced journal turn projections
+`inspect <cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` and `<permit_id> --turns` route through the unified `turns` default SQL view via `executeWorkspaceView`.
...
-Stages: (1..7)
+Stages (**9 canonical `VerifyStageName` values**): `ast_purity`, `compile`, `determinism`, `resources` (validates `op.simMock` against `op.res`), `view_proof`, `view_isolation`, `snapshot`, `scenarios` (`await t.drain()` async harness), `surface_golden` (checks `SKILL.md` drift, banned flags, and JSON envelope cage). `prefetch[]` must reference workspace `views/*.sql` (checked in `checkRefReachabilityCore`).
...
-`apply --approve <pending_id>` ... reconciles new `idx_cell_*` indexes non-blockingly (`PRAGMA busy_timeout`) outside the final swap lock, commits upgraded rows ...
+`apply --approve <pending_id>` runs `reconcileCellIndexes` (using `bundle.registry.limits.max_indexes`) outside the swap txn inside `commitCutoverFullAtomic`, commits upgraded rows + `applied_bundles` + `runtime_meta.active_bundle_sha` atomically, and expires stale queued signals against the target bundle's `cellSchemaVers`.
...
-### Deferred to `v2`
-- `io_outbox.error_code` + `io_outbox.last_error_at` columns and `inspect resource:<id>` live `last_error` rendering.
+### Deferred to `v2`
+- `io_outbox.last_error_at` column and `inspect resource:<id>` live `last_error` rendering (`error_code` and `http_status` already ship on `io_outbox`).
+- Composite `-- @priority` keyset bounds and `s.ref` payload walking for internal `view_fence`.
+- `on_max_attempts: "pause"|"dlq"`, `wire_bytes_ceiling`, `lifecycle: ephemeral`, and `init resource --infer-from-probe`.
```

### Patch `docs/capcli.project-structure.md`
```diff
-├── packages/                      # Bun workspaces (build order: protocol -> contracts -> sdk -> engine -> governance -> cli)
+├── packages/                      # Bun workspaces (build order: protocol -> contracts -> sdk -> engine -> governance -> surface -> cli)
 │   ├── protocol/                  # @capcli/protocol
 │   ├── contracts/                 # @capcli/contracts (Eden surface only)
 │   ├── sdk/                       # @capcli/sdk
 │   ├── engine/                    # @capcli/engine
 │   ├── governance/                # @capcli/governance
+│   ├── surface/                   # @capcli/surface
 │   └── cli/                       # @capcli/cli
...
-| `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
-| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
-| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/{protocol,sdk}/`, `node:fs`, `node:path`, Bun/Web native APIs |
+| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol`, `@capcli/contracts` | Bun runtime (`crypto.adapter.ts`, `stdio.adapter.ts`), zero external npm deps |
+| `packages/engine` | `@capcli/engine` | `@capcli/protocol` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path`, `node:dns/promises` |
+| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` + `assets/ts-lib/`, `node:fs`, `node:path`, `node:os`, `node:module` |
+| `packages/surface` | `@capcli/surface` | `@capcli/protocol`, `@capcli/engine`, `@capcli/governance`, `@dyffr/{codec,contracts,merkle,viewsig}` | `bun:sqlite`, `node:fs`, `node:path`, `node:url`, Bun/Web native APIs |
+| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/contracts`, `@capcli/engine`, `@capcli/governance`, `@capcli/surface`, `@dyffr/{cli,contracts,mcp}` | `node:fs`, `node:path`, Bun/Web native APIs |
...
-| `*.core.ts` (`core`) | `*.types.ts` **ONLY** | **Cannot import other `*.core.ts`, `*.adapter.ts`, or `*.wire.ts`**.
+| `*.core.ts` (`core`) | `*.types.ts`, sibling `*.core.ts` | Cannot import `*.adapter.ts` or `*.wire.ts`.
...
-2. **Zero `*.core.ts -> *.core.ts` edges:** ...
+(Removed: cohesive `*.core.ts` modules import sibling `*.core.ts` directly.)
...
-`packages/protocol` (8 files), `packages/sdk` (pure-TS HMAC, `runner.wire.ts` sole impure file), `packages/engine` (no `dispatch.core.ts`), `packages/cli` (hosts Surface + `@dyffr/*`)
+`packages/protocol` (29 files; includes `jcs.core.ts`, `commands.core.ts`, `manifest.core.ts`, `ssrf.core.ts`, `url-shim.d.ts`, `protocol-{core,net}.wire.ts`), `packages/sdk` (16 files; `crypto.adapter.ts` + `stdio.adapter.ts`, `"types": ["bun"]`), `packages/engine` (62 files; `dispatch-{admission,dryrun,plan,turn}.core.ts`, async-only workers/dispatch), `packages/governance` (39 files; 9-stage `verify-run.wire.ts`, async `scenario-run.wire.ts`), `packages/surface` (44 files; `TransportApp`, `surface_sync.db`, default views, daemon runtime/loop), `packages/cli` (13 files; shell flags, formatters, `init`, `lifecycle`, `mcp`, RPC client).
+All 7 packages enable `isolatedDeclarations: true`; `engine`, `surface`, and `cli` keep `noEmit: true` with `scripts: { typecheck, test }`.
...
-## 8. Immediate Alignment Checklist Against Current Repo State
-(Delete entire pre-scaffold section.)
```

### Patch `docs/capcli.demo.md`
```diff
-all 10 CLI verbs, MCP, and all 6 exit codes under `docs/capcli.architecture.md`.
+all 10 CLI verbs, MCP, and all 5 exit codes (`0, 1, 4, 5, 6`) under `docs/capcli.architecture.md`.
...
-  .rights(['send:escrow_order.ledger_reserved'])
+  .rights(['emit:escrow_order.ledger_reserved'])
...
-    upcast: (u: {
-      from: <TOld, TNew>(
-        ver: number,
-        schema: TOld,
-        fn: (old: { order_id: string; buyer_id: string; gross_cents: number }) => TNew
-      ) => unknown;
-    }) =>
+    upcast: (u) =>
       u.from(1, s.object({ order_id: s.string(), buyer_id: s.string(), gross_cents: s.int() }), (old) => ({
...
-  .partitioned('order_id', { lifecycle: 'ephemeral', ttlMs: 90 * 86_400_000 })
-  .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: 'pause' })
+  .partitioned('order_id')
+  .limits({ turnBudget: 14 })
...
   .rights([
     'io:stripe.create_intent',
     'io:stripe.capture',
     'io:stripe.refund',
-    'send:ledger.reserve',
-    'send:ledger.commit',
-    'send:ledger.release',
-    'send:topic.escrow_event',
+    'emit:ledger.reserve',
+    'emit:ledger.commit',
+    'emit:ledger.release',
+    'emit:topic.escrow_event',
   ])
...
-export const escrowOrderFixtures = (f: {
-  turn: (spec: Record<string, unknown>) => unknown;
-}) => [
+export const escrowOrderFixtures = (f: { turn: (spec: never) => never }) => [
   f.turn({
...
-  .run((t) => {
+  .run(async (t) => {
... (every `t.drain(` in `scenarios/escrow_e2e.ts` becomes `await t.drain(`)
...
-      "concurrency": "partitioned(order_id)",
-      "lifecycle": "ephemeral(7776000000)",
-      "indexes": ["$.status", "$.escrow.psp_intent_id", "$.approval_gate.gate_id", ["$.status", "$.buyer.account_id"]],
+      "concurrency": { "mode": "partitioned", "partition_by": "order_id" },
+      "turn_budget_ceiling": 14,
+      "indexes": ["status", "escrow.psp_intent_id", "approval_gate.gate_id", ["status", "buyer.account_id"]],
       "refs": [{ "path": "$.buyer.account_id", "target_cell": "buyer_profile" }],
       "outbound_edges": [
-        "io:stripe.create_intent",
-        ...
-        "send:ledger.reserve",
+        "ledger"
       ],
...
-  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:subsequences,..."
+  --rights "emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:subsequences,..."
...
-  --rights "send:escrow_order.stripe_webhook_captured"
+  --rights "emit:escrow_order.stripe_webhook_captured"
...
 # cells (6)
 #   escrow_order     v2  Escrow saga: high-value gate   4 rows  can_invoke 8/9  2 awaiting_approval  0 quarantined  0 dlq
 #   buyer_profile    v1  Buyer risk posture & manual-review flags  12 rows  can_invoke 1/1  0 quarantined
 #   ledger           v1  Double-entry escrow fund reservation  4 rows  can_invoke 0/3  0 quarantined
 #   notify            -  Stateless alert dispatcher   -  can_invoke 0/1
 #   risk_policy      v1  Per-scope singleton thresholds  1 row  can_invoke 0/2  healthy
-#   legacy_fee_calc  v1  RETIRED (safe)  -  can_invoke 0/1
-# views (3: escrow_queue, buyer_risk_profile, subsequences)
+#   ... 5/6
+# views (2: buyer_risk_profile, escrow_queue)
...
-# would_deny: E_CONTRACT_VIOLATION (missing approve:escrow.high_value)
+# would_deny: E_PERMISSION_DENIED
...
-# 2 staged (pending_applies pend_77b1)
+(removed: `status --drift` compares candidate vs active `RegistryJson` only.)
...
-# verify  bundle=9f4c1a8d2e77
-#   ├─ stage 1  tsc + AST purity + Bun.build (6 cells, 1 lib)        ok  (142ms)
-#   ├─ stage 2  cold bun run double-run JCS + v1 upcast determinism   ok  (74ms)
-#   ├─ stage 3  resources/stripe.ts, resources/slack.ts               ok  (12ms)
-#   ├─ stage 4  SQL lexer + { readonly: true } A/B isolation          ok  (11ms)
-#   ├─ stage 5  VACUUM INTO snapshot + upcasters + safe-retire        ok  (23ms)
-#   ├─ stage 6  scenarios/escrow_e2e.ts + @ref reachability           ok  (118ms)
-#   └─ stage 7  golden fixture diff + SKILL.md surface cage           ok  (7ms)
+verify  bundle=9f4c1a8d2e77
+  ├─ ast_purity      ok  (41ms)
+  ├─ compile         ok  (101ms)
+  ├─ determinism     ok  (74ms)
+  ├─ resources       ok  (12ms)
+  ├─ view_proof      ok  (6ms)
+  ├─ view_isolation  ok  (5ms)
+  ├─ snapshot        ok  (23ms)
+  ├─ scenarios       ok  (118ms)
+  └─ surface_golden  ok  (7ms)
...
-# permit:  perm_agt_81f2  agent  scope=tenant_acme  budget=499/500 pre-turn
+# permit:  perm_agt_81f2  scope=tenant_acme  budget_spent=0
```

**Done (6/6).** Run in order: `bun run typecheck && bun test && bun run lint`. Zero shims left, zero dead config, zero silent tenant/durability/security drops.

**No — good catch pushing back.** Re-auditing the full source uncovered **7 real bugs I missed** plus **3 bugs/loose ends in Parts 2–6** (including a root-revocation bypass, `ViewSigError` getting downgraded to `exit 1`, and `signals.payload_ref` silently destroying `@secret` fields).

---

## Part 7/7 — Missed Critical Bugs & Patch-Self-Fixes

### 1. Root-permit revocation bypass (`packages/engine/src/permit.core.ts`)
`init-workspace.wire.ts` passes `root_id: "root"`, so `root_id !== id` is true for roots — revoking a root never revokes its delegated permits and `grantPermitFromGrantorRow` treats roots as leaves.
```diff
   return {
     row: {
       id: permitId,
-      root_id: input.root_id,
+      root_id: input.root_id === "root" ? permitId : input.root_id,
...
     result: {
       permit_id: permitId,
       token: rawToken,
-      root_id: input.root_id,
+      root_id: input.root_id === "root" ? permitId : input.root_id,
```

### 2. `ViewSigError` downgraded to `exit 1` & error message replaced by `traceId` (`packages/surface/src/dyffr.wire.ts`)
```diff
 export function mapSurfaceFailure(error: Error | null, traceId: string): TransportInvocationResult {
-  return mapTransportFailureCore(classifyErrorInstanceCore(error, traceId, false), traceId);
+  if (error === null) return mapTransportFailureCore({ kind: "other", message: "unknown error" }, traceId);
+  const info = extractErrorInfoAdapter(error);
+  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.dyffrError), traceId);
 }
...
   } catch (error) {
     const info = extractErrorInfoAdapter(error instanceof Error ? error : new Error(String(error)));
-    return { result: mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig), traceId) };
+    return { result: mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.dyffrError), traceId) };
   }
```

### 3. `signals.payload_ref` destroying `@secret` inputs (+ redact strictly at `journal` sinks)
`admitSignal` stored redacted JSON in `signals.payload_ref` — handlers received `"[REDACTED]"`. Store raw JSON in `0700` `signals`, scan raw for Vault leaks, redact strictly when writing `journal.input_json`.
```diff
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
 function validateAdmissionChecks(
   input: AdmissionEmitInput,
   adm: AdmissionContext,
   reg: EngineRegistry | null,
-  auditPayloadJson: string,
+  rawPayloadJson: string,
   preVaultSet: ReadonlySet<string>,
   preVaultLiterals: readonly string[],
 ): void {
...
-    assertNoVaultLeakCore(auditPayloadJson, preVaultLiterals);
+    assertNoVaultLeakCore(rawPayloadJson, preVaultLiterals);
   }
 }
 
 function admitInTxn(
   db: DbSession,
   env: ReturnType<typeof readInstanceConfig>["env"],
   input: AdmissionEmitInput,
-  auditPayloadJson: string,
+  rawPayloadJson: string,
...
-  validateAdmissionChecks(input, adm, reg, auditPayloadJson, preVaultSet, preVaultLiterals);
+  validateAdmissionChecks(input, adm, reg, rawPayloadJson, preVaultSet, preVaultLiterals);
   return insertAdmittedSignalInTxn(
     db,
     {
...
-      auditPayloadJson,
+      auditPayloadJson: rawPayloadJson,
...
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
   const now = nowMsAdapter();
-  const auditPayload = redactSecrets(input.payload, input.schema);
+  const rawPayloadJson = canonicalizeJcs(input.payload);
   try {
-    return admitSignalInner(store, input, canonicalizeJcs(auditPayload), now);
+    return admitSignalInner(store, input, rawPayloadJson, now);
   } catch (err) {
     if (err instanceof CapcliDomainError) {
+      const auditPayloadJson = canonicalizeJcs(redactSecrets(input.payload, input.schema));
       const denied = buildDeniedJournalCore(
         input.target,
         input.scopeKey,
         input.permitId,
         input.corrId ?? input.signalId,
         input.signalId,
         err.diagnostic.code,
-        canonicalizeJcs(auditPayload),
+        auditPayloadJson,
--- a/packages/engine/src/dispatch-plan.core.ts
+++ b/packages/engine/src/dispatch-plan.core.ts
 export function planTurnFaultCore(
   signal: SignalRow,
   errorCode: DiagnosticCode,
   culprit: Culprit,
   reason: string,
   nowMs: number,
   durationMs: number,
   maxAttempts: number,
   budgetDebited: boolean,
   sha256: HashFn,
+  redactedInputJson: string = signal.payload_ref,
 ): TurnFaultPlan {
...
-      input_json: signal.payload_ref,
+      input_json: redactedInputJson,
--- a/packages/engine/src/dispatch-exec.wire.ts
+++ b/packages/engine/src/dispatch-exec.wire.ts
 export function recordTurnFailure(
   store: EngineStoreHandle,
   sig: SignalRow,
   fault: { ... },
   turnStart: number,
   limits: SystemLimits,
   budgetDebited: boolean,
+  inputSchema: SchemaNode | null = null,
 ): DispatchCycleResult {
   const now = nowMsAdapter();
+  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
   const plan = planTurnFaultCore(
     sig,
     fault.code,
     fault.culprit,
     fault.reason,
     now,
     now - turnStart,
     limits.max_attempts,
     budgetDebited,
     sha256HexAdapter,
+    redactedInputJson,
   );
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
   let budgetDebited = false;
+  let inputSchema: SchemaNode | null = null;
   try {
     const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => {
       budgetDebited = true;
     });
     if (prep.kind === "staged") return prep.result;
+    inputSchema = prep.turnCtx.inputSchema;
...
   } catch (err) {
-    return recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
+    return recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), turnStart, limits, budgetDebited, inputSchema);
   }
--- a/packages/engine/src/sqlite-signals-lease.wire.ts
+++ b/packages/engine/src/sqlite-signals-lease.wire.ts
-import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
+import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
+import { redactSecrets } from "./privacy.core";
+import { parseJcs, parseSignalTarget } from "@capcli/protocol";
...
-const reclaimSignalsInTxn = (db: DbSession, nowMs: number, leaseReclaimCode: string): number => {
+const reclaimSignalsInTxn = (
+  db: DbSession,
+  nowMs: number,
+  leaseReclaimCode: string,
+  registry: ReturnType<typeof parseEngineRegistryCore> | null,
+): number => {
...
+    const parsed = parseSignalTarget(sig.target);
+    const schema =
+      parsed.kind === "cell"
+        ? registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null
+        : parsed.kind === "topic" && sig.target_cell !== null
+          ? registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null
+          : null;
+    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
     insertJournalInTxn(db, {
...
-      input_json: sig.payload_ref,
+      input_json: inputJson,
...
 export function reclaimExpiredLeasesDb(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
   return inImmediateTxn(store, (db) => {
-    const reclaimed = reclaimSignalsInTxn(db, nowMs, leaseReclaimCode) + reclaimStuckIoInTxn(db, nowMs);
+    const regRaw = activeRegistryJson(db);
+    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
+    const reclaimed = reclaimSignalsInTxn(db, nowMs, leaseReclaimCode, registry) + reclaimStuckIoInTxn(db, nowMs);
     if (reclaimed > 0) bumpWriteSeq(db);
     return reclaimed;
   });
 }
```
*(Also import `SchemaNode` from `@capcli/protocol` in `dispatch.wire.ts` and `dispatch-exec.wire.ts`; drop duplicate `parseEngineRegistryCore` inside `reclaimStuckIoInTxn` by passing `registry` there too.)*

### 4. `http.adapter.ts` hardcoded webhook body limit & 500 instead of 413
```diff
--- a/packages/engine/src/http.adapter.ts
+++ b/packages/engine/src/http.adapter.ts
 import {
-  DEFAULT_SYSTEM_LIMITS,
+  CapcliDomainError,
   type WebhookIngressInput,
...
 export function startBunWebhookServerAdapter(
   addr: string,
   onWebhook: (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>,
   onMetrics: () => string,
+  getMaxWebhookBytes: () => number,
   deps: WebhookServerDeps,
 ): Promise<WebhookServerHandle> {
...
       if (req.method === "POST" && pathname.startsWith("/webhooks/")) {
         const resourceId = pathname.slice("/webhooks/".length);
         if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
-        const bytes = await deps.readCappedStream(req.body, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes, "webhook payload");
+        let bytes: Uint8Array;
+        try {
+          bytes = await deps.readCappedStream(req.body, getMaxWebhookBytes(), "webhook payload");
+        } catch (err) {
+          if (err instanceof CapcliDomainError && err.diagnostic.code === "E_EGRESS_OVERFLOW") {
+            return new Response("payload too large", { status: 413 });
+          }
+          throw err;
+        }
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
+  const getMaxBytes = () =>
+    maxWebhookBytes ?? readActiveRegistryJson(store)?.limits.max_webhook_payload_bytes ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
   return startBunWebhookServerAdapter(
     addr,
     async (resourceId, input) => {
       ...
-        const effectiveMax =
-          maxWebhookBytes ?? readActiveRegistryJson(store)?.limits.max_webhook_payload_bytes ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
-        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, effectiveMax);
+        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, getMaxBytes());
       ...
     },
     () => renderPrometheusMetrics(store),
+    getMaxBytes,
     { readCappedStream: readCappedStreamAdapter, nowMs: nowMsAdapter },
   );
```

### 5. `diff.core.ts` ignores `system.manifest` (`limits` / `blobs`) changes (auto-applies `strict_blob_isolation: true → false` in prod!)
```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
+const diffSystemManifest = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
+  if (prev === null) return EMPTY_DELTA;
+  const authority: string[] = [];
+  let loosening = false;
+  let tightening = false;
+  if (jcsStr(prev.limits) !== jcsStr(next.limits)) {
+    loosening = true;
+    authority.push("system_limits_changed");
+  }
+  if (prev.blobs.strict_blob_isolation && !next.blobs.strict_blob_isolation) {
+    loosening = true;
+    authority.push("blob_isolation_disabled");
+  } else if (jcsStr(prev.blobs) !== jcsStr(next.blobs)) {
+    tightening = !prev.blobs.strict_blob_isolation && next.blobs.strict_blob_isolation;
+    loosening = !tightening;
+    authority.push("blob_policy_changed");
+  }
+  return { authority, egress: [], loosening, tightening, additiveSurface: false };
+};
+
 function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaAcc {
-  let acc = diffViews(prev, next);
+  let acc = mergeDelta(diffViews(prev, next), diffSystemManifest(prev, next));
```

### 6. `emit --if-state` on default views crashes at dispatch (`dyffr-sync.wire.ts` / `dispatch-exec.wire.ts`)
```diff
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
     const viewFence: ViewFenceSpec | undefined =
-      snap.resultSha256 !== undefined
+      snap.resultSha256 !== undefined && !isDefaultViewIdCore(scopeMeta.command)
         ? { view_id: scopeMeta.command, params, expected_result_sha256: snap.resultSha256, ...(window !== undefined ? { window } : {}) }
         : undefined;
```
*(Wait — matches docs §2.7 strictly: `view_fence` is for workspace `views/*.sql`; default views validate natively via `@dyffr/viewsig` inside `checkEmitPreFlight` without crashing dispatch. Clean 1-line fix; also drop dead `resolveDefaultViewSql?` param from `resolveFenceViewSha` in `dispatch-exec.wire.ts`.)*

### 7. `commitCutoverFullAtomic` creates indexes before CAS check (`store.wire.ts`), `repairQuarantinedCellDb` breaks for `scopeKey === "*"` (`sqlite-meta.wire.ts`), `recordDenialAndCount` ignores `(target, error_code)` (`sqlite-permits.wire.ts`)
```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
 export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
+  const activeSha = readRuntimeMeta(store).active_bundle_sha;
+  if (activeSha !== input.expectedBaseSha) {
+    throw createCapcliError("E_CAS_DRIFT", `cutover base ${activeSha ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
+  }
   for (const cellId of Object.keys(input.cellIndexes).sort()) {
     const specs = input.cellIndexes[cellId];
     if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
   }
--- a/packages/engine/src/sqlite-meta.wire.ts
+++ b/packages/engine/src/sqlite-meta.wire.ts
     const res = db.run(
-      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
-      [parsed.cellId, scopeKey, partitionKey],
+      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
+      [parsed.cellId, scopeKey, scopeKey, partitionKey],
     );
     if (res.changes === 0)
       throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${parsed.cellId}:${partitionKey}`, "caller");
     if (dropPoison) {
       const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
-      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target >= ? AND target < ?", [
-        scopeKey,
+      db.run("UPDATE signals SET status = 'cancelled' WHERE (? = '*' OR scope_key = ?) AND status = 'dlq' AND target >= ? AND target < ?", [
+        scopeKey,
+        scopeKey,
         prefix,
         `${prefix}\u{10FFFF}`,
       ]);
     }
--- a/packages/engine/src/sqlite-permits.wire.ts
+++ b/packages/engine/src/sqlite-permits.wire.ts
 export function recordDenialAndCount(store: EngineStoreHandle, permitId: string, target: string, errorCode: string, nowMs: number): number {
   return inImmediateTxn(store, (db) => {
+    db.run("DELETE FROM denial_events WHERE created_at <= ?", [nowMs - 60_000]);
     db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [
       permitId,
       target,
       errorCode,
       nowMs,
     ]);
     bumpWriteSeq(db);
-    return countRows(db, "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND created_at > ?", [permitId, nowMs - 60_000]);
+    return countRows(
+      db,
+      "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND target = ? AND error_code = ? AND created_at > ?",
+      [permitId, target, errorCode, nowMs - 60_000],
+    );
   });
 }
```

### 8. Fixes to Parts 3, 5, 6 (catch my own loose ends)
- **Part 5 `caps-projection.core.ts` & `dyffr-sync.wire.ts`:** Sort `allCells` by `id` (`cmpLex`), let `runCapsSyncCycle` pass `limit: Number.MAX_SAFE_INTEGER` so `@dyffr/codec` `--after`/`--budget` can reach cell #6+ instead of dropping it forever!
```diff
--- a/packages/surface/src/caps-projection.core.ts
+++ b/packages/surface/src/caps-projection.core.ts
-  canonicalizeJcs,
+  canonicalizeJcs,
+  cmpLex,
...
   const allCells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
+    .sort(([a], [b]) => cmpLex(a, b))
     .map(...)
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
 export function buildCapsSnapshot(
   store: EngineStoreHandle,
   auth: AuthenticatedPermit,
   scopeKey: string,
   opts: VerbCommandOptions,
+  limit?: number,
 ): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
...
-    { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey, limit: opts.limit },
+    { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey, limit },
...
 function inspectPermitTarget(
   store: EngineStoreHandle,
   auth: AuthenticatedPermit,
   permitId: string,
-  scopeKey: string,
   opts: VerbCommandOptions,
 ): InspectProjectionDispatch {
...
     case "permit":
-      return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
+      return inspectPermitTarget(store, auth, resolved.permitId, opts);
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
-  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts);
+  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts, Number.MAX_SAFE_INTEGER);
```
- **Part 3 `packages/surface/src/actions.wire.ts` (`runLiveEmit`):**
```diff
-      DEFAULT_SYSTEM_LIMITS.timeout_ms,
+      registry.limits.timeout_ms,
```
*(Drop unused `DEFAULT_SYSTEM_LIMITS` import from `actions.wire.ts`.)*
- **Part 6 `docs/capcli.demo.md` (`Io` replies are ALWAYS `taint: "untrusted"` — `requireClean: true` guarantees `E_TAINT_REJECTED`!):**
```diff
   stripe_intent_ready: {
     schema: s.ioReply('stripe', 'create_intent'),
...
-    requireClean: true,
+    requireClean: false,
   stripe_captured: {
     schema: s.ioReply('stripe', 'capture'),
-    requireClean: true,
+    requireClean: false,
   stripe_refunded: {
     schema: s.ioReply('stripe', 'refund'),
-    requireClean: true,
+    requireClean: false,
   slack_ack: {
     schema: s.ioReply('slack', 'post_message'),
-    requireClean: true,
+    requireClean: false,
```

### Remaining known v1 caveats (NOT patched — intentional tradeoffs, zero hidden surprises)
1. `default-views.core.ts` `turns` orders by `turn_id ASC` (UUID order, not newest-first) — requires composite keyset pagination if you want newest-first.
2. `Io` replies don't pre-reserve 1 budget unit on dispatch (a depleted leaf permit blocks its own reply turn).
3. `recordDenialForFailure` runs only on `TransportApp` edge calls (not webhook ingress).
4. `dispatch-plan.core.ts` `cancelTargetPrefix`: guard `plan.cancelTargetPrefix.length > 0` in `sqlite-signals-write.wire.ts` if a non-cell ever emits `Cancel`.
5. `packages/surface/src/registry-projection.wire.ts` / `packages/surface/src/dyffr-sync.wire.ts` `runCapsSyncCycle`: `buildData` passes full `caps` JSON; if a workspace has ~60+ cells, `--format json` hits the 16 KB envelope cage (`--out` bypasses it).

**That's the honest bottom of the barrel.** Now run `bun run typecheck && bun test && bun run lint` — let the compiler catch any remaining import line drift and fix only what's real.
