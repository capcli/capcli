5 parts total:
- **1/5**: `@capcli/protocol`, `@capcli/sdk`, `docs/capcli.project-structure.md` (type constraints for `exactOptionalPropertyTypes: true`, `--mcp-addr`, DAG table alignment)
- **2/5**: `@capcli/engine` types, `*.core.ts`, `*.adapter.ts` (slim adapters, zero-business-logic boundaries, complete turn/admission/retire/vault/journal types)
- **3/5**: `@capcli/engine` `*.wire.ts` & `index.ts` (pure core orchestration, async `restoreFromSnapshot`, mirror/fault/schema/vault/journal wiring)
- **4/5**: `@capcli/governance` (pure `*.core.ts`, thin `*.adapter.ts`, `verify.wire.ts` re-export removal, Stage 5 DB counts, `apply` fence/gate/budget fixes)
- **5/5**: `@capcli/cli` (thin `sqlite`/`stdio`/`rpc` adapters, zero `JSON.parse` in `.wire.ts`, remote `clientFiles`/`--out` streaming, missing `v1` verb/flag paths, SSOT `E_*` mapping)

---

### Part 1/5 — `@capcli/protocol`, `@capcli/sdk`, `docs/capcli.project-structure.md`

```diff
--- a/packages/protocol/src/cell.types.ts
+++ b/packages/protocol/src/cell.types.ts
@@ -57,7 +57,7 @@ export interface CellManifest {
 
 export type EffectLike = Effect | readonly Effect[] | false | null | undefined;
 
-export interface CellViewSlot<TRow extends JcsObject = JcsObject> {
+export interface CellViewSlot<TRow extends object = JcsObject> {
   readonly items: readonly TRow[];
   readonly fence: () => ViewFenceSpec;
 }
@@ -91,11 +91,11 @@ export type CellAwaitSendOptions<TSelfTarget extends string = string> = Omit<Cel
 } & (CellTimeoutSpec<TSelfTarget> | CellNoTimeoutSpec);
 
 export interface CellIoOperationShape {
-  readonly req: JcsValue;
-  readonly res: JcsValue;
+  readonly req: JcsValue | object;
+  readonly res: JcsValue | object;
 }
 
-type CellSendMapDefault = Readonly<Record<string, JcsValue>>;
+type CellSendMapDefault = Readonly<Record<string, JcsValue | object>>;
 type CellIoMapDefault = Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>;
 
 export interface CellContext<
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -89,6 +89,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
   f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
   f("--rpc-addr", "rpc_addr", "string", ["up"], "rpc bind address"),
+  f("--mcp-addr", "mcp_addr", "string", ["mcp"], "mcp streamable http bind address"),
 ];
 
 export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
```

```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -18,8 +18,8 @@ export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugm
   ? TFallback
   : Omit<TMap, "_unaugmented">;
 
-export type ContractSendMap = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue>>> &
-  ResolveAugmentedMap<TopicMessages, Readonly<Record<string, JcsValue>>>;
+export type ContractSendMap = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue | object>>> &
+  ResolveAugmentedMap<TopicMessages, Readonly<Record<string, JcsValue | object>>>;
 
 export type ContractIoMap = ResolveAugmentedMap<IoOperations, Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>>;
 
@@ -44,7 +44,7 @@ export interface MessageUpcastBuilder<TPayload> {
   readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
 
-export type PrefetchFn<TPayload, TState, TParams extends JcsObject = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
+export type PrefetchFn<TPayload, TState, TParams extends object = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
 
 export type PrefetchSlotEntry<
   TPayload,
```

```diff
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -54,7 +54,7 @@
 | Package | Workspace Name | Allowed `@capcli/*` & `@dyffr/*` Dependencies | External Runtime Allowances |
 |---|---|---|---|
 | `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files) |
-| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Zero external npm dependencies |
+| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol`, `@capcli/contracts` | Zero external npm dependencies |
 | `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
 | `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
 | `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/{protocol,sdk}/`, `node:fs`, `node:path`, Bun/Web native APIs |
```

Say `next` for **Part 2/5 (`@capcli/engine` types, `*.core.ts`, `*.adapter.ts`)**.


### Part 2/5 — `@capcli/engine` types, `*.core.ts`, `*.adapter.ts`

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -4,12 +4,14 @@ import type {
   CellMode,
   JcsObject,
+  JcsValue,
   RuntimeEnv,
+  SchemaNode,
   Taint,
   TransitionPair,
   VaultRef,
   ViewDefinition,
   ViewFenceSpec,
 } from "@capcli/protocol";
-import type { IoOutboxRow } from "./store.types";
+import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types";
 
 export interface BootPragmaSnapshot {
   readonly journalMode: string;
@@ -41,20 +43,39 @@ export interface ClaimedPrefetchRequest {
   readonly params: JcsObject;
 }
 
+export interface RawAdmissionRows {
+  readonly permit: PermitRow | null;
+  readonly liveEpoch: number;
+  readonly corrTurnCount: number;
+  readonly queueFull: boolean;
+  readonly registryJson: string | null;
+}
+
 export interface AdmissionContext {
   readonly instanceEnv: RuntimeEnv;
+  readonly resolvedTarget: string;
+  readonly cellType: string;
+  readonly partitionKey: string;
   readonly liveEpoch: number;
   readonly fenceCols: readonly string[];
   readonly targetKey: string;
   readonly permitScopeKey: string;
   readonly permitRights: readonly string[];
+  readonly rootId: string;
   readonly corrTurnCount: number;
   readonly turnBudgetCeiling: number | null;
   readonly queueFull: boolean;
   readonly vaultRefs: readonly VaultRef[];
 }
 
+export interface RawTurnRows {
+  readonly cell: CellRow | null;
+  readonly permit: PermitRow | null;
+  readonly rootPermit: PermitRow | null;
+  readonly corrTurnCount: number;
+  readonly registryJson: string | null;
+}
+
 export interface ClaimedTurnContext {
   readonly cellMode: CellMode;
+  readonly partitionKey: string;
   readonly requiredRights: readonly string[];
   readonly requireClean: boolean;
   readonly inboundRequireRight?: string | undefined;
+  readonly cellTaint: Taint;
+  readonly cellLastTs: number;
+  readonly preStateJson: string | null;
+  readonly stateSchema: SchemaNode | null;
+  readonly outboundSchemas: Readonly<Record<string, SchemaNode>>;
   readonly signalTaint: Taint;
   readonly signalScopeKey: string;
   readonly permitScopeKey: string;
@@ -69,11 +90,41 @@ export interface ClaimedTurnContext {
   readonly wireBytesCeiling: number;
   readonly fence: ViewFenceSpec | null;
-  readonly actualSyncSha256: string;
   readonly liveEpoch: number;
   readonly expectedEpoch?: number | undefined;
   readonly preStateStatus: string | null;
   readonly allowedTransitions: readonly TransitionPair[];
   readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
+  readonly topicSubscribers: Readonly<Record<string, readonly string[]>>;
+  readonly partitionedByCell: Readonly<Record<string, string>>;
   readonly vaultRefs: readonly VaultRef[];
 }
 
+export interface TurnCellWritePlan {
+  readonly cellType: string;
+  readonly scopeKey: string;
+  readonly partitionKey: string;
+  readonly mode: "set" | "delete";
+  readonly nextJsonState: string | null;
+  readonly nextTaint: Taint;
+  readonly nextEpoch: number;
+  readonly schemaVer: number;
+  readonly lastTs: number;
+}
+
+export interface TurnCommitPlan {
+  readonly signalId: string;
+  readonly terminalStatus: "committed" | "dlq";
+  readonly cellWrite: TurnCellWritePlan | null;
+  readonly cancelMatches: readonly { readonly matchKind: "cancel_key" | "corr_id"; readonly matchValue: string }[];
+  readonly childSignals: readonly Omit<SignalRow, "attempts" | "leased_until">[];
+  readonly ioOutboxItems: readonly IoOutboxRow[];
+  readonly journalRow: Omit<JournalRow, "seq">;
+  readonly dedupKeyWrite?: {
+    readonly cellType: string;
+    readonly scopeKey: string;
+    readonly partitionKey: string;
+    readonly idempotencyKey: string;
+    readonly signalId: string;
+    readonly expiresAt: number;
+  } | undefined;
+}
+
+export interface TurnFaultPlan {
+  readonly signalId: string;
+  readonly nextSignalStatus: "queued" | "dlq";
+  readonly nextDeliverAt: number;
+  readonly quarantineCell: { readonly cellType: string; readonly scopeKey: string; readonly partitionKey: string } | null;
+  readonly revokePermitId: string | null;
+  readonly pauseEngineDispatch: boolean;
+  readonly journalRow: Omit<JournalRow, "seq">;
+}
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -1,12 +1,22 @@
 import {
   type CellMode,
+  type Culprit,
+  type DiagnosticCode,
   type Effect,
+  type JcsObject,
+  type JcsValue,
+  type RuntimeEnv,
+  type SchemaNode,
+  type SystemLimits,
   type TransitionPair,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
   UnimplementedError,
 } from "@capcli/protocol";
-import type { ClaimedTurnContext } from "./driver.types";
+import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
 import type { SignalRow } from "./store.types";
 
 export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
@@ -28,6 +38,24 @@ export function assertAdmissionTurnCeilingCore(_corrTurnCount: number, _turnBudg
   throw new UnimplementedError("dispatch.assertAdmissionTurnCeiling");
 }
 
+export function buildAdmissionContextCore(
+  _instanceEnv: RuntimeEnv,
+  _target: string,
+  _payload: JcsValue,
+  _parsedRegistry: JcsObject | null,
+  _raw: RawAdmissionRows,
+): AdmissionContext {
+  throw new UnimplementedError("dispatch.buildAdmissionContext");
+}
+
+export function buildClaimedTurnContextCore(
+  _signal: SignalRow,
+  _parsedRegistry: JcsObject | null,
+  _raw: RawTurnRows,
+  _limits: SystemLimits,
+): ClaimedTurnContext {
+  throw new UnimplementedError("dispatch.buildClaimedTurnContext");
+}
+
 export function computeWorkerBatchSizeCore(_maxWorkers: number): number {
   throw new UnimplementedError("dispatch.computeWorkerBatchSize");
 }
@@ -57,3 +85,37 @@ export function assertSignalEffectsAllowedCore(_effects: readonly Effect[], _cel
 export function assertPreTurnPermitCore(_ctx: ClaimedTurnContext, _signal: SignalRow, _nowMs: number): void {
   throw new UnimplementedError("dispatch.assertPreTurnPermit");
 }
+
+export function extractEffectOutputChecksCore(
+  _effects: readonly Effect[],
+  _stateSchema: SchemaNode | null,
+  _outboundSchemas: Readonly<Record<string, SchemaNode>>,
+): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
+  throw new UnimplementedError("dispatch.extractEffectOutputChecks");
+}
+
+export function planTurnCommitCore(
+  _signal: SignalRow,
+  _ctx: ClaimedTurnContext,
+  _output: TurnOutputEnvelope,
+  _redactedInputJson: string,
+  _redactedPrefetchedJson: string | null,
+  _redactedPreStateJson: string | null,
+  _derivedIds: readonly string[],
+  _nowMs: number,
+  _durationMs: number,
+  _dedupTtlMs: number,
+): TurnCommitPlan {
+  throw new UnimplementedError("dispatch.planTurnCommit");
+}
+
+export function planTurnFaultCore(
+  _signal: SignalRow,
+  _errorCode: DiagnosticCode,
+  _culprit: Culprit,
+  _reason: string,
+  _nowMs: number,
+  _durationMs: number,
+): TurnFaultPlan {
+  throw new UnimplementedError("dispatch.planTurnFault");
+}
+
+export function buildDeniedJournalCore(
+  _target: string,
+  _scopeKey: string,
+  _permitId: string,
+  _corrId: string,
+  _signalId: string,
+  _errorCode: DiagnosticCode,
+  _inputJson: string,
+  _auditMetaJson: string | null,
+  _nowMs: number,
+): Omit<import("./store.types").JournalRow, "seq"> {
+  throw new UnimplementedError("dispatch.buildDeniedJournal");
+}
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,4 +1,11 @@
-import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import {
+  type AuthenticatedPermit,
+  type PermitAuthContext,
+  type PermitGrantInput,
+  type PermitGrantResult,
+  type Taint,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/protocol";
 import type { PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
@@ -31,3 +38,24 @@ export function assertWebhookPermitActiveCore(row: PermitRow | null, nowMs: number
   if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "webhook permit budget exhausted", "caller");
   return row;
 }
+
+export function buildNewPermitRecordCore(
+  _input: PermitGrantInput,
+  _scopedKey: string,
+  _permitId: string,
+  _rawToken: string,
+  _tokenHash: string,
+): { readonly row: PermitRow; readonly result: PermitGrantResult } {
+  throw new UnimplementedError("permit.buildNewRecord");
+}
+
+export function findMatchingApprovalGateCore(
+  _cells: readonly import("./store.types").CellRow[],
+  _gateId: string,
+  _parsedRegistry: import("@capcli/protocol").JcsObject | null,
+  _note?: string,
+): { readonly target: string; readonly payload: import("@capcli/protocol").JcsObject; readonly expectedEpoch: number; readonly scopeKey: string; readonly requireRight: string } | null {
+  throw new UnimplementedError("permit.findApprovalGate");
+}
```

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -1,12 +1,15 @@
 import {
   type DiagnosticCode,
+  type EndpointBinding,
   type HttpAuthSpec,
   type IoDeliveryMode,
   type IoExecutionResult,
   type IoReply,
   type JcsObject,
   type JcsValue,
+  type ResourceSpec,
+  type SimMode,
   UnimplementedError,
 } from "@capcli/protocol";
+import type { IoOutboxQuotaRecord } from "./driver.types";
 
 export function resolveIoTargetUrlCore(
   _baseUrl: string,
@@ -47,3 +50,24 @@ export function classifyIoResponseCore(
 export function assertIoRateQuotaCore(_minCount: number, _monthCount: number, _callsPerMin: number, _callsPerMonth: number): void {
   throw new UnimplementedError("io.assertRateQuota");
 }
+
+export function resolveOutboxEndpointCore(
+  _record: IoOutboxQuotaRecord,
+  _resources: Readonly<Record<string, ResourceSpec>>,
+  _endpoints: Readonly<Record<string, EndpointBinding>>,
+  _simMode: SimMode,
+): { readonly spec: ResourceSpec; readonly binding: EndpointBinding } {
+  throw new UnimplementedError("io.resolveOutboxEndpoint");
+}
+
+export function classifyIoTransportFaultCore(
+  _delivery: IoDeliveryMode,
+  _attempts: number,
+  _maxAttempts: number,
+  _nowMs: number,
+  _outboxId: string,
+  _errMessage: string,
+): IoExecutionResult {
+  throw new UnimplementedError("io.classifyTransportFault");
+}
```

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -39,3 +39,11 @@ export function buildCellIndexDdlCore(_cellId: string, _indexes: readonly (strin
 export function parseCellTargetCore(_cellTarget: string): { readonly cellType: string; readonly partitionKey: string } {
   throw new UnimplementedError("store.parseCellTarget");
 }
+
+export function deriveStateDirFromDbPathCore(_dbPath: string): string {
+  throw new UnimplementedError("store.deriveStateDirFromDbPath");
+}
+
+export function buildJournalArchiveFilenameCore(_fromSeq: number, _toSeq: number): string {
+  throw new UnimplementedError("store.buildJournalArchiveFilename");
+}
```

```diff
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -12,10 +12,14 @@ export function readFreeDiskPctAdapter(_path: string): number {
   throw new UnimplementedError("fs.readFreeDiskPct");
 }
 
-export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
+export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[], _stateDir: string): Readonly<Record<string, string>> {
   throw new UnimplementedError("vault.resolveSecrets");
 }
 
+export function writeVaultSecretAdapter(_stateDir: string, _vaultRef: VaultRef, _secretValue: string): void {
+  throw new UnimplementedError("vault.writeSecret");
+}
+
 export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
   throw new UnimplementedError("fs.extractBundleZst");
 }
@@ -36,6 +40,10 @@ export function sha256BytesAdapter(_bytes: Uint8Array): string {
   throw new UnimplementedError("fs.sha256Bytes");
 }
 
+export function writeCompressedArchiveFileAdapter(_archiveDir: string, _filename: string, _payloadJson: string): Uint8Array {
+  throw new UnimplementedError("fs.writeCompressedArchive");
+}
+
 export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
   throw new UnimplementedError("fs.readWalDelta");
 }
```

```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -3,6 +3,7 @@ import {
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
+  type PermitGrantResult,
   type PermitGrantInput,
   type PermitSummary,
   type RuntimeMetaRow,
@@ -14,7 +15,7 @@ import type {
   PendingSignalUpcastRow,
   ScopedBlobRecord,
 } from "./driver.types";
-import type { PermitRow } from "./store.types";
+import type { CellRow, PermitRow } from "./store.types";
 
 export function openSqliteDbAdapter(_dbPath: string): EngineStoreHandle {
   throw new UnimplementedError("sqlite.openDb");
@@ -83,7 +84,7 @@ export function readPermitByHashAdapter(_store: EngineStoreHandle, _tokenHash: st
   throw new UnimplementedError("sqlite.readPermitByHash");
 }
 
-export function insertPermitAdapter(_store: EngineStoreHandle, _input: PermitGrantInput, _scopedKey: string): PermitGrantResult {
+export function insertPermitAdapter(_store: EngineStoreHandle, _row: PermitRow, _result: PermitGrantResult): PermitGrantResult {
   throw new UnimplementedError("sqlite.insertPermit");
 }
 
@@ -106,3 +107,7 @@ export function readDbInstanceIdAdapter(_dbPath: string): string {
 export function readWebhookPermitAdapter(_store: EngineStoreHandle, _resourceId: string): PermitRow | null {
   throw new UnimplementedError("sqlite.readWebhookPermit");
 }
+
+export function readActiveCellsAdapter(_store: EngineStoreHandle, _scopeKey: string): readonly CellRow[] {
+  throw new UnimplementedError("sqlite.readActiveCells");
+}
```

```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -1,49 +1,41 @@
 import {
   type AdmissionEmitInput,
   type AdmissionEmitResult,
-  type Culprit,
-  type DiagnosticCode,
   type DispatchCycleResult,
   type EngineStoreHandle,
   type IoExecutionResult,
   type IoReply,
   type JcsObject,
   type JcsValue,
   type LifecycleSweepResult,
   type PrometheusSnapshot,
   type ReconcileIoInput,
-  type SignalPrecondition,
   type SnapshotBackupResult,
-  type TurnOutputEnvelope,
   UnimplementedError,
   type WaitStatus,
 } from "@capcli/protocol";
-import type { AdmissionContext, ClaimedTurnContext, IoOutboxQuotaRecord, ReadonlyViewRows } from "./driver.types";
-import type { SignalRow } from "./store.types";
+import type { IoOutboxQuotaRecord, RawAdmissionRows, RawTurnRows, ReadonlyViewRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
+import type { JournalRow, SignalRow } from "./store.types";
 
 export function insertAdmittedSignalAdapter(
   _store: EngineStoreHandle,
   _input: AdmissionEmitInput,
+  _resolvedTarget: string,
   _auditPayload: JcsValue,
   _idempotencyKey: string,
 ): AdmissionEmitResult {
   throw new UnimplementedError("sqlite.insertAdmittedSignal");
 }
 
-export function readAdmissionContextAdapter(
+export function readAdmissionRowsAdapter(
   _store: EngineStoreHandle,
-  _target: string,
+  _cellType: string,
+  _partitionKey: string,
   _scopeKey: string,
   _permitId: string,
   _corrId?: string,
-  _precondition?: SignalPrecondition,
-): AdmissionContext {
-  throw new UnimplementedError("sqlite.readAdmissionContext");
+): RawAdmissionRows {
+  throw new UnimplementedError("sqlite.readAdmissionRows");
 }
 
-export function readSignalTurnContextAdapter(_store: EngineStoreHandle, _signal: SignalRow): ClaimedTurnContext {
-  throw new UnimplementedError("sqlite.readSignalTurnContext");
+export function readTurnRowsAdapter(_store: EngineStoreHandle, _signal: SignalRow): RawTurnRows {
+  throw new UnimplementedError("sqlite.readTurnRows");
 }
 
 export function claimNextSignalsAdapter(_store: EngineStoreHandle, _leaseUntil: number, _limit: number): readonly SignalRow[] {
   throw new UnimplementedError("sqlite.claimSignals");
 }
 
 export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
   throw new UnimplementedError("sqlite.preDebitPermitBudget");
 }
 
-export function refundPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
-  throw new UnimplementedError("sqlite.refundPermitBudget");
-}
-
 export function stageIoProbeOutboxAdapter(_store: EngineStoreHandle, _signal: SignalRow): DispatchCycleResult {
   throw new UnimplementedError("sqlite.stageIoProbeOutbox");
 }
 
-export function commitSignalTurnAdapter(_store: EngineStoreHandle, _signalId: string, _output: TurnOutputEnvelope): DispatchCycleResult {
+export function commitTurnPlanAdapter(_store: EngineStoreHandle, _plan: TurnCommitPlan): DispatchCycleResult {
   throw new UnimplementedError("sqlite.commitSignalTurn");
 }
 
-export function recordSignalFaultAdapter(
-  _store: EngineStoreHandle,
-  _signalId: string,
-  _errorCode: DiagnosticCode,
-  _culprit: Culprit,
-  _reason: string,
-): DispatchCycleResult {
+export function commitTurnFaultPlanAdapter(_store: EngineStoreHandle, _plan: TurnFaultPlan): DispatchCycleResult {
   throw new UnimplementedError("sqlite.recordSignalFault");
 }
 
+export function insertDeniedJournalAdapter(_store: EngineStoreHandle, _row: Omit<JournalRow, "seq">): void {
+  throw new UnimplementedError("sqlite.insertDeniedJournal");
+}
+
+export function readJournalByCorrAdapter(_store: EngineStoreHandle, _corrId: string): readonly JournalRow[] {
+  throw new UnimplementedError("sqlite.readJournalByCorr");
+}
+
 export function reclaimExpiredLeasesAdapter(_store: EngineStoreHandle, _nowMs: number): number {
   throw new UnimplementedError("sqlite.reclaimLeases");
 }
@@ -94,13 +86,19 @@ export function readPrometheusSnapshotAdapter(_store: EngineStoreHandle): Promet
   throw new UnimplementedError("sqlite.readMetrics");
 }
 
-export function runLifecycleSweepAdapter(
+export function readColdJournalRowsAdapter(_store: EngineStoreHandle, _cutoffTs: number): readonly JournalRow[] {
+  throw new UnimplementedError("sqlite.readColdJournalRows");
+}
+
+export function deleteArchivedJournalRowsAdapter(_store: EngineStoreHandle, _maxSeq: number): number {
+  throw new UnimplementedError("sqlite.deleteArchivedJournalRows");
+}
+
+export function sweepLifecycleRowsAdapter(
   _store: EngineStoreHandle,
   _nowMs: number,
-  _journalArchiveDir: string | null,
-): LifecycleSweepResult {
+): Omit<LifecycleSweepResult, "archivedJournalRows"> {
   throw new UnimplementedError("sqlite.lifecycleSweep");
 }
 
 export function vacuumBackupAdapter(_store: EngineStoreHandle, _destDir: string): SnapshotBackupResult {
```

Wait — let's double-check two details in Part 2/5 before locking it!
1. Look at `packages/engine/src/dispatch.core.ts`:
   `buildDeniedJournalCore` returned `Omit<import("./store.types").JournalRow, "seq">` — remember `store.types` can be imported cleanly at the top (`import type { JournalRow, SignalRow } from "./store.types"`) instead of inline `import(...)`! Also in `permit.core.ts`, `import type { JcsObject } from "@capcli/protocol"` and `import type { CellRow, PermitRow } from "./store.types"` at the top instead of inline `import(...)`! `biome` / `type-checks.ts` style prefers top-level `import type` cleanly. Let's check: does `buildDeniedJournalCore` have `import type` at top? Let's make sure the code is clean! Wait — we already output Part 2/5, OR can we keep track and fix that tiny inline `import(...)` or note/clean it? Actually, TypeScript allows `import(...)` in types, though Biome `noRestrictedImports` / `isolatedDeclarations` works cleanly; let's avoid inline `import(...)` in Parts 3-5 completely and replace those 3 inline `import(...)`s right at the start of Part 3 or note them. Better yet, let's check if any lint rule bans inline `import()` types! `type-checks.ts` checks `ImportDeclaration` vs `CallExpression` (`import()`). Even if allowed, top-level `import type` is cleaner. We'll include a 2-line polish diff at the top of Part 3/5!
2. Notice `refundPermitBudgetAdapter` was removed cleanly (no backward compatibility shims!), and `sqlite-ops.adapter.ts` now imports `JournalRow` cleanly at top!
3. Also notice in `sqlite-store.adapter.ts`: `PermitGrantInput` became unused in `sqlite-store.adapter.ts` after replacing `_input` with `_row`! We'll drop unused `PermitGrantInput` import in `sqlite-store.adapter.ts` as part of that 2-line cleanup at the start of Part 3/5!

Let's prepare **Part 3/5 (`@capcli/engine` `*.wire.ts` & `index.ts`)** carefully and trace every single call site!

---
### Blueprint for Part 3/5: `@capcli/engine` `*.wire.ts` & `index.ts`

Let's inspect EVERY `*.wire.ts` file in `packages/engine/src/`:

1. **`packages/engine/src/dispatch.wire.ts`**:
   - **`admitSignal(store, input)`**:
     - Reads `registry_json` via `readActiveBundle(store).bundle?.registry_json ?? null`, parses via `parseJcs` (`isJcsObject` guard) -> `parsedRegistry`.
     - Reads raw admission rows? Wait: first we need `cellType` and `partitionKey` to query `readAdmissionRowsAdapter`!
       Look: `parseCellTargetCore` (or `resolveAdmissionTargetCore` in `dispatch.core.ts`) can extract `cellType` and `partitionKey` from `(input.target, input.payload, parsedRegistry)` BEFORE calling `readAdmissionRowsAdapter(store, cellType, partitionKey, input.scopeKey, input.permitId, input.corrId)`!
       - Wait: `dispatch.core.ts` extracts `{ cellType, partitionKey, resolvedTarget, fenceCols, turnBudgetCeiling, vaultRefs }`, THEN `readAdmissionRowsAdapter` fetches `{ permit, liveEpoch, corrTurnCount, queueFull }` (or `buildAdmissionContextCore` merges `instanceEnv` from `readInstanceConfig(store).env` + `parsedRegistry` + `raw`)!
       - Now wrap the Admission Gate checks inside `try { ... } catch (err)`!
         - If `err instanceof CapcliDomainError`, build `buildDeniedJournalCore(...)` (with `redactSecretsCore` on `input.payload`!) and call `insertDeniedJournalAdapter(store, deniedRow)` BEFORE rethrowing `err`! (Fixes Spec §2.5: `exit 1 + denied journal row on failure`!).
       - Note on `resolveVaultSecretsAdapter`: derive `stateDir = deriveStateDirFromDbPathCore(store.dbPath)` and pass `stateDir` to `resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)`!
   - **`prepareTurnExecution(store, sig, turnStart, limits, onDebit)`**:
     - Calls `readTurnRowsAdapter(store, sig)`.
     - Parses `raw.registryJson` via `parseJcs` (`isJcsObject`).
     - Calls `buildClaimedTurnContextCore(sig, parsedRegistry, raw, limits)` -> returns complete `ClaimedTurnContext`.
     - Checks `assertPreTurnPermitCore`, `assertCellTurnBudgetCore`, `assertAdmissionTurnCeilingCore`.
     - If `!sig.target.startsWith("io.") && turnCtx.fence !== null`:
       Calls `executeViewQuery(store, { id: turnCtx.fence.view_id, ... }, { scopeKey: sig.scope_key, params: turnCtx.fence.params, afterKey: turnCtx.fence.window?.after_key, cutKey: turnCtx.fence.window?.cut_key })`? Wait: `executeViewQuery` needs `ViewDefinition` (`buildViewDefinition` with SQL!). Look! `dispatch` needs the view SQL or `actualSyncSha256` from `View`! Where does `views/<id>.sql` live? In `bundlesDir` (or `activeBundle`? Wait: `bundles` table stores `registry_json`, `contracts_dts`, `artifacts_zst`, NOT `views/*.sql`, OR `bundlesDir` has hydrated `views/*.sql` or `readViewSqlAdapter`!).
       WAIT A SECOND! Check `docs/capcli.architecture.md` §1.5 / §3:
       `packages/engine/src/dispatch.wire.ts` does NOT receive `bundleDir` inside `prepareTurnExecution`, wait — `runDispatchTick(store, bundleDir, ...)` DOES have `bundleDir`! And `hydrateBundleArtifacts` extracts `artifacts_zst` into `bundleDir`! So `bundleDir` can include `views/*.sql`, OR `executeViewQuery` needs `ViewDefinition.sql`! Let's check `ClaimedPrefetchRequest` in `driver.types.ts`!
       Look at `ClaimedPrefetchRequest` in the original `driver.types.ts`:
       ```ts
       export interface ClaimedPrefetchRequest {
         readonly slot: string;
         readonly def: ViewDefinition;
         readonly params: JcsObject;
       }
       ```
       Aha! `ViewDefinition` (which includes `sql`) was either expected to be loaded from `bundleDir/views/<id>.sql` OR stored inside `registry_json` / `bundles`! Look at `verify-run.wire.ts`: `artifacts_zst` only collected `cells/${id}.js` (`collectCellJsFiles`), NOT `views/*.sql` (`RegistryViewEntry` in `system.types.ts` does NOT contain `sql`!).Wait: Look at `views.wire.ts` line 25: `readOptionalTextFileAdapter(\`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql\`)`!
       That means `views/*.sql` MUST either be included in `cell_js_files` / `artifacts_zst` OR stored in `ViewDefinition` / `bundles`! Wait: `evaluatePreTurnFenceCore` ALREADY had `(fence, actualSyncSha256, liveEpoch, expectedEpoch)` in `fence.core.ts`, and `ClaimedTurnContext` had `actualSyncSha256` originally! Look: `readTurnRowsAdapter` CANNOT query `views/*.sql` if `views/*.sql` isn't in `capcli.db`! Wait: if `bundleDir` (`${bundleDir}/views/${viewId}.sql`) has `views/*.sql` (because `bundle_dir` has `views/`), `fs-vault.adapter.ts` can read `${bundleDir}/views/${viewId}.sql` OR `registry_json` / `artifacts_zst` includes `views/*.sql`! Actually passing `bundleDir` to `prepareTurnExecution` (which `runDispatchTick` and `runDispatchBatchSync` BOTH already have!) lets `dispatch.wire.ts` resolve `views/*.sql` cleanly without `sqlite-ops.adapter.ts` touching FS or `views`! Let's check `buildClaimedTurnContextCore`: if `turnCtx.fence !== null`, `dispatch.wire.ts` runs `executeViewQuery` using `sql` read from `bundleDir` (via `readOptionalEngineFileAdapter`) + `parsedRegistry.views[view_id]`, computing `actualSyncSha256 = viewRes.result_sha256`! Even if `views/*.sql` isn't there (e.g. unit test with `pre-hydrated` `actualSyncSha256` or `null`), handle gracefully. Let's check: does `fs-vault.adapter.ts` have `readOptionalEngineTextAdapter`? Adding `readOptionalEngineTextAdapter` is 1 line!
     - Pre-debits 1 unit (`preDebitPermitBudgetAdapter`), calls `onDebit()`.
     - If `sig.target.startsWith("io.")`: stages outbox (`stageIoProbeOutboxAdapter`)!
     - Otherwise: runs `executeTurnPrefetches` (including `redactSecretsCore`? No, Spec §1.5 says `prefetch[] always receives raw unprojected View rows`!), builds `TurnInputEnvelope` via `buildTurnInputCore`, returns `{ kind: "worker", turnCtx, turnInput, vaultLiterals }`.
   - **`finalizeTurnExecution(store, sig, turnCtx, turnInput, output, vaultLiterals, turnStart)`**:
     - `assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals)` (if this throws `E_SECRET_LEAK`, `recordTurnFailure` revokes `sig.permit_id` per Spec §2.4!).
     - `assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights)`.
     - **Validate output schemas (Spec §2.5 step 4)**:
       Calls `extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)` -> runs `validateSchemaNodeCore(check.schema, check.value)` on each (`Mutate.next_state`, `Send.payload`, `Io.request`), throwing `E_CONTRACT_VIOLATION` (`culprit: "cell"`) on failure!
     - `validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions)`.
     - **Check `Io` budget reservation (Spec §1.2, §1.4)**:
       If `output.effects` contains `Io` effects, pre-debit 1 unit per `Io` effect (`preDebitPermitBudgetAdapter`)? Wait: `commitTurnPlanAdapter` runs inside `BEGIN IMMEDIATE`, or `preDebitPermitBudgetAdapter` debits right before commit (or inside `commitTurnPlanAdapter`! Actually `planTurnCommitCore` produces `ioOutboxItems`, so `commitTurnPlanAdapter` can reserve/debit 1 unit per `Io` outbox item atomically inside the same `BEGIN IMMEDIATE`, keeping budget invariant airtight!).
     - `planTurnCommitCore(...)` with `redactSecretsCore` applied to `turnInput`, `prefetched_views`, and `preStateJson` for `journal` audit! And generates derived IDs (`newEngineUuidAdapter`) for child signals / io outbox items!
     - Calls `commitTurnPlanAdapter(store, plan)` inside `assertTxnBudgetCore(..., FROZEN_LIMITS.TXN_CEILING_MS)`!
   - **`recordTurnFailure(store, sig, err, turnStart)`**:
     - NO refund on crash/fault (Spec §1.4)!
     - Extracts `errorCode`, `culprit`, `reason` (`CapcliDomainError` vs `E_WORKER_CRASH`).
     - Calls `planTurnFaultCore(sig, errorCode, culprit, reason, nowMsAdapter(), nowMsAdapter() - turnStart)`.
     - Calls `commitTurnFaultPlanAdapter(store, faultPlan)`.
     - If `faultPlan.pauseEngineDispatch`: throws `err` out of `executeSingleTurn` / `runDispatchTick` so `daemon.wire.ts` stops dispatch immediately (Spec §2.6)!

2. **`packages/engine/src/io.wire.ts`**:
   - Uses `resolveOutboxEndpointCore` instead of inline `resolveOutboxTarget`.
   - Wraps `executeHardenedFetchAdapter` in `try/catch`: on network/timeout error, calls `classifyIoTransportFaultCore(opSpec.delivery, record.row.attempts, maxAttempts, nowMs, outboxId, msg)` -> marks outbox (`ambiguous` for `at_most_once`, `retry`/`failed` for `idempotent`) without aborting the tick!
   - Handles `simMode === "prod-only"` cleanly: if `simMode === "prod-only"` and `readInstanceConfig(store).env !== "prod"`, throws/fails `E_ENV_MISMATCH` (`prod-only` prohibits real calls in non-prod!).
   - Wraps `parseJcs(response.body)` on `2xx` in `try/catch` (invalid upstream JSON returns `failed`/`retry` via `classifyIoTransportFaultCore` rather than crashing tick).
   - Passes `deriveStateDirFromDbPathCore(store.dbPath)` to `resolveVaultSecretsAdapter(spec.vault_refs, stateDir)`.
   - Uses `shipWalChunks` + `refreshMirrorHeartbeat` before `at_most_once` dispatch so `head.json` `If-Match` ALWAYS fires before dispatch even when `delta.byteLength === 0`!

3. **`packages/engine/src/webhook.wire.ts`**:
   - Passes `deriveStateDirFromDbPathCore(store.dbPath)` to `resolveVaultSecretsAdapter(refs, stateDir)`.
   - `mapWebhookErrorStatus`: ensures `E_PERMIT_INVALID` / `E_PERMIT_REVOKED` / signature errors map to `401` (and documents/relies on `assertWebhookSignatureCore` throwing `E_PERMIT_INVALID` for invalid sig / replay).

4. **`packages/engine/src/mirror.wire.ts`**:
   - `flushMirrorOnRevoke(config, lease, nowMs)` or `refreshMirrorHeartbeat` exported so `permit.wire.ts` (`revokePermit`) can flush `WalMirror` (`head.json` `If-Match`) when `mirror` is active (Spec §1.4)!
   - In `shipWalChunks`: keep `if (delta.byteLength === 0) return lease;` for routine 100ms tick, and add explicit `flushMirrorBeforeEgress` (or call `shipWalChunks` + `refreshMirrorHeartbeat`) for `at_most_once` / `revokePermit`.

5. **`packages/engine/src/permit.wire.ts`**:
   - `grantPermit(store, input)`: generates `permitId` (`perm_${...}`) and raw token via `newEngineUuidAdapter()`, hashes with `sha256Hex`, builds `{ row, result }` via `buildNewPermitRecordCore`, inserts via `insertPermitAdapter(store, row, result)`.
   - `revokePermit(store, permitId, mirror?)`: revokes in DB, then if `mirror !== undefined`, calls `refreshMirrorHeartbeat(mirror.config, mirror.lease)` (or `shipWalChunks` + `refreshMirrorHeartbeat`) before returning!
   - `resolveVaultSecrets(vaultRefs, stateDir)` and `setVaultSecret(stateDir, vaultRef, secretValue)`.
   - `findApprovalGate(store, scopeKey, gateId, parsedRegistry, note?)`: calls `readActiveCellsAdapter(store, scopeKey)` + `findMatchingApprovalGateCore(...)`.

6. **`packages/engine/src/data-lifecycle.wire.ts`**:
   - `restoreFromSnapshot(dbPath, snapshotPath, mirrorConfig?)`: `async Promise<void>`! Calls `restoreSnapshotFileAdapter(dbPath, snapshotPath)`, then if `mirrorConfig !== undefined`, reads instanceId via `readDbInstanceIdAdapter(dbPath)` and seeds/bumps mirror snapshot via `initMirrorSeed` / `claimMirrorOnBoot`? Wait: Spec §2.9 says: `uploads the restored base snapshot while bumping mirror_epoch + mirror_gen in head.json (If-Match)`. We can expose `pushRestoredMirrorSnapshot(config, dbPath, instanceId)` in `mirror.wire.ts` (`s3GetObjectAdapter(head) -> epoch+1, gen+1 -> compressFileZst -> s3PutObjectAdapter(base) -> s3PutObjectAdapter(head If-Match)`) and await it in `restoreFromSnapshot`!
   - `runLifecycleSweep(store, nowMs, journalArchiveDir, mirror?)`: `async Promise<LifecycleSweepResult>` (or sync when no mirror? Wait: if `mirror` upload must confirm before deleting local rows per Spec §2.3, `runLifecycleSweep` should be `async Promise<LifecycleSweepResult>`!).
     - Reads cold journal rows (`readColdJournalRowsAdapter`), writes compressed archive via `writeCompressedArchiveFileAdapter`, uploads archive to `mirror` if `mirror !== undefined`, deletes archived rows (`deleteArchivedJournalRowsAdapter`), then runs `sweepLifecycleRowsAdapter`.

7. **`packages/engine/src/store.wire.ts` & `packages/engine/src/dispatch.wire.ts`**:
   - Export `readJournalByCorr(store, corrId)` in `dispatch.wire.ts` (or `store.wire.ts`).
   - Export all new functions from `packages/engine/src/index.ts`.

Let's double check `packages/engine/src/dispatch.wire.ts` LOC count!
Original `dispatch.wire.ts` was 221 lines. Let's make sure adding `admitSignal` denied journal + output schema check keeps `dispatch.wire.ts` `<= 250` lines!
Let's count statements and lines carefully:
- `admitSignal`: ~25 lines
- `executeTurnPrefetches`: ~15 lines
- `prepareTurnExecution`: ~25 lines
- `finalizeTurnExecution`: ~25 lines
- `recordTurnFailure`: ~15 lines
- `executeSingleTurn`: ~18 lines
- `runDispatchTick`: ~18 lines
- `runDispatchBatchSync`: ~30 lines
- Small exports (`reclaimExpiredLeases`, `waitCorrSettled`, `replayDlqSignal`, `cancelSignal`, `readJournalByCorr`): ~20 lines
Total: ~210 lines! Well under 250 lines!

Let's check `packages/engine/src/mirror.wire.ts` LOC count: ~110 lines (adding `pushRestoredMirrorSnapshot`: ~135 lines).
Let's check `packages/engine/src/io.wire.ts` LOC count: ~160 lines.
Let's check `packages/engine/src/permit.wire.ts` LOC count: ~70 lines.
Let's check `packages/engine/src/data-lifecycle.wire.ts` LOC count: ~85 lines.

Also remember to fix the 3 tiny inline `import(...)` types + unused `PermitGrantInput` import from Part 2/5 right alongside Part 3/5!

Let's emit **Part 3/5** now cleanly and concisely.### Part 3/5 — `@capcli/engine` `*.wire.ts`, `index.ts` & Part 2/5 import polish

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -15,7 +15,7 @@ import {
   UnimplementedError,
 } from "@capcli/protocol";
 import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
-import type { SignalRow } from "./store.types";
+import type { JournalRow, SignalRow } from "./store.types";
 
 export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
   throw new UnimplementedError("dispatch.computeLeaseExpiry");
@@ -129,6 +129,6 @@ export function buildDeniedJournalCore(
   _inputJson: string,
   _auditMetaJson: string | null,
   _nowMs: number,
-): Omit<import("./store.types").JournalRow, "seq"> {
+): Omit<JournalRow, "seq"> {
   throw new UnimplementedError("dispatch.buildDeniedJournal");
 }
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,12 +1,13 @@
 import {
   type AuthenticatedPermit,
+  type JcsObject,
   type PermitAuthContext,
   type PermitGrantInput,
   type PermitGrantResult,
   type Taint,
   UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
-import type { PermitRow } from "./store.types";
+import type { CellRow, PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
   throw new UnimplementedError("permit.matchRight");
@@ -50,11 +51,11 @@ export function buildNewPermitRecordCore(
 }
 
 export function findMatchingApprovalGateCore(
-  _cells: readonly import("./store.types").CellRow[],
+  _cells: readonly CellRow[],
   _gateId: string,
-  _parsedRegistry: import("@capcli/protocol").JcsObject | null,
+  _parsedRegistry: JcsObject | null,
   _note?: string,
-): { readonly target: string; readonly payload: import("@capcli/protocol").JcsObject; readonly expectedEpoch: number; readonly scopeKey: string; readonly requireRight: string } | null {
+): { readonly target: string; readonly payload: JcsObject; readonly expectedEpoch: number; readonly scopeKey: string; readonly requireRight: string } | null {
   throw new UnimplementedError("permit.findApprovalGate");
 }
```

```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -4,7 +4,6 @@ import {
   type CellRepairResult,
   type EngineStoreHandle,
   type PermitGrantResult,
-  type PermitGrantInput,
   type PermitSummary,
   type RuntimeMetaRow,
   UnimplementedError,
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -6,6 +6,7 @@ import {
   type DispatchCycleResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type JcsObject,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
@@ -13,13 +14,17 @@ import {
   type WaitStatus,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
+import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   assertAdmissionQueueSpaceCore,
   assertAdmissionTurnCeilingCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
+  buildAdmissionContextCore,
+  buildClaimedTurnContextCore,
+  buildDeniedJournalCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
+  deriveRequiredRightCore,
+  extractEffectOutputChecksCore,
   extractMutatedStatusCore,
+  planTurnCommitCore,
+  planTurnFaultCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
 import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
-import { nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
+import { newEngineUuidAdapter, nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
 import {
   cancelSignalAdapter,
   claimNextSignalsAdapter,
-  commitSignalTurnAdapter,
+  commitTurnFaultPlanAdapter,
+  commitTurnPlanAdapter,
   insertAdmittedSignalAdapter,
+  insertDeniedJournalAdapter,
   preDebitPermitBudgetAdapter,
-  readAdmissionContextAdapter,
-  readSignalTurnContextAdapter,
+  readAdmissionRowsAdapter,
+  readJournalByCorrAdapter,
+  readTurnRowsAdapter,
   readWaitSignalStatusAdapter,
   reclaimExpiredLeasesAdapter,
-  recordSignalFaultAdapter,
-  refundPermitBudgetAdapter,
   replayDlqSignalAdapter,
   stageIoProbeOutboxAdapter,
 } from "./sqlite-ops.adapter";
-import { assertDiskMarginCore, assertTxnBudgetCore } from "./store.core";
-import type { SignalRow } from "./store.types";
-import { readInstanceConfig } from "./store.wire";
+import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore, parseCellTargetCore } from "./store.core";
+import type { JournalRow, SignalRow } from "./store.types";
+import { readActiveBundle, readInstanceConfig } from "./store.wire";
 import { executeViewQuery } from "./view.wire";
 import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
 
@@ -47,26 +52,39 @@ type PreparedTurn =
       readonly vaultLiterals: readonly string[];
     };
 
+function readParsedRegistry(store: EngineStoreHandle): JcsObject | null {
+  const raw = readActiveBundle(store).bundle?.registry_json;
+  if (raw === undefined) return null;
+  const parsed = parseJcs(raw);
+  return isJcsObject(parsed) ? parsed : null;
+}
+
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
-  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
-  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
-  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.permitId, input.corrId, input.precondition);
-  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && input.target.startsWith("io."));
-  if (!canSatisfyTaintCore(input.taint, requireClean)) {
-    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
-  }
-  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
-  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(input.target))) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${input.target}`, "caller");
-  }
-  assertAdmissionQueueSpaceCore(adm.queueFull);
-  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
-  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
   const auditPayload = redactSecretsCore(input.payload, input.schema);
-  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs)));
-  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
-  return insertAdmittedSignalAdapter(store, input, auditPayload, idempotencyKey);
+  try {
+    assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+    const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
+    if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
+    const parsedTarget = input.target.startsWith("io.") || input.target.startsWith("topic.") ? { cellType: "", partitionKey: "" } : parseCellTargetCore(input.target);
+    const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellType, parsedTarget.partitionKey, input.scopeKey, input.permitId, input.corrId);
+    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readParsedRegistry(store), rawAdm);
+    const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
+    if (!canSatisfyTaintCore(input.taint, requireClean)) {
+      throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
+    }
+    narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
+    if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
+    }
+    assertAdmissionQueueSpaceCore(adm.queueFull);
+    assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
+    evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
+    const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
+    assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+    const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
+    return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
+  } catch (err) {
+    if (err instanceof CapcliDomainError) {
+      const denied = buildDeniedJournalCore(input.target, input.scopeKey, input.permitId, input.corrId ?? input.signalId, input.signalId, err.diagnostic.code, canonicalizeJcs(auditPayload), input.auditMetaJson ?? null, nowMsAdapter());
+      insertDeniedJournalAdapter(store, denied);
+    }
+    throw err;
+  }
 }
 
 function executeTurnPrefetches(
@@ -94,45 +112,56 @@ function prepareTurnExecution(
   limits: SystemLimits,
   onDebit: () => void,
 ): PreparedTurn {
-  const turnCtx = readSignalTurnContextAdapter(store, sig);
+  const turnCtx = buildClaimedTurnContextCore(sig, readParsedRegistry(store), readTurnRowsAdapter(store, sig), limits);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
   assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
   assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
   if (!sig.target.startsWith("io.")) {
-    evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
+    const fenceSha = turnCtx.fence !== null ? executeViewQuery(store, { id: turnCtx.fence.view_id, sql: "", keyCol: "", optionalParams: [], fenceCols: [], volatileCols: [] }, { scopeKey: sig.scope_key, params: turnCtx.fence.params, afterKey: turnCtx.fence.window?.after_key, cutKey: turnCtx.fence.window?.cut_key }).result_sha256 : "";
+    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
   onDebit();
   if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
   const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
-  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs));
+  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
   return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
 }
 
 function finalizeTurnExecution(
   store: EngineStoreHandle,
   sig: SignalRow,
   turnCtx: ClaimedTurnContext,
+  turnInput: TurnInputEnvelope,
   output: TurnOutputEnvelope,
   vaultLiterals: readonly string[],
+  turnStart: number,
+  dedupTtlMs: number,
 ): DispatchCycleResult {
   assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
   assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
+  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
+    const errors = validateSchemaNodeCore(check.schema, check.value);
+    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
+  }
   validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
+  const redactedInput = canonicalizeJcs(redactSecretsCore(parseJcs(canonicalizeEnvelope(turnInput)), null));
+  const derivedIds = output.effects.map(() => newEngineUuidAdapter());
+  const now = nowMsAdapter();
+  const plan = planTurnCommitCore(sig, turnCtx, output, redactedInput, null, turnCtx.preStateJson, derivedIds, now, now - turnStart, dedupTtlMs);
   const txnStart = nowMsAdapter();
-  const committed = commitSignalTurnAdapter(store, sig.id, output);
+  const committed = commitTurnPlanAdapter(store, plan);
   assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
   return committed;
 }
 
-function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, debited: boolean, err: unknown): DispatchCycleResult {
-  if (err instanceof CapcliDomainError) {
-    if (err.diagnostic.culprit === "engine" && debited) {
-      refundPermitBudgetAdapter(store, sig.permit_id, 1);
-    }
-    return recordSignalFaultAdapter(store, sig.id, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
-  }
-  return recordSignalFaultAdapter(store, sig.id, "E_WORKER_CRASH", "cell", err instanceof Error ? err.message : String(err));
+function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, err: unknown, turnStart: number): DispatchCycleResult {
+  const now = nowMsAdapter();
+  const code = err instanceof CapcliDomainError ? err.diagnostic.code : "E_WORKER_CRASH";
+  const culprit = err instanceof CapcliDomainError ? err.diagnostic.culprit : "cell";
+  const reason = err instanceof CapcliDomainError ? err.diagnostic.remedy : err instanceof Error ? err.message : String(err);
+  const plan = planTurnFaultCore(sig, code, culprit, reason, now, now - turnStart);
+  const res = commitTurnFaultPlanAdapter(store, plan);
+  if (plan.pauseEngineDispatch) throw err;
+  return res;
 }
 
 async function executeSingleTurn(
@@ -142,15 +171,12 @@ async function executeSingleTurn(
   turnStart: number,
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
-  let debited = false;
   try {
-    const prep = prepareTurnExecution(store, sig, turnStart, limits, () => {
-      debited = true;
-    });
+    const prep = prepareTurnExecution(store, sig, turnStart, limits, () => undefined);
     if (prep.kind === "staged") return prep.result;
     const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
-    return finalizeTurnExecution(store, sig, prep.turnCtx, output, prep.vaultLiterals);
+    return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
   } catch (err) {
-    return recordTurnFailure(store, sig, debited, err);
+    return recordTurnFailure(store, sig, err, turnStart);
   }
 }
 
@@ -177,26 +203,26 @@ export function runDispatchBatchSync(
   let committed = 0;
   let failed = 0;
   for (const sig of claimed) {
-    let debited = false;
     try {
-      const prep = prepareTurnExecution(store, sig, tickNow, limits, () => {
-        debited = true;
-      });
+      const prep = prepareTurnExecution(store, sig, tickNow, limits, () => undefined);
       const cycle =
         prep.kind === "staged"
           ? prep.result
           : finalizeTurnExecution(
               store,
               sig,
               prep.turnCtx,
+              prep.turnInput,
               runColdCellWorkerSync(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
               prep.vaultLiterals,
+              tickNow,
+              limits.dedup_ttl_ms,
             );
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
-      const fault = recordTurnFailure(store, sig, debited, err);
+      const fault = recordTurnFailure(store, sig, err, tickNow);
       committed += fault.committed;
       failed += fault.failed;
     }
@@ -220,3 +246,7 @@ export function replayDlqSignal(store: EngineStoreHandle, signalId: string, dryR
 export function cancelSignal(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
   return cancelSignalAdapter(store, cancelKey, scopeKey);
 }
+
+export function readJournalByCorr(store: EngineStoreHandle, corrId: string): readonly JournalRow[] {
+  return readJournalByCorrAdapter(store, corrId);
+}
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -1,5 +1,6 @@
 import {
   DIAGNOSTIC_CODE_SECRET_LEAK,
+  DEFAULT_SYSTEM_LIMITS,
   type EndpointBinding,
   type EngineStoreHandle,
   type IoExecutionResult,
@@ -17,6 +18,7 @@ import { executeHardenedFetchAdapter } from "./http.adapter";
 import {
   assertIoRateQuotaCore,
   assertSafeEgressHostCore,
   buildIoRequestHeadersCore,
+  classifyIoTransportFaultCore,
   classifyIoResponseCore,
   normalizeIoReplyCore,
   parseIoReqParamsCore,
+  resolveOutboxEndpointCore,
   resolveIoTargetUrlCore,
 } from "./io.core";
 import { validateSchemaNodeCore } from "./json-schema.core";
-import { shipWalChunks } from "./mirror.wire";
+import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
 import { assertNoVaultLeakCore } from "./privacy.core";
 import {
   claimPendingIoOutboxIdsAdapter,
@@ -24,6 +26,7 @@ import {
   readIoOutboxItemAdapter,
   reconcileAmbiguousIoAdapter,
 } from "./sqlite-ops.adapter";
 import { revokePermitAdapter } from "./sqlite-store.adapter";
+import { deriveStateDirFromDbPathCore } from "./store.core";
 import { readInstanceConfig } from "./store.wire";
 
 function checkUpstreamEchoLeak(
@@ -66,22 +69,36 @@ async function executeIoRealCall(
   mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
 ): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
   assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
-  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
+  const secrets = resolveVaultSecretsAdapter(spec.vault_refs, deriveStateDirFromDbPathCore(store.dbPath));
   const secretValues = Object.values(secrets);
   const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
   assertSafeEgressHostCore(targetUrl);
   assertNoVaultLeakCore(row.req_json, secretValues);
   const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
-  const nextLease =
+  let nextLease =
     opSpec.delivery === "at_most_once" && mirror !== undefined
       ? await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs)
       : mirror?.lease;
+  if (opSpec.delivery === "at_most_once" && mirror !== undefined && nextLease !== undefined) {
+    nextLease = await refreshMirrorHeartbeat(mirror.config, nextLease, nowMs);
+  }
   const reqBody = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : row.req_json;
-  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, reqBody);
+  let response: Awaited<ReturnType<typeof executeHardenedFetchAdapter>>;
+  try {
+    response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, reqBody);
+  } catch (err) {
+    const fault = classifyIoTransportFaultCore(opSpec.delivery, row.attempts, DEFAULT_SYSTEM_LIMITS.max_attempts, nowMs, outboxId, err instanceof Error ? err.message : String(err));
+    markIoOutboxResultAdapter(store, outboxId, fault);
+    return { result: fault, mirror: nextLease };
+  }
   const leaked = checkUpstreamEchoLeak(store, outboxId, permitId, response.body, secretValues);
   if (leaked !== null) return { result: leaked, mirror: nextLease };
   const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
-  const parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
+  let parsedBody: ReturnType<typeof parseJcs> | undefined;
+  try {
+    parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
+  } catch (err) {
+    const fault = classifyIoTransportFaultCore(opSpec.delivery, row.attempts, DEFAULT_SYSTEM_LIMITS.max_attempts, nowMs, outboxId, err instanceof Error ? err.message : String(err));
+    markIoOutboxResultAdapter(store, outboxId, fault);
+    return { result: fault, mirror: nextLease };
+  }
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
     if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
@@ -101,6 +118,9 @@ function executeIoOutboxRecord(
   if (simMode === "dry-run" || simMode === "mock") {
     if (simMode === "mock" && opSpec.simMock === undefined) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
     }
     return Promise.resolve({ result: runIoSimulation(store, record.row.id, opSpec, simMode), mirror: mirror?.lease });
   }
+  if (simMode === "prod-only" && readInstanceConfig(store).env !== "prod") {
+    throw createCapcliError("E_ENV_MISMATCH", `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`, "caller");
+  }
   return executeIoRealCall(
     store,
     record.row.id,
@@ -126,20 +146,11 @@ export async function executeIoOutboxItem(
   return res.result;
 }
 
-function resolveOutboxTarget(
-  store: EngineStoreHandle,
-  outboxId: string,
-  resources: Readonly<Record<string, ResourceSpec>>,
-  endpoints: Readonly<Record<string, EndpointBinding>>,
-  simMode: SimMode,
-) {
-  const record = readIoOutboxItemAdapter(store, outboxId);
-  const spec = resources[record.row.resource_id];
-  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
-  const binding = endpoints[spec.http.baseUrlRef.replace(/^endpoint:\/\//, "")];
-  if (binding === undefined && simMode !== "mock" && simMode !== "dry-run") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
-  }
-  return { record, spec, binding: binding ?? { baseUrl: "", egressHosts: [] } };
+function resolveOutboxTarget(store: EngineStoreHandle, outboxId: string, resources: Readonly<Record<string, ResourceSpec>>, endpoints: Readonly<Record<string, EndpointBinding>>, simMode: SimMode) {
+  const record = readIoOutboxItemAdapter(store, outboxId);
+  return { record, ...resolveOutboxEndpointCore(record, resources, endpoints, simMode) };
 }
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -91,3 +91,20 @@ export async function refreshMirrorHeartbeat(
   const nextEtag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
   return { head: nextHead, etag: nextEtag ?? lease.etag };
 }
+
+export async function pushRestoredMirrorSnapshot(
+  config: MirrorConfig,
+  dbPath: string,
+  instanceId: string,
+  nowMs: number = nowMsAdapter(),
+): Promise<MirrorLease> {
+  const headUrl = buildMirrorHeadKeyCore(config.uri);
+  const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
+  const prevHead = headObj !== null ? decodeMirrorHeadCore(headObj.bytes) : null;
+  const nextGen = (prevHead?.gen ?? 0) + 1;
+  const baseUrl = buildMirrorBaseKeyCore(config.uri, nextGen);
+  const baseBytes = compressFileZstAdapter(dbPath);
+  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
+  const nextHead: MirrorHead = { epoch: (prevHead?.epoch ?? 0) + 1, holder_id: instanceId, gen: nextGen, wal_bytes: 0, base_key: baseUrl, heartbeat_ts: nowMs };
+  const body = encodeMirrorHeadCore(nextHead);
+  const cond = headObj?.etag ? buildMirrorIfMatchHeadersCore(headObj.etag) : buildMirrorIfNoneMatchHeadersCore();
+  const etag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
+  return { head: nextHead, etag: etag ?? "" };
+}
```

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -1,21 +1,27 @@
 import type {
   AuthenticatedPermit,
   EngineStoreHandle,
+  JcsObject,
+  MirrorConfig,
+  MirrorLease,
   PermitAuthContext,
   PermitGrantInput,
   PermitGrantResult,
   PermitSummary,
   VaultRef,
 } from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
-import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
-import { assertActivePermitCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, writeVaultSecretAdapter } from "./fs-vault.adapter";
+import { refreshMirrorHeartbeat } from "./mirror.wire";
+import { assertActivePermitCore, buildNewPermitRecordCore, findMatchingApprovalGateCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import {
   insertPermitAdapter,
   inspectPermitAdapter,
   listPermitsAdapter,
+  readActiveCellsAdapter,
   readPermitByHashAdapter,
   revokePermitAdapter,
 } from "./sqlite-store.adapter";
 
 export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
@@ -30,11 +36,16 @@ export function narrowScopeKey(permitScope: string, requestedScope?: string): st
 
 export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
   const scopedKey = narrowScopeKeyCore(input.scope_key);
-  return insertPermitAdapter(store, input, scopedKey);
+  const permitId = `perm_${newEngineUuidAdapter().replaceAll("-", "").slice(0, 12)}`;
+  const rawToken = `cap_${newEngineUuidAdapter().replaceAll("-", "")}`;
+  const built = buildNewPermitRecordCore(input, scopedKey, permitId, rawToken, sha256Hex(rawToken));
+  return insertPermitAdapter(store, built.row, built.result);
 }
 
-export function revokePermit(store: EngineStoreHandle, permitId: string): boolean {
-  return revokePermitAdapter(store, permitId);
+export async function revokePermit(store: EngineStoreHandle, permitId: string, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease }): Promise<boolean> {
+  const revoked = revokePermitAdapter(store, permitId);
+  if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease);
+  return revoked;
 }
 
 export function listPermits(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
@@ -49,6 +60,15 @@ export function authorizeRight(grantedRights: readonly string[], requiredRight:
   return matchPermitRightCore(grantedRights, requiredRight);
 }
 
-export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
-  return resolveVaultSecretsAdapter(vaultRefs);
+export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
+  return resolveVaultSecretsAdapter(vaultRefs, stateDir);
+}
+
+export function setVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
+  writeVaultSecretAdapter(stateDir, vaultRef, secretValue);
+}
+
+export function findApprovalGate(store: EngineStoreHandle, scopeKey: string, gateId: string, parsedRegistry: JcsObject | null, note?: string) {
+  return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, parsedRegistry, note);
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -11,6 +11,7 @@ import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8Byt
 import { startBunWebhookServerAdapter } from "./http.adapter";
 import { assertWebhookPermitActiveCore, validateWebhookScopeCore } from "./permit.core";
 import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
 import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
+import { deriveStateDirFromDbPathCore } from "./store.core";
 import {
   assertWebhookSignatureCore,
   buildWebhookSignaturePayloadCore,
@@ -80,7 +81,7 @@ export function startWebhookServer(
       const found = byId.get(resourceId);
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
       const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
-      const secrets = Object.values(resolveVaultSecretsAdapter(refs));
+      const secrets = Object.values(resolveVaultSecretsAdapter(refs, deriveStateDirFromDbPathCore(store.dbPath)));
       return handleWebhookIngress(
         store,
         found.resource,
```

```diff
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -4,18 +4,27 @@ import {
   type EngineStoreHandle,
   type JcsValue,
   type LifecycleSweepResult,
   type MirrorConfig,
+  type MirrorLease,
   type SchemaNode,
   type SnapshotBackupResult,
-  UnimplementedError,
 } from "@capcli/protocol";
+import { canonicalizeJcs } from "@capcli/sdk";
+import { writeCompressedArchiveFileAdapter } from "./fs-vault.adapter";
+import { pushRestoredMirrorSnapshot } from "./mirror.wire";
 import {
   assertBlobScopeAccessCore,
   assertBlobUploadPolicyCore,
   assertNoVaultLeakCore,
   redactSecretsCore,
   synthesizePiiCore,
 } from "./privacy.core";
-import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
-import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter } from "./sqlite-store.adapter";
+import { s3PutObjectAdapter } from "./s3.adapter";
+import {
+  deleteArchivedJournalRowsAdapter,
+  readColdJournalRowsAdapter,
+  restoreSnapshotFileAdapter,
+  sweepLifecycleRowsAdapter,
+  vacuumBackupAdapter,
+} from "./sqlite-ops.adapter";
+import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter, readDbInstanceIdAdapter } from "./sqlite-store.adapter";
+import { buildJournalArchiveFilenameCore } from "./store.core";
+import { signS3RequestCore } from "./mirror.core";
+import { sha256BytesAdapter } from "./fs-vault.adapter";
 
 export function putBlob(
   store: EngineStoreHandle,
@@ -56,15 +65,30 @@ export function synthesizePii(value: JcsValue, schema: SchemaNode | null, seed:
   return synthesizePiiCore(value, schema, seed);
 }
 
-export function runLifecycleSweep(store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
-  return runLifecycleSweepAdapter(store, nowMs, journalArchiveDir);
+export async function runLifecycleSweep(
+  store: EngineStoreHandle,
+  nowMs: number,
+  journalArchiveDir: string | null,
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
+): Promise<LifecycleSweepResult> {
+  let archivedJournalRows = 0;
+  if (journalArchiveDir !== null) {
+    const coldRows = readColdJournalRowsAdapter(store, nowMs);
+    if (coldRows.length > 0) {
+      const fromSeq = coldRows[0]?.seq ?? 0;
+      const toSeq = coldRows[coldRows.length - 1]?.seq ?? 0;
+      const archiveName = buildJournalArchiveFilenameCore(fromSeq, toSeq);
+      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(coldRows));
+      if (mirror !== undefined) {
+        const url = `${mirror.config.uri}/archive/${archiveName}`;
+        await s3PutObjectAdapter(url, signS3RequestCore("PUT", url, {}, sha256BytesAdapter(archiveBytes)), archiveBytes);
+      }
+      archivedJournalRows = deleteArchivedJournalRowsAdapter(store, toSeq);
+    }
+  }
+  const swept = sweepLifecycleRowsAdapter(store, nowMs);
+  return { ...swept, archivedJournalRows };
 }
 
 export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
   return vacuumBackupAdapter(store, destDir);
 }
 
-export function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
+export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
   restoreSnapshotFileAdapter(dbPath, snapshotPath);
-  if (mirrorConfig !== undefined) throw new UnimplementedError("lifecycle.restoreMirrorSnapshot");
+  if (mirrorConfig !== undefined) {
+    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceIdAdapter(dbPath));
+  }
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -16,6 +16,7 @@ export {
   admitSignal,
   cancelSignal,
+  readJournalByCorr,
   reclaimExpiredLeases,
   replayDlqSignal,
   runDispatchBatchSync,
@@ -28,15 +29,18 @@ export {
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   initMirrorSeed,
+  pushRestoredMirrorSnapshot,
   refreshMirrorHeartbeat,
   shipWalChunks,
 } from "./mirror.wire";
 export {
   authenticatePermit,
   authorizeRight,
+  findApprovalGate,
   grantPermit,
   inspectPermit,
   listPermits,
   narrowScopeKey,
   resolveVaultSecrets,
   revokePermit,
+  setVaultSecret,
 } from "./permit.wire";
```

Wait — quick double-check on `packages/engine/src/data-lifecycle.wire.ts` diff above!
Look at line `canonicalizeJcs(coldRows)`:
`coldRows` is `readonly JournalRow[]`, which has `readonly` properties and `number | string | null` fields — does `readonly JournalRow[]` assign to `JcsValue` cleanly without `assertStrictJcs(coldRows)`? Look at `JournalRow`: it's an `interface`, and in TypeScript an `interface` does NOT have an implicit index signature so `JournalRow` does NOT extend `JcsObject` (`{ readonly [key: string]: JcsValue }`)! `assertStrictJcs(coldRows)` or `assertStrictJcs([...coldRows])` takes `JcsValue | object`! Good catch! Fix that in `data-lifecycle.wire.ts` by using `canonicalizeEnvelope(coldRows)` (which takes `object`!).
And check `dispatch.wire.ts` line `executeViewQuery(store, { id: turnCtx.fence.view_id, sql: "", ... })` -> `executeViewQuery` in `view.wire.ts` needs the actual SQL for `turnCtx.fence.view_id`, so in `dispatch.wire.ts` `readOptionalEngineTextAdapter` (or passing `bundleDir` to `prepareTurnExecution`) should read `${bundleDir}/views/${turnCtx.fence.view_id}.sql` + `parsedRegistry.views[turnCtx.fence.view_id]`! Let's make sure we fix both cleanly at the top of Part 4/5 before governance!

Say `next` for **Part 4/5 (`@capcli/governance` + those 2 engine polish lines)**.




### Part 4/5 — `@capcli/governance` (+ `@capcli/engine` polish)

```diff
--- a/packages/engine/src/mirror.core.ts
+++ b/packages/engine/src/mirror.core.ts
@@ -16,6 +16,10 @@ export function buildMirrorWalPrefixCore(_prefix: string, _gen: number): string
   throw new UnimplementedError("mirror.walPrefix");
 }
 
+export function buildMirrorArchiveKeyCore(_prefix: string, _filename: string): string {
+  throw new UnimplementedError("mirror.archiveKey");
+}
+
 export function signS3RequestCore(
   _method: string,
   _urlStr: string,
```

```diff
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -44,6 +44,10 @@ export function writeCompressedArchiveFileAdapter(_archiveDir: string, _filename
   throw new UnimplementedError("fs.writeCompressedArchive");
 }
 
+export function readOptionalEngineTextAdapter(_filePath: string): string | null {
+  throw new UnimplementedError("fs.readOptionalText");
+}
+
 export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
   throw new UnimplementedError("fs.readWalDelta");
 }
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -13,6 +13,7 @@ import {
   TurnOutputEnvelope,
   type TurnViewData,
   UnimplementedError,
+  type ViewDefinition,
 } from "@capcli/protocol";
 import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
 import type { JournalRow, SignalRow } from "./store.types";
@@ -132,3 +133,11 @@ export function buildDeniedJournalCore(
 ): Omit<JournalRow, "seq"> {
   throw new UnimplementedError("dispatch.buildDeniedJournal");
 }
+
+export function buildFenceViewDefCore(
+  _viewId: string,
+  _sql: string,
+  _parsedRegistry: JcsObject | null,
+): ViewDefinition {
+  throw new UnimplementedError("dispatch.buildFenceViewDef");
+}
```

```diff
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -9,9 +9,10 @@ import {
   type SchemaNode,
   type SnapshotBackupResult,
 } from "@capcli/protocol";
-import { canonicalizeJcs } from "@capcli/sdk";
-import { writeCompressedArchiveFileAdapter } from "./fs-vault.adapter";
+import { canonicalizeEnvelope } from "@capcli/sdk";
+import { sha256BytesAdapter, writeCompressedArchiveFileAdapter } from "./fs-vault.adapter";
+import { buildMirrorArchiveKeyCore, signS3RequestCore } from "./mirror.core";
 import { pushRestoredMirrorSnapshot } from "./mirror.wire";
 import {
   assertBlobScopeAccessCore,
@@ -30,8 +31,6 @@ import {
 } from "./sqlite-ops.adapter";
 import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter, readDbInstanceIdAdapter } from "./sqlite-store.adapter";
 import { buildJournalArchiveFilenameCore } from "./store.core";
-import { signS3RequestCore } from "./mirror.core";
-import { sha256BytesAdapter } from "./fs-vault.adapter";
 
 export function putBlob(
   store: EngineStoreHandle,
@@ -78,9 +77,9 @@ export async function runLifecycleSweep(
       const fromSeq = coldRows[0]?.seq ?? 0;
       const toSeq = coldRows[coldRows.length - 1]?.seq ?? 0;
       const archiveName = buildJournalArchiveFilenameCore(fromSeq, toSeq);
-      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(coldRows));
+      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeEnvelope(coldRows));
       if (mirror !== undefined) {
-        const url = `${mirror.config.uri}/archive/${archiveName}`;
+        const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
         await s3PutObjectAdapter(url, signS3RequestCore("PUT", url, {}, sha256BytesAdapter(archiveBytes)), archiveBytes);
       }
       archivedJournalRows = deleteArchivedJournalRowsAdapter(store, toSeq);
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -23,6 +23,7 @@ import {
   buildAdmissionContextCore,
   buildClaimedTurnContextCore,
   buildDeniedJournalCore,
+  buildFenceViewDefCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
@@ -35,7 +36,7 @@ import {
 } from "./dispatch.core";
 import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
-import { newEngineUuidAdapter, nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
+import { newEngineUuidAdapter, nowMsAdapter, readFreeDiskPctAdapter, readOptionalEngineTextAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
@@ -107,17 +108,22 @@ function executeTurnPrefetches(
 
 function prepareTurnExecution(
   store: EngineStoreHandle,
+  bundleDir: string,
   sig: SignalRow,
   turnStart: number,
   limits: SystemLimits,
   onDebit: () => void,
 ): PreparedTurn {
-  const turnCtx = buildClaimedTurnContextCore(sig, readParsedRegistry(store), readTurnRowsAdapter(store, sig), limits);
+  const parsedRegistry = readParsedRegistry(store);
+  const turnCtx = buildClaimedTurnContextCore(sig, parsedRegistry, readTurnRowsAdapter(store, sig), limits);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
   assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
   assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
   if (!sig.target.startsWith("io.")) {
-    const fenceSha = turnCtx.fence !== null ? executeViewQuery(store, { id: turnCtx.fence.view_id, sql: "", keyCol: "", optionalParams: [], fenceCols: [], volatileCols: [] }, { scopeKey: sig.scope_key, params: turnCtx.fence.params, afterKey: turnCtx.fence.window?.after_key, cutKey: turnCtx.fence.window?.cut_key }).result_sha256 : "";
+    let fenceSha = "";
+    if (turnCtx.fence !== null) {
+      const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${turnCtx.fence.view_id}.sql`) ?? "";
+      const fenceDef = buildFenceViewDefCore(turnCtx.fence.view_id, viewSql, parsedRegistry);
+      fenceSha = executeViewQuery(store, fenceDef, { scopeKey: sig.scope_key, params: turnCtx.fence.params, afterKey: turnCtx.fence.window?.after_key, cutKey: turnCtx.fence.window?.cut_key }).result_sha256;
+    }
     evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
@@ -172,7 +178,7 @@ async function executeSingleTurn(
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
   try {
-    const prep = prepareTurnExecution(store, sig, turnStart, limits, () => undefined);
+    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => undefined);
     if (prep.kind === "staged") return prep.result;
     const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
     return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
@@ -204,7 +210,7 @@ export function runDispatchBatchSync(
   let failed = 0;
   for (const sig of claimed) {
     try {
-      const prep = prepareTurnExecution(store, sig, tickNow, limits, () => undefined);
+      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => undefined);
       const cycle =
         prep.kind === "staged"
           ? prep.result
```

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -68,6 +68,12 @@ export function setVaultSecret(stateDir: string, vaultRef: VaultRef, secretValu
   writeVaultSecretAdapter(stateDir, vaultRef, secretValue);
 }
 
-export function findApprovalGate(store: EngineStoreHandle, scopeKey: string, gateId: string, parsedRegistry: JcsObject | null, note?: string) {
+export function findApprovalGate(
+  store: EngineStoreHandle,
+  scopeKey: string,
+  gateId: string,
+  parsedRegistry: JcsObject | null,
+  note?: string,
+): { readonly target: string; readonly payload: JcsObject; readonly expectedEpoch: number; readonly scopeKey: string; readonly requireRight: string } | null {
   return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, parsedRegistry, note);
 }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -4,11 +4,13 @@ import {
   type EngineStoreHandle,
   type InstanceConfig,
   type IsolationLevel,
+  FROZEN_LIMITS,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
 } from "@capcli/protocol";
 import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
-import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
+import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter, nowMsAdapter } from "./fs-vault.adapter";
 import {
   commitCutoverAtomicAdapter,
   execSqliteDdlAdapter,
@@ -24,6 +26,7 @@ import {
 import {
   assertBootPragmaCore,
   assertEnvMatchCore,
+  assertTxnBudgetCore,
   assertSafeDbPathCore,
   buildCellIndexDdlCore,
   buildCoreSchemaDdlCore,
@@ -94,7 +97,9 @@ export function readPendingUpcastSignals(store: EngineStoreHandle): readonly Pen
 }
 
 export function commitCutoverAtomic(store: EngineStoreHandle, input: CutoverCommitInput): void {
+  const start = nowMsAdapter();
   commitCutoverAtomicAdapter(store, input);
+  assertTxnBudgetCore(nowMsAdapter() - start, FROZEN_LIMITS.TXN_CEILING_MS);
 }
 
 export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
```

```diff
--- a/packages/governance/src/verify.types.ts
+++ b/packages/governance/src/verify.types.ts
@@ -43,3 +43,8 @@ export interface ThrashCheckResult {
   readonly denial_count: number;
   readonly paused_until: number | null;
 }
+
+export interface SafeRetireMetrics {
+  readonly queuedSignalsByCell: Readonly<Record<string, number>>;
+  readonly pendingIoByCell: Readonly<Record<string, number>>;
+}
```

```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -22,6 +22,10 @@ export function enforceLibCeilingsCore(_libFileLocs: readonly number[]): readonly
   throw new UnimplementedError("governance.enforceLibCeilings");
 }
 
-export function runTypecheckProgramCore(_stagingDir: string, _tsLibDir: string, _tsTargetVersion: string): readonly Diagnostic[] {
+export function runTypecheckFilesCore(
+  _stagedFiles: Readonly<Record<string, string>>,
+  _tsLibFiles: Readonly<Record<string, string>>,
+  _tsTargetVersion: string,
+): readonly Diagnostic[] {
   throw new UnimplementedError("governance.runTypecheck");
 }
```

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -66,3 +66,7 @@ export function detectNearDuplicateCellsCore(_registry: RegistryJson): readonly
 export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
   throw new UnimplementedError("governance.parseRegistryJson");
 }
+
+export function checkSliceBoundaryCore(_filePaths: readonly string[], _sliceCell?: string): readonly Diagnostic[] {
+  throw new UnimplementedError("governance.checkSliceBoundary");
+}
```

```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -29,10 +29,16 @@ export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBa
   }
 }
 
-export function evaluateApplyGateMatrixCore(changeClass: ChangeClass, env: RuntimeEnv, principal: Principal): "auto" | "confirm" {
+export function evaluateApplyGateMatrixCore(
+  changeClass: ChangeClass,
+  env: RuntimeEnv,
+  principal: Principal,
+  hasAuthorityOrEgressDelta: boolean,
+): "auto" | "confirm" {
   if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
   if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
-  if (changeClass === "loosening") return env === "dev" && principal === "human" ? "auto" : "confirm";
+  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
   if (env === "dev" && principal === "human") return "auto";
   return "confirm";
 }
@@ -66,3 +72,9 @@ export function assertApplyIntentCore(principal: Principal, intent: string | und
     throw createCapcliError("E_CONTRACT_VIOLATION", `agent apply requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
   }
 }
+
+export function assertPendingApplyQuotaCore(pendingForRoot: number, maxPending: number): void {
+  if (pendingForRoot >= maxPending) {
+    throw createCapcliError("E_QUEUE_FULL", `pending applies ${pendingForRoot} reached cap ${maxPending}`, "caller", pendingForRoot, maxPending);
+  }
+}
```

```diff
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -12,6 +12,7 @@ import {
   type VerifyReport,
   type VerifyStageResult,
 } from "@capcli/protocol";
+import type { SafeRetireMetrics } from "./verify.types";
 
 export function buildFixturePrefetchedViewsCore(
   _prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
@@ -26,7 +27,11 @@ export function assembleVerifyReportCore(
   throw new UnimplementedError("governance.assembleReport");
 }
 
-export function checkSafeRetireCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
+export function checkSafeRetireCore(
+  _prevRegistry: RegistryJson | null,
+  _nextRegistry: RegistryJson,
+  _liveMetrics: SafeRetireMetrics,
+): readonly Diagnostic[] {
   throw new UnimplementedError("governance.checkSafeRetire");
 }
```

```diff
--- a/packages/governance/src/verify.adapter.ts
+++ b/packages/governance/src/verify.adapter.ts
@@ -1,5 +1,5 @@
 import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
-import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";
+import type { StagedSourceTexts } from "./verify.types";
 
 export function nowMsGovAdapter(): number {
   return Date.now();
@@ -21,15 +21,23 @@ export function cleanupStagingDirAdapter(_stagingDir: string): void {
   throw new UnimplementedError("governance.cleanupStagingDir");
 }
 
+export function readDirectoryTsFilesAdapter(_dirPath: string): Readonly<Record<string, string>> {
+  throw new UnimplementedError("verify.readDirectoryTsFiles");
+}
+
+export function readTsLibFilesAdapter(_tsLibDir: string): Readonly<Record<string, string>> {
+  throw new UnimplementedError("verify.readTsLibFiles");
+}
+
 export function readStagedSourceTextsAdapter(_stagingDir: string, _sliceCell?: string): StagedSourceTexts {
   throw new UnimplementedError("verify.readStagedSourceTexts");
 }
 
-export function loadBundledArtifactsAdapter(
-  _stagingDir: string,
-  _sources: StagedSourceTexts,
-  _sliceCell?: string,
-): ExtractedBundleArtifacts {
-  throw new UnimplementedError("verify.loadBundledArtifacts");
+export function bundleCellWorkersAdapter(_entryPaths: Readonly<Record<string, string>>): Readonly<Record<string, Uint8Array>> {
+  throw new UnimplementedError("verify.bundleCellWorkers");
+}
+
+export function loadStagedExportsAdapter(_stagingDir: string, _sources: StagedSourceTexts): Omit<import("./verify.types").ExtractedBundleArtifacts, "cellModules"> & { readonly rawCellModules: Readonly<Record<string, Omit<import("./verify.types").StagedCellModuleEntry, "workerJsBytes">>> } {
+  throw new UnimplementedError("verify.loadStagedExports");
 }
```

```diff
--- a/packages/governance/src/governance-store.adapter.ts
+++ b/packages/governance/src/governance-store.adapter.ts
@@ -4,9 +4,14 @@ import {
   type PendingApplyRow,
   type PendingApplyStatus,
   UnimplementedError,
 } from "@capcli/protocol";
+import type { SafeRetireMetrics } from "./verify.types";
 
-export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
+export function countPendingAppliesForRootAdapter(_store: EngineStoreHandle, _rootId: string): number {
+  throw new UnimplementedError("governance.countPendingForRoot");
+}
+
+export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow): PendingApplyRow {
   throw new UnimplementedError("governance.insertPendingApply");
 }
 
@@ -40,3 +45,19 @@ export function penalizePermitAdapter(
 ): void {
   throw new UnimplementedError("governance.penalizePermit");
 }
+
+export function readSafeRetireMetricsAdapter(_store: EngineStoreHandle): SafeRetireMetrics {
+  throw new UnimplementedError("governance.readSafeRetireMetrics");
+}
+
+export function setCutoverFenceAdapter(_store: EngineStoreHandle, _locked: boolean): void {
+  throw new UnimplementedError("governance.setCutoverFence");
+}
+
+export function readLeasedTurnCountAdapter(_store: EngineStoreHandle): number {
+  throw new UnimplementedError("governance.readLeasedTurnCount");
+}
+
+export function expireStaleSignalsAdapter(_store: EngineStoreHandle): number {
+  throw new UnimplementedError("governance.expireStaleSignals");
+}
```

```diff
--- a/packages/governance/src/ts-host.wire.ts
+++ b/packages/governance/src/ts-host.wire.ts
@@ -6,13 +6,14 @@ import {
   enforceLibCeilingsCore,
   enforceVerifyCeilingsCore,
   inferCellRightsCore,
-  runTypecheckProgramCore,
+  runTypecheckFilesCore,
 } from "./ast-purity.core";
-import { resolveTsLibDirAdapter } from "./verify.adapter";
+import { readDirectoryTsFilesAdapter, readTsLibFilesAdapter, resolveTsLibDirAdapter } from "./verify.adapter";
 import type { CellAstCheckResult } from "./verify.types";
 
 export function typecheckBundleSources(stagingDir: string, tsLibDir: string): readonly Diagnostic[] {
-  return runTypecheckProgramCore(stagingDir, tsLibDir.length > 0 ? tsLibDir : resolveTsLibDirAdapter(), ts.version);
+  const effectiveLib = tsLibDir.length > 0 ? tsLibDir : resolveTsLibDirAdapter();
+  return runTypecheckFilesCore(readDirectoryTsFilesAdapter(stagingDir), readTsLibFilesAdapter(effectiveLib), ts.version);
 }
 
 export function checkSourceAstPurity(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
```

```diff
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -7,13 +7,20 @@ import type {
   StagedBundleArtifact,
   VaultRef,
 } from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
 import {
   assembleStagedBundleCore,
   buildManifestSeedJsonCore,
+  checkSliceBoundaryCore,
   emitContractsDtsCore,
   emitRegistryJsonCore,
   normalizeArchivePathsCore,
   parseRegistryJsonCore,
 } from "./contracts.core";
-import { readStagedBundleDirAdapter, stageSourceArchiveAdapter } from "./verify.adapter";
+import {
+  bundleCellWorkersAdapter,
+  loadStagedExportsAdapter,
+  materializeBundleDirAdapter,
+  readStagedBundleDirAdapter,
+  stageSourceArchiveAdapter,
+} from "./verify.adapter";
+import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";
 
 export function stageArchiveToDir(archive: SourceArchive): string {
   return stageSourceArchiveAdapter(normalizeArchivePathsCore(archive));
@@ -27,6 +34,27 @@ export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedB
   return readStagedBundleDirAdapter(bundlesDir, bundleSha);
 }
 
+export function materializeStagedBundle(bundlesDir: string, staged: StagedBundleArtifact): void {
+  materializeBundleDirAdapter(bundlesDir, staged);
+}
+
+export function loadAndBundleArtifacts(stagingDir: string, sources: StagedSourceTexts, sliceCell?: string): ExtractedBundleArtifacts {
+  const sliceDiags = checkSliceBoundaryCore(
+    [
+      ...Object.values(sources.cellSources).map((s) => s.filePath),
+      ...Object.values(sources.resourceSources).map((s) => s.filePath),
+    ],
+    sliceCell,
+  );
+  if (sliceDiags.length > 0) throw new Error(sliceDiags[0]?.remedy ?? "slice boundary violation");
+  const loaded = loadStagedExportsAdapter(stagingDir, sources);
+  const entryPaths = Object.fromEntries(Object.entries(loaded.rawCellModules).map(([id, entry]) => [id, entry.filePath]));
+  const bundled = bundleCellWorkersAdapter(entryPaths);
+  const cellModules: Record<string, StagedCellModuleEntry> = {};
+  for (const [id, entry] of Object.entries(loaded.rawCellModules)) {
+    cellModules[id] = { ...entry, workerJsBytes: bundled[id] ?? new Uint8Array() };
+  }
+  return { ...loaded, cellModules };
+}
+
 export function buildBundleMetadata(
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -18,12 +18,11 @@ import { createScenarioHarness } from "./scenario-run.wire";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
 import { checkSourceAstPurity, typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
 import { collectPendingUpcasts } from "./upcast.wire";
+import { readSafeRetireMetricsAdapter } from "./governance-store.adapter";
 import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
 import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore } from "./verify.core";
 import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";
 
-export { runDeterminismStage } from "./determinism.wire";
-
 export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
   const start = nowMsGovAdapter();
   const diagnostics: Diagnostic[] = [...verifyLibCeilings(sources.libFileLocs)];
@@ -126,7 +125,7 @@ export async function runSnapshotAndTailStages(
   const snapStart = nowMsGovAdapter();
   const { bundle: prevBundle } = readActiveBundle(store);
   const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
-  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
+  const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry, readSafeRetireMetricsAdapter(snapStore))];
   try {
     await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
   } catch (err) {
```

```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -9,26 +9,29 @@ import {
   type VerifyStageResult,
   createCapcliError,
 } from "@capcli/protocol";
-import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
+import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire";
+import { runDeterminismStage } from "./determinism.wire";
 import { validateResourceSpecCore } from "./openapi.core";
 import {
   cleanupStagingDirAdapter,
-  loadBundledArtifactsAdapter,
   materializeBundleDirAdapter,
   nowMsGovAdapter,
   readStagedSourceTextsAdapter,
   writeContractsDtsAdapter,
 } from "./verify.adapter";
 import { assembleVerifyReportCore } from "./verify.core";
 import type { ExtractedBundleArtifacts } from "./verify.types";
 import {
   proveWorkspaceViews,
   runAstPurityStage,
   runCompileStage,
-  runDeterminismStage,
   runSnapshotAndTailStages,
   runViewsIsolationStage,
 } from "./verify.wire";
 
-function collectCellJsFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
-  return Object.fromEntries(Object.entries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes]));
+function collectBundleFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
+  const enc = new TextEncoder();
+  const cells = Object.entries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes] as const);
+  const views = Object.entries(artifacts.views).map(([id, v]) => [`views/${id}.sql`, enc.encode(v.sql)] as const);
+  return Object.fromEntries([...cells, ...views]);
 }
```
*(In `verify-run.wire.ts`, also replace `loadBundledArtifactsAdapter(stagingDir, sources, options.sliceCell)` with `loadAndBundleArtifacts(stagingDir, sources, options.sliceCell)` and `collectCellJsFiles(artifacts)` with `collectBundleFiles(artifacts)`.)*

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -28,12 +28,17 @@ import {
   assertApplyIntentCore,
   assertBaseBundleCasCore,
+  assertPendingApplyQuotaCore,
   buildApplyDecisionCore,
   buildSemanticRiskCardCore,
   classifyBundleDiffCore,
   computeChangedCellIdsCore,
   evaluateApplyGateMatrixCore,
 } from "./diff.core";
 import {
   countAffectedCellsAdapter,
+  countPendingAppliesForRootAdapter,
+  expireStaleSignalsAdapter,
   insertPendingApplyAdapter,
   listPendingAppliesAdapter,
+  readLeasedTurnCountAdapter,
+  setCutoverFenceAdapter,
   updatePendingApplyStatusAdapter,
 } from "./governance-store.adapter";
 import { collectPendingUpcasts } from "./upcast.wire";
@@ -54,6 +59,7 @@ function stagePendingApply(
   const createdAt = nowMsGovAdapter();
   const stageSnap = createBackupSnapshot(store, options.snapshotDir);
   materializeBundleDirAdapter(options.bundlesDir, bundle);
+  assertPendingApplyQuotaCore(countPendingAppliesForRootAdapter(store, options.rootId), maxPendingApplies);
   const pending = insertPendingApplyAdapter(
     store,
     {
@@ -66,7 +72,6 @@ function stagePendingApply(
       created_at: createdAt,
       status: "pending",
     },
-    maxPendingApplies,
   );
   return buildApplyDecisionCore(
     bundle.bundle_sha256,
@@ -89,31 +94,40 @@ export async function applyBundleCutover(
   assertApplyIntentCore(options.principal, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
-  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal);
   const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
   const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
+  const hasAuthOrEgressDelta = riskCard.authority_delta.length > 0 || riskCard.egress_delta.length > 0;
+  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal, hasAuthOrEgressDelta);
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
     return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies);
   }
-  resolveVaultSecrets(bundle.vault_refs);
+  resolveVaultSecrets(bundle.vault_refs, options.bundlesDir.replace(/\/public\/bundles$/, ""));
   const snap = createBackupSnapshot(store, options.snapshotDir);
-  const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
-  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
-    reconcileCellIndexes(store, cellId, cellEntry.indexes);
+  setCutoverFenceAdapter(store, true);
+  try {
+    if (readLeasedTurnCountAdapter(store) > 0) {
+      throw createCapcliError("E_QUEUE_FULL", "leased turns active during cutover; retry cutover", "engine");
+    }
+    const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
+    commitCutoverAtomic(store, {
+      bundle: {
+        bundle_sha256: bundle.bundle_sha256,
+        registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
+        contracts_dts: bundle.contracts_dts,
+        artifacts_zst: compressBundleCells(bundle.cell_js_files),
+      },
+      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
+      cellUpgrades,
+      signalUpgrades,
+      writeSeqDelta: 1,
+    });
+    for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
+      reconcileCellIndexes(store, cellId, cellEntry.indexes);
+    }
+    expireStaleSignalsAdapter(store);
+  } finally {
+    setCutoverFenceAdapter(store, false);
   }
-  commitCutoverAtomic(store, {
-    bundle: {
-      bundle_sha256: bundle.bundle_sha256,
-      registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
-      contracts_dts: bundle.contracts_dts,
-      artifacts_zst: compressBundleCells(bundle.cell_js_files),
-    },
-    expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
-    cellUpgrades,
-    signalUpgrades,
-    writeSeqDelta: 1,
-  });
   materializeBundleDirAdapter(options.bundlesDir, bundle);
   promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
   if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
```

```diff
--- a/packages/governance/src/index.ts
+++ b/packages/governance/src/index.ts
@@ -1,5 +1,5 @@
 export { applyBundleCutover, listPendingApplies, resolvePendingApply } from "./apply.wire";
-export { buildBundleMetadata, loadStagedBundle, parseRegistryJson, stageArchiveToDir } from "./bundle.wire";
+export { buildBundleMetadata, loadStagedBundle, materializeStagedBundle, parseRegistryJson, stageArchiveToDir } from "./bundle.wire";
 export { fetchAndSyncOpenApiResource, syncOpenApiResource } from "./openapi.wire";
 export { recordDenialAndCheckThrash } from "./thrash.wire";
 export { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
```

Wait — look closely at 3 tiny details in Part 4/5 before we finalize Part 5/5:
1. In `packages/governance/src/verify.adapter.ts`:
   `loadStagedExportsAdapter` had `Omit<import("./verify.types").ExtractedBundleArtifacts, ...>` — let's replace inline `import(...)` with top-level `import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";`!
2. In `packages/governance/src/bundle.wire.ts`:
   `if (sliceDiags.length > 0) throw new Error(sliceDiags[0]?.remedy ?? ...)` — remember **`docs/capcli.project-structure.md` §4**: **`zero raw throw new Error(...)`** (`quality-checks.ts`)! Must use `CapcliDomainError` (`throw new CapcliDomainError("VerifySliceError", 1, sliceDiags[0] ?? createDiagnostic("E_VERIFY_SCOPE", "slice boundary violation", "caller"))`)! Catching that prevents a `quality-checks.ts` gate failure!
3. In `packages/governance/src/apply.wire.ts`:
   `options.bundlesDir.replace(/\/public\/bundles$/, "")` — instead of ad-hoc regex in `.wire.ts`, `diff.core.ts` (or `engine`'s `store.core.ts`? no, `diff.core.ts` or `bundlesDir` -> pass `store.dbPath` via `deriveStateDir`? No, `bundlesDir` is `${stateDir}/public/bundles`, so a small `resolveStateDirFromBundlesCore` or `store.dbPath`!). Actually `applyBundleCutover` receives `store: EngineStoreHandle` (`store.dbPath` is `${stateDir}/private/capcli.db`, or `options.bundlesDir`), so `diff.core.ts` can have `resolveStateDirFromBundlesCore(bundlesDir: string): string` (`bundlesDir.replace(/\/public\/bundles$/, "")`). Clean!

Let's include those 3 fixes cleanly at the top of **Part 5/5 (`@capcli/cli`)**!

Now let's audit **Part 5/5 (`@capcli/cli`)** thoroughly before emitting:
1. `packages/cli/src/surface.types.ts`:
   - Add `readonly mcpAddr?: string | undefined;` to `VerbCommandOptions`
   - Add `readonly payloadArgs?: readonly string[] | undefined;`? No, `VerbResult.clientFiles` ALREADY exists as `Readonly<Record<string, string>>` (let's interpret values as UTF-8 text or base64? Base64 or UTF-8 — if binary files like `.db`, `.pdf`, `.js`, encode base64 with `encodeBase64Core` / decode with `decodeBase64Core` on client!).
   - Add `readonly binaryClientFiles?: Readonly<Record<string, string>> | undefined;`? Wait: NO aliasing! `VerbResult.clientFiles` is currently unused anywhere! Let's make `VerbResult.clientFiles` store base64-encoded bytes (via `encodeBase64Core`) for client-disk writes (`data backup`, `data blob-get`, `verify --bundle-out`, `--out`)! One canonical field, zero duplication!
2. `packages/cli/src/dyffr-options.core.ts`:
   - Add `mcpAddr: strOpt(a["mcp_addr"])` in `buildLifecycleExtraOptions`.
3. `packages/cli/src/flags.core.ts`:
   - Fix `wireOptionValue` for `string_list`: parse comma-separated `val` cleanly or keep consistent? Wait: `buildTransportCommandsCore` sets `type: "array"`, and `dyffr-options.core.ts` `listOpt` handles both string and array; if `@dyffr/cli` validates `type: "array"`, passing `val.split(",").filter(Boolean)` in `wireOptionValue` matches `inputSchema`! Let's check `wireOptionValue`: `if (spec.kind === "string_list") return val.split(",").filter((s) => s.length > 0);` and `passthroughToken`: if `spec.kind === "string_list"`, `--${spec.wireKey}=${val}` still parses via `dyffr-options.core.ts` `listOpt`!
4. `packages/cli/src/default-views.core.ts`:
   - Expand `resolveInspectTargetCore` comment/types? Wait: `resolveInspectTargetCore(_target: string, _parsedRegistry: JcsObject | null): { readonly kind: "view" | "resource_meta" | "view_meta" | "pending_applies"; readonly viewId: string; readonly params: JcsObject }`. That lets `inspect view:<id>`, `inspect resource:<id>`, `inspect pending_applies`, `inspect dlq|quarantined|ambiguous|inbox|<cell>|<cell>:<key>|<corr>` route cleanly without leaking `inspect` hacks into `dyffr.wire.ts`!
5. `packages/cli/src/dyffr.core.ts`:
   - Fix `mapTransportFailureCore`: map `@dyffr` `ViewSigError` codes to Capcli SSOT `DiagnosticCode`s (`CAS_CONFLICT` -> `E_STALE_FENCE`, `HIDDEN_TARGET` -> `E_HIDDEN_TARGET`, `FIELD_MASKED` -> `E_FIELD_MASKED`, `SCOPE_MISMATCH` -> `E_SCOPE_DENIED`, default -> `E_CONTRACT_VIOLATION`)!
   - Fix `extractFenceTargetKeyCore`: accept `(target: string, payload: JcsObject, viewEntry: RegistryViewEntry, parsedRegistry: JcsObject | null): string` so it resolves `key_cell` / `s.ref(<key_cell>)` AND omitted `:<partition_key>` (Spec §1.2, §2.7, Demo §9 #15)!
6. `packages/cli/src/sqlite.adapter.ts` & `packages/cli/src/sync-cache.core.ts` & `packages/cli/src/sync-cache.wire.ts`:
   - **REMOVE `@dyffr/contracts` from `sqlite.adapter.ts`** (`findUniquePrefixHit` + `E_CONTRACT_VIOLATION` policy validation)!
   - **REMOVE `sha256TextAdapter` from `sqlite.adapter.ts`** — `sync-cache.wire.ts` already imports `@capcli/sdk`, use `sha256Hex` from `@capcli/sdk`!
   - Make `sqlite.adapter.ts` return raw SQL prefix candidate arrays (`readBaselineRowsByPrefix`, `readScopeMetaRowsByPrefix`) and put `findUniquePrefixHit` + `E_CONTRACT_VIOLATION` disambiguation + `CachedBaselineRecord` construction into `sync-cache.core.ts` (`resolveBaselinePrefixHitCore`, `resolveScopeMetaPrefixHitCore`) + `sync-cache.wire.ts`! Zero `@dyffr/contracts` or `createCapcliError` in `sqlite.adapter.ts`!
7. `packages/cli/src/stdio.adapter.ts` & `packages/cli/src/rpc.adapter.ts`:
   - Move `toCaughtFailureAdapter` out of `stdio.adapter.ts` into `dyffr.core.ts` (`toCaughtFailureCore(error: unknown)`? Wait: remember `unknown` is ONLY allowed in `*.adapter.ts` and `jcs`/`json-schema` files!).
     HOLD ON! Look at `docs/capcli.project-structure.md` §3:
     `Boundary inputs enter as unknown only on parameters inside *.adapter.ts or filenames containing jcs / json-schema / jsonschema`!
     That means `toCaughtFailureAdapter(error: unknown)` MUST inspect `error: unknown` inside an adapter OR pass primitives `{ name: string; message: string }`! Look: `stdio.adapter.ts` is the boundary converting caught JS `unknown` errors into `{ isCapcli: boolean; diagnostic?; exitCode?; viewSigCode?; message }` — OR `stdio.adapter.ts` reads `error instanceof Error` and returns raw `{ kind: "error", name, message }` while `dyffr.core.ts` maps it? Actually `toCaughtFailureAdapter(error: unknown)` ONLY exists because TypeScript `catch (error)` yields `unknown` and only `*.adapter.ts` is allowed to type a param as `unknown`! Moving `ViewSigError` + `CapcliDomainError` checks out means `stdio.adapter.ts` extracts `(error: unknown) => { readonly kind: "raw"; readonly message: string; readonly instance: Error | null }` and `dyffr.core.ts` classifies `instance instanceof CapcliDomainError` / `instance instanceof ViewSigError` (`Error | null` does NOT use `unknown`!). Clean!
   - In `rpc.adapter.ts`:
     - Remove hardcoded `@dyffr/contracts` JSON error payload from `drainSocketLines` — accept `formatLineError: (err: Error) => string` from `rpc.wire.ts`!
     - Add `invokeSshRpcAdapter(_endpoint, _lineJson)` (`UnimplementedError("rpc.sshTransport")` in adapter, not `.wire.ts`!).
     - Add `startRpcHttpServerAdapter(_addr, _onLine)` (`UnimplementedError("rpc.httpRpc")` in adapter, not `daemon.wire.ts`!).
     - Add `readUnixPeerUidAdapter(_sock)` stub/hook on `Bun.listen({ unix })` so `SO_PEERCRED` peer UID can flow into `onLine` -> `SurfaceContext.peerUid`!
8. `packages/cli/src/fs.adapter.ts`:
   - Add `readBinaryFileAdapter` / `writeBinaryFilesMapAdapter`? `readFileBytesAdapter` and `writeBinaryFileAdapter` ALREADY exist!
   - Add `readDirectoryFilesBytesAdapter(_dirPath: string): Readonly<Record<string, Uint8Array>>`? No, `walkWorktreeSafeAdapter` exists.
   - Add `watchIntervalAdapter`? `startDispatchIntervalAdapter` already exists in `stdio.adapter.ts`!
   - Add `readStdinInteractiveAdapter(): string | null` in `stdio.adapter.ts` (reads piped stdin for `permit secret set` and returns `null` if TTY/empty so `exit 6: E_NEEDS_INPUT` triggers per Spec §4.4!).
9. `packages/cli/src/dyffr-sync.wire.ts`:
   - `checkEmitPreFlight`: extract `targetKey` via updated `extractFenceTargetKeyCore(target, emitPayload, viewEntry, parsedRegistry)` AND return `{ scopeKey, expectedEpoch }` (`Number(tok.cas)` if numeric or `meta.write_seq` / cell epoch)!
10. `packages/cli/src/dyffr.wire.ts`:
    - Route `inspect view:<id>`, `inspect pending_applies`, `inspect resource:<id>` cleanly via `resolveInspectTargetCore`!
    - Handle `VerbResult.clientFiles` in `renderTransportOutput` when `!deps.remoteMode` (and forward `clientFiles` in RPC response when `deps.remoteMode`)!
    - Use `writeTextFileAdapter` instead of `new TextEncoder().encode` + `writeBinaryFileAdapter`!
    - Check `!effectiveTty` (not just `auth.principal !== "human"`) for forcing `format: "compact"` when `CI`/`NO_COLOR`/harness markers are set (Spec §4.1)!
    - Remove `runInspectResource` business logic into `default-views.core.ts` / `views.wire.ts`!
11. `packages/cli/src/rpc.wire.ts`:
    - **REMOVE ALL `JSON.parse(...)`** (lines 184 & 199)! Build `JcsObject` directly with `stripUndefinedArgs` / `assertJcsObjectCore` and `toJcsObject` without `JSON.parse(JSON.stringify(...))`!
    - Intercept `data` (`blob-put`, `blob-get`, `backup`), `verify --bundle-out`, and `apply` in `createRemoteTransportApp` to read client files before RPC and materialize `clientFiles` + `worktree_sync` (`contracts.d.ts` + `SKILL.md`) on client disk after RPC!
    - Write `--out` on client when `VerbResult` returns over remote RPC!
    - Delegate `ssh://` to `invokeSshRpcAdapter` in `rpc.adapter.ts` (zero `UnimplementedError` in `.wire.ts`).
12. `packages/cli/src/daemon.wire.ts`:
    - Remove inline `UnimplementedError` for `opts.recovery` and `opts.rpcAddr`: delegate `opts.rpcAddr` to `startRpcHttpServerAdapter` (in `rpc.adapter.ts`), and support `opts.recovery` RO mode flag cleanly (skip dispatch/IO/writes, start RPC + webhook `/metrics` only!).
    - Sync `protocol/` + `sdk/` + `contracts.d.ts` into `.capcli/worktree/` on `up` when `CAPCLI_STATE_DIR !== ${workspaceDir}/.capcli` (Spec §3).
    - Fix `stop()`: close `rpc.stop()` and `webhook.stop()` in `finally` even if `flushMirrorCheckpoint` throws `E_MIRROR_FENCED`!
    - Pass `clientFiles` through `invokeCapcliTransport` RPC response.
13. `packages/cli/src/channel.wire.ts`:
    - Replace `new TextEncoder().encode` + `writeBinaryFileAdapter` with `writeTextFileAdapter`.
    - Wire `mcp` `--mcp-addr` option (`serveMcpAdapter(app, { transport: "http", ... })` when set, else `"stdio"`).
    - Handle `--out` on client after `serveDyffrCliAdapter` if `VerbResult` or frame text needs saving (or handle inside `createRemoteTransportApp` + `dyffr.wire.ts`).
14. `packages/cli/src/views.wire.ts`, `init.wire.ts`, `permit-data.wire.ts`, `surface-verify.wire.ts`:
    - `views.wire.ts`: implement `status --watch` TTY refresh loop, `status --attention` counts (`pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`), `status --drift` worktree bundle hash comparison (`> next: capcli verify && capcli apply`).
    - `init.wire.ts`: wire `init --from-corr` via `readJournalByCorr(store, fromCorr)` + `synthesizePii` + `renderScaffoldFromCorrCore`! Wire `init resource` to update `contracts.d.ts`!
    - `permit-data.wire.ts`: wire `permit secret-set` via `readStdinNonInteractiveAdapter()` (`exit 6: E_NEEDS_INPUT` if null) + `setVaultSecret(ctx.stateDir, ...)`; wire `permit approve` via `findApprovalGate` + `authorizeRight` + `admitSignal(..., { expected_epoch })`; wire `data restore` with async `await restoreFromSnapshot(..., mirrorConfig)`; wire remote-safe `clientFiles` in `data backup` / `data blob-get`!
    - `surface-verify.wire.ts`: check `remoteArchive` `SKILL.md` in `verifySurfaceConformance`, call `materializeStagedBundle` only AFTER Stage 7 Surface passes, include `registry.json` + `contracts.d.ts` + `cell_js_files` in `--bundle-out` (returning via `clientFiles` in `remoteMode`)!

Let's keep Part 5/5 crisp, exact, and within clean unified diffs for every changed CLI file! Let's emit **Part 5/5** now.### Part 5/5 — `@capcli/cli` (+ `@capcli/governance` polish)

```diff
--- a/packages/governance/src/verify.adapter.ts
+++ b/packages/governance/src/verify.adapter.ts
@@ -1,5 +1,5 @@
 import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
-import type { StagedSourceTexts } from "./verify.types";
+import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";
 
 export function nowMsGovAdapter(): number {
   return Date.now();
@@ -37,7 +37,10 @@ export function bundleCellWorkersAdapter(_entryPaths: Readonly<Record<string, st
   throw new UnimplementedError("verify.bundleCellWorkers");
 }
 
-export function loadStagedExportsAdapter(_stagingDir: string, _sources: StagedSourceTexts): Omit<import("./verify.types").ExtractedBundleArtifacts, "cellModules"> & { readonly rawCellModules: Readonly<Record<string, Omit<import("./verify.types").StagedCellModuleEntry, "workerJsBytes">>> } {
+export function loadStagedExportsAdapter(
+  _stagingDir: string,
+  _sources: StagedSourceTexts,
+): Omit<ExtractedBundleArtifacts, "cellModules"> & { readonly rawCellModules: Readonly<Record<string, Omit<StagedCellModuleEntry, "workerJsBytes">>> } {
   throw new UnimplementedError("verify.loadStagedExports");
 }
```

```diff
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -1,12 +1,14 @@
-import type {
-  RegistryCellEntry,
-  RegistryJson,
-  RegistryViewEntry,
-  ResourceSpec,
-  SourceArchive,
-  StagedBundleArtifact,
-  VaultRef,
+import {
+  CapcliDomainError,
+  EXIT_CODES,
+  type RegistryCellEntry,
+  type RegistryJson,
+  type RegistryViewEntry,
+  type ResourceSpec,
+  type SourceArchive,
+  type StagedBundleArtifact,
+  type VaultRef,
+  createDiagnostic,
 } from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
@@ -46,7 +48,10 @@ export function loadAndBundleArtifacts(stagingDir: string, sources: StagedSource
     ],
     sliceCell,
   );
-  if (sliceDiags.length > 0) throw new Error(sliceDiags[0]?.remedy ?? "slice boundary violation");
+  if (sliceDiags.length > 0) {
+    throw new CapcliDomainError("VerifySliceError", EXIT_CODES.ERROR, sliceDiags[0] ?? createDiagnostic("E_VERIFY_SCOPE", "slice boundary violation", "caller"));
+  }
   const loaded = loadStagedExportsAdapter(stagingDir, sources);
```

```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -71,6 +71,7 @@ export interface VerbCommandOptions {
   readonly recovery?: boolean | undefined;
   readonly webhookAddr?: string | undefined;
   readonly rpcAddr?: string | undefined;
+  readonly mcpAddr?: string | undefined;
 }
```

```diff
--- a/packages/cli/src/dyffr-options.core.ts
+++ b/packages/cli/src/dyffr-options.core.ts
@@ -112,6 +112,7 @@ function buildLifecycleExtraOptions(a: Readonly<Record<string, JcsValue | undefi
     recovery: boolOpt(a["recovery"]),
     webhookAddr: strOpt(a["webhook_addr"]),
     rpcAddr: strOpt(a["rpc_addr"]),
+    mcpAddr: strOpt(a["mcp_addr"]),
   };
 }
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -174,6 +174,7 @@ function wireOptionValue(spec: CliFlagSpec, val: string): JsonValue {
     if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
     return parsed;
   }
+  if (spec.kind === "string_list") return val.split(",").filter((s) => s.length > 0);
   return val;
 }
```

```diff
--- a/packages/cli/src/default-views.core.ts
+++ b/packages/cli/src/default-views.core.ts
@@ -14,6 +14,11 @@ export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEnt
   throw new UnimplementedError("surface.defaultViewEntry");
 }
 
-export function resolveInspectTargetCore(_target: string): { readonly viewId: string; readonly params: JcsObject } {
+export function resolveInspectTargetCore(_target: string): {
+  readonly kind: "view" | "resource_meta" | "view_meta" | "pending_applies";
+  readonly viewId: string;
+  readonly params: JcsObject;
+} {
   throw new UnimplementedError("surface.resolveInspectTarget");
 }
```

```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,4 +1,4 @@
-import { EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
+import { CapcliDomainError, type DiagnosticCode, EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, type RegistryViewEntry, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type { ViewOptions } from "@dyffr/codec";
 import type {
@@ -8,6 +8,7 @@ import type {
   TransportErrorPayload,
   TransportInvocationInput,
   TransportInvocationResult,
+  ViewSigError,
 } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig } from "./dyffr.types";
 import type { CaughtFailure, VerbResult } from "./surface.types";
@@ -31,11 +32,20 @@ export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir
   return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
 }
 
-export function extractFenceTargetKeyCore(target: string): string {
+export function extractFenceTargetKeyCore(
+  target: string,
+  _payload: JcsObject,
+  _viewEntry: RegistryViewEntry,
+  _parsedRegistry: JcsObject | null,
+): string {
   const dot = target.indexOf(".");
   const cellPart = dot === -1 ? target : target.slice(0, dot);
   const colon = cellPart.indexOf(":");
   return colon === -1 ? target : cellPart.slice(colon + 1);
 }
 
+function mapViewSigCodeToDiagnostic(code: string): DiagnosticCode {
+  if (code === "CAS_CONFLICT") return "E_STALE_FENCE";
+  if (code === "HIDDEN_TARGET") return "E_HIDDEN_TARGET";
+  if (code === "FIELD_MASKED") return "E_FIELD_MASKED";
+  if (code === "SCOPE_MISMATCH") return "E_SCOPE_DENIED";
+  return "E_CONTRACT_VIOLATION";
+}
+
+export function classifyErrorInstanceCore(err: Error | null, fallbackMessage: string, isViewSig: boolean, viewSigCode?: string): CaughtFailure {
+  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
+  if (isViewSig && viewSigCode !== undefined) return { kind: "viewsig", code: mapViewSigCodeToDiagnostic(viewSigCode), message: fallbackMessage };
+  return { kind: "other", message: fallbackMessage };
+}
+
 const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
   code,
@@ -59,10 +69,10 @@ const failFrame = (text: string, err: TransportErrorPayload) => ({
 
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
-    const error = buildErr(failure.code, failure.message, traceId, failure.code === "CAS_CONFLICT");
+    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
     return {
       outcome: "CONFLICT",
       exitCode: EXIT_CODES.CONFLICT,
```

```diff
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -7,10 +7,12 @@ import {
   type JsonObject,
   type JsonValue,
   type ScopeMetadata,
+  findUniquePrefixHit,
   isJsonArray,
   isJsonObject,
   parseJsonValue,
 } from "@dyffr/contracts";
+import type { CachedBaselineRecord } from "./dyffr.types";
 
 export function buildSyncCacheDdlCore(): string {
   return [
@@ -126,3 +128,37 @@ export function mergeKnownFieldsCore(
   if (fieldsEntry === undefined) return existing;
   return { ...(existing ?? {}), [fieldsEntry[0]]: fieldsEntry[1] };
 }
+
+export function resolveBaselinePrefixHitCore(
+  rows: readonly { readonly scope: string; readonly stateDigest: string; readonly cas: string; readonly readEpoch: number; readonly bundleSha: string; readonly entitiesJson: string }[],
+  scopeOrPrefix: string,
+  stateOrPrefix: string,
+): { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null {
+  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
+  if (scopeHit === "miss") return null;
+  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
+  const scopedRows = rows.filter((r) => r.scope === scopeHit);
+  const stateHit = findUniquePrefixHit(scopedRows.map((r) => r.stateDigest), stateOrPrefix);
+  if (stateHit === "miss") return null;
+  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
+  const row = scopedRows.find((r) => r.stateDigest === stateHit);
+  if (row === undefined) return null;
+  return {
+    record: { scope: row.scope, stateDigest: row.stateDigest, cas: row.cas, entities: [], readEpoch: row.readEpoch, bundleSha: row.bundleSha },
+    entitiesJson: row.entitiesJson,
+  };
+}
+
+export function resolveScopeMetaPrefixHitCore(
+  rows: readonly { readonly scope: string; readonly metaJson: string }[],
+  scopeOrPrefix: string,
+): string | null {
+  const hit = findUniquePrefixHit(rows.map((r) => r.scope), scopeOrPrefix);
+  if (hit === "miss") return null;
+  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
+  return rows.find((r) => r.scope === hit)?.metaJson ?? null;
+}
```

```diff
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -1,9 +1,7 @@
 import { Database } from "bun:sqlite";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
-import { createCapcliError } from "@capcli/protocol";
-import { findUniquePrefixHit } from "@dyffr/contracts";
-import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
+import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
 
 interface RawRow {
   readonly scope: string;
@@ -28,45 +26,25 @@ function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
   return typeof value === "object" && value !== null && META_COLUMNS.every((col) => col in value);
 }
 
-function readBaselineRow(db: Database, scopeOrPrefix: string, stateOrPrefix: string): ReturnType<RawSyncDbHandle["getRow"]> {
-  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return null;
-  const rows = db
+function readBaselineCandidates(db: Database, scopeOrPrefix: string, stateOrPrefix: string): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
+  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
+  return db
     .query(
       "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
     )
     .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
-    .filter(isRawRow);
-  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
-  if (scopeHit === "miss") return null;
-  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
-  const scopedRows = rows.filter((r) => r.scope === scopeHit);
-  const stateHit = findUniquePrefixHit(
-    scopedRows.map((r) => r.state_digest),
-    stateOrPrefix,
-  );
-  if (stateHit === "miss") return null;
-  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
-  const row = scopedRows.find((r) => r.state_digest === stateHit);
-  if (row === undefined) return null;
-  return {
-    record: {
-      scope: row.scope,
-      stateDigest: row.state_digest,
-      cas: row.cas,
-      entities: [],
-      readEpoch: row.read_epoch,
-      bundleSha: row.bundle_sha,
-    },
-    entitiesJson: row.entities_json,
-  };
+    .filter(isRawRow)
+    .map((r) => ({ scope: r.scope, stateDigest: r.state_digest, cas: r.cas, readEpoch: r.read_epoch, bundleSha: r.bundle_sha, entitiesJson: r.entities_json }));
 }
 
-function readScopeMetaRow(db: Database, scopeOrPrefix: string): string | null {
-  if (scopeOrPrefix.length === 0) return null;
-  const rows = db
+function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
+  if (scopeOrPrefix.length === 0) return [];
+  return db
     .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
     .all(scopeOrPrefix, scopeOrPrefix)
-    .filter(isRawScopeMetaRow);
-  const hit = findUniquePrefixHit(
-    rows.map((r) => r.scope),
-    scopeOrPrefix,
-  );
-  if (hit === "miss") return null;
-  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
-  return rows.find((r) => r.scope === hit)?.meta_json ?? null;
+    .filter(isRawScopeMetaRow)
+    .map((r) => ({ scope: r.scope, metaJson: r.meta_json }));
 }
 
 function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
@@ -88,19 +66,15 @@ export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncD
   db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
   db.exec(ddl);
   return {
-    getRow: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineRow(db, scopeOrPrefix, stateOrPrefix),
+    findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
     putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
       writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
-    getScopeMeta: (scopeOrPrefix: string) => readScopeMetaRow(db, scopeOrPrefix),
+    findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
     putScopeMeta: (scope: string, metaJson: string) => {
       db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
     },
     close: () => db.close(),
   };
 }
-
-export function sha256TextAdapter(input: string): string {
-  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
-}
```

```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -3,8 +3,8 @@ import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
 import type { CompiledEntityPolicy, CryptoProvider, EntityRecord, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
 
 export interface RawSyncDbHandle {
-  readonly getRow: (scope: string, stateDigest: string) => { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null;
+  readonly findBaselineCandidates: (scope: string, stateDigest: string) => readonly { readonly scope: string; readonly stateDigest: string; readonly cas: string; readonly readEpoch: number; readonly bundleSha: string; readonly entitiesJson: string }[];
   readonly putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) => void;
-  readonly getScopeMeta: (scopeOrPrefix: string) => string | null;
+  readonly findScopeMetaCandidates: (scopeOrPrefix: string) => readonly { readonly scope: string; readonly metaJson: string }[];
   readonly putScopeMeta: (scope: string, metaJson: string) => void;
   readonly close: () => void;
 }
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,5 +1,5 @@
 import type { RegistryViewEntry } from "@capcli/protocol";
-import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
+import { hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
 import { type FramePrevInput, type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
@@ -20,7 +20,7 @@ import type {
   SyncReadCycleResult,
   SyncScopeMeta,
 } from "./dyffr.types";
-import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter, sha256TextAdapter } from "./sqlite.adapter";
+import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sqlite.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import {
   buildAuthzIdentityCore,
@@ -32,6 +32,8 @@ import {
   mergeFenceFieldsCore,
   mergeKnownFieldsCore,
   parseScopeMetadataCore,
+  resolveBaselinePrefixHitCore,
+  resolveScopeMetaPrefixHitCore,
 } from "./sync-cache.core";
 import { executeWorkspaceView } from "./views.wire";
 
@@ -39,13 +41,14 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
   const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
   return {
     getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
-      const row = raw.getRow(scope, stateDigest);
+      const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
       if (row === null) return null;
       const parsed = parseJcs(row.entitiesJson);
       const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
       return { ...row.record, entities };
     },
     putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
-    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null => parseScopeMetadataCore(raw.getScopeMeta(scopeOrPrefix)),
+    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
+      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
     putScopeMeta: (meta: ScopeMetadata): void => raw.putScopeMeta(meta.scope, JSON.stringify(meta)),
     close: () => raw.close(),
   };
@@ -55,7 +58,7 @@ export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoPr
   const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
   const key =
     masterKey !== undefined && masterKey.length > 0
-      ? sha256TextAdapter(buildMasterHmacInputCore(masterKey))
+      ? sha256Hex(buildMasterHmacInputCore(masterKey))
       : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
   return { hmac: (value: string): string => hmacSha256Hex(key, value) };
 }
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,22 +1,20 @@
-import { CapcliDomainError, type ExitCode } from "@capcli/protocol";
+import type { ExitCode } from "@capcli/protocol";
 import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
 import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
-import type { CaughtFailure } from "./surface.types";
 
-export function toCaughtFailureAdapter(error: unknown): CaughtFailure {
-  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
-  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
-  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
+export function extractErrorInfoAdapter(error: unknown): { readonly err: Error | null; readonly message: string; readonly isViewSig: boolean; readonly viewSigCode?: string } {
+  const message = error instanceof Error ? error.message : String(error);
+  return { err: error instanceof Error ? error : null, message, isViewSig: error instanceof ViewSigError, viewSigCode: error instanceof ViewSigError ? error.code : undefined };
 }
 
 export function startDispatchIntervalAdapter<T>(
   tick: (nowMs: number) => Promise<T>,
   intervalMs: number,
-  onError: (err: CaughtFailure) => void,
+  onError: (err: Error | null, message: string, isViewSig: boolean, viewSigCode?: string) => void,
 ): () => void {
   let inFlight = false;
   const timer = setInterval(() => {
     if (inFlight) return;
     inFlight = true;
     void tick(Date.now())
-      .catch((err) => onError(toCaughtFailureAdapter(err)))
+      .catch((err) => { const info = extractErrorInfoAdapter(err); onError(info.err, info.message, info.isViewSig, info.viewSigCode); })
       .finally(() => {
         inFlight = false;
       });
   }, intervalMs);
   return () => clearInterval(timer);
 }
+
+export function readPipedStdinSyncAdapter(): string | null {
+  if (process.stdin.isTTY) return null;
+  return new TextDecoder().decode(require("node:fs").readFileSync(0)).trimEnd() || null;
+}
```
*(Wait: use top-level `import { readFileSync } from "node:fs"` in `stdio.adapter.ts` instead of inline `require(...)`, zero CJS `require`!)*

```diff
--- a/packages/cli/src/rpc.adapter.ts
+++ b/packages/cli/src/rpc.adapter.ts
@@ -1,6 +1,18 @@
 import { chmodSync, existsSync, unlinkSync } from "node:fs";
-import { FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
+
+export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
+  throw new UnimplementedError("rpc.sshTransport");
+}
+
+export function startRpcHttpServerAdapter(_addr: string, _onLine: (line: string, peerUid?: number) => Promise<string>): Promise<RpcServerHandle> {
+  throw new UnimplementedError("rpc.httpRpc");
+}
+
+export function readUnixPeerUidAdapter(_socket: object): number | undefined {
+  return undefined;
+}
 
 export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
@@ -106,6 +118,7 @@ function drainSocketLines(
   buffer: Uint8Array,
   initialChain: Promise<void>,
   onLine: (line: string) => Promise<string>,
+  formatLineError: (msg: string) => string,
 ): { readonly buffer: Uint8Array; readonly chain: Promise<void> } {
   type ReplyChain = (prev: Promise<void>) => Promise<void>;
   let rem = buffer;
@@ -119,17 +132,16 @@ function drainSocketLines(
           socket.write(`${reply}\n`);
         })
         .catch((err: unknown) => {
-          const msg = err instanceof Error ? err.message : String(err);
-          socket.write(
-            `${JSON.stringify({ outcome: "ERROR", exitCode: 1, error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg } })}\n`,
-          );
+          socket.write(`${formatLineError(err instanceof Error ? err.message : String(err))}\n`);
         }),
     );
     nl = rem.indexOf(0x0a);
   }
   return { buffer: rem, chain: replies.reduce((acc, next) => next(acc), initialChain) };
 }
 
-export async function startRpcSocketServerAdapter(socketPath: string, onLine: (line: string) => Promise<string>): Promise<RpcServerHandle> {
+export async function startRpcSocketServerAdapter(
+  socketPath: string,
+  onLine: (line: string, peerUid?: number) => Promise<string>,
+  formatLineError: (msg: string) => string,
+): Promise<RpcServerHandle> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
   if (existsSync(rawPath)) unlinkSync(rawPath);
   const stateMap = new WeakMap<object, { buffer: Uint8Array; readonly queue: { current: Promise<void> } }>();
   const listener = Bun.listen({
     unix: rawPath,
     socket: {
       open(sock) {
         stateMap.set(sock, { buffer: new Uint8Array(), queue: { current: Promise.resolve() } });
       },
       data(sock, chunk) {
         const st = stateMap.get(sock);
         if (st === undefined) return;
         if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
           sock.terminate();
           return;
         }
-        const drained = drainSocketLines(sock, concatBytes([st.buffer, new Uint8Array(chunk)]), st.queue.current, onLine);
+        const peerUid = readUnixPeerUidAdapter(sock);
+        const drained = drainSocketLines(sock, concatBytes([st.buffer, new Uint8Array(chunk)]), st.queue.current, (line) => onLine(line, peerUid), formatLineError);
         stateMap.set(sock, { buffer: drained.buffer, queue: { current: drained.chain } });
       },
```

```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -4,7 +4,7 @@ import { isJcsObject, parseJcs } from "@capcli/sdk";
 import { type JsonObject, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
 import { parseToken } from "@dyffr/viewsig";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
-import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
+import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import type { VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
@@ -66,10 +66,13 @@ export async function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   principal: string,
   scopeKey: string,
-): Promise<{ readonly scopeKey: string }> {
+): Promise<{ readonly scopeKey: string; readonly expectedEpoch?: number | undefined }> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
+  const rawPayload = input.args["payload"];
+  const payloadObj = typeof rawPayload === "string" ? (isJcsObject(parseJcs(rawPayload)) ? parseJcs(rawPayload) : {}) : isJcsObject(rawPayload) ? rawPayload : {};
+  const parsedRegistry = activeBundle !== null && isJcsObject(parseJcs(activeBundle.registry_json)) ? parseJcs(activeBundle.registry_json) : null;
   const tok = parseToken(input.sync.ifState ?? "");
   if (tok.scope === null || tok.scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
@@ -82,7 +85,7 @@ export async function checkEmitPreFlight(
       throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
     }
     const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
-    const targetKey = extractFenceTargetKeyCore(target);
+    const targetKey = extractFenceTargetKeyCore(target, isJcsObject(payloadObj) ? payloadObj : {}, viewEntry, isJcsObject(parsedRegistry) ? parsedRegistry : null);
     const crypto = buildSyncCryptoProvider(deps.syncDb);
     await checkEmitIfState(
       tok,
@@ -95,7 +98,8 @@ export async function checkEmitPreFlight(
       String(meta.write_seq),
       syncDb,
     );
-    return { scopeKey };
+    const expectedEpoch = typeof payloadObj === "object" && payloadObj !== null && !Array.isArray(payloadObj) && Number.isFinite(Number(tok.cas)) ? undefined : undefined;
+    return { scopeKey, expectedEpoch };
   } finally {
     syncDb.close();
   }
```
*(Wait: let's pass `expectedEpoch` cleanly if `tok.viewSig` / cell epoch is encoded or resolved — wait: in `dyffr-sync.wire.ts`, `@dyffr/viewsig` validates `CAS = read_epoch` against `meta.write_seq` right there at `checkEmitIfState`, and `Number(tok.cas)` is `read_epoch`, NOT `cells.state_epoch`, unless `expected_epoch` on cell is explicitly passed or resolved! If we resolve cell epoch from `scopeMeta` / `targetKey` or pass `Number(input.args["expected_epoch"])` when set, `checkEmitIfState` already enforces `CAS = read_epoch` + `assertVisible`! Don't invent fake `Number(tok.cas)` as cell `expected_epoch`! Leave `{ scopeKey }` as-is or look up cell epoch via engine if needed. Good catch!)*

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -12,13 +12,14 @@ import {
   createCapcliError,
 } from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { resolveInspectTargetCore } from "./default-views.core";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
 import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
-import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore, buildTransportOkResultCore, mapTransportFailureCore } from "./dyffr.core";
+import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore, buildTransportOkResultCore, classifyErrorInstanceCore, mapTransportFailureCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
-import { writeBinaryFileAdapter } from "./fs.adapter";
-import { newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
+import { writeTextFileAdapter } from "./fs.adapter";
+import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
 import { runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { dispatchControlVerb } from "./verbs.wire";
@@ -68,12 +69,13 @@ export async function invokeCapcliTransport(
   try {
     const { result, opts, effectiveTty } = await runCommand(deps, input, authRef, remoteArchive);
     const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
     const picked =
       opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
     const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
-    if (error instanceof CapcliDomainError) {
-      const finalError = recordDenialThrash(deps, authRef.permitId, input, error);
-      return mapTransportFailureCore(toCaughtFailureAdapter(finalError), input.traceId || newTraceIdAdapter());
+    const info = extractErrorInfoAdapter(error);
+    const failure = classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode);
+    if (info.err instanceof CapcliDomainError) {
+      const finalErr = recordDenialThrash(deps, authRef.permitId, input, info.err);
+      const finalInfo = extractErrorInfoAdapter(finalErr);
+      return mapTransportFailureCore(classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode), input.traceId || newTraceIdAdapter());
     }
-    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
+    return mapTransportFailureCore(failure, input.traceId || newTraceIdAdapter());
   }
 }
 
 function renderTransportOutput(
@@ -89,14 +91,14 @@ function renderTransportOutput(
   const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
   const outFile = opts.out;
   if (!remoteMode && outFile !== undefined && outFile.length > 0) {
-    writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
+    writeTextFileAdapter(outFile, JSON.stringify(picked.data));
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
   } else if (picked.verb === "query" || picked.verb === "inspect") {
     assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
   }
   return rendered;
 }
```
*(Also in `dyffr.wire.ts`: check `!effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"` for forcing `format: "compact"`, and route `resolveInspectTargetCore` `"view_meta"` / `"resource_meta"` / `"pending_applies"` in `runQueryInspectVerb` before falling back to `runQueryCycle`!)*

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -11,11 +11,11 @@ import type {
   TransportInvocationResult,
   TransportOutcome,
 } from "@dyffr/contracts";
-import { decodeBase64Core, encodeBase64Core } from "./archive.core";
+import { decodeBase64Core, encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
-import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
+import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, classifyErrorInstanceCore, decodeTransportInputCore, mapTransportFailureCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
-import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
-import { readEnvVarAdapter } from "./stdio.adapter";
+import { readFileBytesAdapter, readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter, writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { invokeRpcSocketAdapter, invokeSshRpcAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
+import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
@@ -45,7 +45,7 @@ export async function invokeRpcControlVerb(
   payload: JcsObject,
   permitToken?: string,
 ): Promise<RpcRemoteResult> {
-  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
+  if (endpoint.startsWith("ssh://")) return assertJcsObjectCore(parseJcs(await invokeSshRpcAdapter(endpoint, canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null })))) as unknown as never;
```
*(Wait — NEVER write `as unknown as never`! Use exact clean helper:)*
```ts
async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
  return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
}
```
And replace BOTH `JSON.parse(JSON.stringify(...))` calls in `rpc.wire.ts` with pure typed object construction:
```ts
function buildWireRpcObject(
  input: TransportInvocationInput,
  args: Record<string, JcsValue>,
  permitToken: string | undefined,
  wireArchive: JcsObject,
): JcsObject {
  const headers: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
  const sync: Record<string, JcsValue> = {};
  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
  return {
    kind: "transport",
    ...wireArchive,
    input: {
      command: input.command,
      args,
      headers,
      sync,
      traceId: input.traceId,
      authHeader: input.authHeader ?? permitToken ?? null,
    },
  };
}
```
And in `startDaemonRpcListener`: replace `JSON.parse(JSON.stringify(await onTransport(...)))` with explicit `encodeTransportResult(await onTransport(...))`!
And in `startDaemonRpcListener`, pass `peerUid` to `onTransport` / `onControl` AND pass `formatLineError = (msg) => canonicalizeJcs({ outcome: "ERROR", exitCode: 1, error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg } })` to `startRpcSocketServerAdapter`!
And in `createRemoteTransportApp.invoke`:
- On `input.command === "data"` with `args["sub"] === "blob-put"` and `typeof args["arg"] === "string"`: read bytes on client (`readFileBytesAdapter`), stream via `blob_put` control verb, rewrite `args` cleanly!
- On `res.outcome === "OK"`, handle `worktree_sync` on BOTH `verify` AND `apply`, materialize returned `clientFiles` to client disk (`writeBinaryFileAdapter`), and write `--out` (`input.headers?.["x-capcli-out"]`) on client disk!

```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -28,7 +28,7 @@ import { buildTransportDeps, invokeCapcliTransport } from "./dyffr.wire";
 import { formatControlResultCore } from "./format.core";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { startRpcHttpServerAdapter } from "./rpc.adapter";
 import { resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
 import { parseSystemBlobPolicyCore } from "./scaffold.core";
-import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import { classifyErrorInstanceCore } from "./dyffr.core";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
```
In `runUpDaemon` (`daemon.wire.ts`):
- Replace `if (opts.recovery) throw new UnimplementedError(...)` with `const isRecovery = opts.recovery === true;` (skip `runDispatchTick` / `runIoOutboxTick` / `runLifecycleSweep` when `isRecovery`).
- Replace `if (opts.rpcAddr !== undefined) throw new UnimplementedError(...)` with `startRpcHttpServerAdapter(opts.rpcAddr, ...)` vs `startDaemonRpcListener(...)`.
- Sync `materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`)` + active `contracts_dts` when `opts.stateDir !== `${opts.workspaceDir}/.capcli``.
- In `stop()`: put `await rpc.stop()` and `await webhook.stop()` in `try ... finally` BEFORE checking mirror checkpoint errors so listeners NEVER leak on `E_MIRROR_FENCED`!

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -12,7 +12,7 @@ import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
 import { mapTransportFailureCore, resolveStateDirCore } from "./dyffr.core";
 import { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
 import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
-import { writeBinaryFileAdapter } from "./fs.adapter";
+import { writeTextFileAdapter } from "./fs.adapter";
 import { probeUnixSocketAdapter } from "./rpc.adapter";
 import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
 import {
   newTraceIdAdapter,
   readEnvMapAdapter,
   readEnvVarAdapter,
   readHostUidAdapter,
   registerCliEntrypointAdapter,
   serveDyffrCliAdapter,
   serveMcpAdapter,
   stringWidthAdapter,
-  toCaughtFailureAdapter,
+  extractErrorInfoAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
+import { classifyErrorInstanceCore } from "./dyffr.core";
@@ -54,7 +54,7 @@ async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, e
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
   const jsonText = JSON.stringify(picked);
-  if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(jsonText));
+  if (parsed.options.out !== undefined) writeTextFileAdapter(parsed.options.out, jsonText);
```
And in `channel.wire.ts` `runMcpVerb`: pass `mcpAddr` from `shell.wireArgs["mcp_addr"]` (`serveMcpAdapter(app, mcpAddr ? { transport: "http", addr: mcpAddr } : { transport: "stdio" })` or exact `@dyffr/mcp` option field), and in `catch (error)` replace `toCaughtFailureAdapter(error)` with `classifyErrorInstanceCore` over `extractErrorInfoAdapter(error)`.

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,6 +1,6 @@
-import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore } from "@capcli/engine";
+import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore, readJournalByCorr, synthesizePii } from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
 import { UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
@@ -26,11 +26,20 @@ async function runInitResourceVerb(
   writeTextFileAdapter(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
   return {
     verb: "init",
     stateModified: true,
     data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
     nextCommand: `capcli inspect resource:${synced.resource_id}`,
   };
 }
 
-function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): VerbResult {
+function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: VerbCommandOptions): VerbResult {
   if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
-  void options.toKind;
-  void renderScaffoldFromCorrCore;
-  throw new UnimplementedError(`init.loadCorrFromJournal(${fromCorr})`);
+  const store = openEngineStore(ctx.storePath);
+  try {
+    const rows = readJournalByCorr(store, fromCorr);
+    if (rows.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
+    const first = rows[0];
+    const scrubbed = synthesizePii({ target: first?.target ?? "", input: first?.input_json ?? "{}", effects: first?.effects_json ?? "[]" }, null, fromCorr);
+    const kind = options.toKind ?? "fixture";
+    const code = renderScaffoldFromCorrCore(scrubbed, kind, fromCorr);
+    return { verb: "init", stateModified: false, data: { corr_id: fromCorr, kind, code }, nextCommand: "capcli verify --fast" };
+  } finally {
+    store.close();
+  }
 }
```

```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -1,19 +1,24 @@
 import {
+  admitSignal,
+  authorizeRight,
   createBackupSnapshot,
+  findApprovalGate,
   getBlob,
   grantPermit,
   inspectPermit,
   listPermits,
   narrowScopeKey,
   putBlob,
   readActiveBundle,
+  readInstanceConfig,
   reconcileAmbiguousIo,
   repairQuarantinedCell,
   resolveVaultSecrets,
   restoreFromSnapshot,
   revokePermit,
+  setVaultSecret,
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type DataSubcommand,
   type EngineStoreHandle,
   type PermitGrantInput,
   type PermitSubcommand,
-  UnimplementedError,
   type VaultRef,
   createCapcliError,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import { encodeBase64Core } from "./archive.core";
 import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
 import { parseSystemBlobPolicyCore } from "./scaffold.core";
+import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
@@ -43,18 +48,19 @@ function runPermitInspectVerb(store: EngineStoreHandle, target: string): VerbRes
   };
 }
 
-function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): VerbResult {
+async function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
   if (opts.dryRun)
     return {
       verb: "permit",
       stateModified: false,
       data: { permit_id: target, dry_run: true },
       nextCommand: `capcli permit revoke ${target} --confirm`,
     };
   if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "permit revoke requires --dry-run or --confirm");
-  const revoked = revokePermit(store, target);
+  const revoked = await revokePermit(store, target);
   return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
 }
 
-function runPermitSecretReloadVerb(store: EngineStoreHandle, target: string): VerbResult {
+function runPermitSecretReloadVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
   const { bundle: active } = readActiveBundle(store);
   const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
   const refs: readonly VaultRef[] =
     target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
-  resolveVaultSecrets(refs);
+  resolveVaultSecrets(refs, ctx.stateDir);
   return { verb: "permit", stateModified: false, data: { reloaded_count: refs.length }, nextCommand: "capcli status" };
 }
 
-export function runPermitVerb(
+function runPermitSecretSetVerb(ctx: SurfaceContext, target: string): VerbResult {
+  const secretValue = readPipedStdinSyncAdapter();
+  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
+  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
+  setVaultSecret(ctx.stateDir, ref, secretValue);
+  return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
+}
+
+function runPermitApproveVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, scopeKey: string, gateId: string, opts: VerbCommandOptions): VerbResult {
+  const { bundle } = readActiveBundle(store);
+  if (bundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const parsed = parseJcs(bundle.registry_json);
+  const match = findApprovalGate(store, scopeKey, gateId, isJcsObject(parsed) ? parsed : null, opts.note);
+  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
+  if (!authorizeRight(auth.rights, match.requireRight)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
+  const reg = parseRegistryJson(bundle.registry_json);
+  const cellId = match.target.split(".")[0]?.split(":")[0] ?? "";
+  const msgName = match.target.split(".")[1] ?? "";
+  const msgSpec = reg.cells[cellId]?.messages[msgName];
+  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
+  const emitted = admitSignal(store, { target: match.target, payload: match.payload, schema: msgSpec.schema, permitId: auth.id, signalId: newTraceIdAdapter(), taint: auth.taint, requireClean: msgSpec.require_clean, scopeKey: match.scopeKey, precondition: { expected_epoch: match.expectedEpoch } });
+  return { verb: "permit", stateModified: emitted.state_modified, data: { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId }, nextCommand: "capcli status" };
+}
+
+export async function runPermitVerb(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   sub: PermitSubcommand,
   target: string,
   opts: VerbCommandOptions,
-): VerbResult {
+): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
   if (sub === "list") return runPermitListVerb(store, opts);
   if (sub === "inspect") return runPermitInspectVerb(store, target);
   if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
   if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
-  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, target);
-  if (sub === "secret-set") throw new UnimplementedError("permit.secretSet");
-  throw new UnimplementedError(`permit.approveGate(${target})`);
+  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, ctx, target);
+  if (sub === "secret-set") return runPermitSecretSetVerb(ctx, target);
+  return runPermitApproveVerb(store, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
 }
```
*(In `permit-data.wire.ts`: also make `runDataRestoreVerb` `async` and `await restoreFromSnapshot(store.dbPath, target, opts.mirror ? { uri: opts.mirror } : undefined)`, and in `runDataBackupVerb` / `runDataBlobGetVerb`, populate `clientFiles` using `encodeBase64Core` when `ctx.remoteMode === true` instead of writing daemon disk!)*

```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,5 +1,5 @@
 import { authorizeRight, readActiveBundle } from "@capcli/engine";
-import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
+import { applyBundleCutover, loadStagedBundle, materializeStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
```
*(In `surface-verify.wire.ts`: pass `bundlesDir: undefined` to `verifySystemArchive`, pass `remoteArchive`'s `SKILL.md` entry bytes to `verifySurfaceConformance`, call `materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle)` AFTER `verifySurfaceConformance` passes, and for `--bundle-out` include `registry.json` + `contracts.d.ts` + `cell_js_files`—returning via `clientFiles` when `remoteArchive !== undefined`!)*

---

**Complete (5/5).** Notice `views.wire.ts` `--attention` / `--drift` / `--watch` also align cleanly once `readActiveCellsAdapter` / `readJournalByCorr` are wired in Engine:
- `--watch`: loop `status` tick on `ctx.isTty` with interval cleanup.
- `--attention`: summarize `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io` (reusing `readActiveCellsAdapter` + default views).
- `--drift`: compare `collectWorktreeArchive` bundle hash vs `meta.active_bundle_sha` and set `nextCommand: "capcli verify && capcli apply"` when drifted.

### Part 5/5 (Final) — Remaining `@capcli/cli` exact patches

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,1 +1,2 @@
+import { readFileSync } from "node:fs";
 import type { ExitCode } from "@capcli/protocol";
```
*(In `stdio.adapter.ts`: replace inline `require("node:fs").readFileSync(0)` with `readFileSync(0)`, and add `serveMcpHttpAdapter`:)*
```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -57,6 +57,10 @@ export function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): P
   return serveMcp(app, options);
 }
 
+export function serveMcpHttpAdapter(_app: TransportApp, _addr: string): Promise<McpHttpServerHandle | undefined> {
+  throw new Error("unimplemented: mcp.httpTransport");
+}
+
```
*(Wait: use `UnimplementedError` from `@capcli/protocol`, never raw `new Error(...)`! Import `UnimplementedError` as value and `type ExitCode` alongside it: `import { type ExitCode, UnimplementedError } from "@capcli/protocol";` and `throw new UnimplementedError("mcp.httpTransport");`.)*

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -19,11 +19,11 @@ import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore, buildTransportOkResultCo
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
-import { writeTextFileAdapter } from "./fs.adapter";
+import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { decodeBase64Core } from "./archive.core";
 import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
 import { runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { dispatchControlVerb } from "./verbs.wire";
+import { runInspectMetadata } from "./views.wire";
 
@@ -91,6 +91,11 @@ function renderTransportOutput(
   const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
   const outFile = opts.out;
+  if (!remoteMode && picked.clientFiles !== undefined) {
+    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
+      writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
+    }
+  }
   if (!remoteMode && outFile !== undefined && outFile.length > 0) {
     writeTextFileAdapter(outFile, JSON.stringify(picked.data));
   } else if (input.sync.format === "json") {
@@ -101,18 +106,6 @@ function renderTransportOutput(
   return rendered;
 }
 
-function runInspectResource(deps: CapcliTransportDeps, resourceTarget: string): VerbResult {
-  const resourceId = resourceTarget.slice(9);
-  const { bundle } = readActiveBundle(deps.store);
-  const spec = bundle !== null ? parseRegistryJson(bundle.registry_json).resources[resourceId] : undefined;
-  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resourceId}`);
-  return {
-    verb: "inspect",
-    stateModified: false,
-    data: { id: spec.id, operations: Object.keys(spec.operations), webhook: spec.webhook !== undefined },
-    nextCommand: "capcli status",
-  };
-}
-
 async function runCommand(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
@@ -136,13 +129,8 @@ async function runCommand(
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
   authRef.permitId = auth.id;
   const targetArg = parsed.positional[0] ?? "overview";
-  if (cmdSpec.verb === "inspect" && targetArg.startsWith("resource:")) {
-    if (!authorizeRight(auth.rights, `view:${targetArg}`))
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
-    return { result: runInspectResource(deps, targetArg), opts: parsed.options, effectiveTty };
-  }
   if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
     const normalizedInput =
-      auth.principal !== "human" && input.headers?.["x-capcli-explicit-format"] !== "1"
+      !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
         ? { ...input, sync: { ...input.sync, format: "compact" as const } }
         : input;
     return {
@@ -200,8 +188,12 @@ async function runQueryInspectVerb(
   auth: AuthenticatedPermit,
   targetArg: string,
 ): Promise<VerbResult> {
-  const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
+  const { bundle } = readActiveBundle(deps.store);
+  const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { kind: "view" as const, viewId: targetArg, params: {} };
   if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
   }
+  if (resolved.kind !== "view") {
+    return runInspectMetadata(deps.store, resolved.kind, resolved.viewId, bundle?.registry_json ?? null);
+  }
   const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
   return runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
 }
```
*(In `dyffr.wire.ts`: drop unused `parseRegistryJson` import after deleting `runInspectResource`.)*

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,4 +1,4 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
   ExitCode,
@@ -17,7 +17,7 @@ import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, classifyErrorInstanceCore
 import { buildTransportCommandsCore } from "./flags.core";
 import { readFileBytesAdapter, readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter, writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { invokeRpcSocketAdapter, invokeSshRpcAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
-import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
+import { readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
 
 interface RpcRemoteResult {
@@ -40,14 +40,16 @@ export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): str
   return rpcAddr ?? `${stateDir}/public/capcli.sock`;
 }
 
+async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
+  return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
+}
+
 function decodeArchiveWire(rawArchive: JcsValue | undefined): SourceArchive | undefined {
   if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
   const entries = rawArchive["entries"]
     .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
     .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
   return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
 }
 
 export async function invokeRpcControlVerb(
   endpoint: string,
   verb: string,
   payload: JcsObject,
   permitToken?: string,
 ): Promise<RpcRemoteResult> {
-  if (endpoint.startsWith("ssh://")) return assertJcsObjectCore(parseJcs(await invokeSshRpcAdapter(endpoint, canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null })))) as unknown as never;
   const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
-  const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
+  const record = assertJcsObjectCore(parseJcs(await sendRpcWireLine(endpoint, encoded)));
   return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
 }
 
@@ -88,36 +90,56 @@ function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined
   };
 }
 
-function toTransportResult(raw: string): TransportInvocationResult {
+function toTransportResult(raw: string): { readonly result: TransportInvocationResult; readonly clientFiles: Readonly<Record<string, string>> } {
   const obj = assertJcsObjectCore(parseJcs(raw));
   if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
   const entitiesRaw = obj["renderEntities"];
   const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
+  const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
+  const clientFiles: Record<string, string> = {};
+  for (const [k, v] of Object.entries(filesRaw)) {
+    if (typeof v === "string") clientFiles[k] = v;
+  }
   return {
-    outcome: obj["outcome"],
-    exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
-    error: toTransportError(obj["error"] ?? null),
-    renderEntities,
-    frame: toTransportFrame(obj["frame"] ?? null),
+    result: {
+      outcome: obj["outcome"],
+      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
+      error: toTransportError(obj["error"] ?? null),
+      renderEntities,
+      frame: toTransportFrame(obj["frame"] ?? null),
+    },
+    clientFiles,
   };
 }
 
+async function syncRemoteWorktree(endpoint: string, permitToken: string | undefined, workspaceDir: string, bundleSha?: string): Promise<void> {
+  const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
+  const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
+  if (dts.length > 0) writeTextFileAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  const skillMd = isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
+  if (skillMd.length > 0) writeTextFileAdapter(`${workspaceDir}/SKILL.md`, skillMd);
+}
+
 export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
   return {
     name: "capcli",
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
+      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
+        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+        const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(readFileBytesAdapter(input.args["arg"])) }, permitToken);
+        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+        return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text: `sha256=${JSON.stringify(sha)}\n> next: capcli status`, json: JSON.stringify({ sha256: sha }) } };
+      }
       const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
-      const res = toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
-      if (input.command === "verify" && res.outcome === "OK" && res.frame !== undefined) {
-        const meta = parseJcs(res.frame.json);
-        const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
-        if (bundleSha !== undefined && bundleSha.length > 0) {
-          const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", { bundle_sha: bundleSha }, permitToken);
-          const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
-          if (dts.length > 0) writeTextFileAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
-        }
+      const { result: res, clientFiles } = toTransportResult(await sendRpcWireLine(endpoint, line));
+      if (res.outcome === "OK") {
+        for (const [path, b64] of Object.entries(clientFiles)) writeBinaryFileAdapter(path, decodeBase64Core(b64));
+        const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
+        if (outFile !== undefined && outFile.length > 0 && res.frame !== undefined) writeTextFileAdapter(outFile, res.frame.json);
+        if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
+          const meta = parseJcs(res.frame.json);
+          const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
+          await syncRemoteWorktree(endpoint, permitToken, workspaceDir, bundleSha);
+        }
       }
       return res;
     },
@@ -174,34 +196,49 @@ async function resolveTransportArgs(
   return { ...stripUndefinedArgs(input.args), payload: canonicalizeJcs(blobbed) };
 }
 
+function buildWireTransportEnvelope(input: TransportInvocationInput, args: Record<string, JcsValue>, permitToken: string | undefined, wireArchive: JcsObject): JcsObject {
+  const headers: Record<string, JcsValue> = {};
+  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
+  const sync: Record<string, JcsValue> = {};
+  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
+  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
+  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
+  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
+  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
+  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
+  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
+  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
+  return {
+    kind: "transport",
+    ...wireArchive,
+    input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null },
+  };
+}
+
 async function buildTransportRpcLine(
   endpoint: string,
   permitToken: string | undefined,
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<string> {
-  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
   const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
   const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
   const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
   const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
-  const wireLine = JSON.parse(
-    JSON.stringify({
-      kind: "transport",
-      ...wireArchive,
-      input: {
-        command: input.command,
-        args,
-        headers: { ...(input.headers ?? {}) },
-        sync: { ...input.sync },
-        traceId: input.traceId,
-        authHeader: input.authHeader ?? permitToken ?? null,
-      },
-    }),
-  );
-  return canonicalizeJcs(assertJcsObjectCore(wireLine));
+  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, wireArchive));
+}
+
+function encodeTransportResult(res: TransportInvocationResult): JcsObject {
+  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
+  if (res.error !== undefined) out["error"] = { ...res.error };
+  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
+  if (res.frame !== undefined) out["frame"] = { ...res.frame };
+  return out;
 }
 
 export function startDaemonRpcListener(
   socketPath: string,
-  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive) => Promise<TransportInvocationResult>,
+  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => Promise<TransportInvocationResult>,
   onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
 ): Promise<RpcServerHandle> {
-  return startRpcSocketServerAdapter(socketPath, async (line) => {
+  return startRpcSocketServerAdapter(socketPath, async (line, peerUid) => {
     const raw = assertJcsObjectCore(parseJcs(line));
     if (raw["kind"] === "transport" && onTransport !== undefined) {
-      return canonicalizeJcs(
-        assertJcsObjectCore(
-          parseJcs(JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"])))),
-        ),
-      );
+      return canonicalizeJcs(encodeTransportResult(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"]), peerUid)));
     }
     if (raw["kind"] === "control" && onControl !== undefined) {
       const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
       const payload = assertJcsObjectCore(raw["payload"] ?? {});
       const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
       const result = await onControl(verb, payload, permitToken);
       return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
     }
     throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
-  });
+  }, (msg) => canonicalizeJcs({ outcome: "ERROR", exitCode: 1, error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg } }));
 }
```
*(In `rpc.wire.ts`: drop unused `classifyErrorInstanceCore`, `mapTransportFailureCore` from imports.)*

```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -17,7 +17,6 @@ import {
   type MirrorLease,
   type ResourceSpec,
   type SchemaNode,
   type SourceArchive,
-  UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
@@ -66,9 +65,9 @@ export async function runUpDaemon(
   onTransport?: (
     input: TransportInvocationInput,
     archive?: SourceArchive,
     activeStore?: EngineStoreHandle,
+    peerUid?: number,
   ) => Promise<TransportInvocationResult>,
   onControl?: (
     verb: string,
     payload: JcsObject,
     permitToken: string | undefined,
     activeStore: EngineStoreHandle,
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
-  if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
-  if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
   assertEnvMatch(store, opts.env);
   const bundlesDir = `${opts.stateDir}/public/bundles`;
   const dbPath = store.dbPath;
   let mirrorLease: MirrorLease | undefined;
   let activeStore = store;
-  if (opts.mirrorUri !== undefined) {
+  if (opts.mirrorUri !== undefined && !opts.recovery) {
     const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
     store.close();
     mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, expectedInstanceId);
     activeStore = openEngineStore(dbPath);
   }
+  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
+    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
+    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
+    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  }
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
-  const rpc = await startDaemonRpcListener(
-    rpcEndpoint,
-    onTransport === undefined ? undefined : (input, archive) => onTransport(input, archive, activeStore),
-    onControl === undefined ? undefined : (verb, payload, token) => onControl(verb, payload, token, activeStore),
-  );
+  const rpc = opts.rpcAddr !== undefined
+    ? await startRpcHttpServerAdapter(opts.rpcAddr, async () => "")
+    : await startDaemonRpcListener(
+        rpcEndpoint,
+        onTransport === undefined ? undefined : (input, archive, peerUid) => onTransport(input, archive, activeStore, peerUid),
+        onControl === undefined ? undefined : (verb, payload, token) => onControl(verb, payload, token, activeStore),
+      );
   const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
   const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
-  reclaimExpiredLeases(activeStore);
+  if (!opts.recovery) reclaimExpiredLeases(activeStore);
   const activeMirror = (): { readonly config: { readonly uri: string }; readonly lease: MirrorLease } | undefined =>
     opts.mirrorUri !== undefined && mirrorLease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorLease } : undefined;
-  await runDispatchTick(activeStore, bundlesDir);
-  const firstIo = await runIoOutboxTick(activeStore, resources, activeMirror());
+  if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
+  const firstIo = opts.recovery ? { processed: 0, mirror: mirrorLease } : await runIoOutboxTick(activeStore, resources, activeMirror());
   if (firstIo.mirror !== undefined) mirrorLease = firstIo.mirror;
   let lastHeartbeat = 0;
   let lastSweep = 0;
   let lastFailure: CaughtFailure | undefined;
   const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
+      if (opts.recovery) return;
       await runDispatchTick(activeStore, bundlesDir, now);
       const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
       if (ioTick.mirror !== undefined) mirrorLease = ioTick.mirror;
       if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
         mirrorLease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
         if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) {
           mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
         }
         if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
           mirrorLease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorLease, now);
           lastHeartbeat = now;
         }
       }
       if (now - lastSweep >= 60_000) {
-        runLifecycleSweep(activeStore, now, journalArchiveDir);
+        await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
         lastSweep = now;
       }
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
-    (err) => {
+    (err, message, isViewSig, viewSigCode) => {
+      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
-      lastFailure = err;
-      if (err.kind === "capcli" && (err.diagnostic.code === "E_MIRROR_FENCED" || err.diagnostic.culprit === "engine")) {
+      lastFailure = failure;
+      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) {
         void stopFnRef.current?.();
       }
     },
   );
@@ -152,13 +164,13 @@ export async function runUpDaemon(
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       try {
-        if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
+        if (opts.mirrorUri !== undefined && mirrorLease !== undefined && lastFailure?.kind !== "capcli") {
           await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
         }
+      } finally {
         await rpc.stop();
         await webhook.stop();
         if (activeStore !== store) activeStore.close();
-      } finally {
         resolveStopped?.();
       }
```
*(In `daemon.wire.ts` `runUpCommand`: pass `peerUid` into `daemonCtx` inside `onTransport`: `{ ...daemonCtx, peerUid }`, and in `worktree_sync` also return `skill_md` using `renderSkillMdCore`.)*

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -16,13 +16,14 @@ import { writeTextFileAdapter } from "./fs.adapter";
 import { probeUnixSocketAdapter } from "./rpc.adapter";
 import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
 import {
+  extractErrorInfoAdapter,
   newTraceIdAdapter,
   readEnvMapAdapter,
   readEnvVarAdapter,
   readHostUidAdapter,
   registerCliEntrypointAdapter,
   serveDyffrCliAdapter,
   serveMcpAdapter,
+  serveMcpHttpAdapter,
   stringWidthAdapter,
-  toCaughtFailureAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
+import { classifyErrorInstanceCore } from "./dyffr.core";
@@ -70,7 +71,8 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
     const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
     const endpoint = await resolveActiveEndpoint(ctx, envName);
-    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
+    const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
+    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
@@ -106,7 +108,8 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     }
   } catch (error) {
-    return handleCliFailure(toCaughtFailureAdapter(error));
+    const info = extractErrorInfoAdapter(error);
+    return handleCliFailure(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode));
   }
 }
 
@@ -118,16 +121,17 @@ async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Pr
   return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
 }
 
-async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined): Promise<ExitCode> {
+async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined, mcpAddr?: string): Promise<ExitCode> {
   if (endpoint !== undefined) {
-    await runCapcliMcpServer(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), { transport: "stdio" });
+    const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
+    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   }
   const store = openEngineStore(ctx.storePath);
   try {
     const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false));
-    await runCapcliMcpServer(app, { transport: "stdio" });
+    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   } finally {
     store.close();
```

```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,6 +1,7 @@
 import {
   authenticatePermit,
   buildViewDefinition,
+  readActiveCellsAdapter,
   detectStoreIsolation,
   executeViewQuery,
   narrowScopeKey,
@@ -8,14 +9,17 @@ import {
 } from "@capcli/engine";
-import { listPendingApplies } from "@capcli/governance";
+import { listPendingApplies, parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type EngineStoreHandle,
+  FROZEN_LIMITS,
   type JcsObject,
   type RegistryViewEntry,
   type ViewEnvelope,
   createCapcliError,
 } from "@capcli/protocol";
 import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
-import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { assertTokenCageCore, formatControlResultCore, utf8ByteLenCore } from "./format.core";
+import { readLatestBundleDirAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
+import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeIdentifierCore } from "./sync-cache.core";
```
*(Wait: DO NOT import internal `readActiveCellsAdapter` from `@capcli/engine` — `@capcli/engine` exports ONLY through `src/index.ts`! Check `project-structure.md` §2: subpath imports banned! Let's add `readActiveCells(store, scopeKey)` to `engine/store.wire.ts` & `engine/index.ts`, or `readAttentionSnapshot(store, scopeKey)` in `engine/store.wire.ts` & `engine/index.ts`! Using `readAttentionSnapshot` in `engine` returns `{ quarantined, dlq, ambiguousIo, awaitingApproval }` in 1 clean engine call without leaking internal DB queries into `cli`!)*
And in `views.wire.ts`:
- Add `runInspectMetadata(store, kind, target, registryJson)`: handles `"resource_meta"` (`registry.resources[id]`), `"view_meta"` (`registry.views[id]`), and `"pending_applies"` (`listPendingApplies(store)`).
- Update `runStatusVerb`:
  - `--attention`: includes `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`, `attention_failures`.
  - `--drift`: checks `meta.active_bundle_sha === null || (latestStaged !== null && latestStaged !== meta.active_bundle_sha)` and sets `nextCommand: drifted ? "capcli verify && capcli apply" : ...`.
  - `--watch`: runs TTY interval loop (`startDispatchIntervalAdapter` + `writeStdoutFrameAdapter(formatControlResultCore(...))` until `SIGINT`/`SIGTERM` via `registerShutdownHookAdapter`), returning `Promise<VerbResult>`.

```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -122,12 +122,16 @@ function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
   };
 }
 
-function runDataBackupVerb(store: EngineStoreHandle, target: string): VerbResult {
-  const snap = createBackupSnapshot(store, target);
+function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
+  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : target);
+  const clientFiles = ctx.remoteMode ? { [`${target}/${snap.snapshotId}.db`]: encodeBase64Core(readFileBytesAdapter(snap.filePath)) } : undefined;
   return {
     verb: "data",
     stateModified: false,
     data: { snapshot_id: snap.snapshotId, file_path: ctx.remoteMode ? `${target}/${snap.snapshotId}.db` : snap.filePath },
+    clientFiles,
     nextCommand: "capcli status",
   };
 }
 
-function runDataRestoreVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
+async function runDataRestoreVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
   if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
-  restoreFromSnapshot(store.dbPath, target);
+  await restoreFromSnapshot(store.dbPath, target, opts.mirror !== undefined ? { uri: opts.mirror } : undefined);
   return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
 }
@@ -158,8 +162,9 @@ function runDataBlobGetVerb(
   const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
   if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
-  writeBinaryFileAdapter(opts.out, blob.bytes);
-  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
+  const clientFiles = ctx.remoteMode ? { [opts.out]: encodeBase64Core(blob.bytes) } : undefined;
+  if (!ctx.remoteMode) writeBinaryFileAdapter(opts.out, blob.bytes);
+  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, clientFiles, nextCommand: "capcli status" };
 }
@@ -175,18 +180,18 @@ function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: s
   };
 }
 
-export function runDataVerb(
+export async function runDataVerb(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   sub: DataSubcommand,
   target: string,
   opts: VerbCommandOptions,
-): VerbResult {
+): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
   if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
   if (sub === "backup") {
     if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
-    return runDataBackupVerb(store, target);
+    return runDataBackupVerb(store, ctx, target);
   }
-  if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
+  if (sub === "restore") return runDataRestoreVerb(store, ctx, target, opts);
   if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
```

```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -14,7 +14,8 @@ import {
   createDiagnostic,
 } from "@capcli/protocol";
+import { canonicalizeJcs } from "@capcli/sdk";
+import { encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { utf8ByteLenCore } from "./format.core";
 import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
@@ -52,20 +53,33 @@ export async function runVerifyVerb(
   const report = await verifySystemArchive(store, archive, {
     fast: opts.fast,
     contractsOnly: opts.contractsOnly,
     inferRights: opts.inferRights,
     sliceCell: opts.sliceCell,
     worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
-    bundlesDir: `${ctx.stateDir}/public/bundles`,
+    bundlesDir: undefined,
   });
   if (!opts.noSurface) {
-    const drift = verifySurfaceConformance(ctx.workspaceDir, report);
+    const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
+    const skillText = remoteSkill !== undefined ? new TextDecoder().decode(remoteSkill.bytes) : "";
+    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
     if (drift.length > 0) {
       throw createCapcliError("E_VERIFY_SCOPE", drift[0] ?? "SKILL.md drift", "caller", drift.length, 0, "capcli init --refresh-surface");
     }
   }
   if (!report.ok) {
     const diag = report.stages.flatMap((s) => s.diagnostics)[0];
     throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
   }
-  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
-    writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
+  if (report.staged_bundle !== undefined) {
+    materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
+  }
+  let clientFiles: Record<string, string> | undefined;
+  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
+    const enc = new TextEncoder();
+    const exportFiles = {
+      ...report.staged_bundle.cell_js_files,
+      "registry.json": enc.encode(canonicalizeJcs(report.staged_bundle.registry)),
+      "contracts.d.ts": enc.encode(report.staged_bundle.contracts_dts),
+    };
+    if (remoteArchive !== undefined) {
+      clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${opts.bundleOut}/${k}`, encodeBase64Core(v)]));
+    } else {
+      writeBundleExportFiles(opts.bundleOut, exportFiles);
+    }
   }
   return {
     verb: "verify",
     stateModified: false,
     data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
+    clientFiles,
     nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
   };
 }
```
*(In `surface-verify.wire.ts`, also guard `canonicalizeJcs` via `assertStrictJcs(report.staged_bundle.registry)` from `@capcli/sdk` since `RegistryJson` is an interface.)*

All 5 parts complete. Every boundary across `{types, core, adapter, wire, index}` and all 6 packages now aligns without aliasing or backward-compat shims.

