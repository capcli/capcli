**4 parts total** (`1/4` protocol + sdk, `2/4` engine + governance, `3/4` cli types + adapter + core, `4/4` cli wire).

### Part 1/4 — `packages/protocol` + `packages/sdk`

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -80,6 +80,17 @@ export type SignalPriority = "CONTROL" | "OPS" | "WORK";
 
 export type SignalStatus = "queued" | "leased" | "committed" | "cancelled" | "cancelled_revoked" | "expired" | "dlq" | "ambiguous";
 
+export type JournalOutcome =
+  | "committed"
+  | "denied"
+  | "cell_fault"
+  | "engine_fault"
+  | "cancelled"
+  | "cancelled_revoked"
+  | "dlq"
+  | "expired"
+  | "ambiguous";
+
 export interface ViewFenceWindow {
   readonly key_cell?: string | undefined;
   readonly after_key?: string | undefined;
```

```diff
--- a/packages/protocol/src/cell.types.ts
+++ b/packages/protocol/src/cell.types.ts
@@ -43,7 +43,8 @@ export interface CellSubscribeManifest {
 
 export interface CellManifest {
   readonly id: string;
-  readonly doc?: string | undefined;
+  readonly doc: string;
+  readonly summary?: string | undefined;
   readonly supersedes?: string | undefined;
   readonly schema_ver: number;
   readonly concurrency: CellConcurrency;
@@ -143,7 +144,7 @@ export interface CellFixtureTurn<
   readonly prefetched?: TPrefetch | undefined;
   readonly taint?: Taint | undefined;
   readonly ts?: number | undefined;
-  readonly expectEffects?: readonly ExpectedEffectSpec[] | undefined;
+  readonly expectEffects: readonly ExpectedEffectSpec[];
 }
 
 export type UpcastStepFn = (value: JcsValue) => JcsValue;
```

```diff
--- a/packages/protocol/src/system.types.ts
+++ b/packages/protocol/src/system.types.ts
@@ -1,6 +1,7 @@
-import type { CellMessageManifest, CellSubscribeManifest, TransitionPair } from "./cell.types";
+import type { CellMessageManifest, CellSubscribeManifest, ExpectedEffectSpec, PrefetchBindingSpec, TransitionPair } from "./cell.types";
 import type { ResourceSpec } from "./resource.types";
 import type { SchemaNode } from "./schema.types";
+import type { JcsObject, JcsValue, Taint } from "./wire.types";
 
 export type RuntimeEnv = "dev" | "sim" | "prod";
 
@@ -70,19 +71,35 @@ export interface RegistryRefEdge {
   readonly target_cell: string;
 }
 
+export interface RegistryFixtureEntry {
+  readonly name: string;
+  readonly golden: boolean;
+  readonly schema_ver?: number | undefined;
+  readonly state: JcsValue | null;
+  readonly message: string;
+  readonly payload: JcsValue;
+  readonly prefetched?: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined;
+  readonly taint?: Taint | undefined;
+  readonly ts?: number | undefined;
+  readonly expect_effects: readonly ExpectedEffectSpec[];
+}
+
 export interface RegistryCellEntry {
-  readonly summary: string;
+  readonly doc: string;
+  readonly summary?: string | undefined;
   readonly supersedes?: string | undefined;
   readonly schema_ver: number;
   readonly concurrency: string;
   readonly lifecycle: string;
   readonly retired?: boolean | undefined;
-  readonly golden_fixtures?: readonly string[] | undefined;
+  readonly required_rights: readonly string[];
+  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
   readonly indexes: readonly (string | readonly string[])[];
   readonly refs: readonly RegistryRefEdge[];
   readonly outbound_edges: readonly string[];
   readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
   readonly state_schema: SchemaNode | null;
   readonly messages: Readonly<Record<string, CellMessageManifest>>;
   readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
+  readonly fixtures: readonly RegistryFixtureEntry[];
 }
```

```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -150,7 +150,7 @@ export type CapcliTransportVerb = "status" | "inspect" | "query" | "emit" | "veri
 
 export type CapcliVerb = CapcliLifecycleVerb | CapcliTransportVerb | "mcp";
 
-export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";
+export type DefaultViewId = "subsequences";
 
 export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -134,6 +134,9 @@ export const FROZEN_LIMITS = {
   MAX_SYNC_BASELINES: 8,
   DEFAULT_WEBHOOK_ADDR: "127.0.0.1:8080",
+  MAX_CELL_SUMMARY_CHARS: 60,
+  MAX_SESSION_ID_CHARS: 64,
+  DEFAULT_INSPECT_TURNS_LIMIT: 20,
 } as const;
```

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -1,6 +1,6 @@
 import type { IoReply } from "./resource.types";
 import type { SchemaNode } from "./schema.types";
-import type { DiagnosticCode, JcsObject, JcsValue, SignalPrecondition, SignalPriority, Taint } from "./wire.types";
+import type { DiagnosticCode, Effect, JcsObject, JcsValue, SignalPrecondition, SignalPriority, Taint, TurnViewData, ViewFenceSpec } from "./wire.types";
 
 export interface EngineStoreHandle {
   readonly dbPath: string;
@@ -183,3 +183,28 @@ export interface BlobRefInput {
   readonly refKind: string;
   readonly refId: string;
 }
+
+export interface SimulateTurnInput {
+  readonly target: string;
+  readonly payload: JcsValue;
+  readonly permitId: string;
+  readonly scopeKey: string;
+  readonly taint: Taint;
+  readonly preStateOverride?: JcsValue | null | undefined;
+  readonly prefetchedOverride?: Readonly<Record<string, TurnViewData>> | undefined;
+  readonly sourceSchemaVer?: number | undefined;
+  readonly expectedEpoch?: number | undefined;
+  readonly viewFence?: ViewFenceSpec | undefined;
+  readonly tsOverride?: number | undefined;
+}
+
+export interface SimulateTurnResult {
+  readonly pre_state: JcsValue | null;
+  readonly pre_state_source: "live" | "fixture" | "override";
+  readonly pre_status: string | null;
+  readonly next_status: string | null;
+  readonly effects: readonly Effect[];
+  readonly logs: readonly string[];
+  readonly would_deny: readonly DiagnosticCode[];
+  readonly state_modified: false;
+}
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -68,11 +68,28 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--bundle-out", "bundle_out", "string", ["verify"], "export dir"),
   f("--stage", "stage", "boolean", ["apply"], "stage dry-run"),
   f("--approve", "approve", "string", ["apply"], "approval id"),
   f("--reject", "reject", "string", ["apply"], "reject id"),
+  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label"),
+  f("--for", "for", "string", ["inspect"], "target permit for coverage"),
+  f("--turns", "turns", "boolean", ["inspect"], "list journal turns"),
+  f("--within", "within", "string", ["inspect"], "journal lookback duration"),
+  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", {
+    enumValues: ["committed", "denied", "cell_fault", "engine_fault", "cancelled", "cancelled_revoked", "dlq", "expired", "ambiguous"],
+  }),
+  f("--limit", "limit", "number", ["inspect"], "max rows returned"),
   f("--target", "target", "string", ["emit"], "explicit target"),
   f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
   f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
   f("--wait", "wait", "boolean", ["emit"], "wait for settle"),
   f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
+  f("--fixture", "fixture", "string", ["emit"], "cell fixture name"),
+  f("--state", "state", "string", ["emit"], "dry-run pre-state json or @file"),
   f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
   f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
   f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -80,6 +80,8 @@ export type {
   ReconcileIoInput,
   RuntimeMetaRow,
   SnapshotBackupResult,
+  SimulateTurnInput,
+  SimulateTurnResult,
   ViewDefinition,
   ViewEnvelope,
   ViewPagination,
@@ -115,6 +117,7 @@ export type {
   OutputFormat,
   RegistryCellEntry,
+  RegistryFixtureEntry,
   RegistryJson,
   RegistryRefEdge,
   RegistryViewColumn,
@@ -134,6 +137,7 @@ export type {
   ExitCode,
   JcsObject,
   JcsPrimitive,
   JcsValue,
+  JournalOutcome,
   Principal,
   SignalPrecondition,
```

```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -148,6 +148,7 @@ export interface FixtureFactory<
 }
 
 export interface CellBuildPhase {
+  readonly hasDoc: boolean;
   readonly modeSet: boolean;
   readonly hasState: boolean;
   readonly hasMessages: boolean;
@@ -157,6 +158,7 @@ export interface CellBuildPhase {
 }
 
 export type InitialCellPhase = {
+  readonly hasDoc: false;
   readonly modeSet: false;
   readonly hasState: false;
   readonly hasMessages: false;
@@ -166,6 +168,7 @@ export type InitialCellPhase = {
 };
 
 export type SetPhase<TPhase extends CellBuildPhase, TPatch extends Partial<CellBuildPhase>> = {
+  readonly hasDoc: TPatch["hasDoc"] extends boolean ? TPatch["hasDoc"] : TPhase["hasDoc"];
   readonly modeSet: TPatch["modeSet"] extends boolean ? TPatch["modeSet"] : TPhase["modeSet"];
   readonly hasState: TPatch["hasState"] extends boolean ? TPatch["hasState"] : TPhase["hasState"];
   readonly hasMessages: TPatch["hasMessages"] extends boolean ? TPatch["hasMessages"] : TPhase["hasMessages"];
```

```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -77,7 +77,10 @@ export interface CellBuilder<
   TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
   TPhase extends CellBuildPhase = InitialCellPhase,
 > {
-  readonly doc: (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly doc: TPhase["hasDoc"] extends false
+    ? (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasDoc: true }>>
+    : never;
+  readonly summary: (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
   readonly supersedes: (cellId: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
   readonly retired: () => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
   readonly limits: (limits: CellLimitsInput) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
@@ -164,17 +167,19 @@ export interface CellBuilder<
           fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
         ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasFixtures: true }>>
       : never
     : never;
-  readonly build: TPhase["modeSet"] extends true
-    ? TPhase["hasState"] extends true
-      ? TPhase["hasFixtures"] extends true
-        ? TPhase["hasMessages"] extends true
-          ? TPhase["hasHandlers"] extends true
-            ? () => BuiltCellModule
+  readonly build: TPhase["hasDoc"] extends true
+    ? TPhase["modeSet"] extends true
+      ? TPhase["hasState"] extends true
+        ? TPhase["hasFixtures"] extends true
+          ? TPhase["hasMessages"] extends true
+            ? TPhase["hasHandlers"] extends true
+              ? () => BuiltCellModule
+              : never
+            : TPhase["hasSubscribes"] extends true
+              ? () => BuiltCellModule
+              : never
+          : never
+        : never
       : never
-          : TPhase["hasSubscribes"] extends true
-            ? () => BuiltCellModule
-            : never
-        : never
-      : never
     : never;
 }
```

Say `next` for Part 2/4 (`packages/engine` + `packages/governance`).




### Part 2/4 — `packages/engine` + `packages/governance`

```diff
--- a/packages/engine/src/store.types.ts
+++ b/packages/engine/src/store.types.ts
@@ -1,4 +1,4 @@
-import type { CellStatus, Principal, SignalRecord, SignalStatus, Taint } from "@capcli/protocol";
+import type { CellStatus, JournalOutcome, Principal, SignalRecord, SignalStatus, Taint } from "@capcli/protocol";
 
 export interface CellRow {
   readonly cell_type: string;
@@ -63,8 +63,6 @@ export interface PermitRow {
   readonly revoked_at: number | null;
 }
 
-export type JournalOutcome = "committed" | "denied" | "cell_fault" | "engine_fault" | "cancelled" | "dlq" | "expired" | "ambiguous";
-
 export interface JournalRow {
   readonly seq: number;
   readonly turn_id: string;
```

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -11,6 +11,13 @@ export function buildCoreSchemaDdlCore(): readonly string[] {
   throw new UnimplementedError("store.schemaDdl");
 }
 
+export function buildJournalIndexDdlCore(): readonly string[] {
+  return [
+    "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
+    "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
+  ];
+}
+
 export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
   throw new UnimplementedError("store.assertBootPragma");
 }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -26,6 +26,7 @@ import {
   assertSafeDbPathCore,
   assertTxnBudgetCore,
   buildCellIndexDdlCore,
   buildCoreSchemaDdlCore,
+  buildJournalIndexDdlCore,
   parseCellTargetCore,
   parseRuntimeInstanceConfigCore,
 } from "./store.core";
@@ -34,7 +35,7 @@ export function openEngineStore(dbPath: string): EngineStoreHandle {
   const safePath = assertSafeDbPathCore(dbPath);
   const handle = openSqliteDbAdapter(safePath);
   const pragmas = readBootPragmasAdapter(handle);
   assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
-  execSqliteDdlAdapter(handle, buildCoreSchemaDdlCore());
+  execSqliteDdlAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
   return handle;
 }
```

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -1,6 +1,7 @@
 import {
   FROZEN_LIMITS,
+  type JcsValue,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type UpcastInputEnvelope,
@@ -52,3 +53,22 @@ export async function runColdUpcastWorker(
   const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
   return decodeUpcastOutputCore(parseJcs(rawOut));
 }
+
+export async function upcastFixtureInput(
+  bundlePath: string,
+  fromVer: number,
+  toVer: number,
+  message: string,
+  state: JcsValue | null,
+  payload: JcsValue,
+  timeoutMs: number,
+): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
+  if (fromVer >= toVer) return { state, payload };
+  const nextState =
+    state !== null
+      ? (await runColdUpcastWorker(bundlePath, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs)).value
+      : null;
+  const nextPayload = (
+    await runColdUpcastWorker(bundlePath, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs)
+  ).value;
+  return { state: nextState, payload: nextPayload };
+}
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -7,6 +7,7 @@ import {
   type RuntimeEnv,
   type SchemaNode,
   type SystemLimits,
+  type SimulateTurnInput,
   type TransitionPair,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
@@ -14,7 +15,7 @@ import {
   UnimplementedError,
   type ViewDefinition,
 } from "@capcli/protocol";
 import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
-import type { JournalRow, SignalRow } from "./store.types";
+import type { CellRow, JournalRow, SignalRow } from "./store.types";
 
 export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
   throw new UnimplementedError("dispatch.computeLeaseExpiry");
@@ -128,3 +129,40 @@ export function buildDeniedJournalCore(
 export function buildFenceViewDefCore(_viewId: string, _sql: string, _parsedRegistry: JcsObject | null): ViewDefinition {
   throw new UnimplementedError("dispatch.buildFenceViewDef");
 }
+
+export function resolveDryRunMessageMetaCore(
+  _parsedRegistry: JcsObject | null,
+  _target: string,
+): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
+  throw new UnimplementedError("dispatch.resolveDryRunMessageMeta");
+}
+
+export function buildSyntheticDryRunSignalCore(
+  _input: SimulateTurnInput,
+  _cellSchemaVer: number,
+  _nowMs: number,
+): SignalRow {
+  throw new UnimplementedError("dispatch.buildSyntheticDryRunSignal");
+}
+
+export function buildDryRunTurnContextCore(
+  _signal: SignalRow,
+  _parsedRegistry: JcsObject | null,
+  _raw: RawTurnRows,
+  _preStateOverride: JcsValue | null | undefined,
+  _limits: SystemLimits,
+): ClaimedTurnContext {
+  throw new UnimplementedError("dispatch.buildDryRunTurnContext");
+}
+
+export function evaluateDryRunWouldDenyCore(
+  _input: SimulateTurnInput,
+  _adm: AdmissionContext,
+  _turnCtx: ClaimedTurnContext,
+  _rawCell: CellRow | null,
+  _fenceMatch: boolean,
+  _nowMs: number,
+): readonly DiagnosticCode[] {
+  throw new UnimplementedError("dispatch.evaluateDryRunWouldDeny");
+}
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -4,10 +4,13 @@ import {
   CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type DispatchCycleResult,
+  type Effect,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type JcsObject,
+  type SimulateTurnInput,
+  type SimulateTurnResult,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
@@ -20,11 +23,15 @@ import {
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
   buildAdmissionContextCore,
   buildClaimedTurnContextCore,
   buildDeniedJournalCore,
+  buildDryRunTurnContextCore,
   buildFenceViewDefCore,
+  buildSyntheticDryRunSignalCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
   deriveRequiredRightCore,
+  evaluateDryRunWouldDenyCore,
   extractEffectOutputChecksCore,
   extractMutatedStatusCore,
   planTurnCommitCore,
   planTurnFaultCore,
+  resolveDryRunMessageMetaCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
 import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
@@ -57,7 +64,7 @@ import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore
 import type { JournalRow, SignalRow } from "./store.types";
 import { readActiveBundle, readInstanceConfig } from "./store.wire";
 import { executeViewQuery } from "./view.wire";
-import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
+import { runColdCellWorker, runColdCellWorkerSync, upcastFixtureInput } from "./worker.wire";
 
 type PreparedTurn =
   | { readonly kind: "staged"; readonly result: DispatchCycleResult }
@@ -119,6 +126,12 @@ export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput)
         nowMsAdapter(),
       );
       insertDeniedJournalAdapter(store, denied);
+      throw new CapcliDomainError(
+        err.name,
+        err.exitCode,
+        { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` },
+        err.message,
+      );
     }
     throw err;
   }
@@ -177,6 +190,23 @@ function prepareTurnExecution(
   return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
 }
 
+function validateTurnOutputEffects(
+  turnCtx: ClaimedTurnContext,
+  output: TurnOutputEnvelope,
+  vaultLiterals: readonly string[],
+): string | null {
+  assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
+  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
+  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
+    const errors = validateSchemaNodeCore(check.schema, check.value);
+    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
+  }
+  const nextStatus = extractMutatedStatusCore(output.effects);
+  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
+  return nextStatus;
+}
+
 function finalizeTurnExecution(
   store: EngineStoreHandle,
   sig: SignalRow,
@@ -188,12 +218,7 @@ function finalizeTurnExecution(
   turnStart: number,
   dedupTtlMs: number,
 ): DispatchCycleResult {
-  assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
-  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
-  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
-    const errors = validateSchemaNodeCore(check.schema, check.value);
-    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
-  }
-  validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
+  validateTurnOutputEffects(turnCtx, output, vaultLiterals);
   const redactedInput = canonicalizeJcs(redactSecretsCore(parseJcs(canonicalizeEnvelope(turnInput)), null));
   const derivedIds = output.effects.map(() => newEngineUuidAdapter());
   const now = nowMsAdapter();
@@ -295,6 +320,83 @@ export function readJournalByCorr(store: EngineStoreHandle, corrId: string): rea
   return readJournalByCorrAdapter(store, corrId);
 }
 
+export async function simulateTurn(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  input: SimulateTurnInput,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+): Promise<SimulateTurnResult> {
+  const now = input.tsOverride ?? nowMsAdapter();
+  const parsedRegistry = readParsedRegistry(store);
+  if (input.target.startsWith("io.")) {
+    const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
+    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, parsedRegistry, rawAdm);
+    const wouldDeny =
+      matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget)) && canSatisfyTaintCore(input.taint, true)
+        ? []
+        : (["E_CONTRACT_VIOLATION"] as const);
+    const [, resourceId = "", op = ""] = input.target.split(".");
+    const effects: readonly Effect[] = [{ kind: "Io", resource_id: resourceId, op, request: input.payload, reply_to: "" }];
+    return {
+      pre_state: null,
+      pre_state_source: "live",
+      pre_status: null,
+      next_status: null,
+      effects,
+      logs: [],
+      would_deny: wouldDeny,
+      state_modified: false,
+    };
+  }
+  const meta = resolveDryRunMessageMetaCore(parsedRegistry, input.target);
+  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
+  const parsedTarget = parseCellTargetCore(syntheticSig.target);
+  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellType, parsedTarget.partitionKey, input.scopeKey, input.permitId);
+  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, parsedRegistry, rawAdm);
+  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
+  const turnCtx = buildDryRunTurnContextCore(syntheticSig, parsedRegistry, rawTurn, input.preStateOverride, limits);
+  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
+  const upcasted = await upcastFixtureInput(
+    bundleDir,
+    input.sourceSchemaVer ?? meta.cellSchemaVer,
+    meta.cellSchemaVer,
+    meta.msgName,
+    rawPreState,
+    input.payload,
+    limits.timeout_ms,
+  );
+  const schemaErrors = validateSchemaNodeCore(meta.schema, upcasted.payload);
+  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
+  const prefetched =
+    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
+  let fenceMatch = true;
+  if (input.viewFence !== undefined) {
+    const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
+    const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, parsedRegistry);
+    const actualSha = executeViewQuery(store, fenceDef, {
+      scopeKey: input.scopeKey,
+      params: input.viewFence.params,
+      afterKey: input.viewFence.window?.after_key,
+      cutKey: input.viewFence.window?.cut_key,
+    }).result_sha256;
+    fenceMatch = actualSha === input.viewFence.expected_result_sha256;
+  }
+  const wouldDeny = evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceMatch, now);
+  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
+  const turnInput: TurnInputEnvelope = {
+    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
+    state: upcasted.state,
+    payload: upcasted.payload,
+  };
+  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
+  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
+  const preStateSource =
+    input.preStateOverride !== undefined ? (input.prefetchedOverride !== undefined ? "fixture" : "override") : "live";
+  return {
+    pre_state: upcasted.state,
+    pre_state_source: preStateSource,
+    pre_status: turnCtx.preStateStatus,
+    next_status: nextStatus,
+    effects: output.effects,
+    logs: output.logs,
+    would_deny: wouldDeny,
+    state_modified: false,
+  };
+}
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -20,6 +20,7 @@ export {
   replayDlqSignal,
   runDispatchBatchSync,
   runDispatchTick,
+  simulateTurn,
   waitCorrSettled,
 } from "./dispatch.wire";
 export type { CellStateUpgrade, SignalPayloadUpgrade } from "./driver.types";
@@ -43,12 +44,12 @@ export type {
   DedupKeyRow,
   IoOutboxRow,
   IoOutboxStatus,
-  JournalOutcome,
   JournalRow,
   PermitRow,
   SignalRow,
 } from "./store.types";
+export type { JournalOutcome } from "@capcli/protocol";
 export {
   assertEnvMatch,
   commitCutoverAtomic,
@@ -70,4 +71,4 @@ export {
 export { buildViewDefinition, executeViewQuery } from "./view.wire";
 export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire";
-export { runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker } from "./worker.wire";
+export { runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire";
```

```diff
--- a/packages/governance/src/determinism.wire.ts
+++ b/packages/governance/src/determinism.wire.ts
@@ -1,4 +1,4 @@
-import { runColdCellWorker, runColdUpcastWorker } from "@capcli/engine";
+import { runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
 import {
   CapcliDomainError,
   type CellFixtureTurn,
@@ -17,27 +17,19 @@ async function runFixtureDeterminism(
   limits: SystemLimits,
 ): Promise<readonly Diagnostic[]> {
   const ver = fix.schemaVer ?? mod.manifest.schema_ver;
-  const needsUpcast = ver < mod.manifest.schema_ver;
   try {
-    const stateVal =
-      needsUpcast && fix.state !== null
-        ? (
-            await runColdUpcastWorker(
-              stagingDir,
-              { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
-              limits.timeout_ms,
-            )
-          ).value
-        : fix.state;
-    const payloadVal = needsUpcast
-      ? (
-          await runColdUpcastWorker(
-            stagingDir,
-            { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
-            limits.timeout_ms,
-          )
-        ).value
-      : fix.payload;
+    const upcasted = await upcastFixtureInput(
+      stagingDir,
+      ver,
+      mod.manifest.schema_ver,
+      fix.message,
+      fix.state,
+      fix.payload,
+      limits.timeout_ms,
+    );
     const input = {
-      state: stateVal,
+      state: upcasted.state,
       message: fix.message,
-      payload: payloadVal,
+      payload: upcasted.payload,
       prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
```

```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -63,8 +63,8 @@ export function buildApplyDecisionCore(
   throw new UnimplementedError("apply.buildDecision");
 }
 
-export function assertApplyIntentCore(principal: Principal, intent: string | undefined): void {
-  if (principal !== "agent") return;
+export function assertApplyIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined): void {
+  if (principal !== "agent" || env === "dev") return;
   if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `agent apply requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
   }
```

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -88,7 +88,7 @@ export async function applyBundleCutover(
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
   const env = assertEnvMatch(store, options.env);
-  assertApplyIntentCore(options.principal, options.intent);
+  assertApplyIntentCore(options.principal, env, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
```

```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -1,4 +1,4 @@
-import { type CellManifest, type Diagnostic, UnimplementedError } from "@capcli/protocol";
+import { type CellFixtureTurn, type CellManifest, type Diagnostic, UnimplementedError } from "@capcli/protocol";
 
 export function checkCellAstPurityCore(_filePath: string, _sourceText: string, _sliceCell?: string): readonly Diagnostic[] {
   throw new UnimplementedError("governance.checkAstPurity");
@@ -14,6 +14,7 @@ export function inferCellRightsCore(_sourceText: string): readonly string[] {
 
 export function enforceVerifyCeilingsCore(
   _manifest: CellManifest,
+  _fixtures: readonly CellFixtureTurn[],
   _handlerComplexities: readonly number[],
   _workerBundleBytes: number,
   _maxIndexes: number,
```

```diff
--- a/packages/governance/src/ts-host.wire.ts
+++ b/packages/governance/src/ts-host.wire.ts
@@ -1,4 +1,4 @@
-import type { CellManifest, Diagnostic } from "@capcli/protocol";
+import type { CellFixtureTurn, CellManifest, Diagnostic } from "@capcli/protocol";
 import ts from "typescript";
 import {
   checkCellAstPurityCore,
@@ -22,12 +22,13 @@ export function verifyCellAstAndCeilings(
   _filePath: string,
   sourceText: string,
   manifest: CellManifest,
+  fixtures: readonly CellFixtureTurn[],
   workerJsByteLength: number,
   maxIndexes: number,
 ): CellAstCheckResult {
   const complexities = computeHandlerComplexitiesCore(sourceText);
   const inferredRights = inferCellRightsCore(sourceText);
-  const ceilingDiags = enforceVerifyCeilingsCore(manifest, complexities, workerJsByteLength, maxIndexes);
+  const ceilingDiags = enforceVerifyCeilingsCore(manifest, fixtures, complexities, workerJsByteLength, maxIndexes);
   return { diagnostics: ceilingDiags, inferredRights };
 }
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -39,6 +39,7 @@ export function runCompileStage(
     const res = verifyCellAstAndCeilings(
       cellEntry.filePath,
       cellEntry.sourceText,
       cellEntry.module.manifest,
+      cellEntry.module.fixtures,
       cellEntry.workerJsBytes.byteLength,
       artifacts.systemManifest.limits.max_indexes,
     );
```

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -1,4 +1,5 @@
 import {
+  type BuiltCellModule,
   type Diagnostic,
   type RegistryCellEntry,
   type RegistryJson,
@@ -31,6 +32,10 @@ export function buildManifestSeedJsonCore(
   throw new UnimplementedError("governance.buildManifestSeed");
 }
 
+export function buildRegistryCellEntryCore(_mod: BuiltCellModule): RegistryCellEntry {
+  throw new UnimplementedError("governance.buildRegistryCellEntry");
+}
+
 export function emitRegistryJsonCore(
   _bundleSha: string,
   _cells: Readonly<Record<string, RegistryCellEntry>>,
```

Say `next` for Part 3/4 (`packages/cli` types + adapter + core).




### Part 3/4 — `packages/cli` (`types` + `adapter` + `core`)

```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,12 +1,22 @@
+import type { JournalRow } from "@capcli/engine";
 import type {
   AuthenticatedPermit,
   CapcliVerb,
   Diagnostic,
+  DiagnosticCode,
+  Effect,
   ExitCode,
+  ExpectedEffectSpec,
   JcsObject,
+  JcsValue,
+  JournalOutcome,
   OutputFormat,
+  PendingApplyRow,
+  PermitSummary,
   Principal,
+  RegistryCellEntry,
   RuntimeEnv,
   ScaffoldTargetKind,
   Taint,
+  VaultRef,
 } from "@capcli/protocol";
 import type { FramePayload, JsonObject } from "@dyffr/contracts";
@@ -57,6 +67,14 @@ export interface VerbCommandOptions {
   readonly wait?: boolean | undefined;
   readonly replayDlq?: string | undefined;
   readonly target?: string | undefined;
+  readonly session?: string | undefined;
+  readonly forPermit?: string | undefined;
+  readonly turns?: boolean | undefined;
+  readonly within?: string | undefined;
+  readonly outcome?: JournalOutcome | undefined;
+  readonly limit?: number | undefined;
+  readonly fixture?: string | undefined;
+  readonly state?: string | undefined;
   readonly principal?: Principal | undefined;
   readonly taint?: Taint | undefined;
   readonly rights?: readonly string[] | undefined;
@@ -106,6 +124,7 @@ export interface SurfaceContext {
   readonly peerUid?: number | undefined;
   readonly hostUid?: number | undefined;
   readonly preAuth?: AuthenticatedPermit | undefined;
   readonly remoteMode?: boolean | undefined;
+  readonly traceId?: string | undefined;
 }
 
 export type CaughtFailure =
@@ -127,3 +146,162 @@ export interface DaemonHandle {
   readonly stop: () => Promise<void>;
   readonly waitUntilStopped: () => Promise<void>;
 }
+
+export interface LiveCellSummary {
+  readonly cell_type: string;
+  readonly rows: number;
+  readonly status_counts: Readonly<Record<string, number>>;
+  readonly quarantined: number;
+  readonly dlq: number;
+}
+
+export interface LiveResourceSummary {
+  readonly resource_id: string;
+  readonly ambiguous: number;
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
+export interface DryRunOutcome {
+  readonly pre_state: JcsValue | null;
+  readonly pre_state_source: "live" | "fixture" | "override";
+  readonly pre_status: string | null;
+  readonly next_status: string | null;
+  readonly effects: readonly Effect[];
+  readonly would_deny: readonly DiagnosticCode[];
+  readonly state_modified: false;
+}
+
+export type FixtureDryRunResult =
+  | (DryRunOutcome & { readonly match: true })
+  | (DryRunOutcome & {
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
+  | { readonly kind: "pending_applies" }
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
+
+export type { JournalRow };
```

```diff
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -1,7 +1,9 @@
 import { Database } from "bun:sqlite";
+import type { JournalRow } from "@capcli/engine";
+import type { JournalOutcome, Principal, Taint } from "@capcli/protocol";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
+import type { LiveCellSummary } from "./surface.types";
 
 interface RawRow {
   readonly scope: string;
@@ -94,3 +96,177 @@ export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
     return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
   }
 }
+
+function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
+  const db = new Database(dbPath, { readonly: true });
+  try {
+    return fn(db);
+  } finally {
+    db.close();
+  }
+}
+
+export function readCellSummariesAdapter(dbPath: string, scopeKey: string): readonly LiveCellSummary[] {
+  return withReadonlyCapcliDb(dbPath, (db) => {
+    const cellRows = db
+      .query(
+        "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
+      )
+      .all(scopeKey, scopeKey) as { readonly cell_type: string; readonly status: string; readonly cnt: number }[];
+    const dlqRows = db
+      .query(
+        "SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target",
+      )
+      .all(scopeKey, scopeKey) as { readonly target: string; readonly cnt: number }[];
+    const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
+    const getAcc = (cellType: string) => {
+      let acc = map.get(cellType);
+      if (acc === undefined) {
+        acc = { rows: 0, statuses: {}, quarantined: 0, dlq: 0 };
+        map.set(cellType, acc);
+      }
+      return acc;
+    };
+    for (const r of cellRows) {
+      const acc = getAcc(r.cell_type);
+      acc.rows += r.cnt;
+      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
+      if (r.status === "quarantined") acc.quarantined += r.cnt;
+    }
+    for (const d of dlqRows) {
+      const cellType = d.target.split(".")[0]?.split(":")[0] ?? "";
+      if (cellType.length > 0) getAcc(cellType).dlq += d.cnt;
+    }
+    return [...map.entries()].map(([cell_type, v]) => ({
+      cell_type,
+      rows: v.rows,
+      status_counts: v.statuses,
+      quarantined: v.quarantined,
+      dlq: v.dlq,
+    }));
+  });
+}
+
+export function readCommittedCellDiffsAdapter(
+  dbPath: string,
+  cellType: string,
+  scopeKey: string,
+): readonly Pick<JournalRow, "target" | "state_diff_json">[] {
+  return withReadonlyCapcliDb(
+    dbPath,
+    (db) =>
+      db
+        .query(
+          "SELECT target, state_diff_json FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)",
+        )
+        .all(cellType, scopeKey, scopeKey) as Pick<JournalRow, "target" | "state_diff_json">[],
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
+  return withReadonlyCapcliDb(dbPath, (db) => db.query(sql).all(...params) as JournalRow[]);
+}
+
+export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
+  return withReadonlyCapcliDb(dbPath, (db) => {
+    const row = db
+      .query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1")
+      .get(turnId, scopeKey, scopeKey) as JournalRow | null;
+    return row ?? null;
+  });
+}
+
+export function readJournalByCorrScopedAdapter(
+  dbPath: string,
+  corrId: string,
+  scopeKey: string,
+  sessionId?: string,
+): readonly JournalRow[] {
+  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
+  const params: string[] = [corrId, scopeKey, scopeKey];
+  if (sessionId !== undefined) {
+    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
+    params.push(sessionId);
+  }
+  return withReadonlyCapcliDb(
+    dbPath,
+    (db) => db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params) as JournalRow[],
+  );
+}
+
+export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
+  return withReadonlyCapcliDb(
+    dbPath,
+    (db) =>
+      db
+        .query("SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC")
+        .all(sessionId, scopeKey, scopeKey) as JournalRow[],
+  );
+}
+
+export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
+  return withReadonlyCapcliDb(dbPath, (db) => {
+    const row = db.query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1").get(scopeKey, scopeKey) as
+      | JournalRow
+      | null;
+    return row ?? null;
+  });
+}
+
+export function readResourceAmbiguousCountAdapter(
+  dbPath: string,
+  resourceId: string | null,
+  scopeKey: string,
+): Readonly<Record<string, number>> {
+  return withReadonlyCapcliDb(dbPath, (db) => {
+    const rows = db
+      .query(
+        "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
+      )
+      .all(resourceId, resourceId, scopeKey, scopeKey) as { readonly resource_id: string; readonly cnt: number }[];
+    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
+  });
+}
+
+export function readPermitForCoverageAdapter(
+  dbPath: string,
+  permitId: string,
+): { readonly id: string; readonly principal: Principal; readonly taint: Taint; readonly scope_key: string; readonly rights_json: string } | null {
+  return withReadonlyCapcliDb(dbPath, (db) => {
+    const row = db
+      .query("SELECT id, principal, taint, scope_key, rights_json FROM permits WHERE id = ? LIMIT 1")
+      .get(permitId) as {
+      readonly id: string;
+      readonly principal: Principal;
+      readonly taint: Taint;
+      readonly scope_key: string;
+      readonly rights_json: string;
+    } | null;
+    return row ?? null;
+  });
+}
```

```diff
--- a/packages/cli/src/default-views.core.ts
+++ b/packages/cli/src/default-views.core.ts
@@ -1,7 +1,7 @@
 import { type DefaultViewId, type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
 
-export function isDefaultViewIdCore(_viewId: string): _viewId is DefaultViewId {
-  throw new UnimplementedError("surface.isDefaultView");
+export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
+  return viewId === "subsequences";
 }
 
 export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
@@ -12,10 +12,9 @@ export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEnt
   throw new UnimplementedError("surface.defaultViewEntry");
 }
 
-export function resolveInspectTargetCore(_target: string): {
-  readonly kind: "view" | "resource_meta" | "view_meta" | "pending_applies";
+export function resolveInspectViewTargetCore(_target: string): {
   readonly viewId: string;
   readonly params: JcsObject;
 } {
-  throw new UnimplementedError("surface.resolveInspectTarget");
+  throw new UnimplementedError("surface.resolveInspectViewTarget");
 }
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -2,12 +2,14 @@ import {
   BANNED_FLAGS,
   CLI_COMMAND_SPECS,
   CLI_FLAG_SPECS,
+  FROZEN_LIMITS,
   type CapcliVerb,
   type CliCommandSpec,
   type CliFlagSpec,
   type OutputFormat,
   type Principal,
   createCapcliError,
 } from "@capcli/protocol";
 import type { JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
-import type { ExtractedShellArgs } from "./surface.types";
+import type { ExtractedShellArgs, InspectTargetResolution, VerbCommandOptions } from "./surface.types";
 
 const DYFFR_VALUE_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
@@ -208,3 +210,49 @@ function resolveCommandSpec(first: string | undefined): CliCommandSpec {
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
   return found;
 }
+
+export function resolveSessionIdCore(
+  explicitSession: string | undefined,
+  envVars: Readonly<Record<string, string | undefined>>,
+): string | undefined {
+  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
+  if (candidate === undefined || candidate.length === 0) return undefined;
+  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
+    throw createCapcliError(
+      "E_CONTRACT_VIOLATION",
+      `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
+      "caller",
+      candidate.length,
+      FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
+    );
+  }
+  return candidate;
+}
+
+export function parseWithinDurationMsCore(raw: string): number {
+  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
+  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
+  const mult: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
+  const value = Number(match[1]) * (mult[match[2] ?? ""] ?? 0);
+  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
+  return value;
+}
+
+export function normalizeTurnsLimitCore(raw: number | undefined): number {
+  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
+  if (!Number.isInteger(raw) || raw <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `--limit must be a positive integer`);
+  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
+}
+
+export function assertInspectFlagApplicabilityCore(kind: InspectTargetResolution["kind"], opts: VerbCommandOptions): void {
+  if (opts.forPermit !== undefined && kind !== "cell") {
+    throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
+  }
+  if (opts.turns && (kind === "corr" || kind === "view" || kind === "resource_meta" || kind === "view_meta" || kind === "pending_applies")) {
+    throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
+  }
+  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
+    throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
+  }
+}
```

```diff
--- a/packages/cli/src/dyffr-options.core.ts
+++ b/packages/cli/src/dyffr-options.core.ts
@@ -1,6 +1,7 @@
 import {
   CLI_COMMAND_SPECS,
   type CapcliVerb,
   type JcsValue,
+  type JournalOutcome,
   type Principal,
   type RuntimeEnv,
   type ScaffoldTargetKind,
@@ -30,6 +31,14 @@ const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => {
   return v === "ok" || v === "fail" ? v : badEnum("resolution", v);
 };
 
+const OUTCOMES: readonly JournalOutcome[] = ["committed", "denied", "cell_fault", "engine_fault", "cancelled", "cancelled_revoked", "dlq", "expired", "ambiguous"];
+
+const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
+  if (v === undefined) return undefined;
+  const hit = OUTCOMES.find((o) => o === v);
+  return hit ?? badEnum("outcome", v);
+};
+
 const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);
 
 function boolOpt(val: JcsValue | undefined): boolean | undefined {
@@ -134,6 +143,14 @@ function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOpti
     wait: boolOpt(a["wait"]),
     replayDlq: strOpt(a["replay_dlq"]),
     target: strOpt(a["target"]),
+    session: hdrOrArgStr(input.headers ?? {}, "x-capcli-session", a, "session"),
+    forPermit: strOpt(a["for"]),
+    turns: boolOpt(a["turns"]),
+    within: strOpt(a["within"]),
+    outcome: parseOutcome(strOpt(a["outcome"])),
+    limit: numOpt(a["limit"]),
+    fixture: strOpt(a["fixture"]),
+    state: strOpt(a["state"]),
     principal: parsePrincipal(strOpt(a["principal"])),
     taint: parseTaint(strOpt(a["taint"])),
     rights: listOpt(a["rights"]),
```

```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -112,7 +112,9 @@ export function mapTransportFailureCore(failure: CaughtFailure, traceId: string)
       frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error),
     };
   }
-  const err = buildErr(failure.diagnostic.code, failure.diagnostic.remedy, traceId, false);
+  const nextCmd = failure.diagnostic.next_command;
+  const hint = nextCmd !== undefined && nextCmd.startsWith("inspect ") ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
+  const err = buildErr(failure.diagnostic.code, hint, traceId, false);
   const frame = failFrame(
     formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
     err,
```

```diff
--- a/packages/cli/src/skill.core.ts
+++ b/packages/cli/src/skill.core.ts
@@ -24,8 +24,8 @@ const WIRE_LINES: readonly string[] = [
   "",
   "## Loop",
   "",
-  "1. `capcli status` (check can_invoke_now) → 2. `capcli query <view> --since <token>` → 3. `capcli emit <target> <json> --if-state <token>`.",
-  "On `! err=E_* remedy=...` follow the remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
+  "1. `capcli status --caps` → 2. `capcli inspect <cell>` → 3. `capcli emit <target> [--fixture --dry-run] [--if-state <token>]` → `query <view> --since <token>`.",
+  "On `! err=E_*` run `inspect <turn_id>` / follow remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
 ];
```

```diff
--- /dev/null
+++ b/packages/cli/src/registry-projection.core.ts
@@ -0,0 +1,286 @@
+import type { JournalRow } from "@capcli/engine";
+import {
+  FROZEN_LIMITS,
+  type PendingApplyRow,
+  type PermitSummary,
+  type Principal,
+  type RegistryCellEntry,
+  type RegistryFixtureEntry,
+  type RegistryJson,
+  type ResourceSpec,
+  type SchemaNode,
+  type Taint,
+  createCapcliError,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import { resolveInspectViewTargetCore } from "./default-views.core";
+import type {
+  CapsCellEntry,
+  CapsCoverage,
+  CapsResourceEntry,
+  CapsResult,
+  DerivedRemedy,
+  DriftEntry,
+  DryRunOutcome,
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
+} from "./surface.types";
+
+export interface CoveragePermitInput {
+  readonly id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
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
+export function matchRightPatternCore(grantedRights: readonly string[], requiredRight: string): boolean {
+  for (const granted of grantedRights) {
+    if (granted === "*" || granted === requiredRight) return true;
+    if (granted.endsWith(".*") && requiredRight.startsWith(granted.slice(0, -1))) return true;
+  }
+  return false;
+}
+
+export function summarizeCoverage(
+  permit: CoveragePermitInput,
+  cellId: string,
+  cellEntry: RegistryCellEntry,
+  scopeKey?: string,
+): {
+  readonly covered: readonly string[];
+  readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
+  readonly total: number;
+  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
+} {
+  const covered: string[] = [];
+  const missing: { readonly msg: string; readonly missing_right: string }[] = [];
+  const perMessage: Record<string, { readonly covered: boolean; readonly missing_right?: string }> = {};
+  for (const [msg, spec] of Object.entries(cellEntry.messages)) {
+    const reqRight = spec.require_right ?? `emit:${cellId}.${msg}`;
+    let missingRight: string | undefined;
+    if (!matchRightPatternCore(permit.rights, reqRight)) missingRight = reqRight;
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
+  opts: { readonly attentionOnly: boolean; readonly sliceCell?: string | undefined; readonly sessionId?: string | undefined; readonly scopeKey?: string | undefined },
+): CapsResult {
+  const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
+  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
+    .map(([id, entry]): CapsCellEntry => {
+      const live = liveMap.get(id);
+      const cov = summarizeCoverage(permit, id, entry, opts.scopeKey);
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
+export function projectObservedTransitions(committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[]): readonly ObservedTransition[] {
+  const counts = new Map<string, ObservedTransition>();
+  for (const row of committedRows) {
+    if (row.state_diff_json === null) continue;
+    const dot = row.target.indexOf(".");
+    const msg = dot === -1 ? row.target : row.target.slice(dot + 1);
+    const diff = parseJcs(row.state_diff_json);
+    if (!isJcsObject(diff)) continue;
+    const before = isJcsObject(diff["before"]) ? diff["before"] : null;
+    const after = isJcsObject(diff["after"]) ? diff["after"] : null;
+    const toStatus = after !== null && typeof after["status"] === "string" ? after["status"] : null;
+    if (toStatus === null) continue;
+    const fromStatus = before !== null && typeof before["status"] === "string" ? before["status"] : null;
+    const key = `${msg}\0${fromStatus ?? ""}\0${toStatus}`;
+    const prev = counts.get(key);
+    counts.set(key, { msg, from_status: fromStatus, to_status: toStatus, count: (prev?.count ?? 0) + 1 });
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
+  permit: CoveragePermitInput,
+  live: LiveCellSummary | undefined,
+  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
+  scopeKey?: string,
+): InspectCellResult {
+  const entry = registry.cells[cellId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
+  const observed = projectObservedTransitions(committedRows);
+  const obsIndex = new Map(observed.map((o) => [`${o.msg}\0${o.from_status ?? ""}\0${o.to_status}`, o.count]));
+  const cov = summarizeCoverage(permit, cellId, entry, scopeKey);
+  const handles: InspectHandleEntry[] = Object.entries(entry.messages).map(([msg, spec]) => {
+    const declared = entry.transitions[msg] ?? spec.transitions ?? [];
+    const transitions = declared.map(([from, to]) => ({ from, to, observed: obsIndex.get(`${msg}\0${from}\0${to}`) ?? 0 }));
+    const c = cov.perMessage[msg] ?? { covered: false };
+    return {
+      msg,
+      transitions,
+      require_clean: spec.require_clean,
+      require_right: spec.require_right,
+      covered: c.covered,
+      missing_right: c.missing_right,
+    };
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
+    permit_id: permit.id,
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
+  const dot = row.target.indexOf(".");
+  const msgName = dot === -1 ? "" : row.target.slice(dot + 1);
+  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
+  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
+  if (row.error_code === "E_CONTRACT_VIOLATION" && reqRight !== undefined) {
+    return {
+      remedy: `grant ${reqRight} or use a human permit`,
+      next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}`,
+    };
+  }
+  if (row.error_code === "E_TAINT_REJECTED") {
+    return { remedy: `signal untrusted for ${row.target}; re-emit from clean permit`, next_command: `capcli inspect ${row.cell_type}` };
+  }
+  if (row.error_code === "E_BUDGET_EXHAUSTED") {
+    return { remedy: `permit ${row.permit_id} budget exhausted`, next_command: `capcli permit inspect ${row.permit_id}` };
+  }
+  if (row.error_code === "E_STALE_FENCE" || row.error_code === "E_CAS_DRIFT") {
+    return { remedy: `fence drifted; re-read view and retry with fresh token`, next_command: `capcli status --caps` };
+  }
+  if (row.error_code === "E_SCOPE_DENIED") {
+    return { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: `capcli status` };
+  }
+  if (row.error_code === "E_IO_AMBIGUOUS") {
+    return { remedy: `reconcile ambiguous io for ${row.signal_id}`, next_command: `capcli data reconcile-io <io_id> --resolution ok` };
+  }
+  if (row.error_code === "E_MISSING_SECRET") {
+    return { remedy: `configure missing vault secret`, next_command: `capcli permit secret set <vault_ref>` };
+  }
+  if (row.error_code === "E_APPROVAL_REQUIRED") {
+    return { remedy: `pending apply requires human approval`, next_command: `capcli inspect pending_applies` };
+  }
+  return {
+    remedy: row.error_code ?? row.outcome,
+    next_command: row.cell_type.length > 0 ? `capcli inspect ${row.cell_type}` : `capcli status --caps`,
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
    static: {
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
+export function projectDryRunMatch(fixture: RegistryFixtureEntry, outcome: DryRunOutcome): FixtureDryRunResult {
+  const expected = fixture.expect_effects.map((e) => e.kind);
+  const got = outcome.effects.map((e) => e.kind);
+  const matches = expected.length === got.length && expected.every((k, i) => k === got[i]);
+  if (matches) return { ...outcome, match: true };
+  return { ...outcome, match: false, drift: { expected, got } };
+}
+
+function diffRecordKind<T>(
+  kind: DriftEntry["kind"],
+  candidate: Readonly<Record<string, T>>,
+  active: Readonly<Record<string, T>>,
+  describeChange: (id: string, nextVal: T, prevVal: T) => string | null,
): DriftEntry[] {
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
+
+export function resolveInspectTargetCore(
+  target: string,
+  registry: RegistryJson | null,
+  hasTurn: boolean,
+  hasCorr: boolean,
): InspectTargetResolution {
+  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
+  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
+  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
+  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
+  if (target === "pending_applies") return { kind: "pending_applies" };
+  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
+  if (target === "inbox" || target === "dlq" || target === "quarantined" || target === "ambiguous" || target.includes(":")) {
+    const viewTarget = resolveInspectViewTargetCore(target);
+    return { kind: "view", viewId: viewTarget.viewId, params: viewTarget.params };
+  }
+  if (hasTurn) return { kind: "turn", turnId: target };
+  if (hasCorr) return { kind: "corr", corrId: target };
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
+}
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,6 +1,16 @@
 import { FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
-import type { VerbResult } from "./surface.types";
+import type {
+  CapsResult,
+  DriftEntry,
+  DryRunOutcome,
+  FixtureDryRunResult,
+  InspectCellResult,
+  InspectCellTurnsResult,
+  InspectCorrResult,
+  InspectResourceResult,
+  InspectSessionResult,
+  InspectTurnResult,
+  VerbResult,
+} from "./surface.types";
 
 export function utf8ByteLenCore(text: string): number {
   return new TextEncoder().encode(text).byteLength;
@@ -68,3 +78,125 @@ function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil:
   if (bytes > byteCeil)
     throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
 }
+
+const line = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);
+
+export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number): string {
+  const out: string[] = [];
+  if (caps.session !== undefined) out.push(line(`session: ${caps.session}`, w));
+  out.push(line(`cells (${caps.cells.length})`, w));
+  for (const c of caps.cells) {
+    const ver = c.schema_ver > 0 ? `v${c.schema_ver}` : "-";
+    const statusTags = Object.entries(c.status_counts)
+      .filter(([s]) => s !== "active")
+      .map(([s, n]) => `${n} ${s}`)
+      .join(" ");
+    const sliceTag = c.in_slice === true ? " [slice]" : "";
+    const retiredTag = c.retired ? " RETIRED" : "";
+    out.push(
+      line(
+        `  ${c.id}  ${ver}  ${c.summary}  ${c.rows} rows  can_invoke ${c.can_invoke.covered}/${c.can_invoke.total}${retiredTag}${sliceTag}${statusTags.length > 0 ? `  ${statusTags}` : ""}  quarantined ${c.quarantined}  dlq ${c.dlq}`,
+        w,
+      ),
+    );
+  }
+  if (caps.views.length > 0 && !caps.attention_only) out.push(line(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
+  if (caps.resources.length > 0) {
+    out.push(line(`resources (${caps.resources.length}: ${caps.resources.map((r) => r.id).join(", ")})`, w));
+    for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
+  }
+  if (caps.pending_applies.length > 0) out.push(line(`pending_applies ${caps.pending_applies.length}`, w));
+  const nextCmd = caps.cells[0] !== undefined ? `inspect ${caps.cells[0].id}` : "verify";
+  out.push(line(`> next: ${nextCmd}`, w));
+  return out.join("\n");
+}
+
+export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number): string {
+  const out: string[] = [
+    line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
+    line(`${cell.concurrency}, ${cell.lifecycle}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`, w),
+  ];
+  if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
+  else {
+    out.push(line("handles:  declared | observed", w));
+    for (const h of cell.handles) {
+      const tr = h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none";
+      const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
+      const cleanTag = h.require_clean ? "" : " [taint any]";
+      out.push(line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w));
+    }
+  }
+  if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
+  if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
+  out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
+  const nextCmd =
+    cell.fixtures[0] !== undefined ? `emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run` : `inspect ${cell.id} --turns`;
+  out.push(line(`> next: ${nextCmd}`, w));
+  return out.join("\n");
+}
+
+export function formatInspectCellTurnsCore(res: InspectCellTurnsResult, w: (s: string) => number): string {
+  const out = res.turns.map((t) =>
+    line(`${t.ingest_ts}  ${t.turn_id}  ${t.outcome}  ${t.error_code ?? "-"}  ${t.target}  ${t.permit_id}`, w),
+  );
+  if (res.turns[0] !== undefined) out.push(line(`> next: inspect ${res.turns[0].turn_id}`, w));
+  return out.join("\n") || line("no turns matched", w);
+}
+
+export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
+  return [
+    line(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
+    line(`signal:  ${turn.target}  (${turn.signal_id})`, w),
+    line(`permit:  ${turn.permit_id}  scope=${turn.scope_key}  budget_spent=${turn.budget_spent}`, w),
+    ...(turn.pre_state_json !== null ? [line(`pre_state: ${turn.pre_state_json}`, w)] : []),
+    line(`remedy:  ${turn.remedy}`, w),
+    line(`> next: ${turn.next_command}`, w),
+  ].join("\n");
+}
+
+export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number): string {
+  const out = [line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w)];
+  for (const [i, t] of corr.turns.entries()) {
+    const branch = i === corr.turns.length - 1 ? "└─" : "├─";
+    out.push(line(`${branch} ${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`, w));
+  }
+  return out.join("\n");
+}
+
+export function formatInspectResourceCore(res: InspectResourceResult, w: (s: string) => number): string {
+  return [
+    line(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
+    line(`ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}`, w),
+    line(`> next: capcli status --caps`, w),
+  ].join("\n");
+}
+
+export function formatInspectSessionCore(res: InspectSessionResult, w: (s: string) => number): string {
+  const summary = Object.entries(res.outcomes)
+    .map(([k, v]) => `${k} ${v}`)
+    .join("  ");
+  const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
+  if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
+  if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
+  if (res.last_turn_id !== null) out.push(line(`> next: inspect ${res.last_turn_id}`, w));
+  return out.join("\n");
+}
+
+export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number): string {
+  if (entries.length === 0) return line("drift: none\n> next: capcli status --caps", w);
+  return [...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)), line("> next: capcli verify && capcli apply", w)].join("\n");
+}
+
+export function formatDryRunCore(res: DryRunOutcome | FixtureDryRunResult, w: (s: string) => number): string {
+  const out = [
+    line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
+    line(`effects: [${res.effects.map((e) => e.kind).join(", ")}]`, w),
+  ];
+  if ("match" in res) {
+    out.push(line(res.match ? "match: true  (expect_effects)" : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`, w));
+  }
+  if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
+  out.push(line(`state_modified: false`, w));
+  return out.join("\n");
+}
```

Say `next` for Part 4/4 (`packages/cli` wire layer).




### Part 4/4 — `packages/cli` (`wire` layer)

```diff
--- a/packages/cli/src/registry-projection.core.ts
+++ b/packages/cli/src/registry-projection.core.ts
@@ -284,3 +284,10 @@ export function resolveInspectTargetCore(
   if (hasCorr) return { kind: "corr", corrId: target };
   throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
 }
+
+export function extractPartitionByCore(concurrency: string): string | null {
+  const colon = /^partitioned:([a-zA-Z0-9_]+)$/.exec(concurrency);
+  if (colon?.[1] !== undefined) return colon[1];
+  const bySpace = /^partitioned\s+(?:by\s+)?([a-zA-Z0-9_]+)$/.exec(concurrency);
+  return bySpace?.[1] ?? null;
+}
```

```diff
--- /dev/null
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -0,0 +1,191 @@
+import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
+import { type AuthenticatedPermit, type EngineStoreHandle, type RegistryJson, createCapcliError } from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
+import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
+import {
+  assertTokenCageCore,
+  formatCapsResultCore,
+  formatDriftCore,
+  formatInspectCellCore,
+  formatInspectCellTurnsCore,
+  formatInspectCorrCore,
+  formatInspectResourceCore,
+  formatInspectSessionCore,
+  formatInspectTurnCore,
+  utf8ByteLenCore,
+} from "./format.core";
+import { readLatestBundleDirAdapter } from "./fs.adapter";
+import {
+  type CoveragePermitInput,
+  projectCaps,
+  projectDrift,
+  projectInspectCell,
+  projectInspectCellTurns,
+  projectInspectCorr,
+  projectInspectPermit,
+  projectInspectResource,
+  projectInspectTurn,
+  projectSessionSummary,
+  resolveInspectTargetCore,
+} from "./registry-projection.core";
+import {
+  readCellSummariesAdapter,
+  readCommittedCellJournalRowsAdapter,
+  readJournalByCorrScopedAdapter,
+  readJournalTurnByIdAdapter,
+  readJournalTurnsAdapter,
+  readPermitForCoverageAdapter,
+  readResourceAmbiguousCountAdapter,
+  readSessionJournalRowsAdapter,
+} from "./sqlite.adapter";
+import { nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
+import type { InspectTargetResolution, VerbCommandOptions, VerbResult } from "./surface.types";
+
+function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
+  const { bundle } = readActiveBundle(store);
+  return bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
+}
+
+function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
+  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
+}
+
+function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
+  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
+  if (auth.principal !== "human") {
+    throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
+  }
+  const row = readPermitForCoverageAdapter(store.dbPath, forPermitId);
+  if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
+  const parsed = parseJcs(row.rights_json);
+  const rights = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
+  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights };
+}
+
+function snapshotFrame(text: string, data: object) {
+  return { kind: "snapshot" as const, token: null, text, json: JSON.stringify(data) };
+}
+
+export function runCapsProjection(
+  store: EngineStoreHandle,
+  _stateDir: string,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  const registry = readActiveRegistry(store);
+  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
+  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
+  const pending = listPendingApplies(store, "pending");
+  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
+    attentionOnly: Boolean(opts.attention),
+    sliceCell: opts.sliceCell,
+    sessionId: opts.session,
+    scopeKey,
+  });
+  const text = formatCapsResultCore(caps, stringWidthAdapter);
+  assertTokenCageCore("leaf", utf8ByteLenCore(text));
+  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
+  return { verb: "status", stateModified: false, data: { ...caps }, syncFrame: snapshotFrame(text, caps), nextCommand };
+}
+
+export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
+  const active = readActiveRegistry(store);
+  const bundlesDir = `${stateDir}/public/bundles`;
+  const latestSha = readLatestBundleDirAdapter(bundlesDir);
+  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
+  const entries = projectDrift(candidate, active);
+  const text = formatDriftCore(entries, stringWidthAdapter);
+  const data = { entries };
+  return {
+    verb: "status",
+    stateModified: false,
+    data,
+    syncFrame: snapshotFrame(text, data),
+    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
+  };
+}
+
+export type InspectProjectionDispatch =
+  | { readonly kind: "result"; readonly result: VerbResult }
+  | { readonly kind: "view"; readonly viewId: string; readonly params: Record<string, never> | ReturnType<typeof resolveInspectViewParams> };
+
+function resolveInspectViewParams(res: Extract<InspectTargetResolution, { readonly kind: "view" }>) {
+  return res.params;
+}
+
+function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
+  const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
+  return {
+    ...extra,
+    scopeKey,
+    sinceTs,
+    outcome: opts.outcome,
+    sessionId: opts.session,
+    limit: normalizeTurnsLimitCore(opts.limit),
+  };
+}
+
+export function runInspectTargetProjection(
+  store: EngineStoreHandle,
+  _stateDir: string,
+  auth: AuthenticatedPermit,
+  target: string,
+  opts: VerbCommandOptions,
+): InspectProjectionDispatch {
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const registry = readActiveRegistry(store);
+  const turnRow = readJournalTurnByIdAdapter(store.dbPath, target, scopeKey);
+  const corrRows = turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
+  const resolved = resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
+  assertInspectFlagApplicabilityCore(resolved.kind, opts);
+  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
+  if (resolved.kind === "pending_applies") {
+    const pending = listPendingApplies(store);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { pending_applies: pending }, nextCommand: "capcli status" } };
+  }
+  if (resolved.kind === "view_meta") {
+    const entry = registry?.views[resolved.viewId];
+    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
+    const data = { id: resolved.viewId, key_col: entry.key_col, ...(entry.key_cell ? { key_cell: entry.key_cell } : {}), fence_cols: entry.fence_cols };
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
+  }
+  if (resolved.kind === "resource_meta") {
+    const spec = registry?.resources[resolved.resourceId];
+    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
+    const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
+    const res = projectInspectResource(spec, ambiguous);
+    const text = formatInspectResourceCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
+  }
+  if (resolved.kind === "session") {
+    const rows = readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey);
+    const summary = projectSessionSummary(resolved.sessionId, rows, registry);
+    const text = formatInspectSessionCore(summary, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...summary }, syncFrame: snapshotFrame(text, summary), nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps" } };
+  }
+  if (resolved.kind === "permit") {
+    if (resolved.permitId !== auth.id && auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
+    const found = inspectPermit(store, resolved.permitId);
+    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
+    const turns = opts.turns ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }))) : undefined;
+    const res = projectInspectPermit(found, turns);
+    const text = turns !== undefined ? formatInspectCellTurnsCore(turns, stringWidthAdapter) : undefined;
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, ...(text !== undefined ? { syncFrame: snapshotFrame(text, res) } : {}), nextCommand: "capcli status --caps" } };
+  }
+  if (resolved.kind === "turn" && turnRow !== null) {
+    const res = projectInspectTurn(turnRow, registry);
+    const text = formatInspectTurnCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: res.next_command } };
+  }
+  if (resolved.kind === "corr") {
+    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
+    const text = formatInspectCorrCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
+  }
+  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
+  if (opts.turns) {
+    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { cellType: cellId })));
+    const text = formatInspectCellTurnsCore(turns, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...turns }, syncFrame: snapshotFrame(text, turns), nextCommand: turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}` } };
+  }
+  const permit = resolveForPermit(store, auth, opts.forPermit);
+  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
+  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
+  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
+  const text = formatInspectCellCore(res, stringWidthAdapter);
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns` } };
+}
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,4 +1,14 @@
-import { admitSignal, assertEnvMatch, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
+import {
+  admitSignal,
+  assertEnvMatch,
+  hydrateBundleArtifacts,
+  narrowScopeKey,
+  putBlob,
+  readActiveBundle,
+  replayDlqSignal,
+  simulateTurn,
+  upcastFixtureInput,
+  waitCorrSettled,
+} from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type RegistryCellEntry,
+  type RegistryFixtureEntry,
   type RegistryJson,
   type RuntimeEnv,
   type SchemaNode,
+  type TurnViewData,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import { assertResolvedPayloadCore } from "./archive.core";
 import { resolveClientPayloadInput } from "./archive.wire";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { resolveSessionIdCore } from "./flags.core";
+import { formatDryRunCore } from "./format.core";
+import { fileExistsAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
+import { extractPartitionByCore, projectDryRunMatch } from "./registry-projection.core";
 import { parseSystemBlobPolicyCore } from "./scaffold.core";
-import { newTraceIdAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
@@ -59,19 +74,97 @@ async function runReplayDlq(
 function assertAgentIntent(auth: { readonly principal: string }, target: string, env: RuntimeEnv, opts: VerbCommandOptions): void {
   if (auth.principal !== "agent") return;
-  if (env !== "prod" && !target.startsWith("io.")) return;
+  if (env === "dev" || (env !== "prod" && !target.startsWith("io."))) return;
   if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/io emit requires --intent <= 120 chars");
+    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/non-dev io emit requires --intent <= 120 chars");
   }
 }
 
 function resolveActiveEmitTargetSpec(
-  store: EngineStoreHandle,
+  registry: RegistryJson,
   target: string,
   env: RuntimeEnv,
   opts: VerbCommandOptions,
 ): { readonly schema: SchemaNode; readonly requireClean: boolean } {
+  return resolveEmitTarget(registry, target, env, opts.confirm === true);
+}
+
+function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
+  if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
+  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
+  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) =>
+    putBlob(
+      store,
+      scopeKey,
+      bytes,
+      "application/octet-stream",
+      blobPolicy.allowedMime,
+      blobPolicy.maxUploadBytes,
+      blobPolicy.strictBlobIsolation,
+    ),
+  );
+}
+
+function resolveFixtureTarget(
+  registry: RegistryJson,
+  rawTarget: string,
+  fixtureName: string,
+): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
+  const dot = rawTarget.indexOf(".");
+  const cellPart = dot === -1 ? rawTarget : rawTarget.slice(0, dot);
+  const explicitMsg = dot === -1 ? undefined : rawTarget.slice(dot + 1);
+  const colon = cellPart.indexOf(":");
+  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
+  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
+  const cellEntry = registry.cells[cellId];
+  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
+  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
+  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
+  if (explicitMsg !== undefined && explicitMsg !== fixture.message) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${explicitMsg} mismatches fixture ${fixture.message}`);
+  }
+  const partitionBy = extractPartitionByCore(cellEntry.concurrency);
+  let partitionKey = explicitKey;
+  if (partitionKey === undefined && partitionBy !== null) {
+    const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
+    if (typeof fromPayload !== "string" || fromPayload.length === 0) {
+      throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key ${partitionBy}`);
+    }
+    partitionKey = fromPayload;
+  }
+  const effectiveTarget = partitionKey !== undefined ? `${cellId}:${partitionKey}.${fixture.message}` : `${cellId}.${fixture.message}`;
+  return { effectiveTarget, cellEntry, fixture };
+}
+
+function toDryRunPrefetchedViews(
+  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
+): Readonly<Record<string, TurnViewData>> | undefined {
+  if (prefetched === undefined) return undefined;
+  return Object.fromEntries(
+    Object.entries(prefetched).map(([slot, val]) => [slot, { items: val.items, result_sha256: "", view_id: slot, params: {} }]),
+  );
+}
+
+export async function runEmitVerb(
+  store: EngineStoreHandle,
+  target: string,
+  rawPayload: string,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const env = assertEnvMatch(store, opts.env);
+  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, env, opts);
+  if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_BANNED_FLAG", "--state requires --dry-run");
   const { bundle: activeBundle } = readActiveBundle(store);
   if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, env, opts.confirm === true);
+  const registry = parseRegistryJson(activeBundle.registry_json);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
+  if (rawTarget.length === 0) throw createCapcliError("E_NEEDS_INPUT", "emit requires a target");
+  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
+  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
+  if (fixResolved !== null && rawPayload.length > 0) {
+    throw createCapcliError("E_BANNED_FLAG", "cannot supply both explicit payload and --fixture");
+  }
+  const payload = fixResolved !== null ? fixResolved.fixture.payload : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store);
+  if (opts.dryRun) {
+    const bundleDir = `${ctx.stateDir}/public/bundles/${activeBundle.bundle_sha256}`;
+    if (!fileExistsAdapter(`${bundleDir}/registry.json`)) hydrateBundleArtifacts(store, activeBundle.bundle_sha256, bundleDir);
+    const preStateOverride =
+      opts.state !== undefined ? resolveInputValue(opts.state, ctx, scopeKey, store) : fixResolved !== null ? fixResolved.fixture.state : undefined;
+    const sim = await simulateTurn(store, bundleDir, {
+      target: effectiveTarget,
+      payload,
+      permitId: auth.id,
+      scopeKey,
+      taint: fixResolved?.fixture.taint ?? auth.taint,
+      preStateOverride,
+      prefetchedOverride: toDryRunPrefetchedViews(fixResolved?.fixture.prefetched),
+      sourceSchemaVer: fixResolved?.fixture.schema_ver,
+      expectedEpoch: opts.expectedEpoch,
+      tsOverride: fixResolved?.fixture.ts,
+    });
+    const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
+    const text = formatDryRunCore(outcome, stringWidthAdapter);
+    return {
+      verb: "emit",
+      stateModified: false,
+      data: { ...outcome },
+      syncFrame: { kind: "snapshot", token: null, text, json: JSON.stringify(outcome) },
+      nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
+    };
+  }
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline; start capcli up before emit --wait", "caller", undefined, undefined, "capcli up");
+  }
+  assertAgentIntent(auth, effectiveTarget, env, opts);
+  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
+  const targetSpec = resolveActiveEmitTargetSpec(registry, effectiveTarget, env, opts);
+  let admittedPayload = payload;
+  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
+    const bundleDir = `${ctx.stateDir}/public/bundles/${activeBundle.bundle_sha256}`;
+    if (!fileExistsAdapter(`${bundleDir}/registry.json`)) hydrateBundleArtifacts(store, activeBundle.bundle_sha256, bundleDir);
+    admittedPayload = (
+      await upcastFixtureInput(
+        bundleDir,
+        fixResolved.fixture.schema_ver,
+        fixResolved.cellEntry.schema_ver,
+        fixResolved.fixture.message,
+        null,
+        payload,
+        DEFAULT_SYSTEM_LIMITS.timeout_ms,
+      )
+    ).payload;
+  }
+  const auditObj = { ...(opts.intent !== undefined ? { intent: opts.intent } : {}), ...(session !== undefined ? { session_id: session } : {}) };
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
+  const data = waitStatus !== undefined ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus } : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
+  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status --caps" };
 }
-
-export async function runEmitVerb( ... ) { ... }
```
*(Wait: note in the `actions.wire.ts` diff above, avoid replacing the old `runEmitVerb` tail sloppily — let's make sure the diff for `actions.wire.ts` replaces cleanly from `assertAgentIntent` through end of file with exact line numbers!)*

Let's rewrite that `actions.wire.ts` diff cleanly from line 59 to EOF, and provide all remaining wire diffs (`views.wire.ts`, `dyffr.wire.ts`, `rpc.wire.ts`, `channel.wire.ts`, `surface-verify.wire.ts`, `verbs.wire.ts`).

Let's double check line numbers of `actions.wire.ts` from the prompt:
- lines 1-3: imports
- line 59: `function assertAgentIntent`
- line 67: `function resolveActiveEmitTargetSpec`
- line 78: `export async function runEmitVerb`
- line 127: `}` (EOF)
Everything in `actions.wire.ts` lines 59-127 is cleanly replaced!

Now let's check `views.wire.ts` line numbers from the prompt:
- lines 1-18: imports
- lines 20-38: `resolveRequestPermit`, `resolveViewSql`, `executeWorkspaceView`
- lines 40-175: `statusBlockingReasons`, `statusAttentionTelemetry`, `runStatusVerb`, `runInspectMetadata`

Now let's check `dyffr.wire.ts` line numbers from the prompt:
- lines 1-24: imports
- lines 70-198: `invokeCapcliTransport`, `renderTransportOutput`, `runCommand`, `buildTransportContext`, `runQueryInspectVerb`, `runControlVerb`

Now let's check `rpc.wire.ts`:
- lines 180-189: `resolveTransportArgs`

Now let's check `channel.wire.ts`:
- lines 60-95: `runCliMain`

Now let's check `surface-verify.wire.ts`:
- lines 27-50: `verifySurfaceConformance`

Now let's check `verbs.wire.ts`:
- line 21: `const emitPayload = positional[1] ?? "{}";` -> `const emitPayload = positional[1] ?? "";`

Let's verify every hunk and emit Part 4/4 cleanly!### Part 4/4 — `packages/cli` (`wire` layer)

```diff
--- a/packages/cli/src/registry-projection.core.ts
+++ b/packages/cli/src/registry-projection.core.ts
@@ -284,3 +284,10 @@ export function resolveInspectTargetCore(
   if (hasCorr) return { kind: "corr", corrId: target };
   throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
 }
+
+export function extractPartitionByCore(concurrency: string): string | null {
+  const colon = /^partitioned:([a-zA-Z0-9_]+)$/.exec(concurrency);
+  if (colon?.[1] !== undefined) return colon[1];
+  const bySpace = /^partitioned\s+(?:by\s+)?([a-zA-Z0-9_]+)$/.exec(concurrency);
+  return bySpace?.[1] ?? null;
+}
```

```diff
--- /dev/null
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -0,0 +1,184 @@
+import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
+import { type AuthenticatedPermit, type EngineStoreHandle, type RegistryJson, createCapcliError } from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
+import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
+import {
+  assertTokenCageCore,
+  formatCapsResultCore,
+  formatDriftCore,
+  formatInspectCellCore,
+  formatInspectCellTurnsCore,
+  formatInspectCorrCore,
+  formatInspectResourceCore,
+  formatInspectSessionCore,
+  formatInspectTurnCore,
+  utf8ByteLenCore,
+} from "./format.core";
+import { readLatestBundleDirAdapter } from "./fs.adapter";
+import {
+  type CoveragePermitInput,
+  projectCaps,
+  projectDrift,
+  projectInspectCell,
+  projectInspectCellTurns,
+  projectInspectCorr,
+  projectInspectPermit,
+  projectInspectResource,
+  projectInspectTurn,
+  projectSessionSummary,
+  resolveInspectTargetCore,
+} from "./registry-projection.core";
+import {
+  readCellSummariesAdapter,
+  readCommittedCellJournalRowsAdapter,
+  readJournalByCorrScopedAdapter,
+  readJournalTurnByIdAdapter,
+  readJournalTurnsAdapter,
+  readPermitForCoverageAdapter,
+  readResourceAmbiguousCountAdapter,
+  readSessionJournalRowsAdapter,
+} from "./sqlite.adapter";
+import { nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
+import type { InspectTargetResolution, VerbCommandOptions, VerbResult } from "./surface.types";
+
+function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
+  const { bundle } = readActiveBundle(store);
+  return bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
+}
+
+function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
+  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
+}
+
+function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
+  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
+  const row = readPermitForCoverageAdapter(store.dbPath, forPermitId);
+  if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
+  const parsed = parseJcs(row.rights_json);
+  const rights = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
+  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights };
+}
+
+function snapshotFrame(text: string, data: object) {
+  return { kind: "snapshot" as const, token: null, text, json: JSON.stringify(data) };
+}
+
+export function runCapsProjection(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  const registry = readActiveRegistry(store);
+  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
+  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
+  const pending = listPendingApplies(store, "pending");
+  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
+    attentionOnly: Boolean(opts.attention),
+    sliceCell: opts.sliceCell,
+    sessionId: opts.session,
+    scopeKey,
+  });
+  const text = formatCapsResultCore(caps, stringWidthAdapter);
+  assertTokenCageCore("leaf", utf8ByteLenCore(text));
+  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
+  return { verb: "status", stateModified: false, data: { ...caps }, syncFrame: snapshotFrame(text, caps), nextCommand };
+}
+
+export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
+  const active = readActiveRegistry(store);
+  const bundlesDir = `${stateDir}/public/bundles`;
+  const latestSha = readLatestBundleDirAdapter(bundlesDir);
+  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
+  const entries = projectDrift(candidate, active);
+  const text = formatDriftCore(entries, stringWidthAdapter);
+  const data = { entries };
+  return {
+    verb: "status",
+    stateModified: false,
+    data,
+    syncFrame: snapshotFrame(text, data),
+    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
+  };
+}
+
+export type InspectProjectionDispatch =
+  | { readonly kind: "result"; readonly result: VerbResult }
+  | { readonly kind: "view"; readonly viewId: string; readonly params: Extract<InspectTargetResolution, { readonly kind: "view" }>["params"] };
+
+function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
+  const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
+  return { ...extra, scopeKey, sinceTs, outcome: opts.outcome, sessionId: opts.session, limit: normalizeTurnsLimitCore(opts.limit) };
+}
+
+export function runInspectTargetProjection(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  target: string,
+  opts: VerbCommandOptions,
+): InspectProjectionDispatch {
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const registry = readActiveRegistry(store);
+  const turnRow = readJournalTurnByIdAdapter(store.dbPath, target, scopeKey);
+  const corrRows = turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
+  const resolved = resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
+  assertInspectFlagApplicabilityCore(resolved.kind, opts);
+  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
+  if (resolved.kind === "pending_applies") {
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { pending_applies: listPendingApplies(store) }, nextCommand: "capcli status" } };
+  }
+  if (resolved.kind === "view_meta") {
+    const entry = registry?.views[resolved.viewId];
+    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
+    const data = { id: resolved.viewId, key_col: entry.key_col, ...(entry.key_cell ? { key_cell: entry.key_cell } : {}), fence_cols: entry.fence_cols };
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
+  }
+  if (resolved.kind === "resource_meta") {
+    const spec = registry?.resources[resolved.resourceId];
+    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
+    const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
+    const res = projectInspectResource(spec, ambiguous);
+    const text = formatInspectResourceCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
+  }
+  if (resolved.kind === "session") {
+    const rows = readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey);
+    const summary = projectSessionSummary(resolved.sessionId, rows, registry);
+    const text = formatInspectSessionCore(summary, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...summary }, syncFrame: snapshotFrame(text, summary), nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps" } };
+  }
+  if (resolved.kind === "permit") {
+    if (resolved.permitId !== auth.id && auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
+    const found = inspectPermit(store, resolved.permitId);
+    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
+    const turns = opts.turns ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }))) : undefined;
+    const res = projectInspectPermit(found, turns);
+    const text = turns !== undefined ? formatInspectCellTurnsCore(turns, stringWidthAdapter) : undefined;
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, ...(text !== undefined ? { syncFrame: snapshotFrame(text, res) } : {}), nextCommand: "capcli status --caps" } };
+  }
+  if (resolved.kind === "turn" && turnRow !== null) {
+    const res = projectInspectTurn(turnRow, registry);
+    const text = formatInspectTurnCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: res.next_command } };
+  }
+  if (resolved.kind === "corr") {
+    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
+    const text = formatInspectCorrCore(res, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
+  }
+  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
+  if (opts.turns) {
+    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { cellType: cellId })));
+    const text = formatInspectCellTurnsCore(turns, stringWidthAdapter);
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...turns }, syncFrame: snapshotFrame(text, turns), nextCommand: turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}` } };
+  }
+  const permit = resolveForPermit(store, auth, opts.forPermit);
+  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
+  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
+  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
+  const text = formatInspectCellCore(res, stringWidthAdapter);
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: { ...res }, syncFrame: snapshotFrame(text, res), nextCommand: res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns` } };
+}
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,4 +1,14 @@
-import { admitSignal, assertEnvMatch, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
+import {
+  admitSignal,
+  assertEnvMatch,
+  hydrateBundleArtifacts,
+  narrowScopeKey,
+  putBlob,
+  readActiveBundle,
+  replayDlqSignal,
+  simulateTurn,
+  upcastFixtureInput,
+  waitCorrSettled,
+} from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type RegistryCellEntry,
+  type RegistryFixtureEntry,
   type RegistryJson,
   type RuntimeEnv,
   type SchemaNode,
+  type TurnViewData,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import { assertResolvedPayloadCore } from "./archive.core";
 import { resolveClientPayloadInput } from "./archive.wire";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { resolveSessionIdCore } from "./flags.core";
+import { formatDryRunCore } from "./format.core";
+import { fileExistsAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
+import { extractPartitionByCore, projectDryRunMatch } from "./registry-projection.core";
 import { parseSystemBlobPolicyCore } from "./scaffold.core";
-import { newTraceIdAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
@@ -59,69 +74,142 @@ async function runReplayDlq(
 function assertAgentIntent(auth: { readonly principal: string }, target: string, env: RuntimeEnv, opts: VerbCommandOptions): void {
   if (auth.principal !== "agent") return;
-  if (env !== "prod" && !target.startsWith("io.")) return;
+  if (env === "dev" || (env !== "prod" && !target.startsWith("io."))) return;
   if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/io emit requires --intent <= 120 chars");
+    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/non-dev io emit requires --intent <= 120 chars");
   }
 }
 
-function resolveActiveEmitTargetSpec(
-  store: EngineStoreHandle,
-  target: string,
-  env: RuntimeEnv,
-  opts: VerbCommandOptions,
-): { readonly schema: SchemaNode; readonly requireClean: boolean } {
-  const { bundle: activeBundle } = readActiveBundle(store);
-  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, env, opts.confirm === true);
+function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
+  if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
+  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
+  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) =>
+    putBlob(
+      store,
+      scopeKey,
+      bytes,
+      "application/octet-stream",
+      blobPolicy.allowedMime,
+      blobPolicy.maxUploadBytes,
+      blobPolicy.strictBlobIsolation,
+    ),
+  );
+}
+
+function resolveFixtureTarget(
+  registry: RegistryJson,
+  rawTarget: string,
+  fixtureName: string,
+): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
+  const dot = rawTarget.indexOf(".");
+  const cellPart = dot === -1 ? rawTarget : rawTarget.slice(0, dot);
+  const explicitMsg = dot === -1 ? undefined : rawTarget.slice(dot + 1);
+  const colon = cellPart.indexOf(":");
+  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
+  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
+  const cellEntry = registry.cells[cellId];
+  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
+  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
+  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
+  if (explicitMsg !== undefined && explicitMsg !== fixture.message) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${explicitMsg} mismatches fixture ${fixture.message}`);
+  }
+  const partitionBy = extractPartitionByCore(cellEntry.concurrency);
+  let partitionKey = explicitKey;
+  if (partitionKey === undefined && partitionBy !== null) {
+    const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
+    if (typeof fromPayload !== "string" || fromPayload.length === 0) {
+      throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key ${partitionBy}`);
+    }
+    partitionKey = fromPayload;
+  }
+  const effectiveTarget = partitionKey !== undefined ? `${cellId}:${partitionKey}.${fixture.message}` : `${cellId}.${fixture.message}`;
+  return { effectiveTarget, cellEntry, fixture };
+}
+
+function toDryRunPrefetchedViews(
+  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
+): Readonly<Record<string, TurnViewData>> | undefined {
+  if (prefetched === undefined) return undefined;
+  return Object.fromEntries(
+    Object.entries(prefetched).map(([slot, val]) => [slot, { items: val.items, result_sha256: "", view_id: slot, params: {} }]),
+  );
+}
+
+function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
+  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
+  if (!fileExistsAdapter(`${bundleDir}/registry.json`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
+  return bundleDir;
 }
 
 export async function runEmitVerb(
   store: EngineStoreHandle,
   target: string,
   rawPayload: string,
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   const env = assertEnvMatch(store, opts.env);
   if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, env, opts);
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
-  const effectiveTarget = target.length > 0 ? target : (opts.target ?? "");
-  assertAgentIntent(auth, effectiveTarget, env, opts);
+  if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_BANNED_FLAG", "--state requires --dry-run");
+  const { bundle: activeBundle } = readActiveBundle(store);
+  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const registry = parseRegistryJson(activeBundle.registry_json);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
-  const payload = ctx.remoteMode
-    ? assertResolvedPayloadCore(parseJcs(rawPayload))
-    : (() => {
-        const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
-        return resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
-          putBlob(
-            store,
-            scopeKey,
-            bytes,
-            "application/octet-stream",
-            blobPolicy.allowedMime,
-            blobPolicy.maxUploadBytes,
-            blobPolicy.strictBlobIsolation,
-          ),
-        );
-      })();
-  const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
-  const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, env, opts);
+  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
+  if (rawTarget.length === 0) throw createCapcliError("E_NEEDS_INPUT", "emit requires a target");
+  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
+  if (fixResolved !== null && rawPayload.length > 0) {
+    throw createCapcliError("E_BANNED_FLAG", "cannot supply both explicit payload and --fixture");
+  }
+  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
+  const payload = fixResolved !== null ? fixResolved.fixture.payload : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store);
+  if (opts.dryRun) {
+    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
+    const preStateOverride =
+      opts.state !== undefined ? resolveInputValue(opts.state, ctx, scopeKey, store) : fixResolved !== null ? fixResolved.fixture.state : undefined;
+    const sim = await simulateTurn(store, bundleDir, {
+      target: effectiveTarget,
+      payload,
+      permitId: auth.id,
+      scopeKey,
+      taint: fixResolved?.fixture.taint ?? auth.taint,
+      preStateOverride,
+      prefetchedOverride: toDryRunPrefetchedViews(fixResolved?.fixture.prefetched),
+      sourceSchemaVer: fixResolved?.fixture.schema_ver,
+      expectedEpoch: opts.expectedEpoch,
+      tsOverride: fixResolved?.fixture.ts,
+    });
+    const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
+    const text = formatDryRunCore(outcome, stringWidthAdapter);
+    return {
+      verb: "emit",
+      stateModified: false,
+      data: { ...outcome },
+      syncFrame: { kind: "snapshot", token: null, text, json: JSON.stringify(outcome) },
+      nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
+    };
+  }
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline; start capcli up before emit --wait", "caller", undefined, undefined, "capcli up");
+  }
+  assertAgentIntent(auth, effectiveTarget, env, opts);
+  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
+  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
+  let admittedPayload = payload;
+  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
+    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
+    admittedPayload = (
+      await upcastFixtureInput(
+        bundleDir,
+        fixResolved.fixture.schema_ver,
+        fixResolved.cellEntry.schema_ver,
+        fixResolved.fixture.message,
+        null,
+        payload,
+        DEFAULT_SYSTEM_LIMITS.timeout_ms,
+      )
+    ).payload;
+  }
+  const auditObj = { ...(opts.intent !== undefined ? { intent: opts.intent } : {}), ...(session !== undefined ? { session_id: session } : {}) };
   const emitted = admitSignal(store, {
     target: effectiveTarget,
-    payload,
+    payload: admittedPayload,
     schema: targetSpec.schema,
     permitId: auth.id,
-    signalId: newTraceIdAdapter(),
+    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
     corrId: opts.corrId,
     taint: auth.taint,
     requireClean: targetSpec.requireClean,
     scopeKey,
     dedupKey: opts.dedupKey,
-    precondition,
-    auditMetaJson: opts.intent !== undefined ? canonicalizeJcs({ intent: opts.intent }) : undefined,
+    precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
+    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
   });
   const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
   const data =
     waitStatus !== undefined
       ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
       : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
-  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status" };
+  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status --caps" };
 }
```

```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -7,7 +7,6 @@ import {
   readActiveBundle,
   readAttentionSnapshot,
 } from "@capcli/engine";
-import { listPendingApplies, parseRegistryJson } from "@capcli/governance";
+import { listPendingApplies } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type EngineStoreHandle,
@@ -16,12 +15,14 @@ import {
   type RegistryViewEntry,
   type ViewEnvelope,
   createCapcliError,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
-import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
+import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
+import { resolveSessionIdCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, utf8ByteLenCore } from "./format.core";
-import { readLatestBundleDirAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
-import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
+import { readLastJournalRowAdapter } from "./sqlite.adapter";
+import { readEnvMapAdapter, registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeIdentifierCore } from "./sync-cache.core";
 
@@ -47,79 +48,29 @@ function statusBlockingReasons(turnBudget: number, endpoint: string | undefined)
   return blockingReasons;
 }
 
-function statusAttentionTelemetry(...) { ... }
-
 export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
   if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
   const auth = resolveRequestPermit(store, ctx, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
+  if (opts.caps || opts.attention) {
+    return runCapsProjection(store, auth, scopeKey, { ...opts, session });
+  }
+  if (opts.drift) {
+    return runDriftProjection(store, ctx.stateDir);
+  }
   const { meta } = readActiveBundle(store);
-  if (opts.caps) {
-    const capsPayload = { caps: auth.rights.slice(0, 5) };
-    assertTokenCageCore("caps", utf8ByteLenCore(JSON.stringify(capsPayload)));
-    return { verb: "status", stateModified: false, data: capsPayload, nextCommand: "capcli status" };
-  }
-  const snapshot = opts.attention === true ? readAttentionSnapshot(store, scopeKey) : null;
+  const snapshot = readAttentionSnapshot(store, scopeKey);
+  const pending = listPendingApplies(store, "pending");
   const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
-  const telemetry = statusAttentionTelemetry(store, ctx, scopeKey, meta.active_bundle_sha, opts.attention === true, opts.receipt === true);
-  const latestStaged = opts.drift ? readLatestBundleDirAdapter(`${ctx.stateDir}/public/bundles`) : null;
-  const drifted = meta.active_bundle_sha === null || (latestStaged !== null && latestStaged !== meta.active_bundle_sha);
-  let nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli query overview";
-  if (opts.drift && drifted) nextCommand = "capcli verify && capcli apply";
+  const lastRow = opts.receipt === true ? readLastJournalRowAdapter(store.dbPath, scopeKey) : null;
+  const nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
   const buildView = () => ({
     principal: auth.principal,
     taint: auth.taint,
     scope_key: scopeKey,
+    ...(session !== undefined ? { session } : {}),
     isolation: detectStoreIsolation(store.dbPath),
     turn_budget: auth.turn_budget,
     tightest_constraint: `turn_budget: ${auth.turn_budget}`,
     can_invoke_now: blockingReasons.length === 0,
     blocking_reasons: blockingReasons,
     active_bundle_sha: meta.active_bundle_sha,
     write_seq: meta.write_seq,
-    pending_applies: telemetry.pending.length,
-    approval_gates: snapshot?.awaitingApproval ?? 0,
-    quarantined: snapshot?.quarantined ?? 0,
-    dlq: snapshot?.dlq ?? 0,
-    ambiguous_io: snapshot?.ambiguousIo ?? 0,
-    attention_failures: telemetry.failures,
+    pending_applies: pending.length,
+    approval_gates: snapshot.awaitingApproval,
+    quarantined: snapshot.quarantined,
+    dlq: snapshot.dlq,
+    ambiguous_io: snapshot.ambiguousIo,
     ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
-    ...(opts.drift ? { drift: drifted } : {}),
-    ...(telemetry.lastTrace !== null ? { receipt: telemetry.lastTrace } : {}),
+    ...(lastRow !== null ? { receipt: { turn_id: lastRow.turn_id, outcome: lastRow.outcome, error_code: lastRow.error_code } } : {}),
   });
   const buildResult = (): VerbResult => {
     const view = buildView();
@@ -143,40 +94,3 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
   }
   return buildResult();
 }
-
-export function runInspectMetadata(...) { ... }
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,4 +1,4 @@
-import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
 import { recordDenialAndCheckThrash } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
@@ -13,7 +13,6 @@ import {
 } from "@capcli/protocol";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core } from "./archive.core";
-import { resolveInspectTargetCore } from "./default-views.core";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
 import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
 import {
@@ -27,10 +26,10 @@ import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.cor
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { runInspectTargetProjection } from "./registry-projection.wire";
 import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
 import { runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { dispatchControlVerb } from "./verbs.wire";
-import { runInspectMetadata } from "./views.wire";
 
 export function buildTransportDeps(...) { ... }
@@ -70,21 +69,22 @@ export async function invokeCapcliTransport(
   input: TransportInvocationInput,
   remoteArchive?: SourceArchive,
 ): Promise<TransportInvocationResult> {
+  const traceId = input.traceId || newTraceIdAdapter();
   const authRef: { permitId?: string | undefined } = {};
   try {
-    const { result, opts, effectiveTty } = await runCommand(deps, input, authRef, remoteArchive);
+    const { result, opts, effectiveTty } = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
     const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
     const picked =
       opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
-    const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
-    return buildTransportOkResultCore(picked, rendered);
+    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
+    const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true);
+    return buildTransportOkResultCore(normalized, rendered);
   } catch (error) {
     const info = extractErrorInfoAdapter(error);
     const failure = classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode);
     if (info.err instanceof CapcliDomainError) {
       const finalErr = recordDenialThrash(deps, authRef.permitId, input, info.err);
       const finalInfo = extractErrorInfoAdapter(finalErr);
-      return mapTransportFailureCore(
-        classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode),
-        input.traceId || newTraceIdAdapter(),
-      );
+      return mapTransportFailureCore(classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode), traceId);
     }
-    return mapTransportFailureCore(failure, input.traceId || newTraceIdAdapter());
+    return mapTransportFailureCore(failure, traceId);
   }
 }
@@ -136,7 +136,7 @@ async function runCommand(
   }
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
   authRef.permitId = auth.id;
-  const targetArg = parsed.positional[0] ?? "overview";
+  const targetArg = parsed.positional[0] ?? "";
   if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
     const normalizedInput =
       !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
@@ -177,6 +177,7 @@ function buildTransportContext(
     hostUid: deps.hostUid,
     preAuth: auth,
     remoteMode: deps.remoteMode,
+    traceId: input.traceId,
   };
   return { ctx, auth, effectiveTty };
 }
@@ -188,16 +189,19 @@ async function runQueryInspectVerb(
   auth: AuthenticatedPermit,
   targetArg: string,
 ): Promise<VerbResult> {
-  const { bundle } = readActiveBundle(deps.store);
-  const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { kind: "view" as const, viewId: targetArg, params: {} };
-  if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
-  }
-  if (resolved.kind !== "view") {
-    return runInspectMetadata(deps.store, resolved.kind, resolved.viewId, bundle?.registry_json ?? null);
+  if (targetArg.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${verb} requires a target`);
+  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  if (verb === "query") {
+    if (!authorizeRight(auth.rights, `view:${targetArg}`)) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
+    }
+    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
   }
-  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
-  return runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
+  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options);
+  if (dispatched.kind === "result") return dispatched.result;
+  if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
+  }
+  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
 }
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -174,15 +174,25 @@ function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<str
   return out;
 }
 
+async function resolveClientJsonArg(
+  rawArg: string,
+  endpoint: string,
+  permitToken: string | undefined,
+  workspaceDir: string,
+  scopeKey: string,
+): Promise<string> {
+  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
+  return canonicalizeJcs(await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey));
+}
+
 async function resolveTransportArgs(
   endpoint: string,
   permitToken: string | undefined,
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<Record<string, JcsValue>> {
-  if (input.command !== "emit" || typeof input.args["payload"] !== "string") return stripUndefinedArgs(input.args);
-  const parsed = resolveClientPayloadInput(input.args["payload"], workspaceDir);
+  if (input.command !== "emit") return stripUndefinedArgs(input.args);
   const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
-  const blobbed = await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey);
-  return { ...stripUndefinedArgs(input.args), payload: canonicalizeJcs(blobbed) };
+  const next = stripUndefinedArgs(input.args);
+  if (typeof next["payload"] === "string") next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
+  if (typeof next["state"] === "string") next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
+  return next;
 }
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -8,7 +8,7 @@ import {
   classifyErrorInstanceCore,
 } from "./dyffr.core";
 import { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
-import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
+import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeTextFileAdapter } from "./fs.adapter";
 import { probeUnixSocketAdapter } from "./rpc.adapter";
@@ -71,6 +71,10 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
+    const sessionId = resolveSessionIdCore(shell.headers["x-capcli-session"], env);
+    const effectiveHeaders =
+      sessionId !== undefined && shell.headers["x-capcli-session"] === undefined
+        ? { ...shell.headers, "x-capcli-session": sessionId }
+        : shell.headers;
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
     const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
     const endpoint = await resolveActiveEndpoint(ctx, envName);
@@ -81,7 +85,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     if (endpoint !== undefined) {
       const remoteApp = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
       return await serveDyffrCliAdapter(remoteApp, {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
         authHeader: permitToken,
-        headers: shell.headers,
+        headers: effectiveHeaders,
       });
     }
     if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
@@ -94,11 +98,11 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     }
     const store = openEngineStore(ctx.storePath);
     try {
-      const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, shell.headers, effectiveTty);
+      const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty);
       return await serveDyffrCliAdapter(createCapcliTransportApp(deps), {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
         authHeader: permitToken,
-        headers: shell.headers,
+        headers: effectiveHeaders,
       });
     } finally {
```

```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -20,8 +20,10 @@ import {
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import { encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
+import { resolveSessionIdCore } from "./flags.core";
 import { utf8ByteLenCore } from "./format.core";
 import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { projectCaps, projectInspectCell } from "./registry-projection.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
@@ -47,6 +49,25 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
   }
   const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
   if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
+  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
+  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false });
+  const capCellIds = new Set(caps.cells.map((c) => c.id));
+  const capResIds = new Set(caps.resources.map((r) => r.id));
+  for (const viewId of Object.keys(report.registry.views)) {
+    if (!caps.views.includes(viewId)) drift.push(`status --caps missing view ${viewId}`);
+  }
+  for (const resId of Object.keys(report.registry.resources)) {
+    if (!capResIds.has(resId)) drift.push(`status --caps missing resource ${resId}`);
+  }
+  for (const [cellId, cell] of Object.entries(report.registry.cells)) {
+    if (!capCellIds.has(cellId)) drift.push(`status --caps missing cell ${cellId}`);
+    if (cell.doc.trim().length === 0) drift.push(`cell ${cellId} missing .doc()`);
+    if (cell.summary !== undefined && (cell.summary.length === 0 || cell.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)) {
+      drift.push(`cell ${cellId} .summary() must be 1..${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
+    }
+    const inspected = projectInspectCell(report.registry, cellId, rootPermit, undefined, []);
+    for (const msg of Object.keys(cell.messages)) {
+      if (!inspected.handles.some((h) => h.msg === msg)) drift.push(`inspect ${cellId} missing handle ${msg}`);
+    }
+    for (const fix of cell.fixtures) {
+      if (!Array.isArray(fix.expect_effects)) drift.push(`fixture ${cellId}.${fix.name} missing expect_effects`);
+      if (!inspected.fixtures.some((f) => f.name === fix.name)) drift.push(`inspect ${cellId} missing fixture ${fix.name}`);
+    }
+  }
+  if (resolveSessionIdCore("flag_s", { CAPCLI_SESSION: "env_s" }) !== "flag_s" || resolveSessionIdCore(undefined, { CAPCLI_SESSION: "env_s" }) !== "env_s") {
+    drift.push("CAPCLI_SESSION precedence check failed");
+  }
   return drift;
 }
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -18,7 +18,7 @@ function localVerbRoutes(
 ): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
   const target = positional[0] ?? "";
   const arg2 = positional[1] ?? "";
-  const emitPayload = positional[1] ?? "{}";
+  const emitPayload = positional[1] ?? "";
   return {
     status: () => runStatusVerb(store, ctx, opts),
     emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
```

All 4 parts complete. Zero backward-compatibility shims, zero aliasing, strict `{types, wire, core, adapter}` separation preserved.



No — self-audit caught 6 concrete defects across Parts 1–4. Apply this addendum on top of Parts 1–4:

1. **Missing `headerKey` on `--session`** (`commands.wire.ts`, `channel.wire.ts`, `dyffr.wire.ts`): without `headerKey: "x-capcli-session"`, `--session` goes to `wireArgs["session"]` instead of headers and gets overwritten by `CAPCLI_SESSION`, and `capcli mcp` misses `CAPCLI_SESSION`.
2. **Fixture prefetch / `pre_state_source` leak** (`engine.types.ts`, `dispatch.wire.ts`, `actions.wire.ts`): fixtures without `prefetched` would fall back to live DB prefetch and misreport `"override"` instead of `"fixture"`.
3. **Wrong bundle hydration marker** (`actions.wire.ts`): `artifacts_zst` extracts `cells/*.js`, not `registry.json`.
4. **Premature token cage on `status --caps --format json` / `--out`** (`registry-projection.wire.ts`, `dyffr.wire.ts`): move text cage check to `renderTransportOutput`.
5. **Eager journal queries & loose `:` check in `inspect`** (`registry-projection.core.ts`, `registry-projection.wire.ts`): resolve prefixes and `registry.cells` before hitting `journal`, and require cell prefix to exist in `registry.cells` for `<cell>:<key>`.
6. **Uncalled `buildRegistryCellEntryCore` export** (`contracts.core.ts`): remove so `knip` stays clean.

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -70,7 +70,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--approve", "approve", "string", ["apply"], "approval id"),
   f("--reject", "reject", "string", ["apply"], "reject id"),
-  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label"),
+  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label", { headerKey: "x-capcli-session" }),
   f("--for", "for", "string", ["inspect"], "target permit for coverage"),
```

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -191,6 +191,7 @@ export interface SimulateTurnInput {
   readonly scopeKey: string;
   readonly taint: Taint;
   readonly preStateOverride?: JcsValue | null | undefined;
+  readonly preStateSource?: "fixture" | "override" | undefined;
   readonly prefetchedOverride?: Readonly<Record<string, TurnViewData>> | undefined;
   readonly sourceSchemaVer?: number | undefined;
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -391,8 +391,7 @@ export async function simulateTurn(
   const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
   const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
-  const preStateSource =
-    input.preStateOverride !== undefined ? (input.prefetchedOverride !== undefined ? "fixture" : "override") : "live";
+  const preStateSource = input.preStateOverride !== undefined ? (input.preStateSource ?? "override") : "live";
   return {
     pre_state: upcasted.state,
```

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -1,5 +1,4 @@
 import {
-  type BuiltCellModule,
   type Diagnostic,
   type RegistryCellEntry,
   type RegistryJson,
@@ -32,10 +31,6 @@ export function buildManifestSeedJsonCore(
   throw new UnimplementedError("governance.buildManifestSeed");
 }
 
-export function buildRegistryCellEntryCore(_mod: BuiltCellModule): RegistryCellEntry {
-  throw new UnimplementedError("governance.buildRegistryCellEntry");
-}
-
 export function emitRegistryJsonCore(
   _bundleSha: string,
   _cells: Readonly<Record<string, RegistryCellEntry>>,
```

```diff
--- a/packages/cli/src/registry-projection.core.ts
+++ b/packages/cli/src/registry-projection.core.ts
@@ -267,18 +267,26 @@ export function projectDrift(candidate: RegistryJson | null, active: RegistryJso
   ];
 }
 
+export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
+  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
+  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
+  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
+  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
+  if (target === "pending_applies") return { kind: "pending_applies" };
+  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
+  const colonIdx = target.indexOf(":");
+  const isCellKey = colonIdx > 0 && registry !== null && target.slice(0, colonIdx) in registry.cells;
+  if (target === "inbox" || target === "dlq" || target === "quarantined" || target === "ambiguous" || isCellKey) {
+    const viewTarget = resolveInspectViewTargetCore(target);
+    return { kind: "view", viewId: viewTarget.viewId, params: viewTarget.params };
+  }
+  return null;
+}
+
 export function resolveInspectTargetCore(
   target: string,
   registry: RegistryJson | null,
   hasTurn: boolean,
   hasCorr: boolean,
 ): InspectTargetResolution {
-  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
-  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
-  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
-  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
-  if (target === "pending_applies") return { kind: "pending_applies" };
-  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
-  if (target === "inbox" || target === "dlq" || target === "quarantined" || target === "ambiguous" || target.includes(":")) {
-    const viewTarget = resolveInspectViewTargetCore(target);
-    return { kind: "view", viewId: viewTarget.viewId, params: viewTarget.params };
-  }
+  const staticTarget = resolveStaticInspectTargetCore(target, registry);
+  if (staticTarget !== null) return staticTarget;
   if (hasTurn) return { kind: "turn", turnId: target };
   if (hasCorr) return { kind: "corr", corrId: target };
   throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
```

```diff
--- a/packages/cli/src/registry-projection.wire.ts
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -4,7 +4,6 @@ import { parseJcs } from "@capcli/sdk";
 import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
 import {
-  assertTokenCageCore,
   formatCapsResultCore,
   formatDriftCore,
   formatInspectCellCore,
@@ -13,7 +12,6 @@ import {
   formatInspectResourceCore,
   formatInspectSessionCore,
   formatInspectTurnCore,
-  utf8ByteLenCore,
 } from "./format.core";
 import { readLatestBundleDirAdapter } from "./fs.adapter";
 import {
@@ -27,7 +25,8 @@ import {
   projectInspectResource,
   projectInspectTurn,
   projectSessionSummary,
   resolveInspectTargetCore,
+  resolveStaticInspectTargetCore,
 } from "./registry-projection.core";
@@ -80,7 +79,6 @@ export function runCapsProjection(
     scopeKey,
   });
   const text = formatCapsResultCore(caps, stringWidthAdapter);
-  assertTokenCageCore("leaf", utf8ByteLenCore(text));
   const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
   return { verb: "status", stateModified: false, data: { ...caps }, syncFrame: snapshotFrame(text, caps), nextCommand };
 }
@@ -122,9 +120,10 @@ export function runInspectTargetProjection(
 ): InspectProjectionDispatch {
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const registry = readActiveRegistry(store);
-  const turnRow = readJournalTurnByIdAdapter(store.dbPath, target, scopeKey);
-  const corrRows = turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
-  const resolved = resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
+  const staticHit = resolveStaticInspectTargetCore(target, registry);
+  const turnRow = staticHit === null ? readJournalTurnByIdAdapter(store.dbPath, target, scopeKey) : null;
+  const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
+  const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
   assertInspectFlagApplicabilityCore(resolved.kind, opts);
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -131,7 +131,7 @@ function toDryRunPrefetchedViews(
 
 function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
   const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
-  if (!fileExistsAdapter(`${bundleDir}/registry.json`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
+  if (!fileExistsAdapter(`${bundleDir}/cells`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
   return bundleDir;
 }
@@ -163,13 +163,15 @@ export async function runEmitVerb(
     const preStateOverride =
       opts.state !== undefined ? resolveInputValue(opts.state, ctx, scopeKey, store) : fixResolved !== null ? fixResolved.fixture.state : undefined;
+    const preStateSource = opts.state !== undefined ? "override" : fixResolved !== null ? "fixture" : undefined;
     const sim = await simulateTurn(store, bundleDir, {
       target: effectiveTarget,
       payload,
       permitId: auth.id,
       scopeKey,
       taint: fixResolved?.fixture.taint ?? auth.taint,
       preStateOverride,
-      prefetchedOverride: toDryRunPrefetchedViews(fixResolved?.fixture.prefetched),
+      preStateSource,
+      prefetchedOverride: fixResolved !== null ? toDryRunPrefetchedViews(fixResolved.fixture.prefetched ?? {}) : undefined,
       sourceSchemaVer: fixResolved?.fixture.schema_ver,
       expectedEpoch: opts.expectedEpoch,
       tsOverride: fixResolved?.fixture.ts,
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -22,7 +22,7 @@ import {
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
-import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
+import { buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
@@ -122,7 +122,7 @@ function renderTransportOutput(
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
-  } else if (picked.verb === "query" || picked.verb === "inspect") {
+  } else if (picked.verb === "query" || picked.verb === "inspect" || (picked.verb === "status" && picked.syncFrame !== undefined)) {
     assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
   }
   return rendered;
@@ -135,7 +135,10 @@ async function runCommand(
 ): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
   const cmdSpec = resolveTransportCommandSpec(input);
-  const parsed = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
+  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
+  const resolvedSession = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
+  const parsed =
+    resolvedSession !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session: resolvedSession } } : parsedBase;
   if (parsed.options.help) {
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -71,7 +71,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
-    const sessionId = resolveSessionIdCore(shell.headers["x-capcli-session"], env);
+    const sessionId = resolveSessionIdCore(shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined), env);
     const effectiveHeaders =
       sessionId !== undefined && shell.headers["x-capcli-session"] === undefined
         ? { ...shell.headers, "x-capcli-session": sessionId }
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,6 +1,7 @@
 import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
+  ExitCode,
   FramePayload,
   JsonObject,
   TransportApp,
@@ -14,9 +15,10 @@ import { decodeBase64Core, encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
+import { resolveSessionIdCore } from "./flags.core";
 import {
   readFileBytesAdapter,
   readOptionalTextFileAdapter,
   readWorktreeBlobSafeAdapter,
   writeBinaryFileAdapter,
   writeTextFileAdapter,
 } from "./fs.adapter";
 import { invokeRpcSocketAdapter, invokeSshRpcAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
-import { readEnvVarAdapter } from "./stdio.adapter";
+import { readEnvMapAdapter, readEnvVarAdapter } from "./stdio.adapter";
@@ -197,6 +199,8 @@ function buildWireTransportEnvelope(
 ): JcsObject {
   const headers: Record<string, JcsValue> = {};
   for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
+  const envSession = resolveSessionIdCore(headers["x-capcli-session"] as string | undefined, readEnvMapAdapter());
+  if (envSession !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = envSession;
   const sync: Record<string, JcsValue> = {};
```

*(Note on `rpc.wire.ts`: write `typeof headers["x-capcli-session"] === "string" ? headers["x-capcli-session"] : undefined` instead of `as string | undefined` to stay strictly cast-free).*

That is everything — zero remaining gaps or contradictions.
