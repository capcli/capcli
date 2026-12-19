**6 parts total (`1/6` → `6/6`):**
1. **`1/6`** `packages/protocol` + `packages/contracts` (god package canonicalization, clean Eden surface, SSOT limit/flag cleanup)
2. **`2/6`** `packages/sdk` (`builder` type dedup, JCS validator unification, worker runner DRYing)
3. **`3/6`** `packages/engine` (strip Governance repos, fix mirror boot/clock/double-IO bugs, single `SystemLimits` source)
4. **`4/6`** `packages/governance` (own Governance SQL repo, fix verify stage order & scenario isolation, unify upcasts, atomic cutover)
5. **`5/6`** `packages/cli` (flag-driven options, fix MCP `args` + `--if-state` + auth hole + daemon mirror boot, kill `runViewVerb` split-brain, Bun-native Unix RPC)
6. **`6/6`** `docs/` (`capcli.architecture.md`, `capcli.project-structure.md`, `capcli.demo.md` alignment)

---

### Part 1/6 — `packages/protocol` + `packages/contracts`

*Moves `packages/contracts` → `packages/protocol` (`@capcli/protocol`) and shrinks `@capcli/contracts` strictly to the 4 Eden-augmented maps + `ResolveAugmentedMap`.*

#### Rename directory & move static files
```text
rename packages/contracts/                           -> packages/protocol/
rename packages/protocol/src/contracts.types.ts      -> packages/protocol/src/protocol.types.ts
```

#### `packages/protocol/package.json`
```diff
--- a/packages/protocol/package.json
+++ b/packages/protocol/package.json
@@ -1,5 +1,5 @@
 {
-  "name": "@capcli/contracts",
+  "name": "@capcli/protocol",
   "version": "1.0.0",
   "type": "module",
   "files": ["dist"],
```

#### `packages/protocol/src/protocol.types.ts`
```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -4,25 +4,6 @@ import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.t
 import type { Diagnostic, Principal, Taint } from "./wire.types";
 
-export interface CellMessages {
-  readonly _unaugmented?: true | undefined;
-}
-
-export interface TopicMessages {
-  readonly _unaugmented?: true | undefined;
-}
-
-export interface IoOperations {
-  readonly _unaugmented?: true | undefined;
-}
-
-export interface Views {
-  readonly _unaugmented?: true | undefined;
-}
-
-export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never
-  ? TFallback
-  : Omit<TMap, "_unaugmented">;
-
 export interface SourceArchiveEntry {
   readonly path: string;
   readonly bytes: Uint8Array;
@@ -38,7 +19,6 @@ export interface VerifyOptions {
   readonly contractsOnly?: boolean | undefined;
   readonly inferRights?: boolean | undefined;
   readonly sliceCell?: string | undefined;
-  readonly noSurface?: boolean | undefined;
   readonly tsLibDir?: string | undefined;
   readonly worktreeDir?: string | undefined;
   readonly bundlesDir?: string | undefined;
@@ -91,7 +71,6 @@ export interface ApplyOptions {
   readonly baseBundleSha?: string | undefined;
   readonly stageOnly?: boolean | undefined;
   readonly approvePendingId?: string | undefined;
-  readonly rejectPendingId?: string | undefined;
   readonly bundlesDir: string;
   readonly snapshotDir: string;
   readonly worktreeDir?: string | undefined;
@@ -162,7 +141,11 @@ export interface PermitSummary {
   readonly revoked_at: number | null;
 }
 
-export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";
+export type CapcliLifecycleVerb = "init" | "up" | "down";
+
+export type CapcliTransportVerb = "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data";
+
+export type CapcliVerb = CapcliLifecycleVerb | CapcliTransportVerb | "mcp";
 
 export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";
 
@@ -181,11 +164,12 @@ export interface CliFlagSpec {
   readonly verbs: readonly CapcliVerb[] | "universal";
   readonly headerKey?: string | undefined;
   readonly scaffoldKind?: ScaffoldTargetKind | undefined;
+  readonly enumValues?: readonly string[] | undefined;
 }
 
 export interface CliCommandSpec {
   readonly verb: CapcliVerb;
-  readonly kind: "query" | "mutate" | "lifecycle";
+  readonly kind: "query" | "mutate" | "lifecycle" | "mcp";
   readonly description: string;
   readonly positionalKeys: readonly string[];
   readonly requiredWireKeys: readonly string[];
```

#### `packages/protocol/src/constants.wire.ts`
```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -47,8 +47,6 @@ export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT:
   PARKED: 6,
 };
 
-export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";
-
 export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {
   E_PERMIT_INVALID: ["policy", 1],
   E_PERMIT_REVOKED: ["policy", 1],
@@ -91,29 +89,18 @@ export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [Diagno
 };
 
 export const FROZEN_LIMITS = {
-  TIMEOUT_MS: 10_000,
-  LEASE_TTL_MS: 30_000,
-  MAX_ATTEMPTS: 3,
-  MAX_PREFETCH_BYTES: 1_048_576,
-  MAX_CALL_EGRESS_BYTES: 5_242_880,
   MAX_UPCAST_EGRESS_BYTES: 1_048_576,
-  MAX_UPLOAD_BYTES: 10_485_760,
   MAX_RPC_BYTES: 16_777_216,
   RPC_TIMEOUT_MS: 30_000,
   BLOB_GC_GRACE_MS: 300_000,
   TOMBSTONE_GRACE_MS: 86_400_000,
-  DEDUP_TTL_MS: 604_800_000,
   TXN_CEILING_MS: 50,
   WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
   DLQ_MAX_ITEMS: 1_000,
   DLQ_MAX_AGE_MS: 2_592_000_000,
   MAX_CELL_MESSAGES: 10,
   MAX_HANDLER_COMPLEXITY: 10,
   MAX_WORKER_BUNDLE_BYTES: 32_768,
   MAX_LIB_FILE_LOC: 300,
   MAX_LIB_TOTAL_LOC: 1_500,
   MAX_CELL_RIGHTS: 12,
-  MAX_INDEXES: 8,
-  MAX_WEBHOOK_PAYLOAD_BYTES: 1_048_576,
-  MAX_JOURNAL_HOT_DAYS: 30,
   MAX_OPENAPI_OPS: 20,
   MAX_VIEW_ROWS: 200,
-  MAX_PENDING_APPLIES: 3,
   DEFAULT_WORKERS: 8,
   MIN_WORKERS: 2,
   THRASH_CUTOFF: 5,
@@ -138,19 +125,19 @@ export const TOKEN_CAGE = {
 } as const;
 
 export const DEFAULT_SYSTEM_LIMITS: SystemLimits = {
-  timeout_ms: FROZEN_LIMITS.TIMEOUT_MS,
-  lease_ttl_ms: FROZEN_LIMITS.LEASE_TTL_MS,
-  max_attempts: FROZEN_LIMITS.MAX_ATTEMPTS,
-  max_prefetch_bytes: FROZEN_LIMITS.MAX_PREFETCH_BYTES,
-  max_call_egress_bytes: FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
-  max_indexes: FROZEN_LIMITS.MAX_INDEXES,
-  max_webhook_payload_bytes: FROZEN_LIMITS.MAX_WEBHOOK_PAYLOAD_BYTES,
-  dedup_ttl_ms: FROZEN_LIMITS.DEDUP_TTL_MS,
-  max_pending_applies: FROZEN_LIMITS.MAX_PENDING_APPLIES,
-  max_journal_hot_days: FROZEN_LIMITS.MAX_JOURNAL_HOT_DAYS,
+  timeout_ms: 10_000,
+  lease_ttl_ms: 30_000,
+  max_attempts: 3,
+  max_prefetch_bytes: 1_048_576,
+  max_call_egress_bytes: 5_242_880,
+  max_indexes: 8,
+  max_webhook_payload_bytes: 1_048_576,
+  dedup_ttl_ms: 604_800_000,
+  max_pending_applies: 3,
+  max_journal_hot_days: 30,
 };
 
 export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = {
-  max_upload_bytes: FROZEN_LIMITS.MAX_UPLOAD_BYTES,
+  max_upload_bytes: 10_485_760,
   allowed_mime: ["application/pdf", "application/json"],
   strict_blob_isolation: true,
 };
```

#### `packages/protocol/src/commands.wire.ts`
```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -1,4 +1,4 @@
-import type { CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./contracts.types";
+import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
 
 export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
 
@@ -13,7 +13,7 @@ export const AXIS_FLAGS: readonly string[] = [
   "--if-state",
 ];
 
-export const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];
+export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = ["init", "up", "down"];
 
 export const PERMIT_SUBCOMMANDS: Readonly<Record<string, PermitSubcommand>> = {
   list: "list",
@@ -39,8 +39,14 @@ const f = (
   kind: CliFlagSpec["kind"],
   verbs: CliFlagSpec["verbs"],
   description: string,
-  extra?: { readonly headerKey?: string; readonly scaffoldKind?: CliFlagSpec["scaffoldKind"] },
-): CliFlagSpec => ({ cliFlag, wireKey, optionKey, kind, verbs, description, headerKey: extra?.headerKey, scaffoldKind: extra?.scaffoldKind });
+  extra?: { readonly headerKey?: string; readonly scaffoldKind?: CliFlagSpec["scaffoldKind"]; readonly enumValues?: readonly string[] },
+): CliFlagSpec => ({
+  cliFlag,
+  wireKey,
+  optionKey,
+  kind,
+  verbs,
+  description,
+  headerKey: extra?.headerKey,
+  scaffoldKind: extra?.scaffoldKind,
+  enumValues: extra?.enumValues,
+});
 
 export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--permit", "permit", "permit", "string", "universal", "permit token"),
@@ -51,7 +57,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--out", "out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
   f("--dry-run", "dry_run", "dryRun", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
   f("--confirm", "confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
-  f("--env", "env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env" }),
+  f("--env", "env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env", enumValues: ["dev", "sim", "prod"] }),
   f("--quiet", "quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
   f("--no-color", "no_color", "noColor", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
   f("--help", "help", "help", "boolean", "universal", "show help"),
@@ -78,21 +84,21 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--stage", "stage", "stageOnly", "boolean", ["apply"], "stage dry-run"),
   f("--approve", "approve", "approveId", "string", ["apply"], "approval id"),
   f("--reject", "reject", "rejectId", "string", ["apply"], "reject id"),
-  f("--target", "target", "target", "string", ["emit", "permit", "verify", "apply", "init"], "explicit target"),
+  f("--target", "target", "target", "string", ["emit", "init"], "explicit target"),
   f("--expected-epoch", "expected_epoch", "expectedEpoch", "number", ["emit"], "epoch guard"),
   f("--dedup-key", "dedup_key", "dedupKey", "string", ["emit"], "idempotency key"),
   f("--wait", "wait", "wait", "boolean", ["emit"], "wait for settle"),
   f("--replay-dlq", "replay_dlq", "replayDlq", "string", ["emit"], "dlq signal id"),
-  f("--principal", "principal", "principal", "string", ["permit"], "principal class"),
-  f("--taint", "taint", "taint", "string", ["permit"], "taint class"),
+  f("--principal", "principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
+  f("--taint", "taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
   f("--rights", "rights", "rights", "string_list", ["permit"], "comma-separated rights"),
   f("--budget", "turn_budget", "turnBudget", "number", ["permit"], "turn budget"),
   f("--webhook-resource", "webhook_resource", "webhookResource", "string", ["permit"], "webhook resource"),
   f("--note", "note", "note", "string", ["permit"], "approval note"),
   f("--mime", "mime", "mime", "string", ["data"], "blob mime"),
   f("--drop-poison", "drop_poison", "dropPoison", "boolean", ["data"], "drop poisoned signal"),
-  f("--resolution", "resolution", "resolution", "string", ["data"], "reconcile resolution"),
+  f("--resolution", "resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
   f("--payload-json", "payload_json", "payloadJson", "string", ["data"], "reconcile payload"),
   f("--recovery", "recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
   f("--webhook-addr", "webhook_addr", "webhookAddr", "string", ["up"], "webhook bind address"),
   f("--rpc-addr", "rpc_addr", "rpcAddr", "string", ["up"], "rpc bind address"),
 ];
 
-export const UNIVERSAL_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => s.cliFlag);
-
 export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
   { verb: "init", kind: "lifecycle", description: "initialize workspace or scaffold", positionalKeys: ["target", "arg", "name"], requiredWireKeys: [] },
   { verb: "up", kind: "lifecycle", description: "start daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
   { verb: "down", kind: "lifecycle", description: "stop daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "mcp", kind: "query", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "mcp", kind: "mcp", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
   { verb: "query", kind: "query", description: "query a registered view", positionalKeys: ["view", "params"], requiredWireKeys: ["view"] },
   { verb: "inspect", kind: "query", description: "inspect a target or diagnostic view", positionalKeys: ["target", "arg"], requiredWireKeys: ["target"] },
   { verb: "emit", kind: "mutate", description: "emit a signal to a target", positionalKeys: ["target", "payload"], requiredWireKeys: [] },
```

#### `packages/protocol/src/index.ts`
```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -30,22 +30,19 @@ export {
   DATA_SUBCOMMANDS,
   LIFECYCLE_VERBS,
   PERMIT_SUBCOMMANDS,
-  UNIVERSAL_FLAGS,
 } from "./commands.wire";
 export {
   CapcliDomainError,
   DEFAULT_SYSTEM_BLOBS,
   DEFAULT_SYSTEM_LIMITS,
-  DIAGNOSTIC_CODE_SECRET_LEAK,
   DIAGNOSTIC_META,
   EXIT_CODES,
   FROZEN_LIMITS,
   TOKEN_CAGE,
   UnimplementedError,
   createCapcliError,
   createDiagnostic,
 } from "./constants.wire";
 export type {
   ApplyDecisionOutcome,
   ApplyOptions,
   ApplyResult,
   AuthenticatedPermit,
+  CapcliLifecycleVerb,
+  CapcliTransportVerb,
   CapcliVerb,
-  CellMessages,
   CliCommandSpec,
   CliFlagSpec,
   CliFlagValueKind,
   DataSubcommand,
   DefaultViewId,
-  IoOperations,
   OpenApiOpLock,
   OpenApiSyncInput,
   OpenApiSyncResult,
   PendingApplyRow,
   PendingApplyStatus,
   PermitAuthContext,
   PermitGrantInput,
   PermitGrantResult,
   PermitSubcommand,
   PermitSummary,
-  ResolveAugmentedMap,
   ScaffoldTargetKind,
   SourceArchive,
   SourceArchiveEntry,
   StagedBundleArtifact,
-  TopicMessages,
   VerifyOptions,
   VerifyReport,
   VerifyStageName,
   VerifyStageResult,
-  Views,
-} from "./contracts.types";
+} from "./protocol.types";
```

---

#### New Minimal `packages/contracts/` (Eden Surface Only)

#### `packages/contracts/package.json`
```json
{
  "name": "@capcli/contracts",
  "version": "1.0.0",
  "type": "module",
  "files": ["dist"],
  "exports": {
    ".": {
      "bun": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  }
}
```

#### `packages/contracts/src/contracts.types.ts`
```typescript
export interface CellMessages {
  readonly _unaugmented?: true | undefined;
}

export interface TopicMessages {
  readonly _unaugmented?: true | undefined;
}

export interface IoOperations {
  readonly _unaugmented?: true | undefined;
}

export interface Views {
  readonly _unaugmented?: true | undefined;
}
```

#### `packages/contracts/src/index.ts`
```typescript
export type { CellMessages, IoOperations, TopicMessages, Views } from "./contracts.types";
```

Ready to send **Part 2/6 (`packages/sdk`)** when you confirm.


### Part 2/6 — `packages/sdk`

*Rewires `sdk` to `@capcli/protocol` + minimal `@capcli/contracts`, strips all 24 redundant `*Def` wrapper aliases from `builder.types.ts` / `builder.phase.types.ts`, removes the unused `SchemaNodeCarrier` import in `resource-scenario.types.ts`, unifies `assertStrictJcs` + `toJcsValue` in `jcs.core.ts`, and DRY-folds `runner.wire.ts`.*

#### `packages/sdk/package.json`
```diff
--- a/packages/sdk/package.json
+++ b/packages/sdk/package.json
@@ -4,7 +4,8 @@
   "type": "module",
   "files": ["dist"],
   "dependencies": {
-    "@capcli/contracts": "workspace:*"
+    "@capcli/contracts": "workspace:*",
+    "@capcli/protocol": "workspace:*"
   },
   "exports": {
```

#### `packages/sdk/src/builder.phase.types.ts`
```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -1,49 +1,52 @@
+import type { CellMessages, IoOperations, TopicMessages, Views } from "@capcli/contracts";
 import type {
   CellFixtureTurn,
   CellIoOperationShape,
-  CellMessages,
   CellMode,
   CellTurnHandlerArgs,
   CellViewSlot,
   EffectLike,
-  IoOperations,
   JcsObject,
   JcsValue,
-  ResolveAugmentedMap,
   SchemaDef,
   SchemaNode,
   Taint,
-  TopicMessages,
   TransitionPair,
   UpcastStepFn,
-  Views,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 
-export type ContractSendMapDef = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue>>> &
+export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never
+  ? TFallback
+  : Omit<TMap, "_unaugmented">;
+
+export type ContractSendMap = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue>>> &
   ResolveAugmentedMap<TopicMessages, Readonly<Record<string, JcsValue>>>;
 
-export type ContractIoMapDef = ResolveAugmentedMap<
+export type ContractIoMap = ResolveAugmentedMap<
   IoOperations,
   Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>
 >;
 
-export type ContractViewsMapDef = ResolveAugmentedMap<
+export type ContractViewsMap = ResolveAugmentedMap<
   Views,
   Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>
 >;
 
-export type EmptyViewsDef = Readonly<Record<never, CellViewSlot>>;
+export type EmptyViews = Readonly<Record<never, CellViewSlot>>;
 
-export type ViewRowOfDef<TViewName extends string> = TViewName extends keyof ContractViewsMapDef
-  ? ContractViewsMapDef[TViewName]["row"]
+export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap
+  ? ContractViewsMap[TViewName]["row"]
   : JcsObject;
 
-export type ViewParamsOfDef<TViewName extends string> = TViewName extends keyof ContractViewsMapDef
-  ? ContractViewsMapDef[TViewName]["params"]
+export type ViewParamsOf<TViewName extends string> = TViewName extends keyof ContractViewsMap
+  ? ContractViewsMap[TViewName]["params"]
   : JcsObject;
 
-export interface SchemaNodeCarrierDef {
+export interface SchemaNodeCarrier {
   readonly node: SchemaNode;
 }
 
-export interface MessageUpcastStepDef<TPayload = JcsValue> {
+export interface MessageUpcastStep<TPayload = JcsValue> {
   readonly fromVer: number;
-  readonly schema: SchemaNodeCarrierDef;
+  readonly schema: SchemaNodeCarrier;
   readonly upcast: UpcastStepFn;
-  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStepDef<TPayload>;
+  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
 
-export interface MessageUpcastBuilderDef<TPayload> {
-  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStepDef<TPayload>;
+export interface MessageUpcastBuilder<TPayload> {
+  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
 
-export type PrefetchFnDef<TPayload, TState, TParams extends JcsObject = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
+export type PrefetchFn<TPayload, TState, TParams extends JcsObject = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
 
-export type PrefetchSlotEntryDef<
+export type PrefetchSlotEntry<
   TPayload,
   TState,
-  TViewId extends keyof ContractViewsMapDef & string = keyof ContractViewsMapDef & string,
-> = readonly [TViewId, PrefetchFnDef<TPayload, TState, ViewParamsOfDef<TViewId>>];
+  TViewId extends keyof ContractViewsMap & string = keyof ContractViewsMap & string,
+> = readonly [TViewId, PrefetchFn<TPayload, TState, ViewParamsOf<TViewId>>];
 
-export interface CellMessageSpecBaseDef {
-  readonly schema: SchemaNodeCarrierDef;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<never, never>>> | undefined;
+export interface CellMessageSpecBase {
+  readonly schema: SchemaNodeCarrier;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly requireRight?: string | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
-  readonly upcast?: ((u: MessageUpcastBuilderDef<never>) => MessageUpcastStepDef) | undefined;
+  readonly upcast?: ((u: MessageUpcastBuilder<never>) => MessageUpcastStep) | undefined;
 }
 
-export interface CellMessageSpecDef<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBaseDef, "schema" | "prefetch" | "upcast"> {
+export interface CellMessageSpec<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<TPayload, TState>>> | undefined;
-  readonly upcast?: ((u: MessageUpcastBuilderDef<TPayload>) => MessageUpcastStepDef<TPayload>) | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<TPayload, TState>>> | undefined;
+  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
 }
 
-export type InferMessagePayloadDef<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
+export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
 
-export type InferMessageViewsDef<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef> = TSpec extends {
-  readonly prefetch: infer TPrefetch extends Readonly<Record<string, PrefetchSlotEntryDef<never, never>>>;
+export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = TSpec extends {
+  readonly prefetch: infer TPrefetch extends Readonly<Record<string, PrefetchSlotEntry<never, never>>>;
 }
-  ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOfDef<TPrefetch[K][0]>> }
+  ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOf<TPrefetch[K][0]>> }
   : TCellViews;
 
-export type CellMessageShapeDef = Omit<CellMessageSpecBaseDef, "upcast">;
+export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;
 
-export interface CellSubscribeShapeDef {
-  readonly schema: SchemaNodeCarrierDef;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<never, never>>> | undefined;
+export interface CellSubscribeShape {
+  readonly schema: SchemaNodeCarrier;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
 }
 
-export type InferHandlerTaintDef<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;
+export type InferHandlerTaint<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;
 
-export type PrefetchMapDef<TState = JcsValue> = Readonly<Record<string, PrefetchSlotEntryDef<JcsObject, TState>>>;
+export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, PrefetchSlotEntry<JcsObject, TState>>>;
 
-export type CellHandlersMapDef<
+export type CellHandlersMap<
   TMode extends CellMode,
   TState,
-  TMsgs extends Readonly<Record<string, CellMessageShapeDef>>,
-  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef,
+  TMsgs extends Readonly<Record<string, CellMessageShape>>,
+  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
   TCellId extends string = string,
 > = {
   readonly [K in keyof TMsgs]: (
     args: CellTurnHandlerArgs<
       TMode,
       TState,
-      InferMessagePayloadDef<TMsgs[K]>,
-      InferMessageViewsDef<TMsgs[K], TViews>,
+      InferMessagePayload<TMsgs[K]>,
+      InferMessageViews<TMsgs[K], TViews>,
       keyof TMsgs & string,
-      InferHandlerTaintDef<TMsgs[K]>,
-      ContractSendMapDef,
-      ContractIoMapDef,
+      InferHandlerTaint<TMsgs[K]>,
+      ContractSendMap,
+      ContractIoMap,
       TCellId
     >,
   ) => readonly EffectLike[];
 };
 
-export interface CellSubscribeSpecDef<
+export interface CellSubscribeSpec<
   TMode extends CellMode,
   TState,
   TPayload,
-  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViewsDef,
+  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
   TSelfMsg extends string = string,
   TTaint extends Taint = Taint,
   TCellId extends string = string,
 > {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntryDef<NoInfer<TPayload>, TState>>> | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<NoInfer<TPayload>, TState>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly handle: (
-    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, TSelfMsg, TTaint, ContractSendMapDef, ContractIoMapDef, TCellId>,
+    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>,
   ) => readonly EffectLike[];
 }
 
-export interface FixtureFactoryDef<
+export interface FixtureFactory<
   TMode extends CellMode,
   TState,
-  TMsgs extends Readonly<Record<string, CellMessageShapeDef>>,
-  TSubs extends Readonly<Record<string, CellSubscribeShapeDef>>,
+  TMsgs extends Readonly<Record<string, CellMessageShape>>,
+  TSubs extends Readonly<Record<string, CellSubscribeShape>>,
 > {
   readonly turn: <
     const TMsg extends (keyof TMsgs & string) | (keyof TSubs & string),
@@ -55,15 +58,15 @@ export interface FixtureFactoryDef<
       TSchemaVer extends number
         ? JcsValue
         : TMsg extends keyof TMsgs
-          ? InferMessagePayloadDef<TMsgs[TMsg]>
+          ? InferMessagePayload<TMsgs[TMsg]>
           : TMsg extends keyof TSubs
-            ? InferMessagePayloadDef<TSubs[TMsg]>
+            ? InferMessagePayload<TSubs[TMsg]>
             : never
     > & { readonly schemaVer?: TSchemaVer | undefined },
   ) => CellFixtureTurn;
 }
 
-export interface CellBuildPhaseDef {
+export interface CellBuildPhase {
   readonly modeSet: boolean;
   readonly hasState: boolean;
   readonly hasMessages: boolean;
@@ -72,7 +75,7 @@ export interface CellBuildPhaseDef {
   readonly hasFixtures: boolean;
 }
 
-export type InitialCellPhaseDef = {
+export type InitialCellPhase = {
   readonly modeSet: false;
   readonly hasState: false;
   readonly hasMessages: false;
@@ -81,7 +84,7 @@ export type InitialCellPhaseDef = {
   readonly hasFixtures: false;
 };
 
-export type SetPhase<TPhase extends CellBuildPhaseDef, TPatch extends Partial<CellBuildPhaseDef>> = {
+export type SetPhase<TPhase extends CellBuildPhase, TPatch extends Partial<CellBuildPhase>> = {
   readonly modeSet: TPatch["modeSet"] extends boolean ? TPatch["modeSet"] : TPhase["modeSet"];
   readonly hasState: TPatch["hasState"] extends boolean ? TPatch["hasState"] : TPhase["hasState"];
   readonly hasMessages: TPatch["hasMessages"] extends boolean ? TPatch["hasMessages"] : TPhase["hasMessages"];
```

#### `packages/sdk/src/builder.types.ts`
```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -1,20 +1,22 @@
-import type { BuiltCellModule, CellFixtureTurn, CellMode, CellViewSlot, InferSchema, IoReply, JcsObject, JcsValue, OnMaxAttempts, SchemaDef, Taint } from "@capcli/contracts";
-import type { CellBuildPhaseDef, CellHandlersMapDef, CellMessageShapeDef, CellMessageSpecBaseDef, CellMessageSpecDef, CellSubscribeShapeDef, CellSubscribeSpecDef, ContractIoMapDef, ContractSendMapDef, ContractViewsMapDef, EmptyViewsDef, FixtureFactoryDef, InferHandlerTaintDef, InferMessagePayloadDef, InferMessageViewsDef, InitialCellPhaseDef, MessageUpcastBuilderDef, MessageUpcastStepDef, PrefetchFnDef, PrefetchMapDef, PrefetchSlotEntryDef, SchemaNodeCarrierDef, SetPhase, ViewParamsOfDef, ViewRowOfDef } from "./builder.phase.types";
-
-export type ContractSendMap = Readonly<ContractSendMapDef>;
-
-export type ContractIoMap = Readonly<ContractIoMapDef>;
-
-export type ContractViewsMap = Readonly<ContractViewsMapDef>;
-
-export type EmptyViews = Readonly<EmptyViewsDef>;
-
-export type ViewRowOf<TViewName extends string> = ViewRowOfDef<TViewName>;
-
-export type ViewParamsOf<TViewName extends string> = ViewParamsOfDef<TViewName>;
-
-export type SchemaNodeCarrier = Readonly<SchemaNodeCarrierDef>;
+import type { BuiltCellModule, CellFixtureTurn, CellMode, CellViewSlot, InferSchema, IoReply, JcsObject, JcsValue, OnMaxAttempts, SchemaDef, Taint } from "@capcli/protocol";
+import type {
+  CellBuildPhase,
+  CellHandlersMap,
+  CellMessageShape,
+  CellMessageSpec,
+  CellSubscribeShape,
+  CellSubscribeSpec,
+  ContractIoMap,
+  EmptyViews,
+  FixtureFactory,
+  InferMessagePayload,
+  InitialCellPhase,
+  PrefetchMap,
+  SchemaNodeCarrier,
+  SetPhase,
+  ViewRowOf,
+} from "./builder.phase.types";
 
 export type SchemaCompositeArg =
   | SchemaNodeCarrier
@@ -71,52 +73,7 @@ export interface StateConfigBuilder<TState> {
   readonly upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => StateConfigBuilder<TState>;
 }
 
-export type MessageUpcastStep<TPayload = JcsValue> = MessageUpcastStepDef<TPayload>;
-
-export type MessageUpcastBuilder<TPayload> = MessageUpcastBuilderDef<TPayload>;
-
-export type PrefetchFn<TPayload, TState, TParams extends JcsObject = JcsObject> = PrefetchFnDef<TPayload, TState, TParams>;
-
-export type PrefetchSlotEntry<TPayload, TState, TViewId extends keyof ContractViewsMap & string = keyof ContractViewsMap & string> = PrefetchSlotEntryDef<TPayload, TState, TViewId>;
-
-export type CellMessageSpecBase = Readonly<CellMessageSpecBaseDef>;
-
-export type CellMessageSpec<TPayload, TState = JcsValue> = CellMessageSpecDef<TPayload, TState>;
-
-export type InferMessagePayload<TSpec> = InferMessagePayloadDef<TSpec>;
-
-export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = InferMessageViewsDef<TSpec, TCellViews>;
-
-export type CellMessageShape = Readonly<CellMessageShapeDef>;
-
-export type CellSubscribeShape = Readonly<CellSubscribeShapeDef>;
-
-export type InferHandlerTaint<TSpec> = InferHandlerTaintDef<TSpec>;
-
-export type PrefetchMap<TState = JcsValue> = PrefetchMapDef<TState>;
-
-export type CellHandlersMap<
-  TMode extends CellMode,
-  TState,
-  TMsgs extends Readonly<Record<string, CellMessageShape>>,
-  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
-  TCellId extends string = string,
-> = CellHandlersMapDef<TMode, TState, TMsgs, TViews, TCellId>;
-
 export type TopicKey = `topic.${string}`;
-
-export type CellSubscribeSpec<
-  TMode extends CellMode,
-  TState,
-  TPayload,
-  TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
-  TSelfMsg extends string = string,
-  TTaint extends Taint = Taint,
-  TCellId extends string = string,
-> = CellSubscribeSpecDef<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, TCellId>;
-
-export type FixtureFactory<
-  TMode extends CellMode,
-  TState,
-  TMsgs extends Readonly<Record<string, CellMessageShape>>,
-  TSubs extends Readonly<Record<string, CellSubscribeShape>>,
-> = FixtureFactoryDef<TMode, TState, TMsgs, TSubs>;
-
-export type CellBuildPhase = Readonly<CellBuildPhaseDef>;
-
-export type InitialCellPhase = Readonly<InitialCellPhaseDef>;
 
 export interface CellBuilder<
```

#### `packages/sdk/src/resource-scenario.types.ts`
```diff
--- a/packages/sdk/src/resource-scenario.types.ts
+++ b/packages/sdk/src/resource-scenario.types.ts
@@ -9,8 +9,7 @@ import type {
   ScenarioSpec,
   SchemaDef,
   WebhookSpec,
-} from "@capcli/contracts";
-import type { SchemaNodeCarrier } from "./builder.types";
+} from "@capcli/protocol";
 
 export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;
```

#### `packages/sdk/src/cell.core.ts`
```diff
--- a/packages/sdk/src/cell.core.ts
+++ b/packages/sdk/src/cell.core.ts
@@ -1,5 +1,6 @@
-import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/contracts";
-import type { CellBuilder, EmptyViews, InitialCellPhase } from "./builder.types";
+import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/protocol";
+import type { EmptyViews, InitialCellPhase } from "./builder.phase.types";
+import type { CellBuilder } from "./builder.types";
 
 export function createCellBuilderCore<const TId extends string>(
```

#### `packages/sdk/src/hmac.core.ts`
```diff
--- a/packages/sdk/src/hmac.core.ts
+++ b/packages/sdk/src/hmac.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/contracts";
+import { UnimplementedError } from "@capcli/protocol";
 
 export function sha256HexCore(_data: string): string {
```

#### `packages/sdk/src/resource.core.ts`
```diff
--- a/packages/sdk/src/resource.core.ts
+++ b/packages/sdk/src/resource.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/contracts";
+import { UnimplementedError } from "@capcli/protocol";
 import type { ResourceBuilder } from "./resource-scenario.types";
```

#### `packages/sdk/src/scenario.core.ts`
```diff
--- a/packages/sdk/src/scenario.core.ts
+++ b/packages/sdk/src/scenario.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/contracts";
+import { UnimplementedError } from "@capcli/protocol";
 import type { ScenarioBuilder } from "./resource-scenario.types";
```

#### `packages/sdk/src/schema.core.ts`
```diff
--- a/packages/sdk/src/schema.core.ts
+++ b/packages/sdk/src/schema.core.ts
@@ -1,4 +1,4 @@
-import { type SchemaDef, type SchemaPrimitiveKind, UnimplementedError } from "@capcli/contracts";
+import { type SchemaDef, type SchemaPrimitiveKind, UnimplementedError } from "@capcli/protocol";
 import type { SchemaCompositeArg } from "./builder.types";
```

#### `packages/sdk/src/jcs.core.ts`
```diff
--- a/packages/sdk/src/jcs.core.ts
+++ b/packages/sdk/src/jcs.core.ts
@@ -1,5 +1,4 @@
-import type { JcsObject } from "@capcli/contracts";
-import { type JcsValue, UnimplementedError, createCapcliError } from "@capcli/contracts";
+import { type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function canonicalizeJcsCore(_value: JcsValue): string {
   throw new UnimplementedError("jcs.canonicalize");
@@ -9,26 +8,22 @@ export function parseJcsCore(_raw: string): JcsValue {
   throw new UnimplementedError("jcs.parse");
 }
 
-export function assertStrictJcsCore(_value: unknown): JcsValue {
-  throw new UnimplementedError("jcs.assertStrict");
-}
-
-export function canonicalizeEnvelopeCore(value: object): string {
-  return canonicalizeJcsCore(assertStrictJcsCore(value));
-}
-
-export function toJcsValueCore(value: unknown): JcsValue {
+export function assertStrictJcsCore(value: unknown): JcsValue {
   if (value === null || typeof value === "string" || typeof value === "boolean") return value;
   if (typeof value === "number") {
     if (!Number.isFinite(value) || Object.is(value, -0)) {
       throw createCapcliError("E_CONTRACT_VIOLATION", "invalid JCS number");
     }
     return value;
   }
-  if (Array.isArray(value)) return value.map((item) => toJcsValueCore(item));
+  if (Array.isArray(value)) return value.map((item) => assertStrictJcsCore(item));
   if (typeof value !== "object") {
     throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
   }
-  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJcsValueCore(v)]));
+  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertStrictJcsCore(v)]));
+}
+
+export function canonicalizeEnvelopeCore(value: object): string {
+  return canonicalizeJcsCore(assertStrictJcsCore(value));
 }
```

#### `packages/sdk/src/dsl.wire.ts`
```diff
--- a/packages/sdk/src/dsl.wire.ts
+++ b/packages/sdk/src/dsl.wire.ts
@@ -1,16 +1,16 @@
-import type { JcsObject, JcsValue } from "@capcli/contracts";
-import type { CellBuilder, EmptyViews, InitialCellPhase, SchemaDsl } from "./builder.types";
+import type { JcsObject, JcsValue } from "@capcli/protocol";
+import type { EmptyViews, InitialCellPhase } from "./builder.phase.types";
+import type { CellBuilder, SchemaDsl } from "./builder.types";
 import { createCellBuilderCore } from "./cell.core";
 import { deriveTurnUuidCore, hmacSha256HexCore, sha256HexCore } from "./hmac.core";
 import {
   assertStrictJcsCore,
   canonicalizeEnvelopeCore,
   canonicalizeJcsCore,
   isJcsObjectValueCore,
   parseJcsCore,
-  toJcsValueCore,
 } from "./jcs.core";
 import type { ResourceBuilder, ScenarioBuilder } from "./resource-scenario.types";
 import { createResourceBuilderCore } from "./resource.core";
@@ -49,7 +49,7 @@ export function parseJcs(raw: string): JcsValue {
   return parseJcsCore(raw);
 }
 
-export function assertStrictJcs(value: JcsValue): JcsValue {
+export function assertStrictJcs(value: JcsValue | object): JcsValue {
   return assertStrictJcsCore(value);
 }
 
@@ -69,10 +69,6 @@ export function deriveTurnUuid(permitId: string, signalId: string, opSeq: number
   return deriveTurnUuidCore(permitId, signalId, opSeq);
 }
 
-export function toJcsValue(value: JcsValue | object): JcsValue {
-  return toJcsValueCore(value);
-}
-
 export function isJcsObject(value: JcsValue | undefined | null): value is JcsObject {
   return isJcsObjectValueCore(value);
 }
```

#### `packages/sdk/src/runner.wire.ts`
```diff
--- a/packages/sdk/src/runner.wire.ts
+++ b/packages/sdk/src/runner.wire.ts
@@ -1,22 +1,19 @@
-import type { BuiltCellModule } from "@capcli/contracts";
+import type { BuiltCellModule } from "@capcli/protocol";
 import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
 import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core";
 import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter";
 
-export function runCellTurn(cellModule: BuiltCellModule, rawInput: string): string {
-  return canonicalizeJcsCore(executeWorkerTurnCore(cellModule, parseJcsCore(rawInput)));
-}
-
-export function runUpcastTurn(cellModule: BuiltCellModule, rawInput: string): string {
-  return canonicalizeJcsCore(executeWorkerUpcastCore(cellModule, parseJcsCore(rawInput)));
+export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
+  const parsed = parseJcsCore(rawInput);
+  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
+  return canonicalizeJcsCore(result);
 }
 
 export function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): number {
-  const parsed = parseJcsCore(rawStdin);
-  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
-  const output = canonicalizeJcsCore(result);
-  writeStdoutLineAdapter(output);
+  writeStdoutLineAdapter(runSerializedTurn(cellModule, mode, rawStdin));
   return 0;
 }
```

#### `packages/sdk/src/index.ts`
```diff
--- a/packages/sdk/src/index.ts
+++ b/packages/sdk/src/index.ts
@@ -1,33 +1,36 @@
 export type {
   CellBuildPhase,
-  CellBuilder,
   CellHandlersMap,
-  CellLimitsInput,
   CellMessageShape,
   CellMessageSpec,
   CellMessageSpecBase,
-  CellModeOptions,
   CellSubscribeShape,
   CellSubscribeSpec,
   ContractIoMap,
   ContractSendMap,
   ContractViewsMap,
   EmptyViews,
   FixtureFactory,
   InferHandlerTaint,
   InferMessagePayload,
   InferMessageViews,
-  InferObjectShape,
   InitialCellPhase,
   MessageUpcastBuilder,
   MessageUpcastStep,
   PrefetchFn,
   PrefetchMap,
   PrefetchSlotEntry,
-  SchemaDsl,
+  ResolveAugmentedMap,
   SchemaNodeCarrier,
-  StateConfigBuilder,
-  TopicKey,
+  SetPhase,
   ViewParamsOf,
   ViewRowOf,
+} from "./builder.phase.types";
+export type {
+  CellBuilder,
+  CellLimitsInput,
+  CellModeOptions,
+  InferObjectShape,
+  SchemaCompositeArg,
+  SchemaDsl,
+  StateConfigBuilder,
+  TopicKey,
 } from "./builder.types";
 export type {
   InferOpReq,
@@ -51,7 +54,6 @@ export {
   s,
   scenario,
   sha256Hex,
-  toJcsValue,
 } from "./dsl.wire";
-export { runCellTurn, runUpcastTurn, runWorkerEntrypoint, runWorkerProcess } from "./runner.wire";
+export { runSerializedTurn, runWorkerEntrypoint, runWorkerProcess } from "./runner.wire";
```

Say **`next`** for **Part 3/6 (`packages/engine`)**.



### Part 3/6 — `packages/engine`

*Switches to `@capcli/protocol`, removes Governance's `pending_applies`/`thrash`/`RiskCard` DB repos from Engine, removes dead `debitTurnBudgetCore` and `DIAGNOSTIC_CODE_SECRET_LEAK`, fixes `dedupKey` drop, eliminates double `io_outbox` reads, adds `readInstanceConfig`, wires `SystemLimits`, and threads `nowMs` deterministically through `dispatch`/`io`/`mirror`/`permit`.*

#### `packages/engine/package.json`
```diff
--- a/packages/engine/package.json
+++ b/packages/engine/package.json
@@ -4,7 +4,7 @@
   "type": "module",
   "files": ["dist"],
   "dependencies": {
-    "@capcli/contracts": "workspace:*",
+    "@capcli/protocol": "workspace:*",
     "@capcli/sdk": "workspace:*"
   },
```

#### Import-only rewires (`@capcli/contracts` → `@capcli/protocol`)
Apply `@capcli/contracts` → `@capcli/protocol` across:
- `packages/engine/src/data-lifecycle.wire.ts`
- `packages/engine/src/dispatch.core.ts`
- `packages/engine/src/driver.types.ts`
- `packages/engine/src/fence.core.ts`
- `packages/engine/src/fs-vault.adapter.ts`
- `packages/engine/src/http.adapter.ts`
- `packages/engine/src/io.core.ts`
- `packages/engine/src/json-schema.core.ts`
- `packages/engine/src/mirror.core.ts`
- `packages/engine/src/privacy.core.ts`
- `packages/engine/src/s3.adapter.ts`
- `packages/engine/src/sqlite-ops.adapter.ts`
- `packages/engine/src/store.core.ts`
- `packages/engine/src/store.types.ts`
- `packages/engine/src/view.core.ts`
- `packages/engine/src/view.wire.ts`
- `packages/engine/src/webhook.core.ts`
- `packages/engine/src/worker.adapter.ts`
- `packages/engine/src/worker.core.ts`
- `packages/engine/src/worker.wire.ts`

#### `packages/engine/src/permit.core.ts`
```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,4 +1,4 @@
-import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError } from "@capcli/contracts";
+import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError } from "@capcli/protocol";
 import type { PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
@@ -13,10 +13,6 @@ export function canSatisfyTaintCore(_signalTaint: Taint, _requireClean: boolean)
   throw new UnimplementedError("permit.canSatisfyTaint");
 }
 
-export function debitTurnBudgetCore(_currentBudget: number, _units: number): number {
-  throw new UnimplementedError("permit.debitBudget");
-}
-
 export function validateWebhookScopeCore(_resolvedScope: string): string {
   throw new UnimplementedError("permit.validateWebhookScope");
 }
```

#### `packages/engine/src/permit.wire.ts`
```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -1,29 +1,25 @@
 import type {
   AuthenticatedPermit,
-  DiagnosticCode,
   EngineStoreHandle,
   PermitAuthContext,
   PermitGrantInput,
   PermitGrantResult,
   PermitSummary,
   VaultRef,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { assertActivePermitCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import {
   insertPermitAdapter,
   inspectPermitAdapter,
   listPermitsAdapter,
-  penalizePermitAdapter,
   readPermitByHashAdapter,
-  recordAndCountDenialsAdapter,
   revokePermitAdapter,
 } from "./sqlite-store.adapter";
 
-export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
+export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
   const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
   const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
-  return assertActivePermitCore(row, ctx, nowMsAdapter());
+  return assertActivePermitCore(row, ctx, nowMs);
 }
 
 export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
@@ -43,19 +39,6 @@ export function inspectPermit(store: EngineStoreHandle, permitId: string): Permi
   return inspectPermitAdapter(store, permitId);
 }
 
-export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number | null): void {
-  penalizePermitAdapter(store, permitId, penaltyUnits, pausedUntil);
-}
-
-export function recordAndCountDenials(
-  store: EngineStoreHandle,
-  permitId: string,
-  target: string,
-  errorCode: DiagnosticCode,
-  nowMs: number,
-): number {
-  return recordAndCountDenialsAdapter(store, permitId, target, errorCode, nowMs);
-}
-
 export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
   return matchPermitRightCore(grantedRights, requiredRight);
 }
```

#### `packages/engine/src/sqlite-store.adapter.ts`
```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -2,15 +2,12 @@ import {
   type BlobRefInput,
   type BundleRow,
   type CellRepairResult,
-  type DiagnosticCode,
   type EngineStoreHandle,
-  type PendingApplyRow,
-  type PendingApplyStatus,
   type PermitGrantInput,
   type PermitGrantResult,
   type PermitSummary,
   type RuntimeMetaRow,
   UnimplementedError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import type { BootPragmaSnapshot, CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow, ScopedBlobRecord } from "./driver.types";
 import type { PermitRow } from "./store.types";
@@ -112,42 +109,6 @@ export function readDbInstanceIdAdapter(_dbPath: string): string {
   throw new UnimplementedError("sqlite.readDbInstanceId");
 }
 
-export function penalizePermitAdapter(
-  _store: EngineStoreHandle,
-  _permitId: string,
-  _penaltyUnits: number,
-  _pausedUntil: number | null,
-): void {
-  throw new UnimplementedError("sqlite.penalizePermit");
-}
-
 export function readWebhookPermitAdapter(_store: EngineStoreHandle, _resourceId: string): PermitRow | null {
   throw new UnimplementedError("sqlite.readWebhookPermit");
 }
-
-export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
-  throw new UnimplementedError("sqlite.insertPendingApply");
-}
-
-export function listPendingAppliesAdapter(_store: EngineStoreHandle, _status?: PendingApplyStatus): readonly PendingApplyRow[] {
-  throw new UnimplementedError("sqlite.listPendingApplies");
-}
-
-export function updatePendingApplyStatusAdapter(
-  _store: EngineStoreHandle,
-  _pendingId: string,
-  _status: "approved" | "rejected",
-): PendingApplyRow {
-  throw new UnimplementedError("sqlite.updatePendingApplyStatus");
-}
-
-export function countAffectedCellsAdapter(_store: EngineStoreHandle, _cellIds: readonly string[]): number {
-  throw new UnimplementedError("sqlite.countAffectedCells");
-}
-
-export function recordAndCountDenialsAdapter(
-  _store: EngineStoreHandle,
-  _permitId: string,
-  _target: string,
-  _errorCode: DiagnosticCode,
-  _nowMs: number,
-): number {
-  throw new UnimplementedError("sqlite.recordAndCountDenials");
-}
```

#### `packages/engine/src/store.wire.ts`
```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -2,23 +2,18 @@ import {
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
-  type PendingApplyRow,
-  type PendingApplyStatus,
+  type InstanceConfig,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
 import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
 import {
   commitCutoverAtomicAdapter,
-  countAffectedCellsAdapter,
   execSqliteDdlAdapter,
-  insertPendingApplyAdapter,
-  listPendingAppliesAdapter,
   openSqliteDbAdapter,
   readAppliedBundleAdapter,
   readBootPragmasAdapter,
   readPendingUpcastCellsAdapter,
   readPendingUpcastSignalsAdapter,
   readRuntimeMetaAdapter,
   seedRuntimeMetaAdapter,
   repairQuarantinedCellAdapter,
-  updatePendingApplyStatusAdapter,
 } from "./sqlite-store.adapter";
 import {
   assertBootPragmaCore,
@@ -62,10 +57,12 @@ export function readActiveBundle(store: EngineStoreHandle): { readonly meta: Run
   return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundleAdapter(store, meta.active_bundle_sha) : null };
 }
 
+export function readInstanceConfig(store: EngineStoreHandle): InstanceConfig {
+  return parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
+}
+
 export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
-  const meta = readRuntimeMetaAdapter(store);
-  const config = parseRuntimeInstanceConfigCore(meta.instance_config_json);
-  assertEnvMatchCore(config.env, requestedEnv);
+  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
 }
 
 export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
@@ -93,19 +90,3 @@ export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: stri
 export function compressBundleCells(cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array {
   return compressBytesMapZstAdapter(cellJsFiles);
 }
-
-export function insertPendingApply(store: EngineStoreHandle, row: PendingApplyRow, maxPending: number): PendingApplyRow {
-  return insertPendingApplyAdapter(store, row, maxPending);
-}
-
-export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
-  return listPendingAppliesAdapter(store, status);
-}
-
-export function updatePendingApplyStatus(store: EngineStoreHandle, pendingId: string, status: "approved" | "rejected"): PendingApplyRow {
-  return updatePendingApplyStatusAdapter(store, pendingId, status);
-}
-
-export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
-  return countAffectedCellsAdapter(store, cellIds);
-}
```

#### `packages/engine/src/dispatch.wire.ts`
```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -2,11 +2,13 @@ import {
   type AdmissionEmitInput,
   type AdmissionEmitResult,
   CapcliDomainError,
+  DEFAULT_SYSTEM_LIMITS,
   type DispatchCycleResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  type SystemLimits,
   type WaitStatus,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { deriveTurnUuid } from "@capcli/sdk";
 import {
   assertCellTurnBudgetCore,
@@ -21,7 +23,7 @@ import {
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
 import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
-import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
+import { canSatisfyTaintCore } from "./permit.core";
 import { redactSecretsCore } from "./privacy.core";
 import {
   cancelSignalAdapter,
@@ -47,36 +49,40 @@ export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput)
   const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.precondition);
   evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
   const auditPayload = redactSecretsCore(input.payload, input.schema);
-  return insertAdmittedSignalAdapter(store, input, auditPayload, deriveTurnUuid(input.permitId, input.signalId, 0));
+  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
+  return insertAdmittedSignalAdapter(store, input, auditPayload, idempotencyKey);
 }
 
-async function executeSingleTurn(store: EngineStoreHandle, bundleDir: string, sig: SignalRow): Promise<DispatchCycleResult> {
-  const turnStart = nowMsAdapter();
+async function executeSingleTurn(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  sig: SignalRow,
+  turnStart: number,
+  limits: SystemLimits,
+): Promise<DispatchCycleResult> {
   const turnCtx = readSignalTurnContextAdapter(store, sig);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
-  debitTurnBudgetCore(turnCtx.permitBudget, 1);
-  assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
+  assertCellTurnBudgetCore(sig.attempts, limits.max_attempts);
   if (!sig.target.startsWith("io.")) evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
   if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
   const output = await runColdCellWorker(
     bundleDir,
     buildTurnInputCore(sig, turnStart, turnCtx),
-    FROZEN_LIMITS.TIMEOUT_MS,
-    FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
+    limits.timeout_ms,
+    limits.max_call_egress_bytes,
     turnCtx.vaultLiterals,
   );
   assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
   validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
   assertTxnBudgetCore(nowMsAdapter() - turnStart, FROZEN_LIMITS.TXN_CEILING_MS);
   return commitSignalTurnAdapter(store, sig.id, output);
 }
 
-export async function runDispatchTick(store: EngineStoreHandle, bundleDir: string, nowMs?: number): Promise<DispatchCycleResult> {
+export async function runDispatchTick(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  nowMs?: number,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
+): Promise<DispatchCycleResult> {
   const tickNow = nowMs ?? nowMsAdapter();
   reclaimExpiredLeasesAdapter(store, tickNow);
   assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
-  const leaseUntil = computeLeaseExpiryCore(tickNow, FROZEN_LIMITS.LEASE_TTL_MS);
+  const leaseUntil = computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms);
   const claimed = claimNextSignalsAdapter(store, bundleDir, leaseUntil);
   let committed = 0;
   let failed = 0;
   for (const sig of claimed) {
     try {
-      const cycle = await executeSingleTurn(store, bundleDir, sig);
+      const cycle = await executeSingleTurn(store, bundleDir, sig, tickNow, limits);
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
```

#### `packages/engine/src/io.wire.ts`
```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -1,5 +1,4 @@
 import {
-  DIAGNOSTIC_CODE_SECRET_LEAK,
   type EndpointBinding,
   type EngineStoreHandle,
   type IoExecutionResult,
@@ -10,8 +9,9 @@ import {
   type ResourceSpec,
   type SimMode,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { assertStrictJcs, parseJcs } from "@capcli/sdk";
+import type { IoOutboxQuotaRecord } from "./driver.types";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { executeHardenedFetchAdapter } from "./http.adapter";
 import {
@@ -31,8 +31,7 @@ import {
   readIoOutboxItemAdapter,
   reconcileAmbiguousIoAdapter,
 } from "./sqlite-ops.adapter";
-import { readRuntimeMetaAdapter } from "./sqlite-store.adapter";
-import { parseRuntimeInstanceConfigCore } from "./store.core";
+import { readInstanceConfig } from "./store.wire";
 
 function checkUpstreamEchoLeak(
   store: EngineStoreHandle,
@@ -45,8 +44,8 @@ function checkUpstreamEchoLeak(
   } catch {
     const poisoned: IoExecutionResult = {
       status: "failed",
-      error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
-      reply_payload: normalizeIoReplyCore(false, { detail: "secret leak redacted" }, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
+      error_code: "E_SECRET_LEAK",
+      reply_payload: normalizeIoReplyCore(false, { detail: "secret leak redacted" }, "E_SECRET_LEAK", undefined, outboxId),
     };
     markIoOutboxResultAdapter(store, outboxId, poisoned);
     return poisoned;
@@ -71,9 +70,10 @@ async function executeIoRealCall(
   binding: EndpointBinding,
   spec: ResourceSpec,
   opSpec: ResourceOpSpec,
-  row: ReturnType<typeof readIoOutboxItemAdapter>["row"],
+  row: IoOutboxQuotaRecord["row"],
   minCount: number,
   monthCount: number,
+  nowMs: number,
   mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
 ): Promise<IoExecutionResult> {
   assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
@@ -83,12 +83,12 @@ async function executeIoRealCall(
   assertNoVaultLeakCore(row.req_json, secretValues);
   const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
   if (opSpec.delivery === "at_most_once" && mirror !== undefined) {
-    await shipWalChunks(mirror.config, store.dbPath, mirror.head);
+    await shipWalChunks(mirror.config, store.dbPath, mirror.head, nowMs);
   }
   const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, row.req_json);
   const leaked = checkUpstreamEchoLeak(store, outboxId, response.body, secretValues);
   if (leaked !== null) return leaked;
-  const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMsAdapter(), response.headers["retry-after"] ?? null);
+  const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
   const parsedBody = response.body.length > 0 ? parseJcs(response.body) : undefined;
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
@@ -100,40 +100,52 @@ async function executeIoRealCall(
   return result;
 }
 
+function executeIoOutboxRecord(
+  store: EngineStoreHandle,
+  record: IoOutboxQuotaRecord,
+  binding: EndpointBinding,
+  spec: ResourceSpec,
+  simMode: SimMode,
+  nowMs: number,
+  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+): Promise<IoExecutionResult> {
+  const opSpec = spec.operations[record.row.op];
+  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${record.row.op}`, "engine");
+  if (simMode === "dry-run" || simMode === "mock") {
+    if (simMode === "mock" && opSpec.simMock === undefined) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
+    }
+    return Promise.resolve(runIoSimulation(store, record.row.id, opSpec, simMode));
+  }
+  return executeIoRealCall(store, record.row.id, binding, spec, opSpec, record.row, record.minCount, record.monthCount, nowMs, mirror);
+}
+
 export async function executeIoOutboxItem(
   store: EngineStoreHandle,
   outboxId: string,
   binding: EndpointBinding,
   spec: ResourceSpec,
   simMode: SimMode,
   mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+  nowMs: number = nowMsAdapter(),
 ): Promise<IoExecutionResult> {
-  const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
-  const opSpec = spec.operations[row.op];
-  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${row.op}`, "engine");
-  if (simMode === "dry-run" || simMode === "mock") {
-    if (simMode === "mock" && opSpec.simMock === undefined) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${row.op} in mock mode`, "cell");
-    }
-    return runIoSimulation(store, outboxId, opSpec, simMode);
-  }
-  return executeIoRealCall(store, outboxId, binding, spec, opSpec, row, minCount, monthCount, mirror);
+  return executeIoOutboxRecord(store, readIoOutboxItemAdapter(store, outboxId), binding, spec, simMode, nowMs, mirror);
 }
 
 export async function runIoOutboxTick(
   store: EngineStoreHandle,
   resources: Readonly<Record<string, ResourceSpec>>,
   mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+  nowMs: number = nowMsAdapter(),
 ): Promise<number> {
-  const config = parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
-  const ids = claimPendingIoOutboxIdsAdapter(store, nowMsAdapter(), 16);
+  const config = readInstanceConfig(store);
+  const ids = claimPendingIoOutboxIdsAdapter(store, nowMs, 16);
   for (const outboxId of ids) {
-    const { row } = readIoOutboxItemAdapter(store, outboxId);
-    const spec = resources[row.resource_id];
-    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${row.resource_id}`, "engine");
+    const record = readIoOutboxItemAdapter(store, outboxId);
+    const spec = resources[record.row.resource_id];
+    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
     const endpointKey = spec.http.baseUrlRef.replace(/^endpoint:\/\//, "");
     const binding = config.endpoints[endpointKey];
     if (binding === undefined && config.sim.mode !== "mock" && config.sim.mode !== "dry-run") {
-      throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
     }
-    await executeIoOutboxItem(store, outboxId, binding ?? { baseUrl: "", egressHosts: [] }, spec, config.sim.mode, mirror);
+    await executeIoOutboxRecord(store, record, binding ?? { baseUrl: "", egressHosts: [] }, spec, config.sim.mode, nowMs, mirror);
   }
   return ids.length;
 }
```

#### `packages/engine/src/mirror.wire.ts`
```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -1,4 +1,4 @@
-import { type MirrorConfig, type MirrorHead, createCapcliError } from "@capcli/contracts";
+import { type MirrorConfig, type MirrorHead, createCapcliError } from "@capcli/protocol";
 import {
   applyWalChunkAdapter,
   compressFileZstAdapter,
@@ -23,11 +23,11 @@ import {
 import { s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter";
 import { checkpointSqliteTruncateAdapter, readDbInstanceIdAdapter } from "./sqlite-store.adapter";
 
-export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
+export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
   const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
   const baseBytes = compressFileZstAdapter(dbPath);
   await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, sha256BytesAdapter(baseBytes)), baseBytes);
   const headKey = buildMirrorHeadKeyCore(config.uri);
-  const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMsAdapter() };
+  const head: MirrorHead = { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: nowMs };
   const headBytes = encodeMirrorHeadCore(head);
   await s3PutObjectAdapter(
     headKey,
@@ -37,7 +37,7 @@ export async function initMirrorSeed(config: MirrorConfig, dbPath: string, insta
   return head;
 }
 
-export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
+export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, instanceId: string, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
   const headUrl = buildMirrorHeadKeyCore(config.uri);
   const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
   if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
@@ -53,27 +53,27 @@ export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, in
     if (walObj !== null) applyWalChunkAdapter(dbPath, walObj.bytes);
   }
   const claimed: MirrorHead = { ...head, epoch: head.epoch + 1, holder_id: instanceId, etag: headObj.etag ?? "" };
-  return flushMirrorCheckpoint(config, dbPath, claimed);
+  return flushMirrorCheckpoint(config, dbPath, claimed, nowMs);
 }
 
-export async function shipWalChunks(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
+export async function shipWalChunks(config: MirrorConfig, dbPath: string, head: MirrorHead, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
   const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, head.gen, head.wal_bytes);
   const delta = readWalDeltaAdapter(dbPath, head.wal_bytes);
   if (delta.byteLength === 0) return head;
   await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, sha256BytesAdapter(delta)), delta);
-  return refreshMirrorHeartbeat(config, { ...head, wal_bytes: head.wal_bytes + delta.byteLength });
+  return refreshMirrorHeartbeat(config, { ...head, wal_bytes: head.wal_bytes + delta.byteLength }, nowMs);
 }
 
-export async function flushMirrorCheckpoint(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
+export async function flushMirrorCheckpoint(config: MirrorConfig, dbPath: string, head: MirrorHead, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
   checkpointSqliteTruncateAdapter(dbPath);
   const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen + 1);
   const baseBytes = compressFileZstAdapter(dbPath);
   await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, sha256BytesAdapter(baseBytes)), baseBytes);
-  return refreshMirrorHeartbeat(config, { ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl });
+  return refreshMirrorHeartbeat(config, { ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl }, nowMs);
 }
 
-export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead): Promise<MirrorHead> {
+export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead, nowMs: number = nowMsAdapter()): Promise<MirrorHead> {
   const headUrl = buildMirrorHeadKeyCore(config.uri);
-  const nextHead: MirrorHead = { ...head, heartbeat_ts: nowMsAdapter() };
+  const nextHead: MirrorHead = { ...head, heartbeat_ts: nowMs };
   const body = encodeMirrorHeadCore(nextHead);
   const cond = head.etag !== undefined && head.etag.length > 0 ? buildMirrorIfMatchHeadersCore(head.etag) : {};
   await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
```

#### `packages/engine/src/webhook.wire.ts`
```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -1,12 +1,12 @@
 import {
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
-  FROZEN_LIMITS,
   type ResourceSpec,
   type SchemaNode,
   type WebhookIngressInput,
   type WebhookIngressResult,
   type WebhookServerHandle,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { admitSignal } from "./dispatch.wire";
 import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
@@ -26,9 +26,10 @@ export function handleWebhookIngress(
   secrets: readonly string[],
   targetSchema: SchemaNode,
   requireClean: boolean,
+  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
 ): WebhookIngressResult {
   if (resource.webhook === undefined) return { httpStatus: 400 };
-  if (utf8ByteLengthAdapter(input.rawBody) > FROZEN_LIMITS.MAX_WEBHOOK_PAYLOAD_BYTES) return { httpStatus: 413 };
+  if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
   const permit = readWebhookPermitAdapter(store, resource.id);
   if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
   const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
@@ -63,6 +64,7 @@ export function startWebhookServer(
   store: EngineStoreHandle,
   addr: string,
   entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[],
+  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
 ): Promise<WebhookServerHandle> {
   const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
   return startBunWebhookServerAdapter(
@@ -72,7 +74,15 @@ export function startWebhookServer(
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
       const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
       const secrets = Object.values(resolveVaultSecretsAdapter(refs));
-      return handleWebhookIngress(store, found.resource, { ...input, nowMs: nowMsAdapter() }, secrets, found.targetSchema, found.requireClean);
+      return handleWebhookIngress(
+        store,
+        found.resource,
+        { ...input, nowMs: nowMsAdapter() },
+        secrets,
+        found.targetSchema,
+        found.requireClean,
+        maxWebhookBytes,
+      );
     },
     () => renderPrometheusMetrics(store),
   );
```

#### `packages/engine/src/index.ts`
```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -26,12 +26,9 @@ export {
   grantPermit,
   inspectPermit,
   listPermits,
-  penalizePermit,
-  recordAndCountDenials,
   resolveVaultSecrets,
   revokePermit,
 } from "./permit.wire";
 export type {
   BlobRefRow,
   CellRow,
@@ -47,16 +44,13 @@ export {
   assertEnvMatch,
   commitCutoverAtomic,
   compressBundleCells,
-  countAffectedCells,
   hydrateBundleArtifacts,
-  insertPendingApply,
-  listPendingApplies,
   initRuntimeMeta,
   openEngineStore,
   readActiveBundle,
   readAppliedBundle,
+  readInstanceConfig,
   readPendingUpcastCells,
   readPendingUpcastSignals,
   readRuntimeMeta,
   reconcileCellIndexes,
   repairQuarantinedCell,
-  updatePendingApplyStatus,
 } from "./store.wire";
```

Say **`next`** for **Part 4/6 (`packages/governance`)**.

### Part 4/6 — `packages/governance`

*Rewires to `@capcli/protocol`, moves `pending_applies` + `RiskCard` + `thrash` DB access into Governance's own `governance-store.adapter.ts`, deduplicates the cell/signal upcast loop (`upcast.wire.ts`), fixes `verify` stage order (SQL proof -> candidate `contracts.d.ts` -> `tsc`/AST), isolates per-scenario snapshots, collects all determinism diagnostics, and fixes `apply` index/CAS ordering + public `sdk/contracts.d.ts` promotion.*

#### `packages/governance/package.json`
```diff
--- a/packages/governance/package.json
+++ b/packages/governance/package.json
@@ -4,7 +4,7 @@
   "type": "module",
   "files": ["dist", "assets"],
   "dependencies": {
-    "@capcli/contracts": "workspace:*",
+    "@capcli/protocol": "workspace:*",
     "@capcli/engine": "workspace:*",
     "@capcli/sdk": "workspace:*",
     "typescript": "^5.7.0"
```

#### Import-only rewires (`@capcli/contracts` → `@capcli/protocol`)
Apply `@capcli/contracts` → `@capcli/protocol` across:
- `packages/governance/src/ast-purity.core.ts`
- `packages/governance/src/bundle.wire.ts`
- `packages/governance/src/contracts.core.ts`
- `packages/governance/src/diff.core.ts`
- `packages/governance/src/openapi.adapter.ts`
- `packages/governance/src/openapi.core.ts`
- `packages/governance/src/openapi.wire.ts`
- `packages/governance/src/scenario-run.core.ts`
- `packages/governance/src/sql-proof.core.ts`
- `packages/governance/src/thrash.core.ts`
- `packages/governance/src/ts-host.wire.ts`
- `packages/governance/src/verify.core.ts`
- `packages/governance/src/verify.types.ts`

#### New: `packages/governance/src/governance-store.adapter.ts`
```typescript
import {
  type DiagnosticCode,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  UnimplementedError,
} from "@capcli/protocol";

export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
  throw new UnimplementedError("governance.insertPendingApply");
}

export function listPendingAppliesAdapter(_store: EngineStoreHandle, _status?: PendingApplyStatus): readonly PendingApplyRow[] {
  throw new UnimplementedError("governance.listPendingApplies");
}

export function updatePendingApplyStatusAdapter(
  _store: EngineStoreHandle,
  _pendingId: string,
  _status: "approved" | "rejected",
): PendingApplyRow {
  throw new UnimplementedError("governance.updatePendingApplyStatus");
}

export function countAffectedCellsAdapter(_store: EngineStoreHandle, _cellIds: readonly string[]): number {
  throw new UnimplementedError("governance.countAffectedCells");
}

export function recordAndCountDenialsAdapter(
  _store: EngineStoreHandle,
  _permitId: string,
  _target: string,
  _errorCode: DiagnosticCode,
  _nowMs: number,
): number {
  throw new UnimplementedError("governance.recordAndCountDenials");
}

export function penalizePermitAdapter(
  _store: EngineStoreHandle,
  _permitId: string,
  _penaltyUnits: number,
  _pausedUntil: number | null,
): void {
  throw new UnimplementedError("governance.penalizePermit");
}
```

#### New: `packages/governance/src/upcast.wire.ts`
```typescript
import type { EngineStoreHandle, RegistryJson } from "@capcli/protocol";
import { type CellStateUpgrade, type SignalPayloadUpgrade, readPendingUpcastCells, readPendingUpcastSignals, runColdUpcastWorker } from "@capcli/engine";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { extractTargetCellAndMessageCore } from "./verify.core";

export async function collectPendingUpcasts(
  store: EngineStoreHandle,
  bundleDir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
  const cellUpgrades: CellStateUpgrade[] = [];
  for (const row of readPendingUpcastCells(store)) {
    const targetCell = registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
    const rawState = parseJcs(row.jsonState);
    if (rawState === null) continue;
    const res = await runColdUpcastWorker(bundleDir, { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: rawState }, timeoutMs);
    cellUpgrades.push({
      cellType: row.cellType,
      scopeKey: row.scopeKey,
      partitionKey: row.partitionKey,
      expectedEpoch: row.stateEpoch,
      toSchemaVer: targetCell.schema_ver,
      nextJsonState: canonicalizeJcs(res.value),
    });
  }
  const signalUpgrades: SignalPayloadUpgrade[] = [];
  for (const sig of readPendingUpcastSignals(store)) {
    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
    const targetCell = registry.cells[cellId];
    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
    const rawPayload = parseJcs(sig.payloadRef);
    if (rawPayload === null) continue;
    const res = await runColdUpcastWorker(
      bundleDir,
      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: rawPayload },
      timeoutMs,
    );
    signalUpgrades.push({ signalId: sig.signalId, toSchemaVer: targetCell.schema_ver, nextPayloadRef: canonicalizeJcs(res.value) });
  }
  return { cellUpgrades, signalUpgrades };
}
```

#### `packages/governance/src/verify.adapter.ts`
```diff
--- a/packages/governance/src/verify.adapter.ts
+++ b/packages/governance/src/verify.adapter.ts
@@ -1,4 +1,4 @@
-import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/contracts";
+import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
 import type { ExtractedBundleArtifacts } from "./verify.types";
 
 export function nowMsGovAdapter(): number {
@@ -29,6 +29,14 @@ export function readStagedBundleDirAdapter(_bundlesDir: string, _bundleSha: stri
   throw new UnimplementedError("governance.readStagedBundleDir");
 }
 
-export function writeWorktreeContractsDtsAdapter(_worktreeDir: string, _contractsDts: string): void {
-  throw new UnimplementedError("governance.writeWorktreeContractsDts");
+export function writeContractsDtsAdapter(_destFile: string, _contractsDts: string): void {
+  throw new UnimplementedError("governance.writeContractsDts");
+}
+
+export function promotePublicSdkContractsAdapter(_bundlesDir: string, _contractsDts: string): void {
+  throw new UnimplementedError("governance.promotePublicSdkContracts");
+}
+
+export function cloneSnapshotFileAdapter(_srcPath: string, _destDir: string, _label: string): string {
+  throw new UnimplementedError("governance.cloneSnapshotFile");
 }
```

#### `packages/governance/src/thrash.wire.ts`
```diff
--- a/packages/governance/src/thrash.wire.ts
+++ b/packages/governance/src/thrash.wire.ts
@@ -1,14 +1,14 @@
-import type { DiagnosticCode, EngineStoreHandle } from "@capcli/contracts";
-import { penalizePermit, recordAndCountDenials } from "@capcli/engine";
+import type { DiagnosticCode, EngineStoreHandle } from "@capcli/protocol";
+import { penalizePermitAdapter, recordAndCountDenialsAdapter } from "./governance-store.adapter";
 import type { ThrashCheckResult } from "./verify.types";
 import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./thrash.core";
 
 export function recordDenialAndCheckThrash(
   store: EngineStoreHandle,
   permitId: string,
   target: string,
   errorCode: DiagnosticCode,
   nowMs: number,
 ): ThrashCheckResult {
-  const denialCount = recordAndCountDenials(store, permitId, target, errorCode, nowMs);
+  const denialCount = recordAndCountDenialsAdapter(store, permitId, target, errorCode, nowMs);
   const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
-  if (pausedUntil !== null) penalizePermit(store, permitId, denialCount, pausedUntil);
+  if (pausedUntil !== null) penalizePermitAdapter(store, permitId, denialCount, pausedUntil);
   return buildThrashCheckResultCore(denialCount, pausedUntil);
 }
```

#### `packages/governance/src/apply.wire.ts`
```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -1,29 +1,22 @@
 import {
   type ApplyOptions,
   type ApplyResult,
   type ChangeClass,
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
-  FROZEN_LIMITS,
+  type PendingApplyRow,
+  type PendingApplyStatus,
+  type Principal,
   type RegistryJson,
   type RiskCard,
   type StagedBundleArtifact,
+  type SystemLimits,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import {
-  type CellStateUpgrade,
-  type SignalPayloadUpgrade,
   commitCutoverAtomic,
   compressBundleCells,
-  countAffectedCells,
   createBackupSnapshot,
-  insertPendingApply,
-  listPendingApplies,
   readAppliedBundle,
-  readPendingUpcastCells,
-  readPendingUpcastSignals,
   reconcileCellIndexes,
   resolveVaultSecrets,
-  runColdUpcastWorker,
-  updatePendingApplyStatus,
 } from "@capcli/engine";
-import { canonicalizeJcs, parseJcs, toJcsValue } from "@capcli/sdk";
+import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import { parseRegistryJson } from "./bundle.wire";
 import {
   assertApplyIntentCore,
@@ -34,47 +27,15 @@ import {
   computeChangedCellIdsCore,
   evaluateApplyGateMatrixCore,
 } from "./diff.core";
+import { countAffectedCellsAdapter, insertPendingApplyAdapter, listPendingAppliesAdapter, updatePendingApplyStatusAdapter } from "./governance-store.adapter";
+import { collectPendingUpcasts } from "./upcast.wire";
 import {
   materializeBundleDirAdapter,
   nowMsGovAdapter,
+  promotePublicSdkContractsAdapter,
   readStagedBundleDirAdapter,
-  writeWorktreeContractsDtsAdapter,
+  writeContractsDtsAdapter,
 } from "./verify.adapter";
-import { extractTargetCellAndMessageCore } from "./verify.core";
 
-async function collectCutoverUpgrades(
-  store: EngineStoreHandle,
-  bundle: StagedBundleArtifact,
-): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
-  const cellUpgrades: CellStateUpgrade[] = [];
-  for (const row of readPendingUpcastCells(store)) {
-    const targetCell = bundle.registry.cells[row.cellType];
-    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
-    const res = await runColdUpcastWorker(
-      bundle.staging_dir,
-      { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
-      FROZEN_LIMITS.TIMEOUT_MS,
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
-    const targetCell = bundle.registry.cells[cellId];
-    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
-    const res = await runColdUpcastWorker(
-      bundle.staging_dir,
-      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
-      FROZEN_LIMITS.TIMEOUT_MS,
-    );
-    signalUpgrades.push({
-      signalId: sig.signalId,
-      toSchemaVer: targetCell.schema_ver,
-      nextPayloadRef: canonicalizeJcs(res.value),
-    });
-  }
-  return { cellUpgrades, signalUpgrades };
+export function listPendingApplies(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
+  return listPendingAppliesAdapter(store, status);
 }
 
 function stagePendingApply(
   store: EngineStoreHandle,
   bundle: StagedBundleArtifact,
   options: ApplyOptions,
   changeClass: ChangeClass,
   riskCard: RiskCard,
+  maxPendingApplies: number,
 ): ApplyResult {
+  const createdAt = nowMsGovAdapter();
   const stageSnap = createBackupSnapshot(store, options.snapshotDir);
   materializeBundleDirAdapter(options.bundlesDir, bundle);
-  const pending = insertPendingApply(
+  const pending = insertPendingApplyAdapter(
     store,
     {
-      id: bundle.bundle_sha256.slice(0, 12),
+      id: `${bundle.bundle_sha256.slice(0, 12)}_${createdAt}`,
       root_id: options.rootId,
       bundle_sha256: bundle.bundle_sha256,
       base_bundle_sha: options.baseBundleSha ?? null,
       env: options.env,
       change_class: changeClass,
       proposed_by: options.proposedBy,
-      created_at: nowMsGovAdapter(),
+      created_at: createdAt,
       status: "pending",
     },
-    FROZEN_LIMITS.MAX_PENDING_APPLIES,
+    maxPendingApplies,
   );
   return buildApplyDecisionCore(
     bundle.bundle_sha256,
@@ -91,48 +52,55 @@ export async function applyBundleCutover(
   bundle: StagedBundleArtifact,
   prevRegistry: RegistryJson | null,
   options: ApplyOptions,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
   assertApplyIntentCore(options.principal, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
   const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
-  const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
+  const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
   const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    return stagePendingApply(store, bundle, options, changeClass, riskCard);
+    return stagePendingApply(store, bundle, options, changeClass, riskCard, limits.max_pending_applies);
   }
   resolveVaultSecrets(bundle.vault_refs);
   const snap = createBackupSnapshot(store, options.snapshotDir);
-  const { cellUpgrades, signalUpgrades } = await collectCutoverUpgrades(store, bundle);
-  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
-    reconcileCellIndexes(store, cellId, cellEntry.indexes);
-  }
+  const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.staging_dir, bundle.registry, limits.timeout_ms);
   commitCutoverAtomic(store, {
     bundle: {
       bundle_sha256: bundle.bundle_sha256,
-      registry_json: canonicalizeJcs(toJcsValue(bundle.registry)),
+      registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
       contracts_dts: bundle.contracts_dts,
       artifacts_zst: compressBundleCells(bundle.cell_js_files),
     },
     expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
     cellUpgrades,
     signalUpgrades,
     writeSeqDelta: 1,
   });
+  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
+    reconcileCellIndexes(store, cellId, cellEntry.indexes);
+  }
   materializeBundleDirAdapter(options.bundlesDir, bundle);
-  if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, bundle.contracts_dts);
+  promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
+  if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
+  if (options.approvePendingId !== undefined) updatePendingApplyStatusAdapter(store, options.approvePendingId, "approved");
   return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snap.snapshotId);
 }
 
 export async function resolvePendingApply(
   store: EngineStoreHandle,
   pendingId: string,
   action: "approve" | "reject",
+  principal: Principal,
   bundlesDir: string,
   snapshotDir: string,
+  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
-  const existing = listPendingApplies(store, "pending").find((item) => item.id === pendingId);
+  if (principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "pending apply resolution requires human principal");
+  const existing = listPendingAppliesAdapter(store, "pending").find((item) => item.id === pendingId);
   if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
   const prevBundle = existing.base_bundle_sha !== null ? readAppliedBundle(store, existing.base_bundle_sha) : null;
   const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
   const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
   if (action === "reject") {
-    const rejected = updatePendingApplyStatus(store, pendingId, "rejected");
+    const rejected = updatePendingApplyStatusAdapter(store, pendingId, "rejected");
     return buildApplyDecisionCore(
       rejected.bundle_sha256,
       rejected.change_class,
@@ -141,15 +109,19 @@ export async function resolvePendingApply(
       rejected.id,
     );
   }
-  const result = await applyBundleCutover(store, staged, prevRegistry, {
-    env: existing.env,
-    principal: "human",
-    rootId: existing.root_id,
-    proposedBy: existing.proposed_by,
-    baseBundleSha: existing.base_bundle_sha ?? undefined,
-    approvePendingId: existing.id,
-    bundlesDir,
-    snapshotDir,
-  });
-  updatePendingApplyStatus(store, pendingId, "approved");
-  return result;
+  return applyBundleCutover(
+    store,
+    staged,
+    prevRegistry,
+    {
+      env: existing.env,
+      principal,
+      rootId: existing.root_id,
+      proposedBy: existing.proposed_by,
+      baseBundleSha: existing.base_bundle_sha ?? undefined,
+      approvePendingId: existing.id,
+      bundlesDir,
+      snapshotDir,
+    },
+    limits,
+  );
 }
```

#### `packages/governance/src/verify.wire.ts`
```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,38 +1,32 @@
 import {
   CapcliDomainError,
+  type CellFixtureTurn,
   type Diagnostic,
   type EngineStoreHandle,
-  FROZEN_LIMITS,
   type RegistryJson,
   type RegistryViewEntry,
   type SchemaNode,
   type StagedBundleArtifact,
+  type SystemLimits,
   type VerifyOptions,
   type VerifyStageResult,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import {
   executeViewQuery,
   openEngineStore,
   readActiveBundle,
-  readPendingUpcastCells,
-  readPendingUpcastSignals,
   runColdCellWorker,
   runColdUpcastWorker,
 } from "@capcli/engine";
-import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
+import { canonicalizeEnvelope } from "@capcli/sdk";
 import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
 import { checkGoldenDiffCore } from "./diff.core";
 import { createScenarioHarnessCore } from "./scenario-run.core";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
 import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
-import { nowMsGovAdapter } from "./verify.adapter";
+import { collectPendingUpcasts } from "./upcast.wire";
+import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
 import {
   assertFixtureExpectEffectsCore,
   assertViewTenantIsolationCore,
   buildFixturePrefetchedViewsCore,
   buildViewDefinitionCore,
   buildViewTestParamsCore,
   checkSafeRetireCore,
-  extractTargetCellAndMessageCore,
   resolveFixturePartitionKeyCore,
 } from "./verify.core";
-import type { ExtractedBundleArtifacts } from "./verify.types";
-
-export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
-  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
-}
+import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types";
 
 export function runCompileStage(
   stagingDir: string,
@@ -71,92 +65,103 @@ function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string,
   return out;
 }
 
-export function runViewsStage(snapStore: EngineStoreHandle | null, artifacts: ExtractedBundleArtifacts): VerifyStageResult {
+export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
+  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
+  readonly stage: VerifyStageResult;
+} {
   const start = nowMsGovAdapter();
   const stateSchemas = buildStateSchemas(artifacts);
+  const provenViews: Record<string, RegistryViewEntry> = {};
   const diagnostics: Diagnostic[] = [];
   for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
     try {
-      const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
-      if (snapStore === null) continue;
-      const def = buildViewDefinitionCore(viewId, viewSpec.sql, proven);
-      const params = buildViewTestParamsCore(proven);
-      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
-      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
-      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
+      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
     } catch (err) {
       const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
       diagnostics.push(diag);
     }
   }
-  return { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
+  return { provenViews, stage: { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics } };
 }
 
-export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
+export function runViewsIsolationStage(
+  snapStore: EngineStoreHandle,
+  provenViews: Readonly<Record<string, RegistryViewEntry>>,
+  viewProofStage: VerifyStageResult,
+  artifacts: ExtractedBundleArtifacts,
+): VerifyStageResult {
   const start = nowMsGovAdapter();
-  for (const cellEntry of Object.values(artifacts.cellModules)) {
-    const mod = cellEntry.module;
-    for (const fix of mod.fixtures) {
-      const ver = fix.schemaVer ?? mod.manifest.schema_ver;
-      const stateVal =
-        ver < mod.manifest.schema_ver && fix.state !== null
-          ? (
-              await runColdUpcastWorker(
-                stagingDir,
-                { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state },
-                FROZEN_LIMITS.TIMEOUT_MS,
-              )
-            ).value
-          : fix.state;
-      const payloadVal =
-        ver < mod.manifest.schema_ver
-          ? (
-              await runColdUpcastWorker(
-                stagingDir,
-                { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload },
-                FROZEN_LIMITS.TIMEOUT_MS,
-              )
-            ).value
-          : fix.payload;
-      const input = {
-        state: stateVal,
-        message: fix.message,
-        payload: payloadVal,
-        prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
-        ctx: {
-          ts: fix.ts ?? 0,
-          scope_key: "*",
-          taint: fix.taint ?? "clean",
-          corr_id: fix.name,
-          epoch: 1,
-          partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
-          permit_id: "verify",
-          signal_id: fix.name,
-        },
-      } as const;
-      const runA = await runColdCellWorker(stagingDir, input, FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES, []);
-      const runB = await runColdCellWorker(stagingDir, input, FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES, []);
-      if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
-        return {
-          stage: "determinism",
-          ok: false,
-          duration_ms: nowMsGovAdapter() - start,
-          diagnostics: [
-            createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic,
-          ],
-        };
-      }
-      const effectDiags = assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
-      if (effectDiags.length > 0) {
-        return { stage: "determinism", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: effectDiags };
-      }
+  const diagnostics = [...viewProofStage.diagnostics];
+  for (const [viewId, entry] of Object.entries(provenViews)) {
+    const viewSpec = artifacts.views[viewId];
+    if (viewSpec === undefined) continue;
+    try {
+      const def = buildViewDefinitionCore(viewId, viewSpec.sql, entry);
+      const params = buildViewTestParamsCore(entry);
+      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
+      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
+      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
+    } catch (err) {
+      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
+      diagnostics.push(diag);
     }
   }
-  return { stage: "determinism", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
+  return { stage: "views", ok: diagnostics.length === 0, duration_ms: viewProofStage.duration_ms + (nowMsGovAdapter() - start), diagnostics };
+}
+
+async function runFixtureDeterminism(
+  stagingDir: string,
+  mod: StagedCellModuleEntry["module"],
+  fix: CellFixtureTurn,
+  limits: SystemLimits,
+): Promise<readonly Diagnostic[]> {
+  const ver = fix.schemaVer ?? mod.manifest.schema_ver;
+  const needsUpcast = ver < mod.manifest.schema_ver;
+  const stateVal =
+    needsUpcast && fix.state !== null
+      ? (await runColdUpcastWorker(stagingDir, { kind: "state", from_ver: ver, to_ver: mod.manifest.schema_ver, value: fix.state }, limits.timeout_ms)).value
+      : fix.state;
+  const payloadVal = needsUpcast
+    ? (await runColdUpcastWorker(stagingDir, { kind: "signal", from_ver: ver, to_ver: mod.manifest.schema_ver, message: fix.message, value: fix.payload }, limits.timeout_ms)).value
+    : fix.payload;
+  const input = {
+    state: stateVal,
+    message: fix.message,
+    payload: payloadVal,
+    prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
+    ctx: {
+      ts: fix.ts ?? 0,
+      scope_key: "*",
+      taint: fix.taint ?? "clean",
+      corr_id: fix.name,
+      epoch: 1,
+      partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
+      permit_id: "verify",
+      signal_id: fix.name,
+    },
+  } as const;
+  const runA = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+  const runB = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+  if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
+    return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
+  }
+  return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
+}
+
+export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
+  const start = nowMsGovAdapter();
+  const diagnostics: Diagnostic[] = [];
+  for (const cellEntry of Object.values(artifacts.cellModules)) {
+    for (const fix of cellEntry.module.fixtures) {
+      diagnostics.push(...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits)));
+    }
+  }
+  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
 }
 
 function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: ExtractedBundleArtifacts): readonly Diagnostic[] {
   const startMs = nowMsGovAdapter();
   const diagnostics: Diagnostic[] = [];
-  for (const spec of artifacts.scenarios) {
-    const store = openEngineStore(snapPath);
+  for (const [idx, spec] of artifacts.scenarios.entries()) {
+    const isolatedPath = cloneSnapshotFileAdapter(snapPath, stagingDir, `scenario_${idx}`);
+    const store = openEngineStore(isolatedPath);
     try {
       spec.run(createScenarioHarnessCore(store, stagingDir, artifacts, spec.scopeKey, startMs));
     } catch (err) {
       const diag =
         err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
       diagnostics.push(diag);
     } finally {
       store.close();
     }
   }
   return diagnostics;
 }
 
-async function dryRunSnapshotUpcasters(
-  snapStore: EngineStoreHandle,
-  stagingDir: string,
-  artifacts: ExtractedBundleArtifacts,
-): Promise<void> {
-  for (const row of readPendingUpcastCells(snapStore)) {
-    const mod = artifacts.cellModules[row.cellType]?.module;
-    if (mod === undefined || row.schemaVer >= mod.manifest.schema_ver) continue;
-    const rawJson = parseJcs(row.jsonState);
-    if (rawJson === null) continue;
-    await runColdUpcastWorker(
-      stagingDir,
-      { kind: "state", from_ver: row.schemaVer, to_ver: mod.manifest.schema_ver, value: rawJson },
-      FROZEN_LIMITS.TIMEOUT_MS,
-    );
-  }
-  for (const sig of readPendingUpcastSignals(snapStore)) {
-    const parsedTarget = extractTargetCellAndMessageCore(sig.target);
-    const mod = artifacts.cellModules[parsedTarget.cellId]?.module;
-    if (mod === undefined || sig.schemaVer >= mod.manifest.schema_ver) continue;
-    const rawJson = parseJcs(sig.payloadRef);
-    if (rawJson === null) continue;
-    await runColdUpcastWorker(
-      stagingDir,
-      { kind: "signal", from_ver: sig.schemaVer, to_ver: mod.manifest.schema_ver, message: parsedTarget.msgName, value: rawJson },
-      FROZEN_LIMITS.TIMEOUT_MS,
-    );
-  }
-}
-
 export async function runSnapshotAndTailStages(
   store: EngineStoreHandle,
+  snapStore: EngineStoreHandle,
   stagingDir: string,
   snapPath: string,
   staged: StagedBundleArtifact,
   artifacts: ExtractedBundleArtifacts,
 ): Promise<readonly VerifyStageResult[]> {
   const snapStart = nowMsGovAdapter();
   const { bundle: prevBundle } = readActiveBundle(store);
   const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
-  const snapStore = openEngineStore(snapPath);
   const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
-  try {
-    await dryRunSnapshotUpcasters(snapStore, stagingDir, artifacts);
-  } finally {
-    snapStore.close();
-  }
+  await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
   const snapStage: VerifyStageResult = {
     stage: "snapshot",
     ok: snapDiags.length === 0,
     duration_ms: nowMsGovAdapter() - snapStart,
     diagnostics: snapDiags,
   };
   const scenStart = nowMsGovAdapter();
   const scenRunDiags = runBundleScenarios(snapPath, stagingDir, artifacts);
   const scenDiags = [...scenRunDiags, ...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
   const scenStage: VerifyStageResult = {
     stage: "scenarios",
     ok: scenDiags.length === 0,
     duration_ms: nowMsGovAdapter() - scenStart,
     diagnostics: scenDiags,
   };
   const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
   const goldStage: VerifyStageResult = { stage: "surface_golden", ok: goldDiags.length === 0, duration_ms: 0, diagnostics: goldDiags };
   return [snapStage, scenStage, goldStage];
 }
```

#### `packages/governance/src/verify-run.wire.ts`
```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -7,7 +7,7 @@ import {
   type VerifyOptions,
   type VerifyReport,
   type VerifyStageResult,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { createBackupSnapshot, openEngineStore } from "@capcli/engine";
 import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
 import { validateResourceSpecCore } from "./openapi.core";
@@ -16,11 +16,11 @@ import {
   extractStagedArtifactsAdapter,
   materializeBundleDirAdapter,
   nowMsGovAdapter,
-  writeWorktreeContractsDtsAdapter,
+  writeContractsDtsAdapter,
 } from "./verify.adapter";
 import { assembleVerifyReportCore } from "./verify.core";
 import type { ExtractedBundleArtifacts } from "./verify.types";
-import { runCompileStage, runDeterminismStage, runSnapshotAndTailStages, runViewsStage } from "./verify.wire";
+import { proveWorkspaceViews, runCompileStage, runDeterminismStage, runSnapshotAndTailStages, runViewsIsolationStage } from "./verify.wire";
 
 function runResourcesStage(artifacts: ExtractedBundleArtifacts): VerifyStageResult {
   const start = nowMsGovAdapter();
@@ -39,20 +39,22 @@ async function executeFullVerify(
   staged: StagedBundleArtifact,
   artifacts: ExtractedBundleArtifacts,
   compileStage: VerifyStageResult,
+  provenViews: Readonly<Record<string, RegistryViewEntry>>,
+  viewProofStage: VerifyStageResult,
   inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
 ): Promise<VerifyReport> {
   const detStage = await runDeterminismStage(stagingDir, artifacts);
   const resStage = runResourcesStage(artifacts);
   const snap = createBackupSnapshot(store, stagingDir);
   const snapStore = openEngineStore(snap.filePath);
-  let viewStage: VerifyStageResult;
   try {
-    viewStage = runViewsStage(snapStore, artifacts);
+    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
+    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, staged, artifacts);
+    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
   } finally {
     snapStore.close();
   }
-  const tailStages = await runSnapshotAndTailStages(store, stagingDir, snap.filePath, staged, artifacts);
-  return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
 }
 
 export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
   const stagingDir = stageArchiveToDir(archive);
   try {
     const artifacts = extractStagedArtifactsAdapter(stagingDir, options.sliceCell);
-    const compiled = runCompileStage(stagingDir, artifacts, options);
-    const viewEntries: Record<string, RegistryViewEntry> = {};
-    for (const [viewId, viewSpec] of Object.entries(artifacts.views)) viewEntries[viewId] = viewSpec.entry;
+    const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts);
     const staged = buildBundleMetadata(
       archive,
       stagingDir,
       artifacts.registryCells,
-      viewEntries,
+      provenViews,
       artifacts.resources,
       artifacts.cellJsFiles,
       artifacts.vaultRefs,
     );
+    writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
+    const compiled = runCompileStage(stagingDir, artifacts, options);
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
     if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [compiled.stage], inferred);
     if (options.contractsOnly) {
-      if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, staged.contracts_dts);
+      if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
       return assembleVerifyReportCore(staged, [compiled.stage], inferred);
     }
-    if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, runViewsStage(null, artifacts)], inferred);
-    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, inferred);
+    if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, viewProofStage], inferred);
+    const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, provenViews, viewProofStage, inferred);
     if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
     return report;
   } finally {
```

#### `packages/governance/src/index.ts`
```diff
--- a/packages/governance/src/index.ts
+++ b/packages/governance/src/index.ts
@@ -1,9 +1,8 @@
-export { applyBundleCutover, resolvePendingApply } from "./apply.wire";
+export { applyBundleCutover, listPendingApplies, resolvePendingApply } from "./apply.wire";
 export { buildBundleMetadata, loadStagedBundle, parseRegistryJson, stageArchiveToDir } from "./bundle.wire";
 export { fetchAndSyncOpenApiResource, syncOpenApiResource } from "./openapi.wire";
 export { recordDenialAndCheckThrash } from "./thrash.wire";
 export { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
 export type { CellAstCheckResult, ExtractedBundleArtifacts, StagedCellModuleEntry, StagedExtractedView, ThrashCheckResult } from "./verify.types";
-export { verifyViewSql } from "./verify.wire";
 export { verifySystemArchive } from "./verify-run.wire";
```

Say **`next`** for **Part 5/6 (`packages/cli`)**.



### Part 5/6 — `packages/cli`

*Rewires to `@capcli/protocol`, eliminates the 4x flag/enum duplication between `flags.core.ts` / `dyffr.core.ts`, fixes MCP `input.args` handling + `--if-state` `expectedEpoch` propagation + `runApplyVerb` auth bypass, deletes `runViewVerb` split-brain and dead `VerbResult` fields, routes `inspect resource:*` properly, centralizes `assertEnvMatch`, fixes `runUpDaemon` mirror boot order + WAL shipping + `archiveDir` + `rpcEndpoint`, moves `rpc.adapter.ts` to Bun-native Unix sockets, and pre-resolves client files/archives in `createRemoteTransportApp`.*

#### `packages/cli/package.json`
```diff
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -4,7 +4,7 @@
   "type": "module",
   "files": ["dist", "assets"],
   "dependencies": {
-    "@capcli/contracts": "workspace:*",
+    "@capcli/protocol": "workspace:*",
     "@capcli/engine": "workspace:*",
     "@capcli/governance": "workspace:*",
     "@capcli/sdk": "workspace:*",
```

#### Import-only rewires (`@capcli/contracts` → `@capcli/protocol`)
Apply `@capcli/contracts` → `@capcli/protocol` across:
- `packages/cli/src/archive.core.ts`
- `packages/cli/src/default-views.core.ts`
- `packages/cli/src/dyffr.types.ts` (also drop duplicate `kind: FrameKind` in `SyncFrameResult` and delete unused `FramePrev` export—define `FramePrev` locally inside `sync-cache.wire.ts`)
- `packages/cli/src/format.core.ts`
- `packages/cli/src/fs.adapter.ts`
- `packages/cli/src/scaffold.core.ts`
- `packages/cli/src/skill.core.ts`
- `packages/cli/src/stdio.adapter.ts`
- `packages/cli/src/sync-cache.core.ts`
- `packages/cli/src/sync-cache.wire.ts`

#### `packages/cli/src/surface.types.ts`
```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,19 +1,19 @@
 import type {
   AuthenticatedPermit,
   CapcliVerb,
   Diagnostic,
   EngineStoreHandle,
   ExitCode,
   JcsObject,
   OutputFormat,
   Principal,
-  RegistryViewColumn,
   RuntimeEnv,
   ScaffoldTargetKind,
   Taint,
-} from "@capcli/contracts";
-import type { TransportFramePayload } from "@dyffr/contracts";
+} from "@capcli/protocol";
+import type { AxisFlags, JsonValue, TransportFramePayload } from "@dyffr/contracts";
 
 export interface VerbResult {
   readonly verb: CapcliVerb;
   readonly stateModified: boolean;
   readonly data: JcsObject;
   readonly entities?: readonly JcsObject[] | undefined;
-  readonly keyField?: string | undefined;
-  readonly viewColumns?: readonly RegistryViewColumn[] | undefined;
   readonly readEpoch?: number | undefined;
   readonly bundleSha?: string | undefined;
   readonly syncFrame?: TransportFramePayload | undefined;
@@ -82,11 +82,12 @@ export interface ParsedCommand {
 
 export interface ExtractedShellArgs {
   readonly passthroughArgv: readonly string[];
   readonly permitToken?: string | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly verb: CapcliVerb;
   readonly positional: readonly string[];
-  readonly options: VerbCommandOptions;
+  readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
+  readonly syncFlags: AxisFlags;
 }
```

#### `packages/cli/src/flags.core.ts`
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -5,36 +5,23 @@ import {
   CLI_FLAG_SPECS,
   type CapcliVerb,
   type CliCommandSpec,
   type CliFlagSpec,
-  type Principal,
-  type RuntimeEnv,
-  type ScaffoldTargetKind,
-  type Taint,
   createCapcliError,
-} from "@capcli/contracts";
-import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";
-import type { ExtractedShellArgs, ParsedCommand, VerbCommandOptions } from "./surface.types";
-
-const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
-const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
-const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
-const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };
-const TO_KINDS: Readonly<Record<string, ScaffoldTargetKind>> = { cell: "cell", scenario: "scenario", fixture: "fixture", mock: "mock" };
-
-type RawOptionsMap = Readonly<Record<string, string | boolean | readonly string[] | number>>;
+} from "@capcli/protocol";
+import type { AxisFlags, JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
+import type { ExtractedShellArgs } from "./surface.types";
 
 interface ShellAcc {
   readonly passthrough: readonly string[];
   readonly positional: readonly string[];
-  readonly options: RawOptionsMap;
+  readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
+  readonly syncFlags: AxisFlags;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
 }
 
-const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };
+const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, syncFlags: {}, headers: {}, permitToken: undefined };
 
 function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
   if (kind === "boolean") return "boolean";
   if (kind === "number") return "number";
   return "string";
 }
 
+function toPropSchema(spec: CliFlagSpec): JsonSchemaObject {
+  return {
+    type: schemaTypeOf(spec.kind),
+    description: spec.description,
+    ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
+  };
+}
+
 export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
   const universalProps: Record<string, JsonSchemaObject> = {};
   for (const spec of CLI_FLAG_SPECS) {
-    if (spec.verbs === "universal") universalProps[spec.wireKey] = { type: schemaTypeOf(spec.kind), description: spec.description };
+    if (spec.verbs === "universal") universalProps[spec.wireKey] = toPropSchema(spec);
   }
-  return CLI_COMMAND_SPECS.filter((c) => c.kind !== "lifecycle" && c.verb !== "mcp").map((cmd) => {
+  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
     const props: Record<string, JsonSchemaObject> = { ...universalProps };
     for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
     for (const f of CLI_FLAG_SPECS) {
       if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
-        props[f.wireKey] = { type: schemaTypeOf(f.kind), description: f.description };
+        props[f.wireKey] = toPropSchema(f);
       }
     }
     const inputSchema: JsonSchemaObject = {
@@ -80,82 +67,29 @@ function readFlagValue(argv: readonly string[], idx: number, name: string, isBoo
   return { val: next, step: 2 };
 }
 
-const rawStr = (m: RawOptionsMap, k: string): string | undefined => (typeof m[k] === "string" ? m[k] : undefined);
-const rawBool = (m: RawOptionsMap, k: string): boolean | undefined => (typeof m[k] === "boolean" ? m[k] : undefined);
-const rawNum = (m: RawOptionsMap, k: string): number | undefined => (typeof m[k] === "number" ? m[k] : undefined);
-const rawList = (m: RawOptionsMap, k: string): readonly string[] | undefined => (Array.isArray(m[k]) ? m[k] : undefined);
-
-function toVerbCommandOptions(m: RawOptionsMap): VerbCommandOptions {
-  ...
-}
-
 function flagNameOf(token: string): string {
   return token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
 }
 
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
   if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
-    return { passthroughArgv: ["--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], options: { help: true } };
+    return { passthroughArgv: ["--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], wireArgs: { help: true }, syncFlags: {} };
   }
   const cmdSpec = resolveCommandSpec(argv[0]);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
   const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
+  const wireArgs: Record<string, JsonValue | undefined> = { ...acc.wireArgs };
+  for (const [posIdx, value] of positional.entries()) {
+    const posKey = cmdSpec.positionalKeys[posIdx];
+    if (posKey !== undefined && wireArgs[posKey] === undefined) wireArgs[posKey] = value;
+  }
   return {
     passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
     permitToken: acc.permitToken,
     headers: acc.headers,
     verb: cmdSpec.verb,
     positional,
-    options: toVerbCommandOptions(acc.options),
+    wireArgs,
+    syncFlags: acc.syncFlags,
   };
 }
@@ -174,30 +108,47 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
   return acc;
 }
 
+function applyAxisFlag(name: string, val: string, syncFlags: AxisFlags): AxisFlags {
+  if (name === "--format" && (val === "compact" || val === "json" || val === "human")) return { ...syncFlags, format: val };
+  if (name === "--since") return { ...syncFlags, since: val };
+  if (name === "--have") return { ...syncFlags, have: val };
+  if (name === "--repair") return { ...syncFlags, repair: val };
+  if (name === "--fields") return { ...syncFlags, fields: val.split(",").filter((s) => s.length > 0) };
+  if (name === "--budget") return { ...syncFlags, budget: Number.isFinite(Number(val)) ? Number(val) : undefined };
+  if (name === "--after") return { ...syncFlags, after: val };
+  if (name === "--if-state") return { ...syncFlags, ifState: val };
+  return syncFlags;
+}
+
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findFlagSpec(verb, name);
   if (spec === undefined) {
     if (AXIS_FLAGS.includes(name)) {
-      return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
+      return {
+        ...acc,
+        passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name],
+        syncFlags: applyAxisFlag(name, val, acc.syncFlags),
+      };
     }
     throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
   }
-  const optVal = optionValue(spec, val);
-  const nextOptions = spec.scaffoldKind !== undefined ? { ...acc.options, toKind: spec.scaffoldKind } : { ...acc.options, [spec.optionKey]: optVal };
+  const wireVal = wireOptionValue(spec, val);
+  const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
   const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
   const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
   const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
   const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
-  return { passthrough: nextPass, positional: acc.positional, options: nextOptions, headers: nextHeaders, permitToken: nextPermit };
+  return { passthrough: nextPass, positional: acc.positional, wireArgs: nextWire, syncFlags: acc.syncFlags, headers: nextHeaders, permitToken: nextPermit };
 }
 
-function optionValue(spec: CliFlagSpec, val: string): string | boolean | readonly string[] | number {
-  if (spec.kind === "string_list") return val.split(",").filter((entry) => entry.length > 0);
+function wireOptionValue(spec: CliFlagSpec, val: string): JsonValue {
+  if (spec.enumValues !== undefined && !spec.enumValues.includes(val)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${val}`);
+  }
   if (spec.kind === "boolean") return val !== "false";
   if (spec.kind === "number") {
     const parsed = Number(val);
     if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
     return parsed;
   }
   return val;
 }
 
 function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly string[], flags: readonly string[]): readonly string[] {
   if (positional.length > cmdSpec.positionalKeys.length) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
   }
   const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
   return [...commandArgs, ...flags];
 }
 
-export function parseVerbCommandCore(argv: readonly string[]): ParsedCommand {
-  const extracted = extractCapcliShellArgsCore(argv);
-  return { verb: extracted.verb, positional: extracted.positional, options: extracted.options };
-}
-
 function resolveCommandSpec(first: string | undefined): CliCommandSpec {
   const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
   return found;
 }
```

#### `packages/cli/src/dyffr.core.ts`
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,11 +1,12 @@
 import {
   type CapcliVerb,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
   type Principal,
   type RuntimeEnv,
+  type ScaffoldTargetKind,
   type Taint,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type {
   AxisFlags,
@@ -20,10 +21,10 @@ import { isJsonObject } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
 import type { CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";
 
-const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
-const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
-const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
-const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };
+const parseEnv = (v: string | undefined): RuntimeEnv | undefined => (v === "dev" || v === "sim" || v === "prod" ? v : undefined);
+const parsePrincipal = (v: string | undefined): Principal | undefined => (v === "human" || v === "agent" || v === "service" ? v : undefined);
+const parseTaint = (v: string | undefined): Taint | undefined => (v === "clean" || v === "untrusted" ? v : undefined);
+const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => (v === "ok" || v === "fail" ? v : undefined);
 
 export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
 
@@ -66,10 +67,20 @@ function hdrOrArgBool(h: Readonly<Record<string, string>>, hKey: string, a: Read
   return boolOpt(a[aKey]) === true;
 }
 
+function parseScaffoldKind(a: Readonly<Record<string, JsonValue | undefined>>): ScaffoldTargetKind | undefined {
+  if (boolOpt(a["to_cell"])) return "cell";
+  if (boolOpt(a["to_scenario"])) return "scenario";
+  if (boolOpt(a["to_fixture"])) return "fixture";
+  if (boolOpt(a["to_mock"])) return "mock";
+  return undefined;
+}
+
 function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOptions {
   const a = input.args;
   const h = input.headers ?? {};
   return {
-    env: ENVS[hdrOrArgStr(h, "x-capcli-env", a, "env") ?? ""],
+    env: parseEnv(hdrOrArgStr(h, "x-capcli-env", a, "env")),
+    permit: strOpt(a["permit"]),
     ifState: input.sync.ifState,
     scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
     intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
@@ -80,6 +91,7 @@ function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOpti
     noColor: hdrOrArgBool(h, "x-capcli-no_color", a, "no_color"),
     dryRun: hdrOrArgBool(h, "x-capcli-dry_run", a, "dry_run"),
     confirm: hdrOrArgBool(h, "x-capcli-confirm", a, "confirm"),
+    help: boolOpt(a["help"]),
   };
 }
 
@@ -100,6 +112,18 @@ function buildQueryAndVerifyOptions(a: Readonly<Record<string, JsonValue | undef
   };
 }
 
+function buildLifecycleExtraOptions(a: Readonly<Record<string, JsonValue | undefined>>): VerbCommandOptions {
+  return {
+    seed: boolOpt(a["seed"]),
+    mirror: strOpt(a["mirror"]),
+    refreshSurface: boolOpt(a["refresh_surface"]),
+    fromCorr: strOpt(a["from_corr"]),
+    toKind: parseScaffoldKind(a),
+    openapi: strOpt(a["openapi"]),
+    ops: listOpt(a["ops"]),
+    fetchRemote: boolOpt(a["fetch"]),
+    inferFromProbe: strOpt(a["infer_from_probe"]),
+    recovery: boolOpt(a["recovery"]),
+    webhookAddr: strOpt(a["webhook_addr"]),
+    rpcAddr: strOpt(a["rpc_addr"]),
+  };
+}
+
 function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
   const a = input.args;
   return {
     ...buildUniversalOptions(input),
     ...buildQueryAndVerifyOptions(a),
+    ...buildLifecycleExtraOptions(a),
     stageOnly: boolOpt(a["stage"]),
     approveId: strOpt(a["approve"]),
     rejectId: strOpt(a["reject"]),
@@ -107,33 +131,37 @@ function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOpti
     dedupKey: strOpt(a["dedup_key"]),
     wait: boolOpt(a["wait"]),
     replayDlq: strOpt(a["replay_dlq"]),
     target: strOpt(a["target"]),
-    principal: PRINCIPALS[strOpt(a["principal"]) ?? ""],
-    taint: TAINTS[strOpt(a["taint"]) ?? ""],
+    principal: parsePrincipal(strOpt(a["principal"])),
+    taint: parseTaint(strOpt(a["taint"])),
     rights: listOpt(a["rights"]),
-    turnBudget: numOpt(a["turn_budget"]) ?? (input.command === "permit" ? input.sync.budget : undefined),
+    turnBudget: numOpt(a["turn_budget"]),
     webhookResource: strOpt(a["webhook_resource"]),
     note: strOpt(a["note"]),
     mime: strOpt(a["mime"]),
     dropPoison: boolOpt(a["drop_poison"]),
-    resolution: RESOLUTIONS[strOpt(a["resolution"]) ?? ""],
+    resolution: parseResolution(strOpt(a["resolution"])),
     payloadJson: strOpt(a["payload_json"]),
   };
 }
 
 function firstStr(a: Readonly<Record<string, JsonValue | undefined>>, keys: readonly string[]): string {
   for (const key of keys) {
     const v = strOpt(a[key]);
     if (v !== undefined) return v;
   }
   return "";
 }
 
+export function extractFenceTargetKeyCore(target: string): string {
+  const dot = target.indexOf(".");
+  const cellPart = dot === -1 ? target : target.slice(0, dot);
+  const colon = cellPart.indexOf(":");
+  return colon === -1 ? target : cellPart.slice(colon + 1);
+}
+
 export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
   const a = input.args;
   const p0 = firstStr(a, ["sub", "view", "target"]);
-  const p1 = firstStr(a, strOpt(a["sub"]) !== undefined ? ["payload", "params", "arg", "target"] : ["payload", "params", "arg"]);
-  let positional: readonly string[] = [];
-  if (p1.length > 0) positional = [p0, p1];
-  else if (p0.length > 0) positional = [p0];
+  const p1 = firstStr(a, ["payload", "params", "arg"]);
+  const p2 = strOpt(a["name"]) ?? "";
+  const positional: string[] = [];
+  if (p0.length > 0) positional.push(p0);
+  if (p1.length > 0) positional.push(p1);
+  if (p2.length > 0) positional.push(p2);
   return { verb, positional, options: buildOptionsFromInput(input) };
 }
```

#### `packages/cli/src/dyffr.wire.ts`
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,22 +1,22 @@
 import {
-  type CapcliVerb,
   CLI_COMMAND_SPECS,
+  type CapcliTransportVerb,
   FROZEN_LIMITS,
   type JcsObject,
   type RegistryViewEntry,
   UnimplementedError,
   createCapcliError,
-} from "@capcli/contracts";
-import { authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
+} from "@capcli/protocol";
+import { assertEnvMatch, authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
+import { parseRegistryJson } from "@capcli/governance";
 import { parseJcs } from "@capcli/sdk";
 import type { JsonObject, TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { getDefaultViewEntryCore, isDefaultViewIdCore, resolveInspectTargetCore } from "./default-views.core";
 import {
   TRANSPORT_CAPABILITIES,
   assertJcsObjectCore,
   buildParsedCommandFromTransportCore,
   buildQueryParamsCore,
   buildSyncViewOptionsCore,
   buildTransportOkResultCore,
+  extractFenceTargetKeyCore,
   mapTransportFailureCore,
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
-import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
+import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
 import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
-import type { SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
+import type { ParsedCommand, SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
 
@@ -34,15 +34,18 @@ async function invokeTransport(
   input: TransportInvocationInput,
 ): Promise<TransportInvocationResult> {
   try {
-    const res = await runCommand(deps, dispatchVerb, input);
-    const pickPath = input.headers?.["x-capcli-pick"];
-    const outFile = input.headers?.["x-capcli-out"];
-    const picked = pickPath !== undefined ? { ...res, data: { picked: pickJsonFieldCore(res.data, pickPath) } } : res;
-    const rendered =
-      input.headers?.["x-capcli-quiet"] === "true" ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
+    const { result, opts } = await runCommand(deps, dispatchVerb, input);
+    const picked = opts.pick !== undefined ? { ...result, data: { picked: pickJsonFieldCore(result.data, opts.pick) } } : result;
+    const rendered = opts.quiet ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
+    const outFile = opts.out;
     if (outFile !== undefined && outFile.length > 0) {
       writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
+    } else if (input.sync.format === "json") {
+      assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
+    } else if (picked.verb === "query" || picked.verb === "inspect") {
+      assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
     }
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
     return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
   }
 }
@@ -51,57 +54,67 @@ function resolveRegisteredViewEntry(registryJson: string | null, viewId: string)
   return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
 }
 
-function extractPermitToken(deps: CapcliTransportDeps, input: TransportInvocationInput): string | undefined {
-  return input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
+function runInspectResource(deps: CapcliTransportDeps, resourceTarget: string): VerbResult {
+  const resourceId = resourceTarget.slice(9);
+  const { bundle } = readActiveBundle(deps.store);
+  const spec = bundle !== null ? parseRegistryJson(bundle.registry_json).resources[resourceId] : undefined;
+  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resourceId}`);
+  return {
+    verb: "inspect",
+    stateModified: false,
+    data: { id: spec.id, operations: Object.keys(spec.operations), webhook: spec.webhook !== undefined },
+    nextCommand: "capcli status",
+  };
 }
 
-function isViewReadVerb(verb: CapcliVerb, targetArg: string): verb is "query" | "inspect" {
-  return verb === "query" || (verb === "inspect" && !targetArg.startsWith("resource:"));
-}
-
-async function runCommand(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher, input: TransportInvocationInput): Promise<VerbResult> {
-  const cmdSpec = CLI_COMMAND_SPECS.find((c) => c.kind !== "lifecycle" && c.verb !== "mcp" && c.verb === input.command);
+async function runCommand(
+  deps: CapcliTransportDeps,
+  dispatchVerb: VerbDispatcher,
+  input: TransportInvocationInput,
+): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"] }> {
+  const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
   if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
-  const verb = cmdSpec.verb;
-  if (input.args["help"] === true) {
-    return { verb, stateModified: false, data: { command: verb, description: cmdSpec.description }, nextCommand: `capcli ${verb}` };
+  const parsed = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
+  if (parsed.options.help) {
+    return {
+      result: { verb: cmdSpec.verb, stateModified: false, data: { command: cmdSpec.verb, description: cmdSpec.description }, nextCommand: `capcli ${cmdSpec.verb}` },
+      opts: parsed.options,
+    };
   }
-  const authToken = extractPermitToken(deps, input);
+  if (parsed.options.env !== undefined) assertEnvMatch(deps.store, parsed.options.env);
+  const authToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
   const effectiveTty = resolveEffectiveTtyCore(deps.isTty, auth.principal, readEnvMapAdapter());
   const ctx: SurfaceContext = {
     workspaceDir: deps.workspaceDir,
     stateDir: deps.stateDir,
     storePath: deps.store.dbPath,
     outputFormat: input.sync.format ?? "compact",
     isTty: effectiveTty,
     endpoint: deps.endpoint,
     permitToken: authToken,
     peerUid: deps.peerUid,
     hostUid: deps.hostUid,
     preAuth: auth,
   };
-  const parsed = buildParsedCommandFromTransportCore(verb, input);
   const targetArg = parsed.positional[0] ?? "overview";
-  if (isViewReadVerb(verb, targetArg)) {
-    const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
+  if (cmdSpec.verb === "inspect" && targetArg.startsWith("resource:")) {
+    return { result: { ...runInspectResource(deps, targetArg), isTtyRender: effectiveTty }, opts: parsed.options };
+  }
+  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
+    const resolved = cmdSpec.verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
     const viewId = resolved.viewId;
     if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
+    const readScope = parsed.options.scopeKey ?? auth.scope_key;
     return {
-      ...(await runQueryCycle(deps, input, verb, viewId, resolved.params, auth.principal, auth.scope_key)),
-      isTtyRender: effectiveTty,
+      result: { ...(await runQueryCycle(deps, input, cmdSpec.verb, viewId, resolved.params, auth.principal, readScope)), isTtyRender: effectiveTty },
+      opts: parsed.options,
     };
   }
-  const scopeOverride = verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
-  const effectiveParsed = scopeOverride === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: scopeOverride } };
+  const preFlight = cmdSpec.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
+  const effectiveParsed =
+    preFlight === undefined
+      ? parsed
+      : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey, expectedEpoch: parsed.options.expectedEpoch ?? preFlight.expectedEpoch } };
   const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
-  return { ...result, isTtyRender: effectiveTty };
+  return { result: { ...result, isTtyRender: effectiveTty }, opts: parsed.options };
 }
 
 async function runQueryCycle(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
-  verb: "query" | "inspect",
+  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
   viewId: string,
   inspectParams: JcsObject,
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
   const rawParams = input.args["params"];
   const explicitParams: JsonObject = typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
   const params: JsonObject = { ...inspectParams, ...explicitParams };
   const syncDb = openSyncCacheDb(deps.syncDb);
   try {
     const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
     const cycle = await runSyncReadCycle(
       {
         store: deps.store,
         stateDir: deps.stateDir,
         workspaceDir: deps.workspaceDir,
         viewId,
         params,
-        scopeKey: input.headers?.["x-capcli-scope"] ?? scopeKey,
+        scopeKey,
         principal,
         crypto,
         syncDb,
@@ -152,12 +165,16 @@ async function runQueryCycle(
   }
 }
 
-function checkEmitPreFlight(deps: CapcliTransportDeps, input: TransportInvocationInput, scopeKey: string): string {
+function checkEmitPreFlight(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  scopeKey: string,
+): { readonly scopeKey: string; readonly expectedEpoch: number } {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
-  checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, target, metaView.requiredFields, String(meta.write_seq));
-  return scopeKey;
+  const targetKey = extractFenceTargetKeyCore(target);
+  const expectedEpoch = checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, targetKey, metaView.requiredFields, String(meta.write_seq));
+  return { scopeKey, expectedEpoch };
 }
```

#### `packages/cli/src/views.wire.ts`
```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,28 +1,19 @@
 import {
   type AuthenticatedPermit,
-  type CapcliVerb,
   type EngineStoreHandle,
   type JcsObject,
   type RegistryViewEntry,
   createCapcliError,
-} from "@capcli/contracts";
-import {
-  assertEnvMatch,
-  authenticatePermit,
-  authorizeRight,
-  executeViewQuery,
-  listPendingApplies,
-  readActiveBundle,
-} from "@capcli/engine";
-import { parseJcs } from "@capcli/sdk";
-import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore, resolveInspectTargetCore } from "./default-views.core";
-import { assertJcsObjectCore } from "./dyffr.core";
+} from "@capcli/protocol";
+import { authenticatePermit, executeViewQuery, readActiveBundle } from "@capcli/engine";
+import { listPendingApplies } from "@capcli/governance";
+import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
 import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertSafeViewIdCore, extractRegistryViewEntryCore, resolveViewVolatileColsCore } from "./sync-cache.core";
+import { assertSafeViewIdCore, resolveViewVolatileColsCore } from "./sync-cache.core";
 
 export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
   if (ctx.preAuth !== undefined && opts.permit === undefined) return ctx.preAuth;
@@ -78,7 +69,6 @@ function statusAttentionTelemetry(store: EngineStoreHandle, ctx: SurfaceContext,
 
 export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): VerbResult {
   if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
-  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
   const auth = resolveRequestPermit(store, ctx, opts);
   const { meta } = readActiveBundle(store);
   const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
@@ -101,31 +91,3 @@ export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opt
   assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenCore(JSON.stringify(view)));
   return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
 }
-
-export function runViewVerb(...) { ... }
```

#### `packages/cli/src/actions.wire.ts`
```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -4,10 +4,9 @@ import {
   type RegistryJson,
   type SchemaNode,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import {
   admitSignal,
-  assertEnvMatch,
   putBlob,
   readActiveBundle,
   replayDlqSignal,
@@ -70,7 +69,6 @@ export async function runEmitVerb(
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
-  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
   if (opts.replayDlq !== undefined) return runReplayDlq(store, opts);
   const auth = resolveRequestPermit(store, ctx, opts);
   assertAgentIntent(auth, opts);
```

#### `packages/cli/src/permit-data.wire.ts`
```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -7,7 +7,7 @@ import {
   UnimplementedError,
   type VaultRef,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
```

#### `packages/cli/src/surface-verify.wire.ts`
```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -4,9 +4,10 @@ import {
   FROZEN_LIMITS,
   type RegistryJson,
   type VerifyReport,
+  type SourceArchive,
   createCapcliError,
   createDiagnostic,
-} from "@capcli/contracts";
-import { assertEnvMatch, readActiveBundle } from "@capcli/engine";
+} from "@capcli/protocol";
+import { readActiveBundle } from "@capcli/engine";
 import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
@@ -26,15 +27,18 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
   return checkSkillDriftCore(onDisk, expected);
 }
 
-export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
-  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
-  const archive = collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
+export async function runVerifyVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+  remoteArchive?: SourceArchive,
+): Promise<VerbResult> {
+  const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
   const report = await verifySystemArchive(store, archive, {
     fast: opts.fast,
     contractsOnly: opts.contractsOnly,
     inferRights: opts.inferRights,
     sliceCell: opts.sliceCell,
-    noSurface: opts.noSurface,
     worktreeDir: `${ctx.workspaceDir}/.capcli/worktree`,
     bundlesDir: `${ctx.stateDir}/public/bundles`,
   });
@@ -61,19 +65,25 @@ export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContex
   };
 }
 
-async function resolvePendingApplyVerb(store: EngineStoreHandle, opts: VerbCommandOptions, bundlesDir: string, snapshotDir: string): Promise<VerbResult | undefined> {
+async function resolvePendingApplyVerb(
+  store: EngineStoreHandle,
+  opts: VerbCommandOptions,
+  principal: "human" | "agent" | "service",
+  bundlesDir: string,
+  snapshotDir: string,
+): Promise<VerbResult | undefined> {
   if (opts.approveId !== undefined) {
     return {
       verb: "apply",
       stateModified: true,
-      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", bundlesDir, snapshotDir)).outcome },
+      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", principal, bundlesDir, snapshotDir)).outcome },
       nextCommand: "capcli status",
     };
   }
   if (opts.rejectId !== undefined) {
     return {
       verb: "apply",
       stateModified: false,
-      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", bundlesDir, snapshotDir)).outcome },
+      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", principal, bundlesDir, snapshotDir)).outcome },
       nextCommand: "capcli status",
     };
   }
@@ -88,13 +98,12 @@ function resolveTargetBundleSha(target: string, bundlesDir: string): string {
 }
 
 export async function runApplyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions, target = ""): Promise<VerbResult> {
-  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
+  const auth = resolveRequestPermit(store, ctx, opts);
   const bundlesDir = `${ctx.stateDir}/public/bundles`;
   const snapshotDir = `${ctx.stateDir}/private/snapshots`;
-  const pending = await resolvePendingApplyVerb(store, opts, bundlesDir, snapshotDir);
+  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, bundlesDir, snapshotDir);
   if (pending !== undefined) return pending;
   const bundleSha = resolveTargetBundleSha(target, bundlesDir);
-  const auth = resolveRequestPermit(store, ctx, opts);
   const stagedBundle = loadStagedBundle(bundlesDir, bundleSha);
   const { bundle: activeBundle } = readActiveBundle(store);
   const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
```

#### `packages/cli/src/archive.wire.ts`
```diff
--- a/packages/cli/src/archive.wire.ts
+++ b/packages/cli/src/archive.wire.ts
@@ -1,6 +1,6 @@
-import type { JcsValue, SourceArchive } from "@capcli/contracts";
+import type { JcsValue, SourceArchive } from "@capcli/protocol";
 import { parseJcs } from "@capcli/sdk";
-import { normalizeWorktreeArchiveCore, parseClientPayloadInputCore, validateBundleExportFilesCore } from "./archive.core";
+import { normalizeWorktreeArchiveCore, validateBundleExportFilesCore } from "./archive.core";
 import {
   readPayloadFileSafeAdapter,
   readWorktreeBlobSafeAdapter,
@@ -24,7 +24,7 @@ function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (byte
 export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
   const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
   const parsed = parseJcs(text);
-  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parseClientPayloadInputCore(text);
+  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parsed;
 }
```

#### `packages/cli/src/init.wire.ts`
```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError, createCapcliError } from "@capcli/contracts";
+import { UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore } from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
 import { resolveStateDirCore } from "./dyffr.core";
@@ -68,14 +68,14 @@ async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOp
   }
 }
 
-function initScaffoldKind(positional: readonly string[]): "cell" | "view" | "scenario" {
-  return positional[1] === "view" || positional[1] === "scenario" ? positional[1] : "cell";
+function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
+  if (positional[1] === "view" || positional[1] === "scenario") return positional[1];
+  return opts.toKind === "scenario" ? "scenario" : "cell";
 }
 
 export async function runInitVerb(
   workspaceDir: string,
   options: VerbCommandOptions,
   positional: readonly string[] = [],
 ): Promise<VerbResult> {
   if (positional[0] === "scaffold" && options.fromCorr === undefined) {
-    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional), positional[2] ?? "draft");
+    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), positional[2] ?? "draft");
   }
   if (options.openapi !== undefined)
     return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
@@ -83,12 +83,13 @@ export async function runInitVerb(
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
   if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell);
   if (options.refreshSurface) {
-    writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
+    const tsconfig = renderWorktreeTsconfigCore(true);
+    writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
     writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
     return {
       verb: "init",
       stateModified: true,
-      data: { tsconfig: renderWorktreeTsconfigCore(true), slice: null },
+      data: { tsconfig, slice: null },
       nextCommand: "capcli status",
     };
   }
```

#### `packages/cli/src/daemon.wire.ts`
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -1,4 +1,5 @@
 import {
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type JcsObject,
@@ -7,16 +8,17 @@ import {
   type SchemaNode,
   UnimplementedError,
   createCapcliError,
-} from "@capcli/contracts";
+} from "@capcli/protocol";
 import {
-  assertEnvMatch,
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
+  openEngineStore,
   readActiveBundle,
+  readInstanceConfig,
+  readRuntimeMeta,
   reclaimExpiredLeases,
   runDispatchTick,
   runIoOutboxTick,
   runLifecycleSweep,
   refreshMirrorHeartbeat,
   startWebhookServer,
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
 import { startDispatchIntervalAdapter } from "./stdio.adapter";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
 
-function loadActiveWebhooks(
+function loadDaemonRuntime(
   store: EngineStoreHandle,
   bundlesDir: string,
 ): {
+  readonly journalArchiveDir: string | null;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
   readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
 } {
+  const config = readInstanceConfig(store);
+  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${bundlesDir.replace(/\/public\/bundles$/, "")}/private/archive` : null;
   const { meta, bundle } = readActiveBundle(store);
-  if (meta.active_bundle_sha === null || bundle === null) return { resources: {}, webhooks: [] };
+  if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
   hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
   const registry = parseRegistryJson(bundle.registry_json);
   const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
   for (const res of Object.values(registry.resources)) {
     if (res.webhook === undefined) continue;
     const [cellId, msgName] = res.webhook.target.split(".");
     const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
     if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
   }
-  return { resources: registry.resources, webhooks };
+  return { journalArchiveDir, resources: registry.resources, webhooks };
 }
 
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
   onTransport?: (input: TransportInvocationInput) => Promise<TransportInvocationResult>,
   onControl?: (
     verb: string,
     payload: JcsObject,
     permitToken: string | undefined,
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
-  assertEnvMatch(store, opts.env);
   if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
   if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
-  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
+  const bundlesDir = `${opts.stateDir}/public/bundles`;
+  const dbPath = store.dbPath;
+  const initialMeta = readRuntimeMeta(store);
   let mirrorHead: MirrorHead | undefined;
-  const rpc = await startDaemonRpcListener(`${opts.stateDir}/public/capcli.sock`, onTransport, onControl);
-  const { resources, webhooks } = loadActiveWebhooks(store, `${opts.stateDir}/public/bundles`);
-  const webhook = await startWebhookServer(store, opts.webhookAddr, webhooks);
-  const { meta } = readActiveBundle(store);
+  let activeStore = store;
   if (opts.mirrorUri !== undefined) {
-    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, meta.instance_id);
+    store.close();
+    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, initialMeta.instance_id);
+    activeStore = openEngineStore(dbPath);
   }
-  reclaimExpiredLeases(store);
-  const bundlesDir = `${opts.stateDir}/public/bundles`;
-  await runDispatchTick(store, bundlesDir);
-  await runIoOutboxTick(store, resources);
+  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
+  const rpc = await startDaemonRpcListener(rpcEndpoint, onTransport, onControl);
+  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, bundlesDir);
+  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+  reclaimExpiredLeases(activeStore);
+  const activeMirror = (): { readonly config: { readonly uri: string }; readonly head: MirrorHead } | undefined =>
+    opts.mirrorUri !== undefined && mirrorHead !== undefined ? { config: { uri: opts.mirrorUri }, head: mirrorHead } : undefined;
+  await runDispatchTick(activeStore, bundlesDir);
+  await runIoOutboxTick(activeStore, resources, activeMirror());
   let lastHeartbeat = 0;
   let lastSweep = 0;
   let lastFailure: CaughtFailure | undefined;
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
-      await runDispatchTick(store, bundlesDir, now);
-      await runIoOutboxTick(store, resources);
+      await runDispatchTick(activeStore, bundlesDir, now);
+      await runIoOutboxTick(activeStore, resources, activeMirror(), now);
       if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
-        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead);
+        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead, now);
         lastHeartbeat = now;
       }
       if (now - lastSweep >= 60_000) {
-        runLifecycleSweep(store, now, null);
+        runLifecycleSweep(activeStore, now, journalArchiveDir);
         lastSweep = now;
       }
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err) => {
       lastFailure = err;
     },
   );
   let resolveStopped: (() => void) | undefined;
   const stoppedPromise = new Promise<void>((resolve) => {
     resolveStopped = resolve;
   });
   let stopped = false;
   return {
-    rpcEndpoint: rpc.endpoint || rpcEndpoint,
+    rpcEndpoint: rpc.endpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       try {
         if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
-          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
+          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorHead);
         }
         await rpc.stop();
         await webhook.stop();
+        if (activeStore !== store) activeStore.close();
       } finally {
         resolveStopped?.();
       }
```

#### `packages/cli/src/rpc.adapter.ts`
```diff
--- a/packages/cli/src/rpc.adapter.ts
+++ b/packages/cli/src/rpc.adapter.ts
@@ -1,33 +1,22 @@
 import { chmodSync, existsSync, unlinkSync } from "node:fs";
-import { type Socket, connect, createServer } from "node:net";
-import { FROZEN_LIMITS, createCapcliError } from "@capcli/contracts";
+import { FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
 
-export function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
+export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
-  if (!existsSync(rawPath)) return Promise.resolve(false);
-  return new Promise((resolve) => {
-    const socket = connect(rawPath);
-    socket.setTimeout(500, () => {
-      socket.destroy();
-      resolve(false);
+  if (!existsSync(rawPath)) return false;
+  try {
+    const socket = await Bun.connect({
+      unix: rawPath,
+      socket: {
+        data: () => undefined,
+        error: () => undefined,
+      },
     });
-    socket.once("connect", () => {
-      socket.end();
-      resolve(true);
-    });
-    socket.once("error", () => resolve(false));
-  });
+    socket.end();
+    return true;
+  } catch {
+    return false;
+  }
 }
 
 function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
   const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
   const out = new Uint8Array(total);
   let offset = 0;
   for (const c of chunks) {
     out.set(c, offset);
     offset += c.byteLength;
   }
   return out;
 }
 
 async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
   const res = await fetch(endpoint, {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: lineJson,
     signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
   });
   if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
   return (await res.text()).trim();
 }
 
 export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
   if (endpoint.startsWith("https://") || endpoint.startsWith("http://")) return invokeHttpRpc(endpoint, lineJson);
   const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
   return new Promise((resolve, reject) => {
-    const socket = connect(socketPath);
-    socket.setTimeout(FROZEN_LIMITS.RPC_TIMEOUT_MS, () => {
-      socket.destroy();
-      reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
-    });
     const chunks: Uint8Array[] = [];
     let total = 0;
     let settled = false;
-    socket.on("data", (chunk: Uint8Array) => {
-      total += chunk.byteLength;
-      if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
-        settled = true;
-        socket.destroy();
-        reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
-        return;
-      }
-      chunks.push(chunk);
-      if (chunk.indexOf(0x0a) !== -1 && !settled) {
-        settled = true;
-        socket.end();
-        resolve(new TextDecoder().decode(concatBytes(chunks)).trim());
-      }
-    });
-    socket.on("error", (err: Error) => reject(createCapcliError("E_IO_UPSTREAM", err.message)));
-    socket.on("close", () => {
-      if (settled) return;
-      const text = new TextDecoder().decode(concatBytes(chunks)).trim();
-      if (text.length === 0) {
-        reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
-        return;
-      }
-      resolve(text);
-    });
-    socket.on("connect", () => socket.write(`${lineJson}\n`));
+    let timer: ReturnType<typeof setTimeout> | undefined;
+    void Bun.connect({
+      unix: socketPath,
+      socket: {
+        open(sock) {
+          timer = setTimeout(() => {
+            if (!settled) {
+              settled = true;
+              sock.terminate();
+              reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
+            }
+          }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
+          sock.write(`${lineJson}\n`);
+        },
+        data(sock, chunk) {
+          total += chunk.byteLength;
+          if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
+            settled = true;
+            if (timer !== undefined) clearTimeout(timer);
+            sock.terminate();
+            reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
+            return;
+          }
+          chunks.push(new Uint8Array(chunk));
+          if (chunk.indexOf(0x0a) !== -1 && !settled) {
+            settled = true;
+            if (timer !== undefined) clearTimeout(timer);
+            sock.end();
+            resolve(new TextDecoder().decode(concatBytes(chunks)).trim());
+          }
+        },
+        error(_sock, err) {
+          if (timer !== undefined) clearTimeout(timer);
+          if (!settled) {
+            settled = true;
+            reject(createCapcliError("E_IO_UPSTREAM", err.message));
+          }
+        },
+        close() {
+          if (timer !== undefined) clearTimeout(timer);
+          if (settled) return;
+          settled = true;
+          const text = new TextDecoder().decode(concatBytes(chunks)).trim();
+          if (text.length === 0) reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
+          else resolve(text);
+        },
+      },
+    }).catch((err: unknown) => {
+      if (!settled) {
+        settled = true;
+        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
+      }
+    });
   });
 }
 
-function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
-  return new Promise((resolve) => {
-    server.close(() => resolve());
-  });
-}
-
 function drainSocketLines(
-  socket: Socket,
+  socket: { readonly write: (data: string) => number; readonly terminate: () => void },
   buffer: Uint8Array,
   queue: { current: Promise<void> },
   onLine: (line: string) => Promise<string>,
 ): Uint8Array {
   let rem = buffer;
   let nl = rem.indexOf(0x0a);
   while (nl !== -1) {
     const line = new TextDecoder().decode(rem.subarray(0, nl));
     rem = rem.subarray(nl + 1);
     void (queue.current = queue.current
       .then(() => onLine(line))
-      .then((reply) => {
-        if (!socket.destroyed) socket.write(`${reply}\n`);
-      })
-      .catch(() => {
-        if (!socket.destroyed) socket.destroy();
-      }));
+      .then((reply) => socket.write(`${reply}\n`))
+      .catch(() => socket.terminate()));
     nl = rem.indexOf(0x0a);
   }
   return rem;
 }
 
-export function startRpcSocketServerAdapter(socketPath: string, onLine: (line: string) => Promise<string>): Promise<RpcServerHandle> {
+export async function startRpcSocketServerAdapter(socketPath: string, onLine: (line: string) => Promise<string>): Promise<RpcServerHandle> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
   if (existsSync(rawPath)) unlinkSync(rawPath);
-  return new Promise((resolve) => {
-    const server = createServer((socket: Socket) => {
-      let buffer: Uint8Array = new Uint8Array();
-      const queue = { current: Promise.resolve() };
-      socket.on("data", (chunk: Uint8Array) => {
-        if (buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
-          socket.destroy();
+  const stateMap = new WeakMap<object, { buffer: Uint8Array; readonly queue: { current: Promise<void> } }>();
+  const listener = Bun.listen({
+    unix: rawPath,
+    socket: {
+      open(sock) {
+        stateMap.set(sock, { buffer: new Uint8Array(), queue: { current: Promise.resolve() } });
+      },
+      data(sock, chunk) {
+        const st = stateMap.get(sock);
+        if (st === undefined) return;
+        if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
+          sock.terminate();
           return;
         }
-        buffer = drainSocketLines(socket, concatBytes([buffer, chunk]), queue, onLine);
-      });
-    });
-    server.listen(rawPath, () => {
-      chmodSync(rawPath, 0o666);
-      resolve({ endpoint: rawPath, stop: () => closeServer(server) });
-    });
+        st.buffer = drainSocketLines(sock, concatBytes([st.buffer, new Uint8Array(chunk)]), st.queue, onLine);
+      },
+      close(sock) {
+        stateMap.delete(sock);
+      },
+    },
   });
+  chmodSync(rawPath, 0o666);
+  return { endpoint: rawPath, stop: () => Promise.resolve(listener.stop(true)) };
 }
```

#### `packages/cli/src/rpc.wire.ts`
```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,4 +1,4 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/contracts";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import { isJcsObject } from "@capcli/sdk";
 import type {
@@ -11,6 +11,7 @@ import type {
   TransportInvocationOutcome,
   TransportInvocationResult,
 } from "@dyffr/contracts";
+import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
@@ -102,16 +103,26 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
+      const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
+      const archive = input.command === "verify" ? collectWorktreeArchive(".", sliceVal) : undefined;
+      const args =
+        input.command === "emit" && typeof input.args["payload"] === "string" && input.args["payload"].startsWith("@")
+          ? { ...input.args, payload: canonicalizeJcs(resolveClientPayloadInput(input.args["payload"], ".")) }
+          : input.args;
       const line = JSON.stringify({
         kind: "transport",
+        ...(archive !== undefined ? { archive } : {}),
         input: {
           command: input.command,
-          args: input.args,
+          args,
           headers: input.headers ?? {},
           sync: input.sync,
           traceId: input.traceId,
           authHeader: input.authHeader ?? permitToken ?? null,
         },
       });
       return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
     },
   };
 }
```

#### `packages/cli/src/verbs.wire.ts`
```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -1,12 +1,12 @@
 import {
-  type CapcliVerb,
+  type CapcliLifecycleVerb,
+  type CapcliTransportVerb,
   DATA_SUBCOMMANDS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   PERMIT_SUBCOMMANDS,
-  UnimplementedError,
   createCapcliError,
-} from "@capcli/contracts";
-import { openEngineStore } from "@capcli/engine";
+} from "@capcli/protocol";
+import { assertEnvMatch, openEngineStore } from "@capcli/engine";
 import { runEmitVerb } from "./actions.wire";
 import { runDownDaemon, runUpDaemon } from "./daemon.wire";
 import { buildSyncDbConfigCore } from "./dyffr.core";
@@ -18,7 +18,7 @@ import { invokeRpcControlVerb } from "./rpc.wire";
 import { registerShutdownHookAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { runStatusVerb, runViewVerb } from "./views.wire";
+import { runStatusVerb } from "./views.wire";
 
 async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
   const app = createCapcliTransportApp(
@@ -36,7 +36,7 @@ async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: V
     },
     dispatchVerb,
   );
-  const daemonHandle: { current?: { stop: () => Promise<void>; waitUntilStopped: () => Promise<void> } } = {};
+  let stopActive: (() => Promise<void>) | undefined;
   const d = await runUpDaemon(
     store,
     {
@@ -49,14 +49,14 @@ async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: V
     },
     app.invoke,
     async (verb) => {
-      if (verb !== "down" || daemonHandle.current === undefined) {
+      if (verb !== "down" || stopActive === undefined) {
         throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
       }
-      const downRes = await runDownDaemon({ rpcEndpoint: d.rpcEndpoint, webhookAddr: d.webhookAddr, ...daemonHandle.current });
+      await stopActive();
       return { state_modified: false, data: { stopped: true } };
     },
   );
-  daemonHandle.current = d;
+  stopActive = d.stop;
   const detach = registerShutdownHookAdapter(() => d.stop());
   const ready: VerbResult = { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
   writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
@@ -72,26 +72,21 @@ function localVerbRoutes(
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
   positional: readonly string[],
-): Readonly<Record<CapcliVerb, () => Promise<VerbResult> | VerbResult>> {
+): Readonly<Record<CapcliLifecycleVerb | CapcliTransportVerb, () => Promise<VerbResult> | VerbResult>> {
   const target = positional[0] ?? "";
   const arg2 = positional[1] ?? "";
   const emitPayload = positional[1] ?? "{}";
   return {
     init: () => runInitVerb(ctx.workspaceDir, opts, positional),
-    mcp: () => {
-      throw new UnimplementedError("cli.mcpVerbRoute");
-    },
     up: () => runUpRoute(store, ctx, opts),
-    down: async () => {
-      if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
-      const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, ctx.permitToken);
-      return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
-    },
+    down: () => runDownDaemon({ rpcEndpoint: ctx.endpoint ?? "", webhookAddr: "", stop: () => Promise.resolve(), waitUntilStopped: () => Promise.resolve() }),
     status: () => runStatusVerb(store, ctx, opts),
-    inspect: () => runViewVerb(store, "inspect", target, arg2, ctx, opts),
-    query: () => runViewVerb(store, "query", target, arg2, ctx, opts),
+    inspect: () => {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "inspect routes through TransportApp");
+    },
+    query: () => {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "query routes through TransportApp");
+    },
     emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
     verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
     apply: () => runApplyVerb(store, ctx, opts, target),
@@ -112,11 +107,18 @@ function localVerbRoutes(
 export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
   const opts = parsed.options;
   const permitToken = ctx.permitToken ?? opts.permit;
   if (parsed.verb === "init") return runInitVerb(ctx.workspaceDir, opts, parsed.positional);
+  if (parsed.verb === "down") {
+    if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
+    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
+    return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
+  }
+  if (parsed.verb === "mcp") throw createCapcliError("E_CONTRACT_VIOLATION", "mcp uses runCapcliMcpServer");
   if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
   const store = openEngineStore(ctx.storePath);
   try {
+    if (opts.env !== undefined) assertEnvMatch(store, opts.env);
     return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
   } finally {
     store.close();
   }
 }
```

#### `packages/cli/src/channel.wire.ts`
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,14 +1,12 @@
-import { type ExitCode, type JcsObject, LIFECYCLE_VERBS } from "@capcli/contracts";
+import { type ExitCode, LIFECYCLE_VERBS } from "@capcli/protocol";
 import { openEngineStore } from "@capcli/engine";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
-import { buildSyncDbConfigCore, resolveStateDirCore } from "./dyffr.core";
+import { buildParsedCommandFromTransportCore, buildSyncDbConfigCore, resolveStateDirCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { createCapcliTransportApp } from "./dyffr.wire";
-import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
+import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
-import { readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { writeBinaryFileAdapter } from "./fs.adapter";
 import { probeUnixSocketAdapter } from "./rpc.adapter";
-import { createRemoteTransportApp } from "./rpc.wire";
+import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
 import {
   newTraceIdAdapter,
   readEnvMapAdapter,
@@ -22,7 +20,7 @@ import {
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
-import type { CaughtFailure, SurfaceContext } from "./surface.types";
+import type { CaughtFailure, ExtractedShellArgs, SurfaceContext } from "./surface.types";
 import { dispatchVerb } from "./verbs.wire";
 
 export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
   return serveMcpAdapter(app, options);
 }
 
 async function runLifecycleCli(
-  argv: readonly string[],
+  shell: ExtractedShellArgs,
   ctx: SurfaceContext,
-  passthroughArgv: readonly string[],
   effectiveTty: boolean,
 ): Promise<ExitCode> {
-  const parsed = parseVerbCommandCore(argv);
+  const parsed = buildParsedCommandFromTransportCore(shell.verb, {
+    command: shell.verb,
+    args: shell.wireArgs,
+    headers: shell.headers,
+    traceId: "",
+    sync: shell.syncFlags,
+  });
   if (parsed.options.help) {
     writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
     return 0;
   }
   const result = await dispatchVerb(ctx, parsed);
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
   if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(picked)));
   if (!parsed.options.quiet) {
-    const isJson = passthroughArgv.some((arg) => arg === "--format=json");
+    const isJson = shell.syncFlags.format === "json";
     writeStdoutFrameAdapter(isJson ? JSON.stringify(picked) : formatControlResultCore({ ...result, data: picked }, effectiveTty, stringWidthAdapter));
   }
   return 0;
 }
 
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
-    const endpoint = await resolveEndpoint(ctx, shell.options.env);
+    const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
+    const endpoint = await resolveActiveEndpoint(ctx, envName);
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
-    if (LIFECYCLE_VERBS.includes(shell.verb)) {
-      return await runLifecycleCli(argv, { ...ctx, endpoint, permitToken }, shell.passthroughArgv, effectiveTty);
+    if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
+      return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
     }
@@ -80,22 +78,10 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
   }
 }
 
-function resolveProfileEndpoint(rootObj: JcsObject, envName: string | undefined): string | undefined {
-  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
-  return envName !== undefined && profiles !== null && typeof profiles[envName] === "string" ? profiles[envName] : undefined;
-}
-
-async function resolveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
-  const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
-  if (ctx.endpoint !== undefined || fromEnv !== undefined) return ctx.endpoint ?? fromEnv;
-  const rootRaw = readOptionalTextFileAdapter(`${ctx.workspaceDir}/.capcli-root`);
-  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
-  if (isJcsObject(rootObj)) {
-    const fromProfile = resolveProfileEndpoint(rootObj, envName);
-    if (fromProfile !== undefined) return fromProfile;
-    if (typeof rootObj["endpoint"] === "string") return rootObj["endpoint"];
-  }
-  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
-  return (await probeUnixSocketAdapter(sockPath)) ? sockPath : undefined;
+async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
+  if (ctx.endpoint !== undefined) return ctx.endpoint;
+  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
+  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
+  return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
 }
```
*(Update `resolveRpcEndpoint` in `rpc.wire.ts` to also read `.capcli-root` profile/endpoint cleanly so endpoint resolution exists in ONE place.)*

#### `packages/cli/src/index.ts`
```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -1,9 +1,7 @@
 export { collectWorktreeArchive, resolveClientPayloadInput, writeBundleExportFiles, writeClientOutputFile } from "./archive.wire";
 export { runCapcliMcpServer, runCliMain } from "./channel.wire";
 export { createCapcliTransportApp } from "./dyffr.wire";
-export { runInitScaffoldVerb, runInitVerb } from "./init.wire";
 export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
 export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
 export type {
   DaemonHandle,
@@ -19,8 +17,4 @@ export type {
 } from "./surface.types";
 export { runDownDaemon, runUpDaemon } from "./daemon.wire";
 export { dispatchVerb } from "./verbs.wire";
-export { runEmitVerb } from "./actions.wire";
-export { runDataVerb, runPermitVerb } from "./permit-data.wire";
-export { runStatusVerb, runViewVerb } from "./views.wire";
```

Say **`next`** for the final **Part 6/6 (`docs/` alignment)**.


### Part 6/6 — `docs/`

*Aligns `capcli.architecture.md`, `capcli.project-structure.md`, and `capcli.demo.md` to `@capcli/protocol` (god contracts package) + minimal `@capcli/contracts` (Eden surface), the refactored FCIS file layout, native Bun Unix RPC, and the closed `{0,1,4,5,6}` / `@dyffr` wire contract.*

#### `docs/capcli.architecture.md`
```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -28,7 +28,7 @@ Engineered for two operators:
 
 No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`).
-The `capcli` implementation ships as five decoupled Bun workspace packages (`packages/protocol`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` holds zero dependencies (pure contracts, interfaces, types, and SSOT constants shared across all packages), and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports.
+The `capcli` implementation ships as six decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` is the zero-dependency root contracts package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), `packages/contracts` holds solely the four user-augmentable Eden map interfaces (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`) shadowed by generated `contracts.d.ts`, and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports.
 `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
@@ -57,9 +57,9 @@
 - **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` (and return updated declarations over RPC to client worktrees). Multi-cell systems type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
-- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
+- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/protocol` / `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
@@ -232,7 +232,8 @@ capcli/
 └── packages/
-    ├── protocol/                    # 0 deps: shared contracts, interfaces, primitive/surface types, SSOT constants (exit/diagnostic codes, frozen limits, flags)
+    ├── protocol/                    # 0 deps: single static root contract package (wire, schema, cell, resource, scenario, system, engine, governance, SSOT constants & flags)
+    ├── contracts/                   # 0 deps: minimal 4-interface Eden surface (CellMessages, TopicMessages, IoOperations, Views) shadowed by contracts.d.ts
     ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
     ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
@@ -338,7 +339,7 @@ Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle `contracts.d.ts` + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/protocol` / `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
```

#### `docs/capcli.project-structure.md`
```diff
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -16,8 +16,9 @@ capcli/
 ├── docs/
 │   ├── capcli.architecture.md     # Canonical v1.0 runtime & primitive spec
 │   ├── capcli.demo.md             # Reference E2E escrow workspace & 10-verb walkthrough
 │   └── capcli.project-structure.md # This document
-├── packages/                      # Bun workspaces (build order: protocol -> sdk -> engine -> governance -> cli)
+├── packages/                      # Bun workspaces (build order: protocol -> contracts -> sdk -> engine -> governance -> cli)
 │   ├── protocol/                  # @capcli/protocol
+│   ├── contracts/                 # @capcli/contracts (Eden surface only)
 │   ├── sdk/                       # @capcli/sdk
 │   ├── engine/                    # @capcli/engine
 │   ├── governance/                # @capcli/governance
@@ -47,7 +48,8 @@ capcli/
 | Package | Workspace Name | Allowed `@capcli/*` & `@dyffr/*` Dependencies | External Runtime Allowances |
 |---|---|---|---|
 | `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files) |
-| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Zero external npm dependencies |
+| `packages/contracts` | `@capcli/contracts` | `[]` (Zero dependencies) | None (4 user-augmented Eden map interfaces only) |
+| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol`, `@capcli/contracts` | Zero external npm dependencies |
 | `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
 | `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
 | `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/{protocol,sdk}/`, `node:fs`, `node:path`, Bun/Web native APIs |
@@ -119,7 +121,7 @@ Every non-test file under `packages/*/src/` **must** match one of five strict su
 
-### 5.1 `packages/protocol` (`@capcli/protocol`)
+### 5.1 `packages/protocol` (`@capcli/protocol`) & `packages/contracts` (`@capcli/contracts`)
 
-Zero dependencies. 100% pure across all `src/` files (including `*.wire.ts`). Single source of truth for shared primitive contracts, interfaces, types, and frozen constants consumed by all workspace packages; embedded into `packages/cli/assets/protocol/`.
+Zero dependencies. 100% pure across all `src/` files (including `*.wire.ts`). `@capcli/protocol` is the single root contract package for primitive/engine/governance/CLI-spec contracts and SSOT constants, embedded into `packages/cli/assets/protocol/`. `@capcli/contracts` holds solely the 4 empty Eden map interfaces (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`) shadowed per-worktree by generated `contracts.d.ts`.
 
 ```text
 packages/protocol/
@@ -132,12 +134,19 @@ packages/protocol/
 │   ├── resource.types.ts        # ResourceSpec, EndpointRef, VaultRef, HttpOpSpec, WebhookSpec, OpenApiLockSpec, IoReply
 │   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
 │   ├── system.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, ChangeClass, RiskCard, RegistryJson, OutputMode
+│   ├── engine.types.ts          # Engine store/dispatch/view/io/webhook/mirror/lifecycle interface contracts
+│   ├── protocol.types.ts        # Verify/Apply/OpenAPI/Permit/CLI command & flag contract types
+│   ├── commands.wire.ts         # CLI_COMMAND_SPECS, CLI_FLAG_SPECS, AXIS_FLAGS, BANNED_FLAGS, subcommand maps
 │   └── constants.wire.ts        # Frozen SSOT constants (DIAGNOSTIC_CODES, EXIT_CODES, FROZEN_LIMITS, DEFAULT_SYSTEM_LIMITS, DEFAULT_SYSTEM_BLOBS, TOKEN_CAGE)
 └── test/
     └── protocol.test.ts
+
+packages/contracts/
+├── package.json
+└── src/
+    ├── index.ts
+    └── contracts.types.ts       # CellMessages, TopicMessages, IoOperations, Views
 ```
 
 ### 5.2 `packages/sdk` (`@capcli/sdk`)
@@ -148,14 +157,17 @@ packages/sdk/
 ├── package.json
 ├── src/
 │   ├── index.ts                 # Exports DSL, schema, JCS, HMAC, runner, and closed types
+│   ├── builder.phase.types.ts   # Phase, message, subscribe, prefetch, handler, fixture, and Eden-map resolution generics
 │   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder, SchemaDsl, StateConfigBuilder)
+│   ├── resource-scenario.types.ts # ResourceBuilder & ScenarioBuilder generics
 │   ├── jcs.core.ts              # Strict RFC 8259/8785 parser (zero JSON.parse `any`) + canonical JCS encoder (rejects undefined/NaN/Infinity/BigInt/-0)
 │   ├── hmac.core.ts             # Zero-dep pure-TS synchronous SHA-256 + HMAC(permit_id, signal_id, op_seq) for deterministic ctx.uuid()
 │   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, modifiers)
 │   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction
 │   ├── resource.core.ts         # Immutable `resource()` builder
 │   ├── scenario.core.ts         # Immutable `scenario()` builder
 │   ├── dsl.wire.ts              # Public facade constructors/functions composing *.core.ts for index.ts export
-│   └── runner.wire.ts           # [console-allowed] Cold stdin->stdout JCS JSON worker harness (`stderr` logs)
+│   ├── stdio.adapter.ts         # [console-allowed] Bun.stdin/process.argv/console adapter for cold worker subprocesses
+│   └── runner.wire.ts           # Pure stdin->stdout JCS JSON worker harness orchestrating cell.core + jcs.core + stdio.adapter
 └── test/
     ├── jcs.test.ts
     ├── hmac.test.ts
@@ -169,28 +181,34 @@ packages/engine/
 ├── package.json
 ├── src/
 │   ├── index.ts
 │   ├── store.types.ts           # Table rows: cells, signals, dedup_keys, io_outbox, blobs, blob_refs, bundles, permits, journal, runtime_meta
-│   ├── driver.types.ts          # ViewDefinition, ViewEnvelope, IoExecutionResult, WebhookEvent, MirrorHead
-│   ├── errors.core.ts           # Typed EngineError subclasses using @capcli/protocol diagnostic/exit SSOT
+│   ├── driver.types.ts          # Internal driver rows/records: BootPragmaSnapshot, ClaimedTurnContext, CutoverCommitInput, etc.
 │   ├── json-schema.core.ts      # Zero-codegen JSON Schema evaluator over closed SchemaNode & JcsValue (`unknown` boundary param allowed)
 │   ├── permit.core.ts           # Wildcard rights matcher (`send:`, `view:`, `io:`, `approve:`), scope narrowing, taint propagation
 │   ├── fence.core.ts            # `expected_epoch` & `view_fence` window containment + `@fence-cols` validator
 │   ├── privacy.core.ts          # `assertNoVaultLeak`, `redactSecrets`, `synthesizePii`, blob policy guards
 │   ├── view.core.ts             # `:scope_key` param binding, `limit + 1` keyset cursor pagination, pi_sync result_sha256
 │   ├── io.core.ts               # `:param` path binding, SSRF IP/RFC1918/link-local guard, rate/quota math, 429 Retry-After backoff
 │   ├── webhook.core.ts          # Signature payload canonicalization (`hmac_sha256`, `stripe_v1`, `rfc_standard`, `ed25519`) + JSONPath extraction
 │   ├── mirror.core.ts           # S3 object key layout (`head.json`, `base_<gen>.db.zst`, `wal_<gen>/<seq>.chunk`) & canonical SigV4 strings
+│   ├── dispatch.core.ts         # Turn input assembly, lease/attempt guards, transition & rights checks
+│   ├── worker.core.ts           # Worker egress ceiling validation + TurnOutput/UpcastOutput decoders
+│   ├── store.core.ts            # SQLite core DDL, pragma/env/txn/disk assertions, partial cell expression index DDL
+│   ├── fs-vault.adapter.ts      # Clock, UUID, disk margin, Vault resolution, zstd, SHA-256, WAL chunk file adapters
+│   ├── http.adapter.ts          # Hardened `fetch` (`redirect: "manual"`) + `Bun.serve` webhook/metrics server adapter
+│   ├── s3.adapter.ts            # S3 object PUT/GET/LIST HTTP adapters
+│   ├── sqlite-store.adapter.ts  # `bun:sqlite` core store, blobs, permits, bundles, cutover commit adapters
+│   ├── sqlite-ops.adapter.ts    # `bun:sqlite` signal claim/commit/fault/DLQ, io_outbox, RO view query, backup/sweep adapters
+│   ├── worker.adapter.ts        # Cold `BUN_BE_BUN=1 <self_exe> run` Bun subprocess spawner
 │   ├── store.wire.ts            # `bun:sqlite` WAL store, PRAGMA drift check, instance config/env guard, index reconciler, bundle hydration
 │   ├── permit.wire.ts           # SHA-256 `token_hash` auth, `SO_PEERCRED` check, grant/revoke/inspect, Vault resolution
 │   ├── view.wire.ts             # Dedicated `{ readonly: true }` SQLite pool execution + keyset query orchestration
 │   ├── worker.wire.ts           # Worker egress/leak-guarded turn & upcast orchestration
 │   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, atomic claim, 5-Effect commit + journal, crash sweep
 │   ├── io.wire.ts               # Io outbox tick, simulation/mock vs hardened HTTP call, `reconcile-io`, leak quarantine
 │   ├── webhook.wire.ts          # Webhook ingress validation & Prometheus `/metrics` rendering
-│   ├── blobs.wire.ts            # SQLite `blobs` + `blob_refs` put/get, MIME/10MB whitelist, `strict_blob_isolation`
-│   ├── lifecycle.wire.ts        # Single GC/archive owner: tombstones, ephemeral TTL, blob refcounts, DLQ/queue sweep, journal tiering, VACUUM INTO snapshots/restore
+│   ├── data-lifecycle.wire.ts   # Blobs, privacy scrubbers, lifecycle GC/archive tiering, and VACUUM INTO snapshots/restore
 │   └── mirror.wire.ts           # Native HTTPS `WalMirror` (`If-Match` head.json CAS, heartbeat, 412 fencing, cold `up` takeover pull)
@@ -204,17 +222,22 @@ packages/governance/
 ├── src/
 │   ├── index.ts
 │   ├── verify.types.ts          # ExtractedBundleArtifacts, StagedCellModuleEntry, CellAstCheckResult, ThrashCheckResult
-│   ├── apply.types.ts           # PendingApplyRow, ApplyResult, OpenApiOpLock
 │   ├── ast-purity.core.ts        # TS AST bans, complexity/LOC/message/right/index ceilings, `--slice` check, `--infer-rights`, `fix_hint` patches
 │   ├── sql-proof.core.ts        # Zero-dep SQL tokenizer/whitelist (`SELECT`/`WITH` only), `@secret` projection ban, `@volatile` propagation, `:scope_key`/keyset proof
 │   ├── contracts.core.ts        # `registry.json` ontology & `contracts.d.ts` emitter, `@ref` reachability, >=0.85 similarity check
 │   ├── openapi.core.ts          # OpenAPI 3.0/3.1 JSON validator/dereferencer (rejects Swagger 2.0, XML, `x-*`, `allOf`/`discriminator`; `<= 20` ops)
 │   ├── diff.core.ts             # Bundle diff, `golden: true` lock, `change_class x env` gate matrix, Semantic Risk Card, thrash penalty math
+│   ├── scenario-run.core.ts     # Deterministic scenario harness factory
+│   ├── thrash.core.ts           # Denial thrash cooldown math
+│   ├── verify.core.ts           # Report assembly, safe retire, view test/isolation checks, fixture assertion helpers
+│   ├── governance-store.adapter.ts # Governance-owned `pending_applies`, affected-cell count, and thrash SQL adapters
+│   ├── openapi.adapter.ts       # HTTPS OpenAPI text fetch adapter
+│   ├── verify.adapter.ts        # Staging dir, snapshot clone, bundle dir, `contracts.d.ts` writer, `ts-lib` resolution adapters
 │   ├── ts-host.wire.ts          # Loads `assets/ts-lib/` (disk or `$bunfs`), runs `tsc` program against candidate `contracts.d.ts`
 │   ├── bundle.wire.ts           # Path-normalized `0700` staging, `Bun.build` pre-bundling (`<= 32 KB`/Cell `.js`), deterministic `bundle_sha256`
-│   ├── verify.wire.ts           # Stages 1-7 runner: cold `BUN_BE_BUN=1` determinism, SQL A/B tenant isolation, snapshot upcasters, deterministic scenarios
+│   ├── upcast.wire.ts           # Shared cold upcast collector for `verify` dry-run & `apply` cutover
+│   ├── verify.wire.ts           # Verify stages: SQL proof, determinism, A/B tenant isolation, snapshot upcasters, scenarios, golden diff
+│   ├── verify-run.wire.ts       # Top-level `verifySystemArchive` stage orchestrator
 │   ├── openapi.wire.ts          # Explicit HTTPS/file OpenAPI fetcher + SSRF guard for `init resource`
 │   ├── apply.wire.ts            # `pending_applies` gate + `--stage`/`--approve`/`--reject`, snapshot, out-of-lock upcasters, <50ms swap, `contracts.d.ts` promotion
 │   └── thrash.wire.ts           # Tracks `(permit_id, target, error_code)` denials, deducts penalty budget, sets `permits.paused_until`
@@ -234,19 +257,26 @@ packages/cli/
 ├── src/
 │   ├── index.ts                 # Pure export barrel AND `bun build --compile` target (`dist/capcli`)
 │   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext
+│   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
 │   ├── flags.core.ts            # CLI shell parser, banned flags (`E_BANNED_FLAG`), TransportCommandSpec builder, PTY/CI/harness output routing
 │   ├── default-views.core.ts    # Surface-shipped SQL: `overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`
-│   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
+│   ├── dyffr.core.ts            # Unified TransportInvocationInput -> ParsedCommand mapper & transport result/failure mapping
 │   ├── sync-cache.core.ts       # EntityPolicyConfig compilation from RegistryViewEntry.columns, ScopeMetadata, stale-baseline invalidation
 │   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers
 │   ├── scaffold.core.ts         # `init scaffold` & `--from-corr` (with `synthesizePii`) -> Cell/Scenario/Fixture/Mock, `init resource` emitter
 │   ├── skill.core.ts            # `<= 30`-line `SKILL.md` generator & drift detector
+│   ├── archive.core.ts          # Worktree archive normalization & bundle export validation
+│   ├── fs.adapter.ts            # Client `lstat`/`O_NOFOLLOW` worktree walk, file/blob I/O, embedded SDK materialization
+│   ├── rpc.adapter.ts           # Bun-native `unix://` (`Bun.listen`/`Bun.connect`) & HTTPS RPC client/server adapters
+│   ├── sqlite.adapter.ts        # `surface_sync.db` SQLite & `dyffr_hmac.key` adapters
+│   ├── stdio.adapter.ts         # [console-allowed] `@dyffr/cli`, `@dyffr/mcp`, signal hooks, dispatch timer, compiled CLI entrypoint
 │   ├── sync-cache.wire.ts       # `surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `read_epoch`/`active_bundle_sha` invalidation
 │   ├── dyffr.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to `@dyffr/cli` & `@dyffr/mcp`
-│   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console)
 │   ├── archive.wire.ts          # Client `lstat`/`O_NOFOLLOW` walk (rejects symlinks/hardlinks/escapes), `@file.json`/`@blob:` resolver, `--bundle-out`/`backup` writers
 │   ├── rpc.wire.ts              # `RpcTransport` client & Daemon RPC listeners (`unix://` + `SO_PEERCRED`, `ssh://`, mTLS/bearer `https://`)
 │   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags)
-│   ├── verbs.wire.ts            # 10-verb handlers + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
-│   └── channel.wire.ts          # [console-allowed] Stdout/stderr writer + standalone compiled binary CLI runner
+│   ├── actions.wire.ts          # `emit` verb handler
+│   ├── init.wire.ts             # `init` workspace/scaffold/resource/worktree verb handler
+│   ├── permit-data.wire.ts      # `permit` & `data` subcommand verb handlers
+│   ├── views.wire.ts            # `status` & workspace `View` executor
+│   ├── daemon.wire.ts           # `up`/`down` daemon orchestrator (mirror boot, dispatch/io/lifecycle intervals, webhook server)
+│   ├── verbs.wire.ts            # Verb dispatch router & `up` route
+│   └── channel.wire.ts          # Top-level CLI + `runCapcliMcpServer` entrypoint runner
@@ -267,7 +297,7 @@ scripts/build-packages.ts
   1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
-       packages/protocol -> packages/sdk -> packages/engine -> packages/governance -> packages/cli
+       packages/protocol -> packages/contracts -> packages/sdk -> packages/engine -> packages/governance -> packages/cli
```

#### `docs/capcli.demo.md`
```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -85,12 +85,16 @@
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
+      "@capcli/protocol": [
+        "./.capcli/worktree/protocol/index.ts",
+        "./.capcli/public/protocol/index.ts"
+      ],
       "@capcli/sdk": [
         "./.capcli/worktree/sdk/index.ts",
         "./.capcli/public/sdk/index.ts"
       ],
       "@capcli/contracts": [
         "./.capcli/worktree/contracts.d.ts",
         "./.capcli/public/sdk/contracts.d.ts"
       ]
     }
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -630,36 +630,34 @@
 ### `.capcli/public/sdk/contracts.d.ts` (Generated Eden Type Surface)
 
 ```ts
-declare module '@capcli/contracts' {
-  export interface CellMessages {
-    'buyer_profile.upsert': { account_id: string; blocked: boolean; manual_review: boolean; tier: 'standard' | 'vip' };
-    'ledger.reserve': { order_id: string; amount_cents: number };
-    'ledger.commit': { order_id: string; settled_cents: number };
-    'ledger.release': { order_id: string };
-    'risk_policy.configure': { high_value_cents: number; freeze_captures: boolean };
-    'risk_policy.reset': Record<string, never>;
-    'escrow_order.ledger_reserved': { hold_id: string; ok: boolean };
-    'escrow_order.stripe_webhook_captured': { order_id: string; psp_intent_id: string; captured_cents: number; webhook_ts: number };
-    'escrow_order.stripe_refunded': { ok: boolean; data?: { id: string; status: string }; error_code?: string; http_status?: number };
-  }
-  export interface TopicMessages {
-    'topic.escrow_event': { account_id: string; kind: string; gate_id?: string };
-    'topic.fraud_flagged': Record<string, never>;
-  }
-  export interface IoOperations {
-    stripe: {
-      create_intent: { req: { amount: number; currency: 'USD' }; res: { id: string; client_secret: string } };
-      capture: { req: { id: string; amount_to_capture: number }; res: { id: string; status: string } };
-      refund: { req: { payment_intent: string }; res: { id: string; status: string } };
-    };
-    slack: {
-      post_message: { req: { channel: string; text: string }; res: { ok: boolean; ts?: string } };
-    };
-  }
-  export interface Views {
-    buyer_risk_profile: {
-      params: { account_id?: string; cursor?: string | null; limit?: number };
-      row: { account_id: string; blocked: number; manual_review: number; tier: string; row_epoch: number };
-    };
-    escrow_queue: {
-      params: { status_filter?: string; cursor_priority?: number | null; cursor?: string | null; limit?: number };
-      row: { order_id: string; risk_rank: number; status: string; buyer_account_id: string; gross_cents: number; row_epoch: number };
-    };
-  }
+export interface CellMessages {
+  'buyer_profile.upsert': { account_id: string; blocked: boolean; manual_review: boolean; tier: 'standard' | 'vip' };
+  'ledger.reserve': { order_id: string; amount_cents: number };
+  'ledger.commit': { order_id: string; settled_cents: number };
+  'ledger.release': { order_id: string };
+  'risk_policy.configure': { high_value_cents: number; freeze_captures: boolean };
+  'risk_policy.reset': Record<string, never>;
+  'escrow_order.ledger_reserved': { hold_id: string; ok: boolean };
+  'escrow_order.stripe_webhook_captured': { order_id: string; psp_intent_id: string; captured_cents: number; webhook_ts: number };
+  'escrow_order.stripe_refunded': { ok: boolean; data?: { id: string; status: string }; error_code?: string; http_status?: number };
+}
+export interface TopicMessages {
+  'topic.escrow_event': { account_id: string; kind: string; gate_id?: string };
+  'topic.fraud_flagged': Record<string, never>;
+}
+export interface IoOperations {
+  stripe: {
+    create_intent: { req: { amount: number; currency: 'USD' }; res: { id: string; client_secret: string } };
+    capture: { req: { id: string; amount_to_capture: number }; res: { id: string; status: string } };
+    refund: { req: { payment_intent: string }; res: { id: string; status: string } };
+  };
+  slack: {
+    post_message: { req: { channel: string; text: string }; res: { ok: boolean; ts?: string } };
+  };
+}
+export interface Views {
+  buyer_risk_profile: {
+    params: { account_id?: string; cursor?: string | null; limit?: number };
+    row: { account_id: string; blocked: number; manual_review: number; tier: string; row_epoch: number };
+  };
+  escrow_queue: {
+    params: { status_filter?: string; cursor_priority?: number | null; cursor?: string | null; limit?: number };
+    row: { order_id: string; risk_rank: number; status: string; buyer_account_id: string; gross_cents: number; row_epoch: number };
+  };
 }
 ```
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -692,23 +692,15 @@ capcli permit grant \
   --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:diagnostic_trace,view:primitive_failures,view:primitive_cost"
 ```
 
 ```json
 {
-  "exit_code": 0,
-  "state_modified": true,
-  "data": {
-    "permit_id": "perm_agt_81f2",
-    "token": "cap_agt_9e4c_one_time_secret",
-    "root_id": "perm_root_01",
-    "principal": "agent",
-    "taint": "clean",
-    "scope_key": "tenant_acme",
-    "turn_budget": 500
-  },
-  "affordances": [
-    { "rel": "status", "command": "capcli status", "intent": "Verify active capability constraints", "risk": "none" }
-  ]
+  "permit_id": "perm_agt_81f2",
+  "token": "cap_agt_9e4c_one_time_secret",
+  "root_id": "perm_root_01",
+  "principal": "agent",
+  "taint": "clean",
+  "scope_key": "tenant_acme",
+  "turn_budget": 500
 }
 ```
 
 ```bash
 # 3b. Grant narrow untrusted webhook service Permit + inspect/list
 capcli permit grant \
   --principal service \
   --taint untrusted \
   --scope-key '*' \
   --webhook stripe \
   --rights "send:escrow_order.stripe_webhook_captured" \
-  --json
-capcli permit list --json
-capcli permit inspect perm_agt_81f2 --json
+  --format json
+capcli permit list --format json
+capcli permit inspect perm_agt_81f2 --format json
 ```
 
 ### Step B — Start Daemon, Orient, Explore & Scaffold (`up`, `status`, `emit`, `query`, `init scaffold`)
@@ -731,37 +723,27 @@ capcli up --env sim --webhook-addr 127.0.0.1:8080 --rpc-addr 127.0.0.1:8443
 
-# 4b. Verify env pin guard -> exit 3
-capcli status --env prod --json
-# -> exit_code: 3, diagnostic.code: "E_ENV_MISMATCH"
+# 4b. Verify env pin guard -> exit 1
+capcli status --env prod --format json
+# -> exit 1, stderr.code: "E_ENV_MISMATCH"
 
 # 5. Agent exports endpoint + permit and runs budget-exempt orientation (L1 <=200 tokens, L2 <=150 tokens)
 export CAPCLI_ENDPOINT="https://127.0.0.1:8443"
 export CAPCLI_PERMIT="cap_agt_9e4c_one_time_secret"
-capcli status --json
+capcli status --format json
 capcli status --caps
 capcli status --drift
 ```
 
 ```json
 {
-  "exit_code": 0,
-  "state_modified": false,
-  "data": {
-    "principal": "agent",
-    "taint": "clean",
-    "scope_key": "tenant_acme",
-    "turn_budget": 500,
-    "tightest_constraint": "turn_budget: 500",
-    "can_invoke_now": true,
-    "blocking_reasons": [],
-    "isolation": "host-confined"
-  },
-  "affordances": [
-    { "rel": "overview", "command": "capcli query overview --scope-key tenant_acme", "intent": "Inspect live system state", "risk": "none" }
-  ]
+  "principal": "agent",
+  "taint": "clean",
+  "scope_key": "tenant_acme",
+  "turn_budget": 500,
+  "tightest_constraint": "turn_budget: 500",
+  "can_invoke_now": true,
+  "blocking_reasons": []
 }
 ```
@@ -793,31 +775,16 @@ verify  bundle=9f4c1a8d2e77
 # 8. Remote CI staging dry-run, then agent cutover parks at exit 6 (mandatory --intent on apply)
-capcli apply --stage --intent "stage v2 escrow saga" --json
-capcli apply --env sim --intent "cutover v2 escrow saga" --json
+capcli apply --stage --intent "stage v2 escrow saga" --format json
+capcli apply --env sim --intent "cutover v2 escrow saga" --format json
 ```
 
 ```json
 {
-  "exit_code": 6,
-  "state_modified": false,
-  "data": {
-    "pending_id": "pend_77b1",
-    "bundle_sha256": "9f4c1a8d2e77",
-    "change_class": "golden_edit",
-    "env": "sim",
-    "risk_card": {
-      "authority_delta": [],
-      "golden_changed": ["escrow_order:high_value_parks_at_approval_gate"],
-      "affected_cells": 0
-    }
-  },
-  "diagnostic": {
-    "code": "E_APPROVAL_REQUIRED",
-    "domain": "apply",
-    "culprit": "caller",
-    "remedy": "Human steward must run: capcli apply --approve pend_77b1",
-    "next_command": "capcli apply --approve pend_77b1",
-    "measured": 1,
-    "ceiling": 0
-  }
+  "code": "E_APPROVAL_REQUIRED",
+  "retryable": false,
+  "trace_id": "trace_77b1",
+  "hint": "Human steward must run: capcli apply --approve pend_77b1"
 }
 ```
@@ -837,7 +804,7 @@ capcli apply --approve pend_77b1
 # 10. Upload standalone blob + emit checkout referencing inline @blob and explicit --dedup-key
-capcli data blob put ./invoice_900.pdf --mime application/pdf --json
+capcli data blob put ./invoice_900.pdf --mime application/pdf --format json
 capcli emit escrow_order:ord_900.checkout_submitted '{
   ...
 }' --dedup-key ck_ord_900_v1 --corr corr_ord_900 --wait
@@ -853,36 +820,36 @@ capcli emit escrow_order:ord_900.checkout_submitted '{
   "gross_cents":150000,
   "merchants":[{"merchant_id":"m_1","bps":10000}],
   "invoice_pdf_blob":"@blob:./invoice_900.pdf"
-}' --dedup-key ck_ord_900_v1 --json
-# -> exit_code: 0, state_modified: false
+}' --dedup-key ck_ord_900_v1 --format json
+# -> exit 0, state_modified: false
 
 # 11. Inspect causal trace (TTY human vs piped @dyffr compact) + built-in views
 capcli inspect corr_ord_900 --scope-key tenant_acme
 capcli inspect corr_ord_900 --scope-key tenant_acme | cat
-capcli inspect pending_applies --json
-capcli inspect resource:stripe --json
-capcli inspect view:buyer_risk_profile --json
-capcli query overview --scope-key tenant_acme --json
-capcli query diagnostic_trace '{"corr_id":"corr_ord_900"}' --scope-key tenant_acme --json
-capcli query primitive_failures --scope-key tenant_acme --json
-capcli query primitive_cost --scope-key tenant_acme --json
+capcli inspect pending_applies --format json
+capcli inspect resource:stripe --format json
+capcli inspect view:buyer_risk_profile --format json
+capcli query overview --scope-key tenant_acme --format json
+capcli query diagnostic_trace '{"corr_id":"corr_ord_900"}' --scope-key tenant_acme --format json
+capcli query primitive_failures --scope-key tenant_acme --format json
+capcli query primitive_cost --scope-key tenant_acme --format json
 
-# 12. Banned flag -> exit 3; missing approve:escrow.high_value -> exit 2 (5 repeats -> E_THRASH_COOLDOWN)
-capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --force --json
-# -> exit_code: 3, diagnostic.code: "E_BANNED_FLAG"
-capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --json
-# -> exit_code: 2, diagnostic.code: "E_CONTRACT_VIOLATION"
+# 12. Banned flag -> exit 1; missing approve:escrow.high_value -> exit 1 (5 repeats -> E_THRASH_COOLDOWN)
+capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --force --format json
+# -> exit 1, stderr.code: "E_BANNED_FLAG"
+capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --format json
+# -> exit 1, stderr.code: "E_CONTRACT_VIOLATION"
 
 # 13. Steward approves via one-action command & prints receipt (epoch 3 -> 5)
 (unset CAPCLI_PERMIT && capcli permit approve 7d3c2b1a --note "verified wire" --scope-key tenant_acme --wait)
 capcli status --receipt
 
-# 14. Stale retry on epoch=3 -> exit 2 (E_STALE_FENCE)
+# 14. Stale retry on epoch=3 -> exit 4 (E_STALE_FENCE)
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' \
   --expected-epoch 3 --scope-key tenant_acme | cat
 # -> @b4c8e1f0:e5
 # -> ~ ord_900 /status: "awaiting_approval"→"captured"
 # -> ! err=E_STALE_FENCE remedy="state changed; re-read or retry with --if-state b4c8e1f0:e5"
 
 # 15. Query scoped Views + priority pagination + @fence-cols + hidden-target OCC + no-change CAS poll
-capcli query escrow_queue '{"limit":10}' --scope-key tenant_acme --json
+capcli query escrow_queue '{"limit":10}' --scope-key tenant_acme --format json
 capcli query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60 | cat
 # -> @k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1
 # -> + acct_1 blocked=0 manual_review=0 tier="vip"
 # -> ... 1/2 >acct_1
 # -> > next: poll "--since k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1" | guard "--if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1"
 
 capcli emit escrow_order:ord_999.checkout_submitted '{
   "order_id":"ord_999",
   "buyer_account_id":"acct_9",
   "buyer_email":"nine@acme.io",
   "buyer_tax_ref":"TX-909",
   "gross_cents":5000,
   "merchants":[{"merchant_id":"m_1","bps":10000}],
   "invoice_pdf_blob":null
-}' --if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1 --json
-# -> exit_code: 2, diagnostic.code: "E_HIDDEN_TARGET"
+}' --if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1 --format json
+# -> exit 4, stderr.code: "E_HIDDEN_TARGET"
 
 ...
-# 17. Exit 4 & Exit 5 error paths + steward triage & recovery
-# - Handler crash / worker timeout -> exit 4 (E_WORKER_TIMEOUT / E_WORKER_CRASH)
+# 17. Exit 1, 4 & 5 error paths + steward triage & recovery
+# - Handler crash -> exit 1 (E_WORKER_CRASH); worker timeout -> exit 5 (E_WORKER_TIMEOUT)
 # - Handler stdout or Io echo containing resolved Vault secret -> exit 5 (E_SECRET_LEAK) + Permit revoked
```

---

**Series complete (`6/6`).** Note: update `package.json` root workspaces / `scripts/build-packages.ts` topological build order (`protocol -> contracts -> sdk -> engine -> governance -> cli`) and `packages/cli` asset embedding if you keep `contracts` as an embedded workspace package.



No—reviewing every callsite turned up **9 concrete wiring/compilation gaps** left open by Parts 1–5. Apply this fixup addendum so the full patch set compiles and runs end-to-end without missing arguments, unused imports, stale `store` handles, or dropped `SourceArchive` bytes:

### Addendum — Remaining Cross-Package Fixes

#### 1. Unused import after `verifyViewSql` removal (`packages/governance/src/verify.wire.ts`)
```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -5,7 +5,6 @@ import {
   type EngineStoreHandle,
   type RegistryJson,
   type RegistryViewEntry,
-  type SchemaNode,
   type StagedBundleArtifact,
   type SystemLimits,
   type VerifyOptions,
```

#### 2. Removed `FROZEN_LIMITS.TIMEOUT_MS` left behind (`packages/cli/src/actions.wire.ts`)
```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,4 +1,5 @@
 import {
+  DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type RegistryJson,
@@ -91,7 +92,7 @@ export async function runEmitVerb(
     precondition,
     auditMetaJson: opts.intent,
   });
-  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, FROZEN_LIMITS.TIMEOUT_MS) : undefined;
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
   const data =
     waitStatus !== undefined
       ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
```

#### 3. Move `FramePrev` out of `dyffr.types.ts` & drop duplicate `kind` (`packages/cli/src/dyffr.types.ts` + `sync-cache.wire.ts`)
```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,14 +1,11 @@
-import type { EngineStoreHandle, RegistryViewEntry } from "@capcli/contracts";
+import type { EngineStoreHandle, RegistryViewEntry } from "@capcli/protocol";
 import type { CodecInstance } from "@dyffr/codec";
 import type {
   CompiledEntityPolicy,
   EntityRecord,
-  FieldsRegistry,
   FrameJsonEnvelope,
-  FrameKind,
   FramePayload,
   JsonObject,
   ProtocolVersion,
-  ViewSig,
 } from "@dyffr/contracts";
@@ -69,7 +66,6 @@ export interface SyncViewOptions {
 }
 
 export interface SyncFrameResult extends FramePayload {
-  readonly kind: FrameKind;
   readonly envelope: FrameJsonEnvelope;
   readonly sliceEntities: readonly JsonObject[];
   readonly renderEntities: readonly JsonObject[];
 }
@@ -94,10 +90,3 @@ export interface SyncReadCycleResult {
   readonly frame: SyncFrameResult;
   readonly baselinesPut: readonly CachedBaselineRecord[];
 }
-
-export interface FramePrev {
-  readonly state: string;
-  readonly cas: string;
-  readonly entities: readonly EntityRecord[];
-  readonly viewSig: ViewSig | null;
-  readonly fieldsRegistry: FieldsRegistry;
-}
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,18 +1,27 @@
-import type { RegistryViewEntry } from "@capcli/contracts";
+import type { RegistryViewEntry } from "@capcli/protocol";
 import { hmacSha256Hex } from "@capcli/sdk";
 import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
+  type EntityRecord,
   type FieldsRegistry,
   type JsonObject,
   type ParsedToken,
+  type ViewSig,
   ViewSigError,
   isJsonObject,
   parseJsonValue,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
 import type {
   CachedBaselineRecord,
   DyffrHmacConfig,
-  FramePrev,
   SurfaceSyncDbConfig,
   SyncDbHandle,
   SyncFrameResult,
   SyncReadCycleInput,
   SyncReadCycleResult,
   SyncScopeMeta,
   SyncViewOptions,
 } from "./dyffr.types";
+
+interface FramePrev {
+  readonly state: string;
+  readonly cas: string;
+  readonly entities: readonly EntityRecord[];
+  readonly viewSig: ViewSig | null;
+  readonly fieldsRegistry: FieldsRegistry;
+}
```

#### 4. Fail closed on invalid enum args in MCP/transport (`packages/cli/src/dyffr.core.ts`)
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -21,10 +21,22 @@ import { isJsonObject } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
 import type { CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";
 
-const parseEnv = (v: string | undefined): RuntimeEnv | undefined => (v === "dev" || v === "sim" || v === "prod" ? v : undefined);
-const parsePrincipal = (v: string | undefined): Principal | undefined => (v === "human" || v === "agent" || v === "service" ? v : undefined);
-const parseTaint = (v: string | undefined): Taint | undefined => (v === "clean" || v === "untrusted" ? v : undefined);
-const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => (v === "ok" || v === "fail" ? v : undefined);
+const badEnum = (field: string, v: string): never => {
+  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} value ${v}`);
+};
+const parseEnv = (v: string | undefined): RuntimeEnv | undefined =>
+  v === undefined ? undefined : v === "dev" || v === "sim" || v === "prod" ? v : badEnum("env", v);
+const parsePrincipal = (v: string | undefined): Principal | undefined =>
+  v === undefined ? undefined : v === "human" || v === "agent" || v === "service" ? v : badEnum("principal", v);
+const parseTaint = (v: string | undefined): Taint | undefined =>
+  v === undefined ? undefined : v === "clean" || v === "untrusted" ? v : badEnum("taint", v);
+const parseResolution = (v: string | undefined): "ok" | "fail" | undefined =>
+  v === undefined ? undefined : v === "ok" || v === "fail" ? v : badEnum("resolution", v);
```

#### 5. Clear `syncFrame` on `--pick` + wire remote `SourceArchive` through transport (`packages/cli/src/dyffr.wire.ts`)
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -3,6 +3,7 @@ import {
   type CapcliTransportVerb,
   FROZEN_LIMITS,
   type JcsObject,
+  type SourceArchive,
   type RegistryViewEntry,
   UnimplementedError,
   createCapcliError,
@@ -26,18 +27,27 @@ import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFai
 import type { ParsedCommand, SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
+import { runVerifyVerb } from "./surface-verify.wire";
 
 export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
   return {
     name: "capcli",
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
-    invoke: (input) => invokeTransport(deps, dispatchVerb, input),
+    invoke: (input) => invokeCapcliTransport(deps, dispatchVerb, input),
   };
 }
 
-async function invokeTransport(
+export async function invokeCapcliTransport(
   deps: CapcliTransportDeps,
   dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
+  remoteArchive?: SourceArchive,
 ): Promise<TransportInvocationResult> {
   try {
-    const { result, opts } = await runCommand(deps, dispatchVerb, input);
-    const picked = opts.pick !== undefined ? { ...result, data: { picked: pickJsonFieldCore(result.data, opts.pick) } } : result;
+    const { result, opts } = await runCommand(deps, dispatchVerb, input, remoteArchive);
+    const picked =
+      opts.pick !== undefined
+        ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(result.data, opts.pick) } }
+        : result;
     const rendered = opts.quiet ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
     const outFile = opts.out;
     if (outFile !== undefined && outFile.length > 0) {
@@ -71,6 +81,7 @@ async function runCommand(
   deps: CapcliTransportDeps,
   dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
+  remoteArchive?: SourceArchive,
 ): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"] }> {
   const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
   if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
@@ -112,6 +123,9 @@ async function runCommand(
   if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
     ...
   }
+  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
+    return { result: { ...(await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive)), isTtyRender: effectiveTty }, opts: parsed.options };
+  }
   const preFlight = cmdSpec.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
```

#### 6. Complete `resolveRpcEndpoint` + base64 `SourceArchive` RPC codec (`packages/cli/src/rpc.wire.ts`)
```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,6 +1,5 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
-import { isJcsObject } from "@capcli/sdk";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
   FrameKind,
   JsonObject,
@@ -14,6 +13,7 @@ import type {
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
@@ -23,9 +23,20 @@ interface RpcRemoteResult {
   readonly data: JcsValue;
 }
 
-export function resolveRpcEndpoint(stateDir: string, envEndpoint?: string, rootEndpoint?: string): string {
+function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
+  if (workspaceDir === undefined) return undefined;
+  const rootRaw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
+  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
+  if (!isJcsObject(rootObj)) return undefined;
+  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
+  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
+  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
+}
+
+export function resolveRpcEndpoint(stateDir: string, envEndpoint?: string, workspaceDir?: string, envName?: string): string {
   const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
-  return envEndpoint ?? fromEnv ?? rootEndpoint ?? `${stateDir}/public/capcli.sock`;
+  return envEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
+}
+
+function encodeBytesBase64(bytes: Uint8Array): string {
+  let bin = "";
+  for (let i = 0; i < bytes.length; i += 8192) {
+    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
+  }
+  return btoa(bin);
+}
+
+function decodeArchiveWire(rawArchive: JcsValue | undefined): SourceArchive | undefined {
+  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
+  const entries = rawArchive["entries"]
+    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
+    .map((e) => {
+      const bin = atob(String(e["b64"]));
+      const bytes = new Uint8Array(bin.length);
+      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
+      return { path: String(e["path"]), bytes };
+    });
+  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
 }
@@ -104,13 +115,18 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
       const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
-      const archive = input.command === "verify" ? collectWorktreeArchive(".", sliceVal) : undefined;
+      const archive = input.command === "verify" ? collectWorktreeArchive(".", sliceVal) : undefined;
+      const wireArchive =
+        archive === undefined
+          ? undefined
+          : { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBytesBase64(e.bytes) })) };
       const args =
         input.command === "emit" && typeof input.args["payload"] === "string" && input.args["payload"].startsWith("@")
           ? { ...input.args, payload: canonicalizeJcs(resolveClientPayloadInput(input.args["payload"], ".")) }
           : input.args;
       const line = JSON.stringify({
         kind: "transport",
-        ...(archive !== undefined ? { archive } : {}),
+        ...(wireArchive !== undefined ? { archive: wireArchive } : {}),
         input: { ... },
       });
       return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
     },
   };
 }
 
 export function startDaemonRpcListener(
   socketPath: string,
-  onTransport?: (input: TransportInvocationInput) => Promise<TransportInvocationResult>,
+  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive) => Promise<TransportInvocationResult>,
   onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
 ): Promise<RpcServerHandle> {
   return startRpcSocketServerAdapter(socketPath, async (line) => {
     const raw = assertJcsObjectCore(parseJcs(line));
     if (raw["kind"] === "transport" && onTransport !== undefined) {
-      return JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"])));
+      return JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"])));
     }
```

#### 7. Pass post-takeover `activeStore` & `archive` into `runUpDaemon` + purge dead `localVerbRoutes` stubs (`daemon.wire.ts` + `verbs.wire.ts`)
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -6,6 +6,7 @@ import {
   type MirrorHead,
   type ResourceSpec,
   type SchemaNode,
+  type SourceArchive,
   UnimplementedError,
   createCapcliError,
 } from "@capcli/protocol";
@@ -51,7 +52,7 @@ function loadDaemonRuntime(
 export async function runUpDaemon(
   store: EngineStoreHandle,
   opts: DaemonStartOptions,
-  onTransport?: (input: TransportInvocationInput) => Promise<TransportInvocationResult>,
+  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive, activeStore?: EngineStoreHandle) => Promise<TransportInvocationResult>,
   onControl?: (
     verb: string,
     payload: JcsObject,
@@ -71,7 +72,10 @@ export async function runUpDaemon(
     activeStore = openEngineStore(dbPath);
   }
   const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
-  const rpc = await startDaemonRpcListener(rpcEndpoint, onTransport, onControl);
+  const rpc = await startDaemonRpcListener(
+    rpcEndpoint,
+    onTransport === undefined ? undefined : (input, archive) => onTransport(input, archive, activeStore),
+    onControl,
+  );
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -1,6 +1,5 @@
 import {
-  type CapcliLifecycleVerb,
-  type CapcliTransportVerb,
   DATA_SUBCOMMANDS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
@@ -10,9 +9,9 @@ import {
 import { assertEnvMatch, openEngineStore } from "@capcli/engine";
 import { runEmitVerb } from "./actions.wire";
-import { runDownDaemon, runUpDaemon } from "./daemon.wire";
+import { runUpDaemon } from "./daemon.wire";
 import { buildSyncDbConfigCore } from "./dyffr.core";
-import { createCapcliTransportApp } from "./dyffr.wire";
+import { invokeCapcliTransport } from "./dyffr.wire";
 import { formatControlResultCore } from "./format.core";
 import { runInitVerb } from "./init.wire";
 import { runDataVerb, runPermitVerb } from "./permit-data.wire";
@@ -20,22 +19,21 @@ import { invokeRpcControlVerb } from "./rpc.wire";
 import { registerShutdownHookAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { runStatusVerb } from "./views.wire";
 
+function daemonTransportDeps(store: EngineStoreHandle, ctx: SurfaceContext) {
+  return {
+    store,
+    workspaceDir: ctx.workspaceDir,
+    stateDir: ctx.stateDir,
+    endpoint: ctx.endpoint,
+    permitToken: ctx.permitToken,
+    peerUid: ctx.peerUid,
+    hostUid: ctx.hostUid,
+    headers: {},
+    isTty: false,
+    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
+  };
+}
+
 async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
-  const app = createCapcliTransportApp(
-    {
-      store,
-      workspaceDir: ctx.workspaceDir,
-      stateDir: ctx.stateDir,
-      endpoint: ctx.endpoint,
-      permitToken: ctx.permitToken,
-      peerUid: ctx.peerUid,
-      hostUid: ctx.hostUid,
-      headers: {},
-      isTty: false,
-      syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
-    },
-    dispatchVerb,
-  );
   let stopActive: (() => Promise<void>) | undefined;
   const d = await runUpDaemon(
     store,
@@ -47,7 +45,7 @@ async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: V
       rpcAddr: opts.rpcAddr,
       recovery: opts.recovery,
     },
-    app.invoke,
+    (input, archive, activeStore) => invokeCapcliTransport(daemonTransportDeps(activeStore ?? store, ctx), dispatchVerb, input, archive),
     async (verb) => {
       if (verb !== "down" || stopActive === undefined) {
         throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
@@ -66,30 +64,22 @@ async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: V
   return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
 }
 
+type LocalRouteVerb = "up" | "status" | "emit" | "verify" | "apply" | "permit" | "data";
+
 function localVerbRoutes(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
   positional: readonly string[],
-): Readonly<Record<CapcliLifecycleVerb | CapcliTransportVerb, () => Promise<VerbResult> | VerbResult>> {
+): Readonly<Record<LocalRouteVerb, () => Promise<VerbResult> | VerbResult>> {
   const target = positional[0] ?? "";
   const arg2 = positional[1] ?? "";
   const emitPayload = positional[1] ?? "{}";
   return {
-    init: () => runInitVerb(ctx.workspaceDir, opts, positional),
     up: () => runUpRoute(store, ctx, opts),
-    down: () => runDownDaemon({ rpcEndpoint: ctx.endpoint ?? "", webhookAddr: "", stop: () => Promise.resolve(), waitUntilStopped: () => Promise.resolve() }),
     status: () => runStatusVerb(store, ctx, opts),
-    inspect: () => {
-      throw createCapcliError("E_CONTRACT_VIOLATION", "inspect routes through TransportApp");
-    },
-    query: () => {
-      throw createCapcliError("E_CONTRACT_VIOLATION", "query routes through TransportApp");
-    },
     emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
     verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
     apply: () => runApplyVerb(store, ctx, opts, target),
@@ -113,11 +103,14 @@ export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, e
     const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
     return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
   }
-  if (parsed.verb === "mcp") throw createCapcliError("E_CONTRACT_VIOLATION", "mcp uses runCapcliMcpServer");
-  if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
+  if (parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through TransportApp/MCP`);
+  }
+  const routeVerb: LocalRouteVerb = parsed.verb;
+  if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
   const store = openEngineStore(ctx.storePath);
   try {
     if (opts.env !== undefined) assertEnvMatch(store, opts.env);
-    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
+    return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[routeVerb]();
   } finally {
     store.close();
   }
```

With this addendum applied alongside Parts 1–6, every import, call signature, FCIS layer boundary, limit constant, and remote RPC frame matches across all 6 packages and `docs/`.
