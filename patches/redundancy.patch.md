`x = 4` parts (`1/4` `@capcli/protocol` + `@capcli/sdk`, `2/4` `@capcli/engine`, `3/4` `@capcli/governance`, `4/4` `@capcli/cli` + scaffold package deletions).

### Part 1/4 — `@capcli/protocol` & `@capcli/sdk`

```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -26,7 +26,7 @@ export interface VerifyStageResult {
 
 export interface StagedBundleArtifact {
   readonly bundle_sha256: string;
-  readonly staging_dir: string;
+  readonly bundle_dir: string;
   readonly registry: RegistryJson;
   readonly contracts_dts: string;
   readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
@@ -162,11 +162,9 @@ export type CliFlagValueKind = "string" | "boolean" | "number" | "string_list";
 export interface CliFlagSpec {
   readonly cliFlag: string;
   readonly wireKey: string;
-  readonly optionKey: string;
   readonly kind: CliFlagValueKind;
   readonly description: string;
   readonly verbs: readonly CapcliVerb[] | "universal";
   readonly headerKey?: string | undefined;
-  readonly scaffoldKind?: ScaffoldTargetKind | undefined;
   readonly enumValues?: readonly string[] | undefined;
 }
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -27,15 +27,12 @@ export const DATA_SUBCOMMANDS: Readonly<Record<string, DataSubcommand>> = {
 const f = (
   cliFlag: string,
   wireKey: string,
-  optionKey: string,
   kind: CliFlagSpec["kind"],
   verbs: CliFlagSpec["verbs"],
   description: string,
-  extra?: { readonly headerKey?: string; readonly scaffoldKind?: CliFlagSpec["scaffoldKind"]; readonly enumValues?: readonly string[] },
+  extra?: { readonly headerKey?: string; readonly enumValues?: readonly string[] },
 ): CliFlagSpec => ({
   cliFlag,
   wireKey,
-  optionKey,
   kind,
   verbs,
   description,
   headerKey: extra?.headerKey,
-  scaffoldKind: extra?.scaffoldKind,
   enumValues: extra?.enumValues,
 });
 
 export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
-  f("--permit", "permit", "permit", "string", "universal", "permit token"),
-  f("--scope-key", "scope_key", "scopeKey", "string", "universal", "tenant scope key", { headerKey: "x-capcli-scope" }),
-  f("--intent", "intent", "intent", "string", "universal", "audit intent", { headerKey: "x-capcli-intent" }),
-  f("--corr", "corr", "corrId", "string", "universal", "correlation id", { headerKey: "x-capcli-corr" }),
-  f("--pick", "pick", "pick", "string", "universal", "json field path", { headerKey: "x-capcli-pick" }),
-  f("--out", "out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
-  f("--dry-run", "dry_run", "dryRun", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
-  f("--confirm", "confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
-  f("--env", "env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env", enumValues: ["dev", "sim", "prod"] }),
-  f("--quiet", "quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
-  f("--no-color", "no_color", "noColor", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
-  f("--help", "help", "help", "boolean", "universal", "show help"),
-  f("--slice", "slice", "sliceCell", "string", ["init", "status", "verify"], "cell slice"),
-  f("--seed", "seed", "seed", "boolean", ["init"], "seed starter workspace"),
-  f("--mirror", "mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri"),
-  f("--refresh-surface", "refresh_surface", "refreshSurface", "boolean", ["init"], "refresh surface files"),
-  f("--from-corr", "from_corr", "fromCorr", "string", ["init"], "scaffold from correlation id"),
-  f("--to-cell", "to_cell", "toKind", "boolean", ["init"], "scaffold cell", { scaffoldKind: "cell" }),
-  f("--to-scenario", "to_scenario", "toKind", "boolean", ["init"], "scaffold scenario", { scaffoldKind: "scenario" }),
-  f("--to-fixture", "to_fixture", "toKind", "boolean", ["init"], "scaffold fixture", { scaffoldKind: "fixture" }),
-  f("--to-mock", "to_mock", "toKind", "boolean", ["init"], "scaffold mock", { scaffoldKind: "mock" }),
-  f("--openapi", "openapi", "openapi", "string", ["init"], "openapi spec source"),
-  f("--ops", "ops", "ops", "string_list", ["init"], "selected openapi ops"),
-  f("--fetch", "fetch", "fetchRemote", "boolean", ["init"], "fetch remote openapi"),
-  f("--infer-from-probe", "infer_from_probe", "inferFromProbe", "string", ["init"], "infer resource from probe corr"),
-  f("--attention", "attention", "attention", "boolean", ["status"], "triage inbox"),
-  f("--caps", "caps", "caps", "boolean", ["status"], "capabilities"),
-  f("--drift", "drift", "drift", "boolean", ["status"], "bundle drift"),
-  f("--receipt", "receipt", "receipt", "boolean", ["status"], "last receipt"),
-  f("--watch", "watch", "watch", "boolean", ["status"], "live refresh"),
-  f("--fast", "fast", "fast", "boolean", ["verify"], "fast check"),
-  f("--contracts-only", "contracts_only", "contractsOnly", "boolean", ["verify"], "contracts only"),
-  f("--infer-rights", "infer_rights", "inferRights", "boolean", ["verify"], "infer rights"),
-  f("--no-surface", "no_surface", "noSurface", "boolean", ["verify"], "skip surface"),
-  f("--bundle-out", "bundle_out", "bundleOut", "string", ["verify"], "export dir"),
-  f("--stage", "stage", "stageOnly", "boolean", ["apply"], "stage dry-run"),
-  f("--approve", "approve", "approveId", "string", ["apply"], "approval id"),
-  f("--reject", "reject", "rejectId", "string", ["apply"], "reject id"),
-  f("--target", "target", "target", "string", ["emit", "init"], "explicit target"),
-  f("--expected-epoch", "expected_epoch", "expectedEpoch", "number", ["emit"], "epoch guard"),
-  f("--dedup-key", "dedup_key", "dedupKey", "string", ["emit"], "idempotency key"),
-  f("--wait", "wait", "wait", "boolean", ["emit"], "wait for settle"),
-  f("--replay-dlq", "replay_dlq", "replayDlq", "string", ["emit"], "dlq signal id"),
-  f("--principal", "principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
-  f("--taint", "taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
-  f("--rights", "rights", "rights", "string_list", ["permit"], "comma-separated rights"),
-  f("--budget", "turn_budget", "turnBudget", "number", ["permit"], "turn budget"),
-  f("--webhook-resource", "webhook_resource", "webhookResource", "string", ["permit"], "webhook resource"),
-  f("--note", "note", "note", "string", ["permit"], "approval note"),
-  f("--mime", "mime", "mime", "string", ["data"], "blob mime"),
-  f("--drop-poison", "drop_poison", "dropPoison", "boolean", ["data"], "drop poisoned signal"),
-  f("--resolution", "resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
-  f("--payload-json", "payload_json", "payloadJson", "string", ["data"], "reconcile payload"),
-  f("--recovery", "recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
-  f("--webhook-addr", "webhook_addr", "webhookAddr", "string", ["up"], "webhook bind address"),
-  f("--rpc-addr", "rpc_addr", "rpcAddr", "string", ["up"], "rpc bind address"),
+  f("--permit", "permit", "string", "universal", "permit token"),
+  f("--scope-key", "scope_key", "string", "universal", "tenant scope key", { headerKey: "x-capcli-scope" }),
+  f("--intent", "intent", "string", "universal", "audit intent", { headerKey: "x-capcli-intent" }),
+  f("--corr", "corr", "string", "universal", "correlation id", { headerKey: "x-capcli-corr" }),
+  f("--pick", "pick", "string", "universal", "json field path", { headerKey: "x-capcli-pick" }),
+  f("--out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
+  f("--dry-run", "dry_run", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
+  f("--confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
+  f("--env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env", enumValues: ["dev", "sim", "prod"] }),
+  f("--quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
+  f("--no-color", "no_color", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
+  f("--help", "help", "boolean", "universal", "show help"),
+  f("--slice", "slice", "string", ["init", "status", "verify"], "cell slice"),
+  f("--seed", "seed", "boolean", ["init"], "seed starter workspace"),
+  f("--mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri"),
+  f("--refresh-surface", "refresh_surface", "boolean", ["init"], "refresh surface files"),
+  f("--from-corr", "from_corr", "string", ["init"], "scaffold from correlation id"),
+  f("--to-cell", "to_cell", "boolean", ["init"], "scaffold cell"),
+  f("--to-scenario", "to_scenario", "boolean", ["init"], "scaffold scenario"),
+  f("--to-fixture", "to_fixture", "boolean", ["init"], "scaffold fixture"),
+  f("--to-mock", "to_mock", "boolean", ["init"], "scaffold mock"),
+  f("--openapi", "openapi", "string", ["init"], "openapi spec source"),
+  f("--ops", "ops", "string_list", ["init"], "selected openapi ops"),
+  f("--fetch", "fetch", "boolean", ["init"], "fetch remote openapi"),
+  f("--infer-from-probe", "infer_from_probe", "string", ["init"], "infer resource from probe corr"),
+  f("--attention", "attention", "boolean", ["status"], "triage inbox"),
+  f("--caps", "caps", "boolean", ["status"], "capabilities"),
+  f("--drift", "drift", "boolean", ["status"], "bundle drift"),
+  f("--receipt", "receipt", "boolean", ["status"], "last receipt"),
+  f("--watch", "watch", "boolean", ["status"], "live refresh"),
+  f("--fast", "fast", "boolean", ["verify"], "fast check"),
+  f("--contracts-only", "contracts_only", "boolean", ["verify"], "contracts only"),
+  f("--infer-rights", "infer_rights", "boolean", ["verify"], "infer rights"),
+  f("--no-surface", "no_surface", "boolean", ["verify"], "skip surface"),
+  f("--bundle-out", "bundle_out", "string", ["verify"], "export dir"),
+  f("--stage", "stage", "boolean", ["apply"], "stage dry-run"),
+  f("--approve", "approve", "string", ["apply"], "approval id"),
+  f("--reject", "reject", "string", ["apply"], "reject id"),
+  f("--target", "target", "string", ["emit"], "explicit target"),
+  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
+  f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
+  f("--wait", "wait", "boolean", ["emit"], "wait for settle"),
+  f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
+  f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
+  f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
+  f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
+  f("--budget", "turn_budget", "number", ["permit"], "turn budget"),
+  f("--webhook", "webhook", "string", ["permit"], "webhook resource"),
+  f("--note", "note", "string", ["permit"], "approval note"),
+  f("--mime", "mime", "string", ["data"], "blob mime"),
+  f("--drop-poison", "drop_poison", "boolean", ["data"], "drop poisoned signal"),
+  f("--resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
+  f("--payload", "payload", "string", ["data"], "reconcile payload"),
+  f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
+  f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
+  f("--rpc-addr", "rpc_addr", "string", ["up"], "rpc bind address"),
 ];
```

```diff
--- a/packages/protocol/src/system.types.ts
+++ b/packages/protocol/src/system.types.ts
@@ -77,6 +77,7 @@ export interface RegistryRefEdge {
 
 export interface RegistryCellEntry {
   readonly summary: string;
+  readonly supersedes?: string | undefined;
   readonly schema_ver: number;
   readonly concurrency: string;
   readonly lifecycle: string;
```

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -123,7 +123,11 @@ export interface MirrorHead {
   readonly wal_bytes: number;
   readonly base_key: string;
   readonly heartbeat_ts: number;
-  readonly etag?: string | undefined;
+}
+
+export interface MirrorLease {
+  readonly head: MirrorHead;
+  readonly etag: string;
 }
 
 export interface MirrorConfig {
@@ -145,6 +149,7 @@ export interface SnapshotBackupResult {
 
 export interface CellRepairResult {
   readonly cell_type: string;
+  readonly scope_key: string;
   readonly partition_key: string;
   readonly status: "active";
   readonly dropped_poison: boolean;
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -91,6 +91,7 @@ export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [Diagno
 };
 
 export const FROZEN_LIMITS = {
+  DB_SCHEMA_VERSION: 1,
   MAX_UPCAST_EGRESS_BYTES: 1_048_576,
   MAX_RPC_BYTES: 16_777_216,
   RPC_TIMEOUT_MS: 30_000,
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -79,6 +79,7 @@ export type {
   LifecycleSweepResult,
   MirrorConfig,
   MirrorHead,
+  MirrorLease,
   PrometheusSnapshot,
   ReconcileIoInput,
   RuntimeMetaRow,
```

```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -78,24 +78,22 @@ export type PrefetchSlotEntry<
   TViewId extends keyof ContractViewsMap & string = keyof ContractViewsMap & string,
 > = readonly [TViewId, PrefetchFn<TPayload, TState, ViewParamsOf<TViewId>>];
 
+export type PrefetchSlotAny<TPayload, TState> = {
+  readonly [V in keyof ContractViewsMap & string]: readonly [V, PrefetchFn<TPayload, TState, ViewParamsOf<V>>];
+}[keyof ContractViewsMap & string];
+
 export interface CellMessageSpecBase {
   readonly schema: SchemaNodeCarrier;
   readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly requireRight?: string | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly upcast?: ((u: MessageUpcastBuilder<never>) => MessageUpcastStep) | undefined;
 }
 
 export interface CellMessageSpec<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<TPayload, TState>>> | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotAny<TPayload, TState>>> | undefined;
   readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
 }
 
@@ -111,7 +109,6 @@ export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;
 
 export interface CellSubscribeShape {
   readonly schema: SchemaNodeCarrier;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
 }
@@ -119,7 +116,7 @@ export interface CellSubscribeShape {
 export type InferHandlerTaint<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;
 
-export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, PrefetchSlotEntry<JcsObject, TState>>>;
+export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, PrefetchSlotAny<JcsObject, TState>>>;
 
 export type CellHandlersMap<
   TMode extends CellMode,
@@ -152,7 +149,6 @@ export interface CellSubscribeSpec<
   TCellId extends string = string,
 > {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<NoInfer<TPayload>, TState>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly handle: (
```

```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -98,7 +98,7 @@ export interface CellBuilder<
       ) => CellBuilder<TCellId, "partitioned", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
     : never;
   readonly stateless: TPhase["modeSet"] extends false
-    ? (
-        opts?: CellModeOptions,
-      ) => CellBuilder<
+    ? () => CellBuilder<
         TCellId,
         "stateless",
         null,
```

```diff
--- a/packages/sdk/src/index.ts
+++ b/packages/sdk/src/index.ts
@@ -14,6 +14,7 @@ export type {
   MessageUpcastStep,
   PrefetchFn,
   PrefetchMap,
+  PrefetchSlotAny,
   PrefetchSlotEntry,
   ResolveAugmentedMap,
   SchemaNodeCarrier,
```

```diff
--- a/packages/sdk/src/jcs.core.ts
+++ b/packages/sdk/src/jcs.core.ts
@@ -19,6 +19,10 @@ export function assertStrictJcsCore(value: unknown): JcsValue {
   if (typeof value !== "object") {
     throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
   }
+  const proto: unknown = Object.getPrototypeOf(value);
+  if (proto !== Object.getPrototypeOf({}) && proto !== null) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "expected plain JCS object");
+  }
   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertStrictJcsCore(v)]));
 }
```

Next (`Part 2/4`): `@capcli/engine`. Reply `next` or `2/4` to continue.



### Part 2/4 — `@capcli/engine`

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -1,12 +1,13 @@
 import type {
   AppliedBundleInput,
   BlobRow,
   CellMode,
-  DiagnosticCode,
   JcsObject,
   Taint,
   TransitionPair,
+  VaultRef,
+  ViewDefinition,
   ViewFenceSpec,
 } from "@capcli/protocol";
 import type { IoOutboxRow } from "./store.types";
@@ -34,14 +35,25 @@ export interface HttpTransportResponse {
   readonly body: string;
 }
 
+export interface ClaimedPrefetchRequest {
+  readonly slot: string;
+  readonly def: ViewDefinition;
+  readonly params: JcsObject;
+}
+
 export interface AdmissionContext {
   readonly liveEpoch: number;
   readonly fenceCols: readonly string[];
   readonly targetKey: string;
+  readonly permitScopeKey: string;
+  readonly permitRights: readonly string[];
+  readonly corrTurnCount: number;
+  readonly turnBudgetCeiling: number | null;
+  readonly queueFull: boolean;
+  readonly vaultRefs: readonly VaultRef[];
 }
 
 export interface ClaimedTurnContext {
   readonly cellMode: CellMode;
   readonly requiredRights: readonly string[];
   readonly requireClean: boolean;
   readonly inboundRequireRight?: string | undefined;
   readonly signalTaint: Taint;
   readonly signalScopeKey: string;
   readonly permitScopeKey: string;
   readonly permitRevoked: boolean;
   readonly permitPausedUntil: number | null;
   readonly permitBudget: number;
   readonly permitExpiresAt: number | null;
+  readonly rootRevoked: boolean;
+  readonly rootBudget: number;
+  readonly corrTurnCount: number;
+  readonly turnBudgetCeiling: number | null;
+  readonly maxAttempts: number;
+  readonly wireBytesCeiling: number;
   readonly fence: ViewFenceSpec | null;
   readonly actualSyncSha256: string;
   readonly liveEpoch: number;
   readonly expectedEpoch?: number | undefined;
   readonly preStateStatus: string | null;
   readonly allowedTransitions: readonly TransitionPair[];
-  readonly vaultLiterals: readonly string[];
+  readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
+  readonly vaultRefs: readonly VaultRef[];
 }
 
 export interface S3GetObjectResult {
@@ -114,9 +126,3 @@ export interface CutoverCommitInput {
   readonly signalUpgrades: readonly SignalPayloadUpgrade[];
   readonly writeSeqDelta: number;
 }
-
-export interface WebhookTargetSpec {
-  readonly resourceId: string;
-  readonly requireClean: boolean;
-  readonly errorCode?: DiagnosticCode | undefined;
-}
```

```diff
--- a/packages/engine/src/s3.adapter.ts
+++ b/packages/engine/src/s3.adapter.ts
@@ -1,7 +1,7 @@
 import { UnimplementedError } from "@capcli/protocol";
 import type { S3GetObjectResult } from "./driver.types";
 
-export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
+export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<string | null> {
   throw new UnimplementedError("s3.putObject");
 }
```

```diff
--- a/packages/engine/src/http.adapter.ts
+++ b/packages/engine/src/http.adapter.ts
@@ -4,7 +4,7 @@ import type { HttpTransportResponse } from "./driver.types";
 export function executeHardenedFetchAdapter(
   _url: string,
   _method: string,
   _headers: Readonly<Record<string, string>>,
-  _body: string,
+  _body?: string,
 ): Promise<HttpTransportResponse> {
   throw new UnimplementedError("http.executeFetch");
 }
```

```diff
--- a/packages/engine/src/worker.adapter.ts
+++ b/packages/engine/src/worker.adapter.ts
@@ -8,3 +8,13 @@ export function spawnBunWorkerAdapter(
 ): Promise<string> {
   throw new UnimplementedError("worker.spawnBun");
 }
+
+export function spawnBunWorkerSyncAdapter(
+  _bundlePath: string,
+  _mode: "turn" | "upcast",
+  _stdinJson: string,
+  _timeoutMs: number,
+  _maxEgressBytes: number,
+): string {
+  throw new UnimplementedError("worker.spawnBunSync");
+}
```

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -6,21 +6,40 @@ import {
 } from "@capcli/protocol";
 import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
 import { assertNoVaultLeakCore } from "./privacy.core";
-import { spawnBunWorkerAdapter } from "./worker.adapter";
+import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
 import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";
 
+function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
+  const encoded = canonicalizeEnvelope(input);
+  validateWorkerEgressCore(encoded.length, maxEgressBytes);
+  assertNoVaultLeakCore(encoded, vaultLiterals);
+  return encoded;
+}
+
+function decodeTurnWorkerOutput(rawOut: string, vaultLiterals: readonly string[]): TurnOutputEnvelope {
+  assertNoVaultLeakCore(rawOut, vaultLiterals);
+  return decodeTurnOutputCore(parseJcs(rawOut));
+}
+
 export async function runColdCellWorker(
   bundlePath: string,
   input: TurnInputEnvelope,
   timeoutMs: number,
   maxEgressBytes: number,
   vaultLiterals: readonly string[],
 ): Promise<TurnOutputEnvelope> {
-  const encoded = canonicalizeEnvelope(input);
-  validateWorkerEgressCore(encoded.length, maxEgressBytes);
-  assertNoVaultLeakCore(encoded, vaultLiterals);
+  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
   const rawOut = await spawnBunWorkerAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
-  assertNoVaultLeakCore(rawOut, vaultLiterals);
-  return decodeTurnOutputCore(parseJcs(rawOut));
+  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
+}
+
+export function runColdCellWorkerSync(
+  bundlePath: string,
+  input: TurnInputEnvelope,
+  timeoutMs: number,
+  maxEgressBytes: number,
+  vaultLiterals: readonly string[],
+): TurnOutputEnvelope {
+  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
+  const rawOut = spawnBunWorkerSyncAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
+  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
 }
```

```diff
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -1,4 +1,15 @@
-import { type JcsObject, UnimplementedError, type ViewDefinition, type ViewEnvelope, type ViewPagination } from "@capcli/protocol";
+import {
+  type JcsObject,
+  type RegistryViewEntry,
+  UnimplementedError,
+  type ViewDefinition,
+  type ViewEnvelope,
+  type ViewPagination,
+} from "@capcli/protocol";
+
+export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
+  throw new UnimplementedError("view.buildDefinition");
+}
 
 export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
   throw new UnimplementedError("view.bindScopeParams");
```

```diff
--- a/packages/engine/src/view.wire.ts
+++ b/packages/engine/src/view.wire.ts
@@ -1,6 +1,17 @@
-import { type EngineStoreHandle, FROZEN_LIMITS, type ViewDefinition, type ViewEnvelope, type ViewQueryInput } from "@capcli/protocol";
+import {
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryViewEntry,
+  type ViewDefinition,
+  type ViewEnvelope,
+  type ViewQueryInput,
+} from "@capcli/protocol";
 import { executeReadonlyViewQueryAdapter } from "./sqlite-ops.adapter";
-import { assembleViewEnvelopeCore, bindViewScopeParamsCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";
+import {
+  assembleViewEnvelopeCore,
+  bindViewScopeParamsCore,
+  buildViewDefinitionCore,
+  buildViewPaginationCore,
+  computeViewResultHashCore,
+} from "./view.core";
+
+export function buildViewDefinition(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
+  return buildViewDefinitionCore(viewId, sql, entry);
+}
```

```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -66,18 +66,20 @@ export function commitCutoverAtomicAdapter(_store: EngineStoreHandle, _input: Cu
 
 export function repairQuarantinedCellAdapter(
   _store: EngineStoreHandle,
+  _scopeKey: string,
   _cellType: string,
   _partitionKey: string,
   _dropPoison: boolean,
 ): CellRepairResult {
   throw new UnimplementedError("sqlite.repairCell");
 }
 
 export function putBlobAdapter(
   _store: EngineStoreHandle,
   _scopeKey: string,
   _bytes: Uint8Array,
   _mime: string,
+  _strictIsolation: boolean,
   _ref?: BlobRefInput,
 ): string {
   throw new UnimplementedError("sqlite.putBlob");
```

```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -25,10 +25,13 @@ export function insertAdmittedSignalAdapter(
 export function readAdmissionContextAdapter(
   _store: EngineStoreHandle,
   _target: string,
   _scopeKey: string,
+  _permitId: string,
+  _corrId?: string,
   _precondition?: SignalPrecondition,
 ): AdmissionContext {
   throw new UnimplementedError("sqlite.readAdmissionContext");
 }
 
 export function readSignalTurnContextAdapter(_store: EngineStoreHandle, _signal: SignalRow): ClaimedTurnContext {
   throw new UnimplementedError("sqlite.readSignalTurnContext");
 }
 
-export function claimNextSignalsAdapter(_store: EngineStoreHandle, _bundleDir: string, _leaseUntil: number): readonly SignalRow[] {
+export function claimNextSignalsAdapter(_store: EngineStoreHandle, _leaseUntil: number, _limit: number): readonly SignalRow[] {
   throw new UnimplementedError("sqlite.claimSignals");
 }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -1,6 +1,7 @@
 import {
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
+  FROZEN_LIMITS,
   type InstanceConfig,
   type RuntimeEnv,
   type RuntimeMetaRow,
@@ -31,7 +32,7 @@ export function openEngineStore(dbPath: string): EngineStoreHandle {
   const safePath = assertSafeDbPathCore(dbPath);
   const handle = openSqliteDbAdapter(safePath);
   const pragmas = readBootPragmasAdapter(handle);
-  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
+  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
   execSqliteDdlAdapter(handle, buildCoreSchemaDdlCore());
   return handle;
 }
@@ -45,9 +46,9 @@ export function reconcileCellIndexes(
   return statements;
 }
 
-export function repairQuarantinedCell(store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
+export function repairQuarantinedCell(store: EngineStoreHandle, scopeKey: string, cellTarget: string, dropPoison: boolean): CellRepairResult {
   const parsed = parseCellTargetCore(cellTarget);
-  return repairQuarantinedCellAdapter(store, parsed.cellType, parsed.partitionKey, dropPoison);
+  return repairQuarantinedCellAdapter(store, scopeKey, parsed.cellType, parsed.partitionKey, dropPoison);
 }
```

```diff
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -21,11 +21,12 @@ export function putBlob(
   scopeKey: string,
   bytes: Uint8Array,
   mime: string,
   allowedMime: readonly string[],
   maxBytes: number,
+  strictIsolation: boolean,
   ref?: BlobRefInput,
 ): string {
   assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
-  return putBlobAdapter(store, scopeKey, bytes, mime, ref);
+  return putBlobAdapter(store, scopeKey, bytes, mime, strictIsolation, ref);
 }
```

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -21,6 +21,10 @@ export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthCo
   return assertActivePermitCore(row, ctx, nowMs);
 }
 
+export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
+  return narrowScopeKeyCore(permitScope, requestedScope);
+}
+
 export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
   const scopedKey = narrowScopeKeyCore(input.scope_key);
   return insertPermitAdapter(store, input, scopedKey);
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -1,4 +1,4 @@
-import { type MirrorConfig, type MirrorHead, createCapcliError } from "@capcli/protocol";
+import { type MirrorConfig, type MirrorHead, type MirrorLease, createCapcliError } from "@capcli/protocol";
 import {
   applyWalChunkAdapter,
   compressFileZstAdapter,
@@ -26,25 +26,25 @@ export async function initMirrorSeed(
   dbPath: string,
   instanceId: string,
   nowMs: number = nowMsAdapter(),
-): Promise<MirrorHead> {
+): Promise<MirrorLease> {
   const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
   const baseBytes = compressFileZstAdapter(dbPath);
   await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, sha256BytesAdapter(baseBytes)), baseBytes);
   const headKey = buildMirrorHeadKeyCore(config.uri);
   const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMs };
   const headBytes = encodeMirrorHeadCore(head);
-  await s3PutObjectAdapter(
+  const etag = await s3PutObjectAdapter(
     headKey,
     signS3RequestCore("PUT", headKey, buildMirrorIfNoneMatchHeadersCore(), sha256BytesAdapter(headBytes)),
     headBytes,
   );
-  return head;
+  return { head, etag: etag ?? "" };
 }
 
 export async function claimMirrorOnBoot(
   config: MirrorConfig,
   dbPath: string,
   instanceId: string,
   nowMs: number = nowMsAdapter(),
-): Promise<MirrorHead> {
+): Promise<MirrorLease> {
   const headUrl = buildMirrorHeadKeyCore(config.uri);
   const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
   if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
@@ -57,41 +57,42 @@ export async function claimMirrorOnBoot(
   for (const chunkUrl of chunkKeys) {
     const walObj = await s3GetObjectAdapter(chunkUrl, signS3RequestCore("GET", chunkUrl, {}, ""));
     if (walObj !== null) applyWalChunkAdapter(dbPath, walObj.bytes);
   }
-  const claimed: MirrorHead = { ...head, epoch: head.epoch + 1, holder_id: instanceId, etag: headObj.etag ?? "" };
+  const claimed: MirrorLease = {
+    head: { ...head, epoch: head.epoch + 1, holder_id: instanceId },
+    etag: headObj.etag ?? "",
+  };
   return flushMirrorCheckpoint(config, dbPath, claimed, nowMs);
 }
 
 export async function shipWalChunks(
   config: MirrorConfig,
   dbPath: string,
-  head: MirrorHead,
+  lease: MirrorLease,
   nowMs: number = nowMsAdapter(),
-): Promise<MirrorHead> {
-  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, head.gen, head.wal_bytes);
-  const delta = readWalDeltaAdapter(dbPath, head.wal_bytes);
-  if (delta.byteLength === 0) return head;
+): Promise<MirrorLease> {
+  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, lease.head.gen, lease.head.wal_bytes);
+  const delta = readWalDeltaAdapter(dbPath, lease.head.wal_bytes);
+  if (delta.byteLength === 0) return lease;
   await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, sha256BytesAdapter(delta)), delta);
-  return refreshMirrorHeartbeat(config, { ...head, wal_bytes: head.wal_bytes + delta.byteLength }, nowMs);
+  return refreshMirrorHeartbeat(config, { ...lease, head: { ...lease.head, wal_bytes: lease.head.wal_bytes + delta.byteLength } }, nowMs);
 }
 
 export async function flushMirrorCheckpoint(
   config: MirrorConfig,
   dbPath: string,
-  head: MirrorHead,
+  lease: MirrorLease,
   nowMs: number = nowMsAdapter(),
-): Promise<MirrorHead> {
+): Promise<MirrorLease> {
   checkpointSqliteTruncateAdapter(dbPath);
-  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen + 1);
+  const baseUrl = buildMirrorBaseKeyCore(config.uri, lease.head.gen + 1);
   const baseBytes = compressFileZstAdapter(dbPath);
   await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
-  return refreshMirrorHeartbeat(config, { ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl }, nowMs);
+  return refreshMirrorHeartbeat(
+    config,
+    { ...lease, head: { ...lease.head, gen: lease.head.gen + 1, wal_bytes: 0, base_key: baseUrl } },
+    nowMs,
+  );
 }
 
-export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
+export async function refreshMirrorHeartbeat(config: MirrorConfig, lease: MirrorLease, nowMs: number = nowMsAdapter()): Promise<MirrorLease> {
   const headUrl = buildMirrorHeadKeyCore(config.uri);
-  const nextHead: MirrorHead = { ...head, heartbeat_ts: nowMs };
+  const nextHead: MirrorHead = { ...lease.head, heartbeat_ts: nowMs };
   const body = encodeMirrorHeadCore(nextHead);
-  const cond = head.etag !== undefined && head.etag.length > 0 ? buildMirrorIfMatchHeadersCore(head.etag) : {};
-  await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
-  return nextHead;
+  const cond = lease.etag.length > 0 ? buildMirrorIfMatchHeadersCore(lease.etag) : {};
+  const nextEtag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
+  return { head: nextHead, etag: nextEtag ?? lease.etag };
 }
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -1,4 +1,4 @@
-import { type CellMode, type Effect, type TransitionPair, type TurnInputEnvelope, UnimplementedError } from "@capcli/protocol";
+import { type CellMode, type Effect, type TransitionPair, type TurnInputEnvelope, type TurnViewData, UnimplementedError } from "@capcli/protocol";
 import type { ClaimedTurnContext } from "./driver.types";
 import type { SignalRow } from "./store.types";
 
@@ -10,7 +10,27 @@ export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number
   throw new UnimplementedError("dispatch.assertTurnBudget");
 }
 
-export function buildTurnInputCore(_signal: SignalRow, _nowMs: number, _ctx: ClaimedTurnContext): TurnInputEnvelope {
+export function deriveRequiredRightCore(_target: string): string {
+  throw new UnimplementedError("dispatch.deriveRequiredRight");
+}
+
+export function assertAdmissionQueueSpaceCore(_queueFull: boolean): void {
+  throw new UnimplementedError("dispatch.assertAdmissionQueueSpace");
+}
+
+export function assertAdmissionTurnCeilingCore(_corrTurnCount: number, _turnBudgetCeiling: number | null): void {
+  throw new UnimplementedError("dispatch.assertAdmissionTurnCeiling");
+}
+
+export function computeWorkerBatchSizeCore(_maxWorkers: number): number {
+  throw new UnimplementedError("dispatch.computeWorkerBatchSize");
+}
+
+export function buildTurnInputCore(
+  _signal: SignalRow,
+  _nowMs: number,
+  _ctx: ClaimedTurnContext,
+  _prefetchedViews: Readonly<Record<string, TurnViewData>>,
+): TurnInputEnvelope {
   throw new UnimplementedError("dispatch.buildTurnInput");
 }
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -5,17 +5,23 @@ import {
   type DispatchCycleResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type SystemLimits,
+  type TurnInputEnvelope,
+  type TurnOutputEnvelope,
+  type TurnViewData,
   type WaitStatus,
   createCapcliError,
 } from "@capcli/protocol";
-import { deriveTurnUuid } from "@capcli/sdk";
+import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
 import {
+  assertAdmissionQueueSpaceCore,
+  assertAdmissionTurnCeilingCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
+  computeWorkerBatchSizeCore,
+  deriveRequiredRightCore,
   extractMutatedStatusCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
+import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
-import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
+import { nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
-import { canSatisfyTaintCore } from "./permit.core";
-import { redactSecretsCore } from "./privacy.core";
+import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
 import {
   cancelSignalAdapter,
   claimNextSignalsAdapter,
@@ -30,52 +36,113 @@ import {
   replayDlqSignalAdapter,
   stageIoProbeOutboxAdapter,
 } from "./sqlite-ops.adapter";
 import { assertDiskMarginCore, assertTxnBudgetCore } from "./store.core";
 import type { SignalRow } from "./store.types";
-import { runColdCellWorker } from "./worker.wire";
+import { readInstanceConfig } from "./store.wire";
+import { executeViewQuery } from "./view.wire";
+import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
+
+type PreparedTurn =
+  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
+  | {
+      readonly kind: "worker";
+      readonly turnCtx: ClaimedTurnContext;
+      readonly turnInput: TurnInputEnvelope;
+      readonly vaultLiterals: readonly string[];
+    };
 
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
   const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
   if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
   if (!canSatisfyTaintCore(input.taint, input.requireClean ?? false)) {
     throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
   }
-  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.precondition);
+  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.permitId, input.corrId, input.precondition);
+  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(input.target))) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${input.target}`, "caller");
+  }
+  assertAdmissionQueueSpaceCore(adm.queueFull);
+  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
   evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
   const auditPayload = redactSecretsCore(input.payload, input.schema);
+  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs)));
   const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
   return insertAdmittedSignalAdapter(store, input, auditPayload, idempotencyKey);
 }
 
-async function executeSingleTurn(
+function executeTurnPrefetches(
+  store: EngineStoreHandle,
+  scopeKey: string,
+  prefetchDefs: readonly ClaimedPrefetchRequest[],
+  maxPrefetchBytes: number,
+): Readonly<Record<string, TurnViewData>> {
+  const out: Record<string, TurnViewData> = {};
+  let totalBytes = 0;
+  for (const req of prefetchDefs) {
+    const res = executeViewQuery(store, req.def, { scopeKey, params: req.params });
+    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
+    totalBytes += utf8ByteLengthAdapter(canonicalizeEnvelope(entry));
+    if (totalBytes > maxPrefetchBytes) {
+      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
+    }
+    out[req.slot] = entry;
+  }
+  return out;
+}
+
+function prepareTurnExecution(store: EngineStoreHandle, sig: SignalRow, turnStart: number, limits: SystemLimits): PreparedTurn {
+  const turnCtx = readSignalTurnContextAdapter(store, sig);
+  assertPreTurnPermitCore(turnCtx, sig, turnStart);
+  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
+  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
+  if (!sig.target.startsWith("io.")) {
+    evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
+  }
+  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
+  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
+  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
+  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs));
+  return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
+}
+
+function finalizeTurnExecution(
+  store: EngineStoreHandle,
+  sig: SignalRow,
+  turnCtx: ClaimedTurnContext,
+  output: TurnOutputEnvelope,
+  vaultLiterals: readonly string[],
+): DispatchCycleResult {
+  assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
+  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
+  validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
+  const txnStart = nowMsAdapter();
+  const committed = commitSignalTurnAdapter(store, sig.id, output);
+  assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
+  return committed;
+}
+
+function recordTurnFailure(store: EngineStoreHandle, signalId: string, err: unknown): DispatchCycleResult {
+  if (err instanceof CapcliDomainError) {
+    if (err.diagnostic.culprit === "engine") throw err;
+    return recordSignalFaultAdapter(store, signalId, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
+  }
+  return recordSignalFaultAdapter(store, signalId, "E_WORKER_CRASH", "cell", err instanceof Error ? err.message : String(err));
+}
+
+async function executeSingleTurn(
   store: EngineStoreHandle,
   bundleDir: string,
   sig: SignalRow,
   turnStart: number,
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
-  const turnCtx = readSignalTurnContextAdapter(store, sig);
-  assertPreTurnPermitCore(turnCtx, sig, turnStart);
-  assertCellTurnBudgetCore(sig.attempts, limits.max_attempts);
-  if (!sig.target.startsWith("io."))
-    evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
-  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
-  if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
-  const output = await runColdCellWorker(
-    bundleDir,
-    buildTurnInputCore(sig, turnStart, turnCtx),
-    limits.timeout_ms,
-    limits.max_call_egress_bytes,
-    turnCtx.vaultLiterals,
-  );
-  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
-  validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
-  assertTxnBudgetCore(nowMsAdapter() - turnStart, FROZEN_LIMITS.TXN_CEILING_MS);
-  return commitSignalTurnAdapter(store, sig.id, output);
+  try {
+    const prep = prepareTurnExecution(store, sig, turnStart, limits);
+    if (prep.kind === "staged") return prep.result;
+    const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
+    return finalizeTurnExecution(store, sig, prep.turnCtx, output, prep.vaultLiterals);
+  } catch (err) {
+    return recordTurnFailure(store, sig.id, err);
+  }
 }
 
 export async function runDispatchTick(
@@ -86,23 +153,36 @@ export async function runDispatchTick(
   const tickNow = nowMs ?? nowMsAdapter();
   reclaimExpiredLeasesAdapter(store, tickNow);
   assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const leaseUntil = computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms);
-  const claimed = claimNextSignalsAdapter(store, bundleDir, leaseUntil);
-  let committed = 0;
-  let failed = 0;
+  const batchSize = computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
+  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize);
+  const cycles = await Promise.all(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
+  return cycles.reduce(
+    (acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }),
+    { claimed: claimed.length, committed: 0, failed: 0 },
+  );
+}
+
+export function runDispatchBatchSync(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  nowMs?: number,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+): DispatchCycleResult {
+  const tickNow = nowMs ?? nowMsAdapter();
+  reclaimExpiredLeasesAdapter(store, tickNow);
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), 1);
+  let committed = 0;
+  let failed = 0;
   for (const sig of claimed) {
     try {
-      const cycle = await executeSingleTurn(store, bundleDir, sig, tickNow, limits);
+      const prep = prepareTurnExecution(store, sig, tickNow, limits);
+      const cycle =
+        prep.kind === "staged"
+          ? prep.result
+          : finalizeTurnExecution(
+              store,
+              sig,
+              prep.turnCtx,
+              runColdCellWorkerSync(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
+              prep.vaultLiterals,
+            );
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
-      if (!(err instanceof CapcliDomainError) || err.diagnostic.culprit === "engine") throw err;
-      const fault = recordSignalFaultAdapter(store, sig.id, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
+      const fault = recordTurnFailure(store, sig.id, err);
       committed += fault.committed;
       failed += fault.failed;
     }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -4,7 +4,7 @@ import {
   type EndpointBinding,
   type EngineStoreHandle,
   type IoExecutionResult,
   type MirrorConfig,
-  type MirrorHead,
+  type MirrorLease,
   type ReconcileIoInput,
   type ResourceOpSpec,
   type ResourceSpec,
@@ -12,6 +12,7 @@ import {
   createCapcliError,
 } from "@capcli/protocol";
 import { assertStrictJcs, parseJcs } from "@capcli/sdk";
+import { computeWorkerBatchSizeCore } from "./dispatch.core";
 import type { IoOutboxQuotaRecord } from "./driver.types";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { executeHardenedFetchAdapter } from "./http.adapter";
@@ -41,7 +42,7 @@ function checkUpstreamEchoLeak(
     const poisoned: IoExecutionResult = {
       status: "failed",
       error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
-      reply_payload: normalizeIoReplyCore(false, { detail: "secret leak redacted" }, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
+      reply_payload: normalizeIoReplyCore(false, undefined, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
     };
     markIoOutboxResultAdapter(store, outboxId, poisoned);
     return poisoned;
@@ -49,7 +50,12 @@ function checkUpstreamEchoLeak(
 }
 
 function runIoSimulation(store: EngineStoreHandle, outboxId: string, opSpec: ResourceOpSpec, simMode: SimMode): IoExecutionResult {
   const mockData = simMode === "mock" ? opSpec.simMock : undefined;
+  if (simMode === "mock") {
+    const resErrors = validateSchemaNodeCore(opSpec.res, mockData ?? null);
+    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "simMock schema mismatch", "cell");
+  }
   const dryRes: IoExecutionResult = {
     status: "done",
     http_status: 200,
@@ -67,7 +73,7 @@ async function executeIoRealCall(
   minCount: number,
   monthCount: number,
   nowMs: number,
-  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
-): Promise<IoExecutionResult> {
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
+): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
   assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
   const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
   const secretValues = Object.values(secrets);
   const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
   assertSafeEgressHostCore(targetUrl);
   assertNoVaultLeakCore(row.req_json, secretValues);
   const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
-  if (opSpec.delivery === "at_most_once" && mirror !== undefined) {
-    await shipWalChunks(mirror.config, store.dbPath, mirror.head, nowMs);
-  }
-  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, row.req_json);
+  const nextLease =
+    opSpec.delivery === "at_most_once" && mirror !== undefined
+      ? await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs)
+      : mirror?.lease;
+  const reqBody = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : row.req_json;
+  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, reqBody);
   const leaked = checkUpstreamEchoLeak(store, outboxId, response.body, secretValues);
-  if (leaked !== null) return leaked;
+  if (leaked !== null) return { result: leaked, mirror: nextLease };
   const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
-  const parsedBody = response.body.length > 0 ? parseJcs(response.body) : undefined;
+  const parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
     if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
   }
   const replyPayload = normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId);
   const result: IoExecutionResult = { ...baseResult, reply_payload: replyPayload };
   markIoOutboxResultAdapter(store, outboxId, result);
-  return result;
+  return { result, mirror: nextLease };
 }
 
 function executeIoOutboxRecord(
   store: EngineStoreHandle,
   record: IoOutboxQuotaRecord,
   binding: EndpointBinding,
   spec: ResourceSpec,
   simMode: SimMode,
   nowMs: number,
-  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
-): Promise<IoExecutionResult> {
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
+): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
   const opSpec = spec.operations[record.row.op];
   if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${record.row.op}`, "engine");
   if (simMode === "dry-run" || simMode === "mock") {
     if (simMode === "mock" && opSpec.simMock === undefined) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
     }
-    return Promise.resolve(runIoSimulation(store, record.row.id, opSpec, simMode));
+    return Promise.resolve({ result: runIoSimulation(store, record.row.id, opSpec, simMode), mirror: mirror?.lease });
   }
   return executeIoRealCall(store, record.row.id, binding, spec, opSpec, record.row, record.minCount, record.monthCount, nowMs, mirror);
 }
 
 export async function executeIoOutboxItem(
   store: EngineStoreHandle,
   outboxId: string,
   binding: EndpointBinding,
   spec: ResourceSpec,
   simMode: SimMode,
-  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
   nowMs: number = nowMsAdapter(),
 ): Promise<IoExecutionResult> {
-  return executeIoOutboxRecord(store, readIoOutboxItemAdapter(store, outboxId), binding, spec, simMode, nowMs, mirror);
+  const res = await executeIoOutboxRecord(store, readIoOutboxItemAdapter(store, outboxId), binding, spec, simMode, nowMs, mirror);
+  return res.result;
 }
 
+function resolveOutboxTarget(
+  store: EngineStoreHandle,
+  outboxId: string,
+  resources: Readonly<Record<string, ResourceSpec>>,
+  endpoints: Readonly<Record<string, EndpointBinding>>,
+  simMode: SimMode,
+) {
+  const record = readIoOutboxItemAdapter(store, outboxId);
+  const spec = resources[record.row.resource_id];
+  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
+  const binding = endpoints[spec.http.baseUrlRef.replace(/^endpoint:\/\//, "")];
+  if (binding === undefined && simMode !== "mock" && simMode !== "dry-run") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
+  }
+  return { record, spec, binding: binding ?? { baseUrl: "", egressHosts: [] } };
+}
+
 export async function runIoOutboxTick(
   store: EngineStoreHandle,
   resources: Readonly<Record<string, ResourceSpec>>,
-  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
   nowMs: number = nowMsAdapter(),
-): Promise<number> {
+): Promise<{ readonly processed: number; readonly mirror?: MirrorLease | undefined }> {
   const config = readInstanceConfig(store);
-  const ids = claimPendingIoOutboxIdsAdapter(store, nowMs, 16);
-  for (const outboxId of ids) {
-    const record = readIoOutboxItemAdapter(store, outboxId);
-    const spec = resources[record.row.resource_id];
-    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
-    const endpointKey = spec.http.baseUrlRef.replace(/^endpoint:\/\//, "");
-    const binding = config.endpoints[endpointKey];
-    if (binding === undefined && config.sim.mode !== "mock" && config.sim.mode !== "dry-run") {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
-    }
-    await executeIoOutboxRecord(store, record, binding ?? { baseUrl: "", egressHosts: [] }, spec, config.sim.mode, nowMs, mirror);
+  const ids = claimPendingIoOutboxIdsAdapter(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
+  if (mirror === undefined) {
+    await Promise.all(
+      ids.map((id) => {
+        const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode);
+        return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
+      }),
+    );
+    return { processed: ids.length };
+  }
+  let lease = mirror.lease;
+  for (const id of ids) {
+    const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode);
+    const res = await executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs, {
+      config: mirror.config,
+      lease,
+    });
+    if (res.mirror !== undefined) lease = res.mirror;
   }
-  return ids.length;
+  return { processed: ids.length, mirror: lease };
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -1,5 +1,6 @@
 import {
+  CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   type ResourceSpec,
   type SchemaNode,
@@ -24,6 +25,14 @@ import {
   formatWebhookTargetCore,
 } from "./webhook.core";
 
+function mapWebhookErrorStatus(err: unknown): 400 | 401 | 429 {
+  if (!(err instanceof CapcliDomainError)) return 400;
+  if (err.diagnostic.code === "E_PERMIT_INVALID" || err.diagnostic.code === "E_PERMIT_REVOKED") return 401;
+  if (err.diagnostic.code === "E_QUEUE_FULL") return 429;
+  return 400;
+}
+
 export function handleWebhookIngress(
   store: EngineStoreHandle,
   resource: ResourceSpec,
@@ -38,28 +47,32 @@ export function handleWebhookIngress(
   if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
   const permit = readWebhookPermitAdapter(store, resource.id);
   if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
-  const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
-  assertWebhookSignatureCore(
-    resource.webhook.scheme,
-    input.headers,
-    signedPayload,
-    secrets,
-    resource.webhook.toleranceSeconds,
-    input.nowMs,
-  );
-  const hook = resource.webhook;
-  const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
-  const target = formatWebhookTargetCore(hook.target, extracted.partitionKey);
-  const admitted = admitSignal(store, {
-    target,
-    payload: extracted.payload,
-    schema: targetSchema,
-    permitId: permit.id,
-    signalId: newEngineUuidAdapter(),
-    taint: permit.taint,
-    requireClean,
-    scopeKey: validateWebhookScopeCore(extracted.scopeKey),
-  });
-  return { httpStatus: 202, signalId: admitted.signal_id };
+  try {
+    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
+    assertWebhookSignatureCore(
+      resource.webhook.scheme,
+      input.headers,
+      signedPayload,
+      secrets,
+      resource.webhook.toleranceSeconds,
+      input.nowMs,
+    );
+    const hook = resource.webhook;
+    const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
+    const target = formatWebhookTargetCore(hook.target, extracted.partitionKey);
+    const admitted = admitSignal(store, {
+      target,
+      payload: extracted.payload,
+      schema: targetSchema,
+      permitId: permit.id,
+      signalId: newEngineUuidAdapter(),
+      taint: permit.taint,
+      requireClean,
+      scopeKey: validateWebhookScopeCore(extracted.scopeKey),
+    });
+    return { httpStatus: 202, signalId: admitted.signal_id };
+  } catch (err) {
+    return { httpStatus: mapWebhookErrorStatus(err) };
+  }
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -12,7 +12,14 @@ export {
   runLifecycleSweep,
   synthesizePii,
 } from "./data-lifecycle.wire";
-export { admitSignal, cancelSignal, reclaimExpiredLeases, replayDlqSignal, runDispatchTick, waitCorrSettled } from "./dispatch.wire";
+export {
+  admitSignal,
+  cancelSignal,
+  reclaimExpiredLeases,
+  replayDlqSignal,
+  runDispatchBatchSync,
+  runDispatchTick,
+  waitCorrSettled,
+} from "./dispatch.wire";
 export type { CellStateUpgrade, SignalPayloadUpgrade } from "./driver.types";
 export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
 export {
@@ -28,6 +35,7 @@ export {
   grantPermit,
   inspectPermit,
   listPermits,
+  narrowScopeKey,
   resolveVaultSecrets,
   revokePermit,
 } from "./permit.wire";
@@ -59,7 +67,7 @@ export {
   reconcileCellIndexes,
   repairQuarantinedCell,
 } from "./store.wire";
-export { executeViewQuery } from "./view.wire";
+export { buildViewDefinition, executeViewQuery } from "./view.wire";
 export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire";
-export { runColdCellWorker, runColdUpcastWorker } from "./worker.wire";
+export { runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker } from "./worker.wire";
```

Next (`Part 3/4`): `@capcli/governance`. Reply `next` to continue.



### Part 3/4 — `@capcli/governance`

```diff
--- a/packages/governance/src/verify.types.ts
+++ b/packages/governance/src/verify.types.ts
@@ -4,7 +4,6 @@ import type {
   RegistryCellEntry,
   RegistryViewEntry,
   ResourceSpec,
   ScenarioSpec,
   SystemManifest,
-  VaultRef,
 } from "@capcli/protocol";
 
 export interface CellAstCheckResult {
@@ -12,24 +11,26 @@ export interface CellAstCheckResult {
   readonly inferredRights: readonly string[];
 }
 
+export interface StagedSourceTexts {
+  readonly systemManifest: SystemManifest;
+  readonly libFileLocs: readonly number[];
+  readonly cellSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
+  readonly resourceSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
+  readonly scenarioSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
+  readonly views: readonly StagedExtractedView[];
+}
+
 export interface StagedCellModuleEntry {
   readonly filePath: string;
   readonly sourceText: string;
-  readonly workerBundleBytes: number;
+  readonly workerJsBytes: Uint8Array;
   readonly module: BuiltCellModule;
 }
 
 export interface StagedExtractedView {
   readonly id: string;
   readonly sql: string;
-  readonly entry: RegistryViewEntry;
 }
 
 export interface ExtractedBundleArtifacts {
   readonly systemManifest: SystemManifest;
   readonly libFileLocs: readonly number[];
   readonly cellModules: Readonly<Record<string, StagedCellModuleEntry>>;
   readonly registryCells: Readonly<Record<string, RegistryCellEntry>>;
   readonly views: Readonly<Record<string, StagedExtractedView>>;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
   readonly scenarios: readonly ScenarioSpec[];
-  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
-  readonly vaultRefs: readonly VaultRef[];
 }
```

```diff
--- a/packages/governance/src/verify.adapter.ts
+++ b/packages/governance/src/verify.adapter.ts
@@ -1,10 +1,14 @@
 import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
-import type { ExtractedBundleArtifacts } from "./verify.types";
+import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";
 
 export function nowMsGovAdapter(): number {
   return Date.now();
 }
 
+export function newGovUuidAdapter(): string {
+  return crypto.randomUUID();
+}
+
 export function resolveTsLibDirAdapter(): string {
   throw new UnimplementedError("verify.resolveTsLibDir");
 }
@@ -17,8 +21,12 @@ export function cleanupStagingDirAdapter(_stagingDir: string): void {
   throw new UnimplementedError("governance.cleanupStagingDir");
 }
 
-export function extractStagedArtifactsAdapter(_stagingDir: string, _sliceCell?: string): ExtractedBundleArtifacts {
-  throw new UnimplementedError("verify.extractStagedArtifacts");
+export function readStagedSourceTextsAdapter(_stagingDir: string, _sliceCell?: string): StagedSourceTexts {
+  throw new UnimplementedError("verify.readStagedSourceTexts");
+}
+
+export function loadBundledArtifactsAdapter(_stagingDir: string, _sources: StagedSourceTexts, _sliceCell?: string): ExtractedBundleArtifacts {
+  throw new UnimplementedError("verify.loadBundledArtifacts");
 }
```

```diff
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -9,7 +9,6 @@ import {
   UnimplementedError,
   type VerifyReport,
   type VerifyStageResult,
-  type ViewDefinition,
 } from "@capcli/protocol";
 
 export function buildFixturePrefetchedViewsCore(
@@ -28,10 +27,6 @@ export function checkSafeRetireCore(_prevRegistry: RegistryJson | null, _nextReg
   throw new UnimplementedError("governance.checkSafeRetire");
 }
 
-export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
-  throw new UnimplementedError("governance.buildViewDefinition");
-}
-
 export function buildViewTestParamsCore(_entry: RegistryViewEntry): JcsObject {
   throw new UnimplementedError("governance.buildViewTestParams");
 }
```

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -35,7 +35,7 @@ export function emitContractsDtsCore(_registry: RegistryJson): string {
 
 export function assembleStagedBundleCore(
   _bundleSha: string,
-  _stagingDir: string,
+  _bundleDir: string,
   _registry: RegistryJson,
   _contractsDts: string,
   _cellJsFiles: Readonly<Record<string, Uint8Array>>,
```

```diff
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -30,13 +30,13 @@ export function loadStagedBundle(bundlesDir: string, bundleSha: string): Staged
 
 export function buildBundleMetadata(
   archive: SourceArchive,
-  stagingDir: string,
+  bundleDir: string,
   cells: Readonly<Record<string, RegistryCellEntry>>,
   views: Readonly<Record<string, RegistryViewEntry>>,
   resources: Readonly<Record<string, ResourceSpec>>,
   cellJsFiles: Readonly<Record<string, Uint8Array>>,
   vaultRefs: readonly VaultRef[],
 ): StagedBundleArtifact {
   const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources));
   const registry = emitRegistryJsonCore(bundleSha, cells, views, resources);
-  return assembleStagedBundleCore(bundleSha, stagingDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
+  return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), cellJsFiles, vaultRefs);
 }
```

```diff
--- a/packages/governance/src/ts-host.wire.ts
+++ b/packages/governance/src/ts-host.wire.ts
@@ -13,18 +13,20 @@ export function typecheckBundleSources(stagingDir: string, tsLibDir: string): re
   return runTypecheckProgramCore(stagingDir, tsLibDir.length > 0 ? tsLibDir : resolveTsLibDirAdapter(), ts.version);
 }
 
+export function checkSourceAstPurity(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
+  return checkCellAstPurityCore(filePath, sourceText, sliceCell);
+}
+
 export function verifyCellAstAndCeilings(
   filePath: string,
   sourceText: string,
   manifest: CellManifest,
   workerBundleBytes: number,
   maxIndexes: number,
-  sliceCell?: string,
 ): CellAstCheckResult {
-  const astDiags = checkCellAstPurityCore(filePath, sourceText, sliceCell);
   const complexities = computeHandlerComplexitiesCore(sourceText);
   const inferredRights = inferCellRightsCore(sourceText);
   const ceilingDiags = enforceVerifyCeilingsCore(manifest, complexities, workerBundleBytes, maxIndexes);
-  return { diagnostics: [...astDiags, ...ceilingDiags], inferredRights };
+  return { diagnostics: ceilingDiags, inferredRights };
 }
```

```diff
--- a/packages/governance/src/scenario-run.core.ts
+++ /dev/null
@@ -1,11 +0,0 @@
-import { type EngineStoreHandle, type ScenarioHarness, UnimplementedError } from "@capcli/protocol";
-import type { ExtractedBundleArtifacts } from "./verify.types";
-
-export function createScenarioHarnessCore(
-  _store: EngineStoreHandle,
-  _stagingDir: string,
-  _artifacts: ExtractedBundleArtifacts,
-  _scopeKey: string,
-  _startMs: number,
-): ScenarioHarness {
-  throw new UnimplementedError("governance.createScenarioHarness");
-}
```

```diff
--- /dev/null
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -0,0 +1,11 @@
+import { type EngineStoreHandle, type ScenarioHarness, UnimplementedError } from "@capcli/protocol";
+import type { ExtractedBundleArtifacts } from "./verify.types";
+
+export function createScenarioHarness(
+  _store: EngineStoreHandle,
+  _stagingDir: string,
+  _artifacts: ExtractedBundleArtifacts,
+  _scopeKey: string,
+  _startMs: number,
+): ScenarioHarness {
+  throw new UnimplementedError("governance.createScenarioHarness");
+}
```

```diff
--- a/packages/governance/src/upcast.wire.ts
+++ b/packages/governance/src/upcast.wire.ts
@@ -5,6 +5,7 @@ import {
   readPendingUpcastSignals,
   runColdUpcastWorker,
 } from "@capcli/engine";
-import type { EngineStoreHandle, RegistryJson } from "@capcli/protocol";
+import { type EngineStoreHandle, type RegistryJson, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import { extractTargetCellAndMessageCore } from "./verify.core";
 
@@ -14,35 +15,43 @@ export async function collectPendingUpcasts(
   registry: RegistryJson,
   timeoutMs: number,
 ): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
-  const cellUpgrades: CellStateUpgrade[] = [];
-  for (const row of readPendingUpcastCells(store)) {
-    const targetCell = registry.cells[row.cellType];
-    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
-    const rawState = parseJcs(row.jsonState);
-    if (rawState === null) continue;
-    const res = await runColdUpcastWorker(
-      bundleDir,
-      { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: rawState },
-      timeoutMs,
-    );
-    cellUpgrades.push({
-      cellType: row.cellType,
-      scopeKey: row.scopeKey,
-      partitionKey: row.partitionKey,
-      expectedEpoch: row.stateEpoch,
-      toSchemaVer: targetCell.schema_ver,
-      nextJsonState: canonicalizeJcs(res.value),
-    });
-  }
-  const signalUpgrades: SignalPayloadUpgrade[] = [];
-  for (const sig of readPendingUpcastSignals(store)) {
-    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
-    const targetCell = registry.cells[cellId];
-    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
-    const rawPayload = parseJcs(sig.payloadRef);
-    if (rawPayload === null) continue;
-    const res = await runColdUpcastWorker(
-      bundleDir,
-      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: rawPayload },
-      timeoutMs,
-    );
-    signalUpgrades.push({ signalId: sig.signalId, toSchemaVer: targetCell.schema_ver, nextPayloadRef: canonicalizeJcs(res.value) });
-  }
+  const cellJobs = readPendingUpcastCells(store).flatMap((row) => {
+    const targetCell = registry.cells[row.cellType];
+    if (targetCell === undefined || row.schemaVer === targetCell.schema_ver) return [];
+    if (row.schemaVer > targetCell.schema_ver) {
+      throw createCapcliError("E_SCHEMA_DRIFT", `cell ${row.cellType} schema_ver ${row.schemaVer} > ${targetCell.schema_ver}`, "caller");
+    }
+    return [
+      runColdUpcastWorker(
+        bundleDir,
+        { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
+        timeoutMs,
+      ).then((res): CellStateUpgrade => ({
+        cellType: row.cellType,
+        scopeKey: row.scopeKey,
+        partitionKey: row.partitionKey,
+        expectedEpoch: row.stateEpoch,
+        toSchemaVer: targetCell.schema_ver,
+        nextJsonState: canonicalizeJcs(res.value),
+      })),
+    ];
+  });
+  const signalJobs = readPendingUpcastSignals(store).flatMap((sig) => {
+    if (sig.payloadRef.startsWith("blob://")) return [];
+    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
+    const targetCell = registry.cells[cellId];
+    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) return [];
+    return [
+      runColdUpcastWorker(
+        bundleDir,
+        { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
+        timeoutMs,
+      ).then((res): SignalPayloadUpgrade => ({
+        signalId: sig.signalId,
+        toSchemaVer: targetCell.schema_ver,
+        nextPayloadRef: canonicalizeJcs(res.value),
+      })),
+    ];
+  });
+  const [cellUpgrades, signalUpgrades] = await Promise.all([Promise.all(cellJobs), Promise.all(signalJobs)]);
   return { cellUpgrades, signalUpgrades };
 }
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,4 +1,11 @@
-import { executeViewQuery, openEngineStore, readActiveBundle, runColdCellWorker, runColdUpcastWorker } from "@capcli/engine";
+import {
+  buildViewDefinition,
+  executeViewQuery,
+  openEngineStore,
+  readActiveBundle,
+  runColdCellWorker,
+  runColdUpcastWorker,
+} from "@capcli/engine";
 import {
   CapcliDomainError,
   type CellFixtureTurn,
   type Diagnostic,
@@ -13,34 +20,44 @@ import {
   createCapcliError,
 } from "@capcli/protocol";
 import { canonicalizeEnvelope } from "@capcli/sdk";
-import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
+import { parseRegistryJson } from "./bundle.wire";
+import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
 import { checkGoldenDiffCore } from "./diff.core";
-import { createScenarioHarnessCore } from "./scenario-run.core";
+import { createScenarioHarness } from "./scenario-run.wire";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
-import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
+import { checkSourceAstPurity, typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
 import { collectPendingUpcasts } from "./upcast.wire";
 import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
 import {
   assertFixtureExpectEffectsCore,
   assertViewTenantIsolationCore,
   buildFixturePrefetchedViewsCore,
-  buildViewDefinitionCore,
   buildViewTestParamsCore,
   checkSafeRetireCore,
   resolveFixturePartitionKeyCore,
 } from "./verify.core";
-import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types";
+import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";
+
+export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
+  const start = nowMsGovAdapter();
+  const diagnostics: Diagnostic[] = [...verifyLibCeilings(sources.libFileLocs)];
+  for (const entry of Object.values(sources.cellSources)) {
+    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText, options.sliceCell));
+  }
+  for (const entry of Object.values(sources.resourceSources)) {
+    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
+  }
+  for (const entry of Object.values(sources.scenarioSources)) {
+    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
+  }
+  return { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
+}
 
 export function runCompileStage(
   stagingDir: string,
   artifacts: ExtractedBundleArtifacts,
   options: VerifyOptions,
 ): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
   const start = nowMsGovAdapter();
-  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? ""), ...verifyLibCeilings(artifacts.libFileLocs)];
+  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? "")];
   const inferredRights: Record<string, readonly string[]> = {};
   for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
     const res = verifyCellAstAndCeilings(
       cellEntry.filePath,
       cellEntry.sourceText,
       cellEntry.module.manifest,
-      cellEntry.workerBundleBytes,
+      cellEntry.workerJsBytes.byteLength,
       artifacts.systemManifest.limits.max_indexes,
-      options.sliceCell,
     );
     diagnostics.push(...res.diagnostics);
     if (options.inferRights) inferredRights[cellId] = res.inferredRights;
@@ -78,7 +95,7 @@ export function runViewsIsolationStage(
     const viewSpec = artifacts.views[viewId];
     if (viewSpec === undefined) continue;
     try {
-      const def = buildViewDefinitionCore(viewId, viewSpec.sql, entry);
+      const def = buildViewDefinition(viewId, viewSpec.sql, entry);
       const params = buildViewTestParamsCore(entry);
       const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
       const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
@@ -102,38 +119,43 @@ async function runFixtureDeterminism(
 ): Promise<readonly Diagnostic[]> {
   const ver = fix.schemaVer ?? mod.manifest.schema_ver;
   const needsUpcast = ver < mod.manifest.schema_ver;
-  const stateVal =
-    needsUpcast && fix.state !== null
-      ? (
-          await runColdUpcastWorker(
-            stagingDir,
-            { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
-            limits.timeout_ms,
-          )
-        ).value
-      : fix.state;
-  const payloadVal = needsUpcast
-    ? (
-        await runColdUpcastWorker(
-          stagingDir,
-          { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
-          limits.timeout_ms,
-        )
-      ).value
-    : fix.payload;
-  const input = {
-    state: stateVal,
-    message: fix.message,
-    payload: payloadVal,
-    prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
-    ctx: {
-      ts: fix.ts ?? 0,
-      scope_key: "*",
-      taint: fix.taint ?? "clean",
-      corr_id: fix.name,
-      epoch: 1,
-      partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
-      permit_id: "verify",
-      signal_id: fix.name,
-    },
-  } as const;
-  const runA = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
-  const runB = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
-  if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
-    return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
+  try {
+    const stateVal =
+      needsUpcast && fix.state !== null
+        ? (
+            await runColdUpcastWorker(
+              stagingDir,
+              { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
+              limits.timeout_ms,
+            )
+          ).value
+        : fix.state;
+    const payloadVal = needsUpcast
+      ? (
+          await runColdUpcastWorker(
+            stagingDir,
+            { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
+            limits.timeout_ms,
+          )
+        ).value
+      : fix.payload;
+    const input = {
+      state: stateVal,
+      message: fix.message,
+      payload: payloadVal,
+      prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
+      ctx: {
+        ts: fix.ts ?? 0,
+        scope_key: "*",
+        taint: fix.taint ?? "clean",
+        corr_id: fix.name,
+        epoch: 1,
+        partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
+        permit_id: "verify",
+        signal_id: fix.name,
+      },
+    } as const;
+    const runA = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+    const runB = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+    if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
+      return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
+    }
+    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
+  } catch (err) {
+    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_DETERMINISM", String(err), "cell").diagnostic;
+    return [diag];
   }
-  return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
 }
@@ -161,7 +183,7 @@ function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: E
     const isolatedPath = cloneSnapshotFileAdapter(snapPath, stagingDir, `scenario_${idx}`);
     const store = openEngineStore(isolatedPath);
     try {
-      spec.run(createScenarioHarnessCore(store, stagingDir, artifacts, spec.scopeKey, startMs));
+      spec.run(createScenarioHarness(store, stagingDir, artifacts, spec.scopeKey, startMs));
     } catch (err) {
       const diag =
         err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
@@ -182,11 +204,16 @@ export async function runSnapshotAndTailStages(
 ): Promise<readonly VerifyStageResult[]> {
   const snapStart = nowMsGovAdapter();
   const { bundle: prevBundle } = readActiveBundle(store);
-  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
+  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
   const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
-  await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
+  try {
+    await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
+  } catch (err) {
+    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_AST", String(err), "cell").diagnostic;
+    snapDiags.push(diag);
+  }
   const snapStage: VerifyStageResult = {
     stage: "snapshot",
     ok: snapDiags.length === 0,
@@ -200,7 +227,8 @@ export async function runSnapshotAndTailStages(
     duration_ms: nowMsGovAdapter() - scenStart,
     diagnostics: scenDiags,
   };
+  const goldStart = nowMsGovAdapter();
   const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
-  const goldStage: VerifyStageResult = { stage: "surface_golden", ok: goldDiags.length === 0, duration_ms: 0, diagnostics: goldDiags };
+  const goldStage: VerifyStageResult = { stage: "surface_golden", ok: goldDiags.length === 0, duration_ms: nowMsGovAdapter() - goldStart, diagnostics: goldDiags };
   return [snapStage, scenStage, goldStage];
 }
```

```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -12,13 +12,20 @@ import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
 import { validateResourceSpecCore } from "./openapi.core";
 import {
   cleanupStagingDirAdapter,
-  extractStagedArtifactsAdapter,
+  loadBundledArtifactsAdapter,
   materializeBundleDirAdapter,
   nowMsGovAdapter,
+  readStagedSourceTextsAdapter,
   writeContractsDtsAdapter,
 } from "./verify.adapter";
 import { assembleVerifyReportCore } from "./verify.core";
 import type { ExtractedBundleArtifacts } from "./verify.types";
-import { proveWorkspaceViews, runCompileStage, runDeterminismStage, runSnapshotAndTailStages, runViewsIsolationStage } from "./verify.wire";
+import {
+  proveWorkspaceViews,
+  runAstPurityStage,
+  runCompileStage,
+  runDeterminismStage,
+  runSnapshotAndTailStages,
+  runViewsIsolationStage,
+} from "./verify.wire";
+
+function collectCellJsFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
+  return Object.fromEntries(Object.entries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes]));
+}
 
 function runResourcesStage(artifacts: ExtractedBundleArtifacts): VerifyStageResult {
@@ -47,16 +54,28 @@ async function executeFullVerify(
 export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
   const stagingDir = stageArchiveToDir(archive);
   try {
-    const artifacts = extractStagedArtifactsAdapter(stagingDir, options.sliceCell);
+    const sources = readStagedSourceTextsAdapter(stagingDir, options.sliceCell);
+    const astStage = runAstPurityStage(sources, options);
+    if (!astStage.ok) {
+      const emptyStaged = buildBundleMetadata(archive, stagingDir, {}, {}, {}, {}, []);
+      return assembleVerifyReportCore(emptyStaged, [astStage]);
+    }
+    const artifacts = loadBundledArtifactsAdapter(stagingDir, sources, options.sliceCell);
     const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts);
+    const vaultRefs = Object.values(artifacts.resources).flatMap((r) => r.vault_refs);
     const staged = buildBundleMetadata(
       archive,
       stagingDir,
       artifacts.registryCells,
       provenViews,
       artifacts.resources,
-      artifacts.cellJsFiles,
-      artifacts.vaultRefs,
+      collectCellJsFiles(artifacts),
+      vaultRefs,
     );
     writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
     const compiled = runCompileStage(stagingDir, artifacts, options);
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
-    if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [compiled.stage], inferred);
+    if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [astStage, compiled.stage], inferred);
     if (options.contractsOnly) {
       if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
-      return assembleVerifyReportCore(staged, [compiled.stage], inferred);
+      return assembleVerifyReportCore(staged, [astStage, compiled.stage], inferred);
     }
     if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, viewProofStage], inferred);
-    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, provenViews, viewProofStage, inferred);
+    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, provenViews, viewProofStage, inferred);
     if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
     return report;
   } finally {
```

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -2,6 +2,7 @@ import {
   commitCutoverAtomic,
   compressBundleCells,
   createBackupSnapshot,
+  openEngineStore,
   readAppliedBundle,
   reconcileCellIndexes,
   resolveVaultSecrets,
@@ -34,6 +35,7 @@ import {
 } from "./governance-store.adapter";
 import { collectPendingUpcasts } from "./upcast.wire";
 import {
   materializeBundleDirAdapter,
+  newGovUuidAdapter,
   nowMsGovAdapter,
   promotePublicSdkContractsAdapter,
   readStagedBundleDirAdapter,
@@ -45,7 +47,25 @@ export function listPendingApplies(store: EngineStoreHandle, status?: PendingApp
   return listPendingAppliesAdapter(store, status);
 }
 
-function stagePendingApply(
+async function dryRunStageSnapshot(
+  store: EngineStoreHandle,
+  bundle: StagedBundleArtifact,
+  snapshotDir: string,
+  changeClass: ChangeClass,
+  riskCard: RiskCard,
+  timeoutMs: number,
+): Promise<ApplyResult> {
+  const stageSnap = createBackupSnapshot(store, snapshotDir);
+  const snapStore = openEngineStore(stageSnap.filePath);
+  try {
+    await collectPendingUpcasts(snapStore, bundle.bundle_dir, bundle.registry, timeoutMs);
+    return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "staged", riskCard, undefined, stageSnap.snapshotId);
+  } finally {
+    snapStore.close();
+  }
+}
+
+function queuePendingApply(
   store: EngineStoreHandle,
   bundle: StagedBundleArtifact,
   options: ApplyOptions,
   changeClass: ChangeClass,
   riskCard: RiskCard,
   maxPendingApplies: number,
 ): ApplyResult {
   const createdAt = nowMsGovAdapter();
   const stageSnap = createBackupSnapshot(store, options.snapshotDir);
   materializeBundleDirAdapter(options.bundlesDir, bundle);
   const pending = insertPendingApplyAdapter(
     store,
     {
-      id: `${bundle.bundle_sha256.slice(0, 12)}_${createdAt}`,
+      id: newGovUuidAdapter(),
       root_id: options.rootId,
       bundle_sha256: bundle.bundle_sha256,
       base_bundle_sha: options.baseBundleSha ?? null,
       env: options.env,
       change_class: changeClass,
       proposed_by: options.proposedBy,
       created_at: createdAt,
       status: "pending",
     },
     maxPendingApplies,
   );
-  return buildApplyDecisionCore(
-    bundle.bundle_sha256,
-    changeClass,
-    options.stageOnly ? "staged" : "pending_approval",
-    riskCard,
-    pending.id,
-    stageSnap.snapshotId,
-  );
+  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "pending_approval", riskCard, pending.id, stageSnap.snapshotId);
 }
 
 export async function applyBundleCutover(
@@ -100,19 +120,25 @@ export async function applyBundleCutover(
   options: ApplyOptions,
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
+  if (options.approvePendingId !== undefined && options.principal !== "human") {
+    throw createCapcliError("E_SCOPE_DENIED", "pending apply approval requires human principal");
+  }
   assertApplyIntentCore(options.principal, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
   const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
   const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
   const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
-  if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    return stagePendingApply(store, bundle, options, changeClass, riskCard, limits.max_pending_applies);
+  if (options.stageOnly) {
+    return dryRunStageSnapshot(store, bundle, options.snapshotDir, changeClass, riskCard, limits.timeout_ms);
+  }
+  if (gate === "confirm" && options.approvePendingId === undefined) {
+    return queuePendingApply(store, bundle, options, changeClass, riskCard, limits.max_pending_applies);
   }
   resolveVaultSecrets(bundle.vault_refs);
   const snap = createBackupSnapshot(store, options.snapshotDir);
-  const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.staging_dir, bundle.registry, limits.timeout_ms);
+  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
+    reconcileCellIndexes(store, cellId, cellEntry.indexes);
+  }
+  const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
   commitCutoverAtomic(store, {
     bundle: {
       bundle_sha256: bundle.bundle_sha256,
       registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
       contracts_dts: bundle.contracts_dts,
       artifacts_zst: compressBundleCells(bundle.cell_js_files),
     },
     expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
     cellUpgrades,
     signalUpgrades,
     writeSeqDelta: 1,
   });
-  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
-    reconcileCellIndexes(store, cellId, cellEntry.indexes);
-  }
   materializeBundleDirAdapter(options.bundlesDir, bundle);
   promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
   if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
```

Next (`Part 4/4`): `@capcli/cli` & scaffold package deletion. Reply `next` to continue.




### Part 4/4 — `@capcli/cli` & Forked `@dyffr/*` Cleanup

```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,6 +1,5 @@
 import type {
   AuthenticatedPermit,
   CapcliVerb,
   Diagnostic,
-  EngineStoreHandle,
   ExitCode,
   JcsObject,
-  OutputFormat,
   Principal,
   RuntimeEnv,
   ScaffoldTargetKind,
   Taint,
 } from "@capcli/protocol";
 import type { AxisFlags, JsonValue, TransportFramePayload } from "@dyffr/contracts";
 
 export interface VerbResult {
   readonly verb: CapcliVerb;
   readonly stateModified: boolean;
   readonly data: JcsObject;
   readonly entities?: readonly JcsObject[] | undefined;
-  readonly readEpoch?: number | undefined;
-  readonly bundleSha?: string | undefined;
   readonly syncFrame?: TransportFramePayload | undefined;
-  readonly isTtyRender?: boolean | undefined;
+  readonly clientFiles?: Readonly<Record<string, string>> | undefined;
   readonly nextCommand: string;
 }
 
 export interface VerbCommandOptions {
   readonly env?: RuntimeEnv | undefined;
-  readonly ifState?: string | undefined;
   readonly permit?: string | undefined;
   readonly scopeKey?: string | undefined;
   readonly intent?: string | undefined;
@@ -66,10 +63,10 @@ export interface VerbCommandOptions {
   readonly rights?: readonly string[] | undefined;
   readonly turnBudget?: number | undefined;
-  readonly webhookResource?: string | undefined;
+  readonly webhook?: string | undefined;
   readonly note?: string | undefined;
   readonly mime?: string | undefined;
   readonly dropPoison?: boolean | undefined;
   readonly resolution?: "ok" | "fail" | undefined;
-  readonly payloadJson?: string | undefined;
+  readonly payload?: string | undefined;
   readonly recovery?: boolean | undefined;
   readonly webhookAddr?: string | undefined;
   readonly rpcAddr?: string | undefined;
@@ -106,7 +103,6 @@ export interface SurfaceContext {
   readonly workspaceDir: string;
   readonly stateDir: string;
   readonly storePath: string;
-  readonly outputFormat: OutputFormat;
   readonly isTty: boolean;
   readonly endpoint?: string | undefined;
   readonly permitToken?: string | undefined;
@@ -134,5 +130,3 @@ export interface DaemonHandle {
   readonly stop: () => Promise<void>;
   readonly waitUntilStopped: () => Promise<void>;
 }
-
-export type VerbDispatcher = (ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle) => Promise<VerbResult>;
```

```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -49,6 +49,7 @@ export interface CapcliTransportDeps {
   readonly headers: Readonly<Record<string, string>>;
   readonly isTty: boolean;
   readonly syncDb: SurfaceSyncDbConfig;
+  readonly remoteMode?: boolean | undefined;
 }
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -22,7 +22,7 @@ const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, syn
 
 function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
   if (kind === "boolean") return "boolean";
   if (kind === "number") return "number";
+  if (kind === "string_list") return "array";
   return "string";
 }
@@ -100,11 +100,11 @@ function flagNameOf(token: string): string {
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
   if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
     return {
-      passthroughArgv: ["--help"],
+      passthroughArgv: ["status", "--help"],
       permitToken: undefined,
       headers: {},
       verb: "status",
       positional: [],
       wireArgs: { help: true },
       syncFlags: {},
     };
   }
@@ -158,7 +158,9 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
   if (spec === undefined) {
     if (AXIS_FLAGS.includes(name)) {
+      const extraHdr = name === "--format" ? { "x-capcli-explicit-format": "1" } : {};
       return {
         ...acc,
         passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name],
         syncFlags: applyAxisFlag(name, val, acc.syncFlags),
+        headers: { ...acc.headers, ...extraHdr },
       };
     }
     throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
@@ -191,7 +193,7 @@ function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly stri
     throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
   }
   const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
-  return [...commandArgs, ...flags];
+  return [cmdSpec.verb, ...commandArgs, ...flags];
 }
```

```diff
--- a/packages/cli/src/dyffr-options.core.ts
+++ b/packages/cli/src/dyffr-options.core.ts
@@ -1,4 +1,5 @@
 import {
+  CLI_COMMAND_SPECS,
   type CapcliVerb,
   type JcsValue,
   type Principal,
   type RuntimeEnv,
   type ScaffoldTargetKind,
   type Taint,
   createCapcliError,
 } from "@capcli/protocol";
 import type { TransportInvocationInput } from "@dyffr/contracts";
 import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
@@ -47,8 +48,10 @@ function numOpt(val: JcsValue | undefined): number | undefined {
   return undefined;
 }
 
-const listOpt = (val: JcsValue | undefined): readonly string[] | undefined =>
-  typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
+function listOpt(val: JcsValue | undefined): readonly string[] | undefined {
+  if (Array.isArray(val)) return val.filter((s): s is string => typeof s === "string" && s.length > 0);
+  return typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
+}
 
 function hdrOrArgStr(
   h: Readonly<Record<string, string>>,
@@ -74,7 +77,6 @@ function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOpti
   return {
     env: parseEnv(hdrOrArgStr(h, "x-capcli-env", a, "env")),
     permit: strOpt(a["permit"]),
-    ifState: input.sync.ifState,
     scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
     intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
     corrId: hdrOrArgStr(h, "x-capcli-corr", a, "corr"),
@@ -134,29 +136,22 @@ function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOpti
     principal: parsePrincipal(strOpt(a["principal"])),
     taint: parseTaint(strOpt(a["taint"])),
     rights: listOpt(a["rights"]),
     turnBudget: numOpt(a["turn_budget"]),
-    webhookResource: strOpt(a["webhook_resource"]),
+    webhook: strOpt(a["webhook"]),
     note: strOpt(a["note"]),
     mime: strOpt(a["mime"]),
     dropPoison: boolOpt(a["drop_poison"]),
     resolution: parseResolution(strOpt(a["resolution"])),
-    payloadJson: strOpt(a["payload_json"]),
+    payload: strOpt(a["payload"]),
   };
 }
 
-function firstStr(a: Readonly<Record<string, JcsValue | undefined>>, keys: readonly string[]): string {
-  for (const key of keys) {
-    const v = strOpt(a[key]);
-    if (v !== undefined) return v;
-  }
-  return "";
-}
-
 export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
   const a = input.args;
-  const p0 = firstStr(a, ["sub", "view", "target"]);
-  const p1 = firstStr(a, ["payload", "params", "arg"]);
-  const p2 = strOpt(a["name"]) ?? "";
+  const posKeys = CLI_COMMAND_SPECS.find((c) => c.verb === verb)?.positionalKeys ?? [];
   const positional: string[] = [];
-  if (p0.length > 0) positional.push(p0);
-  if (p1.length > 0) positional.push(p1);
-  if (p2.length > 0) positional.push(p2);
+  for (const key of posKeys) {
+    const v = strOpt(a[key]);
+    if (v !== undefined) positional.push(v);
+  }
   return { verb, positional, options: buildOptionsFromInput(input) };
 }
```

```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,13 +1,11 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
+import { EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type {
   AxisFlags,
   JsonObject,
-  JsonValue,
   TransportCapabilities,
   TransportErrorPayload,
   TransportInvocationInput,
   TransportInvocationResult,
 } from "@dyffr/contracts";
-import { isJsonObject } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
 import type { CaughtFailure, VerbResult } from "./surface.types";
@@ -19,6 +17,11 @@ export function buildSyncDbConfigCore(workspaceDir: string, stateDir: string): S
   };
 }
 
+export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boolean, hasOut: boolean): number | undefined {
+  if (isTty || hasOut) return budget;
+  return Math.min(budget ?? TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_TOKENS);
+}
+
 export function buildSyncViewOptionsCore(sync: AxisFlags): SyncViewOptions {
   return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
 }
@@ -42,30 +45,30 @@ const buildErr = (code: string, message: string, traceId: string, retryable: boo
 });
 
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig")
-    return { outcome: "CONFLICT", exitCode: 4, error: buildErr(failure.code, failure.message, traceId, true) };
-  if (failure.kind === "other") return { outcome: "ERROR", exitCode: 1, error: buildErr("E_IO_UPSTREAM", failure.message, traceId, false) };
+    return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: buildErr(failure.code, failure.message, traceId, true) };
+  if (failure.kind === "other")
+    return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: buildErr("E_IO_UPSTREAM", failure.message, traceId, false) };
   const err = buildErr(failure.diagnostic.code, failure.diagnostic.remedy, traceId, false);
-  if (failure.exitCode === 4) return { outcome: "CONFLICT", exitCode: 4, error: err };
-  if (failure.exitCode === 5)
-    return { outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR", exitCode: 5, error: err };
-  if (failure.exitCode === 6) {
+  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err };
+  if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
+    return { outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR", exitCode: EXIT_CODES.GATE_OR_LEAK, error: err };
+  if (failure.exitCode === EXIT_CODES.PARKED) {
     const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "NEEDS_INPUT";
-    return { outcome, exitCode: 6, error: err };
+    return { outcome, exitCode: EXIT_CODES.PARKED, error: err };
   }
-  return { outcome: "ERROR", exitCode: 1, error: err };
+  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err };
 }
 
 export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
   if (result.syncFrame !== undefined) {
     return {
-      outcome: "OK",
-      exitCode: 0,
+      outcome: "OK",
+      exitCode: EXIT_CODES.OK,
       frame: { kind: result.syncFrame.kind, token: result.syncFrame.token, text: result.syncFrame.text, json: result.syncFrame.json },
       renderEntities: result.entities,
     };
   }
   return {
     outcome: "OK",
-    exitCode: 0,
+    exitCode: EXIT_CODES.OK,
     frame: { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) },
     renderEntities: result.entities,
   };
 }
 
 export function assertJcsObjectCore(value: JcsValue): JcsObject {
   if (!isJcsObject(value)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
   }
   return value;
 }
 
-export function buildQueryParamsCore(rawParams: JsonValue | undefined): JsonObject {
-  if (!isJsonObject(rawParams)) return {};
-  return rawParams;
-}
```

```diff
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewColumn, type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";
 
 export function buildSyncCacheDdlCore(): string {
@@ -9,13 +9,9 @@ export function buildMasterHmacInputCore(masterKey: string): string {
   return `capcli:dyffr_hmac:${masterKey}`;
 }
 
-export function assertSafeViewIdCore(viewId: string): string {
-  if (!/^[a-z0-9_]+$/.test(viewId)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid view id ${viewId}`);
-  return viewId;
-}
-
-export function resolveViewVolatileColsCore(columns: readonly RegistryViewColumn[]): readonly string[] {
-  return columns.filter((c) => c.field_class === "volatile" || c.field_class === "noise").map((c) => c.name);
+export function assertSafeIdentifierCore(id: string): string {
+  if (!/^[a-z0-9_]+$/.test(id)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid identifier ${id}`);
+  return id;
 }
 
 export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
@@ -57,6 +53,6 @@ export function buildAuthzIdentityCore(principal: string, scopeKey: string): { r
   return { principal, scope: scopeKey };
 }
 
-export function buildQueryFiltersCore(viewId: string, scopeKey: string): JsonObject {
-  return { view: viewId, scope_key: scopeKey };
+export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
+  return { view: viewId, scope_key: scopeKey, params };
 }
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -4,11 +4,9 @@ import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
   type EntityRecord,
   type FieldsRegistry,
   type JsonObject,
   type ParsedToken,
   type ViewSig,
   ViewSigError,
-  isJsonObject,
-  parseJsonValue,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
@@ -37,8 +35,8 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
     getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
       const row = raw.getRow(scope, stateDigest);
       if (row === null) return null;
-      const parsed = parseJsonValue(row.entitiesJson);
-      const entities = parsed !== null && Array.isArray(parsed) ? parsed.filter(isJsonObject) : [];
+      const parsed = parseJcs(row.entitiesJson);
+      const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
       return { ...row.record, entities };
     },
@@ -66,11 +64,12 @@ function buildSyncScopeMeta(
   viewId: string,
   principal: string,
   scopeKey: string,
+  params: JsonObject,
   crypto: CryptoProvider,
 ): SyncScopeMeta {
   const policyConfig = compileEntityPolicyConfigCore(entry);
   const policy = bindEntityPolicy(viewId, policyConfig);
   const codec = createCodec(policy, { crypto });
   const authz = buildAuthzIdentityCore(principal, scopeKey);
-  const filters = buildQueryFiltersCore(viewId, scopeKey);
+  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
   const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
   return { viewId, registryView: entry, policy, codec, scope };
 }
@@ -119,7 +118,7 @@ function buildPrevInput(
 }
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
-  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.crypto);
+  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
   const snapshot = executeWorkspaceView(input.store, input.stateDir, input.viewId, input.scopeKey, input.params, entry, input.view.after);
   const currState = meta.codec.hashState(1, snapshot.items);
   const cas = String(snapshot.readEpoch);
@@ -148,16 +147,19 @@ export function checkEmitIfState(
   ifStateToken: string,
   viewId: string,
   entry: RegistryViewEntry,
-  expectedScope: string,
+  principal: string,
+  scopeKey: string,
+  crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
 ): number {
+  const meta = buildSyncScopeMeta(entry, viewId, principal, scopeKey, {}, crypto);
   const tok = parseToken(ifStateToken);
-  if (tok.scope !== null && tok.scope !== expectedScope)
+  if (tok.scope !== null && tok.scope !== meta.scope)
     throw viewSigFailure("SCOPE_MISMATCH", `scope ${tok.scope} does not match expected scope`);
   if (tok.cas !== currentCas)
     throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
-  const policy = bindEntityPolicy(viewId, compileEntityPolicyConfigCore(entry));
-  assertVisible(policy, tok.viewSig, { targetKey, requiredFields });
+  assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields });
   return Number(tok.cas);
 }
```

```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -1,8 +1,8 @@
 import { readActiveBundle } from "@capcli/engine";
 import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
-import { assertJcsObjectCore, buildQueryParamsCore, buildSyncViewOptionsCore, extractFenceTargetKeyCore } from "./dyffr.core";
+import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import type { VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
@@ -19,8 +19,11 @@ export async function runQueryCycle(
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
   const rawParams = input.args["params"];
   const explicitParams: JsonObject =
-    typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
+    typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : isJcsObject(rawParams) ? rawParams : {};
   const params: JsonObject = { ...inspectParams, ...explicitParams };
+  const viewOpts = {
+    ...buildSyncViewOptionsCore(input.sync),
+    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, input.args["out"] !== undefined),
+  };
   const syncDb = openSyncCacheDb(deps.syncDb);
   try {
     const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
@@ -35,7 +38,7 @@ export async function runQueryCycle(
         crypto,
         syncDb,
         activeBundleSha: meta.active_bundle_sha ?? "",
-        view: buildSyncViewOptionsCore(input.sync),
+        view: viewOpts,
         sinceToken: input.sync.since,
         haveToken: input.sync.have,
       },
@@ -43,12 +46,9 @@ export async function runQueryCycle(
     return {
       verb,
       stateModified: false,
       data: { view: viewId },
       entities: cycle.frame.renderEntities,
-      readEpoch: meta.write_seq,
-      syncFrame:
-        cycle.frame.kind === "plan"
-          ? undefined
-          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
+      syncFrame: { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
       nextCommand: `capcli query ${viewId}`,
     };
   } finally {
@@ -57,18 +57,21 @@ export async function runQueryCycle(
 }
 export function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
+  principal: string,
   scopeKey: string,
 ): { readonly scopeKey: string; readonly expectedEpoch: number } {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
   const targetKey = extractFenceTargetKeyCore(target);
+  const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
   const expectedEpoch = checkEmitIfState(
     input.sync.ifState ?? "",
     metaView.viewId,
     viewEntry,
+    principal,
     scopeKey,
+    crypto,
     targetKey,
     metaView.requiredFields,
     String(meta.write_seq),
```

```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,19 +1,20 @@
-import { authenticatePermit, executeViewQuery, readActiveBundle } from "@capcli/engine";
+import { authenticatePermit, buildViewDefinition, executeViewQuery, narrowScopeKey, readActiveBundle } from "@capcli/engine";
 import { listPendingApplies } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type EngineStoreHandle,
   type JcsObject,
   type RegistryViewEntry,
+  type ViewEnvelope,
   createCapcliError,
 } from "@capcli/protocol";
 import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
 import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertSafeViewIdCore, resolveViewVolatileColsCore } from "./sync-cache.core";
+import { assertSafeIdentifierCore } from "./sync-cache.core";
 
 export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
-  if (ctx.preAuth !== undefined && opts.permit === undefined) return ctx.preAuth;
+  if (ctx.preAuth !== undefined) return ctx.preAuth;
   return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
 }
@@ -30,22 +31,15 @@ export function executeWorkspaceView(
   params: JcsObject,
   entry: RegistryViewEntry,
   afterKey?: string,
-): { readonly items: readonly JcsObject[]; readonly readEpoch: number } {
-  const safeId = assertSafeViewIdCore(viewId);
-  const { meta } = readActiveBundle(store);
-  const sql = resolveViewSql(stateDir, safeId, meta.active_bundle_sha);
+  activeBundleSha?: string | null,
+): { readonly items: readonly JcsObject[]; readonly readEpoch: number; readonly envelope: ViewEnvelope } {
+  const safeId = assertSafeIdentifierCore(viewId);
+  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readActiveBundle(store).meta.active_bundle_sha;
+  const sql = resolveViewSql(stateDir, safeId, bundleSha);
   if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
-  const def = {
-    id: safeId,
-    sql,
-    keyCol: entry.key_col,
-    keyCell: entry.key_cell,
-    priorityCol: entry.priority_col,
-    optionalParams: entry.optional_params,
-    fenceCols: entry.fence_cols,
-    volatileCols: resolveViewVolatileColsCore(entry.columns),
-  };
+  const def = buildViewDefinition(safeId, sql, entry);
   const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
-  return { items: res.items, readEpoch: res.read_epoch };
+  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
 }
@@ -58,13 +52,21 @@ function statusBlockingReasons(turnBudget: number, endpoint: string | undefined)
   return blockingReasons;
 }
 
-function statusAttentionTelemetry(store: EngineStoreHandle, ctx: SurfaceContext, scopeKey: string, attention: boolean, receipt: boolean) {
+function statusAttentionTelemetry(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  scopeKey: string,
+  activeBundleSha: string | null,
+  attention: boolean,
+  receipt: boolean,
+) {
   const pending = attention ? listPendingApplies(store, "pending") : [];
   const failures = attention
-    ? executeWorkspaceView(store, ctx.stateDir, "primitive_failures", scopeKey, {}, getDefaultViewEntryCore("primitive_failures")).items
-        .length
+    ? executeWorkspaceView(store, ctx.stateDir, "primitive_failures", scopeKey, {}, getDefaultViewEntryCore("primitive_failures"), undefined, activeBundleSha)
+        .items.length
     : 0;
   const lastTrace = receipt
-    ? (executeWorkspaceView(store, ctx.stateDir, "diagnostic_trace", scopeKey, {}, getDefaultViewEntryCore("diagnostic_trace")).items[0] ??
+    ? (executeWorkspaceView(store, ctx.stateDir, "diagnostic_trace", scopeKey, {}, getDefaultViewEntryCore("diagnostic_trace"), undefined, activeBundleSha)
+        .items[0] ??
       null)
     : null;
   return { pending, failures, lastTrace };
@@ -74,25 +76,34 @@ export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opt
   if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
   const auth = resolveRequestPermit(store, ctx, opts);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const { meta } = readActiveBundle(store);
+  if (opts.caps) {
+    const capsPayload = { caps: auth.rights.slice(0, 5) };
+    assertTokenCageCore("caps", utf8ByteLenCore(JSON.stringify(capsPayload)));
+    return { verb: "status", stateModified: false, data: capsPayload, nextCommand: "capcli status" };
+  }
   const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
-  const telemetry = statusAttentionTelemetry(store, ctx, auth.scope_key, opts.attention === true, opts.receipt === true);
+  const telemetry = statusAttentionTelemetry(store, ctx, scopeKey, meta.active_bundle_sha, opts.attention === true, opts.receipt === true);
   const view = {
     principal: auth.principal,
     taint: auth.taint,
-    scope_key: auth.scope_key,
+    scope_key: scopeKey,
+    isolation: "cooperative",
     turn_budget: auth.turn_budget,
     tightest_constraint: `turn_budget: ${auth.turn_budget}`,
     can_invoke_now: blockingReasons.length === 0,
     blocking_reasons: blockingReasons,
     active_bundle_sha: meta.active_bundle_sha,
     write_seq: meta.write_seq,
     pending_applies: telemetry.pending.length,
     attention_failures: telemetry.failures,
-    ...(opts.caps ? { caps: auth.rights.slice(0, 5) } : {}),
+    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
     ...(opts.drift ? { drift: meta.active_bundle_sha === null } : {}),
     ...(telemetry.lastTrace !== null ? { receipt: telemetry.lastTrace } : {}),
   };
-  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenCore(JSON.stringify(view)));
+  assertTokenCageCore("status", utf8ByteLenCore(JSON.stringify(view)));
   return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
 }
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,4 +1,4 @@
-import { admitSignal, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
+import { admitSignal, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
   DEFAULT_SYSTEM_LIMITS,
@@ -45,10 +45,11 @@ async function runReplayDlq(store: EngineStoreHandle, opts: VerbCommandOptions):
   };
 }
 
-function assertAgentIntent(auth: { readonly principal: string }, opts: VerbCommandOptions): void {
-  if (auth.principal !== "agent") return;
+function assertAgentIntent(auth: { readonly principal: string }, target: string, opts: VerbCommandOptions): void {
+  if (auth.principal !== "agent") return;
+  if (opts.env !== "prod" && !target.startsWith("io.")) return;
   if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "agent emit requires --intent <= 120 chars");
+    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/io emit requires --intent <= 120 chars");
   }
 }
@@ -65,16 +66,18 @@ export async function runEmitVerb(
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   if (opts.replayDlq !== undefined) return runReplayDlq(store, opts);
+  const effectiveTarget = target.length > 0 ? target : (opts.target ?? "");
   const auth = resolveRequestPermit(store, ctx, opts);
-  assertAgentIntent(auth, opts);
-  const scopeKey = opts.scopeKey ?? auth.scope_key;
+  assertAgentIntent(auth, effectiveTarget, opts);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
-    putBlob(store, scopeKey, bytes, "application/octet-stream", blobPolicy.allowedMime, blobPolicy.maxUploadBytes),
+    putBlob(store, scopeKey, bytes, "application/octet-stream", blobPolicy.allowedMime, blobPolicy.maxUploadBytes, true),
   );
   const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
-  const targetSpec = resolveActiveEmitTargetSpec(store, target, opts);
+  const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, opts);
   const emitted = admitSignal(store, {
-    target,
+    target: effectiveTarget,
     payload,
     schema: targetSpec.schema,
```

```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -4,6 +4,7 @@ import {
   grantPermit,
   inspectPermit,
   listPermits,
+  narrowScopeKey,
   putBlob,
   readActiveBundle,
   reconcileAmbiguousIo,
@@ -89,7 +90,7 @@ function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
     scope_key: opts.scopeKey ?? "*",
     rights: opts.rights ?? [],
     turn_budget: opts.turnBudget ?? 100,
-    webhook_resource: opts.webhookResource,
+    webhook_resource: opts.webhook,
   };
   const granted = grantPermit(store, grantSpec);
@@ -134,7 +135,7 @@ function runDataBlobPutVerb(
   const sha256 = putBlob(
     store,
     scopeKey,
     readFileBytesAdapter(target),
     opts.mime ?? "application/octet-stream",
     policy.allowedMime,
     policy.maxUploadBytes,
+    true,
   );
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
 }
@@ -149,8 +150,8 @@ function runDataBlobGetVerb(store: EngineStoreHandle, scopeKey: string, target:
   return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
 }
 
-function runDataRepairVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): VerbResult {
-  const repaired = repairQuarantinedCell(store, target, Boolean(opts.dropPoison));
+function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
+  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison));
   return {
     verb: "data",
     stateModified: true,
@@ -166,13 +167,13 @@ export function runDataVerb(
   opts: VerbCommandOptions,
 ): VerbResult {
   const auth = resolveRequestPermit(store, ctx, opts);
-  const scopeKey = opts.scopeKey ?? auth.scope_key;
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   if (sub === "backup") return runDataBackupVerb(store, target);
   if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
   if (sub === "blob-get") return runDataBlobGetVerb(store, scopeKey, target, opts);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
   if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
-  if (sub === "repair") return runDataRepairVerb(store, target, opts);
-  const payload = opts.payloadJson !== undefined ? parseJcs(opts.payloadJson) : undefined;
+  if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
+  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
   const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
```

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -13,13 +13,13 @@ import {
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
 import { renderSkillMdCore } from "./skill.core";
 import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
-import type { VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertSafeViewIdCore } from "./sync-cache.core";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { assertSafeIdentifierCore } from "./sync-cache.core";
 
 async function runInitResourceVerb(
   workspaceDir: string,
   resourceId: string,
   openapi: string,
   options: VerbCommandOptions,
 ): Promise<VerbResult> {
-  const safeId = assertSafeViewIdCore(resourceId);
+  const safeId = assertSafeIdentifierCore(resourceId);
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
@@ -40,8 +40,9 @@ function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): Ver
   throw new UnimplementedError(`init.loadCorrFromJournal(${fromCorr})`);
 }
 
-function runInitWorktreeVerb(_workspaceDir: string, sliceCell: string): VerbResult {
-  throw new UnimplementedError(`init.worktreeRpc(${sliceCell})`);
+function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): VerbResult {
+  if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "init worktree requires running daemon endpoint");
+  throw new UnimplementedError(`init.worktreeRpc(${sliceCell}@${ctx.endpoint})`);
 }
 
 async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
@@ -49,7 +50,7 @@ async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOp
   const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
   writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
   writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
-  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
+  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
   writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
   materializeEmbeddedSdkAdapter(`${stateDir}/public`);
   const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
@@ -66,6 +67,7 @@ async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOp
       rights: ["*"],
       turn_budget: 1_000_000,
     });
+    writeTextFileAdapter(`${stateDir}/private/keys/root.key`, granted.token);
     return {
       verb: "init",
       stateModified: true,
@@ -85,15 +87,16 @@ function initScaffoldKind(positional: readonly string[], opts: VerbCommandOption
 }
 
 export async function runInitVerb(
-  workspaceDir: string,
+  ctx: SurfaceContext,
   options: VerbCommandOptions,
   positional: readonly string[] = [],
 ): Promise<VerbResult> {
+  const workspaceDir = ctx.workspaceDir;
   if (positional[0] === "scaffold" && options.fromCorr === undefined) {
     return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), positional[2] ?? "draft");
   }
   if (options.openapi !== undefined)
     return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
   if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
-  if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell);
+  if (options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell);
   if (options.refreshSurface) {
     const tsconfig = renderWorktreeTsconfigCore(true);
     writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
@@ -109,7 +112,7 @@ export async function runInitVerb(
 }
 
 function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
-  const safeName = assertSafeViewIdCore(name);
+  const safeName = assertSafeIdentifierCore(name);
   const content = renderScaffoldTargetCore(kind, safeName);
```

```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,6 +1,8 @@
 import { readActiveBundle } from "@capcli/engine";
 import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
 import {
+  BANNED_FLAGS,
   CapcliDomainError,
   type EngineStoreHandle,
+  EXIT_CODES,
   FROZEN_LIMITS,
   type RegistryJson,
   type SourceArchive,
+  TOKEN_CAGE,
   type VerifyReport,
   createCapcliError,
   createDiagnostic,
 } from "@capcli/protocol";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
+import { utf8ByteLenCore } from "./format.core";
 import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
@@ -26,7 +28,13 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
     );
   }
   const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
-  return checkSkillDriftCore(onDisk, expected);
+  const drift = [...checkSkillDriftCore(onDisk, expected)];
+  for (const flag of BANNED_FLAGS) {
+    if (onDisk.includes(flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
+  }
+  const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
+  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
+  return drift;
 }
@@ -54,19 +62,18 @@ export async function runVerifyVerb(
   if (!report.ok) {
     const diag = report.stages.flatMap((s) => s.diagnostics)[0];
-    throw new CapcliDomainError("VerifyError", 1, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
+    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
   }
   if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
     writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
   }
   return {
     verb: "verify",
     stateModified: false,
     data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
-    bundleSha: report.bundle_sha256,
     nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
   };
 }
@@ -111,7 +118,6 @@ export async function runApplyVerb(
     principal: auth.principal,
     rootId: auth.root_id,
     proposedBy: auth.id,
     intent: opts.intent,
-    baseBundleSha: activeBundle?.bundle_sha256,
     stageOnly: opts.stageOnly,
     bundlesDir,
     snapshotDir,
@@ -134,7 +140,6 @@ export async function runApplyVerb(
     verb: "apply",
     stateModified: res.outcome === "applied",
     data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
-    bundleSha: res.bundle_sha256,
     nextCommand: "capcli status",
   };
 }
```

```diff
--- a/packages/cli/src/rpc.adapter.ts
+++ b/packages/cli/src/rpc.adapter.ts
@@ -114,7 +114,10 @@ function drainSocketLines(
         .then((reply) => {
           socket.write(`${reply}\n`);
         })
-        .catch(() => socket.terminate()),
+        .catch((err: unknown) => {
+          const msg = err instanceof Error ? err.message : String(err);
+          socket.write(`${JSON.stringify({ outcome: "ERROR", exitCode: 1, error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg } })}\n`);
+        }),
     );
     nl = rem.indexOf(0x0a);
   }
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,22 +1,19 @@
 import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
   FrameKind,
   JsonObject,
   TransportApp,
   TransportErrorPayload,
   TransportExitCode,
   TransportFramePayload,
   TransportInvocationInput,
   TransportInvocationOutcome,
   TransportInvocationResult,
 } from "@dyffr/contracts";
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter } from "./fs.adapter";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
@@ -30,9 +27,13 @@ function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string
   return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
 }
 
-export function resolveRpcEndpoint(stateDir: string, envEndpoint?: string, workspaceDir?: string, envName?: string): string {
+export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
   const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
-  return envEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
+  return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
+}
+
+export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
+  return rpcAddr ?? `${stateDir}/public/capcli.sock`;
 }
 
 function encodeBytesBase64(bytes: Uint8Array): string {
@@ -78,10 +79,6 @@ function isFrameKind(value: JcsValue | undefined): value is FrameKind {
   return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot";
 }
 
-function isRenderEntity(value: JcsValue): value is JsonObject {
-  return typeof value === "object" && value !== null && !Array.isArray(value);
-}
-
 function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
   if (!isJcsObject(val)) return undefined;
   return {
@@ -103,7 +100,7 @@ function toTransportFrame(frameRaw: JcsValue | null): TransportFramePayload | un
 function toTransportResult(raw: string): TransportInvocationResult {
   const obj = assertJcsObjectCore(parseJcs(raw));
   if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
   const entitiesRaw = obj["renderEntities"];
-  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isRenderEntity) : undefined;
+  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
   return {
     outcome: obj["outcome"],
     exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
@@ -118,8 +115,10 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
-    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> =>
-      toTransportResult(await invokeRpcSocketAdapter(endpoint, buildTransportRpcLine(endpoint, permitToken, input))),
+    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
+      const line = await buildTransportRpcLine(endpoint, permitToken, input);
+      return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
+    },
   };
 }
 
@@ -130,19 +129,34 @@ function encodeTransportArchive(archive: SourceArchive): JcsObject {
   };
 }
 
-function resolveTransportArgs(input: TransportInvocationInput): TransportInvocationInput["args"] {
-  if (input.command !== "emit" || typeof input.args["payload"] !== "string" || !input.args["payload"].startsWith("@")) {
-    return input.args;
+async function resolveClientBlobsValue(
+  value: JcsValue,
+  endpoint: string,
+  permitToken: string | undefined,
+  scopeKey: string,
+): Promise<JcsValue> {
+  if (typeof value === "string" && value.startsWith("@blob:")) {
+    const bytes = readWorktreeBlobSafeAdapter(value.slice(6), ".");
+    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBytesBase64(bytes) }, permitToken);
+    const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+    return `blob://${sha}`;
   }
-  return { ...input.args, payload: canonicalizeJcs(resolveClientPayloadInput(String(input.args["payload"]), ".")) };
+  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveClientBlobsValue(v, endpoint, permitToken, scopeKey)));
+  if (isJcsObject(value)) {
+    const entries = await Promise.all(
+      Object.entries(value).map(async ([k, v]) => [k, await resolveClientBlobsValue(v, endpoint, permitToken, scopeKey)] as const),
+    );
+    return Object.fromEntries(entries);
+  }
+  return value;
 }
 
-function buildTransportRpcLine(endpoint: string, permitToken: string | undefined, input: TransportInvocationInput): string {
+async function resolveTransportArgs(
+  endpoint: string,
+  permitToken: string | undefined,
+  input: TransportInvocationInput,
+): Promise<TransportInvocationInput["args"]> {
+  if (input.command !== "emit" || typeof input.args["payload"] !== "string") return input.args;
+  const parsed = resolveClientPayloadInput(input.args["payload"], ".");
+  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+  return { ...input.args, payload: canonicalizeJcs(await resolveClientBlobsValue(parsed, endpoint, permitToken, scopeKey)) };
+}
+
+async function buildTransportRpcLine(endpoint: string, permitToken: string | undefined, input: TransportInvocationInput): Promise<string> {
   if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
   const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
   const archive = input.command === "verify" ? collectWorktreeArchive(".", sliceVal) : undefined;
   const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
-  const args = resolveTransportArgs(input);
-  return JSON.stringify({
+  const args = await resolveTransportArgs(endpoint, permitToken, input);
+  return canonicalizeJcs({
     kind: "transport",
     ...wireArchive,
     input: {
       command: input.command,
       args,
       headers: input.headers ?? {},
       sync: input.sync,
-      traceId: input.traceId,
+      traceId: input.traceId ?? "",
       authHeader: input.authHeader ?? permitToken ?? null,
     },
   });
@@ -152,7 +166,7 @@ export function startDaemonRpcListener(
   return startRpcSocketServerAdapter(socketPath, async (line) => {
     const raw = assertJcsObjectCore(parseJcs(line));
     if (raw["kind"] === "transport" && onTransport !== undefined) {
-      return JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"])));
+      return canonicalizeJcs(assertJcsObjectCore(parseJcs(JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"]))))));
     }
     if (raw["kind"] === "control" && onControl !== undefined) {
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -1,76 +1,22 @@
 import { assertEnvMatch, openEngineStore } from "@capcli/engine";
-import { DATA_SUBCOMMANDS, type EngineStoreHandle, FROZEN_LIMITS, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
+import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
 import { runEmitVerb } from "./actions.wire";
-import { runUpDaemon } from "./daemon.wire";
-import { buildSyncDbConfigCore } from "./dyffr.core";
-import { invokeCapcliTransport } from "./dyffr.wire";
-import { formatControlResultCore } from "./format.core";
 import { runInitVerb } from "./init.wire";
 import { runDataVerb, runPermitVerb } from "./permit-data.wire";
 import { invokeRpcControlVerb } from "./rpc.wire";
-import { registerShutdownHookAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { runStatusVerb } from "./views.wire";
 
-function daemonTransportDeps(store: EngineStoreHandle, ctx: SurfaceContext) {
-  return {
-    store,
-    workspaceDir: ctx.workspaceDir,
-    stateDir: ctx.stateDir,
-    endpoint: ctx.endpoint,
-    permitToken: ctx.permitToken,
-    peerUid: ctx.peerUid,
-    hostUid: ctx.hostUid,
-    headers: {},
-    isTty: false,
-    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
-  };
-}
-
-async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
-  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
-  const d = await runUpDaemon(
-    store,
-    {
-      env: opts.env ?? "dev",
-      stateDir: ctx.stateDir,
-      mirrorUri: opts.mirror,
-      webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
-      rpcAddr: opts.rpcAddr,
-      recovery: opts.recovery,
-    },
-    (input, archive, activeStore) => invokeCapcliTransport(daemonTransportDeps(activeStore ?? store, ctx), dispatchVerb, input, archive),
-    async (verb) => {
-      if (verb !== "down" || stopRef.current === undefined) {
-        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
-      }
-      await stopRef.current();
-      return { state_modified: false, data: { stopped: true } };
-    },
-  );
-  stopRef.current = d.stop;
-  const detach = registerShutdownHookAdapter(() => d.stop());
-  const ready: VerbResult = {
-    verb: "up",
-    stateModified: false,
-    data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
-    nextCommand: "capcli status",
-  };
-  writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
-  try {
-    await d.waitUntilStopped();
-  } finally {
-    detach();
-  }
-  return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
-}
-
-type LocalRouteVerb = "up" | "status" | "emit" | "verify" | "apply" | "permit" | "data";
+type ControlRouteVerb = "status" | "emit" | "verify" | "apply" | "permit" | "data";
 
 function localVerbRoutes(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
   positional: readonly string[],
-): Readonly<Record<LocalRouteVerb, () => Promise<VerbResult> | VerbResult>> {
+): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
   const target = positional[0] ?? "";
   const arg2 = positional[1] ?? "";
   const emitPayload = positional[1] ?? "{}";
   return {
-    up: () => runUpRoute(store, ctx, opts),
     status: () => runStatusVerb(store, ctx, opts),
     emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
     verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
@@ -89,18 +35,23 @@ function localVerbRoutes(
   };
 }
 
+export function dispatchControlVerb(store: EngineStoreHandle, ctx: SurfaceContext, parsed: ParsedCommand): Promise<VerbResult> | VerbResult {
+  const routeVerb = parsed.verb;
+  if (routeVerb === "init" || routeVerb === "up" || routeVerb === "down" || routeVerb === "mcp" || routeVerb === "query" || routeVerb === "inspect") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
+  }
+  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb];
+}
+
 export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
   const opts = parsed.options;
   const permitToken = ctx.permitToken ?? opts.permit;
-  if (parsed.verb === "init") return runInitVerb(ctx.workspaceDir, opts, parsed.positional);
+  if (parsed.verb === "init") return runInitVerb(ctx, opts, parsed.positional);
   if (parsed.verb === "down") {
     if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
     const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
     return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
   }
-  if (parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through TransportApp/MCP`);
+  if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through daemon/TransportApp`);
   }
-  const routeVerb: LocalRouteVerb = parsed.verb;
-  if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
+  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, parsed);
   const store = openEngineStore(ctx.storePath);
+  let storeOpen = true;
   try {
     if (opts.env !== undefined) assertEnvMatch(store, opts.env);
-    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
+    if (parsed.verb === "data" && parsed.positional[0] === "restore") {
+      storeOpen = false;
+      store.close();
+    }
+    return await dispatchControlVerb(store, { ...ctx, permitToken }, parsed);
   } finally {
-    store.close();
+    if (storeOpen) store.close();
   }
 }
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,5 +1,5 @@
-import { assertEnvMatch, authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
-import { parseRegistryJson } from "@capcli/governance";
+import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { parseRegistryJson, recordDenialAndCheckThrash } from "@capcli/governance";
 import {
+  CapcliDomainError,
   type AuthenticatedPermit,
   CLI_COMMAND_SPECS,
   type CapcliTransportVerb,
   type CliCommandSpec,
   FROZEN_LIMITS,
   type SourceArchive,
   UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
+import { isJcsObject } from "@capcli/sdk";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { resolveInspectTargetCore } from "./default-views.core";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
 import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
-import { TRANSPORT_CAPABILITIES, buildTransportOkResultCore, mapTransportFailureCore } from "./dyffr.core";
+import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore, buildTransportOkResultCore, mapTransportFailureCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
 import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
 import { runVerifyVerb } from "./surface-verify.wire";
-import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbDispatcher, VerbResult } from "./surface.types";
+import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { dispatchControlVerb } from "./verbs.wire";
 
-export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
+export function buildTransportDeps(
+  store: CapcliTransportDeps["store"],
+  ctx: SurfaceContext,
+  headers: Readonly<Record<string, string>>,
+  isTty: boolean,
+  remoteMode = false,
+): CapcliTransportDeps {
+  return {
+    store,
+    workspaceDir: ctx.workspaceDir,
+    stateDir: ctx.stateDir,
+    endpoint: ctx.endpoint,
+    permitToken: ctx.permitToken,
+    peerUid: ctx.peerUid,
+    hostUid: ctx.hostUid,
+    headers,
+    isTty,
+    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
+    remoteMode,
+  };
+}
+
+export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
   return {
     name: "capcli",
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
-    invoke: (input) => invokeCapcliTransport(deps, dispatchVerb, input),
+    invoke: (input) => invokeCapcliTransport(deps, input),
   };
 }
 
+function recordDenialThrash(deps: CapcliTransportDeps, input: TransportInvocationInput, error: unknown): void {
+  if (!(error instanceof CapcliDomainError)) return;
+  const code = error.diagnostic.code;
+  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return;
+  const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
+  if (token === undefined || token.length === 0) return;
+  try {
+    const permit = authenticatePermit(deps.store, { bearerToken: token, peerUid: deps.peerUid, hostUid: deps.hostUid });
+    const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
+    recordDenialAndCheckThrash(deps.store, permit.id, target, code, Date.now());
+  } catch {
+    return;
+  }
+}
+
 export async function invokeCapcliTransport(
   deps: CapcliTransportDeps,
-  dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
   remoteArchive?: SourceArchive,
 ): Promise<TransportInvocationResult> {
   try {
-    const { result, opts } = await runCommand(deps, dispatchVerb, input, remoteArchive);
-    const picked =
-      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(result.data, opts.pick) } } : result;
-    const rendered = renderTransportOutput(picked, opts, input);
+    const { result, opts, effectiveTty } = await runCommand(deps, input, remoteArchive);
+    const pickSource =
+      result.entities !== undefined && result.entities.length > 0 && isJcsObject(result.entities[0]) ? result.entities[0] : result.data;
+    const picked =
+      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
+    const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
+    recordDenialThrash(deps, input, error);
     return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
   }
 }
 
-function renderTransportOutput(picked: VerbResult, opts: VerbCommandOptions, input: TransportInvocationInput): string {
-  const rendered = opts.quiet ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
+function renderTransportOutput(
+  picked: VerbResult,
+  opts: VerbCommandOptions,
+  input: TransportInvocationInput,
+  effectiveTty: boolean,
+  remoteMode: boolean,
+): string {
+  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
   const outFile = opts.out;
-  if (outFile !== undefined && outFile.length > 0) {
+  if (!remoteMode && outFile !== undefined && outFile.length > 0) {
     writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
   } else if (picked.verb === "query" || picked.verb === "inspect") {
     assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
   }
   return rendered;
 }
@@ -80,35 +111,33 @@ function runInspectResource(deps: CapcliTransportDeps, resourceTarget: string):
 }
 
 async function runCommand(
   deps: CapcliTransportDeps,
-  dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
   remoteArchive?: SourceArchive,
-): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"] }> {
+): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
   const cmdSpec = resolveTransportCommandSpec(input);
   const parsed = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
   if (parsed.options.help) {
     return {
       result: {
         verb: cmdSpec.verb,
         stateModified: false,
         data: { command: cmdSpec.verb, description: cmdSpec.description },
         nextCommand: `capcli ${cmdSpec.verb}`,
       },
       opts: parsed.options,
+      effectiveTty: false,
     };
   }
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
   const targetArg = parsed.positional[0] ?? "overview";
   if (cmdSpec.verb === "inspect" && targetArg.startsWith("resource:")) {
-    return { result: { ...runInspectResource(deps, targetArg), isTtyRender: effectiveTty }, opts: parsed.options };
+    if (!authorizeRight(auth.rights, `view:${targetArg}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
+    return { result: runInspectResource(deps, targetArg), opts: parsed.options, effectiveTty };
   }
   if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
-    const result = await runQueryInspectVerb(deps, input, cmdSpec.verb, parsed, auth, targetArg, effectiveTty);
-    return { result, opts: parsed.options };
+    const normalizedInput = auth.principal !== "human" && input.headers?.["x-capcli-explicit-format"] !== "1"
+      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
+      : input;
+    return { result: await runQueryInspectVerb(deps, normalizedInput, cmdSpec.verb, parsed, auth, targetArg), opts: parsed.options, effectiveTty };
   }
   if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
     return {
-      result: { ...(await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive)), isTtyRender: effectiveTty },
+      result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive),
       opts: parsed.options,
+      effectiveTty,
     };
   }
-  const result = await runMutateVerb(deps, dispatchVerb, input, ctx, parsed, auth, effectiveTty);
-  return { result, opts: parsed.options };
+  return { result: await runControlVerb(deps, input, ctx, parsed, auth), opts: parsed.options, effectiveTty };
 }
@@ -117,12 +146,11 @@ function buildTransportContext(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   parsed: ParsedCommand,
 ): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
   if (parsed.options.env !== undefined) assertEnvMatch(deps.store, parsed.options.env);
-  const authToken =
-    input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
+  const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
-  const effectiveTty = resolveEffectiveTtyCore(deps.isTty, auth.principal, readEnvMapAdapter());
+  const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
   const ctx: SurfaceContext = {
     workspaceDir: deps.workspaceDir,
     stateDir: deps.stateDir,
     storePath: deps.store.dbPath,
-    outputFormat: input.sync.format ?? "compact",
     isTty: effectiveTty,
     endpoint: deps.endpoint,
@@ -137,29 +165,24 @@ async function runQueryInspectVerb(
   parsed: ParsedCommand,
   auth: AuthenticatedPermit,
   targetArg: string,
-  effectiveTty: boolean,
 ): Promise<VerbResult> {
   const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
   if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
   }
-  const readScope = parsed.options.scopeKey ?? auth.scope_key;
-  const result = await runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
-  return { ...result, isTtyRender: effectiveTty };
+  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  return runQueryCycle(deps, input, verb, resolved.viewId, resolved.params, auth.principal, readScope);
 }
 
-async function runMutateVerb(
+async function runControlVerb(
   deps: CapcliTransportDeps,
-  dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
   ctx: SurfaceContext,
   parsed: ParsedCommand,
   auth: AuthenticatedPermit,
-  effectiveTty: boolean,
 ): Promise<VerbResult> {
+  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
   const preFlight =
-    parsed.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
+    parsed.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
   const effectiveParsed =
     preFlight === undefined
       ? parsed
       : {
           ...parsed,
           options: {
             ...parsed.options,
             scopeKey: preFlight.scopeKey,
             expectedEpoch: parsed.options.expectedEpoch ?? preFlight.expectedEpoch,
           },
         };
-  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
-  return { ...result, isTtyRender: effectiveTty };
+  return dispatchControlVerb(deps.store, ctx, effectiveParsed);
 }
```

```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -1,6 +1,7 @@
 import {
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
   openEngineStore,
+  putBlob,
   readActiveBundle,
   readInstanceConfig,
   readRuntimeMeta,
@@ -8,28 +9,34 @@ import {
   refreshMirrorHeartbeat,
   runDispatchTick,
   runIoOutboxTick,
   runLifecycleSweep,
+  shipWalChunks,
   startWebhookServer,
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
+  CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type JcsObject,
-  type MirrorHead,
+  type MirrorLease,
   type ResourceSpec,
   type SchemaNode,
   type SourceArchive,
   UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
-import { startDispatchIntervalAdapter } from "./stdio.adapter";
-import type { CaughtFailure, DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
+import { buildTransportDeps, invokeCapcliTransport } from "./dyffr.wire";
+import { formatControlResultCore } from "./format.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
+import { parseSystemBlobPolicyCore } from "./scaffold.core";
+import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 
 function loadDaemonRuntime(
   store: EngineStoreHandle,
-  bundlesDir: string,
+  stateDir: string,
 ): {
   readonly journalArchiveDir: string | null;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
   readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
 } {
+  const bundlesDir = `${stateDir}/public/bundles`;
   const config = readInstanceConfig(store);
-  const journalArchiveDir =
-    config.journal_archive_mode === "archive" ? `${bundlesDir.replace(/\/public\/bundles$/, "")}/private/archive` : null;
+  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
   const { meta, bundle } = readActiveBundle(store);
   if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
   hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
   const registry = parseRegistryJson(bundle.registry_json);
   const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
   for (const res of Object.values(registry.resources)) {
     if (res.webhook === undefined) continue;
-    const [cellId, msgName] = res.webhook.target.split(".");
+    const dot = res.webhook.target.indexOf(".");
+    const cellRaw = dot === -1 ? res.webhook.target : res.webhook.target.slice(0, dot);
+    const colon = cellRaw.indexOf(":");
+    const cellId = colon === -1 ? cellRaw : cellRaw.slice(0, colon);
+    const msgName = dot === -1 ? "" : res.webhook.target.slice(dot + 1);
     const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
     if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
   }
   return { journalArchiveDir, resources: registry.resources, webhooks };
 }
 
+function readRootInstanceId(workspaceDir: string, store: EngineStoreHandle): string {
+  const raw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
+  const parsed = raw !== null ? parseJcs(raw) : null;
+  if (isJcsObject(parsed) && typeof parsed["instance_id"] === "string") return parsed["instance_id"];
+  return readRuntimeMeta(store).instance_id;
+}
+
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
@@ -57,38 +64,53 @@ export async function runUpDaemon(
   if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
   const bundlesDir = `${opts.stateDir}/public/bundles`;
   const dbPath = store.dbPath;
-  const initialMeta = readRuntimeMeta(store);
-  let mirrorHead: MirrorHead | undefined;
+  let mirrorLease: MirrorLease | undefined;
   let activeStore = store;
   if (opts.mirrorUri !== undefined) {
+    const expectedInstanceId = readRootInstanceId(".", store);
     store.close();
-    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, initialMeta.instance_id);
+    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, expectedInstanceId);
     activeStore = openEngineStore(dbPath);
   }
-  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
+  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
   const rpc = await startDaemonRpcListener(
     rpcEndpoint,
     onTransport === undefined ? undefined : (input, archive) => onTransport(input, archive, activeStore),
     onControl,
   );
-  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, bundlesDir);
+  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
   const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
   reclaimExpiredLeases(activeStore);
-  const activeMirror = (): { readonly config: { readonly uri: string }; readonly head: MirrorHead } | undefined =>
-    opts.mirrorUri !== undefined && mirrorHead !== undefined ? { config: { uri: opts.mirrorUri }, head: mirrorHead } : undefined;
+  const activeMirror = (): { readonly config: { readonly uri: string }; readonly lease: MirrorLease } | undefined =>
+    opts.mirrorUri !== undefined && mirrorLease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorLease } : undefined;
   await runDispatchTick(activeStore, bundlesDir);
-  await runIoOutboxTick(activeStore, resources, activeMirror());
+  const firstIo = await runIoOutboxTick(activeStore, resources, activeMirror());
+  if (firstIo.mirror !== undefined) mirrorLease = firstIo.mirror;
   let lastHeartbeat = 0;
   let lastSweep = 0;
   let lastFailure: CaughtFailure | undefined;
+  let stopFn: (() => Promise<void>) | undefined;
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
       await runDispatchTick(activeStore, bundlesDir, now);
-      await runIoOutboxTick(activeStore, resources, activeMirror(), now);
-      if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
-        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead, now);
+      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
+      if (ioTick.mirror !== undefined) mirrorLease = ioTick.mirror;
+      if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
+        mirrorLease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
+        if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) {
+          mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
+        }
+        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
+          mirrorLease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorLease, now);
+          lastHeartbeat = now;
+        }
       }
       if (now - lastSweep >= 60_000) {
         runLifecycleSweep(activeStore, now, journalArchiveDir);
         lastSweep = now;
       }
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err) => {
       lastFailure = err;
+      if (err.kind === "capcli" && (err.diagnostic.code === "E_MIRROR_FENCED" || err.diagnostic.culprit === "engine")) {
+        void stopFn?.();
+      }
     },
   );
@@ -98,17 +120,17 @@ export async function runUpDaemon(
     resolveStopped = resolve;
   });
   let stopped = false;
-  return {
+  const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       try {
-        if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
-          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorHead);
+        if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
+          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
         }
         await rpc.stop();
         await webhook.stop();
         if (activeStore !== store) activeStore.close();
       } finally {
         resolveStopped?.();
       }
       if (lastFailure !== undefined) {
         const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
         throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
       }
     },
     waitUntilStopped: () => stoppedPromise,
   };
+  stopFn = handle.stop;
+  return handle;
 }
 
+function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, payload: JcsObject): JcsObject {
+  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
+  const scopeKey = typeof payload["scope_key"] === "string" ? payload["scope_key"] : "*";
+  const bin = atob(b64);
+  const bytes = new Uint8Array(bin.length);
+  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
+  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
+  const sha256 = putBlob(store, scopeKey, bytes, "application/octet-stream", policy.allowedMime, policy.maxUploadBytes, true);
+  return { sha256 };
+}
+
+export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+  const store = opts.mirror !== undefined ? openEngineStore(ctx.storePath) : openEngineStore(ctx.storePath);
+  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
+  try {
+    const d = await runUpDaemon(
+      store,
+      {
+        env: opts.env ?? "dev",
+        stateDir: ctx.stateDir,
+        mirrorUri: opts.mirror,
+        webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
+        rpcAddr: opts.rpcAddr,
+        recovery: opts.recovery,
+      },
+      (input, archive, activeStore) => invokeCapcliTransport(buildTransportDeps(activeStore ?? store, ctx, {}, false, true), input, archive),
+      async (verb, payload) => {
+        if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(store, ctx.workspaceDir, payload) };
+        if (verb === "down" && stopRef.current !== undefined) {
+          await stopRef.current();
+          return { state_modified: false, data: { stopped: true } };
+        }
+        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
+      },
+    );
+    stopRef.current = d.stop;
+    const detach = registerShutdownHookAdapter(() => d.stop());
+    const ready: VerbResult = { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
+    writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
+    try {
+      await d.waitUntilStopped();
+    } finally {
+      detach();
+    }
+    return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
+  } finally {
+    if (opts.mirror === undefined) store.close();
+    if (opts.mirror !== undefined) {
+      try {
+        store.close();
+      } catch (err) {
+        if (err instanceof CapcliDomainError) throw err;
+      }
+    }
+  }
+}
+
 export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
   await handle.stop();
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,19 +1,21 @@
 import { openEngineStore } from "@capcli/engine";
-import { type ExitCode, LIFECYCLE_VERBS } from "@capcli/protocol";
+import { type ExitCode, EXIT_CODES, LIFECYCLE_VERBS } from "@capcli/protocol";
 import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
+import { runUpCommand } from "./daemon.wire";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
-import { buildSyncDbConfigCore, resolveStateDirCore } from "./dyffr.core";
-import type { CapcliTransportDeps } from "./dyffr.types";
-import { createCapcliTransportApp } from "./dyffr.wire";
+import { mapTransportFailureCore, resolveStateDirCore } from "./dyffr.core";
+import { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
 import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
-import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
+import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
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
   toCaughtFailureAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
 import type { CaughtFailure, ExtractedShellArgs, SurfaceContext } from "./surface.types";
 import { dispatchVerb } from "./verbs.wire";
@@ -34,15 +36,19 @@ async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, e
   if (parsed.options.help) {
     writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
-    return 0;
+    return EXIT_CODES.OK;
   }
-  const result = await dispatchVerb(ctx, parsed);
+  const result = parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options) : await dispatchVerb(ctx, parsed);
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
-  if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(picked)));
+  const jsonText = JSON.stringify(picked);
+  if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(jsonText));
   if (!parsed.options.quiet) {
     const isJson = shell.syncFlags.format === "json";
+    if (isJson && parsed.options.out === undefined) assertTokenCageCore("json", utf8ByteLenCore(jsonText));
     writeStdoutFrameAdapter(
-      isJson ? JSON.stringify(picked) : formatControlResultCore({ ...result, data: picked }, effectiveTty, stringWidthAdapter),
+      isJson ? jsonText : formatControlResultCore({ ...result, data: picked }, effectiveTty && parsed.options.noColor !== true, stringWidthAdapter),
     );
   }
-  return 0;
+  return EXIT_CODES.OK;
 }
 
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
-    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
+    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty && shell.wireArgs["no_color"] !== true, "human", env);
     const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
     const endpoint = await resolveActiveEndpoint(ctx, envName);
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
@@ -63,7 +69,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
     const store = openEngineStore(ctx.storePath);
     try {
-      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers, effectiveTty);
-      return await serveDyffrCliAdapter(createCapcliTransportApp(deps, dispatchVerb), {
+      const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, shell.headers, effectiveTty);
+      return await serveDyffrCliAdapter(createCapcliTransportApp(deps), {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
         authHeader: permitToken,
@@ -80,35 +86,15 @@ async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Pro
   return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
 }
 
-function transportDeps(
-  ctx: SurfaceContext,
-  store: ReturnType<typeof openEngineStore>,
-  endpoint: string | undefined,
-  permitToken: string | undefined,
-  headers: Readonly<Record<string, string>>,
-  isTty: boolean,
-): CapcliTransportDeps {
-  return {
-    store,
-    workspaceDir: ctx.workspaceDir,
-    stateDir: ctx.stateDir,
-    endpoint,
-    permitToken,
-    peerUid: ctx.peerUid,
-    hostUid: ctx.hostUid,
-    headers,
-    isTty,
-    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
-  };
-}
-
 async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined): Promise<ExitCode> {
   if (endpoint !== undefined) {
     await runCapcliMcpServer(createRemoteTransportApp(endpoint, permitToken), { transport: "stdio" });
-    return 0;
+    return EXIT_CODES.OK;
   }
   const store = openEngineStore(ctx.storePath);
   try {
-    const app = createCapcliTransportApp(transportDeps(ctx, store, endpoint, permitToken, {}, false), dispatchVerb);
+    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false));
     await runCapcliMcpServer(app, { transport: "stdio" });
-    return 0;
+    return EXIT_CODES.OK;
   } finally {
     store.close();
   }
 }
 
 function handleCliFailure(failure: CaughtFailure): ExitCode {
-  const traceId = newTraceIdAdapter();
-  if (failure.kind === "capcli") {
-    writeStderrPayloadAdapter({
-      code: failure.diagnostic.code,
-      retryable: false,
-      trace_id: traceId,
-      hint: failure.diagnostic.remedy,
-    });
-    return failure.exitCode;
-  }
-  if (failure.kind === "viewsig") {
-    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: traceId, hint: failure.message });
-    return 4;
-  }
-  writeStderrPayloadAdapter({ code: "E_IO_UPSTREAM", retryable: false, trace_id: traceId, hint: failure.message });
-  return 1;
+  const mapped = mapTransportFailureCore(failure, newTraceIdAdapter());
+  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
+  return mapped.exitCode;
 }
 
 registerCliEntrypointAdapter((argv, env, isTty) => {
   const stateDir = resolveStateDirCore(env["CAPCLI_STATE_DIR"], ".");
   return runCliMain(argv, {
     workspaceDir: ".",
     stateDir,
     storePath: `${stateDir}/private/capcli.db`,
-    outputFormat: "compact",
     isTty,
     hostUid: readHostUidAdapter(),
   });
```

```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -1,17 +1,16 @@
 export { collectWorktreeArchive, resolveClientPayloadInput, writeBundleExportFiles, writeClientOutputFile } from "./archive.wire";
 export { runCapcliMcpServer, runCliMain } from "./channel.wire";
-export { createCapcliTransportApp } from "./dyffr.wire";
+export { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
 export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
 export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
 export type {
   DaemonHandle,
   DaemonStartOptions,
   ParsedCommand,
   RpcFrame,
   RpcServerHandle,
   SurfaceContext,
   VerbCommandOptions,
-  VerbDispatcher,
   VerbResult,
 } from "./surface.types";
-export { runDownDaemon, runUpDaemon } from "./daemon.wire";
+export { runDownDaemon, runUpCommand, runUpDaemon } from "./daemon.wire";
 export { dispatchVerb } from "./verbs.wire";
```

Delete the forked `@dyffr/*` scaffold workspaces per `docs/capcli.project-structure.md` §8:

```text
rm -rf packages/codec packages/dyffr-contracts packages/dyffr-cli packages/mcp packages/merkle packages/viewsig
```

Check one remaining gap noted before closing `daemon.wire.ts` / `rpc.wire.ts`: `--bundle-out`, `--contracts-only` `contracts.d.ts`, `data backup`, and `data blob-get` still execute against local/Daemon paths when invoked over `TransportApp` because external `@dyffr/contracts`'s `TransportInvocationResult` carries no binary artifact map—stream those via dedicated control RPC frames (`"bundle_export"`, `"contracts_pull"`, `"backup_pull"`, `"blob_get"`) in `rpc.wire.ts` and `daemon.wire.ts` when implementing the remaining `UnimplementedError` adapter leaves.


No — a full audit of Parts 1–4 surfaced **12 bugs/gaps** in the patches above (including a missing function call `()` in `verbs.wire.ts`, a `Date.now()` `wire-zero-io` gate violation in `dyffr.wire.ts`, and closed-DB / empty-DB mirror bugs in `daemon.wire.ts`). Apply this correction patch on top of Parts 1–4:

```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -75,13 +75,20 @@ export async function verifySystemArchive(store: EngineStoreHandle, archive: Sou
     writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
     const compiled = runCompileStage(stagingDir, artifacts, options);
+    const mergedCompileStage: VerifyStageResult = {
+      stage: "compile_ast",
+      ok: astStage.ok && compiled.stage.ok,
+      duration_ms: astStage.duration_ms + compiled.stage.duration_ms,
+      diagnostics: [...astStage.diagnostics, ...compiled.stage.diagnostics],
+    };
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
-    if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [astStage, compiled.stage], inferred);
+    if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
     if (options.contractsOnly) {
       if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
-      return assembleVerifyReportCore(staged, [astStage, compiled.stage], inferred);
+      return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
     }
-    if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, viewProofStage], inferred);
-    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, provenViews, viewProofStage, inferred);
+    if (options.fast) return assembleVerifyReportCore(staged, [mergedCompileStage, viewProofStage], inferred);
+    const report = await executeFullVerify(store, stagingDir, staged, artifacts, mergedCompileStage, provenViews, viewProofStage, inferred);
     if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
     return report;
   } finally {
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -26,6 +26,10 @@ export function newTraceIdAdapter(): string {
   return crypto.randomUUID();
 }
 
+export function nowMsCliAdapter(): number {
+  return Date.now();
+}
+
 export function readEnvVarAdapter(name: string): string | undefined {
   return process.env[name];
 }
```

```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -17,6 +17,21 @@ export function buildSyncDbConfigCore(workspaceDir: string, stateDir: string): S
   };
 }
 
+export function encodeBase64Core(bytes: Uint8Array): string {
+  let bin = "";
+  for (let i = 0; i < bytes.length; i += 8192) {
+    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
+  }
+  return btoa(bin);
+}
+
+export function decodeBase64Core(b64: string): Uint8Array {
+  const bin = atob(b64);
+  const bytes = new Uint8Array(bin.length);
+  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
+  return bytes;
+}
+
 export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boolean, hasOut: boolean): number | undefined {
   if (isTty || hasOut) return budget;
   return Math.min(budget ?? TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_TOKENS);
```

```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,4 +1,4 @@
-import type { EngineStoreHandle, RegistryViewEntry } from "@capcli/protocol";
+import type { EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
 import type { CodecInstance } from "@dyffr/codec";
 import type { CompiledEntityPolicy, EntityRecord, FrameJsonEnvelope, FramePayload, JsonObject, ProtocolVersion } from "@dyffr/contracts";
 
@@ -91,4 +91,6 @@ export interface SyncReadCycleInput {
 export interface SyncReadCycleResult {
   readonly frame: SyncFrameResult;
   readonly baselinesPut: readonly CachedBaselineRecord[];
+  readonly viewSha256: string;
+  readonly pagination: ViewPagination;
 }
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -119,12 +119,21 @@ function buildPrevInput(
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
   const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
-  const snapshot = executeWorkspaceView(input.store, input.stateDir, input.viewId, input.scopeKey, input.params, entry, input.view.after);
+  const snapshot = executeWorkspaceView(
+    input.store,
+    input.stateDir,
+    input.viewId,
+    input.scopeKey,
+    input.params,
+    entry,
+    input.view.after,
+    input.activeBundleSha.length > 0 ? input.activeBundleSha : null,
+  );
   const currState = meta.codec.hashState(1, snapshot.items);
   const cas = String(snapshot.readEpoch);
   const registry = createFieldsRegistry();
   const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
   await checkSinceScope(since, meta.scope, input.principal);
   const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
-  if (unchanged !== null) return { frame: unchanged, baselinesPut: [] };
+  if (unchanged !== null) return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
@@ -143,7 +152,7 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
     bundleSha: input.activeBundleSha,
   };
   input.syncDb.putBaseline(record);
-  return { frame, baselinesPut: [record] };
+  return { frame, baselinesPut: [record], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
 }
```

```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -46,7 +46,7 @@ export async function runQueryCycle(
     return {
       verb,
       stateModified: false,
-      data: { view: viewId },
+      data: { view: viewId, view_sha256: cycle.viewSha256, pagination: cycle.pagination },
       entities: cycle.frame.renderEntities,
       syncFrame: { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
       nextCommand: `capcli query ${viewId}`,
```

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -15,7 +15,7 @@ export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: st
   throw new UnimplementedError("scaffold.workspaceManifest");
 }
 
-export function renderWorktreeTsconfigCore(_hasWorktree: boolean): string {
+export function renderWorktreeTsconfigCore(): string {
   throw new UnimplementedError("scaffold.tsconfig");
 }
 
@@ -44,10 +44,15 @@ export function renderInstanceConfigCore(env: RuntimeEnv): string {
 export function parseSystemBlobPolicyCore(_manifestJson: string | null): {
   readonly maxUploadBytes: number;
   readonly allowedMime: readonly string[];
+  readonly strictBlobIsolation: boolean;
 } {
   if (_manifestJson === null)
-    return { maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes, allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime };
+    return {
+      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
+      allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime,
+      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
+    };
   throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
 }
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -74,7 +74,7 @@ export async function runEmitVerb(
   const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
-    putBlob(store, scopeKey, bytes, "application/octet-stream", blobPolicy.allowedMime, blobPolicy.maxUploadBytes, true),
+    putBlob(store, scopeKey, bytes, "application/octet-stream", blobPolicy.allowedMime, blobPolicy.maxUploadBytes, blobPolicy.strictBlobIsolation),
   );
```

```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -135,7 +135,7 @@ function runDataBlobPutVerb(
     policy.allowedMime,
     policy.maxUploadBytes,
-    true,
+    policy.strictBlobIsolation,
   );
```

```diff
--- a/packages/cli/src/archive.wire.ts
+++ b/packages/cli/src/archive.wire.ts
@@ -1,5 +1,5 @@
 import type { JcsValue, SourceArchive } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import { normalizeWorktreeArchiveCore, validateBundleExportFilesCore } from "./archive.core";
 import {
   readPayloadFileSafeAdapter,
@@ -15,7 +15,7 @@ function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (byt
     return `blob://${uploadBlob(readWorktreeBlobSafeAdapter(value.slice(6), worktreeDir))}`;
   }
   if (Array.isArray(value)) return value.map((item) => resolveBlobRefs(item, worktreeDir, uploadBlob));
-  if (value !== null && typeof value === "object") {
+  if (isJcsObject(value)) {
     return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBlobRefs(v, worktreeDir, uploadBlob)]));
   }
   return value;
```

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -3,6 +3,7 @@ import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/govern
 import { UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { resolveStateDirCore } from "./dyffr.core";
 import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { invokeRpcControlVerb } from "./rpc.wire";
 import {
   renderInstanceConfigCore,
   renderRootConfigCore,
@@ -40,18 +41,25 @@ function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): Ver
   throw new UnimplementedError(`init.loadCorrFromJournal(${fromCorr})`);
 }
 
-function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): VerbResult {
-  if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "init worktree requires running daemon endpoint");
-  throw new UnimplementedError(`init.worktreeRpc(${sliceCell}@${ctx.endpoint})`);
+async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Promise<VerbResult> {
+  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
+  materializeEmbeddedSdkAdapter(worktreeDir);
+  if (ctx.endpoint !== undefined) {
+    const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
+    const dts = typeof res.data === "object" && res.data !== null && !Array.isArray(res.data) && typeof res.data["contracts_dts"] === "string"
+      ? res.data["contracts_dts"]
+      : "";
+    if (dts.length > 0) writeTextFileAdapter(`${worktreeDir}/contracts.d.ts`, dts);
+  }
+  return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
 }
 
 async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
   const instanceId = newTraceIdAdapter();
   const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
-  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
+  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
   writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
-  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
+  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
   writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
   materializeEmbeddedSdkAdapter(`${stateDir}/public`);
+  if (stateDir !== `${workspaceDir}/.capcli`) materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/worktree`);
   const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
@@ -83,6 +91,9 @@ async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOp
 function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
   if (positional[1] === "view" || positional[1] === "scenario") return positional[1];
+  if (opts.toKind === "fixture" || opts.toKind === "mock") {
+    throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
+  }
   return opts.toKind === "scenario" ? "scenario" : "cell";
 }
@@ -101,7 +112,7 @@ export async function runInitVerb(
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
-  if (options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell);
+  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
   if (options.refreshSurface) {
-    const tsconfig = renderWorktreeTsconfigCore(true);
+    const tsconfig = renderWorktreeTsconfigCore();
     writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -11,7 +11,7 @@ import type {
   TransportInvocationResult,
 } from "@dyffr/contracts";
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
-import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
+import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeBase64Core, decodeTransportInputCore, encodeBase64Core } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
 import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter } from "./fs.adapter";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
@@ -35,23 +35,11 @@ export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): s
   return rpcAddr ?? `${stateDir}/public/capcli.sock`;
 }
 
-function encodeBytesBase64(bytes: Uint8Array): string {
-  let bin = "";
-  for (let i = 0; i < bytes.length; i += 8192) {
-    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
-  }
-  return btoa(bin);
-}
-
 function decodeArchiveWire(rawArchive: JcsValue | undefined): SourceArchive | undefined {
   if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
   const entries = rawArchive["entries"]
     .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
-    .map((e) => {
-      const bin = atob(String(e["b64"]));
-      const bytes = new Uint8Array(bin.length);
-      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
-      return { path: String(e["path"]), bytes };
-    });
+    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
   return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
 }
@@ -122,7 +110,7 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
 function encodeTransportArchive(archive: SourceArchive): JcsObject {
   return {
     sliceCell: archive.sliceCell ?? null,
-    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBytesBase64(e.bytes) })),
+    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })),
   };
 }
 
@@ -137,7 +125,7 @@ async function resolveClientBlobsValue(
 ): Promise<JcsValue> {
   if (typeof value === "string" && value.startsWith("@blob:")) {
     const bytes = readWorktreeBlobSafeAdapter(value.slice(6), ".");
-    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBytesBase64(bytes) }, permitToken);
+    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -40,7 +40,7 @@ export function dispatchControlVerb(store: EngineStoreHandle, ctx: SurfaceContex
   if (routeVerb === "init" || routeVerb === "up" || routeVerb === "down" || routeVerb === "mcp" || routeVerb === "query" || routeVerb === "inspect") {
     throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
   }
-  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb];
+  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb]();
 }
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -22,7 +22,7 @@ import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.co
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
-import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
 import { runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { dispatchControlVerb } from "./verbs.wire";
@@ -54,19 +54,16 @@ export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportAp
   };
 }
 
-function recordDenialThrash(deps: CapcliTransportDeps, input: TransportInvocationInput, error: unknown): void {
-  if (!(error instanceof CapcliDomainError)) return;
+function recordDenialThrash(deps: CapcliTransportDeps, permitId: string | undefined, input: TransportInvocationInput, error: unknown): unknown {
+  if (permitId === undefined || !(error instanceof CapcliDomainError)) return error;
   const code = error.diagnostic.code;
-  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return;
-  const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
-  if (token === undefined || token.length === 0) return;
-  try {
-    const permit = authenticatePermit(deps.store, { bearerToken: token, peerUid: deps.peerUid, hostUid: deps.hostUid });
-    const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
-    recordDenialAndCheckThrash(deps.store, permit.id, target, code, Date.now());
-  } catch {
-    return;
-  }
+  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return error;
+  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
+  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
+  return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
 }
 
 export async function invokeCapcliTransport(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   remoteArchive?: SourceArchive,
 ): Promise<TransportInvocationResult> {
+  const authRef: { permitId?: string | undefined } = {};
   try {
-    const { result, opts, effectiveTty } = await runCommand(deps, input, remoteArchive);
+    const { result, opts, effectiveTty } = await runCommand(deps, input, authRef, remoteArchive);
     const pickSource =
       result.entities !== undefined && result.entities.length > 0 && isJcsObject(result.entities[0]) ? result.entities[0] : result.data;
     const picked =
@@ -75,8 +72,8 @@ export async function invokeCapcliTransport(
     const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
-    recordDenialThrash(deps, input, error);
-    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
+    const finalError = recordDenialThrash(deps, authRef.permitId, input, error);
+    return mapTransportFailureCore(toCaughtFailureAdapter(finalError), input.traceId || newTraceIdAdapter());
   }
 }
@@ -112,6 +109,7 @@ function runInspectResource(deps: CapcliTransportDeps, resourceTarget: string):
 async function runCommand(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
+  authRef: { permitId?: string | undefined },
   remoteArchive?: SourceArchive,
 ): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
   const cmdSpec = resolveTransportCommandSpec(input);
@@ -129,6 +127,7 @@ async function runCommand(
     };
   }
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
+  authRef.permitId = auth.id;
   const targetArg = parsed.positional[0] ?? "overview";
```

```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -15,7 +15,6 @@ import {
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
-  CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
@@ -28,6 +27,7 @@ import {
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { decodeBase64Core } from "./dyffr.core";
 import { buildTransportDeps, invokeCapcliTransport } from "./dyffr.wire";
 import { formatControlResultCore } from "./format.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
@@ -63,11 +63,11 @@ function readRootInstanceId(workspaceDir: string, store: EngineStoreHandle): str
   const raw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
   const parsed = raw !== null ? parseJcs(raw) : null;
   if (isJcsObject(parsed) && typeof parsed["instance_id"] === "string") return parsed["instance_id"];
   return readRuntimeMeta(store).instance_id;
 }
 
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
   onTransport?: (
     input: TransportInvocationInput,
     archive?: SourceArchive,
     activeStore?: EngineStoreHandle,
   ) => Promise<TransportInvocationResult>,
   onControl?: (
     verb: string,
     payload: JcsObject,
     permitToken: string | undefined,
+    activeStore: EngineStoreHandle,
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
@@ -87,7 +87,7 @@ export async function runUpDaemon(
   const rpc = await startDaemonRpcListener(
     rpcEndpoint,
     onTransport === undefined ? undefined : (input, archive) => onTransport(input, archive, activeStore),
-    onControl,
+    onControl === undefined ? undefined : (verb, payload, token) => onControl(verb, payload, token, activeStore),
   );
@@ -162,25 +162,29 @@ export async function runUpDaemon(
 
 function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, payload: JcsObject): JcsObject {
   const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
   const scopeKey = typeof payload["scope_key"] === "string" ? payload["scope_key"] : "*";
-  const bin = atob(b64);
-  const bytes = new Uint8Array(bin.length);
-  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
+  const bytes = decodeBase64Core(b64);
   const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
-  const sha256 = putBlob(store, scopeKey, bytes, "application/octet-stream", policy.allowedMime, policy.maxUploadBytes, true);
+  const sha256 = putBlob(store, scopeKey, bytes, "application/octet-stream", policy.allowedMime, policy.maxUploadBytes, policy.strictBlobIsolation);
   return { sha256 };
 }
 
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
-  const store = opts.mirror !== undefined ? openEngineStore(ctx.storePath) : openEngineStore(ctx.storePath);
+  const store = openEngineStore(ctx.storePath);
   const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
   try {
     const d = await runUpDaemon(
       store,
       {
         env: opts.env ?? "dev",
         stateDir: ctx.stateDir,
         mirrorUri: opts.mirror,
         webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
         rpcAddr: opts.rpcAddr,
         recovery: opts.recovery,
       },
       (input, archive, activeStore) => invokeCapcliTransport(buildTransportDeps(activeStore ?? store, ctx, {}, false, true), input, archive),
-      async (verb, payload) => {
-        if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(store, ctx.workspaceDir, payload) };
+      async (verb, payload, _token, activeStore) => {
+        if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, payload) };
+        if (verb === "worktree_sync") {
+          const contractsDts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
+          return { state_modified: false, data: { contracts_dts: contractsDts } };
+        }
         if (verb === "down" && stopRef.current !== undefined) {
           await stopRef.current();
           return { state_modified: false, data: { stopped: true } };
         }
         throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
       },
     );
@@ -194,13 +198,6 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
     return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
   } finally {
     if (opts.mirror === undefined) store.close();
-    if (opts.mirror !== undefined) {
-      try {
-        store.close();
-      } catch (err) {
-        if (err instanceof CapcliDomainError) throw err;
-      }
-    }
   }
 }
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -52,6 +52,10 @@ async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, e
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
+    if (shell.wireArgs["help"] === true && LIFECYCLE_VERBS.every((v) => v !== shell.verb)) {
+      writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
+      return EXIT_CODES.OK;
+    }
     const env = readEnvMapAdapter();
```

Check if any more files have unaddressed gaps:
- `packages/cli/src/daemon.wire.ts` line count after this correction: ~190 lines (`< 250`).
- `packages/cli/src/dyffr.wire.ts`: ~170 lines (`< 250`).
- All `UnimplementedError` adapter/core leaves (`store.core.ts`, `permit.core.ts`, `fence.core.ts`, `privacy.core.ts`, `view.core.ts`, `io.core.ts`, `webhook.core.ts`, `mirror.core.ts`, `dispatch.core.ts`, `worker.core.ts`, `json-schema.core.ts`, `ast-purity.core.ts`, `sql-proof.core.ts`, `contracts.core.ts`, `openapi.core.ts`, `diff.core.ts`, `thrash.core.ts`, `verify.core.ts`, `cell.core.ts`, `resource.core.ts`, `scenario.core.ts`, `schema.core.ts`, `hmac.core.ts`, `jcs.core.ts`, `archive.core.ts`, `default-views.core.ts`, `scaffold.core.ts`, and `*.adapter.ts` files) remain intentionally unimplemented stubs for the actual algorithm/SQLite/FS bodies, while all structural contracts, type signatures, FCIS boundaries, SSOT constants, security checks, and cross-package wiring across Parts 1–4 + this correction patch are now cohesive.

- 
