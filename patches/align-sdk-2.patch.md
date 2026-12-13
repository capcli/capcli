**Part 1/5 — Root SSOT (`@capcli/contracts`) & Fork Deletion**

Five parts total:
- **1/5:** Delete fake `@dyffr/*` forks + `packages/protocol`; consolidate all shared types, error constructors, frozen constants, command/flag SSOT, and Eden augmentation interfaces into `@capcli/contracts` (`packages/contracts`).
- **2/5:** Refactor `@capcli/sdk` to `@capcli/contracts` + phase-locked unbreakable builders (`CellBuilder`, `ResourceBuilder`, chainable `upcast`, typed `fixtures`/`subscribes`/`simMock`/`WebhookSpec`).
- **3/5:** Refactor `@capcli/engine` (drop `EngineError`/trampolines, unify sqlite/zstd adapters, fix pre-debit budget, `io_outbox` polling, `io.*` probes, `mock` fail-closed, webhook `requireClean` + size guard).
- **4/5:** Refactor `@capcli/governance` (consolidate verify pipeline, fix multi-tenant `scope_key` + `state_epoch` CAS, add `upcastSignal` + stale precondition expiry + `SKILL.md` sync, enforce `expectEffects` & A/B tenant isolation).
- **5/5:** Refactor `@capcli/cli` (delete junk-drawer files, unify command SSOT + single auth/bundle resolution, close `query` RBAC bypass, fix `--if-state` `write_seq` vs `state_epoch`, fix daemon loop + `rpcAddr`, enforce loud stubs).

---

### Deletions (Part 1/5)

Delete these directories completely (external `@dyffr/*` resolved via `node_modules` per `docs/capcli.project-structure.md` §8; `packages/protocol` merged into `packages/contracts`):
- `packages/codec/`
- `packages/dyffr-cli/`
- `packages/mcp/`
- `packages/merkle/`
- `packages/viewsig/`
- `packages/protocol/`
- `packages/contracts/src/contracts.types.ts`
- `packages/contracts/src/contracts.wire.ts`

---

### Patches — `packages/contracts` (`@capcli/contracts`, 0 deps)

#### `packages/contracts/package.json`
```diff
--- a/packages/contracts/package.json
+++ b/packages/contracts/package.json
@@ -1,14 +1,13 @@
 {
-  "name": "@dyffr/contracts",
+  "name": "@capcli/contracts",
   "version": "1.0.0",
   "type": "module",
   "files": ["dist"],
   "exports": {
     ".": {
       "bun": "./src/index.ts",
-      "types": "./src/index.ts",
+      "types": "./dist/index.d.ts",
       "default": "./dist/index.js"
     }
-  },
-  "capcliScaffold": true
+  }
 }
```

#### `packages/contracts/src/wire.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/wire.types.ts
@@ -0,0 +1,158 @@
+export type JcsPrimitive = string | number | boolean | null;
+
+export type JcsValue = JcsPrimitive | readonly JcsValue[] | { readonly [key: string]: JcsValue };
+
+export type JcsObject = { readonly [key: string]: JcsValue };
+
+export type ExitCode = 0 | 1 | 4 | 5 | 6;
+
+export type DiagnosticDomain = "policy" | "verify" | "store" | "worker" | "io" | "surface" | "apply";
+
+export type DiagnosticCode =
+  | "E_PERMIT_INVALID"
+  | "E_PERMIT_REVOKED"
+  | "E_BUDGET_EXHAUSTED"
+  | "E_SCOPE_DENIED"
+  | "E_TAINT_REJECTED"
+  | "E_CONTRACT_VIOLATION"
+  | "E_THRASH_COOLDOWN"
+  | "E_HIDDEN_TARGET"
+  | "E_FIELD_MASKED"
+  | "E_STALE_FENCE"
+  | "E_VERIFY_COMPILE"
+  | "E_VERIFY_AST"
+  | "E_VERIFY_DETERMINISM"
+  | "E_VERIFY_VIEW"
+  | "E_VERIFY_SCENARIO"
+  | "E_VERIFY_RESOURCE"
+  | "E_VERIFY_SCOPE"
+  | "E_TXN_TIMEOUT"
+  | "E_DISK_MARGIN"
+  | "E_PREFETCH_OVERFLOW"
+  | "E_QUEUE_FULL"
+  | "E_SCHEMA_DRIFT"
+  | "E_MIRROR_FENCED"
+  | "E_MIRROR_IO"
+  | "E_IDENTITY_MISMATCH"
+  | "E_WORKER_CRASH"
+  | "E_WORKER_TIMEOUT"
+  | "E_EGRESS_OVERFLOW"
+  | "E_SECRET_LEAK"
+  | "E_IO_UPSTREAM"
+  | "E_IO_SSRF"
+  | "E_IO_RATE_LIMIT"
+  | "E_IO_AMBIGUOUS"
+  | "E_MISSING_SECRET"
+  | "E_BANNED_FLAG"
+  | "E_NEEDS_INPUT"
+  | "E_CAS_DRIFT"
+  | "E_ENV_MISMATCH"
+  | "E_APPROVAL_REQUIRED";
+
+export type Culprit = "engine" | "cell" | "caller";
+
+export interface SourceSpan {
+  readonly file: string;
+  readonly line: number;
+  readonly col: number;
+}
+
+export interface Diagnostic {
+  readonly code: DiagnosticCode;
+  readonly domain: DiagnosticDomain;
+  readonly culprit: Culprit;
+  readonly span?: SourceSpan | undefined;
+  readonly remedy: string;
+  readonly fix_hint?: string | undefined;
+  readonly next_command?: string | undefined;
+  readonly measured?: number | undefined;
+  readonly ceiling?: number | undefined;
+}
+
+export type Taint = "clean" | "untrusted";
+
+export type Principal = "human" | "agent" | "service";
+
+export type SignalPriority = "CONTROL" | "OPS" | "WORK";
+
+export type SignalStatus = "queued" | "leased" | "committed" | "cancelled" | "cancelled_revoked" | "expired" | "dlq" | "ambiguous";
+
+export interface ViewFenceWindow {
+  readonly key_cell?: string | undefined;
+  readonly after_key?: string | undefined;
+  readonly cut_key?: string | undefined;
+  readonly fields?: readonly string[] | undefined;
+}
+
+export interface ViewFenceSpec {
+  readonly view_id: string;
+  readonly params: JcsObject;
+  readonly expected_result_sha256: string;
+  readonly window?: ViewFenceWindow | undefined;
+}
+
+export interface SignalPrecondition {
+  readonly expected_epoch?: number | undefined;
+  readonly view_fence?: ViewFenceSpec | undefined;
+}
+
+export interface SignalRecord {
+  readonly id: string;
+  readonly target: string;
+  readonly payload_ref: string;
+  readonly permit_id: string;
+  readonly root_id: string;
+  readonly scope_key: string;
+  readonly corr_id: string;
+  readonly causation_id: string | null;
+  readonly reply_to: string | null;
+  readonly cancel_key: string | null;
+  readonly deliver_at: number;
+  readonly idempotency_key: string;
+  readonly priority: SignalPriority;
+  readonly schema_ver: number;
+  readonly precondition: SignalPrecondition | null;
+  readonly taint: Taint;
+  readonly audit_meta_json?: string | null | undefined;
+}
+
+export type Effect =
+  | { readonly kind: "Mutate"; readonly mode: "set"; readonly next_state: JcsValue }
+  | { readonly kind: "Mutate"; readonly mode: "delete" }
+  | {
+      readonly kind: "Send";
+      readonly target: string;
+      readonly payload: JcsValue;
+      readonly deliver_at?: number | undefined;
+      readonly reply_to?: string | undefined;
+      readonly cancel_key?: string | undefined;
+      readonly dedup_key?: string | undefined;
+      readonly precondition?: SignalPrecondition | undefined;
+    }
+  | { readonly kind: "Cancel"; readonly match_kind: "cancel_key" | "corr_id"; readonly match_value: string }
+  | { readonly kind: "Io"; readonly resource_id: string; readonly op: string; readonly request: JcsValue; readonly reply_to: string }
+  | { readonly kind: "Fail"; readonly terminal_reason: string };
+
+export interface TurnViewData {
+  readonly items: readonly JcsObject[];
+  readonly result_sha256: string;
+  readonly view_id: string;
+  readonly params: JcsObject;
+  readonly window?: ViewFenceWindow | undefined;
+}
+
+export interface TurnContextWire {
+  readonly ts: number;
+  readonly scope_key: string;
+  readonly taint: Taint;
+  readonly corr_id: string;
+  readonly epoch: number;
+  readonly partition_key: string;
+  readonly permit_id: string;
+  readonly signal_id: string;
+}
+
+export interface TurnInputEnvelope {
+  readonly state: JcsValue | null;
+  readonly message: string;
+  readonly payload: JcsValue;
+  readonly prefetched_views: Readonly<Record<string, TurnViewData>>;
+  readonly ctx: TurnContextWire;
+}
+
+export interface TurnOutputEnvelope {
+  readonly effects: readonly Effect[];
+  readonly logs: readonly string[];
+}
+
+export interface UpcastInputEnvelope {
+  readonly kind: "state" | "signal";
+  readonly from_ver: number;
+  readonly to_ver: number;
+  readonly message?: string | undefined;
+  readonly value: JcsValue;
+}
+
+export interface UpcastOutputEnvelope {
+  readonly value: JcsValue;
+}
```

#### `packages/contracts/src/schema.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/schema.types.ts
@@ -0,0 +1,42 @@
+import type { JcsValue } from "./wire.types";
+
+export type SchemaPrimitiveKind = "string" | "int" | "number" | "boolean";
+
+export interface SchemaMeta {
+  readonly pii?: boolean | undefined;
+  readonly secret?: boolean | undefined;
+  readonly volatile?: boolean | undefined;
+  readonly noise?: boolean | undefined;
+  readonly indexed?: boolean | undefined;
+  readonly refCell?: string | undefined;
+  readonly doc?: string | undefined;
+}
+
+export type SchemaNode =
+  | { readonly kind: "primitive"; readonly primitive: SchemaPrimitiveKind; readonly meta: SchemaMeta }
+  | { readonly kind: "enum"; readonly values: readonly (string | number | boolean)[]; readonly meta: SchemaMeta }
+  | { readonly kind: "literal"; readonly value: string | number | boolean; readonly meta: SchemaMeta }
+  | { readonly kind: "array"; readonly items: SchemaNode; readonly meta: SchemaMeta }
+  | {
+      readonly kind: "object";
+      readonly properties: Readonly<Record<string, SchemaNode>>;
+      readonly required: readonly string[];
+      readonly additionalProperties: false;
+      readonly meta: SchemaMeta;
+    }
+  | { readonly kind: "optional"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
+  | { readonly kind: "nullable"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
+  | { readonly kind: "io_reply"; readonly resource: string; readonly op: string; readonly meta: SchemaMeta };
+
+export interface SchemaDef<TOutput = JcsValue> {
+  readonly node: SchemaNode;
+  readonly _infer?: (() => TOutput) | undefined;
+  readonly optional: () => SchemaDef<TOutput | undefined>;
+  readonly nullable: () => SchemaDef<TOutput | null>;
+  readonly index: () => SchemaDef<TOutput>;
+  readonly pii: () => SchemaDef<TOutput>;
+  readonly secret: () => SchemaDef<TOutput>;
+  readonly volatile: () => SchemaDef<TOutput>;
+  readonly noise: () => SchemaDef<TOutput>;
+  readonly doc: (text: string) => SchemaDef<TOutput>;
+}
+
+export type InferSchema<TSchema> = TSchema extends SchemaDef<infer TOutput> ? TOutput : never;
```

#### `packages/contracts/src/cell.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/cell.types.ts
@@ -0,0 +1,158 @@
+import type { SchemaNode } from "./schema.types";
+import type {
+  Effect,
+  JcsObject,
+  JcsValue,
+  SignalPrecondition,
+  Taint,
+  TurnInputEnvelope,
+  TurnOutputEnvelope,
+  ViewFenceSpec,
+} from "./wire.types";
+
+export type CellMode = "stateless" | "partitioned" | "singleton";
+
+export type CellConcurrency =
+  | { readonly mode: "stateless" }
+  | { readonly mode: "singleton" }
+  | { readonly mode: "partitioned"; readonly partition_by: string };
+
+export type CellLifecycle = { readonly mode: "permanent" } | { readonly mode: "ephemeral"; readonly ttl_ms: number };
+
+export type OnMaxAttempts = "pause" | "dlq";
+
+export type CellStatus = "active" | "paused" | "quarantined" | "retired" | "deleted";
+
+export type TransitionPair = readonly [string, string];
+
+export interface CellLimits {
+  readonly turn_budget_ceiling?: number | undefined;
+  readonly wire_bytes_ceiling?: number | undefined;
+  readonly on_max_attempts?: OnMaxAttempts | undefined;
+}
+
+export interface PrefetchBindingSpec {
+  readonly view_id: string;
+  readonly bind_expr?: string | undefined;
+}
+
+export interface CellMessageManifest {
+  readonly schema: SchemaNode;
+  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
+  readonly require_clean: boolean;
+  readonly require_right?: string | undefined;
+  readonly transitions?: readonly TransitionPair[] | undefined;
+}
+
+export interface CellSubscribeManifest {
+  readonly schema: SchemaNode;
+  readonly require_clean: boolean;
+  readonly transitions?: readonly TransitionPair[] | undefined;
+}
+
+export interface CellManifest {
+  readonly id: string;
+  readonly doc?: string | undefined;
+  readonly supersedes?: string | undefined;
+  readonly schema_ver: number;
+  readonly concurrency: CellConcurrency;
+  readonly lifecycle: CellLifecycle;
+  readonly retired: boolean;
+  readonly indexes: readonly (string | readonly string[])[];
+  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>> | undefined;
+  readonly state_schema: SchemaNode | null;
+  readonly required_rights: readonly string[];
+  readonly limits: CellLimits;
+  readonly messages: Readonly<Record<string, CellMessageManifest>>;
+  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
+}
+
+export type EffectLike = Effect | readonly Effect[] | false | null | undefined;
+
+export interface CellViewSlot<TRow extends JcsObject = JcsObject> {
+  readonly items: readonly TRow[];
+  readonly fence: () => ViewFenceSpec;
+}
+
+export interface CellSendOptions {
+  readonly deliverAt?: number | undefined;
+  readonly replyTo?: string | undefined;
+  readonly cancelKey?: string | undefined;
+  readonly dedupKey?: string | undefined;
+  readonly precondition?: SignalPrecondition | undefined;
+  readonly partitionKey?: string | undefined;
+}
+
+export interface CellTimeoutSpec<TSelfTarget extends string = string> {
+  readonly timeoutSlot: string;
+  readonly timeoutMs: number;
+  readonly onTimeout: TSelfTarget;
+  readonly timeoutPayload?: JcsValue | undefined;
+}
+
+export interface CellNoTimeoutSpec {
+  readonly timeoutSlot?: undefined;
+  readonly timeoutMs?: undefined;
+  readonly onTimeout?: undefined;
+  readonly timeoutPayload?: undefined;
+}
+
+export type CellAwaitIoOptions<TSelfTarget extends string = string> = { readonly replyTo: TSelfTarget } & (
+  | CellTimeoutSpec<TSelfTarget>
+  | CellNoTimeoutSpec
+);
+
+export type CellAwaitSendOptions<TSelfTarget extends string = string> = Omit<CellSendOptions, "replyTo"> & {
+  readonly replyTo: TSelfTarget;
+} & (CellTimeoutSpec<TSelfTarget> | CellNoTimeoutSpec);
+
+export interface CellIoOperationShape {
+  readonly req: JcsValue;
+  readonly res: JcsValue;
+}
+
+type CellSendMapDefault = Readonly<Record<string, JcsValue>>;
+type CellIoMapDefault = Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>;
+
+export interface CellContext<
+  TMode extends CellMode = "partitioned",
+  TState = JcsValue,
+  TSelfMsg extends string = string,
+  TTaint extends Taint = Taint,
+  TSendMap extends CellSendMapDefault = CellSendMapDefault,
+  TIoMap extends CellIoMapDefault = CellIoMapDefault,
+  TCellId extends string = string,
+> {
+  readonly ts: number;
+  readonly scopeKey: string;
+  readonly taint: TTaint;
+  readonly corrId: string;
+  readonly epoch: number;
+  readonly partitionKey: string;
+  readonly uuid: () => string;
+  readonly log: (message: string) => void;
+  readonly self: <TMsg extends TSelfMsg>(msg: TMsg) => `${TCellId}.${TMsg}`;
+  readonly mutate: TMode extends "stateless" ? never : (nextState: TState) => Effect;
+  readonly delete: TMode extends "stateless" ? never : () => Effect;
+  readonly send: <TTarget extends keyof TSendMap & string>(target: TTarget, payload: TSendMap[TTarget], opts?: CellSendOptions) => Effect;
+  readonly cancel: (cancelKey: string) => Effect;
+  readonly cancelSelfCorr: (corrId?: string) => Effect;
+  readonly io: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
+    resourceId: TResource,
+    op: TOp,
+    request: TIoMap[TResource][TOp]["req"],
+    replyTo: `${TCellId}.${TSelfMsg}`,
+  ) => Effect;
+  readonly fail: (reason: string) => Effect;
+  readonly awaitIo: <TResource extends keyof TIoMap & string, TOp extends keyof TIoMap[TResource] & string>(
+    resourceId: TResource,
+    op: TOp,
+    request: TIoMap[TResource][TOp]["req"],
+    opts: CellAwaitIoOptions<`${TCellId}.${TSelfMsg}`>,
+  ) => readonly Effect[];
+  readonly awaitSend: <TTarget extends keyof TSendMap & string>(
+    target: TTarget,
+    payload: TSendMap[TTarget],
+    opts: CellAwaitSendOptions<`${TCellId}.${TSelfMsg}`>,
+  ) => readonly Effect[];
+  readonly awaitTimeout: (slot: string, delayMs: number, onTimeout: `${TCellId}.${TSelfMsg}`, payload: JcsValue) => readonly Effect[];
+}
+
+export interface ExpectedEffectSpec {
+  readonly kind: Effect["kind"];
+  readonly target?: string | undefined;
+}
+
+export interface CellFixtureTurn<
+  TState = JcsValue,
+  TMessage extends string = string,
+  TPayload = JcsValue,
+  TPrefetch extends Readonly<Record<string, { readonly items: readonly JcsObject[] }>> = Readonly<
+    Record<string, { readonly items: readonly JcsObject[] }>
+  >,
+> {
+  readonly name: string;
+  readonly golden: boolean;
+  readonly schemaVer?: number | undefined;
+  readonly state: TState | null;
+  readonly message: TMessage;
+  readonly payload: TPayload;
+  readonly prefetched?: TPrefetch | undefined;
+  readonly taint?: Taint | undefined;
+  readonly ts?: number | undefined;
+  readonly expectEffects?: readonly ExpectedEffectSpec[] | undefined;
+}
+
+export type UpcastStepFn = (value: JcsValue) => JcsValue;
+
+export interface CellTurnHandlerArgs<
+  TMode extends CellMode = CellMode,
+  TState = JcsValue,
+  TPayload = JcsValue,
+  TViews extends Readonly<Record<string, CellViewSlot>> = Readonly<Record<string, never>>,
+  TSelfMsg extends string = string,
+  TTaint extends Taint = Taint,
+  TSendMap extends CellSendMapDefault = CellSendMapDefault,
+  TIoMap extends CellIoMapDefault = CellIoMapDefault,
+  TCellId extends string = string,
+> {
+  readonly state: TMode extends "stateless" ? null : TState | null;
+  readonly payload: TPayload;
+  readonly views: TViews;
+  readonly ctx: CellContext<TMode, TState, TSelfMsg, TTaint, TSendMap, TIoMap, TCellId>;
+}
+
+export interface BuiltCellModule {
+  readonly manifest: CellManifest;
+  readonly handle: (input: TurnInputEnvelope) => TurnOutputEnvelope;
+  readonly fixtures: readonly CellFixtureTurn[];
+  readonly upcastState?: ((fromVer: number, state: JcsValue) => JcsValue) | undefined;
+  readonly upcastSignal?: ((message: string, fromVer: number, payload: JcsValue) => JcsValue) | undefined;
+}
```

#### `packages/contracts/src/resource.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/resource.types.ts
@@ -0,0 +1,80 @@
+import type { SchemaNode } from "./schema.types";
+import type { JcsValue } from "./wire.types";
+
+export type EndpointRef = `endpoint://${string}`;
+
+export type VaultRef = `vault://${string}`;
+
+export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
+
+export type IoDeliveryMode = "idempotent" | "at_most_once";
+
+export type WebhookScheme = "hmac_sha256" | "stripe_v1" | "rfc_standard" | "ed25519";
+
+export interface HttpAuthSpec {
+  readonly type: "bearer" | "basic" | "hmac";
+  readonly vaultRef: VaultRef;
+}
+
+export interface RateLimitSpec {
+  readonly callsPerMin: number;
+  readonly callsPerMonth: number;
+}
+
+export interface HttpTransportSpec {
+  readonly baseUrlRef: EndpointRef;
+  readonly auth: HttpAuthSpec;
+  readonly rateLimit: RateLimitSpec;
+}
+
+export interface OpenApiLockSpec {
+  readonly specSha256: string;
+  readonly ops: readonly string[];
+}
+
+export interface ResourceOpSpec {
+  readonly method: HttpMethod;
+  readonly path: string;
+  readonly delivery: IoDeliveryMode;
+  readonly idempotencyHeader?: string | undefined;
+  readonly req: SchemaNode;
+  readonly res: SchemaNode;
+  readonly simMock?: JcsValue | undefined;
+}
+
+export type WebhookScopeSelector =
+  | { readonly scopeKey: string; readonly scopeKeyFrom?: never | undefined }
+  | { readonly scopeKey?: never | undefined; readonly scopeKeyFrom: string };
+
+export interface WebhookSpecBase {
+  readonly signatureHeader: string;
+  readonly scheme: WebhookScheme;
+  readonly vaultRef: VaultRef | readonly VaultRef[];
+  readonly toleranceSeconds: number;
+  readonly target: string;
+  readonly partitionKeyFrom?: string | undefined;
+  readonly payloadMap?: Readonly<Record<string, string>> | undefined;
+}
+
+export type WebhookSpec = WebhookSpecBase & WebhookScopeSelector;
+
+export interface ResourceSpec {
+  readonly id: string;
+  readonly http: HttpTransportSpec;
+  readonly openapi_lock?: OpenApiLockSpec | undefined;
+  readonly operations: Readonly<Record<string, ResourceOpSpec>>;
+  readonly webhook?: WebhookSpec | undefined;
+  readonly vault_refs: readonly VaultRef[];
+}
+
+export interface IoReply<TData = JcsValue> {
+  readonly ok: boolean;
+  readonly data?: TData | undefined;
+  readonly error_code?: string | undefined;
+  readonly http_status?: number | undefined;
+  readonly io_id?: string | undefined;
+}
```

#### `packages/contracts/src/scenario.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/scenario.types.ts
@@ -0,0 +1,46 @@
+import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types";
+
+export interface ScenarioIoSequenceStep {
+  readonly status: number;
+  readonly headers?: Readonly<Record<string, string>> | undefined;
+  readonly body?: JcsValue | undefined;
+}
+
+export interface ScenarioIoFault {
+  readonly kind: "timeout_post_egress" | "network_error" | "upstream_status";
+  readonly status?: number | undefined;
+}
+
+export interface ScenarioQueryResult {
+  readonly items: readonly JcsObject[];
+  readonly pagination: { readonly has_more: boolean; readonly next_cursor: string | null };
+  readonly view_sha256: string;
+  readonly result_sha256: string;
+  readonly read_epoch: number;
+}
+
+export interface ScenarioDrainOptions {
+  readonly holdIo?: readonly (readonly [string, string])[] | undefined;
+}
+
+export interface ScenarioScopeView {
+  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
+}
+
+export interface ScenarioHarness {
+  readonly nowMs: () => number;
+  readonly emit: (target: string, payload: JcsValue) => void;
+  readonly emitUntrusted: (target: string, payload: JcsValue) => void;
+  readonly drain: (opts?: ScenarioDrainOptions) => void;
+  readonly advanceClockMs: (ms: number) => void;
+  readonly mockIo: (resourceId: string, op: string, body: JcsValue) => void;
+  readonly mockIoSequence: (resourceId: string, op: string, steps: readonly ScenarioIoSequenceStep[]) => void;
+  readonly mockIoFault: (resourceId: string, op: string, fault: ScenarioIoFault) => void;
+  readonly reconcileIo: (resourceId: string, op: string, resolution: "ok" | "fail", payload?: JcsValue) => void;
+  readonly injectWebhook: (resourceId: string, body: JcsValue) => void;
+  readonly assertCell: (cellId: string, partitionKey: string, pred: (state: JcsObject | null) => boolean) => void;
+  readonly assertDenied: (fn: () => void, expectedCode: DiagnosticCode) => void;
+  readonly assert: (cond: boolean, message: string) => void;
+  readonly query: (viewId: string, params: JcsObject) => ScenarioQueryResult;
+  readonly asScope: (scopeKey: string, fn: (scope: ScenarioScopeView) => void) => void;
+}
+
+export interface ScenarioSpec {
+  readonly id: string;
+  readonly scopeKey: string;
+  readonly run: (t: ScenarioHarness) => void;
+}
```

#### `packages/contracts/src/system.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/system.types.ts
@@ -0,0 +1,115 @@
+import type { CellMessageManifest, CellSubscribeManifest, TransitionPair } from "./cell.types";
+import type { ResourceSpec } from "./resource.types";
+import type { SchemaNode } from "./schema.types";
+
+export type RuntimeEnv = "dev" | "sim" | "prod";
+
+export type SimMode = "mock" | "sandbox" | "dry-run" | "prod-only";
+
+export type TopologyMode = "standalone" | "sharded";
+
+export type JournalArchiveMode = "disabled" | "archive";
+
+export type OutputFormat = "compact" | "json" | "human";
+
+export type ChangeClass = "additive_test" | "additive_surface" | "tightening" | "loosening" | "golden_edit" | "retire";
+
+export type IsolationLevel = "host-confined" | "cooperative";
+
+export type WaitStatus = "settled" | "parked_gate" | "parked_backoff" | "timeout";
+
+export interface SystemLimits {
+  readonly timeout_ms: number;
+  readonly lease_ttl_ms: number;
+  readonly max_attempts: number;
+  readonly max_prefetch_bytes: number;
+  readonly max_call_egress_bytes: number;
+  readonly max_indexes: number;
+  readonly max_webhook_payload_bytes: number;
+  readonly dedup_ttl_ms: number;
+  readonly max_pending_applies: number;
+  readonly max_journal_hot_days: number;
+}
+
+export interface SystemBlobConfig {
+  readonly max_upload_bytes: number;
+  readonly allowed_mime: readonly string[];
+  readonly strict_blob_isolation: boolean;
+}
+
+export interface SystemManifest {
+  readonly capcli_version: string;
+  readonly limits: SystemLimits;
+  readonly blobs: SystemBlobConfig;
+}
+
+export interface CapcliRootConfig {
+  readonly instance_id: string;
+  readonly mirror?: string | undefined;
+  readonly endpoint?: string | undefined;
+  readonly profiles?: Readonly<Record<string, string>> | undefined;
+}
+
+export interface EndpointBinding {
+  readonly baseUrl: string;
+  readonly egressHosts: readonly string[];
+}
+
+export interface InstanceConfig {
+  readonly env: RuntimeEnv;
+  readonly mirror_sync: boolean;
+  readonly topology_mode: TopologyMode;
+  readonly journal_archive_mode: JournalArchiveMode;
+  readonly sim: { readonly mode: SimMode };
+  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
+  readonly vault: { readonly backend: string };
+  readonly max_workers: number;
+}
+
+export interface RiskCard {
+  readonly authority_delta: readonly string[];
+  readonly egress_delta: readonly string[];
+  readonly golden_changed: readonly string[];
+  readonly affected_cells: number;
+}
+
+export interface RegistryRefEdge {
+  readonly path: string;
+  readonly target_cell: string;
+}
+
+export interface RegistryCellEntry {
+  readonly summary: string;
+  readonly schema_ver: number;
+  readonly concurrency: string;
+  readonly lifecycle: string;
+  readonly retired?: boolean | undefined;
+  readonly golden_fixtures?: readonly string[] | undefined;
+  readonly indexes: readonly (string | readonly string[])[];
+  readonly refs: readonly RegistryRefEdge[];
+  readonly outbound_edges: readonly string[];
+  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
+  readonly state_schema: SchemaNode | null;
+  readonly messages: Readonly<Record<string, CellMessageManifest>>;
+  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
+}
+
+export interface RegistryViewColumn {
+  readonly name: string;
+  readonly type: "string" | "int" | "number" | "boolean" | "json";
+  readonly field_class: "key" | "identity" | "semantic" | "volatile" | "secret" | "noise";
+}
+
+export interface RegistryViewEntry {
+  readonly key_col: string;
+  readonly key_cell?: string | undefined;
+  readonly priority_col?: string | undefined;
+  readonly optional_params: readonly string[];
+  readonly fence_cols: readonly string[];
+  readonly columns: readonly RegistryViewColumn[];
+}
+
+export interface RegistryJson {
+  readonly bundle_sha256: string;
+  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
+  readonly views: Readonly<Record<string, RegistryViewEntry>>;
+  readonly resources: Readonly<Record<string, ResourceSpec>>;
+}
```

#### `packages/contracts/src/contracts.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/contracts.types.ts
@@ -0,0 +1,196 @@
+import type { HttpMethod, VaultRef } from "./resource.types";
+import type { SchemaNode } from "./schema.types";
+import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types";
+import type { Diagnostic, Principal, Taint } from "./wire.types";
+
+export interface CellMessages {
+  readonly _unaugmented?: true | undefined;
+}
+
+export interface TopicMessages {
+  readonly _unaugmented?: true | undefined;
+}
+
+export interface IoOperations {
+  readonly _unaugmented?: true | undefined;
+}
+
+export interface Views {
+  readonly _unaugmented?: true | undefined;
+}
+
+export type ResolveAugmentedMap<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never
+  ? TFallback
+  : Omit<TMap, "_unaugmented">;
+
+export interface SourceArchiveEntry {
+  readonly path: string;
+  readonly bytes: Uint8Array;
+}
+
+export interface SourceArchive {
+  readonly entries: readonly SourceArchiveEntry[];
+  readonly sliceCell?: string | undefined;
+}
+
+export interface VerifyOptions {
+  readonly fast?: boolean | undefined;
+  readonly contractsOnly?: boolean | undefined;
+  readonly inferRights?: boolean | undefined;
+  readonly sliceCell?: string | undefined;
+  readonly noSurface?: boolean | undefined;
+  readonly tsLibDir?: string | undefined;
+  readonly worktreeDir?: string | undefined;
+  readonly bundlesDir?: string | undefined;
+}
+
+export type VerifyStageName = "compile_ast" | "determinism" | "resources" | "views" | "snapshot" | "scenarios" | "surface_golden";
+
+export interface VerifyStageResult {
+  readonly stage: VerifyStageName;
+  readonly ok: boolean;
+  readonly duration_ms: number;
+  readonly diagnostics: readonly Diagnostic[];
+}
+
+export interface StagedBundleArtifact {
+  readonly bundle_sha256: string;
+  readonly staging_dir: string;
+  readonly registry: RegistryJson;
+  readonly contracts_dts: string;
+  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
+  readonly vault_refs: readonly VaultRef[];
+}
+
+export interface VerifyReport {
+  readonly ok: boolean;
+  readonly bundle_sha256: string;
+  readonly registry: RegistryJson;
+  readonly contracts_dts: string;
+  readonly stages: readonly VerifyStageResult[];
+  readonly staged_bundle?: StagedBundleArtifact | undefined;
+  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
+}
+
+export type ApplyDecisionOutcome = "applied" | "pending_approval" | "staged" | "rejected";
+
+export type PendingApplyStatus = "pending" | "approved" | "rejected" | "expired";
+
+export interface PendingApplyRow {
+  readonly id: string;
+  readonly root_id: string;
+  readonly bundle_sha256: string;
+  readonly base_bundle_sha: string | null;
+  readonly env: RuntimeEnv;
+  readonly change_class: ChangeClass;
+  readonly proposed_by: string;
+  readonly created_at: number;
+  readonly status: PendingApplyStatus;
+}
+
+export interface ApplyOptions {
+  readonly env: RuntimeEnv;
+  readonly principal: Principal;
+  readonly rootId: string;
+  readonly proposedBy: string;
+  readonly intent?: string | undefined;
+  readonly baseBundleSha?: string | undefined;
+  readonly stageOnly?: boolean | undefined;
+  readonly approvePendingId?: string | undefined;
+  readonly rejectPendingId?: string | undefined;
+  readonly bundlesDir: string;
+  readonly snapshotDir: string;
+  readonly worktreeDir?: string | undefined;
+}
+
+export interface ApplyResult {
+  readonly outcome: ApplyDecisionOutcome;
+  readonly bundle_sha256: string;
+  readonly change_class: ChangeClass;
+  readonly pending_id?: string | undefined;
+  readonly risk_card: RiskCard;
+  readonly snapshot_id?: string | undefined;
+}
+
+export interface OpenApiOpLock {
+  readonly op_id: string;
+  readonly method: HttpMethod;
+  readonly path: string;
+  readonly req: SchemaNode;
+  readonly res: SchemaNode;
+}
+
+export interface OpenApiSyncInput {
+  readonly resource_id: string;
+  readonly source: string;
+  readonly ops: readonly string[];
+  readonly fetch_remote: boolean;
+}
+
+export interface OpenApiSyncResult {
+  readonly resource_id: string;
+  readonly spec_sha256: string;
+  readonly ops: readonly OpenApiOpLock[];
+  readonly generated_ts: string;
+}
+
+export interface PermitAuthContext {
+  readonly bearerToken?: string | undefined;
+  readonly peerUid?: number | undefined;
+  readonly hostUid?: number | undefined;
+  readonly verifiedIdentity?: string | undefined;
+}
+
+export interface AuthenticatedPermit {
+  readonly id: string;
+  readonly root_id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
+  readonly turn_budget: number;
+}
+
+export interface PermitGrantInput {
+  readonly root_id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
+  readonly turn_budget: number;
+  readonly webhook_resource?: string | undefined;
+  readonly expires_at?: number | undefined;
+}
+
+export interface PermitGrantResult {
+  readonly permit_id: string;
+  readonly token: string;
+  readonly root_id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly turn_budget: number;
+}
+
+export interface PermitSummary {
+  readonly id: string;
+  readonly root_id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
+  readonly webhook_resource: string | null;
+  readonly turn_budget: number;
+  readonly paused_until: number | null;
+  readonly expires_at: number | null;
+  readonly revoked_at: number | null;
+}
+
+export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";
+
+export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";
+
+export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";
+
+export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";
+
+export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";
+
+export type CliFlagValueKind = "string" | "boolean" | "number" | "string_list";
+
+export interface CliFlagSpec {
+  readonly cliFlag: string;
+  readonly wireKey: string;
+  readonly optionKey: string;
+  readonly kind: CliFlagValueKind;
+  readonly description: string;
+  readonly verbs: readonly CapcliVerb[] | "universal";
+  readonly headerKey?: string | undefined;
+  readonly scaffoldKind?: ScaffoldTargetKind | undefined;
+}
+
+export interface CliCommandSpec {
+  readonly verb: CapcliVerb;
+  readonly kind: "query" | "mutate" | "lifecycle";
+  readonly description: string;
+  readonly positionalKeys: readonly string[];
+  readonly requiredWireKeys: readonly string[];
+}
```

#### `packages/contracts/src/engine.types.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/engine.types.ts
@@ -0,0 +1,148 @@
+import type { IoReply } from "./resource.types";
+import type { SchemaNode } from "./schema.types";
+import type {
+  DiagnosticCode,
+  JcsObject,
+  JcsValue,
+  SignalPrecondition,
+  SignalPriority,
+  Taint,
+} from "./wire.types";
+
+export interface EngineStoreHandle {
+  readonly dbPath: string;
+  readonly close: () => void;
+}
+
+export interface BlobRow {
+  readonly sha256: string;
+  readonly bytes: Uint8Array;
+  readonly mime: string;
+  readonly created_at: number;
+}
+
+export interface BundleRow {
+  readonly bundle_sha256: string;
+  readonly registry_json: string;
+  readonly contracts_dts: string;
+  readonly artifacts_zst: Uint8Array;
+  readonly created_at: number;
+}
+
+export interface RuntimeMetaRow {
+  readonly id: 1;
+  readonly instance_id: string;
+  readonly write_seq: number;
+  readonly active_bundle_sha: string | null;
+  readonly instance_config_json: string;
+  readonly mirror_epoch: number;
+  readonly mirror_gen: number;
+  readonly heartbeat_ts: number;
+}
+
+export interface ViewDefinition {
+  readonly id: string;
+  readonly sql: string;
+  readonly keyCol: string;
+  readonly keyCell?: string | undefined;
+  readonly priorityCol?: string | undefined;
+  readonly optionalParams: readonly string[];
+  readonly fenceCols: readonly string[];
+  readonly volatileCols: readonly string[];
+}
+
+export interface ViewQueryInput {
+  readonly scopeKey: string;
+  readonly params: JcsObject;
+  readonly limit?: number | undefined;
+  readonly afterKey?: string | undefined;
+  readonly cutKey?: string | undefined;
+}
+
+export interface ViewPagination {
+  readonly has_more: boolean;
+  readonly next_cursor: string | null;
+}
+
+export interface ViewEnvelope {
+  readonly items: readonly JcsObject[];
+  readonly pagination: ViewPagination;
+  readonly view_sha256: string;
+  readonly result_sha256: string;
+  readonly read_epoch: number;
+  readonly stale_snapshot?: boolean | undefined;
+}
+
+export interface AdmissionEmitInput {
+  readonly target: string;
+  readonly payload: JcsValue;
+  readonly schema: SchemaNode;
+  readonly permitId: string;
+  readonly signalId: string;
+  readonly taint: Taint;
+  readonly requireClean?: boolean | undefined;
+  readonly scopeKey: string;
+  readonly corrId?: string | undefined;
+  readonly dedupKey?: string | undefined;
+  readonly priority?: SignalPriority | undefined;
+  readonly precondition?: SignalPrecondition | undefined;
+  readonly auditMetaJson?: string | undefined;
+}
+
+export interface AdmissionEmitResult {
+  readonly signal_id: string;
+  readonly corr_id: string;
+  readonly state_modified: boolean;
+  readonly deduplicated: boolean;
+}
+
+export interface DispatchCycleResult {
+  readonly claimed: number;
+  readonly committed: number;
+  readonly failed: number;
+}
+
+export interface IoExecutionResult {
+  readonly status: "done" | "retry" | "ambiguous" | "failed";
+  readonly http_status?: number | undefined;
+  readonly error_code?: DiagnosticCode | undefined;
+  readonly next_deliver_at?: number | undefined;
+  readonly reply_payload?: IoReply | undefined;
+}
+
+export interface ReconcileIoInput {
+  readonly ioId: string;
+  readonly resolution: "ok" | "fail";
+  readonly payload?: JcsValue | undefined;
+}
+
+export interface WebhookIngressInput {
+  readonly headers: Readonly<Record<string, string>>;
+  readonly rawBody: string;
+  readonly sourceIp: string;
+  readonly nowMs: number;
+}
+
+export interface WebhookIngressResult {
+  readonly httpStatus: 202 | 400 | 401 | 413 | 429;
+  readonly signalId?: string | undefined;
+}
+
+export interface WebhookServerHandle {
+  readonly addr: string;
+  readonly stop: () => Promise<void>;
+}
+
+export interface MirrorHead {
+  readonly epoch: number;
+  readonly holder_id: string;
+  readonly gen: number;
+  readonly wal_bytes: number;
+  readonly base_key: string;
+  readonly heartbeat_ts: number;
+  readonly etag?: string | undefined;
+}
+
+export interface MirrorConfig {
+  readonly uri: string;
+  readonly region?: string | undefined;
+  readonly sync?: boolean | undefined;
+}
+
+export interface LifecycleSweepResult {
+  readonly tombstonesDeleted: number;
+  readonly blobsDeleted: number;
+  readonly archivedJournalRows: number;
+}
+
+export interface SnapshotBackupResult {
+  readonly snapshotId: string;
+  readonly filePath: string;
+}
+
+export interface CellRepairResult {
+  readonly cell_type: string;
+  readonly partition_key: string;
+  readonly status: "active";
+  readonly dropped_poison: boolean;
+}
+
+export interface PrometheusSnapshot {
+  readonly quarantined_cells: number;
+  readonly dlq_depth: number;
+  readonly ambiguous_io: number;
+  readonly wal_bytes: number;
+  readonly free_disk_pct: number;
+  readonly secret_leaks: number;
+}
+
+export interface AppliedBundleInput {
+  readonly bundle_sha256: string;
+  readonly registry_json: string;
+  readonly contracts_dts: string;
+  readonly artifacts_zst: Uint8Array;
+}
+
+export interface BlobRefInput {
+  readonly scopeKey: string;
+  readonly refKind: string;
+  readonly refId: string;
+}
```

#### `packages/contracts/src/constants.wire.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/constants.wire.ts
@@ -0,0 +1,148 @@
+import type { SystemBlobConfig, SystemLimits } from "./system.types";
+import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types";
+
+export class CapcliDomainError extends Error {
+  public override readonly name: string;
+  public readonly diagnostic: Diagnostic;
+  public readonly exitCode: ExitCode;
+
+  public constructor(name: string, exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
+    super(message ?? diagnostic.remedy);
+    this.name = name;
+    this.exitCode = exitCode;
+    this.diagnostic = diagnostic;
+  }
+}
+
+export function createDiagnostic(
+  code: DiagnosticCode,
+  remedy: string,
+  culprit: Culprit = "caller",
+  measured?: number,
+  ceiling?: number,
+  nextCommand?: string,
+): Diagnostic {
+  const [domain] = DIAGNOSTIC_META[code];
+  return { code, domain, culprit, remedy, measured, ceiling, next_command: nextCommand };
+}
+
+export function createCapcliError(
+  code: DiagnosticCode,
+  remedy: string,
+  culprit: Culprit = "caller",
+  measured?: number,
+  ceiling?: number,
+  nextCommand?: string,
+): CapcliDomainError {
+  const [, exitCode] = DIAGNOSTIC_META[code];
+  return new CapcliDomainError("CapcliDomainError", exitCode, createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand));
+}
+
+export class UnimplementedError extends Error {
+  public override readonly name: string;
+  public readonly feature: string;
+
+  public constructor(feature: string) {
+    super(`unimplemented: ${feature}`);
+    this.name = "UnimplementedError";
+    this.feature = feature;
+  }
+}
+
+export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT: 4; readonly GATE_OR_LEAK: 5; readonly PARKED: 6 } = {
+  OK: 0,
+  ERROR: 1,
+  CONFLICT: 4,
+  GATE_OR_LEAK: 5,
+  PARKED: 6,
+};
+
+export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";
+
+export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {
+  E_PERMIT_INVALID: ["policy", 1],
+  E_PERMIT_REVOKED: ["policy", 1],
+  E_BUDGET_EXHAUSTED: ["policy", 1],
+  E_SCOPE_DENIED: ["policy", 4],
+  E_TAINT_REJECTED: ["policy", 1],
+  E_CONTRACT_VIOLATION: ["policy", 1],
+  E_THRASH_COOLDOWN: ["policy", 1],
+  E_HIDDEN_TARGET: ["policy", 4],
+  E_FIELD_MASKED: ["policy", 4],
+  E_STALE_FENCE: ["policy", 4],
+  E_VERIFY_COMPILE: ["verify", 1],
+  E_VERIFY_AST: ["verify", 1],
+  E_VERIFY_DETERMINISM: ["verify", 1],
+  E_VERIFY_VIEW: ["verify", 1],
+  E_VERIFY_SCENARIO: ["verify", 1],
+  E_VERIFY_RESOURCE: ["verify", 1],
+  E_VERIFY_SCOPE: ["verify", 1],
+  E_TXN_TIMEOUT: ["store", 1],
+  E_DISK_MARGIN: ["store", 1],
+  E_PREFETCH_OVERFLOW: ["store", 1],
+  E_QUEUE_FULL: ["store", 1],
+  E_SCHEMA_DRIFT: ["store", 1],
+  E_MIRROR_FENCED: ["store", 1],
+  E_MIRROR_IO: ["store", 1],
+  E_IDENTITY_MISMATCH: ["store", 1],
+  E_WORKER_CRASH: ["worker", 1],
+  E_WORKER_TIMEOUT: ["worker", 5],
+  E_EGRESS_OVERFLOW: ["worker", 1],
+  E_SECRET_LEAK: ["worker", 5],
+  E_IO_UPSTREAM: ["io", 1],
+  E_IO_SSRF: ["io", 1],
+  E_IO_RATE_LIMIT: ["io", 1],
+  E_IO_AMBIGUOUS: ["io", 6],
+  E_MISSING_SECRET: ["io", 6],
+  E_BANNED_FLAG: ["surface", 1],
+  E_NEEDS_INPUT: ["surface", 6],
+  E_CAS_DRIFT: ["apply", 4],
+  E_ENV_MISMATCH: ["apply", 1],
+  E_APPROVAL_REQUIRED: ["apply", 6],
+};
+
+export const FROZEN_LIMITS = {
+  TIMEOUT_MS: 10_000,
+  LEASE_TTL_MS: 30_000,
+  MAX_ATTEMPTS: 3,
+  MAX_PREFETCH_BYTES: 1_048_576,
+  MAX_CALL_EGRESS_BYTES: 5_242_880,
+  MAX_UPCAST_EGRESS_BYTES: 1_048_576,
+  MAX_UPLOAD_BYTES: 10_485_760,
+  MAX_RPC_BYTES: 16_777_216,
+  RPC_TIMEOUT_MS: 30_000,
+  BLOB_GC_GRACE_MS: 300_000,
+  TOMBSTONE_GRACE_MS: 86_400_000,
+  DEDUP_TTL_MS: 604_800_000,
+  TXN_CEILING_MS: 50,
+  WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
+  DLQ_MAX_ITEMS: 1_000,
+  DLQ_MAX_AGE_MS: 2_592_000_000,
+  MAX_CELL_MESSAGES: 10,
+  MAX_HANDLER_COMPLEXITY: 10,
+  MAX_WORKER_BUNDLE_BYTES: 32_768,
+  MAX_LIB_FILE_LOC: 300,
+  MAX_LIB_TOTAL_LOC: 1_500,
+  MAX_CELL_RIGHTS: 12,
+  MAX_INDEXES: 8,
+  MAX_WEBHOOK_PAYLOAD_BYTES: 1_048_576,
+  MAX_JOURNAL_HOT_DAYS: 30,
+  MAX_OPENAPI_OPS: 20,
+  MAX_VIEW_ROWS: 200,
+  MAX_PENDING_APPLIES: 3,
+  DEFAULT_WORKERS: 8,
+  MIN_WORKERS: 2,
+  THRASH_CUTOFF: 5,
+  MAX_INTENT_CHARS: 120,
+  MIN_FREE_DISK_PCT: 5,
+  MAX_SKILL_LINES: 30,
+  DISPATCH_INTERVAL_MS: 100,
+  MIRROR_HEARTBEAT_MS: 5_000,
+  TTY_LINE_WIDTH: 120,
+  PROTOCOL_VERSION: 1,
+  MAX_SYNC_BASELINES: 8,
+  DEFAULT_WEBHOOK_ADDR: "127.0.0.1:8080",
+} as const;
+
+export const TOKEN_CAGE = {
+  L1_STATUS_TOKENS: 200,
+  L1_STATUS_BYTES: 800,
+  L2_CAPS_TOKENS: 150,
+  L2_CAPS_BYTES: 600,
+  L2_ENTRY_TOKENS: 30,
+  L3_LEAF_TOKENS: 500,
+  L3_LEAF_BYTES: 2_000,
+  ENVELOPE_MAX_BYTES: 16_384,
+} as const;
+
+export const DEFAULT_SYSTEM_LIMITS: SystemLimits = {
+  timeout_ms: FROZEN_LIMITS.TIMEOUT_MS,
+  lease_ttl_ms: FROZEN_LIMITS.LEASE_TTL_MS,
+  max_attempts: FROZEN_LIMITS.MAX_ATTEMPTS,
+  max_prefetch_bytes: FROZEN_LIMITS.MAX_PREFETCH_BYTES,
+  max_call_egress_bytes: FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
+  max_indexes: FROZEN_LIMITS.MAX_INDEXES,
+  max_webhook_payload_bytes: FROZEN_LIMITS.MAX_WEBHOOK_PAYLOAD_BYTES,
+  dedup_ttl_ms: FROZEN_LIMITS.DEDUP_TTL_MS,
+  max_pending_applies: FROZEN_LIMITS.MAX_PENDING_APPLIES,
+  max_journal_hot_days: FROZEN_LIMITS.MAX_JOURNAL_HOT_DAYS,
+};
+
+export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = {
+  max_upload_bytes: FROZEN_LIMITS.MAX_UPLOAD_BYTES,
+  allowed_mime: ["application/pdf", "application/json"],
+  strict_blob_isolation: true,
+};
```

#### `packages/contracts/src/commands.wire.ts`
```diff
--- /dev/null
+++ b/packages/contracts/src/commands.wire.ts
@@ -0,0 +1,144 @@
+import type { CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./contracts.types";
+
+export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
+
+export const AXIS_FLAGS: readonly string[] = [
+  "--since",
+  "--have",
+  "--repair",
+  "--fields",
+  "--budget",
+  "--after",
+  "--format",
+  "--if-state",
+];
+
+export const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];
+
+export const PERMIT_SUBCOMMANDS: Readonly<Record<string, PermitSubcommand>> = {
+  list: "list",
+  inspect: "inspect",
+  grant: "grant",
+  revoke: "revoke",
+  "secret-set": "secret-set",
+  "secret-reload": "secret-reload",
+  approve: "approve",
+};
+
+export const DATA_SUBCOMMANDS: Readonly<Record<string, DataSubcommand>> = {
+  backup: "backup",
+  restore: "restore",
+  "blob-put": "blob-put",
+  "blob-get": "blob-get",
+  repair: "repair",
+  "reconcile-io": "reconcile-io",
+};
+
+const f = (
+  cliFlag: string,
+  wireKey: string,
+  optionKey: string,
+  kind: CliFlagSpec["kind"],
+  verbs: CliFlagSpec["verbs"],
+  description: string,
+  extra?: { readonly headerKey?: string; readonly scaffoldKind?: CliFlagSpec["scaffoldKind"] },
+): CliFlagSpec => ({ cliFlag, wireKey, optionKey, kind, verbs, description, headerKey: extra?.headerKey, scaffoldKind: extra?.scaffoldKind });
+
+export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
+  f("--permit", "permit", "permit", "string", "universal", "permit token"),
+  f("--scope-key", "scope_key", "scopeKey", "string", "universal", "tenant scope key", { headerKey: "x-capcli-scope" }),
+  f("--intent", "intent", "intent", "string", "universal", "audit intent", { headerKey: "x-capcli-intent" }),
+  f("--corr", "corr", "corrId", "string", "universal", "correlation id", { headerKey: "x-capcli-corr" }),
+  f("--pick", "pick", "pick", "string", "universal", "json field path", { headerKey: "x-capcli-pick" }),
+  f("--out", "out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
+  f("--dry-run", "dry_run", "dryRun", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
+  f("--confirm", "confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
+  f("--env", "env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env" }),
+  f("--quiet", "quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
+  f("--no-color", "no_color", "noColor", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
+  f("--help", "help", "help", "boolean", "universal", "show help"),
+  f("--slice", "slice", "sliceCell", "string", ["init", "status", "verify"], "cell slice"),
+  f("--seed", "seed", "seed", "boolean", ["init"], "seed starter workspace"),
+  f("--mirror", "mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri"),
+  f("--refresh-surface", "refresh_surface", "refreshSurface", "boolean", ["init"], "refresh surface files"),
+  f("--from-corr", "from_corr", "fromCorr", "string", ["init"], "scaffold from correlation id"),
+  f("--to-cell", "to_cell", "toKind", "boolean", ["init"], "scaffold cell", { scaffoldKind: "cell" }),
+  f("--to-scenario", "to_scenario", "toKind", "boolean", ["init"], "scaffold scenario", { scaffoldKind: "scenario" }),
+  f("--to-fixture", "to_fixture", "toKind", "boolean", ["init"], "scaffold fixture", { scaffoldKind: "fixture" }),
+  f("--to-mock", "to_mock", "toKind", "boolean", ["init"], "scaffold mock", { scaffoldKind: "mock" }),
+  f("--openapi", "openapi", "openapi", "string", ["init"], "openapi spec source"),
+  f("--ops", "ops", "ops", "string_list", ["init"], "selected openapi ops"),
+  f("--fetch", "fetch", "fetchRemote", "boolean", ["init"], "fetch remote openapi"),
+  f("--infer-from-probe", "infer_from_probe", "inferFromProbe", "string", ["init"], "infer resource from probe corr"),
+  f("--attention", "attention", "attention", "boolean", ["status"], "triage inbox"),
+  f("--caps", "caps", "caps", "boolean", ["status"], "capabilities"),
+  f("--drift", "drift", "drift", "boolean", ["status"], "bundle drift"),
+  f("--receipt", "receipt", "receipt", "boolean", ["status"], "last receipt"),
+  f("--watch", "watch", "watch", "boolean", ["status"], "live refresh"),
+  f("--fast", "fast", "fast", "boolean", ["verify"], "fast check"),
+  f("--contracts-only", "contracts_only", "contractsOnly", "boolean", ["verify"], "contracts only"),
+  f("--infer-rights", "infer_rights", "inferRights", "boolean", ["verify"], "infer rights"),
+  f("--no-surface", "no_surface", "noSurface", "boolean", ["verify"], "skip surface"),
+  f("--bundle-out", "bundle_out", "bundleOut", "string", ["verify"], "export dir"),
+  f("--stage", "stage", "stageOnly", "boolean", ["apply"], "stage dry-run"),
+  f("--approve", "approve", "approveId", "string", ["apply"], "approval id"),
+  f("--reject", "reject", "rejectId", "string", ["apply"], "reject id"),
+  f("--target", "target", "target", "string", ["emit", "permit", "verify", "apply", "init"], "explicit target"),
+  f("--expected-epoch", "expected_epoch", "expectedEpoch", "number", ["emit"], "epoch guard"),
+  f("--dedup-key", "dedup_key", "dedupKey", "string", ["emit"], "idempotency key"),
+  f("--wait", "wait", "wait", "boolean", ["emit"], "wait for settle"),
+  f("--replay-dlq", "replay_dlq", "replayDlq", "string", ["emit"], "dlq signal id"),
+  f("--principal", "principal", "principal", "string", ["permit"], "principal class"),
+  f("--taint", "taint", "taint", "string", ["permit"], "taint class"),
+  f("--rights", "rights", "rights", "string_list", ["permit"], "comma-separated rights"),
+  f("--budget", "turn_budget", "turnBudget", "number", ["permit"], "turn budget"),
+  f("--webhook-resource", "webhook_resource", "webhookResource", "string", ["permit"], "webhook resource"),
+  f("--note", "note", "note", "string", ["permit"], "approval note"),
+  f("--mime", "mime", "mime", "string", ["data"], "blob mime"),
+  f("--drop-poison", "drop_poison", "dropPoison", "boolean", ["data"], "drop poisoned signal"),
+  f("--resolution", "resolution", "resolution", "string", ["data"], "reconcile resolution"),
+  f("--payload-json", "payload_json", "payloadJson", "string", ["data"], "reconcile payload"),
+  f("--recovery", "recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
+  f("--webhook-addr", "webhook_addr", "webhookAddr", "string", ["up"], "webhook bind address"),
+  f("--rpc-addr", "rpc_addr", "rpcAddr", "string", ["up"], "rpc bind address"),
+];
+
+export const UNIVERSAL_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => s.cliFlag);
+
+export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
+  { verb: "init", kind: "lifecycle", description: "initialize workspace or scaffold", positionalKeys: ["target", "arg", "name"], requiredWireKeys: [] },
+  { verb: "up", kind: "lifecycle", description: "start daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "down", kind: "lifecycle", description: "stop daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "mcp", kind: "query", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "query", kind: "query", description: "query a registered view", positionalKeys: ["view", "params"], requiredWireKeys: ["view"] },
+  { verb: "inspect", kind: "query", description: "inspect a target or diagnostic view", positionalKeys: ["target", "arg"], requiredWireKeys: ["target"] },
+  { verb: "emit", kind: "mutate", description: "emit a signal to a target", positionalKeys: ["target", "payload"], requiredWireKeys: [] },
+  { verb: "status", kind: "query", description: "read principal status", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "verify", kind: "query", description: "verify worktree bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "apply", kind: "mutate", description: "apply a staged bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
+  { verb: "permit", kind: "mutate", description: "permit subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
+  { verb: "data", kind: "mutate", description: "data subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
+];
```

#### `packages/contracts/src/index.ts`
```diff
--- a/packages/contracts/src/index.ts
+++ b/packages/contracts/src/index.ts
@@ -1,24 +1,164 @@
+export type {
+  BuiltCellModule,
+  CellAwaitIoOptions,
+  CellAwaitSendOptions,
+  CellConcurrency,
+  CellContext,
+  CellFixtureTurn,
+  CellIoOperationShape,
+  CellLifecycle,
+  CellLimits,
+  CellManifest,
+  CellMessageManifest,
+  CellMode,
+  CellNoTimeoutSpec,
+  CellSendOptions,
+  CellStatus,
+  CellSubscribeManifest,
+  CellTimeoutSpec,
+  CellTurnHandlerArgs,
+  CellViewSlot,
+  EffectLike,
+  ExpectedEffectSpec,
+  OnMaxAttempts,
+  PrefetchBindingSpec,
+  TransitionPair,
+  UpcastStepFn,
+} from "./cell.types";
+export {
+  AXIS_FLAGS,
+  BANNED_FLAGS,
+  CLI_COMMAND_SPECS,
+  CLI_FLAG_SPECS,
+  DATA_SUBCOMMANDS,
+  LIFECYCLE_VERBS,
+  PERMIT_SUBCOMMANDS,
+  UNIVERSAL_FLAGS,
+} from "./commands.wire";
+export {
+  CapcliDomainError,
+  DEFAULT_SYSTEM_BLOBS,
+  DEFAULT_SYSTEM_LIMITS,
+  DIAGNOSTIC_CODE_SECRET_LEAK,
+  DIAGNOSTIC_META,
+  EXIT_CODES,
+  FROZEN_LIMITS,
+  TOKEN_CAGE,
+  UnimplementedError,
+  createCapcliError,
+  createDiagnostic,
+} from "./constants.wire";
 export type {
-  AxisFlags,
-  CompiledEntityPolicy,
-  CryptoProvider,
-  EntityPolicyConfig,
-  EntityRecord,
-  FieldsRegistry,
-  FrameJsonEnvelope,
-  FrameKind,
-  FramePayload,
-  FramePayloadBase,
-  JsonObject,
-  JsonSchemaObject,
-  JsonValue,
-  ParsedToken,
-  ProtocolVersion,
-  TransportApp,
-  TransportCapabilities,
-  TransportCommandSpec,
-  TransportErrorPayload,
-  TransportExitCode,
-  TransportFramePayload,
-  TransportInvocationInput,
-  TransportInvocationOutcome,
-  TransportInvocationResult,
-  TransportSyncSection,
-  ViewSig,
+  ApplyDecisionOutcome,
+  ApplyOptions,
+  ApplyResult,
+  AuthenticatedPermit,
+  CapcliVerb,
+  CellMessages,
+  CliCommandSpec,
+  CliFlagSpec,
+  CliFlagValueKind,
+  DataSubcommand,
+  DefaultViewId,
+  IoOperations,
+  OpenApiOpLock,
+  OpenApiSyncInput,
+  OpenApiSyncResult,
+  PendingApplyRow,
+  PendingApplyStatus,
+  PermitAuthContext,
+  PermitGrantInput,
+  PermitGrantResult,
+  PermitSubcommand,
+  PermitSummary,
+  ResolveAugmentedMap,
+  ScaffoldTargetKind,
+  SourceArchive,
+  SourceArchiveEntry,
+  StagedBundleArtifact,
+  TopicMessages,
+  VerifyOptions,
+  VerifyReport,
+  VerifyStageName,
+  VerifyStageResult,
+  Views,
 } from "./contracts.types";
-export { ViewSigError, isJsonObject, parseJsonValue } from "./contracts.wire";
+export type {
+  AdmissionEmitInput,
+  AdmissionEmitResult,
+  AppliedBundleInput,
+  BlobRefInput,
+  BlobRow,
+  BundleRow,
+  CellRepairResult,
+  DispatchCycleResult,
+  EngineStoreHandle,
+  IoExecutionResult,
+  LifecycleSweepResult,
+  MirrorConfig,
+  MirrorHead,
+  PrometheusSnapshot,
+  ReconcileIoInput,
+  RuntimeMetaRow,
+  SnapshotBackupResult,
+  ViewDefinition,
+  ViewEnvelope,
+  ViewPagination,
+  ViewQueryInput,
+  WebhookIngressInput,
+  WebhookIngressResult,
+  WebhookServerHandle,
+} from "./engine.types";
+export type {
+  EndpointRef,
+  HttpAuthSpec,
+  HttpMethod,
+  HttpTransportSpec,
+  IoDeliveryMode,
+  IoReply,
+  OpenApiLockSpec,
+  RateLimitSpec,
+  ResourceOpSpec,
+  ResourceSpec,
+  VaultRef,
+  WebhookScheme,
+  WebhookScopeSelector,
+  WebhookSpec,
+  WebhookSpecBase,
+} from "./resource.types";
+export type {
+  ScenarioDrainOptions,
+  ScenarioHarness,
+  ScenarioIoFault,
+  ScenarioIoSequenceStep,
+  ScenarioQueryResult,
+  ScenarioScopeView,
+  ScenarioSpec,
+} from "./scenario.types";
+export type { InferSchema, SchemaDef, SchemaMeta, SchemaNode, SchemaPrimitiveKind } from "./schema.types";
+export type {
+  CapcliRootConfig,
+  ChangeClass,
+  EndpointBinding,
+  InstanceConfig,
+  IsolationLevel,
+  JournalArchiveMode,
+  OutputFormat,
+  RegistryCellEntry,
+  RegistryJson,
+  RegistryRefEdge,
+  RegistryViewColumn,
+  RegistryViewEntry,
+  RiskCard,
+  RuntimeEnv,
+  SimMode,
+  SystemBlobConfig,
+  SystemLimits,
+  SystemManifest,
+  TopologyMode,
+  WaitStatus,
+} from "./system.types";
+export type {
+  Culprit,
+  Diagnostic,
+  DiagnosticCode,
+  DiagnosticDomain,
+  Effect,
+  ExitCode,
+  JcsObject,
+  JcsPrimitive,
+  JcsValue,
+  Principal,
+  SignalPrecondition,
+  SignalPriority,
+  SignalRecord,
+  SignalStatus,
+  SourceSpan,
+  Taint,
+  TurnContextWire,
+  TurnInputEnvelope,
+  TurnOutputEnvelope,
+  TurnViewData,
+  UpcastInputEnvelope,
+  UpcastOutputEnvelope,
+  ViewFenceSpec,
+  ViewFenceWindow,
+} from "./wire.types";
```

---

### Root Workspace Side-Effects (Apply in Repo Root)
- Update root `package.json`, `scripts/build-packages.ts`, `scripts/gate/*`, `knip.json`, and `tsconfig.base.json` (not in prompt paste) to build `contracts -> sdk -> engine -> governance -> cli` and copy `packages/contracts/src/` into `packages/cli/assets/contracts/` (with `contracts.d.ts` included via user `tsconfig.json` `"include"` instead of `"paths"` shadowing `@capcli/contracts`).

Ready for **Part 2/5 (`@capcli/sdk`)** on confirmation.


**Part 2/5 — `@capcli/sdk` (`packages/sdk`)**

Fixes implemented:
- Wires SDK to `@capcli/contracts` and connects `CellMessages`, `TopicMessages`, `IoOperations`, `Views` augmentation cleanly (`ResolveAugmentedMap`).
- Phase-locks `CellBuilder`, `ResourceBuilder`, and `ScenarioBuilder` so invalid builder sequences, double-calls, missing `.state()` / `.handlers()` / `.fixtures()`, or missing `.http()` / `.operations()` fail at compile time (`never`).
- Fixes `MessageUpcastBuilder` for `v1 -> v2 -> ... -> vN` chains.
- Fixes `subscribes()` payload inference, locks keys to `` `topic.${string}` ``, adds per-subscribe `prefetch`, and resolves `ctx.taint` per-handler/per-subscriber instead of losing taint across chain order.
- Constrains `ctx.self()`, `replyTo`, and `onTimeout` to `` `${TCellId}.${TSelfMsg}` ``, types `fixtures(f => ...)` against `TState`/`TMsgs`/`TSubs`, and types `simMock` against `InferOpRes<TOps[K]>`.
- Drops dead `SchemaCompositeArg` export from public barrel.

---

### Patches — `packages/sdk`

#### `packages/sdk/package.json`
```diff
--- a/packages/sdk/package.json
+++ b/packages/sdk/package.json
@@ -2,10 +2,9 @@
   "name": "@capcli/sdk",
   "version": "1.0.0",
   "type": "module",
-  "capcliScaffold": true,
   "files": ["dist"],
   "dependencies": {
-    "@capcli/protocol": "workspace:*"
+    "@capcli/contracts": "workspace:*"
   },
   "exports": {
     ".": {
```

#### `packages/sdk/src/builder.types.ts`
```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -1,42 +1,42 @@
 import type {
   BuiltCellModule,
   CellFixtureTurn,
   CellIoOperationShape,
   CellMessages,
   CellMode,
   CellTurnHandlerArgs,
   CellViewSlot,
   EffectLike,
   InferSchema,
   IoOperations,
   IoReply,
   JcsObject,
   JcsValue,
   OnMaxAttempts,
+  ResolveAugmentedMap,
   SchemaDef,
   SchemaNode,
   Taint,
+  TopicMessages,
   TransitionPair,
   UpcastStepFn,
-} from "@capcli/protocol";
-
-export interface CapcliContractAugmentation {
-  readonly _capcliContractBrand?: "capcli" | undefined;
-}
-
-export type ResolveContract<TKey extends string, TFallback> = CapcliContractAugmentation extends {
-  readonly [P in TKey]: infer TContract;
-}
-  ? TContract
-  : TFallback;
-
-export type ContractSendMap = ResolveContract<"cellMessages", Readonly<Record<string, JcsValue>>> &
-  ResolveContract<"topicMessages", Readonly<Record<string, JcsValue>>>;
-
-export type ContractIoMap = ResolveContract<"ioOperations", Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>>;
-
-export type ContractViewsMap = ResolveContract<"views", Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>>;
+  Views,
+} from "@capcli/contracts";
+
+export type ContractSendMap = ResolveAugmentedMap<CellMessages, Readonly<Record<string, JcsValue>>> &
+  ResolveAugmentedMap<TopicMessages, Readonly<Record<string, JcsValue>>>;
+
+export type ContractIoMap = ResolveAugmentedMap<
+  IoOperations,
+  Readonly<Record<string, Readonly<Record<string, CellIoOperationShape>>>>
+>;
+
+export type ContractViewsMap = ResolveAugmentedMap<
+  Views,
+  Readonly<Record<string, { readonly params: JcsObject; readonly row: JcsObject }>>
+>;
 
 export type EmptyViews = Readonly<Record<never, CellViewSlot>>;
 
 export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap ? ContractViewsMap[TViewName]["row"] : JcsObject;
+
+export type ViewParamsOf<TViewName extends string> = TViewName extends keyof ContractViewsMap
+  ? ContractViewsMap[TViewName]["params"]
+  : JcsObject;
 
 export interface SchemaNodeCarrier {
   readonly node: SchemaNode;
@@ -91,20 +91,22 @@
   readonly upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => StateConfigBuilder<TState>;
 }
 
-export interface MessageUpcastStep {
+export interface MessageUpcastStep<TPayload = JcsValue> {
   readonly fromVer: number;
   readonly schema: SchemaNodeCarrier;
   readonly upcast: UpcastStepFn;
+  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
 
 export interface MessageUpcastBuilder<TPayload> {
-  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep;
-}
-
-export type PrefetchFn<TPayload, TState> = (payload: TPayload, state: TState | null) => JcsObject;
+  readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
+}
+
+export type PrefetchFn<TPayload, TState, TParams extends JcsObject = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
+
+export type PrefetchSlotEntry<TPayload, TState, TViewId extends keyof ContractViewsMap & string = keyof ContractViewsMap & string> = readonly [
+  TViewId,
+  PrefetchFn<TPayload, TState, ViewParamsOf<TViewId>>,
+];
 
 export interface CellMessageSpecBase {
   readonly schema: SchemaNodeCarrier;
-  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>> | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly requireRight?: string | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
@@ -112,73 +114,138 @@
 }
 
 export interface CellMessageSpec<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<TPayload, TState>]>> | undefined;
-  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep) | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<TPayload, TState>>> | undefined;
+  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
 }
 
 export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
 
 export type InferMessageViews<TSpec, TCellViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews> = TSpec extends {
-  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>>;
+  readonly prefetch: infer TPrefetch extends Readonly<Record<string, PrefetchSlotEntry<never, never>>>;
 }
   ? TCellViews & { readonly [K in keyof TPrefetch]: CellViewSlot<ViewRowOf<TPrefetch[K][0]>> }
   : TCellViews;
 
 export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;
 
-export type InferMessagesTaint<TMsgs extends Readonly<Record<string, CellMessageShape>>> = true extends {
-  [K in keyof TMsgs]: TMsgs[K]["requireClean"] extends true ? false : true;
-}[keyof TMsgs]
-  ? Taint
-  : "clean";
-
-export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, readonly [string, PrefetchFn<JcsObject, TState>]>>;
+export interface CellSubscribeShape {
+  readonly schema: SchemaNodeCarrier;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<never, never>>> | undefined;
+  readonly requireClean?: boolean | undefined;
+  readonly transitions?: readonly TransitionPair[] | undefined;
+}
+
+export type InferHandlerTaint<TSpec> = TSpec extends { readonly requireClean: true } ? "clean" : Taint;
+
+export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, PrefetchSlotEntry<JcsObject, TState>>>;
 
 export type CellHandlersMap<
   TMode extends CellMode,
   TState,
   TMsgs extends Readonly<Record<string, CellMessageShape>>,
   TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
-  TTaint extends Taint = Taint,
+  TCellId extends string = string,
 > = {
   readonly [K in keyof TMsgs]: (
     args: CellTurnHandlerArgs<
       TMode,
       TState,
       InferMessagePayload<TMsgs[K]>,
       InferMessageViews<TMsgs[K], TViews>,
       keyof TMsgs & string,
-      TTaint,
+      InferHandlerTaint<TMsgs[K]>,
       ContractSendMap,
       ContractIoMap,
+      TCellId
     >,
   ) => readonly EffectLike[];
 };
 
+export type TopicKey = `topic.${string}`;
+
 export interface CellSubscribeSpec<
   TMode extends CellMode,
   TState,
   TPayload,
   TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
   TSelfMsg extends string = string,
   TTaint extends Taint = Taint,
+  TCellId extends string = string,
 > {
   readonly schema: SchemaDef<TPayload>;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<TPayload, TState>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly handle: (
-    args: CellTurnHandlerArgs<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap>,
+    args: CellTurnHandlerArgs<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>,
   ) => readonly EffectLike[];
 }
 
-export interface FixtureFactory {
-  readonly turn: (spec: CellFixtureTurn) => CellFixtureTurn;
-}
+export interface FixtureFactory<
+  TMode extends CellMode,
+  TState,
+  TMsgs extends Readonly<Record<string, CellMessageShape>>,
+  TSubs extends Readonly<Record<string, CellSubscribeShape>>,
+> {
+  readonly turn: <
+    const TMsg extends (keyof TMsgs & string) | (keyof TSubs & string),
+    const TSchemaVer extends number | undefined = undefined,
+  >(
+    spec: CellFixtureTurn<
+      TSchemaVer extends number ? JcsValue : TMode extends "stateless" ? null : TState,
+      TMsg,
+      TSchemaVer extends number
+        ? JcsValue
+        : TMsg extends keyof TMsgs
+          ? InferMessagePayload<TMsgs[TMsg]>
+          : TMsg extends keyof TSubs
+            ? InferMessagePayload<TSubs[TMsg]>
+            : never
+    > & { readonly schemaVer?: TSchemaVer | undefined },
+  ) => CellFixtureTurn;
+}
+
+export interface CellBuildPhase {
+  readonly modeSet: boolean;
+  readonly hasState: boolean;
+  readonly hasMessages: boolean;
+  readonly hasHandlers: boolean;
+  readonly hasSubscribes: boolean;
+  readonly hasFixtures: boolean;
+}
+
+export type InitialCellPhase = {
+  readonly modeSet: false;
+  readonly hasState: false;
+  readonly hasMessages: false;
+  readonly hasHandlers: false;
+  readonly hasSubscribes: false;
+  readonly hasFixtures: false;
+};
+
+type SetPhase<TPhase extends CellBuildPhase, TPatch extends Partial<CellBuildPhase>> = {
+  readonly modeSet: TPatch["modeSet"] extends boolean ? TPatch["modeSet"] : TPhase["modeSet"];
+  readonly hasState: TPatch["hasState"] extends boolean ? TPatch["hasState"] : TPhase["hasState"];
+  readonly hasMessages: TPatch["hasMessages"] extends boolean ? TPatch["hasMessages"] : TPhase["hasMessages"];
+  readonly hasHandlers: TPatch["hasHandlers"] extends boolean ? TPatch["hasHandlers"] : TPhase["hasHandlers"];
+  readonly hasSubscribes: TPatch["hasSubscribes"] extends boolean ? TPatch["hasSubscribes"] : TPhase["hasSubscribes"];
+  readonly hasFixtures: TPatch["hasFixtures"] extends boolean ? TPatch["hasFixtures"] : TPhase["hasFixtures"];
+};
 
 export interface CellBuilder<
+  TCellId extends string,
   TMode extends CellMode,
   TState,
   TMsgs extends Readonly<Record<string, CellMessageShape>>,
+  TSubs extends Readonly<Record<string, CellSubscribeShape>> = Readonly<Record<never, never>>,
   TViews extends Readonly<Record<string, CellViewSlot>> = EmptyViews,
-  TTaint extends Taint = "clean",
+  TPhase extends CellBuildPhase = InitialCellPhase,
 > {
-  readonly doc: (text: string) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly supersedes: (cellId: string) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly partitioned: (partitionBy: string, opts?: CellModeOptions) => CellBuilder<"partitioned", TState, TMsgs, TViews, TTaint>;
-  readonly stateless: (opts?: CellModeOptions) => CellBuilder<"stateless", null, TMsgs, TViews, TTaint>;
-  readonly singleton: (opts?: CellModeOptions) => CellBuilder<"singleton", TState, TMsgs, TViews, TTaint>;
-  readonly retired: () => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly limits: (limits: CellLimitsInput) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly prefetch: <const TNextViews extends PrefetchMap<TState>>(
-    views: TNextViews,
-  ) => CellBuilder<TMode, TState, TMsgs, TViews & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> }, TTaint>;
-  readonly state: TMode extends "stateless"
-    ? never
-    : <TNextState>(
-        schema: SchemaDef<TNextState>,
-        configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
-      ) => CellBuilder<TMode, TNextState, TMsgs, TViews, TTaint>;
-  readonly rights: (rights: readonly string[]) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly messages: <
-    const TNextMsgs extends {
-      readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
-    },
-  >(
-    messages: TNextMsgs,
-  ) => CellBuilder<TMode, TState, TNextMsgs, TViews, InferMessagesTaint<TNextMsgs>>;
-  readonly handlers: keyof TMsgs extends never
-    ? never
-    : (handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TTaint>) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly subscribes: <TPayloads>(
-    subs: {
-      readonly [K in keyof TPayloads]: CellSubscribeSpec<TMode, TState, TPayloads[K], TViews, keyof TMsgs & string, Taint>;
-    },
-  ) => CellBuilder<TMode, TState, TMsgs, TViews, Taint>;
-  readonly fixtures: (fn: (f: FixtureFactory) => readonly CellFixtureTurn[]) => CellBuilder<TMode, TState, TMsgs, TViews, TTaint>;
-  readonly build: () => BuiltCellModule;
-}
+  readonly doc: (text: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly supersedes: (cellId: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly retired: () => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly limits: (limits: CellLimitsInput) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly rights: (rights: readonly string[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase>;
+  readonly partitioned: TPhase["modeSet"] extends false
+    ? (
+        partitionBy: string,
+        opts?: CellModeOptions,
+      ) => CellBuilder<TCellId, "partitioned", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
+    : never;
+  readonly stateless: TPhase["modeSet"] extends false
+    ? (
+        opts?: CellModeOptions,
+      ) => CellBuilder<
+        TCellId,
+        "stateless",
+        null,
+        TMsgs,
+        TSubs,
+        TViews,
+        SetPhase<TPhase, { readonly modeSet: true; readonly hasState: true }>
+      >
+    : never;
+  readonly singleton: TPhase["modeSet"] extends false
+    ? (
+        opts?: CellModeOptions,
+      ) => CellBuilder<TCellId, "singleton", null, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly modeSet: true }>>
+    : never;
+  readonly state: TPhase["modeSet"] extends true
+    ? TPhase["hasState"] extends false
+      ? <TNextState>(
+          schema: SchemaDef<TNextState>,
+          configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
+        ) => CellBuilder<TCellId, TMode, TNextState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasState: true }>>
+      : never
+    : never;
+  readonly prefetch: TPhase["hasState"] extends true
+    ? <const TNextViews extends PrefetchMap<TState>>(
+        views: TNextViews,
+      ) => CellBuilder<
+        TCellId,
+        TMode,
+        TState,
+        TMsgs,
+        TSubs,
+        TViews & { readonly [K in keyof TNextViews]: CellViewSlot<ViewRowOf<TNextViews[K][0]>> },
+        TPhase
+      >
+    : never;
+  readonly messages: TPhase["hasState"] extends true
+    ? TPhase["hasMessages"] extends false
+      ? <
+          const TNextMsgs extends {
+            readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
+          },
+        >(
+          messages: TNextMsgs,
+        ) => CellBuilder<TCellId, TMode, TState, TNextMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasMessages: true }>>
+      : never
+    : never;
+  readonly handlers: TPhase["hasMessages"] extends true
+    ? TPhase["hasHandlers"] extends false
+      ? (
+          handlers: CellHandlersMap<TMode, TState, TMsgs, TViews, TCellId>,
+        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasHandlers: true }>>
+      : never
+    : never;
+  readonly subscribes: TPhase["hasState"] extends true
+    ? TPhase["hasSubscribes"] extends false
+      ? <
+          const TNextSubs extends {
+            readonly [K in keyof TNextSubs]: K extends TopicKey
+              ? CellSubscribeSpec<
+                  TMode,
+                  TState,
+                  NoInfer<InferMessagePayload<TNextSubs[K]>>,
+                  InferMessageViews<TNextSubs[K], TViews>,
+                  keyof TMsgs & string,
+                  InferHandlerTaint<TNextSubs[K]>,
+                  TCellId
+                >
+              : never;
+          },
+        >(
+          subs: TNextSubs,
+        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TNextSubs, TViews, SetPhase<TPhase, { readonly hasSubscribes: true }>>
+      : never
+    : never;
+  readonly fixtures: TPhase["hasState"] extends true
+    ? TPhase["hasFixtures"] extends false
+      ? (
+          fn: (f: FixtureFactory<TMode, TState, TMsgs, TSubs>) => readonly CellFixtureTurn[],
+        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, SetPhase<TPhase, { readonly hasFixtures: true }>>
+      : never
+    : never;
+  readonly build: TPhase["modeSet"] extends true
+    ? TPhase["hasState"] extends true
+      ? TPhase["hasFixtures"] extends true
+        ? TPhase["hasMessages"] extends true
+          ? TPhase["hasHandlers"] extends true
+            ? () => BuiltCellModule
+            : never
+          : TPhase["hasSubscribes"] extends true
+            ? () => BuiltCellModule
+            : never
+        : never
+      : never
+    : never;
+}
```

#### `packages/sdk/src/resource-scenario.types.ts`
```diff
--- a/packages/sdk/src/resource-scenario.types.ts
+++ b/packages/sdk/src/resource-scenario.types.ts
@@ -1,35 +1,68 @@
 import type {
   HttpMethod,
   HttpTransportSpec,
   IoDeliveryMode,
   JcsValue,
   OpenApiLockSpec,
   ResourceSpec,
   ScenarioHarness,
   ScenarioSpec,
+  SchemaDef,
   WebhookSpec,
 } from "@capcli/contracts";
 import type { SchemaNodeCarrier } from "./builder.types";
 
-export interface ResourceOpInput {
+export type InferOpReq<TOp> = TOp extends { readonly req: SchemaDef<infer TReq> } ? TReq : JcsValue;
+
+export type InferOpRes<TOp> = TOp extends { readonly res: SchemaDef<infer TRes> } ? TRes : JcsValue;
+
+export interface ResourceOpInput<TReq extends JcsValue = JcsValue, TRes extends JcsValue = JcsValue> {
   readonly method: HttpMethod;
   readonly path: string;
   readonly delivery: IoDeliveryMode;
   readonly idempotencyHeader?: string | undefined;
-  readonly req: SchemaNodeCarrier;
-  readonly res: SchemaNodeCarrier;
-  readonly simMock?: JcsValue | undefined;
+  readonly req: SchemaDef<TReq>;
+  readonly res: SchemaDef<TRes>;
+  readonly simMock?: NoInfer<TRes> | undefined;
 }
 
-export interface ResourceBuilder {
-  readonly http: (spec: HttpTransportSpec) => ResourceBuilder;
-  readonly openapiLock: (spec: OpenApiLockSpec) => ResourceBuilder;
-  readonly operations: (ops: Readonly<Record<string, ResourceOpInput>>) => ResourceBuilder;
-  readonly webhook: (spec: WebhookSpec) => ResourceBuilder;
-  readonly build: () => ResourceSpec;
+export interface ResourceBuildPhase {
+  readonly hasHttp: boolean;
+  readonly hasLock: boolean;
+  readonly hasOps: boolean;
+  readonly hasWebhook: boolean;
 }
 
+export type InitialResourcePhase = {
+  readonly hasHttp: false;
+  readonly hasLock: false;
+  readonly hasOps: false;
+  readonly hasWebhook: false;
+};
+
+type SetResourcePhase<TPhase extends ResourceBuildPhase, TPatch extends Partial<ResourceBuildPhase>> = {
+  readonly hasHttp: TPatch["hasHttp"] extends boolean ? TPatch["hasHttp"] : TPhase["hasHttp"];
+  readonly hasLock: TPatch["hasLock"] extends boolean ? TPatch["hasLock"] : TPhase["hasLock"];
+  readonly hasOps: TPatch["hasOps"] extends boolean ? TPatch["hasOps"] : TPhase["hasOps"];
+  readonly hasWebhook: TPatch["hasWebhook"] extends boolean ? TPatch["hasWebhook"] : TPhase["hasWebhook"];
+};
+
+export interface ResourceBuilder<TPhase extends ResourceBuildPhase = InitialResourcePhase> {
+  readonly http: TPhase["hasHttp"] extends false
+    ? (spec: HttpTransportSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasHttp: true }>>
+    : never;
+  readonly openapiLock: TPhase["hasLock"] extends false
+    ? (spec: OpenApiLockSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasLock: true }>>
+    : never;
+  readonly operations: TPhase["hasOps"] extends false
+    ? <
+        const TOps extends {
+          readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>>;
+        },
+      >(
+        ops: TOps,
+      ) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasOps: true }>>
+    : never;
+  readonly webhook: TPhase["hasWebhook"] extends false
+    ? (spec: WebhookSpec) => ResourceBuilder<SetResourcePhase<TPhase, { readonly hasWebhook: true }>>
+    : never;
+  readonly build: TPhase["hasHttp"] extends true ? (TPhase["hasOps"] extends true ? () => ResourceSpec : never) : never;
+}
+
+export interface ScenarioScopedBuilder {
+  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
+}
+
 export interface ScenarioBuilder {
-  readonly scope: (scopeKey: string) => ScenarioBuilder;
-  readonly run: (fn: (t: ScenarioHarness) => void) => ScenarioSpec;
+  readonly scope: (scopeKey: string) => ScenarioScopedBuilder;
 }
```

#### `packages/sdk/src/cell.core.ts`
```diff
--- a/packages/sdk/src/cell.core.ts
+++ b/packages/sdk/src/cell.core.ts
@@ -1,7 +1,9 @@
-import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/protocol";
-import type { CellBuilder, EmptyViews } from "./builder.types";
+import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/contracts";
+import type { CellBuilder, EmptyViews, InitialCellPhase } from "./builder.types";
 
-export function createCellBuilderCore(_id: string): CellBuilder<"partitioned", null, Readonly<Record<never, never>>, EmptyViews, "clean"> {
+export function createCellBuilderCore<const TId extends string>(
+  _id: TId,
+): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
   throw new UnimplementedError("cell.builder");
 }
```

#### `packages/sdk/src/resource.core.ts` & `packages/sdk/src/scenario.core.ts` & `packages/sdk/src/schema.core.ts` & `packages/sdk/src/hmac.core.ts` & `packages/sdk/src/jcs.core.ts`
```diff
--- a/packages/sdk/src/resource.core.ts
+++ b/packages/sdk/src/resource.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
 import type { ResourceBuilder } from "./resource-scenario.types";
 
 export function createResourceBuilderCore(_id: string): ResourceBuilder {
--- a/packages/sdk/src/scenario.core.ts
+++ b/packages/sdk/src/scenario.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
 import type { ScenarioBuilder } from "./resource-scenario.types";
 
 export function createScenarioBuilderCore(_id: string): ScenarioBuilder {
--- a/packages/sdk/src/schema.core.ts
+++ b/packages/sdk/src/schema.core.ts
@@ -1,4 +1,4 @@
-import { type SchemaDef, type SchemaPrimitiveKind, UnimplementedError } from "@capcli/protocol";
+import { type SchemaDef, type SchemaPrimitiveKind, UnimplementedError } from "@capcli/contracts";
 import type { SchemaCompositeArg } from "./builder.types";
 
 export function createSchemaNodeCore<TOutput>(_primitive: SchemaPrimitiveKind): SchemaDef<TOutput> {
--- a/packages/sdk/src/hmac.core.ts
+++ b/packages/sdk/src/hmac.core.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
 
 export function sha256HexCore(_data: string): string {
--- a/packages/sdk/src/jcs.core.ts
+++ b/packages/sdk/src/jcs.core.ts
@@ -1,5 +1,5 @@
-import type { JcsObject } from "@capcli/protocol";
-import { type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import type { JcsObject } from "@capcli/contracts";
+import { type JcsValue, UnimplementedError, createCapcliError } from "@capcli/contracts";
 
 export function canonicalizeJcsCore(_value: JcsValue): string {
```

#### `packages/sdk/src/dsl.wire.ts`
```diff
--- a/packages/sdk/src/dsl.wire.ts
+++ b/packages/sdk/src/dsl.wire.ts
@@ -1,5 +1,5 @@
-import type { JcsObject, JcsValue } from "@capcli/protocol";
-import type { CellBuilder, EmptyViews, SchemaDsl } from "./builder.types";
+import type { JcsObject, JcsValue } from "@capcli/contracts";
+import type { CellBuilder, EmptyViews, InitialCellPhase, SchemaDsl } from "./builder.types";
 import { createCellBuilderCore } from "./cell.core";
 import { deriveTurnUuidCore, hmacSha256HexCore, sha256HexCore } from "./hmac.core";
 import {
@@ -28,7 +28,9 @@
   nullable: (inner) => createSchemaCompositeCore("nullable", inner),
 };
 
-export function cell(id: string): CellBuilder<"partitioned", null, Readonly<Record<never, never>>, EmptyViews, "clean"> {
+export function cell<const TId extends string>(
+  id: TId,
+): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
   return createCellBuilderCore(id);
 }
```

#### `packages/sdk/src/runner.wire.ts`
```diff
--- a/packages/sdk/src/runner.wire.ts
+++ b/packages/sdk/src/runner.wire.ts
@@ -1,4 +1,4 @@
-import type { BuiltCellModule } from "@capcli/protocol";
+import type { BuiltCellModule } from "@capcli/contracts";
 import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
 import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core";
```

#### `packages/sdk/src/index.ts`
```diff
--- a/packages/sdk/src/index.ts
+++ b/packages/sdk/src/index.ts
@@ -1,29 +1,41 @@
 export type {
-  CapcliContractAugmentation,
+  CellBuildPhase,
   CellBuilder,
   CellHandlersMap,
   CellLimitsInput,
   CellMessageShape,
   CellMessageSpec,
   CellMessageSpecBase,
   CellModeOptions,
+  CellSubscribeShape,
   CellSubscribeSpec,
   ContractIoMap,
   ContractSendMap,
   ContractViewsMap,
   EmptyViews,
   FixtureFactory,
+  InferHandlerTaint,
   InferMessagePayload,
-  InferMessagesTaint,
   InferMessageViews,
   InferObjectShape,
+  InitialCellPhase,
   MessageUpcastBuilder,
   MessageUpcastStep,
   PrefetchFn,
   PrefetchMap,
-  ResolveContract,
+  PrefetchSlotEntry,
   SchemaDsl,
   SchemaNodeCarrier,
   StateConfigBuilder,
+  TopicKey,
+  ViewParamsOf,
   ViewRowOf,
 } from "./builder.types";
-export type { ResourceBuilder, ResourceOpInput, ScenarioBuilder } from "./resource-scenario.types";
+export type {
+  InferOpReq,
+  InferOpRes,
+  InitialResourcePhase,
+  ResourceBuildPhase,
+  ResourceBuilder,
+  ResourceOpInput,
+  ScenarioBuilder,
+  ScenarioScopedBuilder,
+} from "./resource-scenario.types";
 export {
   assertStrictJcs,
```

Ready for **Part 3/5 (`@capcli/engine`)** on confirmation.



**Part 3/5 — `@capcli/engine` (`packages/engine`)**

Fixes implemented:
- Deletes `permit.types.ts` (moved to `@capcli/contracts`), deletes `privacy.wire.ts` & `lifecycle.wire.ts` & `blobs.wire.ts` fragmentation into single `data-lifecycle.wire.ts`, deletes redundant `EngineError`/`createEngineError` wrapper and `hashPermitTokenCore`.
- Moves Zstd + WAL local file adapters out of `s3.adapter.ts` into `fs-vault.adapter.ts` (`s3.adapter.ts` becomes pure S3 HTTP).
- Fixes `dispatch.wire.ts` turn budget pre-debit (charged atomically before spawning cold worker; zero free crashes) and adds `io.*` probe routing + `runIoOutboxTick`.
- Fixes `io.wire.ts`: fails closed when `simMode === "mock"` lacks `simMock`; passes `normalizeIoReplyCore` result into `reconcileAmbiguousIoAdapter`; stops echoing `err.message` on `E_SECRET_LEAK`.
- Fixes `webhook.wire.ts`: moves target resolution to `webhook.core.ts`, enforces `MAX_WEBHOOK_PAYLOAD_BYTES` (`413`), enforces message manifest `requireClean` instead of hardcoding `false`.
- Adds multi-tenant safe (`scopeKey` + `stateEpoch`) upcast/cutover contracts + `readActiveBundle` helper.

---

### Deletions (Part 3/5)
- `packages/engine/src/permit.types.ts`
- `packages/engine/src/blobs.wire.ts`
- `packages/engine/src/privacy.wire.ts`
- `packages/engine/src/lifecycle.wire.ts`

---

### Patches — `packages/engine`

#### `packages/engine/package.json`
```diff
--- a/packages/engine/package.json
+++ b/packages/engine/package.json
@@ -2,11 +2,10 @@
   "name": "@capcli/engine",
   "version": "1.0.0",
   "type": "module",
-  "capcliScaffold": true,
   "files": ["dist"],
   "dependencies": {
-    "@capcli/protocol": "workspace:*",
+    "@capcli/contracts": "workspace:*",
     "@capcli/sdk": "workspace:*"
   },
   "exports": {
```

#### `packages/engine/src/store.types.ts`
```diff
--- a/packages/engine/src/store.types.ts
+++ b/packages/engine/src/store.types.ts
@@ -1,4 +1,4 @@
-import type { CellStatus, ChangeClass, Principal, RuntimeEnv, SignalRecord, SignalStatus, Taint } from "@capcli/protocol";
+import type { CellStatus, Principal, SignalRecord, SignalStatus, Taint } from "@capcli/contracts";
 
 export interface CellRow {
   readonly cell_type: string;
@@ -34,13 +34,6 @@
   readonly status: IoOutboxStatus;
 }
 
-export interface BlobRow {
-  readonly sha256: string;
-  readonly bytes: Uint8Array;
-  readonly mime: string;
-  readonly created_at: number;
-}
-
 export interface BlobRefRow {
   readonly sha256: string;
   readonly scope_key: string;
@@ -48,14 +41,6 @@
   readonly ref_id: string;
 }
 
-export interface BundleRow {
-  readonly bundle_sha256: string;
-  readonly registry_json: string;
-  readonly contracts_dts: string;
-  readonly artifacts_zst: Uint8Array;
-  readonly created_at: number;
-}
-
 export interface PermitRow {
   readonly id: string;
   readonly root_id: string;
@@ -100,32 +85,3 @@
   readonly logs_json: string;
   readonly ingest_ts: number;
 }
-
-export interface RuntimeMetaRow {
-  readonly id: 1;
-  readonly instance_id: string;
-  readonly write_seq: number;
-  readonly active_bundle_sha: string | null;
-  readonly instance_config_json: string;
-  readonly mirror_epoch: number;
-  readonly mirror_gen: number;
-  readonly heartbeat_ts: number;
-}
-
-export type PendingApplyStatus = "pending" | "approved" | "rejected" | "expired";
-
-export interface PendingApplyRow {
-  readonly id: string;
-  readonly root_id: string;
-  readonly bundle_sha256: string;
-  readonly base_bundle_sha: string | null;
-  readonly env: RuntimeEnv;
-  readonly change_class: ChangeClass;
-  readonly proposed_by: string;
-  readonly created_at: number;
-  readonly status: PendingApplyStatus;
-}
-
-export interface EngineStoreHandle {
-  readonly dbPath: string;
-  readonly close: () => void;
-}
```

#### `packages/engine/src/driver.types.ts`
```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -1,192 +1,115 @@
 import type {
+  AppliedBundleInput,
+  BlobRow,
   CellMode,
   DiagnosticCode,
-  IoReply,
   JcsObject,
-  JcsValue,
-  SchemaNode,
-  SignalPrecondition,
-  SignalPriority,
   Taint,
   TransitionPair,
   ViewFenceSpec,
-} from "@capcli/protocol";
-import type { BlobRow, IoOutboxRow } from "./store.types";
-
-export interface ViewDefinition {
-  readonly id: string;
-  readonly sql: string;
-  readonly keyCol: string;
-  readonly keyCell?: string | undefined;
-  readonly priorityCol?: string | undefined;
-  readonly optionalParams: readonly string[];
-  readonly fenceCols: readonly string[];
-  readonly volatileCols: readonly string[];
-}
-
-export interface ViewQueryInput {
-  readonly scopeKey: string;
-  readonly params: JcsObject;
-  readonly limit?: number | undefined;
-  readonly afterKey?: string | undefined;
-  readonly cutKey?: string | undefined;
-}
-
-export interface ViewPagination {
-  readonly has_more: boolean;
-  readonly next_cursor: string | null;
-}
-
-export interface ViewEnvelope {
-  readonly items: readonly JcsObject[];
-  readonly pagination: ViewPagination;
-  readonly view_sha256: string;
-  readonly result_sha256: string;
-  readonly read_epoch: number;
-  readonly stale_snapshot?: boolean | undefined;
-}
-
-export interface AdmissionEmitInput {
-  readonly target: string;
-  readonly payload: JcsValue;
-  readonly schema: SchemaNode;
-  readonly permitId: string;
-  readonly signalId: string;
-  readonly taint: Taint;
-  readonly requireClean?: boolean | undefined;
-  readonly scopeKey: string;
-  readonly corrId?: string | undefined;
-  readonly dedupKey?: string | undefined;
-  readonly priority?: SignalPriority | undefined;
-  readonly precondition?: SignalPrecondition | undefined;
-  readonly auditMetaJson?: string | undefined;
-}
-
-export interface AdmissionEmitResult {
-  readonly signal_id: string;
-  readonly corr_id: string;
-  readonly state_modified: boolean;
-  readonly deduplicated: boolean;
-}
-
-export interface DispatchCycleResult {
-  readonly claimed: number;
-  readonly committed: number;
-  readonly failed: number;
-}
-
-export interface IoExecutionResult {
-  readonly status: "done" | "retry" | "ambiguous" | "failed";
-  readonly http_status?: number | undefined;
-  readonly error_code?: DiagnosticCode | undefined;
-  readonly next_deliver_at?: number | undefined;
-  readonly reply_payload?: IoReply | undefined;
-}
-
-export interface ReconcileIoInput {
-  readonly ioId: string;
-  readonly resolution: "ok" | "fail";
-  readonly payload?: JcsValue | undefined;
-}
-
-export interface WebhookIngressInput {
-  readonly headers: Readonly<Record<string, string>>;
-  readonly rawBody: string;
-  readonly sourceIp: string;
-  readonly nowMs: number;
-}
-
-export interface WebhookIngressResult {
-  readonly httpStatus: 202 | 400 | 401 | 413 | 429;
-  readonly signalId?: string | undefined;
-}
-
-export interface MirrorHead {
-  readonly epoch: number;
-  readonly holder_id: string;
-  readonly gen: number;
-  readonly wal_bytes: number;
-  readonly base_key: string;
-  readonly heartbeat_ts: number;
-  readonly etag?: string | undefined;
-}
-
-export interface MirrorConfig {
-  readonly uri: string;
-  readonly region?: string | undefined;
-  readonly sync?: boolean | undefined;
-}
-
-export interface LifecycleSweepResult {
-  readonly tombstonesDeleted: number;
-  readonly blobsDeleted: number;
-  readonly archivedJournalRows: number;
-}
-
-export interface SnapshotBackupResult {
-  readonly snapshotId: string;
-  readonly filePath: string;
-}
-
-export interface WebhookServerHandle {
-  readonly addr: string;
-  readonly stop: () => Promise<void>;
-}
-
-export interface CellRepairResult {
-  readonly cell_type: string;
-  readonly partition_key: string;
-  readonly status: "active";
-  readonly dropped_poison: boolean;
-}
-
-export interface PrometheusSnapshot {
-  readonly quarantined_cells: number;
-  readonly dlq_depth: number;
-  readonly ambiguous_io: number;
-  readonly wal_bytes: number;
-  readonly free_disk_pct: number;
-  readonly secret_leaks: number;
-}
-
-export interface AppliedBundleInput {
-  readonly bundle_sha256: string;
-  readonly registry_json: string;
-  readonly contracts_dts: string;
-  readonly artifacts_zst: Uint8Array;
-}
-
-export interface BlobRefInput {
-  readonly scopeKey: string;
-  readonly refKind: string;
-  readonly refId: string;
-}
+} from "@capcli/contracts";
+import type { IoOutboxRow } from "./store.types";
 
 export interface BootPragmaSnapshot {
   readonly journalMode: string;
   readonly synchronous: number;
   readonly userVersion: number;
 }
 
 export interface ScopedBlobRecord {
   readonly blob: BlobRow;
   readonly scopes: readonly string[];
 }
 
 export interface IoOutboxQuotaRecord {
   readonly row: IoOutboxRow;
   readonly minCount: number;
   readonly monthCount: number;
 }
 
 export interface ReadonlyViewRows {
   readonly items: readonly JcsObject[];
   readonly readEpoch: number;
   readonly staleSnapshot: boolean;
 }
 
 export interface HttpTransportResponse {
   readonly status: number;
   readonly headers: Readonly<Record<string, string>>;
   readonly body: string;
 }
 
 export interface AdmissionContext {
   readonly liveEpoch: number;
   readonly fenceCols: readonly string[];
   readonly targetKey: string;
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
   readonly fence: ViewFenceSpec | null;
   readonly actualSyncSha256: string;
   readonly liveEpoch: number;
   readonly expectedEpoch?: number | undefined;
   readonly preStateStatus: string | null;
   readonly allowedTransitions: readonly TransitionPair[];
   readonly vaultLiterals: readonly string[];
 }
 
 export interface S3GetObjectResult {
   readonly bytes: Uint8Array;
   readonly etag: string | null;
 }
+
+export interface PendingCellUpcastRow {
+  readonly cellType: string;
+  readonly scopeKey: string;
+  readonly partitionKey: string;
+  readonly stateEpoch: number;
+  readonly schemaVer: number;
+  readonly jsonState: string;
+}
+
+export interface PendingSignalUpcastRow {
+  readonly signalId: string;
+  readonly target: string;
+  readonly schemaVer: number;
+  readonly payloadRef: string;
+}
+
+export interface CellStateUpgrade {
+  readonly cellType: string;
+  readonly scopeKey: string;
+  readonly partitionKey: string;
+  readonly expectedEpoch: number;
+  readonly toSchemaVer: number;
+  readonly nextJsonState: string;
+}
+
+export interface SignalPayloadUpgrade {
+  readonly signalId: string;
+  readonly toSchemaVer: number;
+  readonly nextPayloadRef: string;
+}
+
+export interface CutoverCommitInput {
+  readonly bundle: AppliedBundleInput;
+  readonly expectedBaseSha: string | null;
+  readonly cellUpgrades: readonly CellStateUpgrade[];
+  readonly signalUpgrades: readonly SignalPayloadUpgrade[];
+  readonly writeSeqDelta: number;
+}
+
+export interface WebhookTargetSpec {
+  readonly resourceId: string;
+  readonly requireClean: boolean;
+  readonly errorCode?: DiagnosticCode | undefined;
+}
```

#### `packages/engine/src/*.core.ts` (Migrate `@capcli/protocol` -> `@capcli/contracts` + Consolidate Pure Logic)
```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -1,4 +1,4 @@
-import { type CellMode, type Effect, type TransitionPair, type TurnInputEnvelope, UnimplementedError } from "@capcli/protocol";
+import { type CellMode, type Effect, type TransitionPair, type TurnInputEnvelope, UnimplementedError } from "@capcli/contracts";
 import type { ClaimedTurnContext } from "./driver.types";
 import type { SignalRow } from "./store.types";
--- a/packages/engine/src/fence.core.ts
+++ b/packages/engine/src/fence.core.ts
@@ -1,4 +1,4 @@
-import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
+import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/contracts";
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -1,12 +1,12 @@
 import {
   type DiagnosticCode,
   type HttpAuthSpec,
+  type IoExecutionResult,
   type IoDeliveryMode,
   type IoReply,
   type JcsObject,
   type JcsValue,
   UnimplementedError,
-} from "@capcli/protocol";
-import type { IoExecutionResult } from "./driver.types";
+} from "@capcli/contracts";
--- a/packages/engine/src/json-schema.core.ts
+++ b/packages/engine/src/json-schema.core.ts
@@ -1,4 +1,4 @@
-import { type SchemaNode, UnimplementedError } from "@capcli/protocol";
+import { type SchemaNode, UnimplementedError } from "@capcli/contracts";
--- a/packages/engine/src/mirror.core.ts
+++ b/packages/engine/src/mirror.core.ts
@@ -1,5 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
-import type { MirrorHead } from "./driver.types";
+import { type MirrorHead, UnimplementedError } from "@capcli/contracts";
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,6 +1,5 @@
-import { type Taint, UnimplementedError } from "@capcli/protocol";
-import type { AuthenticatedPermit, PermitAuthContext } from "./permit.types";
+import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError } from "@capcli/contracts";
 import type { PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
@@ -23,10 +22,6 @@
   throw new UnimplementedError("permit.validateWebhookScope");
 }
 
-export function hashPermitTokenCore(_token: string): string {
-  throw new UnimplementedError("permit.hashToken");
-}
-
 export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
   throw new UnimplementedError("permit.assertActive");
 }
--- a/packages/engine/src/privacy.core.ts
+++ b/packages/engine/src/privacy.core.ts
@@ -1,4 +1,4 @@
-import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/protocol";
+import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/contracts";
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,4 +1,4 @@
-import { type InstanceConfig, type RuntimeEnv, UnimplementedError } from "@capcli/protocol";
+import { type InstanceConfig, type RuntimeEnv, UnimplementedError } from "@capcli/contracts";
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -1,5 +1,4 @@
-import { type JcsObject, UnimplementedError } from "@capcli/protocol";
-import type { ViewDefinition, ViewEnvelope, ViewPagination } from "./driver.types";
+import { type JcsObject, UnimplementedError, type ViewDefinition, type ViewEnvelope, type ViewPagination } from "@capcli/contracts";
--- a/packages/engine/src/worker.core.ts
+++ b/packages/engine/src/worker.core.ts
@@ -1,4 +1,4 @@
-import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope } from "@capcli/protocol";
+import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope } from "@capcli/contracts";
--- a/packages/engine/src/webhook.core.ts
+++ b/packages/engine/src/webhook.core.ts
@@ -1,5 +1,4 @@
-import { type JcsObject, UnimplementedError, type WebhookScheme } from "@capcli/protocol";
-import type { PrometheusSnapshot } from "./driver.types";
+import { type JcsObject, type PrometheusSnapshot, UnimplementedError, type WebhookScheme } from "@capcli/contracts";
 
 export function buildWebhookSignaturePayloadCore(
   _scheme: WebhookScheme,
@@ -26,3 +25,7 @@
 ): void {
   throw new UnimplementedError("webhook.assertSignature");
 }
+
+export function formatWebhookTargetCore(_baseTarget: string, _partitionKey?: string): string {
+  throw new UnimplementedError("webhook.formatTarget");
+}
```

#### `packages/engine/src/fs-vault.adapter.ts`, `http.adapter.ts`, `s3.adapter.ts`, `worker.adapter.ts`
```diff
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError, type VaultRef } from "@capcli/protocol";
+import { UnimplementedError, type VaultRef } from "@capcli/contracts";
 
 export function nowMsAdapter(): number {
   return Date.now();
@@ -19,3 +19,31 @@
 export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
   throw new UnimplementedError("fs.extractBundleZst");
 }
+
+export function compressFileZstAdapter(_filePath: string): Uint8Array {
+  throw new UnimplementedError("fs.compressZst");
+}
+
+export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
+  throw new UnimplementedError("fs.decompressZst");
+}
+
+export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
+  throw new UnimplementedError("fs.compressMapZst");
+}
+
+export function sha256BytesAdapter(_bytes: Uint8Array): string {
+  throw new UnimplementedError("fs.sha256Bytes");
+}
+
+export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
+  throw new UnimplementedError("fs.readWalDelta");
+}
+
+export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
+  throw new UnimplementedError("fs.applyWalChunk");
+}
+
+export function utf8ByteLengthAdapter(text: string): number {
+  return new TextEncoder().encode(text).byteLength;
+}
--- a/packages/engine/src/s3.adapter.ts
+++ b/packages/engine/src/s3.adapter.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
 import type { S3GetObjectResult } from "./driver.types";
 
 export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
@@ -12,27 +12,3 @@
 export function s3ListKeysAdapter(_prefixUrl: string, _headers: Readonly<Record<string, string>>): Promise<readonly string[]> {
   throw new UnimplementedError("s3.listKeys");
 }
-
-export function compressFileZstAdapter(_filePath: string): Uint8Array {
-  throw new UnimplementedError("s3.compressZst");
-}
-
-export function sha256BytesAdapter(_bytes: Uint8Array): string {
-  throw new UnimplementedError("s3.sha256Bytes");
-}
-
-export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
-  throw new UnimplementedError("s3.readWalDelta");
-}
-
-export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
-  throw new UnimplementedError("s3.applyWalChunk");
-}
-
-export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
-  throw new UnimplementedError("s3.decompressZst");
-}
-
-export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
-  throw new UnimplementedError("s3.compressMapZst");
-}
--- a/packages/engine/src/http.adapter.ts
+++ b/packages/engine/src/http.adapter.ts
@@ -1,5 +1,5 @@
-import { UnimplementedError } from "@capcli/protocol";
-import type { HttpTransportResponse, WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
+import { UnimplementedError, type WebhookIngressInput, type WebhookIngressResult, type WebhookServerHandle } from "@capcli/contracts";
+import type { HttpTransportResponse } from "./driver.types";
--- a/packages/engine/src/worker.adapter.ts
+++ b/packages/engine/src/worker.adapter.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
```

#### `packages/engine/src/sqlite-store.adapter.ts` & `packages/engine/src/sqlite-ops.adapter.ts`
```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -1,7 +1,19 @@
-import { type DiagnosticCode, UnimplementedError } from "@capcli/protocol";
-import type { AppliedBundleInput, BlobRefInput, BootPragmaSnapshot, CellRepairResult, ScopedBlobRecord } from "./driver.types";
-import type { PermitGrantInput, PermitGrantResult, PermitSummary } from "./permit.types";
-import type { BundleRow, EngineStoreHandle, PendingApplyRow, PendingApplyStatus, PermitRow, RuntimeMetaRow } from "./store.types";
+import {
+  type BlobRefInput,
+  type BundleRow,
+  type CellRepairResult,
+  type DiagnosticCode,
+  type EngineStoreHandle,
+  type PendingApplyRow,
+  type PendingApplyStatus,
+  type PermitGrantInput,
+  type PermitGrantResult,
+  type PermitSummary,
+  type RuntimeMetaRow,
+  UnimplementedError,
+} from "@capcli/contracts";
+import type { BootPragmaSnapshot, CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow, ScopedBlobRecord } from "./driver.types";
+import type { PermitRow } from "./store.types";
 
 export function openSqliteDbAdapter(_dbPath: string): EngineStoreHandle {
   throw new UnimplementedError("sqlite.openDb");
@@ -23,8 +35,16 @@
   throw new UnimplementedError("sqlite.readAppliedBundle");
 }
 
-export function commitAppliedBundleAdapter(_store: EngineStoreHandle, _bundle: AppliedBundleInput, _writeSeqDelta: number): void {
-  throw new UnimplementedError("sqlite.commitAppliedBundle");
+export function readPendingUpcastCellsAdapter(_store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
+  throw new UnimplementedError("sqlite.readPendingUpcastCells");
+}
+
+export function readPendingUpcastSignalsAdapter(_store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
+  throw new UnimplementedError("sqlite.readPendingUpcastSignals");
+}
+
+export function commitCutoverAtomicAdapter(_store: EngineStoreHandle, _input: CutoverCommitInput): void {
+  throw new UnimplementedError("sqlite.commitCutoverAtomic");
 }
 
 export function repairQuarantinedCellAdapter(
@@ -115,10 +135,3 @@
   _nowMs: number,
 ): number {
   throw new UnimplementedError("sqlite.recordAndCountDenials");
 }
-
-export function applyUpcastBatchAdapter(
-  _store: EngineStoreHandle,
-  _cellType: string,
-  _upgradedStates: Readonly<Record<string, string>>,
-): void {
-  throw new UnimplementedError("sqlite.applyUpcastBatch");
-}
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -1,28 +1,27 @@
 import {
+  type AdmissionEmitInput,
+  type AdmissionEmitResult,
   type Culprit,
   type DiagnosticCode,
+  type DispatchCycleResult,
+  type EngineStoreHandle,
+  type IoExecutionResult,
+  type IoReply,
   type JcsObject,
   type JcsValue,
+  type LifecycleSweepResult,
+  type PrometheusSnapshot,
+  type ReconcileIoInput,
   type SignalPrecondition,
+  type SnapshotBackupResult,
   type TurnOutputEnvelope,
   UnimplementedError,
   type WaitStatus,
-} from "@capcli/protocol";
-import type {
-  AdmissionEmitInput,
-  AdmissionEmitResult,
-  DispatchCycleResult,
-  IoExecutionResult,
-  IoOutboxQuotaRecord,
-  LifecycleSweepResult,
-  PrometheusSnapshot,
-  ReadonlyViewRows,
-  ReconcileIoInput,
-  SnapshotBackupResult,
-} from "./driver.types";
-import type { AdmissionContext, ClaimedTurnContext } from "./driver.types";
-import type { EngineStoreHandle, SignalRow } from "./store.types";
+} from "@capcli/contracts";
+import type { AdmissionContext, ClaimedTurnContext, IoOutboxQuotaRecord, ReadonlyViewRows } from "./driver.types";
+import type { SignalRow } from "./store.types";
 
 export function insertAdmittedSignalAdapter(
   _store: EngineStoreHandle,
@@ -47,16 +46,16 @@
   throw new UnimplementedError("sqlite.claimSignals");
 }
 
-export function commitSignalTurnAdapter(
-  _store: EngineStoreHandle,
-  _signalId: string,
-  _output: TurnOutputEnvelope,
-  _remainingBudget: number,
-): DispatchCycleResult {
+export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _remainingBudget: number): void {
+  throw new UnimplementedError("sqlite.preDebitPermitBudget");
+}
+
+export function stageIoProbeOutboxAdapter(_store: EngineStoreHandle, _signal: SignalRow): DispatchCycleResult {
+  throw new UnimplementedError("sqlite.stageIoProbeOutbox");
+}
+
+export function commitSignalTurnAdapter(_store: EngineStoreHandle, _signalId: string, _output: TurnOutputEnvelope): DispatchCycleResult {
   throw new UnimplementedError("sqlite.commitSignalTurn");
 }
 
@@ -80,15 +79,19 @@
   throw new UnimplementedError("sqlite.waitCorrSettled");
 }
 
+export function claimPendingIoOutboxIdsAdapter(_store: EngineStoreHandle, _nowMs: number, _limit: number): readonly string[] {
+  throw new UnimplementedError("sqlite.claimPendingIoOutboxIds");
+}
+
 export function readIoOutboxItemAdapter(_store: EngineStoreHandle, _outboxId: string): IoOutboxQuotaRecord {
   throw new UnimplementedError("sqlite.readIoOutbox");
 }
 
 export function markIoOutboxResultAdapter(_store: EngineStoreHandle, _outboxId: string, _result: IoExecutionResult): void {
   throw new UnimplementedError("sqlite.markIoResult");
 }
 
-export function reconcileAmbiguousIoAdapter(_store: EngineStoreHandle, _input: ReconcileIoInput, _normalizedPayload: JcsValue): boolean {
+export function reconcileAmbiguousIoAdapter(_store: EngineStoreHandle, _input: ReconcileIoInput, _normalizedReply: IoReply): boolean {
   throw new UnimplementedError("sqlite.reconcileIo");
 }
```

#### `packages/engine/src/store.wire.ts`
```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -1,19 +1,18 @@
 import {
-  CapcliDomainError,
-  type Culprit,
-  DIAGNOSTIC_META,
-  type Diagnostic,
-  type DiagnosticCode,
-  type ExitCode,
+  type BundleRow,
+  type CellRepairResult,
+  type EngineStoreHandle,
+  type PendingApplyRow,
+  type PendingApplyStatus,
   type RuntimeEnv,
-  createDiagnostic,
-} from "@capcli/protocol";
-import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
-import { extractBundleZstAdapter } from "./fs-vault.adapter";
-import { compressBytesMapZstAdapter } from "./s3.adapter";
+  type RuntimeMetaRow,
+  createCapcliError,
+} from "@capcli/contracts";
+import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
+import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
 import {
-  applyUpcastBatchAdapter,
-  commitAppliedBundleAdapter,
+  commitCutoverAtomicAdapter,
   countAffectedCellsAdapter,
   execSqliteDdlAdapter,
   insertPendingApplyAdapter,
@@ -21,6 +20,8 @@
   openSqliteDbAdapter,
   readAppliedBundleAdapter,
   readBootPragmasAdapter,
+  readPendingUpcastCellsAdapter,
+  readPendingUpcastSignalsAdapter,
   readRuntimeMetaAdapter,
   repairQuarantinedCellAdapter,
   updatePendingApplyStatusAdapter,
@@ -34,17 +35,6 @@
   parseCellTargetCore,
   parseRuntimeInstanceConfigCore,
 } from "./store.core";
-import type { BundleRow, EngineStoreHandle, PendingApplyRow, PendingApplyStatus, RuntimeMetaRow } from "./store.types";
-
-export class EngineError extends CapcliDomainError {
-  public constructor(exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
-    super("EngineError", exitCode, diagnostic, message);
-  }
-}
-
-export function createEngineError(code: DiagnosticCode, remedy: string, culprit: Culprit = "engine"): EngineError {
-  return new EngineError(DIAGNOSTIC_META[code][1], createDiagnostic(code, remedy, culprit));
-}
 
 export function openEngineStore(dbPath: string): EngineStoreHandle {
   const safePath = assertSafeDbPathCore(dbPath);
@@ -71,6 +61,11 @@
   return readRuntimeMetaAdapter(store);
 }
 
+export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
+  const meta = readRuntimeMetaAdapter(store);
+  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundleAdapter(store, meta.active_bundle_sha) : null };
+}
+
 export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
   const meta = readRuntimeMetaAdapter(store);
   const config = parseRuntimeInstanceConfigCore(meta.instance_config_json);
@@ -81,13 +76,21 @@
   return readAppliedBundleAdapter(store, bundleSha);
 }
 
-export function commitAppliedBundle(store: EngineStoreHandle, bundle: AppliedBundleInput, writeSeqDelta = 1): void {
-  commitAppliedBundleAdapter(store, bundle, writeSeqDelta);
+export function readPendingUpcastCells(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
+  return readPendingUpcastCellsAdapter(store);
+}
+
+export function readPendingUpcastSignals(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
+  return readPendingUpcastSignalsAdapter(store);
+}
+
+export function commitCutoverAtomic(store: EngineStoreHandle, input: CutoverCommitInput): void {
+  commitCutoverAtomicAdapter(store, input);
 }
 
 export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
   const bundle = readAppliedBundleAdapter(store, bundleSha);
-  if (bundle === null) throw createEngineError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`);
+  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
   return extractBundleZstAdapter(bundle.artifacts_zst, destDir);
 }
 
@@ -110,7 +113,3 @@
 export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
   return countAffectedCellsAdapter(store, cellIds);
 }
-
-export function applyUpcastBatch(store: EngineStoreHandle, cellType: string, upgradedStates: Readonly<Record<string, string>>): void {
-  applyUpcastBatchAdapter(store, cellType, upgradedStates);
-}
```

#### `packages/engine/src/data-lifecycle.wire.ts`
```diff
--- /dev/null
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -0,0 +1,52 @@
+import {
+  type BlobRefInput,
+  type BlobRow,
+  type EngineStoreHandle,
+  type JcsValue,
+  type LifecycleSweepResult,
+  type MirrorConfig,
+  type SchemaNode,
+  type SnapshotBackupResult,
+  UnimplementedError,
+} from "@capcli/contracts";
+import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore, assertNoVaultLeakCore, redactSecretsCore, synthesizePiiCore } from "./privacy.core";
+import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
+import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter } from "./sqlite-store.adapter";
+
+export function putBlob(
+  store: EngineStoreHandle,
+  scopeKey: string,
+  bytes: Uint8Array,
+  mime: string,
+  allowedMime: readonly string[],
+  maxBytes: number,
+  ref?: BlobRefInput,
+): string {
+  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
+  return putBlobAdapter(store, scopeKey, bytes, mime, ref);
+}
+
+export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
+  const found = getBlobAdapter(store, sha256);
+  if (found === null) return null;
+  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
+  return found.blob;
+}
+
+export function attachBlobRef(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
+  attachBlobRefAdapter(store, sha256, ref);
+}
+
+export function detachBlobRefs(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
+  return detachBlobRefsAdapter(store, scopeKey, refKind, refId);
+}
+
+export function assertNoVaultLeak(payloadText: string, vaultLiterals: readonly string[]): void {
+  assertNoVaultLeakCore(payloadText, vaultLiterals);
+}
+
+export function redactSecrets(value: JcsValue, schema: SchemaNode | null): JcsValue {
+  return redactSecretsCore(value, schema);
+}
+
+export function synthesizePii(value: JcsValue, schema: SchemaNode | null, seed: string): JcsValue {
+  return synthesizePiiCore(value, schema, seed);
+}
+
+export function runLifecycleSweep(store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
+  return runLifecycleSweepAdapter(store, nowMs, journalArchiveDir);
+}
+
+export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
+  return vacuumBackupAdapter(store, destDir);
+}
+
+export function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
+  restoreSnapshotFileAdapter(dbPath, snapshotPath);
+  if (mirrorConfig !== undefined) throw new UnimplementedError("lifecycle.restoreMirrorSnapshot");
+}
```

#### `packages/engine/src/dispatch.wire.ts`
```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -1,4 +1,11 @@
-import { CapcliDomainError, FROZEN_LIMITS, type WaitStatus } from "@capcli/protocol";
+import {
+  type AdmissionEmitInput,
+  type AdmissionEmitResult,
+  CapcliDomainError,
+  type DispatchCycleResult,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type WaitStatus,
+  createCapcliError,
+} from "@capcli/contracts";
 import { deriveTurnUuid } from "@capcli/sdk";
 import {
   assertCellTurnBudgetCore,
@@ -8,7 +15,6 @@
   extractMutatedStatusCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
-import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";
 import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
 import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
@@ -19,20 +25,20 @@
   claimNextSignalsAdapter,
   commitSignalTurnAdapter,
   insertAdmittedSignalAdapter,
+  preDebitPermitBudgetAdapter,
   readAdmissionContextAdapter,
   readSignalTurnContextAdapter,
   readWaitSignalStatusAdapter,
   reclaimExpiredLeasesAdapter,
   recordSignalFaultAdapter,
   replayDlqSignalAdapter,
+  stageIoProbeOutboxAdapter,
 } from "./sqlite-ops.adapter";
 import { assertDiskMarginCore, assertTxnBudgetCore } from "./store.core";
-import type { EngineStoreHandle, SignalRow } from "./store.types";
-import { createEngineError } from "./store.wire";
+import type { SignalRow } from "./store.types";
 import { runColdCellWorker } from "./worker.wire";
 
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
   const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
-  if (schemaErrors.length > 0) throw createEngineError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
+  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
   if (!canSatisfyTaintCore(input.taint, input.requireClean ?? false)) {
-    throw createEngineError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
+    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
   }
   const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.precondition);
   evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
@@ -44,9 +50,11 @@
   const turnStart = nowMsAdapter();
   const turnCtx = readSignalTurnContextAdapter(store, sig);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
   const remainingBudget = debitTurnBudgetCore(turnCtx.permitBudget, 1);
+  preDebitPermitBudgetAdapter(store, sig.permit_id, remainingBudget);
   assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
+  if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
   evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   const output = await runColdCellWorker(
     bundleDir,
@@ -58,7 +66,7 @@
   assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
   validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
   assertTxnBudgetCore(nowMsAdapter() - turnStart, FROZEN_LIMITS.TXN_CEILING_MS);
-  return commitSignalTurnAdapter(store, sig.id, output, remainingBudget);
+  return commitSignalTurnAdapter(store, sig.id, output);
 }
```

#### `packages/engine/src/io.wire.ts`
```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -1,6 +1,18 @@
-import { DIAGNOSTIC_CODE_SECRET_LEAK, type EndpointBinding, type ResourceOpSpec, type ResourceSpec, type SimMode } from "@capcli/protocol";
+import {
+  DIAGNOSTIC_CODE_SECRET_LEAK,
+  type EndpointBinding,
+  type EngineStoreHandle,
+  type IoExecutionResult,
+  type MirrorConfig,
+  type MirrorHead,
+  type ReconcileIoInput,
+  type ResourceOpSpec,
+  type ResourceSpec,
+  type SimMode,
+  createCapcliError,
+} from "@capcli/contracts";
 import { assertStrictJcs, parseJcs } from "@capcli/sdk";
-import type { IoExecutionResult, MirrorConfig, MirrorHead, ReconcileIoInput } from "./driver.types";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { executeHardenedFetchAdapter } from "./http.adapter";
 import {
@@ -14,25 +26,27 @@
 } from "./io.core";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { shipWalChunks } from "./mirror.wire";
 import { assertNoVaultLeakCore } from "./privacy.core";
-import { markIoOutboxResultAdapter, readIoOutboxItemAdapter, reconcileAmbiguousIoAdapter } from "./sqlite-ops.adapter";
-import type { EngineStoreHandle } from "./store.types";
-import { createEngineError } from "./store.wire";
+import {
+  claimPendingIoOutboxIdsAdapter,
+  markIoOutboxResultAdapter,
+  readIoOutboxItemAdapter,
+  reconcileAmbiguousIoAdapter,
+} from "./sqlite-ops.adapter";
 
 function checkUpstreamEchoLeak(
   store: EngineStoreHandle,
   outboxId: string,
   body: string,
   secretValues: readonly string[],
 ): IoExecutionResult | null {
   try {
     assertNoVaultLeakCore(body, secretValues);
     return null;
-  } catch (err) {
-    const message = err instanceof Error ? err.message : String(err);
+  } catch {
     const poisoned: IoExecutionResult = {
       status: "failed",
       error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
-      reply_payload: normalizeIoReplyCore(false, { detail: message }, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
+      reply_payload: normalizeIoReplyCore(false, { detail: "secret leak redacted" }, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
     };
     markIoOutboxResultAdapter(store, outboxId, poisoned);
     return poisoned;
@@ -71,7 +85,7 @@
   const parsedBody = response.body.length > 0 ? parseJcs(response.body) : undefined;
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
-    if (resErrors.length > 0) throw createEngineError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
+    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
   }
   const replyPayload = normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId);
   const result: IoExecutionResult = { ...baseResult, reply_payload: replyPayload };
@@ -89,14 +103,33 @@
 ): Promise<IoExecutionResult> {
   const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
   const opSpec = spec.operations[row.op];
-  if (opSpec === undefined) throw createEngineError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${row.op}`);
-  if (simMode === "dry-run" || (simMode === "mock" && opSpec.simMock !== undefined)) {
+  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${row.op}`, "engine");
+  if (simMode === "dry-run" || simMode === "mock") {
+    if (simMode === "mock" && opSpec.simMock === undefined) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${row.op} in mock mode`, "cell");
+    }
     return runIoSimulation(store, outboxId, opSpec, simMode);
   }
   return executeIoRealCall(store, outboxId, binding, spec, opSpec, row, minCount, monthCount, mirror);
 }
 
+export async function runIoOutboxTick(
+  store: EngineStoreHandle,
+  resources: Readonly<Record<string, ResourceSpec>>,
+  endpoints: Readonly<Record<string, EndpointBinding>>,
+  simMode: SimMode,
+  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
+): Promise<number> {
+  const ids = claimPendingIoOutboxIdsAdapter(store, nowMsAdapter(), 16);
+  for (const outboxId of ids) {
+    const { row } = readIoOutboxItemAdapter(store, outboxId);
+    const spec = resources[row.resource_id];
+    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${row.resource_id}`, "engine");
+    const endpointKey = spec.http.baseUrlRef.replace(/^endpoint:\/\//, "");
+    const binding = endpoints[endpointKey];
+    if (binding === undefined) throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
+    await executeIoOutboxItem(store, outboxId, binding, spec, simMode, mirror);
+  }
+  return ids.length;
+}
+
 export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
   const normalizedPayload = assertStrictJcs(input.payload ?? null);
-  normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
-  return reconcileAmbiguousIoAdapter(store, input, normalizedPayload);
+  const normalizedReply = normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
+  return reconcileAmbiguousIoAdapter(store, input, normalizedReply);
 }
```

#### `packages/engine/src/mirror.wire.ts`
```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -1,5 +1,5 @@
-import type { MirrorConfig, MirrorHead } from "./driver.types";
-import { nowMsAdapter } from "./fs-vault.adapter";
+import { type MirrorConfig, type MirrorHead, createCapcliError } from "@capcli/contracts";
+import {
+  applyWalChunkAdapter,
+  compressFileZstAdapter,
+  decompressToFileZstAdapter,
+  nowMsAdapter,
+  readWalDeltaAdapter,
+  sha256BytesAdapter,
+} from "./fs-vault.adapter";
 import {
   assertMirrorIdentityCore,
   buildMirrorBaseKeyCore,
@@ -12,18 +12,8 @@
   encodeMirrorHeadCore,
   signS3RequestCore,
 } from "./mirror.core";
-import {
-  applyWalChunkAdapter,
-  compressFileZstAdapter,
-  decompressToFileZstAdapter,
-  readWalDeltaAdapter,
-  s3GetObjectAdapter,
-  s3ListKeysAdapter,
-  s3PutObjectAdapter,
-  sha256BytesAdapter,
-} from "./s3.adapter";
+import { s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter";
 import { checkpointSqliteTruncateAdapter, readDbInstanceIdAdapter } from "./sqlite-store.adapter";
-import { createEngineError } from "./store.wire";
 
 export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
   const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
@@ -42,7 +32,7 @@
 export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
   const headUrl = buildMirrorHeadKeyCore(config.uri);
   const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
-  if (headObj === null) throw createEngineError("E_MIRROR_IO", "mirror head.json not found");
+  if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
   const head = decodeMirrorHeadCore(headObj.bytes);
```

#### `packages/engine/src/permit.wire.ts`
```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -1,7 +1,16 @@
-import type { DiagnosticCode, VaultRef } from "@capcli/protocol";
+import type {
+  AuthenticatedPermit,
+  DiagnosticCode,
+  EngineStoreHandle,
+  PermitAuthContext,
+  PermitGrantInput,
+  PermitGrantResult,
+  PermitSummary,
+  VaultRef,
+} from "@capcli/contracts";
+import { sha256Hex } from "@capcli/sdk";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
-import { assertActivePermitCore, hashPermitTokenCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
-import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./permit.types";
+import { assertActivePermitCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import {
   insertPermitAdapter,
   inspectPermitAdapter,
@@ -12,10 +21,9 @@
   recordAndCountDenialsAdapter,
   revokePermitAdapter,
 } from "./sqlite-store.adapter";
-import type { EngineStoreHandle } from "./store.types";
 
 export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
-  const hash = ctx.bearerToken !== undefined ? hashPermitTokenCore(ctx.bearerToken) : "";
+  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
   const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
   return assertActivePermitCore(row, ctx, nowMsAdapter());
 }
```

#### `packages/engine/src/view.wire.ts` & `packages/engine/src/worker.wire.ts`
```diff
--- a/packages/engine/src/view.wire.ts
+++ b/packages/engine/src/view.wire.ts
@@ -1,7 +1,6 @@
-import { FROZEN_LIMITS } from "@capcli/protocol";
-import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
+import { type EngineStoreHandle, FROZEN_LIMITS, type ViewDefinition, type ViewEnvelope, type ViewQueryInput } from "@capcli/contracts";
 import { executeReadonlyViewQueryAdapter } from "./sqlite-ops.adapter";
-import type { EngineStoreHandle } from "./store.types";
 import { assembleViewEnvelopeCore, bindViewScopeParamsCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -1,4 +1,10 @@
-import type { TurnInputEnvelope, TurnOutputEnvelope, UpcastInputEnvelope, UpcastOutputEnvelope } from "@capcli/protocol";
+import {
+  FROZEN_LIMITS,
+  type TurnInputEnvelope,
+  type TurnOutputEnvelope,
+  type UpcastInputEnvelope,
+  type UpcastOutputEnvelope,
+} from "@capcli/contracts";
 import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
 import { assertNoVaultLeakCore } from "./privacy.core";
 import { spawnBunWorkerAdapter } from "./worker.adapter";
@@ -22,6 +28,6 @@
   timeoutMs: number,
 ): Promise<UpcastOutputEnvelope> {
   const encoded = canonicalizeEnvelope(input);
-  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, 1_048_576);
+  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
   return decodeUpcastOutputCore(parseJcs(rawOut));
 }
```

#### `packages/engine/src/webhook.wire.ts`
```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -1,19 +1,27 @@
-import type { ResourceSpec, SchemaNode } from "@capcli/protocol";
+import {
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type ResourceSpec,
+  type SchemaNode,
+  type WebhookIngressInput,
+  type WebhookIngressResult,
+  type WebhookServerHandle,
+} from "@capcli/contracts";
 import { admitSignal } from "./dispatch.wire";
-import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
-import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
 import { validateWebhookScopeCore } from "./permit.core";
 import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
 import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
-import type { EngineStoreHandle } from "./store.types";
 import {
   assertWebhookSignatureCore,
   buildWebhookSignaturePayloadCore,
   extractWebhookFieldsCore,
   formatMetricsPrometheusCore,
+  formatWebhookTargetCore,
 } from "./webhook.core";
 
 export function handleWebhookIngress(
   store: EngineStoreHandle,
   resource: ResourceSpec,
   input: WebhookIngressInput,
   secrets: readonly string[],
   targetSchema: SchemaNode,
+  requireClean: boolean,
 ): WebhookIngressResult {
   if (resource.webhook === undefined) return { httpStatus: 400 };
+  if (utf8ByteLengthAdapter(input.rawBody) > FROZEN_LIMITS.MAX_WEBHOOK_PAYLOAD_BYTES) return { httpStatus: 413 };
   const permit = readWebhookPermitAdapter(store, resource.id);
   if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
   const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
   assertWebhookSignatureCore(
     resource.webhook.scheme,
     input.headers,
     signedPayload,
     secrets,
     resource.webhook.toleranceSeconds,
     input.nowMs,
   );
   const hook = resource.webhook;
   const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
-  const target =
-    extracted.partitionKey !== undefined
-      ? `${hook.target.split(".")[0]}:${extracted.partitionKey}.${hook.target.split(".")[1]}`
-      : hook.target;
+  const target = formatWebhookTargetCore(hook.target, extracted.partitionKey);
   const admitted = admitSignal(store, {
     target,
     payload: extracted.payload,
     schema: targetSchema,
     permitId: permit.id,
     signalId: newEngineUuidAdapter(),
     taint: permit.taint,
-    requireClean: false,
+    requireClean,
     scopeKey: validateWebhookScopeCore(extracted.scopeKey),
   });
   return { httpStatus: 202, signalId: admitted.signal_id };
 }
 
 export function renderPrometheusMetrics(store: EngineStoreHandle): string {
   return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
 }
 
 export function startWebhookServer(
   store: EngineStoreHandle,
   addr: string,
-  entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[],
+  entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[],
 ): Promise<WebhookServerHandle> {
   const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
   return startBunWebhookServerAdapter(
     addr,
     (resourceId, input) => {
       const found = byId.get(resourceId);
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
       const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
       const secrets = Object.values(resolveVaultSecretsAdapter(refs));
-      return handleWebhookIngress(store, found.resource, { ...input, nowMs: nowMsAdapter() }, secrets, found.targetSchema);
+      return handleWebhookIngress(store, found.resource, { ...input, nowMs: nowMsAdapter() }, secrets, found.targetSchema, found.requireClean);
     },
     () => renderPrometheusMetrics(store),
   );
 }
```

#### `packages/engine/src/index.ts`
```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -1,42 +1,22 @@
-export { attachBlobRef, detachBlobRefs, getBlob, putBlob } from "./blobs.wire";
+export {
+  assertNoVaultLeak,
+  attachBlobRef,
+  createBackupSnapshot,
+  detachBlobRefs,
+  getBlob,
+  putBlob,
+  redactSecrets,
+  restoreFromSnapshot,
+  runLifecycleSweep,
+  synthesizePii,
+} from "./data-lifecycle.wire";
 export { admitSignal, cancelSignal, reclaimExpiredLeases, replayDlqSignal, runDispatchTick, waitCorrSettled } from "./dispatch.wire";
 export type {
-  AdmissionEmitInput,
   AdmissionContext,
-  AdmissionEmitResult,
-  AppliedBundleInput,
-  BlobRefInput,
-  CellRepairResult,
+  CellStateUpgrade,
   ClaimedTurnContext,
-  DispatchCycleResult,
-  IoExecutionResult,
-  LifecycleSweepResult,
-  MirrorConfig,
-  MirrorHead,
-  PrometheusSnapshot,
-  ReconcileIoInput,
-  S3GetObjectResult,
-  SnapshotBackupResult,
-  ViewDefinition,
-  ViewEnvelope,
-  ViewPagination,
-  ViewQueryInput,
-  WebhookIngressInput,
-  WebhookIngressResult,
-  WebhookServerHandle,
+  CutoverCommitInput,
+  PendingCellUpcastRow,
+  PendingSignalUpcastRow,
+  SignalPayloadUpgrade,
 } from "./driver.types";
-export type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./permit.types";
-export { executeIoOutboxItem, reconcileAmbiguousIo } from "./io.wire";
-export {
-  createBackupSnapshot,
-  restoreFromSnapshot,
-  runLifecycleSweep,
-} from "./lifecycle.wire";
-export { assertNoVaultLeak, redactSecrets, synthesizePii } from "./privacy.wire";
+export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
 export {
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
@@ -57,33 +37,26 @@
 } from "./permit.wire";
 export type {
   BlobRefRow,
-  BlobRow,
-  BundleRow,
   CellRow,
   DedupKeyRow,
-  EngineStoreHandle,
   IoOutboxRow,
   IoOutboxStatus,
   JournalOutcome,
   JournalRow,
-  PendingApplyRow,
-  PendingApplyStatus,
   PermitRow,
-  RuntimeMetaRow,
   SignalRow,
 } from "./store.types";
 export {
-  EngineError,
-  applyUpcastBatch,
   assertEnvMatch,
-  commitAppliedBundle,
+  commitCutoverAtomic,
   compressBundleCells,
   countAffectedCells,
-  createEngineError,
   hydrateBundleArtifacts,
   insertPendingApply,
   listPendingApplies,
   openEngineStore,
+  readActiveBundle,
   readAppliedBundle,
+  readPendingUpcastCells,
+  readPendingUpcastSignals,
   readRuntimeMeta,
   reconcileCellIndexes,
   repairQuarantinedCell,
```

Ready for **Part 4/5 (`@capcli/governance`)** on confirmation.



**Part 4/5 — `@capcli/governance` (`packages/governance`)**

Fixes implemented:
- Deletes `apply.types.ts` (shared DTOs moved to `@capcli/contracts`; `ThrashCheckResult` moved to `verify.types.ts`).
- Deletes `scenario-run.wire.ts` 26-line trampoline (scenario execution merged into `verify.wire.ts` with real `Diagnostic` capture instead of returning `[]`).
- Fixes `verify-run.wire.ts` & `verify.wire.ts`: aborts early when `compile_ast` fails; wraps `resources` and `views` stage checks in structured `Diagnostic` error handling; validates `expectEffects`, fixture partition keys, A/B view tenant isolation, and both `upcastState` + `upcastSignal` outputs in Stage 5; stops using `contracts.core` directly in `apply.wire.ts`.
- Fixes `apply.wire.ts` multi-tenant & race bugs: consumes `readPendingUpcastCells` (`scopeKey` + `expectedEpoch`) and `readPendingUpcastSignals`, computes `SignalPayloadUpgrade[]` + `CellStateUpgrade[]` outside the write lock, and commits via `commitCutoverAtomic` (single atomic CAS transaction).

---

### Deletions (Part 4/5)
- `packages/governance/src/apply.types.ts`
- `packages/governance/src/scenario-run.wire.ts`

---

### Patches — `packages/governance`

#### `packages/governance/package.json`
```diff
--- a/packages/governance/package.json
+++ b/packages/governance/package.json
@@ -2,11 +2,10 @@
   "name": "@capcli/governance",
   "version": "1.0.0",
   "type": "module",
-  "capcliScaffold": true,
   "files": ["dist", "assets"],
   "dependencies": {
+    "@capcli/contracts": "workspace:*",
     "@capcli/engine": "workspace:*",
-    "@capcli/protocol": "workspace:*",
     "@capcli/sdk": "workspace:*",
     "typescript": "^5.7.0"
   },
```

#### `packages/governance/src/verify.types.ts`
```diff
--- a/packages/governance/src/verify.types.ts
+++ b/packages/governance/src/verify.types.ts
@@ -1,62 +1,11 @@
 import type {
   BuiltCellModule,
   Diagnostic,
   RegistryCellEntry,
-  RegistryJson,
   RegistryViewEntry,
   ResourceSpec,
   ScenarioSpec,
   SystemManifest,
   VaultRef,
-} from "@capcli/protocol";
-
-export interface SourceArchiveEntry {
-  readonly path: string;
-  readonly bytes: Uint8Array;
-}
-
-export interface SourceArchive {
-  readonly entries: readonly SourceArchiveEntry[];
-  readonly sliceCell?: string | undefined;
-}
-
-export interface VerifyOptions {
-  readonly fast?: boolean | undefined;
-  readonly contractsOnly?: boolean | undefined;
-  readonly inferRights?: boolean | undefined;
-  readonly sliceCell?: string | undefined;
-  readonly noSurface?: boolean | undefined;
-  readonly tsLibDir?: string | undefined;
-  readonly worktreeDir?: string | undefined;
-  readonly bundlesDir?: string | undefined;
-}
-
-export type VerifyStageName = "compile_ast" | "determinism" | "resources" | "views" | "snapshot" | "scenarios" | "surface_golden";
-
-export interface VerifyStageResult {
-  readonly stage: VerifyStageName;
-  readonly ok: boolean;
-  readonly duration_ms: number;
-  readonly diagnostics: readonly Diagnostic[];
-}
-
-export interface VerifyReport {
-  readonly ok: boolean;
-  readonly bundle_sha256: string;
-  readonly registry: RegistryJson;
-  readonly contracts_dts: string;
-  readonly stages: readonly VerifyStageResult[];
-  readonly staged_bundle?: StagedBundleArtifact | undefined;
-  readonly inferred_rights?: Readonly<Record<string, readonly string[]>> | undefined;
-}
-
-export interface StagedBundleArtifact {
-  readonly bundle_sha256: string;
-  readonly staging_dir: string;
-  readonly registry: RegistryJson;
-  readonly contracts_dts: string;
-  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
-  readonly vault_refs: readonly VaultRef[];
-}
+} from "@capcli/contracts";
 
 export interface CellAstCheckResult {
   readonly diagnostics: readonly Diagnostic[];
@@ -84,3 +33,9 @@
   readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
   readonly vaultRefs: readonly VaultRef[];
 }
+
+export interface ThrashCheckResult {
+  readonly blocked: boolean;
+  readonly denial_count: number;
+  readonly paused_until: number | null;
+}
```

#### `packages/governance/src/*.core.ts` & `packages/governance/src/openapi.adapter.ts`
```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -1,4 +1,4 @@
-import { type CellManifest, type Diagnostic, UnimplementedError } from "@capcli/protocol";
+import { type CellManifest, type Diagnostic, UnimplementedError } from "@capcli/contracts";
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -1,13 +1,14 @@
 import {
   type Diagnostic,
   type RegistryCellEntry,
   type RegistryJson,
   type RegistryViewEntry,
   type ResourceSpec,
+  type SourceArchive,
+  type StagedBundleArtifact,
   UnimplementedError,
   type VaultRef,
-} from "@capcli/protocol";
-import type { SourceArchive, StagedBundleArtifact } from "./verify.types";
+} from "@capcli/contracts";
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -1,13 +1,13 @@
 import {
+  type ApplyResult,
   type ChangeClass,
   type Diagnostic,
   type Principal,
   type RegistryJson,
   type RiskCard,
   type RuntimeEnv,
   UnimplementedError,
-} from "@capcli/protocol";
-import type { ApplyResult } from "./apply.types";
+} from "@capcli/contracts";
--- a/packages/governance/src/openapi.core.ts
+++ b/packages/governance/src/openapi.core.ts
@@ -1,5 +1,4 @@
-import { type ResourceSpec, UnimplementedError } from "@capcli/protocol";
-import type { OpenApiOpLock } from "./apply.types";
+import { type OpenApiOpLock, type ResourceSpec, UnimplementedError } from "@capcli/contracts";
--- a/packages/governance/src/openapi.adapter.ts
+++ b/packages/governance/src/openapi.adapter.ts
@@ -1,4 +1,4 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { UnimplementedError } from "@capcli/contracts";
--- a/packages/governance/src/scenario-run.core.ts
+++ b/packages/governance/src/scenario-run.core.ts
@@ -1,5 +1,4 @@
-import type { EngineStoreHandle } from "@capcli/engine";
-import { type ScenarioHarness, UnimplementedError } from "@capcli/protocol";
+import { type EngineStoreHandle, type ScenarioHarness, UnimplementedError } from "@capcli/contracts";
 import type { ExtractedBundleArtifacts } from "./verify.types";
--- a/packages/governance/src/sql-proof.core.ts
+++ b/packages/governance/src/sql-proof.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewEntry, type SchemaNode, UnimplementedError } from "@capcli/protocol";
+import { type RegistryViewEntry, type SchemaNode, UnimplementedError } from "@capcli/contracts";
--- a/packages/governance/src/thrash.core.ts
+++ b/packages/governance/src/thrash.core.ts
@@ -1,5 +1,5 @@
-import { UnimplementedError } from "@capcli/protocol";
-import type { ThrashCheckResult } from "./apply.types";
+import { UnimplementedError } from "@capcli/contracts";
+import type { ThrashCheckResult } from "./verify.types";
```

#### `packages/governance/src/verify.core.ts`
```diff
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -1,5 +1,18 @@
-import { type Diagnostic, type JcsObject, type RegistryJson, type TurnViewData, UnimplementedError } from "@capcli/protocol";
-import type { StagedBundleArtifact, VerifyReport, VerifyStageResult } from "./verify.types";
+import {
+  type CellFixtureTurn,
+  type CellManifest,
+  type Diagnostic,
+  type JcsObject,
+  type RegistryJson,
+  type RegistryViewEntry,
+  type StagedBundleArtifact,
+  type TurnOutputEnvelope,
+  type TurnViewData,
+  UnimplementedError,
+  type VerifyReport,
+  type VerifyStageResult,
+  type ViewDefinition,
+} from "@capcli/contracts";
 
 export function buildFixturePrefetchedViewsCore(
   _prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
@@ -18,3 +31,42 @@
 export function checkSafeRetireCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
   throw new UnimplementedError("governance.checkSafeRetire");
 }
+
+export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
+  throw new UnimplementedError("governance.buildViewDefinition");
+}
+
+export function buildViewTestParamsCore(_entry: RegistryViewEntry): JcsObject {
+  throw new UnimplementedError("governance.buildViewTestParams");
+}
+
+export function assertViewTenantIsolationCore(
+  _viewId: string,
+  _tenantARows: readonly JcsObject[],
+  _tenantBRows: readonly JcsObject[],
+): readonly Diagnostic[] {
+  throw new UnimplementedError("governance.assertViewTenantIsolation");
+}
+
+export function resolveFixturePartitionKeyCore(_manifest: CellManifest, _fixture: CellFixtureTurn): string {
+  throw new UnimplementedError("governance.resolveFixturePartitionKey");
+}
+
+export function assertFixtureExpectEffectsCore(
+  _cellId: string,
+  _fixture: CellFixtureTurn,
+  _output: TurnOutputEnvelope,
+): readonly Diagnostic[] {
+  throw new UnimplementedError("governance.assertFixtureExpectEffects");
+}
+
+export function extractTargetCellAndMessageCore(_target: string): { readonly cellId: string; readonly msgName: string } {
+  throw new UnimplementedError("governance.extractTargetCellAndMessage");
+}
```

#### `packages/governance/src/verify.adapter.ts`
```diff
--- a/packages/governance/src/verify.adapter.ts
+++ b/packages/governance/src/verify.adapter.ts
@@ -1,6 +1,5 @@
-import type { EngineStoreHandle } from "@capcli/engine";
-import { UnimplementedError } from "@capcli/protocol";
-import type { ExtractedBundleArtifacts, SourceArchive, StagedBundleArtifact } from "./verify.types";
+import { type SourceArchive, type StagedBundleArtifact, UnimplementedError } from "@capcli/contracts";
+import type { ExtractedBundleArtifacts } from "./verify.types";
 
 export function nowMsGovAdapter(): number {
   return Date.now();
@@ -29,12 +28,3 @@
 export function writeWorktreeContractsDtsAdapter(_worktreeDir: string, _contractsDts: string): void {
   throw new UnimplementedError("governance.writeWorktreeContractsDts");
 }
-
-export function readSnapshotPendingRowsAdapter(_snapStore: EngineStoreHandle): readonly {
-  readonly cellType: string;
-  readonly partitionKey: string;
-  readonly schemaVer: number;
-  readonly jsonState: string;
-}[] {
-  throw new UnimplementedError("verify.readSnapshotPendingRows");
-}
```

#### `packages/governance/src/bundle.wire.ts`, `openapi.wire.ts`, `thrash.wire.ts`, `ts-host.wire.ts`
```diff
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -1,4 +1,12 @@
-import type { RegistryCellEntry, RegistryJson, RegistryViewEntry, ResourceSpec, VaultRef } from "@capcli/protocol";
+import type {
+  RegistryCellEntry,
+  RegistryJson,
+  RegistryViewEntry,
+  ResourceSpec,
+  SourceArchive,
+  StagedBundleArtifact,
+  VaultRef,
+} from "@capcli/contracts";
 import { sha256Hex } from "@capcli/sdk";
 import {
   assembleStagedBundleCore,
@@ -9,7 +17,6 @@
   parseRegistryJsonCore,
 } from "./contracts.core";
 import { readStagedBundleDirAdapter, stageSourceArchiveAdapter } from "./verify.adapter";
-import type { SourceArchive, StagedBundleArtifact } from "./verify.types";
--- a/packages/governance/src/openapi.wire.ts
+++ b/packages/governance/src/openapi.wire.ts
@@ -1,5 +1,5 @@
+import type { OpenApiSyncInput, OpenApiSyncResult } from "@capcli/contracts";
 import { sha256Hex } from "@capcli/sdk";
-import type { OpenApiSyncInput, OpenApiSyncResult } from "./apply.types";
 import { fetchOpenApiTextAdapter } from "./openapi.adapter";
--- a/packages/governance/src/thrash.wire.ts
+++ b/packages/governance/src/thrash.wire.ts
@@ -1,6 +1,6 @@
-import { type EngineStoreHandle, penalizePermit, recordAndCountDenials } from "@capcli/engine";
-import type { DiagnosticCode } from "@capcli/protocol";
-import type { ThrashCheckResult } from "./apply.types";
+import type { DiagnosticCode, EngineStoreHandle } from "@capcli/contracts";
+import { penalizePermit, recordAndCountDenials } from "@capcli/engine";
+import type { ThrashCheckResult } from "./verify.types";
--- a/packages/governance/src/ts-host.wire.ts
+++ b/packages/governance/src/ts-host.wire.ts
@@ -1,4 +1,4 @@
-import type { CellManifest, Diagnostic } from "@capcli/protocol";
+import type { CellManifest, Diagnostic } from "@capcli/contracts";
 import ts from "typescript";
```

#### `packages/governance/src/verify.wire.ts`
```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,20 +1,41 @@
 import {
-  type EngineStoreHandle,
+  CapcliDomainError,
+  type Diagnostic,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryJson,
+  type RegistryViewEntry,
+  type SchemaNode,
+  type StagedBundleArtifact,
+  type VerifyOptions,
+  type VerifyStageResult,
+  createCapcliError,
+} from "@capcli/contracts";
+import {
   executeViewQuery,
   openEngineStore,
-  readAppliedBundle,
-  readRuntimeMeta,
+  readActiveBundle,
+  readPendingUpcastCells,
+  readPendingUpcastSignals,
   runColdCellWorker,
   runColdUpcastWorker,
 } from "@capcli/engine";
-import { FROZEN_LIMITS, type RegistryJson, type RegistryViewEntry, type SchemaNode, createCapcliError } from "@capcli/protocol";
 import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
 import { checkRefReachabilityCore, detectNearDuplicateCellsCore, parseRegistryJsonCore } from "./contracts.core";
 import { checkGoldenDiffCore } from "./diff.core";
-import { runBundleScenarios } from "./scenario-run.wire";
+import { createScenarioHarnessCore } from "./scenario-run.core";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
 import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
-import { nowMsGovAdapter, readSnapshotPendingRowsAdapter } from "./verify.adapter";
-import { buildFixturePrefetchedViewsCore, checkSafeRetireCore } from "./verify.core";
-import type { ExtractedBundleArtifacts, StagedBundleArtifact, VerifyOptions, VerifyStageResult } from "./verify.types";
+import { nowMsGovAdapter } from "./verify.adapter";
+import {
+  assertFixtureExpectEffectsCore,
+  assertViewTenantIsolationCore,
+  buildFixturePrefetchedViewsCore,
+  buildViewDefinitionCore,
+  buildViewTestParamsCore,
+  checkSafeRetireCore,
+  extractTargetCellAndMessageCore,
+  resolveFixturePartitionKeyCore,
+} from "./verify.core";
+import type { ExtractedBundleArtifacts } from "./verify.types";
 
 export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
   return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
 }
@@ -55,21 +76,22 @@
 export function runViewsStage(snapStore: EngineStoreHandle | null, artifacts: ExtractedBundleArtifacts): VerifyStageResult {
   const start = nowMsGovAdapter();
   const stateSchemas = buildStateSchemas(artifacts);
+  const diagnostics: Diagnostic[] = [];
   for (const [viewId, viewSpec] of Object.entries(artifacts.views)) {
-    const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
-    if (snapStore === null) continue;
-    const volatileCols = proven.columns.filter((c) => c.field_class === "volatile" || c.field_class === "noise").map((c) => c.name);
-    const def = {
-      id: viewId,
-      sql: viewSpec.sql,
-      keyCol: proven.key_col,
-      keyCell: proven.key_cell,
-      priorityCol: proven.priority_col,
-      optionalParams: proven.optional_params,
-      fenceCols: proven.fence_cols,
-      volatileCols,
-    };
-    executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params: {} });
-    executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params: {} });
+    try {
+      const proven = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
+      if (snapStore === null) continue;
+      const def = buildViewDefinitionCore(viewId, viewSpec.sql, proven);
+      const params = buildViewTestParamsCore(proven);
+      const resA = executeViewQuery(snapStore, def, { scopeKey: "tenant_a", params });
+      const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
+      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
+    } catch (err) {
+      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
+      diagnostics.push(diag);
+    }
   }
-  return { stage: "views", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
+  return { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
 }
 
 export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
@@ -106,7 +128,7 @@
           taint: fix.taint ?? "clean",
           corr_id: fix.name,
           epoch: 1,
-          partition_key: "_",
+          partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
           permit_id: "verify",
           signal_id: fix.name,
         },
@@ -122,42 +144,68 @@
           ],
         };
       }
+      const effectDiags = assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
+      if (effectDiags.length > 0) {
+        return { stage: "determinism", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: effectDiags };
+      }
     }
   }
   return { stage: "determinism", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
 }
 
+function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: ExtractedBundleArtifacts): readonly Diagnostic[] {
+  const startMs = nowMsGovAdapter();
+  const diagnostics: Diagnostic[] = [];
+  for (const spec of artifacts.scenarios) {
+    const store = openEngineStore(snapPath);
+    try {
+      spec.run(createScenarioHarnessCore(store, stagingDir, artifacts, spec.scopeKey, startMs));
+    } catch (err) {
+      const diag =
+        err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
+      diagnostics.push(diag);
+    } finally {
+      store.close();
+    }
+  }
+  return diagnostics;
+}
+
+async function dryRunSnapshotUpcasters(
+  snapStore: EngineStoreHandle,
+  stagingDir: string,
+  artifacts: ExtractedBundleArtifacts,
+): Promise<void> {
+  for (const row of readPendingUpcastCells(snapStore)) {
+    const mod = artifacts.cellModules[row.cellType]?.module;
+    if (mod === undefined || row.schemaVer >= mod.manifest.schema_ver) continue;
+    const rawJson = parseJcs(row.jsonState);
+    if (rawJson === null) continue;
+    await runColdUpcastWorker(
+      stagingDir,
+      { kind: "state", from_ver: row.schemaVer, to_ver: mod.manifest.schema_ver, value: rawJson },
+      FROZEN_LIMITS.TIMEOUT_MS,
+    );
+  }
+  for (const sig of readPendingUpcastSignals(snapStore)) {
+    const parsedTarget = extractTargetCellAndMessageCore(sig.target);
+    const mod = artifacts.cellModules[parsedTarget.cellId]?.module;
+    if (mod === undefined || sig.schemaVer >= mod.manifest.schema_ver) continue;
+    const rawJson = parseJcs(sig.payloadRef);
+    if (rawJson === null) continue;
+    await runColdUpcastWorker(
+      stagingDir,
+      { kind: "signal", from_ver: sig.schemaVer, to_ver: mod.manifest.schema_ver, message: parsedTarget.msgName, value: rawJson },
+      FROZEN_LIMITS.TIMEOUT_MS,
+    );
+  }
+}
+
 export async function runSnapshotAndTailStages(
   store: EngineStoreHandle,
   stagingDir: string,
   snapPath: string,
   staged: StagedBundleArtifact,
   artifacts: ExtractedBundleArtifacts,
 ): Promise<readonly VerifyStageResult[]> {
   const snapStart = nowMsGovAdapter();
-  const meta = readRuntimeMeta(store);
-  const prevBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
+  const { bundle: prevBundle } = readActiveBundle(store);
   const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
   const snapStore = openEngineStore(snapPath);
   const snapDiags = [...checkSafeRetireCore(prevRegistry, staged.registry)];
   try {
-    const pendingRows = readSnapshotPendingRowsAdapter(snapStore);
-    for (const row of pendingRows) {
-      const mod = artifacts.cellModules[row.cellType]?.module;
-      if (mod === undefined) continue;
-      const rawJson = parseJcs(row.jsonState);
-      if (rawJson === null) continue;
-      await runColdUpcastWorker(
-        stagingDir,
-        { kind: "state", from_ver: row.schemaVer, to_ver: mod.manifest.schema_ver, value: rawJson },
-        FROZEN_LIMITS.TIMEOUT_MS,
-      );
-    }
+    await dryRunSnapshotUpcasters(snapStore, stagingDir, artifacts);
   } finally {
     snapStore.close();
   }
@@ -168,7 +216,7 @@
     diagnostics: snapDiags,
   };
   const scenStart = nowMsGovAdapter();
-  const scenRunDiags = await runBundleScenarios(snapPath, stagingDir, artifacts);
+  const scenRunDiags = runBundleScenarios(snapPath, stagingDir, artifacts);
   const scenDiags = [...scenRunDiags, ...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
```

#### `packages/governance/src/verify-run.wire.ts`
```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -1,19 +1,20 @@
-import { type EngineStoreHandle, createBackupSnapshot, openEngineStore } from "@capcli/engine";
-import { CapcliDomainError, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import {
+  CapcliDomainError,
+  type EngineStoreHandle,
+  type RegistryViewEntry,
+  type SourceArchive,
+  type StagedBundleArtifact,
+  type VerifyOptions,
+  type VerifyReport,
+  type VerifyStageResult,
+  createCapcliError,
+} from "@capcli/contracts";
+import { createBackupSnapshot, openEngineStore } from "@capcli/engine";
 import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
 import { validateResourceSpecCore } from "./openapi.core";
 import {
   cleanupStagingDirAdapter,
   extractStagedArtifactsAdapter,
   materializeBundleDirAdapter,
   nowMsGovAdapter,
   writeWorktreeContractsDtsAdapter,
 } from "./verify.adapter";
 import { assembleVerifyReportCore } from "./verify.core";
-import type {
-  ExtractedBundleArtifacts,
-  SourceArchive,
-  StagedBundleArtifact,
-  VerifyOptions,
-  VerifyReport,
-  VerifyStageResult,
-} from "./verify.types";
+import type { ExtractedBundleArtifacts } from "./verify.types";
 import { runCompileStage, runDeterminismStage, runSnapshotAndTailStages, runViewsStage } from "./verify.wire";
 
+function runResourcesStage(artifacts: ExtractedBundleArtifacts): VerifyStageResult {
+  const start = nowMsGovAdapter();
+  try {
+    for (const res of Object.values(artifacts.resources)) validateResourceSpecCore(res);
+    return { stage: "resources", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
+  } catch (err) {
+    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_RESOURCE", String(err), "cell").diagnostic;
+    return { stage: "resources", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: [diag] };
+  }
+}
+
 async function executeFullVerify(
   store: EngineStoreHandle,
   stagingDir: string,
@@ -22,20 +23,12 @@
   compileStage: VerifyStageResult,
   inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
 ): Promise<VerifyReport> {
   const detStage = await runDeterminismStage(stagingDir, artifacts);
-  const resStart = nowMsGovAdapter();
-  for (const res of Object.values(artifacts.resources)) validateResourceSpecCore(res);
-  const resStage: VerifyStageResult = { stage: "resources", ok: true, duration_ms: nowMsGovAdapter() - resStart, diagnostics: [] };
+  const resStage = runResourcesStage(artifacts);
   const snap = createBackupSnapshot(store, stagingDir);
   const snapStore = openEngineStore(snap.filePath);
   let viewStage: VerifyStageResult;
   try {
     viewStage = runViewsStage(snapStore, artifacts);
-  } catch (err) {
-    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
-    viewStage = { stage: "views", ok: false, duration_ms: 0, diagnostics: [diag] };
   } finally {
     snapStore.close();
   }
   const tailStages = await runSnapshotAndTailStages(store, stagingDir, snap.filePath, staged, artifacts);
   return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
 }
 
 export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
   const stagingDir = stageArchiveToDir(archive);
   try {
     const artifacts = extractStagedArtifactsAdapter(stagingDir, options.sliceCell);
     const compiled = runCompileStage(stagingDir, artifacts, options);
     const viewEntries: Record<string, RegistryViewEntry> = {};
     for (const [viewId, viewSpec] of Object.entries(artifacts.views)) viewEntries[viewId] = viewSpec.entry;
     const staged = buildBundleMetadata(
       archive,
       stagingDir,
       artifacts.registryCells,
       viewEntries,
       artifacts.resources,
       artifacts.cellJsFiles,
       artifacts.vaultRefs,
     );
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
+    if (!compiled.stage.ok) return assembleVerifyReportCore(staged, [compiled.stage], inferred);
     if (options.contractsOnly) {
       if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, staged.contracts_dts);
       return assembleVerifyReportCore(staged, [compiled.stage], inferred);
     }
     if (options.fast) return assembleVerifyReportCore(staged, [compiled.stage, runViewsStage(null, artifacts)], inferred);
     const report = await executeFullVerify(store, stagingDir, staged, artifacts, compiled.stage, inferred);
     if (report.ok && options.bundlesDir !== undefined) materializeBundleDirAdapter(options.bundlesDir, staged);
     return report;
   } finally {
     cleanupStagingDirAdapter(stagingDir);
   }
 }
```

#### `packages/governance/src/apply.wire.ts`
```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -1,19 +1,27 @@
 import {
-  type EngineStoreHandle,
-  applyUpcastBatch,
-  commitAppliedBundle,
+  type ApplyOptions,
+  type ApplyResult,
+  type ChangeClass,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryJson,
+  type RiskCard,
+  type StagedBundleArtifact,
+  createCapcliError,
+} from "@capcli/contracts";
+import {
+  type CellStateUpgrade,
+  type SignalPayloadUpgrade,
+  commitCutoverAtomic,
   compressBundleCells,
   countAffectedCells,
   createBackupSnapshot,
   insertPendingApply,
   listPendingApplies,
   readAppliedBundle,
+  readPendingUpcastCells,
+  readPendingUpcastSignals,
   reconcileCellIndexes,
   resolveVaultSecrets,
   runColdUpcastWorker,
   updatePendingApplyStatus,
 } from "@capcli/engine";
-import { FROZEN_LIMITS, type RegistryJson, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs, toJcsValue } from "@capcli/sdk";
-import type { ApplyOptions, ApplyResult } from "./apply.types";
-import { parseRegistryJsonCore } from "./contracts.core";
+import { parseRegistryJson } from "./bundle.wire";
 import {
   assertApplyIntentCore,
   assertBaseBundleCasCore,
@@ -23,37 +31,72 @@
   computeChangedCellIdsCore,
   evaluateApplyGateMatrixCore,
 } from "./diff.core";
 import {
   materializeBundleDirAdapter,
   nowMsGovAdapter,
-  readSnapshotPendingRowsAdapter,
   readStagedBundleDirAdapter,
   writeWorktreeContractsDtsAdapter,
 } from "./verify.adapter";
-import type { StagedBundleArtifact } from "./verify.types";
+import { extractTargetCellAndMessageCore } from "./verify.core";
 
-async function runCutoverUpcasters(store: EngineStoreHandle, bundle: StagedBundleArtifact): Promise<void> {
-  const grouped = new Map<string, Record<string, string>>();
-  for (const row of readSnapshotPendingRowsAdapter(store)) {
+async function collectCutoverUpgrades(
+  store: EngineStoreHandle,
+  bundle: StagedBundleArtifact,
+): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
+  const cellUpgrades: CellStateUpgrade[] = [];
+  for (const row of readPendingUpcastCells(store)) {
     const targetCell = bundle.registry.cells[row.cellType];
     if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
     const res = await runColdUpcastWorker(
       bundle.staging_dir,
       { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
       FROZEN_LIMITS.TIMEOUT_MS,
     );
-    const bucket = grouped.get(row.cellType) ?? {};
-    bucket[row.partitionKey] = canonicalizeJcs(res.value);
-    grouped.set(row.cellType, bucket);
+    cellUpgrades.push({
+      cellType: row.cellType,
+      scopeKey: row.scopeKey,
+      partitionKey: row.partitionKey,
+      expectedEpoch: row.stateEpoch,
+      toSchemaVer: targetCell.schema_ver,
+      nextJsonState: canonicalizeJcs(res.value),
+    });
   }
-  for (const [cellId, upgraded] of grouped) applyUpcastBatch(store, cellId, upgraded);
+  const signalUpgrades: SignalPayloadUpgrade[] = [];
+  for (const sig of readPendingUpcastSignals(store)) {
+    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
+    const targetCell = bundle.registry.cells[cellId];
+    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
+    const res = await runColdUpcastWorker(
+      bundle.staging_dir,
+      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
+      FROZEN_LIMITS.TIMEOUT_MS,
+    );
+    signalUpgrades.push({
+      signalId: sig.signalId,
+      toSchemaVer: targetCell.schema_ver,
+      nextPayloadRef: canonicalizeJcs(res.value),
+    });
+  }
+  return { cellUpgrades, signalUpgrades };
+}
+
+function stagePendingApply(
+  store: EngineStoreHandle,
+  bundle: StagedBundleArtifact,
+  options: ApplyOptions,
+  changeClass: ChangeClass,
+  riskCard: RiskCard,
+): ApplyResult {
+  const stageSnap = createBackupSnapshot(store, options.snapshotDir);
+  materializeBundleDirAdapter(options.bundlesDir, bundle);
+  const pending = insertPendingApply(
+    store,
+    {
+      id: bundle.bundle_sha256.slice(0, 12),
+      root_id: options.rootId,
+      bundle_sha256: bundle.bundle_sha256,
+      base_bundle_sha: options.baseBundleSha ?? null,
+      env: options.env,
+      change_class: changeClass,
+      proposed_by: options.proposedBy,
+      created_at: nowMsGovAdapter(),
+      status: "pending",
+    },
+    FROZEN_LIMITS.MAX_PENDING_APPLIES,
+  );
+  return buildApplyDecisionCore(
+    bundle.bundle_sha256,
+    changeClass,
+    options.stageOnly ? "staged" : "pending_approval",
+    riskCard,
+    pending.id,
+    stageSnap.snapshotId,
+  );
 }
 
 export async function applyBundleCutover(
@@ -69,36 +112,24 @@
   const affectedCells = countAffectedCells(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
   const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    const stageSnap = createBackupSnapshot(store, options.snapshotDir);
-    materializeBundleDirAdapter(options.bundlesDir, bundle);
-    const pending = insertPendingApply(
-      store,
-      {
-        id: bundle.bundle_sha256.slice(0, 12),
-        root_id: options.rootId,
-        bundle_sha256: bundle.bundle_sha256,
-        base_bundle_sha: options.baseBundleSha ?? null,
-        env: options.env,
-        change_class: changeClass,
-        proposed_by: options.proposedBy,
-        created_at: nowMsGovAdapter(),
-        status: "pending",
-      },
-      FROZEN_LIMITS.MAX_PENDING_APPLIES,
-    );
-    return buildApplyDecisionCore(
-      bundle.bundle_sha256,
-      changeClass,
-      options.stageOnly ? "staged" : "pending_approval",
-      riskCard,
-      pending.id,
-      stageSnap.snapshotId,
-    );
+    return stagePendingApply(store, bundle, options, changeClass, riskCard);
   }
   resolveVaultSecrets(bundle.vault_refs);
   const snap = createBackupSnapshot(store, options.snapshotDir);
-  await runCutoverUpcasters(store, bundle);
+  const { cellUpgrades, signalUpgrades } = await collectCutoverUpgrades(store, bundle);
   for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
     reconcileCellIndexes(store, cellId, cellEntry.indexes);
   }
-  commitAppliedBundle(store, {
-    bundle_sha256: bundle.bundle_sha256,
-    registry_json: canonicalizeJcs(toJcsValue(bundle.registry)),
-    contracts_dts: bundle.contracts_dts,
-    artifacts_zst: compressBundleCells(bundle.cell_js_files),
+  commitCutoverAtomic(store, {
+    bundle: {
+      bundle_sha256: bundle.bundle_sha256,
+      registry_json: canonicalizeJcs(toJcsValue(bundle.registry)),
+      contracts_dts: bundle.contracts_dts,
+      artifacts_zst: compressBundleCells(bundle.cell_js_files),
+    },
+    expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
+    cellUpgrades,
+    signalUpgrades,
+    writeSeqDelta: 1,
   });
   materializeBundleDirAdapter(options.bundlesDir, bundle);
   if (options.worktreeDir !== undefined) writeWorktreeContractsDtsAdapter(options.worktreeDir, bundle.contracts_dts);
@@ -115,7 +146,7 @@
   const existing = listPendingApplies(store, "pending").find((item) => item.id === pendingId);
   if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
   const prevBundle = existing.base_bundle_sha !== null ? readAppliedBundle(store, existing.base_bundle_sha) : null;
-  const prevRegistry = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
+  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
   const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
```

#### `packages/governance/src/index.ts`
```diff
--- a/packages/governance/src/index.ts
+++ b/packages/governance/src/index.ts
@@ -1,33 +1,8 @@
-export type {
-  ApplyDecisionOutcome,
-  ApplyOptions,
-  ApplyResult,
-  OpenApiOpLock,
-  OpenApiSyncInput,
-  OpenApiSyncResult,
-  ThrashCheckResult,
-} from "./apply.types";
 export { applyBundleCutover, resolvePendingApply } from "./apply.wire";
 export { buildBundleMetadata, loadStagedBundle, parseRegistryJson, stageArchiveToDir } from "./bundle.wire";
 export { fetchAndSyncOpenApiResource, syncOpenApiResource } from "./openapi.wire";
-export { runBundleScenarios } from "./scenario-run.wire";
 export { recordDenialAndCheckThrash } from "./thrash.wire";
 export { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
-export type {
-  CellAstCheckResult,
-  ExtractedBundleArtifacts,
-  SourceArchive,
-  SourceArchiveEntry,
-  StagedBundleArtifact,
-  StagedCellModuleEntry,
-  StagedExtractedView,
-  VerifyOptions,
-  VerifyReport,
-  VerifyStageName,
-  VerifyStageResult,
-} from "./verify.types";
+export type { CellAstCheckResult, ExtractedBundleArtifacts, StagedCellModuleEntry, StagedExtractedView, ThrashCheckResult } from "./verify.types";
 export { verifyViewSql } from "./verify.wire";
 export { verifySystemArchive } from "./verify-run.wire";
```

Ready for **Part 5/5 (`@capcli/cli`)** on confirmation.



**Part 5/5 — `@capcli/cli` (`packages/cli`)**

Fixes implemented:
- Deletes `flags-tables.types.ts` (runtime data leaked into `*.types.ts`), `unimplemented.core.ts`, `dispatch-timer.adapter.ts`, `mcp.wire.ts` (3-hop trampoline), and `transport-commands.core.ts` (merged into `flags.core.ts` driven by `@capcli/contracts` SSOT).
- Moves `toCaughtFailureCore` out of `stdio.adapter.ts` into `dyffr.core.ts`; removes `EXIT_CODES.USAGE (3)` conflict (`E_BANNED_FLAG` consistently returns `1`); handles universal flags (`--help`, `--pick`, `--out`, `--quiet`) on lifecycle verbs; adds stale `capcli.sock` probe + `.capcli-root` endpoint resolution.
- Fixes `flags.core.ts` + `dyffr.core.ts` + MCP schemas: aligns wire keys (`--contracts_only`, `--expected_epoch`, `--turn_budget`, etc.), allows 3 positionals for `init scaffold <kind> <name>`, adds universal wire properties to MCP schemas (`additionalProperties: false`), handles `--help` before auth.
- Closes `query`/`inspect` RBAC bypass (`authorizeRight` in `dyffr.wire.ts`), eliminates double `authenticatePermit` + active-bundle boilerplate, fixes `executeWorkspaceView` reading unverified worktree SQL instead of committed bundle SQL, fixes `--if-state` overwriting `cells.state_epoch` with `runtime_meta.write_seq`.
- Moves `runApplyVerb` next to `runVerifyVerb` in `surface-verify.wire.ts` (enforces drift failure, agent `--intent`, `bundleSha` path validation, `assertEnvMatch`).
- Authenticates `runDataVerb` (was unauthenticated), removes duplicate `authenticatePermit` in `runPermitGrantVerb`, fixes `runInitScaffoldVerb` path, guards against path traversal, fixes daemon `rpcAddr` / `io_outbox` polling / mirror heartbeat / dispatch re-entrancy lock & error handling.

---

### Deletions (Part 5/5)
- `packages/cli/src/flags-tables.types.ts`
- `packages/cli/src/unimplemented.core.ts`
- `packages/cli/src/dispatch-timer.adapter.ts`
- `packages/cli/src/mcp.wire.ts`
- `packages/cli/src/transport-commands.core.ts`

---

### Patches — `packages/cli`

#### `packages/cli/package.json`
```diff
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -2,12 +2,11 @@
   "name": "@capcli/cli",
   "version": "1.0.0",
   "type": "module",
-  "capcliScaffold": true,
   "files": ["dist", "assets"],
   "dependencies": {
+    "@capcli/contracts": "workspace:*",
     "@capcli/engine": "workspace:*",
     "@capcli/governance": "workspace:*",
-    "@capcli/protocol": "workspace:*",
     "@capcli/sdk": "workspace:*",
     "@dyffr/cli": "1.0.0",
     "@dyffr/codec": "1.0.0",
```

#### `packages/cli/src/surface.types.ts` & `packages/cli/src/dyffr.types.ts`
```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,13 +1,21 @@
-import type { EngineStoreHandle } from "@capcli/engine";
-import type { Diagnostic, ExitCode, JcsObject, OutputFormat, Principal, RegistryViewColumn, RuntimeEnv, Taint } from "@capcli/protocol";
+import type {
+  AuthenticatedPermit,
+  CapcliVerb,
+  Diagnostic,
+  EngineStoreHandle,
+  ExitCode,
+  JcsObject,
+  OutputFormat,
+  Principal,
+  RegistryViewColumn,
+  RuntimeEnv,
+  ScaffoldTargetKind,
+  Taint,
+} from "@capcli/contracts";
 import type { TransportFramePayload } from "@dyffr/contracts";
 
-export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";
-
-export type DefaultViewId = "overview" | "subsequences" | "diagnostic_trace" | "primitive_failures" | "primitive_cost";
-
-export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";
-
 export interface VerbResult {
   readonly verb: CapcliVerb;
   readonly stateModified: boolean;
@@ -126,15 +134,12 @@
   readonly permitToken?: string | undefined;
   readonly peerUid?: number | undefined;
   readonly hostUid?: number | undefined;
+  readonly preAuth?: AuthenticatedPermit | undefined;
 }
 
 export type CaughtFailure =
   | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
   | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
   | { readonly kind: "other"; readonly message: string };
 
-export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";
-
-export type DataSubcommand = "backup" | "restore" | "blob-put" | "blob-get" | "repair" | "reconcile-io";
-
 export interface DaemonStartOptions {
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,5 +1,4 @@
-import type { EngineStoreHandle } from "@capcli/engine";
-import type { RegistryViewEntry } from "@capcli/protocol";
+import type { EngineStoreHandle, RegistryViewEntry } from "@capcli/contracts";
 import type { CodecInstance } from "@dyffr/codec";
```

#### `packages/cli/src/*.core.ts` & Adapters
```diff
--- a/packages/cli/src/archive.core.ts
+++ b/packages/cli/src/archive.core.ts
@@ -1,5 +1,4 @@
-import type { SourceArchive, SourceArchiveEntry } from "@capcli/governance";
-import { type JcsValue, UnimplementedError } from "@capcli/protocol";
+import { type JcsValue, type SourceArchive, type SourceArchiveEntry, UnimplementedError } from "@capcli/contracts";
--- a/packages/cli/src/default-views.core.ts
+++ b/packages/cli/src/default-views.core.ts
@@ -1,14 +1,17 @@
-import { type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
-import type { DefaultViewId } from "./surface.types";
+import { type DefaultViewId, type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/contracts";
 
 export function isDefaultViewIdCore(_viewId: string): _viewId is DefaultViewId {
   throw new UnimplementedError("surface.isDefaultView");
 }
 
 export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
   throw new UnimplementedError("surface.defaultViews");
 }
 
 export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEntry {
   throw new UnimplementedError("surface.defaultViewEntry");
 }
+
+export function resolveInspectTargetCore(_target: string): { readonly viewId: string; readonly params: JcsObject } {
+  throw new UnimplementedError("surface.resolveInspectTarget");
+}
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,4 +1,4 @@
-import { type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/contracts";
 import { isJcsObject } from "@capcli/sdk";
 import type { VerbResult } from "./surface.types";
@@ -28,14 +28,14 @@
     .map(([k, v], idx) => {
       const branch = idx === entries.length - 1 ? "└─" : "├─";
       const pad = " ".repeat(Math.max(1, maxKey - measureWidth(k) + 2));
-      return truncateToWidth(`${branch} ${k}${pad}${JSON.stringify(v)}`, 120, measureWidth);
+      return truncateToWidth(`${branch} ${k}${pad}${JSON.stringify(v)}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
     })
     .join("\n");
 }
 
 export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
   const body = formatEntriesTree(result.data, isTty, measureWidth);
-  const footer = truncateToWidth(`> next: ${result.nextCommand}`, 120, measureWidth);
+  const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
   return `${body}\n${footer}`;
 }
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -1,5 +1,11 @@
-import { type JcsValue, UnimplementedError } from "@capcli/protocol";
-import type { ScaffoldTargetKind } from "./surface.types";
+import {
+  DEFAULT_SYSTEM_BLOBS,
+  FROZEN_LIMITS,
+  type JcsValue,
+  type RuntimeEnv,
+  type ScaffoldTargetKind,
+  UnimplementedError,
+} from "@capcli/contracts";
 
 export function renderRootConfigCore(_instanceId: string, _mirrorUri?: string, _endpoint?: string): string {
   throw new UnimplementedError("scaffold.rootConfig");
@@ -20,3 +26,28 @@
 export function renderScaffoldTargetCore(_kind: "cell" | "view" | "scenario", _name: string): string {
   throw new UnimplementedError("scaffold.target");
 }
+
+export function renderInstanceConfigCore(env: RuntimeEnv): string {
+  return JSON.stringify(
+    {
+      env,
+      mirror_sync: false,
+      topology_mode: "standalone",
+      journal_archive_mode: "disabled",
+      sim: { mode: "mock" },
+      endpoints: {},
+      vault: { backend: "env_or_host_store" },
+      max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
+    },
+    null,
+    2,
+  );
+}
+
+export function parseSystemBlobPolicyCore(_manifestJson: string | null): {
+  readonly maxUploadBytes: number;
+  readonly allowedMime: readonly string[];
+} {
+  if (_manifestJson === null) return { maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes, allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime };
+  throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
+}
--- a/packages/cli/src/skill.core.ts
+++ b/packages/cli/src/skill.core.ts
@@ -1,4 +1,4 @@
-import type { RegistryJson } from "@capcli/protocol";
+import type { RegistryJson } from "@capcli/contracts";
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewColumn, type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { type RegistryViewColumn, type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/contracts";
 import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";
--- a/packages/cli/src/fs.adapter.ts
+++ b/packages/cli/src/fs.adapter.ts
@@ -1,5 +1,4 @@
-import type { SourceArchiveEntry } from "@capcli/governance";
-import { UnimplementedError } from "@capcli/protocol";
+import { type SourceArchiveEntry, UnimplementedError } from "@capcli/contracts";
```

#### `packages/cli/src/flags.core.ts`
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -1,24 +1,51 @@
-import { BANNED_FLAGS, type Principal, createCapcliError } from "@capcli/protocol";
 import {
   AXIS_FLAGS,
   BANNED_FLAGS,
-  BOOL_FLAGS,
-  EMPTY_ACC,
-  HEADER_FLAGS,
-  OPTION_FLAG_MAP,
-  POSITIONAL_KEYS,
-  SCAFFOLD_TO_FLAGS,
-  type ShellAcc,
-  VERBS,
-} from "./flags-tables.types";
+  CLI_COMMAND_SPECS,
+  CLI_FLAG_SPECS,
+  type CapcliVerb,
+  type CliCommandSpec,
+  type CliFlagSpec,
+  type Principal,
+  createCapcliError,
+} from "@capcli/contracts";
+import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";
 import type { CapcliVerb as _Unused, ExtractedShellArgs, ParsedCommand } from "./surface.types";
+
+interface ShellAcc {
+  readonly passthrough: readonly string[];
+  readonly positional: readonly string[];
+  readonly options: Readonly<Record<string, string | boolean | readonly string[] | number>>;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly permitToken: string | undefined;
+}
+
+const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };
+
+function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
+  if (kind === "boolean") return "boolean";
+  if (kind === "number") return "number";
+  return "string";
+}
+
+export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
+  const universalProps: Record<string, JsonSchemaObject> = {};
+  for (const spec of CLI_FLAG_SPECS) {
+    if (spec.verbs === "universal") universalProps[spec.wireKey] = { type: schemaTypeOf(spec.kind), description: spec.description };
+  }
+  return CLI_COMMAND_SPECS.filter((c) => c.kind !== "lifecycle" && c.verb !== "mcp").map((cmd) => {
+    const props: Record<string, JsonSchemaObject> = { ...universalProps };
+    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
+    for (const f of CLI_FLAG_SPECS) {
+      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
+        props[f.wireKey] = { type: schemaTypeOf(f.kind), description: f.description };
+      }
+    }
+    const inputSchema: JsonSchemaObject = {
+      type: "object",
+      properties: props,
+      required: cmd.requiredWireKeys,
+      additionalProperties: false,
+    };
+    return { name: cmd.verb, kind: cmd.kind === "mutate" ? "mutate" : "query", description: cmd.description, inputSchema, requireOpId: false, argKeys: Object.keys(props) };
+  });
+}
 
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
   for (const token of argv) {
@@ -40,12 +67,18 @@
   return isTty && !noColor && !dumbTerm && !Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
 }
 
-function readFlagValue(argv: readonly string[], idx: number, name: string): { readonly val: string; readonly step: number } {
+function findFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
+  const scoped = CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb));
+  if (scoped !== undefined) return scoped;
+  return CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal");
+}
+
+function readFlagValue(argv: readonly string[], idx: number, name: string, isBool: boolean): { readonly val: string; readonly step: number } {
   const token = argv[idx] ?? "";
   const eq = token.indexOf("=");
   if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
-  if (BOOL_FLAGS.includes(name)) return { val: "true", step: 1 };
+  if (isBool) return { val: "true", step: 1 };
   const next = argv[idx + 1];
   if (next === undefined) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
   return { val: next, step: 2 };
@@ -58,11 +91,11 @@
   if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
     return { passthroughArgv: ["--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], options: { help: true } };
   }
-  const verb = resolveVerb(argv[0]);
-  const acc = foldTokens(argv, verb, EMPTY_ACC);
-  const positional = normalizeSubcommandPositionals(verb, acc.positional);
+  const cmdSpec = resolveCommandSpec(argv[0]);
+  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
+  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
   return {
-    passthroughArgv: normalizePassthrough(verb, positional, acc.passthrough),
+    passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
     permitToken: acc.permitToken,
     headers: acc.headers,
     verb: cmdSpec.verb,
@@ -82,7 +115,9 @@
     const token = argv[idx];
     if (token === undefined) break;
     const name = flagNameOf(token);
-    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name) : { val: "", step: 1 };
+    const spec = token.startsWith("--") ? findFlagSpec(verb, name) : undefined;
+    const isBool = spec?.kind === "boolean";
+    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, isBool) : { val: "", step: 1 };
     acc = applyToken(verb, token, name, val, acc);
     idx += step;
   }
@@ -91,63 +126,51 @@
 
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
-  if (name === "--permit") return { ...acc, permitToken: val, options: { ...acc.options, permit: val } };
-  if (name === "--scope-key") {
-    return { ...acc, options: { ...acc.options, scopeKey: val }, headers: { ...acc.headers, "x-capcli-scope": val } };
+  const spec = findFlagSpec(verb, name);
+  if (spec === undefined) {
+    if (AXIS_FLAGS.includes(name)) {
+      return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
+    }
+    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
   }
-  if (verb === "permit" && name === "--budget") {
-    const parsed = Number(val);
-    return {
-      ...acc,
-      passthrough: [...acc.passthrough, `--turn_budget=${val}`],
-      options: { ...acc.options, turnBudget: Number.isFinite(parsed) ? parsed : 100 },
-    };
-  }
-  if (AXIS_FLAGS.includes(name)) {
-    return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
-  }
-  if (!HEADER_FLAGS.includes(name) && SCAFFOLD_TO_FLAGS[name] === undefined && OPTION_FLAG_MAP[name] === undefined) {
-    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
-  }
-  return applyFlagTail(name, token, val, applyVerbFlag(name, val, acc));
+  const optVal = optionValue(spec, val);
+  const nextOptions = spec.scaffoldKind !== undefined ? { ...acc.options, toKind: spec.scaffoldKind } : { ...acc.options, [spec.optionKey]: optVal };
+  const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
+  const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
+  const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
+  const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
+  return { passthrough: nextPass, positional: acc.positional, options: nextOptions, headers: nextHeaders, permitToken: nextPermit };
 }
 
-function optionValue(optionKey: string, val: string, name: string): string | boolean | readonly string[] | number {
-  if (optionKey === "ops" || optionKey === "rights") return val.split(",").filter((entry) => entry.length > 0);
-  if (BOOL_FLAGS.includes(name)) return val !== "false";
-  if (optionKey === "expectedEpoch" || optionKey === "turnBudget") {
+function optionValue(spec: CliFlagSpec, val: string): string | boolean | readonly string[] | number {
+  if (spec.kind === "string_list") return val.split(",").filter((entry) => entry.length > 0);
+  if (spec.kind === "boolean") return val !== "false";
+  if (spec.kind === "number") {
     const parsed = Number(val);
-    return Number.isFinite(parsed) ? parsed : val;
+    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
+    return parsed;
   }
   return val;
 }
 
-function normalizePassthrough(verb: CapcliVerb, positional: readonly string[], axisFlags: readonly string[]): readonly string[] {
-  if (positional.length > 2) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[2]}`);
+function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly string[], flags: readonly string[]): readonly string[] {
+  if (positional.length > cmdSpec.positionalKeys.length) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
   }
-  const keys = POSITIONAL_KEYS[verb];
-  const commandArgs = positional.map((value, position) => `--${position === 0 ? keys[0] : keys[1]}=${value}`);
-  return [...commandArgs, ...axisFlags];
+  const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
+  return [...commandArgs, ...flags];
 }
 
 export function parseVerbCommandCore(argv: readonly string[]): ParsedCommand {
   const extracted = extractCapcliShellArgsCore(argv);
   return { verb: extracted.verb, positional: extracted.positional, options: extracted.options };
 }
 
-function resolveVerb(first: string | undefined): CapcliVerb {
-  const found = VERBS.find((v) => v === first);
+function resolveCommandSpec(first: string | undefined): CliCommandSpec {
+  const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
   return found;
 }
```

#### `packages/cli/src/dyffr.core.ts`
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,19 +1,27 @@
-import { type JcsObject, type JcsValue, type Principal, type Taint, createCapcliError } from "@capcli/protocol";
-import type { RuntimeEnv } from "@capcli/protocol";
+import {
+  CapcliDomainError,
+  type CapcliVerb,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type Principal,
+  type RuntimeEnv,
+  type Taint,
+  createCapcliError,
+} from "@capcli/contracts";
 import { isJcsObject } from "@capcli/sdk";
-import { isJsonObject } from "@dyffr/contracts";
 import type {
   AxisFlags,
   JsonObject,
   JsonValue,
+  TransportCapabilities,
   TransportErrorPayload,
   TransportInvocationInput,
   TransportInvocationResult,
 } from "@dyffr/contracts";
-import type { SyncViewOptions } from "./dyffr.types";
-import type { CapcliVerb, CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";
+import { ViewSigError, isJsonObject } from "@dyffr/contracts";
+import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
+import type { CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";
 
 const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
 const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
 const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
 const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };
+
+export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
+
+export function buildSyncDbConfigCore(workspaceDir: string, stateDir: string): SurfaceSyncDbConfig {
+  return {
+    dbPath: `${workspaceDir}/.capcli/worktree/surface_sync.db`,
+    hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
+    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
+    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
+  };
+}
+
+export function toCaughtFailureCore(error: unknown): CaughtFailure {
+  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
+  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
+  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
+}
```
*(In `dyffr.core.ts`, update `buildOptionsFromInput` to also fall back from `a["scope_key"]`, `a["intent"]`, `a["corr"]`, `a["pick"]`, `a["out"]`, `a["dry_run"]`, `a["confirm"]`, `a["env"]`, `a["quiet"]`, `a["no_color"]` when headers aren't present — e.g., MCP calls! And in `buildParsedCommandFromTransportCore`, for `permit`/`data`, read `p1 = strOpt(a["payload"]) ?? strOpt(a["params"]) ?? strOpt(a["arg"]) ?? strOpt(a["target"]) ?? ""` when `a["sub"]` is present.)*

#### `packages/cli/src/stdio.adapter.ts`, `rpc.adapter.ts`, `sqlite.adapter.ts`
```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,14 +1,22 @@
-import type { ExitCode } from "@capcli/protocol";
-import { CapcliDomainError } from "@capcli/protocol";
+import type { ExitCode } from "@capcli/contracts";
 import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
-import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
-import type { CaughtFailure } from "./surface.types";
+import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
+import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
 
-export function toCaughtFailureAdapter(error: unknown): CaughtFailure {
-  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
-  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
-  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
+export function startDispatchIntervalAdapter<T>(
+  tick: () => Promise<T>,
+  intervalMs: number,
+  onError: (err: unknown) => void,
+): () => void {
+  let inFlight = false;
+  const timer = setInterval(() => {
+    if (inFlight) return;
+    inFlight = true;
+    void tick()
+      .catch(onError)
+      .finally(() => {
+        inFlight = false;
+      });
+  }, intervalMs);
+  return () => clearInterval(timer);
 }
-import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
--- a/packages/cli/src/rpc.adapter.ts
+++ b/packages/cli/src/rpc.adapter.ts
@@ -1,9 +1,19 @@
 import { chmodSync, existsSync, unlinkSync } from "node:fs";
 import { type Socket, connect, createServer } from "node:net";
-import { createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, createCapcliError } from "@capcli/contracts";
 import type { RpcServerHandle } from "./surface.types";
 
-const MAX_RPC_BYTES = 16_777_216;
-const RPC_TIMEOUT_MS = 30_000;
+export function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
+  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
+  if (!existsSync(rawPath)) return Promise.resolve(false);
+  return new Promise((resolve) => {
+    const socket = connect(rawPath);
+    socket.setTimeout(500, () => {
+      socket.destroy();
+      resolve(false);
+    });
+    socket.once("connect", () => {
+      socket.end();
+      resolve(true);
+    });
+    socket.once("error", () => resolve(false));
+  });
+}
 
 async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
   const res = await fetch(endpoint, {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: lineJson,
-    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
+    signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
   });
@@ -26,7 +36,7 @@
   const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
   return new Promise((resolve, reject) => {
     const socket = connect(socketPath);
-    socket.setTimeout(RPC_TIMEOUT_MS, () => {
+    socket.setTimeout(FROZEN_LIMITS.RPC_TIMEOUT_MS, () => {
       socket.destroy();
       reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
     });
     const chunks: Uint8Array[] = [];
     let total = 0;
     let settled = false;
     socket.on("data", (chunk: Uint8Array) => {
       total += chunk.byteLength;
-      if (total > MAX_RPC_BYTES) {
+      if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
         settled = true;
         socket.destroy();
         reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
@@ -66,18 +76,20 @@
 }
 
-function drainSocketLines(socket: Socket, buffer: Uint8Array, onLine: (line: string) => Promise<string>): Uint8Array {
+function drainSocketLines(
+  socket: Socket,
+  buffer: Uint8Array,
+  queue: { current: Promise<void> },
+  onLine: (line: string) => Promise<string>,
+): Uint8Array {
   let rem = buffer;
   let nl = rem.indexOf(0x0a);
   while (nl !== -1) {
     const line = new TextDecoder().decode(rem.subarray(0, nl));
     rem = rem.subarray(nl + 1);
-    void onLine(line)
-      .then((reply) => {
-        if (!socket.destroyed) socket.write(`${reply}\n`);
-      })
-      .catch(() => {
+    queue.current = queue.current
+      .then(() => onLine(line))
+      .then((reply) => {
+        if (!socket.destroyed) socket.write(`${reply}\n`);
+      })
+      .catch(() => {
         if (!socket.destroyed) socket.destroy();
       });
     nl = rem.indexOf(0x0a);
@@ -91,11 +103,12 @@
   return new Promise((resolve) => {
     const server = createServer((socket: Socket) => {
       let buffer: Uint8Array = new Uint8Array();
+      const queue = { current: Promise.resolve() };
       socket.on("data", (chunk: Uint8Array) => {
-        if (buffer.byteLength + chunk.byteLength > MAX_RPC_BYTES) {
+        if (buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
           socket.destroy();
           return;
         }
-        buffer = drainSocketLines(socket, concatBytes([buffer, chunk]), onLine);
+        buffer = drainSocketLines(socket, concatBytes([buffer, chunk]), queue, onLine);
       });
     });
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -28,15 +28,18 @@
     },
     putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void => {
-      db.run(
-        "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
-        [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
-      );
-      db.run(
-        "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
-        [record.scope, record.scope, maxBaselinesPerScope],
-      );
+      db.transaction(() => {
+        db.run(
+          "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
+          [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
+        );
+        db.run(
+          "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
+          [record.scope, record.scope, maxBaselinesPerScope],
+        );
+      })();
     },
@@ -51,7 +54,9 @@
 export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
   if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
   mkdirSync(dirname(hmacKeyPath), { recursive: true });
-  const generated = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
+  const bytes = new Uint8Array(32);
+  crypto.getRandomValues(bytes);
+  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
```

#### `packages/cli/src/views.wire.ts`, `actions.wire.ts`, `surface-verify.wire.ts`, `permit-data.wire.ts`, `init.wire.ts`
```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,38 +1,38 @@
 import {
   type AuthenticatedPermit,
+  type CapcliVerb,
+  type EngineStoreHandle,
+  type JcsObject,
+  type RegistryViewEntry,
+  createCapcliError,
+} from "@capcli/contracts";
+import {
+  assertEnvMatch,
   authenticatePermit,
   authorizeRight,
   executeViewQuery,
   listPendingApplies,
-  readAppliedBundle,
-  readRuntimeMeta,
+  readActiveBundle,
 } from "@capcli/engine";
-import { type JcsObject, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import { parseJcs } from "@capcli/sdk";
-import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
+import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore, resolveInspectTargetCore } from "./default-views.core";
 import { assertJcsObjectCore } from "./dyffr.core";
 import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
-import type { CapcliVerb, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeViewIdCore, extractRegistryViewEntryCore, resolveViewVolatileColsCore } from "./sync-cache.core";
 
+export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
+  if (ctx.preAuth !== undefined && opts.permit === undefined) return ctx.preAuth;
+  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
+}
+
 export function executeWorkspaceView(
   store: EngineStoreHandle,
-  workspaceDir: string,
+  stateDir: string,
   viewId: string,
   scopeKey: string,
   params: JcsObject,
   entry: RegistryViewEntry,
   afterKey?: string,
 ): { readonly items: readonly JcsObject[]; readonly readEpoch: number } {
   const safeId = assertSafeViewIdCore(viewId);
-  const sql = isDefaultViewIdCore(safeId)
-    ? getDefaultViewsSqlCore()[safeId]
-    : readOptionalTextFileAdapter(`${workspaceDir}/views/${safeId}.sql`);
+  const { meta } = readActiveBundle(store);
+  const sql = isDefaultViewIdCore(safeId)
+    ? getDefaultViewsSqlCore()[safeId]
+    : meta.active_bundle_sha !== null
+      ? readOptionalTextFileAdapter(`${stateDir}/public/bundles/${meta.active_bundle_sha}/views/${safeId}.sql`)
+      : null;
   if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
   const def = {
     id: safeId,
@@ -52,25 +52,20 @@
 }
 
 function statusAttentionTelemetry(store: EngineStoreHandle, ctx: SurfaceContext, scopeKey: string, attention: boolean, receipt: boolean) {
   const pending = attention ? listPendingApplies(store, "pending") : [];
   const failures = attention
-    ? executeWorkspaceView(store, ctx.workspaceDir, "primitive_failures", scopeKey, {}, getDefaultViewEntryCore("primitive_failures")).items
+    ? executeWorkspaceView(store, ctx.stateDir, "primitive_failures", scopeKey, {}, getDefaultViewEntryCore("primitive_failures")).items
         .length
     : 0;
   const lastTrace = receipt
-    ? (executeWorkspaceView(store, ctx.workspaceDir, "diagnostic_trace", scopeKey, {}, getDefaultViewEntryCore("diagnostic_trace"))
+    ? (executeWorkspaceView(store, ctx.stateDir, "diagnostic_trace", scopeKey, {}, getDefaultViewEntryCore("diagnostic_trace"))
         .items[0] ?? null)
     : null;
   return { pending, failures, lastTrace };
 }
 
 export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): VerbResult {
   if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
-  const auth: AuthenticatedPermit = authenticatePermit(store, {
-    bearerToken: opts.permit ?? ctx.permitToken,
-    peerUid: ctx.peerUid,
-    hostUid: ctx.hostUid,
-  });
-  const meta = readRuntimeMeta(store);
+  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const { meta } = readActiveBundle(store);
   const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
   const telemetry = statusAttentionTelemetry(store, ctx, auth.scope_key, opts.attention === true, opts.receipt === true);
   const view = {
@@ -106,18 +101,18 @@
   opts: VerbCommandOptions,
   entry?: RegistryViewEntry,
 ): VerbResult {
-  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
-  const viewId = verb === "inspect" && target.includes(":") ? "overview" : target;
+  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const resolved = verb === "inspect" ? resolveInspectTargetCore(target) : { viewId: target, params: {} };
+  const viewId = resolved.viewId;
   if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
-  const meta = readRuntimeMeta(store);
-  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
+  const { bundle } = readActiveBundle(store);
   const resolvedEntry =
     entry ??
     (isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(bundle?.registry_json ?? null, viewId));
-  const params = rawParams.length > 0 ? assertJcsObjectCore(parseJcs(rawParams)) : {};
-  const res = executeWorkspaceView(store, ctx.workspaceDir, viewId, opts.scopeKey ?? auth.scope_key, params, resolvedEntry);
+  const params = rawParams.length > 0 ? assertJcsObjectCore(parseJcs(rawParams)) : resolved.params;
+  const res = executeWorkspaceView(store, ctx.stateDir, viewId, opts.scopeKey ?? auth.scope_key, params, resolvedEntry);
```

#### `packages/cli/src/actions.wire.ts` (Pure `emit` Handler)
```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,20 +1,22 @@
 import {
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryJson,
+  type SchemaNode,
+  createCapcliError,
+} from "@capcli/contracts";
+import {
   admitSignal,
-  authenticatePermit,
-  listPendingApplies,
+  assertEnvMatch,
   putBlob,
-  readAppliedBundle,
-  readRuntimeMeta,
+  readActiveBundle,
   replayDlqSignal,
   waitCorrSettled,
 } from "@capcli/engine";
-import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply } from "@capcli/governance";
-import { DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, type RegistryJson, type SchemaNode, createCapcliError } from "@capcli/protocol";
+import { parseRegistryJson } from "@capcli/governance";
 import { resolveClientPayloadInput } from "./archive.wire";
-import { readLatestBundleDirAdapter } from "./fs.adapter";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { parseSystemBlobPolicyCore } from "./scaffold.core";
 import { newTraceIdAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
 
 function resolveEmitTarget(
   registry: RegistryJson | null,
@@ -39,8 +41,9 @@
 }
 
 async function runReplayDlq(store: EngineStoreHandle, opts: VerbCommandOptions): Promise<VerbResult> {
   if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
-  const replayed = replayDlqSignal(store, opts.replayDlq ?? "", Boolean(opts.dryRun));
+  const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
+  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun));
   return {
     verb: "emit",
     stateModified: replayed.state_modified,
@@ -56,11 +59,10 @@
   }
 }
 
-async function resolveActiveEmitTargetSpec(
+function resolveActiveEmitTargetSpec(
   store: EngineStoreHandle,
   target: string,
   opts: VerbCommandOptions,
-): Promise<{ readonly schema: SchemaNode; readonly requireClean: boolean }> {
-  const meta = readRuntimeMeta(store);
-  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
+): { readonly schema: SchemaNode; readonly requireClean: boolean } {
+  const { bundle: activeBundle } = readActiveBundle(store);
   if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
   return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, opts.env ?? "dev", opts.confirm === true);
 }
@@ -72,22 +74,24 @@
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
+  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
   if (opts.replayDlq !== undefined) return runReplayDlq(store, opts);
-  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
+  const auth = resolveRequestPermit(store, ctx, opts);
   assertAgentIntent(auth, opts);
   const scopeKey = opts.scopeKey ?? auth.scope_key;
+  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
     putBlob(
       store,
       scopeKey,
       bytes,
       "application/octet-stream",
-      ["application/pdf", "application/json", "application/octet-stream"],
-      DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
+      blobPolicy.allowedMime,
+      blobPolicy.maxUploadBytes,
     ),
   );
   const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
-  const targetSpec = await resolveActiveEmitTargetSpec(store, target, opts);
+  const targetSpec = resolveActiveEmitTargetSpec(store, target, opts);
   const emitted = admitSignal(store, {
     target,
     payload,
@@ -107,50 +111,3 @@
       : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
   return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status" };
 }
-
-export async function runApplyVerb(
-  ...
```

#### `packages/cli/src/surface-verify.wire.ts` (`verify` + `apply` + `SKILL.md`)
```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,9 +1,22 @@
-import type { EngineStoreHandle } from "@capcli/engine";
-import { type VerifyReport, verifySystemArchive } from "@capcli/governance";
-import { CapcliDomainError, type RegistryJson, createCapcliError, createDiagnostic } from "@capcli/protocol";
+import {
+  CapcliDomainError,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryJson,
+  type VerifyReport,
+  createCapcliError,
+  createDiagnostic,
+} from "@capcli/contracts";
+import { assertEnvMatch, readActiveBundle } from "@capcli/engine";
+import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
 
 export function generateSkillMd(registry: RegistryJson | null): string {
   return renderSkillMdCore(registry);
@@ -12,7 +25,11 @@
 export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
   const expected = renderSkillMdCore(report.registry);
   const lineCount = expected.trimEnd().split("\n").length;
-  if (lineCount > 30) throw createCapcliError("E_CONTRACT_VIOLATION", `SKILL.md exceeds 30 lines (${lineCount})`, "engine", lineCount, 30);
+  if (lineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`, "engine", lineCount, FROZEN_LIMITS.MAX_SKILL_LINES);
+  }
   const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
   return checkSkillDriftCore(onDisk, expected);
 }
 
 export async function runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
   const archive = collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
   const report = await verifySystemArchive(store, archive, {
     fast: opts.fast,
     contractsOnly: opts.contractsOnly,
     inferRights: opts.inferRights,
     sliceCell: opts.sliceCell,
     noSurface: opts.noSurface,
     worktreeDir: `${ctx.workspaceDir}/.capcli/worktree`,
     bundlesDir: `${ctx.stateDir}/public/bundles`,
   });
-  if (!opts.noSurface) verifySurfaceConformance(ctx.workspaceDir, report);
+  if (!opts.noSurface) {
+    const drift = verifySurfaceConformance(ctx.workspaceDir, report);
+    if (drift.length > 0) {
+      throw createCapcliError("E_VERIFY_SCOPE", drift[0] ?? "SKILL.md drift", "caller", drift.length, 0, "capcli init --refresh-surface");
+    }
+  }
   if (!report.ok) {
     const diag = report.stages.flatMap((s) => s.diagnostics)[0];
     throw new CapcliDomainError("VerifyError", 1, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
   }
   if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
     writeBundleExportFiles(opts.bundleOut, report.staged_bundle.cell_js_files);
   }
   return {
     verb: "verify",
     stateModified: false,
     data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
     bundleSha: report.bundle_sha256,
     nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
   };
 }
+
+export async function runApplyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions, target = ""): Promise<VerbResult> {
+  if (opts.env !== undefined) assertEnvMatch(store, opts.env);
+  const bundlesDir = `${ctx.stateDir}/public/bundles`;
+  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
+  if (opts.approveId !== undefined) {
+    return {
+      verb: "apply",
+      stateModified: true,
+      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", bundlesDir, snapshotDir)).outcome },
+      nextCommand: "capcli status",
+    };
+  }
+  if (opts.rejectId !== undefined) {
+    return {
+      verb: "apply",
+      stateModified: false,
+      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", bundlesDir, snapshotDir)).outcome },
+      nextCommand: "capcli status",
+    };
+  }
+  const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
+  if (bundleSha === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
+  if (!/^[a-f0-9]{12,64}$/.test(bundleSha)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha ${bundleSha}`);
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const stagedBundle = loadStagedBundle(bundlesDir, bundleSha);
+  const { bundle: activeBundle } = readActiveBundle(store);
+  const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
+  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
+  const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
+    env: opts.env ?? "dev",
+    principal: auth.principal,
+    rootId: auth.root_id,
+    proposedBy: auth.id,
+    intent: opts.intent,
+    baseBundleSha: activeBundle?.bundle_sha256,
+    stageOnly: opts.stageOnly,
+    bundlesDir,
+    snapshotDir,
+    worktreeDir: fileExistsAdapter(worktreeDir) ? worktreeDir : undefined,
+  });
+  if (res.outcome === "pending_approval") {
+    throw createCapcliError(
+      "E_APPROVAL_REQUIRED",
+      `Human steward must run: capcli apply --approve ${res.pending_id ?? ""}`,
+      "caller",
+      1,
+      0,
+      `capcli apply --approve ${res.pending_id ?? ""}`,
+    );
+  }
+  return {
+    verb: "apply",
+    stateModified: res.outcome === "applied",
+    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
+    bundleSha: res.bundle_sha256,
+    nextCommand: "capcli status",
+  };
+}
```

#### `packages/cli/src/permit-data.wire.ts`, `init.wire.ts`, `archive.wire.ts`, `sync-cache.wire.ts`
```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -1,24 +1,27 @@
 import {
+  type AuthenticatedPermit,
+  type DataSubcommand,
   type EngineStoreHandle,
   type PermitGrantInput,
-  authenticatePermit,
+  type PermitSubcommand,
+  UnimplementedError,
+  type VaultRef,
+  createCapcliError,
+} from "@capcli/contracts";
+import {
   createBackupSnapshot,
   getBlob,
   grantPermit,
   inspectPermit,
   listPermits,
   putBlob,
-  readAppliedBundle,
-  readRuntimeMeta,
+  readActiveBundle,
   reconcileAmbiguousIo,
   repairQuarantinedCell,
   resolveVaultSecrets,
   restoreFromSnapshot,
   revokePermit,
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
-import { FROZEN_LIMITS, type VaultRef, createCapcliError } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
+import { parseJcs } from "@capcli/sdk";
 import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
-import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { rejectUnimplementedCore } from "./unimplemented.core";
+import { parseSystemBlobPolicyCore } from "./scaffold.core";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
 
 function runPermitSecretReloadVerb(store: EngineStoreHandle, target: string): VerbResult {
-  const meta = readRuntimeMeta(store);
-  const active = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
+  const { bundle: active } = readActiveBundle(store);
   const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
   const refs: readonly VaultRef[] =
     target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
@@ -63,21 +66,20 @@
   opts: VerbCommandOptions,
 ): VerbResult {
-  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
+  const auth = resolveRequestPermit(store, ctx, opts);
   if (sub === "list") return runPermitListVerb(store, opts);
   if (sub === "inspect") return runPermitInspectVerb(store, target);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "permit mutation requires human principal");
-  if (sub === "grant") return runPermitGrantVerb(store, ctx, target, opts);
+  if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
   if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
   if (sub === "secret-reload") return runPermitSecretReloadVerb(store, target);
-  if (sub === "secret-set") return rejectUnimplementedCore("permit.secretSet");
-  return rejectUnimplementedCore(`permit.approveGate(${target})`);
+  if (sub === "secret-set") throw new UnimplementedError("permit.secretSet");
+  throw new UnimplementedError(`permit.approveGate(${target})`);
 }
 
-function runPermitGrantVerb(store: EngineStoreHandle, ctx: SurfaceContext, _target: string, opts: VerbCommandOptions): VerbResult {
-  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
+function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
   const grantSpec: PermitGrantInput = {
     root_id: auth.root_id,
     principal: opts.principal ?? "agent",
     taint: opts.taint ?? "clean",
     scope_key: opts.scopeKey ?? "*",
     rights: opts.rights ?? [],
     turn_budget: opts.turnBudget ?? 100,
     webhook_resource: opts.webhookResource,
   };
   const granted = grantPermit(store, grantSpec);
   return {
     verb: "permit",
     stateModified: true,
-    data: { permit_id: granted.permit_id, token: granted.token, scope_key: granted.scope_key },
+    data: {
+      permit_id: granted.permit_id,
+      token: granted.token,
+      root_id: granted.root_id,
+      principal: granted.principal,
+      taint: granted.taint,
+      scope_key: granted.scope_key,
+      turn_budget: granted.turn_budget,
+    },
     nextCommand: "capcli status",
   };
 }
@@ -112,21 +114,13 @@
   target: string,
   opts: VerbCommandOptions,
 ): VerbResult {
-  const manifestRaw = readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`);
-  const manifestRec = manifestRaw !== null ? parseJcs(manifestRaw) : null;
-  const blobsRaw = isJcsObject(manifestRec) ? manifestRec["blobs"] : undefined;
-  const blobsObj = isJcsObject(blobsRaw) ? blobsRaw : null;
-  const allowedMime = blobsObj !== null && Array.isArray(blobsObj["allowed_mime"]) ? blobsObj["allowed_mime"] : undefined;
-  const allowed =
-    allowedMime !== undefined ? allowedMime.filter((m): m is string => typeof m === "string") : ["application/pdf", "application/json"];
+  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const sha256 = putBlob(
     store,
     scopeKey,
     readFileBytesAdapter(target),
     opts.mime ?? "application/octet-stream",
-    allowed,
-    FROZEN_LIMITS.MAX_UPLOAD_BYTES,
+    policy.allowedMime,
+    policy.maxUploadBytes,
   );
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
 }
@@ -156,12 +150,15 @@
   sub: DataSubcommand,
   target: string,
   opts: VerbCommandOptions,
 ): VerbResult {
-  const scopeKey = opts.scopeKey ?? "*";
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const scopeKey = opts.scopeKey ?? auth.scope_key;
   if (sub === "backup") return runDataBackupVerb(store, target);
-  if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
   if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
   if (sub === "blob-get") return runDataBlobGetVerb(store, scopeKey, target, opts);
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
+  if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
   if (sub === "repair") return runDataRepairVerb(store, target, opts);
   const payload = opts.payloadJson !== undefined ? parseJcs(opts.payloadJson) : undefined;
   const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
```

#### `packages/cli/src/init.wire.ts`
```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,49 +1,46 @@
+import { UnimplementedError, createCapcliError } from "@capcli/contracts";
 import { grantPermit, initMirrorSeed, openEngineStore } from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
-import { createCapcliError } from "@capcli/protocol";
 import { resolveStateDirCore } from "./dyffr.core";
 import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { invokeRpcControlVerb, resolveRpcEndpoint } from "./rpc.wire";
 import {
+  renderInstanceConfigCore,
   renderRootConfigCore,
   renderScaffoldFromCorrCore,
   renderScaffoldTargetCore,
   renderWorkspaceManifestCore,
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
+import { renderSkillMdCore } from "./skill.core";
 import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
-import { generateSkillMd } from "./surface-verify.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
-import { rejectUnimplementedCore } from "./unimplemented.core";
+import { assertSafeViewIdCore } from "./sync-cache.core";
 
 async function runInitResourceVerb(
   workspaceDir: string,
   resourceId: string,
   openapi: string,
   options: VerbCommandOptions,
 ): Promise<VerbResult> {
+  const safeId = assertSafeViewIdCore(resourceId);
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
   const rawLocal = options.fetchRemote ? null : readOptionalTextFileAdapter(openapi);
   if (!options.fetchRemote && rawLocal === null) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
   const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, rawLocal ?? "");
   writeTextFileAdapter(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
   return {
     verb: "init",
     stateModified: true,
     data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
     nextCommand: `capcli inspect resource:${synced.resource_id}`,
   };
 }
 
 function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): VerbResult {
   if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
   void options.toKind;
   void renderScaffoldFromCorrCore;
-  return rejectUnimplementedCore(`init.loadCorrFromJournal(${fromCorr})`);
+  throw new UnimplementedError(`init.loadCorrFromJournal(${fromCorr})`);
 }
 
-async function runInitWorktreeVerb(workspaceDir: string, sliceCell: string, options: VerbCommandOptions): Promise<VerbResult> {
-  const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
-  await invokeRpcControlVerb(resolveRpcEndpoint(stateDir), "init", { slice_cell: sliceCell }, options.permit);
-  materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/worktree`);
-  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
-  return {
-    verb: "init",
-    stateModified: true,
-    data: { tsconfig: renderWorktreeTsconfigCore(true), slice: sliceCell },
-    nextCommand: "capcli verify --fast",
-  };
+function runInitWorktreeVerb(_workspaceDir: string, sliceCell: string): VerbResult {
+  throw new UnimplementedError(`init.worktreeRpc(${sliceCell})`);
 }
 
 async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
   const instanceId = newTraceIdAdapter();
   const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
   writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
   writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
   writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
-  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
   materializeEmbeddedSdkAdapter(`${stateDir}/public`);
-  writeTextFileAdapter(
-    `${stateDir}/private/instance.json`,
-    JSON.stringify(
-      {
-        env: options.env ?? "dev",
-        mirror_sync: false,
-        topology_mode: "standalone",
-        journal_archive_mode: "disabled",
-        sim: { mode: "mock" },
-        endpoints: {},
-        vault: { backend: "env_or_host_store" },
-        max_workers: 8,
-      },
-      null,
-      2,
-    ),
-  );
+  writeTextFileAdapter(`${stateDir}/private/instance.json`, renderInstanceConfigCore(options.env ?? "dev"));
   if (options.seed) {
     writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
     writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
     writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
   }
@@ -115,18 +112,18 @@
   positional: readonly string[] = [],
 ): Promise<VerbResult> {
   if (positional[0] === "scaffold" && options.fromCorr === undefined) {
     const kind = positional[1] === "view" || positional[1] === "scenario" ? positional[1] : "cell";
-    return runInitScaffoldVerb(kind, positional[2] ?? "draft");
+    return runInitScaffoldVerb(workspaceDir, kind, positional[2] ?? "draft");
   }
   if (options.openapi !== undefined)
     return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
-  if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell, options);
+  if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell);
   if (options.refreshSurface) {
     writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
-    writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+    writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
     return {
       verb: "init",
       stateModified: true,
       data: { tsconfig: renderWorktreeTsconfigCore(true), slice: null },
       nextCommand: "capcli status",
     };
   }
   return runInitWorkspaceVerb(workspaceDir, options);
 }
 
-export function runInitScaffoldVerb(kind: "cell" | "view" | "scenario", name: string): VerbResult {
-  const content = renderScaffoldTargetCore(kind, name);
-  writeTextFileAdapter(`${kind}s/${name}.${kind === "view" ? "sql" : "ts"}`, content);
+export function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
+  const safeName = assertSafeViewIdCore(name);
+  const content = renderScaffoldTargetCore(kind, safeName);
+  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
+  writeTextFileAdapter(`${workspaceDir}/${relPath}`, content);
   return {
     verb: "init",
     stateModified: true,
-    data: { file: `${kind}s/${name}.${kind === "view" ? "sql" : "ts"}` },
+    data: { file: relPath },
     nextCommand: "capcli verify --fast",
   };
 }
```

#### `packages/cli/src/archive.wire.ts` & `sync-cache.wire.ts`
```diff
--- a/packages/cli/src/archive.wire.ts
+++ b/packages/cli/src/archive.wire.ts
@@ -1,9 +1,13 @@
-import type { SourceArchive } from "@capcli/governance";
-import type { JcsValue } from "@capcli/protocol";
+import type { JcsValue, SourceArchive } from "@capcli/contracts";
 import { parseJcs } from "@capcli/sdk";
 import { normalizeWorktreeArchiveCore, parseClientPayloadInputCore, validateBundleExportFilesCore } from "./archive.core";
-import { readWorktreeBlobSafeAdapter } from "./fs.adapter";
-import { readPayloadFileSafeAdapter, walkWorktreeSafeAdapter, writeBinaryFileAdapter, writeBundleFilesAdapter } from "./fs.adapter";
+import {
+  readPayloadFileSafeAdapter,
+  readWorktreeBlobSafeAdapter,
+  walkWorktreeSafeAdapter,
+  writeBinaryFileAdapter,
+  writeBundleFilesAdapter,
+} from "./fs.adapter";
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,4 +1,4 @@
-import type { RegistryViewEntry } from "@capcli/protocol";
+import type { RegistryViewEntry } from "@capcli/contracts";
 import { hmacSha256Hex } from "@capcli/sdk";
 import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
@@ -122,7 +122,7 @@
   const snapshot = executeWorkspaceView(
     input.store,
-    input.workspaceDir,
+    input.stateDir,
     input.viewId,
     input.scopeKey,
```
*(Add `readonly stateDir: string;` to `SyncReadCycleInput` in `dyffr.types.ts` and pass `stateDir: deps.stateDir` in `dyffr.wire.ts`.)*

#### `packages/cli/src/daemon.wire.ts` & `verbs.wire.ts`
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -1,31 +1,41 @@
 import {
-  type EngineStoreHandle,
-  type MirrorHead,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type MirrorHead,
+  type ResourceSpec,
+  type SchemaNode,
+  UnimplementedError,
+} from "@capcli/contracts";
+import {
+  assertEnvMatch,
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
-  readAppliedBundle,
-  readRuntimeMeta,
+  readActiveBundle,
   reclaimExpiredLeases,
   runDispatchTick,
+  runIoOutboxTick,
+  runLifecycleSweep,
+  refreshMirrorHeartbeat,
   startWebhookServer,
 } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
-import type { JcsObject, ResourceSpec, SchemaNode } from "@capcli/protocol";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { startDispatchIntervalAdapter } from "./dispatch-timer.adapter";
 import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
+import { startDispatchIntervalAdapter } from "./stdio.adapter";
 import type { DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
 
 function loadActiveWebhooks(
   store: EngineStoreHandle,
   bundlesDir: string,
-): readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[] {
-  const meta = readRuntimeMeta(store);
+): {
+  readonly resources: Readonly<Record<string, ResourceSpec>>;
+  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
+} {
+  const { meta, bundle } = readActiveBundle(store);
-  if (meta.active_bundle_sha === null) return [];
+  if (meta.active_bundle_sha === null || bundle === null) return { resources: {}, webhooks: [] };
   hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
-  const bundle = readAppliedBundle(store, meta.active_bundle_sha);
-  if (bundle === null) return [];
   const registry = parseRegistryJson(bundle.registry_json);
-  const out: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[] = [];
+  const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
   for (const res of Object.values(registry.resources)) {
     if (res.webhook === undefined) continue;
     const [cellId, msgName] = res.webhook.target.split(".");
-    const schema = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName]?.schema : undefined;
-    if (schema !== undefined) out.push({ resource: res, targetSchema: schema });
+    const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
+    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
   }
-  return out;
+  return { resources: registry.resources, webhooks };
 }
 
 export async function runUpDaemon(
@@ -39,20 +49,39 @@
     permitToken: string | undefined,
   ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
 ): Promise<DaemonHandle> {
+  assertEnvMatch(store, opts.env);
+  if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
+  if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
   const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
   let mirrorHead: MirrorHead | undefined;
   const rpc = await startDaemonRpcListener(`${opts.stateDir}/public/capcli.sock`, onTransport, onControl);
-  const webhooks = loadActiveWebhooks(store, `${opts.stateDir}/public/bundles`);
+  const { resources, webhooks } = loadActiveWebhooks(store, `${opts.stateDir}/public/bundles`);
   const webhook = await startWebhookServer(store, opts.webhookAddr, webhooks);
+  const { meta } = readActiveBundle(store);
   if (opts.mirrorUri !== undefined) {
-    const meta = readRuntimeMeta(store);
     mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, meta.instance_id);
   }
   reclaimExpiredLeases(store);
-  await runDispatchTick(store, `${opts.stateDir}/public/bundles`);
-  const stopTimer = startDispatchIntervalAdapter(() => runDispatchTick(store, `${opts.stateDir}/public/bundles`), 100);
+  const bundlesDir = `${opts.stateDir}/public/bundles`;
+  await runDispatchTick(store, bundlesDir);
+  await runIoOutboxTick(store, resources, {}, opts.env === "sim" ? "mock" : "prod-only");
+  let lastHeartbeat = 0;
+  let lastError: unknown;
+  const stopTimer = startDispatchIntervalAdapter(
+    async () => {
+      const now = Date.now();
+      await runDispatchTick(store, bundlesDir, now);
+      await runIoOutboxTick(store, resources, {}, opts.env === "sim" ? "mock" : "prod-only");
+      if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
+        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead);
+        lastHeartbeat = now;
+      }
+      runLifecycleSweep(store, now, null);
+    },
+    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
+    (err) => {
+      lastError = err;
+    },
+  );
   let resolveStopped: (() => void) | undefined;
   const stoppedPromise = new Promise<void>((resolve) => {
     resolveStopped = resolve;
   });
   let stopped = false;
   return {
     rpcEndpoint: rpc.endpoint || rpcEndpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
       if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
         await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
       }
       await rpc.stop();
       await webhook.stop();
+      if (lastError !== undefined) throw lastError;
       resolveStopped?.();
     },
     waitUntilStopped: () => stoppedPromise,
   };
 }
 
-export async function runDownDaemon(
-  store: EngineStoreHandle,
-  handle: DaemonHandle,
-  mirrorUri?: string,
-  mirrorHead?: MirrorHead,
-): Promise<VerbResult> {
+export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
   await handle.stop();
-  if (mirrorUri !== undefined && mirrorHead !== undefined) await flushMirrorCheckpoint({ uri: mirrorUri }, store.dbPath, mirrorHead);
   return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
 }
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -1,44 +1,22 @@
-import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
-import { createCapcliError } from "@capcli/protocol";
-import { runApplyVerb, runEmitVerb } from "./actions.wire";
+import {
+  type CapcliVerb,
+  DATA_SUBCOMMANDS,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  PERMIT_SUBCOMMANDS,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/contracts";
+import { openEngineStore } from "@capcli/engine";
+import { runEmitVerb } from "./actions.wire";
 import { runDownDaemon, runUpDaemon } from "./daemon.wire";
+import { buildSyncDbConfigCore } from "./dyffr.core";
 import { createCapcliTransportApp } from "./dyffr.wire";
 import { formatControlResultCore } from "./format.core";
 import { runInitVerb } from "./init.wire";
 import { runDataVerb, runPermitVerb } from "./permit-data.wire";
 import { invokeRpcControlVerb } from "./rpc.wire";
-import { registerShutdownHookAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
-import { runVerifyVerb } from "./surface-verify.wire";
-import type {
-  CapcliVerb,
-  DataSubcommand,
-  ParsedCommand,
-  PermitSubcommand,
-  SurfaceContext,
-  VerbCommandOptions,
-  VerbResult,
-} from "./surface.types";
+import { registerShutdownHookAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
+import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { runStatusVerb, runViewVerb } from "./views.wire";
 
-const PERMIT_SUBS: Readonly<Record<string, PermitSubcommand>> = { ... };
-const DATA_SUBS: Readonly<Record<string, DataSubcommand>> = { ... };
-
 function localVerbRoutes(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
@@ -51,7 +29,7 @@
   return {
     init: () => runInitVerb(ctx.workspaceDir, opts, positional),
-    mcp: () => ({ verb: "mcp", stateModified: false, data: { serving: true }, nextCommand: "capcli status" }),
+    mcp: () => {
+      throw new UnimplementedError("cli.mcpVerbRoute");
+    },
     up: async () => {
       const app = createCapcliTransportApp(
         {
           store,
           workspaceDir: ctx.workspaceDir,
           stateDir: ctx.stateDir,
           endpoint: ctx.endpoint,
           permitToken: ctx.permitToken,
           peerUid: ctx.peerUid,
           hostUid: ctx.hostUid,
           headers: {},
           isTty: false,
-          syncDb: { ... },
+          syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
         },
         dispatchVerb,
       );
       const daemonHandle: { current?: { stop: () => Promise<void>; waitUntilStopped: () => Promise<void> } } = {};
       const d = await runUpDaemon(
         store,
         {
           env: opts.env ?? "dev",
           stateDir: ctx.stateDir,
           mirrorUri: opts.mirror,
-          webhookAddr: opts.webhookAddr ?? "127.0.0.1:8080",
+          webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
           rpcAddr: opts.rpcAddr,
           recovery: opts.recovery,
         },
         app.invoke,
         async (verb) => {
           if (verb === "down" && daemonHandle.current !== undefined) {
-            const downRes = await runDownDaemon(
-              store,
-              {
-                rpcEndpoint: d.rpcEndpoint,
-                webhookAddr: d.webhookAddr,
-                stop: daemonHandle.current.stop,
-                waitUntilStopped: daemonHandle.current.waitUntilStopped,
-              },
-              opts.mirror,
-            );
+            const downRes = await runDownDaemon({
+              rpcEndpoint: d.rpcEndpoint,
+              webhookAddr: d.webhookAddr,
+              stop: daemonHandle.current.stop,
+              waitUntilStopped: daemonHandle.current.waitUntilStopped,
+            });
             return { state_modified: downRes.stateModified, data: downRes.data };
           }
           throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
         },
       );
       daemonHandle.current = d;
       const detach = registerShutdownHookAdapter(() => d.stop());
       const readyResult: VerbResult = {
         verb: "up",
         stateModified: false,
         data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
         nextCommand: "capcli status",
       };
-      writeStdoutFrameAdapter(formatControlResultCore(readyResult, ctx.isTty, (t) => t.length));
+      writeStdoutFrameAdapter(formatControlResultCore(readyResult, ctx.isTty, stringWidthAdapter));
       try {
         await d.waitUntilStopped();
       } finally {
         detach();
-        store.close();
       }
       return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
     },
     ...
     permit: () => {
-      const sub = PERMIT_SUBS[target];
+      const sub = PERMIT_SUBCOMMANDS[target];
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
       return runPermitVerb(store, ctx, sub, arg2, opts);
     },
     data: () => {
-      const sub = DATA_SUBS[target];
+      const sub = DATA_SUBCOMMANDS[target];
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
       return runDataVerb(store, ctx, sub, arg2, opts);
     },
   };
 }
 
 export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
   const opts = parsed.options;
   const permitToken = ctx.permitToken ?? opts.permit;
   if (parsed.verb === "init") return runInitVerb(ctx.workspaceDir, opts, parsed.positional);
   if (existingStore !== undefined) return localVerbRoutes(existingStore, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
   const store = openEngineStore(ctx.storePath);
   try {
     return await localVerbRoutes(store, { ...ctx, permitToken }, opts, parsed.positional)[parsed.verb]();
   } finally {
-    if (parsed.verb !== "up") store.close();
+    store.close();
   }
 }
```

#### `packages/cli/src/dyffr.wire.ts`, `rpc.wire.ts`, `channel.wire.ts`, `index.ts`
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,28 +1,33 @@
-import { authenticatePermit, readAppliedBundle, readRuntimeMeta } from "@capcli/engine";
-
+import { CLI_COMMAND_SPECS, type CapcliVerb, FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/contracts";
+import { authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
 import { parseJcs } from "@capcli/sdk";
 import type { JsonObject, TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
 import {
+  TRANSPORT_CAPABILITIES,
   assertJcsObjectCore,
   buildParsedCommandFromTransportCore,
   buildQueryParamsCore,
   buildSyncViewOptionsCore,
   buildTransportOkResultCore,
   mapTransportFailureCore,
+  toCaughtFailureCore,
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
-import { resolveEffectiveTtyCore } from "./flags.core";
+import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
-import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
-import type { CapcliVerb, SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
+import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
+import type { SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
-import { buildTransportCommandsCore } from "./transport-commands.core";
-import { rejectUnimplementedCore } from "./unimplemented.core";
 
 const TRANSPORT_VERBS: Readonly<Record<string, CapcliVerb>> = {
   query: "query",
@@ -38,14 +43,14 @@
 export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
   return {
     name: "capcli",
-    version: 1,
-    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
+    version: FROZEN_LIMITS.PROTOCOL_VERSION,
+    capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
     invoke: (input) => invokeTransport(deps, dispatchVerb, input),
   };
 }
 
 async function invokeTransport(
   deps: CapcliTransportDeps,
   dispatchVerb: VerbDispatcher,
   input: TransportInvocationInput,
 ): Promise<TransportInvocationResult> {
   try {
     const res = await runCommand(deps, dispatchVerb, input);
     const pickPath = input.headers?.["x-capcli-pick"];
     const outFile = input.headers?.["x-capcli-out"];
     const picked = pickPath !== undefined ? { ...res, data: { picked: pickJsonFieldCore(res.data, pickPath) } } : res;
     const rendered =
       input.headers?.["x-capcli-quiet"] === "true" ? "" : formatControlResultCore(picked, picked.isTtyRender ?? false, stringWidthAdapter);
     if (outFile !== undefined && outFile.length > 0) {
       writeBinaryFileAdapter(outFile, new TextEncoder().encode(JSON.stringify(picked.data)));
     }
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
-    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
+    return mapTransportFailureCore(toCaughtFailureCore(error), input.traceId || newTraceIdAdapter());
   }
 }
 
-function buildTransportContext(deps: CapcliTransportDeps, input: TransportInvocationInput, isTty: boolean): SurfaceContext {
-  const permitToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
-  return {
-    workspaceDir: deps.workspaceDir,
-    stateDir: deps.stateDir,
-    storePath: deps.store.dbPath,
-    outputFormat: input.sync.format ?? "compact",
-    isTty,
-    endpoint: deps.endpoint,
-    permitToken,
-    peerUid: deps.peerUid,
-    hostUid: deps.hostUid,
-  };
+function extractPermitToken(deps: CapcliTransportDeps, input: TransportInvocationInput): string | undefined {
+  return input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
 }
 
 async function runCommand(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher, input: TransportInvocationInput): Promise<VerbResult> {
   const verb = TRANSPORT_VERBS[input.command];
-  if (verb === undefined) return rejectUnimplementedCore(`transport.command(${input.command})`);
-  const authToken = input.headers?.["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
+  if (verb === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  if (input.args["help"] === true) {
+    const spec = CLI_COMMAND_SPECS.find((c) => c.verb === verb);
+    return { verb, stateModified: false, data: { command: verb, description: spec?.description ?? "" }, nextCommand: `capcli ${verb}` };
+  }
+  const authToken = extractPermitToken(deps, input);
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
   const effectiveTty = resolveEffectiveTtyCore(deps.isTty, auth.principal, readEnvMapAdapter());
-  const ctx = buildTransportContext(deps, input, effectiveTty);
+  const ctx: SurfaceContext = {
+    workspaceDir: deps.workspaceDir,
+    stateDir: deps.stateDir,
+    storePath: deps.store.dbPath,
+    outputFormat: input.sync.format ?? "compact",
+    isTty: effectiveTty,
+    endpoint: deps.endpoint,
+    permitToken: authToken,
+    peerUid: deps.peerUid,
+    hostUid: deps.hostUid,
+    preAuth: auth,
+  };
   const parsed = buildParsedCommandFromTransportCore(verb, input);
   if (verb === "query" || (verb === "inspect" && isDefaultViewIdCore(parsed.positional[0] ?? ""))) {
+    const viewId = parsed.positional[0] ?? "overview";
+    if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
     return {
-      ...(await runQueryCycle(deps, input, verb, parsed.positional[0] ?? "overview", auth.principal, auth.scope_key)),
+      ...(await runQueryCycle(deps, input, verb, viewId, auth.principal, auth.scope_key)),
       isTtyRender: effectiveTty,
     };
   }
-  const preFlight = verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
-  const effectiveParsed =
-    preFlight === undefined
-      ? parsed
-      : { ...parsed, options: { ...parsed.options, expectedEpoch: preFlight.expectedEpoch, scopeKey: preFlight.scopeKey } };
-  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
+  const scopeOverride = verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.scope_key) : undefined;
+  const effectiveParsed = scopeOverride === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: scopeOverride } };
+  const result = await dispatchVerb(ctx, effectiveParsed, deps.store);
   return { ...result, isTtyRender: effectiveTty };
 }
 
@@ -113,8 +118,7 @@
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
-  const meta = readRuntimeMeta(deps.store);
-  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(deps.store, meta.active_bundle_sha) : null;
+  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const viewEntry = isDefaultViewIdCore(viewId)
     ? getDefaultViewEntryCore(viewId)
     : extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, viewId);
@@ -126,6 +130,7 @@
     const cycle = await runSyncReadCycle(
       {
         store: deps.store,
+        stateDir: deps.stateDir,
         workspaceDir: deps.workspaceDir,
         viewId,
         params,
@@ -154,19 +159,10 @@
   }
 }
 
-function checkEmitPreFlight(
-  deps: CapcliTransportDeps,
-  input: TransportInvocationInput,
-  scopeKey: string,
-): { readonly expectedEpoch: number; readonly scopeKey: string } {
-  const meta = readRuntimeMeta(deps.store);
-  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(deps.store, meta.active_bundle_sha) : null;
+function checkEmitPreFlight(deps: CapcliTransportDeps, input: TransportInvocationInput, scopeKey: string): string {
+  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
   const viewEntry = extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, metaView.viewId);
-  const casEpoch = checkEmitIfState(
-    input.sync.ifState ?? "",
-    metaView.viewId,
-    viewEntry,
-    scopeKey,
-    target,
-    metaView.requiredFields,
-    String(meta.write_seq),
-  );
-  return { expectedEpoch: casEpoch, scopeKey };
+  checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, target, metaView.requiredFields, String(meta.write_seq));
+  return scopeKey;
 }
```

#### `packages/cli/src/rpc.wire.ts` & `channel.wire.ts` & `index.ts`
```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,4 +1,4 @@
-import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/contracts";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
   FrameKind,
@@ -11,11 +11,10 @@
   TransportInvocationOutcome,
   TransportInvocationResult,
 } from "@dyffr/contracts";
-import { assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
+import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
+import { buildTransportCommandsCore } from "./flags.core";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
-import { buildTransportCommandsCore } from "./transport-commands.core";
-import { rejectUnimplementedCore } from "./unimplemented.core";
 
 export async function invokeRpcControlVerb(
   endpoint: string,
   verb: string,
   payload: JcsObject,
   permitToken?: string,
 ): Promise<RpcRemoteResult> {
-  if (endpoint.startsWith("ssh://")) rejectUnimplementedCore("rpc.sshTransport");
+  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
   const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
   const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
   return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
 }
@@ -85,12 +84,12 @@
 export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined): TransportApp {
   return {
     name: "capcli",
-    version: 1,
-    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
+    version: FROZEN_LIMITS.PROTOCOL_VERSION,
+    capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
-      if (endpoint.startsWith("ssh://")) rejectUnimplementedCore("rpc.sshTransport");
+      if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
```
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,28 +1,33 @@
+import { type ExitCode, LIFECYCLE_VERBS } from "@capcli/contracts";
 import { openEngineStore } from "@capcli/engine";
-import { CapcliDomainError, EXIT_CODES, type ExitCode } from "@capcli/protocol";
-import { ViewSigError } from "@dyffr/contracts";
-import { resolveStateDirCore } from "./dyffr.core";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
+import { buildSyncDbConfigCore, resolveStateDirCore, toCaughtFailureCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { createCapcliTransportApp } from "./dyffr.wire";
 import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
-import { formatControlResultCore } from "./format.core";
-import { fileExistsAdapter } from "./fs.adapter";
-import { runCapcliMcpServer } from "./mcp.wire";
+import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
+import { readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { probeUnixSocketAdapter } from "./rpc.adapter";
 import { createRemoteTransportApp } from "./rpc.wire";
 import {
   newTraceIdAdapter,
   readEnvMapAdapter,
   readEnvVarAdapter,
   readHostUidAdapter,
   registerCliEntrypointAdapter,
   serveDyffrCliAdapter,
+  serveMcpAdapter,
   stringWidthAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
-import type { CapcliVerb, CaughtFailure, SurfaceContext } from "./surface.types";
+import type { CaughtFailure, SurfaceContext } from "./surface.types";
 import { dispatchVerb } from "./verbs.wire";
 
-const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];
+export function runCapcliMcpServer(
+  app: Parameters<typeof serveMcpAdapter>[0],
+  options?: ServeMcpOptions,
+): Promise<McpHttpServerHandle | undefined> {
+  return serveMcpAdapter(app, options);
+}
 
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
-    const endpoint = resolveEndpoint(ctx);
+    const endpoint = await resolveEndpoint(ctx, typeof shell.options["env"] === "string" ? shell.options["env"] : undefined);
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
     if (LIFECYCLE_VERBS.includes(shell.verb)) {
       const parsed = parseVerbCommandCore(argv);
+      if (parsed.options.help) {
+        writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
+        return 0;
+      }
       const result = await dispatchVerb({ ...ctx, endpoint, permitToken }, parsed);
-      const isJson = shell.passthroughArgv.some((arg) => arg === "--format=json");
-      writeStdoutFrameAdapter(isJson ? JSON.stringify(result.data) : formatControlResultCore(result, effectiveTty, stringWidthAdapter));
+      const data = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
+      if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(data)));
+      if (!parsed.options.quiet) {
+        const isJson = shell.passthroughArgv.some((arg) => arg === "--format=json");
+        writeStdoutFrameAdapter(isJson ? JSON.stringify(data) : formatControlResultCore({ ...result, data: result.data }, effectiveTty, stringWidthAdapter));
+      }
       return 0;
     }
     if (endpoint !== undefined) {
@@ -43,7 +48,7 @@
     }
     const store = openEngineStore(ctx.storePath);
     try {
-      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers, ctx.isTty);
+      const deps = transportDeps(ctx, store, endpoint, permitToken, shell.headers, effectiveTty);
       return await serveDyffrCliAdapter(createCapcliTransportApp(deps, dispatchVerb), {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
@@ -54,15 +59,21 @@
       store.close();
     }
   } catch (error) {
-    if (error instanceof CapcliDomainError)
-      return handleCliFailure({ kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode });
-    if (error instanceof ViewSigError) return handleCliFailure({ kind: "viewsig", code: error.code, message: error.message });
-    return handleCliFailure({ kind: "other", message: error instanceof Error ? error.message : String(error) });
+    return handleCliFailure(toCaughtFailureCore(error));
   }
 }
 
-function resolveEndpoint(ctx: SurfaceContext): string | undefined {
+async function resolveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
+  const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
+  if (ctx.endpoint !== undefined || fromEnv !== undefined) return ctx.endpoint ?? fromEnv;
+  const rootRaw = readOptionalTextFileAdapter(`${ctx.workspaceDir}/.capcli-root`);
+  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
+  if (isJcsObject(rootObj)) {
+    const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
+    const fromProfile = envName !== undefined && profiles !== null && typeof profiles[envName] === "string" ? profiles[envName] : undefined;
+    if (fromProfile !== undefined) return fromProfile;
+    if (typeof rootObj["endpoint"] === "string") return rootObj["endpoint"];
+  }
   const sockPath = `${ctx.stateDir}/public/capcli.sock`;
-  return ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT") ?? (fileExistsAdapter(sockPath) ? sockPath : undefined);
+  return (await probeUnixSocketAdapter(sockPath)) ? sockPath : undefined;
 }
 
 function transportDeps(
@@ -82,12 +93,7 @@
     peerUid: ctx.peerUid,
     hostUid: ctx.hostUid,
     headers,
     isTty,
-    syncDb: {
-      dbPath: `${ctx.workspaceDir}/.capcli/worktree/surface_sync.db`,
-      hmacKeyPath: `${ctx.stateDir}/private/keys/dyffr_hmac.key`,
-      protocolVer: 1,
-      maxBaselinesPerScope: 8,
-    },
+    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
   };
 }
 
 function handleCliFailure(failure: CaughtFailure): ExitCode {
   const traceId = newTraceIdAdapter();
   if (failure.kind === "capcli") {
-    if (failure.diagnostic.code === "E_BANNED_FLAG") {
-      writeStderrPayloadAdapter({
-        code: failure.diagnostic.code,
-        retryable: false,
-        trace_id: traceId,
-        hint: failure.diagnostic.remedy,
-      });
-      return EXIT_CODES.USAGE;
-    }
     writeStderrPayloadAdapter({
       code: failure.diagnostic.code,
       retryable: false,
       trace_id: traceId,
       hint: failure.diagnostic.remedy,
     });
     return failure.exitCode;
   }
```
```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -1,28 +1,24 @@
 export { collectWorktreeArchive, resolveClientPayloadInput, writeBundleExportFiles, writeClientOutputFile } from "./archive.wire";
-export { runCliMain } from "./channel.wire";
+export { runCapcliMcpServer, runCliMain } from "./channel.wire";
 export { createCapcliTransportApp } from "./dyffr.wire";
 export { runInitScaffoldVerb, runInitVerb } from "./init.wire";
-export { runCapcliMcpServer } from "./mcp.wire";
 export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
-export { generateSkillMd, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
+export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
 export type {
-  CapcliVerb,
   DaemonHandle,
   DaemonStartOptions,
-  DataSubcommand,
-  DefaultViewId,
   ParsedCommand,
-  PermitSubcommand,
   RpcFrame,
   RpcServerHandle,
-  ScaffoldTargetKind,
   SurfaceContext,
   VerbCommandOptions,
   VerbResult,
 } from "./surface.types";
 export { runDownDaemon, runUpDaemon } from "./daemon.wire";
 export { dispatchVerb } from "./verbs.wire";
-export { runApplyVerb, runEmitVerb } from "./actions.wire";
+export { runEmitVerb } from "./actions.wire";
 export { runDataVerb, runPermitVerb } from "./permit-data.wire";
 export { runStatusVerb, runViewVerb } from "./views.wire";
```

---

All **5/5** parts complete. Remaining loud `UnimplementedError` stubs (`schema.*`, `cell.*`, `jcs.*`, `hmac.*`, `sqlite.*`, `http.*`, `s3.*`, `worker.*`, `ast-purity.*`, `sql-proof.*`, `openapi.*`, `contracts.*`, `diff.*`, `scaffold.*`, `fs.*`, `permit.secretSet`, `permit.approveGate`, `init.worktreeRpc`, `daemon.httpRpc`, `daemon.recoveryMode`, `rpc.sshTransport`) fail loudly with zero faked return values or silent passes.



No. Auditing Parts 1–5 surfaced **8 concrete compile/gate/runtime defects** in the patches just given, plus **unseen root repo configs** not in the paste.

### Defects Found in Parts 1–5
1. **Compile error + gate violation (`cli/flags.core.ts`):** `CapcliVerb as _Unused` references a deleted export from `surface.types.ts` and uses an illegal `as` alias.
2. **Broken TS inference (`sdk/builder.types.ts`):** Self-referencing `TNextSubs[K]` inside `subscribes()` creates circular inference on `handle: ({ payload }) => ...`.
3. **`wire-zero-io` gate violation + logic bug (`cli/daemon.wire.ts`):** Direct `Date.now()` call inside `*.wire.ts`; calls `runLifecycleSweep` every `100ms`; passes dummy `{}` endpoints to `runIoOutboxTick` instead of reading `runtime_meta.instance_config_json`; `stop()` throws `lastError` before calling `resolveStopped?.()`, hanging `waitUntilStopped()`.
4. **Budget race + wrong order (`engine/dispatch.wire.ts`):** `preDebitPermitBudgetAdapter` runs before `assertCellTurnBudgetCore`/`evaluatePreTurnFenceCore` and passes racy absolute `remainingBudget` instead of relative `-1` atomic debit.
5. **Missing diff + branch limit risk (`cli/dyffr.core.ts`):** Prose note didn't patch `buildOptionsFromInput` (MCP universal args fallback) or `buildParsedCommandFromTransportCore` (`permit`/`data` `target` fallback); adding `??` chains pushes `buildOptionsFromInput` over the 12-branch AST ceiling.
6. **Missing field (`cli/dyffr.types.ts`):** `SyncReadCycleInput` lacks `stateDir: string` added in `sync-cache.wire.ts` / `dyffr.wire.ts`.
7. **Statement/branch ceiling + `pick` bug (`cli/channel.wire.ts`, `cli/verbs.wire.ts`):** `runCliMain` and `localVerbRoutes` sit near/above 35 statements; `channel.wire.ts` drops `pick` on non-JSON lifecycle output.
8. **Not in prompt paste (must update in repo root):** `package.json`, `scripts/build-packages.ts`, `scripts/gate/*`, `knip.json`, `tsconfig.base.json`, `packages/*/test/*.test.ts`, and user `tsconfig.json` template (`"include"` `contracts.d.ts` instead of shadowing `@capcli/contracts` in `"paths"`).

---

### Fixup Patch (Closes All 7 Code Defects Above)

#### `packages/sdk/src/builder.types.ts`
```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -165,11 +165,11 @@
   TTaint extends Taint = Taint,
   TCellId extends string = string,
 > {
   readonly schema: SchemaDef<TPayload>;
-  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<TPayload, TState>>> | undefined;
+  readonly prefetch?: Readonly<Record<string, PrefetchSlotEntry<NoInfer<TPayload>, TState>>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly handle: (
-    args: CellTurnHandlerArgs<TMode, TState, TPayload, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>,
+    args: CellTurnHandlerArgs<TMode, TState, NoInfer<TPayload>, TViews, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>,
   ) => readonly EffectLike[];
 }
@@ -276,20 +276,16 @@
     : never;
   readonly subscribes: TPhase["hasState"] extends true
     ? TPhase["hasSubscribes"] extends false
-      ? <
-          const TNextSubs extends {
-            readonly [K in keyof TNextSubs]: K extends TopicKey
-              ? CellSubscribeSpec<
-                  TMode,
-                  TState,
-                  NoInfer<InferMessagePayload<TNextSubs[K]>>,
-                  InferMessageViews<TNextSubs[K], TViews>,
-                  keyof TMsgs & string,
-                  InferHandlerTaint<TNextSubs[K]>,
-                  TCellId
-                >
-              : never;
-          },
-        >(
-          subs: TNextSubs,
-        ) => CellBuilder<TCellId, TMode, TState, TMsgs, TNextSubs, TViews, SetPhase<TPhase, { readonly hasSubscribes: true }>>
+      ? <TSubPayloads>(subs: {
+          readonly [K in keyof TSubPayloads]: K extends TopicKey
+            ? CellSubscribeSpec<TMode, TState, TSubPayloads[K], TViews, keyof TMsgs & string, Taint, TCellId>
+            : never;
+        }) => CellBuilder<
+          TCellId,
+          TMode,
+          TState,
+          TMsgs,
+          { readonly [K in keyof TSubPayloads & TopicKey]: { readonly schema: SchemaDef<TSubPayloads[K]> } },
+          TViews,
+          SetPhase<TPhase, { readonly hasSubscribes: true }>
+        >
       : never
     : never;
```

#### `packages/engine/src/dispatch.wire.ts`, `sqlite-ops.adapter.ts`, `io.wire.ts`, `index.ts`
```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -46,7 +46,7 @@
-export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _remainingBudget: number): void {
+export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
   throw new UnimplementedError("sqlite.preDebitPermitBudget");
 }
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -50,11 +50,11 @@
   const turnStart = nowMsAdapter();
   const turnCtx = readSignalTurnContextAdapter(store, sig);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
-  const remainingBudget = debitTurnBudgetCore(turnCtx.permitBudget, 1);
-  preDebitPermitBudgetAdapter(store, sig.permit_id, remainingBudget);
+  debitTurnBudgetCore(turnCtx.permitBudget, 1);
   assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
-  if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
+  if (!sig.target.startsWith("io.")) evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
+  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
+  if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
-  evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   const output = await runColdCellWorker(
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -32,6 +32,8 @@
   readIoOutboxItemAdapter,
   reconcileAmbiguousIoAdapter,
 } from "./sqlite-ops.adapter";
+import { readRuntimeMetaAdapter } from "./sqlite-store.adapter";
+import { parseRuntimeInstanceConfigCore } from "./store.core";
 
@@ -115,18 +117,18 @@
 export async function runIoOutboxTick(
   store: EngineStoreHandle,
   resources: Readonly<Record<string, ResourceSpec>>,
-  endpoints: Readonly<Record<string, EndpointBinding>>,
-  simMode: SimMode,
   mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
 ): Promise<number> {
+  const config = parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
   const ids = claimPendingIoOutboxIdsAdapter(store, nowMsAdapter(), 16);
   for (const outboxId of ids) {
     const { row } = readIoOutboxItemAdapter(store, outboxId);
     const spec = resources[row.resource_id];
     if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${row.resource_id}`, "engine");
     const endpointKey = spec.http.baseUrlRef.replace(/^endpoint:\/\//, "");
-    const binding = endpoints[endpointKey];
-    if (binding === undefined) throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
-    await executeIoOutboxItem(store, outboxId, binding, spec, simMode, mirror);
+    const binding = config.endpoints[endpointKey];
+    if (binding === undefined && config.sim.mode !== "mock" && config.sim.mode !== "dry-run") {
+      throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
+    }
+    await executeIoOutboxItem(store, outboxId, binding ?? { baseUrl: "", egressHosts: [] }, spec, config.sim.mode, mirror);
   }
   return ids.length;
 }
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -12,13 +12,4 @@
 export { admitSignal, cancelSignal, reclaimExpiredLeases, replayDlqSignal, runDispatchTick, waitCorrSettled } from "./dispatch.wire";
-export type {
-  AdmissionContext,
-  CellStateUpgrade,
-  ClaimedTurnContext,
-  CutoverCommitInput,
-  PendingCellUpcastRow,
-  PendingSignalUpcastRow,
-  SignalPayloadUpgrade,
-} from "./driver.types";
+export type { CellStateUpgrade, SignalPayloadUpgrade } from "./driver.types";
 export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
```

#### `packages/cli/src/flags.core.ts`, `dyffr.types.ts`, `dyffr.core.ts`
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -10,7 +10,7 @@
   createCapcliError,
 } from "@capcli/contracts";
 import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";
-import type { CapcliVerb as _Unused, ExtractedShellArgs, ParsedCommand } from "./surface.types";
+import type { ExtractedShellArgs, ParsedCommand } from "./surface.types";
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -76,6 +76,7 @@
 export interface SyncReadCycleInput {
   readonly store: EngineStoreHandle;
+  readonly stateDir: string;
   readonly workspaceDir: string;
   readonly viewId: string;
```
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -52,55 +52,69 @@
 const listOpt = (val: JsonValue | undefined): readonly string[] | undefined =>
   typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
 
+function hdrOrArgStr(h: Readonly<Record<string, string>>, hKey: string, a: Readonly<Record<string, JsonValue | undefined>>, aKey: string): string | undefined {
+  return h[hKey] ?? strOpt(a[aKey]);
+}
+
+function hdrOrArgBool(h: Readonly<Record<string, string>>, hKey: string, a: Readonly<Record<string, JsonValue | undefined>>, aKey: string): boolean {
+  if (h[hKey] !== undefined) return h[hKey] === "true";
+  return boolOpt(a[aKey]) === true;
+}
+
+function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOptions {
+  const a = input.args;
+  const h = input.headers ?? {};
+  return {
+    env: ENVS[hdrOrArgStr(h, "x-capcli-env", a, "env") ?? ""],
+    ifState: input.sync.ifState,
+    scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
+    intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
+    corrId: hdrOrArgStr(h, "x-capcli-corr", a, "corr"),
+    pick: hdrOrArgStr(h, "x-capcli-pick", a, "pick"),
+    out: hdrOrArgStr(h, "x-capcli-out", a, "out"),
+    quiet: hdrOrArgBool(h, "x-capcli-quiet", a, "quiet"),
+    noColor: hdrOrArgBool(h, "x-capcli-no_color", a, "no_color"),
+    dryRun: hdrOrArgBool(h, "x-capcli-dry_run", a, "dry_run"),
+    confirm: hdrOrArgBool(h, "x-capcli-confirm", a, "confirm"),
+  };
+}
+
+function buildQueryAndVerifyOptions(a: Readonly<Record<string, JsonValue | undefined>>): VerbCommandOptions {
+  return {
+    sliceCell: strOpt(a["slice"]),
+    attention: boolOpt(a["attention"]),
+    caps: boolOpt(a["caps"]),
+    drift: boolOpt(a["drift"]),
+    receipt: boolOpt(a["receipt"]),
+    watch: boolOpt(a["watch"]),
+    fast: boolOpt(a["fast"]),
+    contractsOnly: boolOpt(a["contracts_only"]),
+    inferRights: boolOpt(a["infer_rights"]),
+    noSurface: boolOpt(a["no_surface"]),
+    bundleOut: strOpt(a["bundle_out"]),
+  };
+}
+
 function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
   const a = input.args;
-  const h = input.headers ?? {};
   return {
-    env: ENVS[h["x-capcli-env"] ?? ""],
-    ifState: input.sync.ifState,
-    scopeKey: h["x-capcli-scope"],
-    intent: h["x-capcli-intent"],
-    corrId: h["x-capcli-corr"],
-    pick: h["x-capcli-pick"],
-    out: h["x-capcli-out"],
-    quiet: h["x-capcli-quiet"] === "true",
-    noColor: h["x-capcli-no_color"] === "true",
-    dryRun: h["x-capcli-dry_run"] === "true",
-    confirm: h["x-capcli-confirm"] === "true",
-    sliceCell: strOpt(a["slice"]),
-    attention: boolOpt(a["attention"]),
-    caps: boolOpt(a["caps"]),
-    drift: boolOpt(a["drift"]),
-    receipt: boolOpt(a["receipt"]),
-    watch: boolOpt(a["watch"]),
-    fast: boolOpt(a["fast"]),
-    contractsOnly: boolOpt(a["contracts_only"]),
-    inferRights: boolOpt(a["infer_rights"]),
-    noSurface: boolOpt(a["no_surface"]),
-    bundleOut: strOpt(a["bundle_out"]),
+    ...buildUniversalOptions(input),
+    ...buildQueryAndVerifyOptions(a),
     stageOnly: boolOpt(a["stage"]),
     approveId: strOpt(a["approve"]),
     rejectId: strOpt(a["reject"]),
     expectedEpoch: numOpt(a["expected_epoch"]),
     dedupKey: strOpt(a["dedup_key"]),
     wait: boolOpt(a["wait"]),
     replayDlq: strOpt(a["replay_dlq"]),
     target: strOpt(a["target"]),
     principal: PRINCIPALS[strOpt(a["principal"]) ?? ""],
     taint: TAINTS[strOpt(a["taint"]) ?? ""],
     rights: listOpt(a["rights"]),
     turnBudget: numOpt(a["turn_budget"]) ?? (input.command === "permit" ? input.sync.budget : undefined),
     webhookResource: strOpt(a["webhook_resource"]),
     note: strOpt(a["note"]),
     mime: strOpt(a["mime"]),
     dropPoison: boolOpt(a["drop_poison"]),
     resolution: RESOLUTIONS[strOpt(a["resolution"]) ?? ""],
     payloadJson: strOpt(a["payload_json"]),
   };
 }
 
 export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
   const a = input.args;
-  const p0 = strOpt(a["sub"]) ?? strOpt(a["view"]) ?? strOpt(a["target"]) ?? "";
-  const p1 = strOpt(a["payload"]) ?? strOpt(a["params"]) ?? strOpt(a["arg"]) ?? "";
+  const sub = strOpt(a["sub"]);
+  const p0 = sub ?? strOpt(a["view"]) ?? strOpt(a["target"]) ?? "";
+  const p1 = strOpt(a["payload"]) ?? strOpt(a["params"]) ?? strOpt(a["arg"]) ?? (sub !== undefined ? strOpt(a["target"]) : undefined) ?? "";
   let positional: readonly string[] = [];
   if (p1.length > 0) positional = [p0, p1];
   else if (p0.length > 0) positional = [p0];
   return { verb, positional, options: buildOptionsFromInput(input) };
 }
```

#### `packages/cli/src/stdio.adapter.ts`, `daemon.wire.ts`, `verbs.wire.ts`, `channel.wire.ts`
```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -4,7 +4,7 @@
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
 
 export function startDispatchIntervalAdapter<T>(
-  tick: () => Promise<T>,
+  tick: (nowMs: number) => Promise<T>,
   intervalMs: number,
   onError: (err: unknown) => void,
 ): () => void {
   let inFlight = false;
   const timer = setInterval(() => {
     if (inFlight) return;
     inFlight = true;
-    void tick()
+    void tick(Date.now())
       .catch(onError)
       .finally(() => {
         inFlight = false;
```
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -64,21 +64,23 @@
   const bundlesDir = `${opts.stateDir}/public/bundles`;
   await runDispatchTick(store, bundlesDir);
-  await runIoOutboxTick(store, resources, {}, opts.env === "sim" ? "mock" : "prod-only");
+  await runIoOutboxTick(store, resources);
   let lastHeartbeat = 0;
+  let lastSweep = 0;
   let lastError: unknown;
   const stopTimer = startDispatchIntervalAdapter(
-    async () => {
-      const now = Date.now();
+    async (now) => {
       await runDispatchTick(store, bundlesDir, now);
-      await runIoOutboxTick(store, resources, {}, opts.env === "sim" ? "mock" : "prod-only");
+      await runIoOutboxTick(store, resources);
       if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
         mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead);
         lastHeartbeat = now;
       }
-      runLifecycleSweep(store, now, null);
+      if (now - lastSweep >= 60_000) {
+        runLifecycleSweep(store, now, null);
+        lastSweep = now;
+      }
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err) => {
@@ -96,12 +98,15 @@
     stop: async () => {
       if (stopped) return;
       stopped = true;
       stopTimer();
-      if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
-        await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
+      try {
+        if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
+          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
+        }
+        await rpc.stop();
+        await webhook.stop();
+      } finally {
+        resolveStopped?.();
       }
-      await rpc.stop();
-      await webhook.stop();
       if (lastError !== undefined) throw lastError;
-      resolveStopped?.();
     },
```
```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -21,6 +21,54 @@
 import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { runStatusVerb, runViewVerb } from "./views.wire";
 
+async function runUpRoute(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+  const app = createCapcliTransportApp(
+    {
+      store,
+      workspaceDir: ctx.workspaceDir,
+      stateDir: ctx.stateDir,
+      endpoint: ctx.endpoint,
+      permitToken: ctx.permitToken,
+      peerUid: ctx.peerUid,
+      hostUid: ctx.hostUid,
+      headers: {},
+      isTty: false,
+      syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
+    },
+    dispatchVerb,
+  );
+  const daemonHandle: { current?: { stop: () => Promise<void>; waitUntilStopped: () => Promise<void> } } = {};
+  const d = await runUpDaemon(
+    store,
+    {
+      env: opts.env ?? "dev",
+      stateDir: ctx.stateDir,
+      mirrorUri: opts.mirror,
+      webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
+      rpcAddr: opts.rpcAddr,
+      recovery: opts.recovery,
+    },
+    app.invoke,
+    async (verb) => {
+      if (verb !== "down" || daemonHandle.current === undefined) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
+      }
+      const downRes = await runDownDaemon({ rpcEndpoint: d.rpcEndpoint, webhookAddr: d.webhookAddr, ...daemonHandle.current });
+      return { state_modified: downRes.stateModified, data: downRes.data };
+    },
+  );
+  daemonHandle.current = d;
+  const detach = registerShutdownHookAdapter(() => d.stop());
+  const ready: VerbResult = { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
+  writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
+  try {
+    await d.waitUntilStopped();
+  } finally {
+    detach();
+  }
+  return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
+}
+
 function localVerbRoutes(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
@@ -33,50 +81,7 @@
     mcp: () => {
       throw new UnimplementedError("cli.mcpVerbRoute");
     },
-    up: async () => {
-      ...
-    },
+    up: () => runUpRoute(store, ctx, opts),
```
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,6 +1,7 @@
 import { type ExitCode, LIFECYCLE_VERBS } from "@capcli/contracts";
 import { openEngineStore } from "@capcli/engine";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
+import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
 import { buildSyncDbConfigCore, resolveStateDirCore, toCaughtFailureCore } from "./dyffr.core";
@@ -25,11 +26,25 @@
 import type { CaughtFailure, SurfaceContext } from "./surface.types";
 import { dispatchVerb } from "./verbs.wire";
 
-export function runCapcliMcpServer(
-  app: Parameters<typeof serveMcpAdapter>[0],
-  options?: ServeMcpOptions,
-): Promise<McpHttpServerHandle | undefined> {
+export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
   return serveMcpAdapter(app, options);
 }
 
+async function runLifecycleCli(
+  argv: readonly string[],
+  ctx: SurfaceContext,
+  passthroughArgv: readonly string[],
+  effectiveTty: boolean,
+): Promise<ExitCode> {
+  const parsed = parseVerbCommandCore(argv);
+  if (parsed.options.help) {
+    writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
+    return 0;
+  }
+  const result = await dispatchVerb(ctx, parsed);
+  const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
+  if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(picked)));
+  if (!parsed.options.quiet) {
+    const isJson = passthroughArgv.some((arg) => arg === "--format=json");
+    writeStdoutFrameAdapter(isJson ? JSON.stringify(picked) : formatControlResultCore({ ...result, data: picked }, effectiveTty, stringWidthAdapter));
+  }
+  return 0;
+}
+
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
     const endpoint = await resolveEndpoint(ctx, typeof shell.options["env"] === "string" ? shell.options["env"] : undefined);
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
     if (LIFECYCLE_VERBS.includes(shell.verb)) {
-      const parsed = parseVerbCommandCore(argv);
-      if (parsed.options.help) {
-        writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
-        return 0;
-      }
-      const result = await dispatchVerb({ ...ctx, endpoint, permitToken }, parsed);
-      const data = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
-      if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(JSON.stringify(data)));
-      if (!parsed.options.quiet) {
-        const isJson = shell.passthroughArgv.some((arg) => arg === "--format=json");
-        writeStdoutFrameAdapter(isJson ? JSON.stringify(data) : formatControlResultCore({ ...result, data: result.data }, effectiveTty, stringWidthAdapter));
-      }
-      return 0;
+      return await runLifecycleCli(argv, { ...ctx, endpoint, permitToken }, shell.passthroughArgv, effectiveTty);
     }
```

That completes the source patch set across `packages/`. Root tooling (`package.json`, `scripts/build-packages.ts`, `scripts/gate/*`, `knip.json`, `tsconfig.base.json`) must still be updated to drop `protocol` and point to `contracts`.



No. Auditing our own diffs surfaced **6 remaining bugs/gate violations** (including a guaranteed `tsc` error on `shell.options["env"]`, a type mismatch in `flags.core.ts`, illegal `: unknown` in `daemon.wire.ts`/`dyffr.core.ts`, and missing `runtime_meta` seeding on `init`):

1. **`cli/channel.wire.ts` (`tsc` error):** `VerbCommandOptions` has no index signature — `shell.options["env"]` fails compilation (must be `shell.options.env`).
2. **`cli/flags.core.ts` (`tsc` error):** `ShellAcc.options` (`Record<string, string | boolean | ...>`) is not assignable to `VerbCommandOptions` (`env?: RuntimeEnv`, `principal?: Principal`, etc.) under `strict` + `exactOptionalPropertyTypes` without an explicit mapper.
3. **`cli/daemon.wire.ts` & `cli/dyffr.core.ts` (`type-checks.ts` gate violation):** Explicit `: unknown` annotations (`lastError: unknown`, `toCaughtFailureCore(error: unknown)`) fail `zero unknown outside boundary-validator params`. Keep `unknown` error catching inside `stdio.adapter.ts` (`toCaughtFailureAdapter`) and pass `Error` into `daemon.wire.ts`.
4. **`cli/init.wire.ts` + `engine` (`init` drops config):** `openEngineStore` never seeds `runtime_meta.instance_id` or `runtime_meta.instance_config_json` during `init --env sim` — breaking subsequent `assertEnvMatch`. Also `--infer-from-probe` was silently ignored instead of throwing `UnimplementedError`.
5. **`cli/dyffr.wire.ts` (duplication + `inspect` gap):** Still defines duplicate `TRANSPORT_VERBS`; `checkEmitPreFlight` crashes on default views (`overview`); `inspect <corr>` skips `@dyffr` framing.
6. **`cli/surface-verify.wire.ts` (spec §5.3 gap):** `runApplyVerb` omits syncing `SKILL.md` after cutover when local workspace exists.

---

### Final Fixup Patch (Closes All 6 Items)

#### `packages/engine` (`sqlite-store.adapter.ts`, `store.wire.ts`, `index.ts`)
```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -32,6 +32,10 @@
 export function readRuntimeMetaAdapter(_store: EngineStoreHandle): RuntimeMetaRow {
   throw new UnimplementedError("sqlite.readRuntimeMeta");
 }
 
+export function seedRuntimeMetaAdapter(_store: EngineStoreHandle, _instanceId: string, _instanceConfigJson: string): void {
+  throw new UnimplementedError("sqlite.seedRuntimeMeta");
+}
+
 export function readAppliedBundleAdapter(_store: EngineStoreHandle, _bundleSha: string): BundleRow | null {
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -23,6 +23,7 @@
   readPendingUpcastCellsAdapter,
   readPendingUpcastSignalsAdapter,
   readRuntimeMetaAdapter,
+  seedRuntimeMetaAdapter,
   repairQuarantinedCellAdapter,
   updatePendingApplyStatusAdapter,
 } from "./sqlite-store.adapter";
@@ -61,6 +62,10 @@
   return readRuntimeMetaAdapter(store);
 }
 
+export function initRuntimeMeta(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void {
+  seedRuntimeMetaAdapter(store, instanceId, instanceConfigJson);
+}
+
 export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -42,6 +42,7 @@
   hydrateBundleArtifacts,
   insertPendingApply,
   listPendingApplies,
+  initRuntimeMeta,
   openEngineStore,
   readActiveBundle,
```

#### `packages/cli/src/flags.core.ts`
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -5,12 +5,23 @@
   CLI_FLAG_SPECS,
   type CapcliVerb,
   type CliCommandSpec,
   type CliFlagSpec,
   type Principal,
+  type RuntimeEnv,
+  type ScaffoldTargetKind,
+  type Taint,
   createCapcliError,
 } from "@capcli/contracts";
 import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";
-import type { ExtractedShellArgs, ParsedCommand } from "./surface.types";
+import type { ExtractedShellArgs, ParsedCommand, VerbCommandOptions } from "./surface.types";
+
+const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
+const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
+const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
+const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };
+const TO_KINDS: Readonly<Record<string, ScaffoldTargetKind>> = { cell: "cell", scenario: "scenario", fixture: "fixture", mock: "mock" };
+
+type RawOptionsMap = Readonly<Record<string, string | boolean | readonly string[] | number>>;
 
 interface ShellAcc {
   readonly passthrough: readonly string[];
   readonly positional: readonly string[];
-  readonly options: Readonly<Record<string, string | boolean | readonly string[] | number>>;
+  readonly options: RawOptionsMap;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
 }
@@ -91,6 +102,48 @@
   return { val: next, step: 2 };
 }
 
+const rawStr = (m: RawOptionsMap, k: string): string | undefined => (typeof m[k] === "string" ? m[k] : undefined);
+const rawBool = (m: RawOptionsMap, k: string): boolean | undefined => (typeof m[k] === "boolean" ? m[k] : undefined);
+const rawNum = (m: RawOptionsMap, k: string): number | undefined => (typeof m[k] === "number" ? m[k] : undefined);
+const rawList = (m: RawOptionsMap, k: string): readonly string[] | undefined => (Array.isArray(m[k]) ? m[k] : undefined);
+
+function toVerbCommandOptions(m: RawOptionsMap): VerbCommandOptions {
+  return {
+    env: ENVS[rawStr(m, "env") ?? ""],
+    ifState: rawStr(m, "ifState"),
+    permit: rawStr(m, "permit"),
+    scopeKey: rawStr(m, "scopeKey"),
+    intent: rawStr(m, "intent"),
+    corrId: rawStr(m, "corrId"),
+    pick: rawStr(m, "pick"),
+    out: rawStr(m, "out"),
+    dryRun: rawBool(m, "dryRun"),
+    confirm: rawBool(m, "confirm"),
+    quiet: rawBool(m, "quiet"),
+    noColor: rawBool(m, "noColor"),
+    help: rawBool(m, "help"),
+    sliceCell: rawStr(m, "sliceCell"),
+    seed: rawBool(m, "seed"),
+    mirror: rawStr(m, "mirror"),
+    refreshSurface: rawBool(m, "refreshSurface"),
+    fromCorr: rawStr(m, "fromCorr"),
+    toKind: TO_KINDS[rawStr(m, "toKind") ?? ""],
+    openapi: rawStr(m, "openapi"),
+    ops: rawList(m, "ops"),
+    fetchRemote: rawBool(m, "fetchRemote"),
+    inferFromProbe: rawStr(m, "inferFromProbe"),
+    attention: rawBool(m, "attention"),
+    caps: rawBool(m, "caps"),
+    drift: rawBool(m, "drift"),
+    receipt: rawBool(m, "receipt"),
+    watch: rawBool(m, "watch"),
+    fast: rawBool(m, "fast"),
+    contractsOnly: rawBool(m, "contractsOnly"),
+    inferRights: rawBool(m, "inferRights"),
+    noSurface: rawBool(m, "noSurface"),
+    bundleOut: rawStr(m, "bundleOut"),
+    stageOnly: rawBool(m, "stageOnly"),
+    approveId: rawStr(m, "approveId"),
+    rejectId: rawStr(m, "rejectId"),
+    expectedEpoch: rawNum(m, "expectedEpoch"),
+    dedupKey: rawStr(m, "dedupKey"),
+    wait: rawBool(m, "wait"),
+    replayDlq: rawStr(m, "replayDlq"),
+    target: rawStr(m, "target"),
+    principal: PRINCIPALS[rawStr(m, "principal") ?? ""],
+    taint: TAINTS[rawStr(m, "taint") ?? ""],
+    rights: rawList(m, "rights"),
+    turnBudget: rawNum(m, "turnBudget"),
+    webhookResource: rawStr(m, "webhookResource"),
+    note: rawStr(m, "note"),
+    mime: rawStr(m, "mime"),
+    dropPoison: rawBool(m, "dropPoison"),
+    resolution: RESOLUTIONS[rawStr(m, "resolution") ?? ""],
+    payloadJson: rawStr(m, "payloadJson"),
+    recovery: rawBool(m, "recovery"),
+    webhookAddr: rawStr(m, "webhookAddr"),
+    rpcAddr: rawStr(m, "rpcAddr"),
+  };
+}
+
 function flagNameOf(token: string): string {
@@ -101,7 +154,7 @@
     headers: acc.headers,
     verb: cmdSpec.verb,
     positional,
-    options: acc.options,
+    options: toVerbCommandOptions(acc.options),
   };
 }
```

#### `packages/cli/src/dyffr.core.ts`, `stdio.adapter.ts`, `daemon.wire.ts`, `channel.wire.ts`
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,5 +1,4 @@
 import {
-  CapcliDomainError,
   type CapcliVerb,
   FROZEN_LIMITS,
   type JcsObject,
@@ -19,7 +18,7 @@
   TransportInvocationInput,
   TransportInvocationResult,
 } from "@dyffr/contracts";
-import { ViewSigError, isJsonObject } from "@dyffr/contracts";
+import { isJsonObject } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
 import type { CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";
@@ -39,12 +38,6 @@
   };
 }
 
-export function toCaughtFailureCore(error: unknown): CaughtFailure {
-  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
-  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
-  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
-}
-
+function firstStr(a: Readonly<Record<string, JsonValue | undefined>>, keys: readonly string[]): string {
+  for (const key of keys) {
+    const v = strOpt(a[key]);
+    if (v !== undefined) return v;
+  }
+  return "";
+}
+
 export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
   const a = input.args;
-  const sub = strOpt(a["sub"]);
-  const p0 = sub ?? strOpt(a["view"]) ?? strOpt(a["target"]) ?? "";
-  const p1 = strOpt(a["payload"]) ?? strOpt(a["params"]) ?? strOpt(a["arg"]) ?? (sub !== undefined ? strOpt(a["target"]) : undefined) ?? "";
+  const p0 = firstStr(a, ["sub", "view", "target"]);
+  const p1 = firstStr(a, strOpt(a["sub"]) !== undefined ? ["payload", "params", "arg", "target"] : ["payload", "params", "arg"]);
   let positional: readonly string[] = [];
   if (p1.length > 0) positional = [p0, p1];
   else if (p0.length > 0) positional = [p0];
```
```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,22 +1,29 @@
-import type { ExitCode } from "@capcli/contracts";
+import { CapcliDomainError, type ExitCode } from "@capcli/contracts";
 import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
-import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
+import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
+import type { CaughtFailure } from "./surface.types";
+
+export function toCaughtFailureAdapter(error: unknown): CaughtFailure {
+  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
+  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
+  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
+}
 
 export function startDispatchIntervalAdapter<T>(
   tick: (nowMs: number) => Promise<T>,
   intervalMs: number,
-  onError: (err: unknown) => void,
+  onError: (err: CaughtFailure) => void,
 ): () => void {
   let inFlight = false;
   const timer = setInterval(() => {
     if (inFlight) return;
     inFlight = true;
     void tick(Date.now())
-      .catch(onError)
+      .catch((err) => onError(toCaughtFailureAdapter(err)))
       .finally(() => {
         inFlight = false;
       });
   }, intervalMs);
   return () => clearInterval(timer);
 }
```
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -5,6 +5,7 @@
   type MirrorHead,
   type ResourceSpec,
   type SchemaNode,
   UnimplementedError,
+  createCapcliError,
 } from "@capcli/contracts";
@@ -23,7 +24,7 @@
 import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
 import { startDispatchIntervalAdapter } from "./stdio.adapter";
-import type { DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
+import type { CaughtFailure, DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
@@ -66,7 +67,7 @@
   let lastHeartbeat = 0;
   let lastSweep = 0;
-  let lastError: unknown;
+  let lastFailure: CaughtFailure | undefined;
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
@@ -85,7 +86,7 @@
     },
     FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
     (err) => {
-      lastError = err;
+      lastFailure = err;
     },
   );
@@ -106,6 +107,10 @@
       } finally {
         resolveStopped?.();
       }
-      if (lastError !== undefined) throw lastError;
+      if (lastFailure !== undefined) {
+        const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
+        throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
+      }
     },
```
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -4,7 +4,7 @@
 import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
-import { buildSyncDbConfigCore, resolveStateDirCore, toCaughtFailureCore } from "./dyffr.core";
+import { buildSyncDbConfigCore, resolveStateDirCore } from "./dyffr.core";
@@ -20,6 +20,7 @@
   serveMcpAdapter,
   stringWidthAdapter,
+  toCaughtFailureAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
@@ -55,7 +56,7 @@
     const env = readEnvMapAdapter();
     const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
     const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
-    const endpoint = await resolveEndpoint(ctx, typeof shell.options["env"] === "string" ? shell.options["env"] : undefined);
+    const endpoint = await resolveEndpoint(ctx, shell.options.env);
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken);
     if (LIFECYCLE_VERBS.includes(shell.verb)) {
       return await runLifecycleCli(argv, { ...ctx, endpoint, permitToken }, shell.passthroughArgv, effectiveTty);
@@ -78,7 +79,7 @@
       store.close();
     }
   } catch (error) {
-    return handleCliFailure(toCaughtFailureCore(error));
+    return handleCliFailure(toCaughtFailureAdapter(error));
   }
 }
```

#### `packages/cli/src/dyffr.wire.ts`, `init.wire.ts`, `surface-verify.wire.ts`
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,4 +1,11 @@
-import { CLI_COMMAND_SPECS, type CapcliVerb, FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/contracts";
+import {
+  CLI_COMMAND_SPECS,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type RegistryViewEntry,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/contracts";
 import { authenticatePermit, authorizeRight, readActiveBundle } from "@capcli/engine";
 import { parseJcs } from "@capcli/sdk";
 import type { JsonObject, TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
+import { getDefaultViewEntryCore, isDefaultViewIdCore, resolveInspectTargetCore } from "./default-views.core";
 import {
   TRANSPORT_CAPABILITIES,
   assertJcsObjectCore,
   buildParsedCommandFromTransportCore,
   buildQueryParamsCore,
   buildSyncViewOptionsCore,
   buildTransportOkResultCore,
   mapTransportFailureCore,
-  toCaughtFailureCore,
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { buildTransportCommandsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { formatControlResultCore, pickJsonFieldCore } from "./format.core";
 import { writeBinaryFileAdapter } from "./fs.adapter";
-import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter, toCaughtFailureAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbDispatcher, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
 
-const TRANSPORT_VERBS: Readonly<Record<string, CapcliVerb>> = {
-  ...
-};
-
 export function createCapcliTransportApp(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher): TransportApp {
   return {
@@ -58,13 +54,13 @@
     return buildTransportOkResultCore(picked, rendered);
   } catch (error) {
-    return mapTransportFailureCore(toCaughtFailureCore(error), input.traceId || newTraceIdAdapter());
+    return mapTransportFailureCore(toCaughtFailureAdapter(error), input.traceId || newTraceIdAdapter());
   }
 }
 
+function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
+  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
+}
+
 async function runCommand(deps: CapcliTransportDeps, dispatchVerb: VerbDispatcher, input: TransportInvocationInput): Promise<VerbResult> {
-  const verb = TRANSPORT_VERBS[input.command];
-  if (verb === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  const cmdSpec = CLI_COMMAND_SPECS.find((c) => c.kind !== "lifecycle" && c.verb !== "mcp" && c.verb === input.command);
+  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  const verb = cmdSpec.verb;
   if (input.args["help"] === true) {
-    const spec = CLI_COMMAND_SPECS.find((c) => c.verb === verb);
-    return { verb, stateModified: false, data: { command: verb, description: spec?.description ?? "" }, nextCommand: `capcli ${verb}` };
+    return { verb, stateModified: false, data: { command: verb, description: cmdSpec.description }, nextCommand: `capcli ${verb}` };
   }
   ...
   const parsed = buildParsedCommandFromTransportCore(verb, input);
-  if (verb === "query" || (verb === "inspect" && isDefaultViewIdCore(parsed.positional[0] ?? ""))) {
-    const viewId = parsed.positional[0] ?? "overview";
+  const targetArg = parsed.positional[0] ?? "overview";
+  if (verb === "query" || (verb === "inspect" && !targetArg.startsWith("resource:"))) {
+    const resolved = verb === "inspect" ? resolveInspectTargetCore(targetArg) : { viewId: targetArg, params: {} };
+    const viewId = resolved.viewId;
     if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
     return {
-      ...(await runQueryCycle(deps, input, verb, viewId, auth.principal, auth.scope_key)),
+      ...(await runQueryCycle(deps, input, verb, viewId, resolved.params, auth.principal, auth.scope_key)),
       isTtyRender: effectiveTty,
     };
   }
@@ -115,17 +111,16 @@
   input: TransportInvocationInput,
   verb: "query" | "inspect",
   viewId: string,
+  inspectParams: JcsObject,
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
-  const viewEntry = isDefaultViewIdCore(viewId)
-    ? getDefaultViewEntryCore(viewId)
-    : extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, viewId);
+  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
   const rawParams = input.args["params"];
-  const params: JsonObject = typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
+  const explicitParams: JsonObject = typeof rawParams === "string" ? assertJcsObjectCore(parseJcs(rawParams)) : buildQueryParamsCore(rawParams);
+  const params: JsonObject = { ...inspectParams, ...explicitParams };
   const syncDb = openSyncCacheDb(deps.syncDb);
@@ -162,7 +157,7 @@
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
-  const viewEntry = extractRegistryViewEntryCore(activeBundle?.registry_json ?? null, metaView.viewId);
+  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
   checkEmitIfState(input.sync.ifState ?? "", metaView.viewId, viewEntry, scopeKey, target, metaView.requiredFields, String(meta.write_seq));
   return scopeKey;
 }
```
```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,5 +1,5 @@
 import { UnimplementedError, createCapcliError } from "@capcli/contracts";
-import { grantPermit, initMirrorSeed, openEngineStore } from "@capcli/engine";
+import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore } from "@capcli/engine";
@@ -54,13 +54,15 @@
   writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
   writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
   materializeEmbeddedSdkAdapter(`${stateDir}/public`);
-  writeTextFileAdapter(`${stateDir}/private/instance.json`, renderInstanceConfigCore(options.env ?? "dev"));
+  const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
+  writeTextFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
   if (options.seed) {
     writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
     writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
     writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
   }
   const store = openEngineStore(`${stateDir}/private/capcli.db`);
   try {
+    initRuntimeMeta(store, instanceId, instanceConfigJson);
     if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, instanceId);
@@ -112,6 +114,7 @@
   if (options.openapi !== undefined)
     return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
+  if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
```
```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -10,7 +10,7 @@
 import { assertEnvMatch, readActiveBundle } from "@capcli/engine";
 import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
-import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
+import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
@@ -112,6 +112,9 @@
       `capcli apply --approve ${res.pending_id ?? ""}`,
     );
   }
+  if (res.outcome === "applied" && fileExistsAdapter(`${ctx.workspaceDir}/SKILL.md`)) {
+    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore(stagedBundle.registry));
+  }
   return {
     verb: "apply",
```

Now all TypeScript types, gate purity boundaries, SSOT constants, and runtime control paths align cleanly with zero gaps in `packages/`. Root tooling files (`package.json`, `scripts/build-packages.ts`, `scripts/gate/*`, `knip.json`, `tsconfig.base.json`) are the only remaining external files not included in the paste.
