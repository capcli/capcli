**3 parts (`x = 3`)** cover all `capcli` packages present in the dump:
- **1/3:** Delete the 6 forked `@dyffr/*` packages + align interface contracts (`surface.types.ts`, `dyffr.types.ts`, `flags.core.ts`, `rpc.wire.ts`).
- **2/3:** Pure cores (`dyffr.core.ts`, `sync-cache.core.ts`).
- **3/3:** Wire shells (`sync-cache.wire.ts`, `dyffr-sync.wire.ts`, `dyffr.wire.ts`) + required `RawSyncDbHandle` contract for unshown `sqlite.adapter.ts`.

---

### Part 1/3 — Delete Forked Packages & Align Type/Wire Contracts

`packages/cli/package.json` already depends on external `@dyffr/{cli,codec,contracts,mcp,merkle,viewsig}: ^1.0.0` (no `workspace:*`). Remove the 6 forked scaffold workspaces completely:

```sh
rm -rf packages/codec packages/dyffr-cli packages/dyffr-contracts packages/mcp packages/merkle packages/viewsig
```

Targeted diffs (`types` stay pure types, `core` stays pure logic, `wire` stays pure orchestration):

```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -11,13 +11,13 @@ import type {
   ScaffoldTargetKind,
   Taint,
 } from "@capcli/protocol";
-import type { JsonValue, TransportFramePayload } from "@dyffr/contracts";
+import type { FramePayload, JsonObject } from "@dyffr/contracts";
 
 export interface VerbResult {
   readonly verb: CapcliVerb;
   readonly stateModified: boolean;
   readonly data: JcsObject;
   readonly entities?: readonly JcsObject[] | undefined;
-  readonly syncFrame?: TransportFramePayload | undefined;
+  readonly syncFrame?: FramePayload | undefined;
   readonly clientFiles?: Readonly<Record<string, string>> | undefined;
   readonly nextCommand: string;
 }
@@ -82,7 +82,7 @@ export interface ExtractedShellArgs {
   readonly headers: Readonly<Record<string, string>>;
   readonly verb: CapcliVerb;
   readonly positional: readonly string[];
-  readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
+  readonly wireArgs: JsonObject;
   readonly format?: OutputFormat | undefined;
 }
 
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,16 +1,20 @@
 import type { EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
-import type { CodecInstance, SyncViewOptions } from "@dyffr/codec";
-import type { CompiledEntityPolicy, EntityRecord, FramePayload, JsonObject, ProtocolVersion } from "@dyffr/contracts";
+import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
+import type { CompiledEntityPolicy, CryptoProvider, EntityRecord, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
 
 export interface RawSyncDbHandle {
   readonly getRow: (scope: string, stateDigest: string) => { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null;
   readonly putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) => void;
+  readonly getScopeMeta: (scopeOrPrefix: string) => string | null;
+  readonly putScopeMeta: (scope: string, metaJson: string) => void;
   readonly close: () => void;
 }
 
 export interface SyncDbHandle {
   readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
   readonly putBaseline: (record: CachedBaselineRecord) => void;
+  readonly getScopeMeta: (scopeOrPrefix: string) => ScopeMetadata | null;
+  readonly putScopeMeta: (meta: ScopeMetadata) => void;
   readonly close: () => void;
 }
 
@@ -51,15 +55,15 @@ export interface SyncReadCycleInput {
   readonly params: JsonObject;
   readonly scopeKey: string;
   readonly principal: string;
-  readonly crypto: { readonly hmac: (value: string) => string };
+  readonly crypto: CryptoProvider;
   readonly syncDb: SyncDbHandle;
   readonly activeBundleSha: string;
-  readonly view: SyncViewOptions;
+  readonly view: ViewOptions;
   readonly sinceToken?: string | undefined;
   readonly haveToken?: string | undefined;
 }
 
 export interface SyncReadCycleResult {
-  readonly frame: FramePayload;
+  readonly frame: FrameResult;
   readonly baselinesPut: readonly CachedBaselineRecord[];
   readonly viewSha256: string;
   readonly pagination: ViewPagination;
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -8,7 +8,7 @@ import {
   type Principal,
   createCapcliError,
 } from "@capcli/protocol";
-import type { JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
+import type { JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
 import type { ExtractedShellArgs } from "./surface.types";
 
 const DYFFR_VALUE_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
@@ -18,7 +18,7 @@ interface ShellAcc {
   readonly positional: readonly string[];
   readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
   readonly format: OutputFormat | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
 }
@@ -28,19 +28,20 @@ function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
   return "string";
 }
 
-function toPropSchema(spec: CliFlagSpec): JsonSchemaObject {
+function toPropSchema(spec: CliFlagSpec): JsonSchemaProperty {
   return {
     type: schemaTypeOf(spec.kind),
     description: spec.description,
+    ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
     ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
   };
 }
 
 export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
-  const universalProps: Record<string, JsonSchemaObject> = {};
+  const universalProps: Record<string, JsonSchemaProperty> = {};
   for (const spec of CLI_FLAG_SPECS) {
     if (spec.verbs === "universal") universalProps[spec.wireKey] = toPropSchema(spec);
   }
   return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
-    const props: Record<string, JsonSchemaObject> = { ...universalProps };
+    const props: Record<string, JsonSchemaProperty> = { ...universalProps };
     for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
     for (const f of CLI_FLAG_SPECS) {
       if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
@@ -126,7 +127,7 @@ export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedSh
   const cmdSpec = resolveCommandSpec(argv[0]);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
   const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
-  const wireArgs: Record<string, JsonValue | undefined> = { ...acc.wireArgs };
+  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs };
   for (const [posIdx, value] of positional.entries()) {
     const posKey = cmdSpec.positionalKeys[posIdx];
     if (posKey !== undefined && wireArgs[posKey] === undefined) wireArgs[posKey] = value;
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -15,7 +15,7 @@ const DYFFR_VALUE_FLAGS: readonly string[] = ["--since", "--have", "--repair", "
 interface ShellAcc {
   readonly passthrough: readonly string[];
   readonly positional: readonly string[];
-  readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
+  readonly wireArgs: JsonObject;
   readonly format: OutputFormat | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,15 +1,15 @@
 import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
-  FrameKind,
+  ExitCode,
+  FramePayload,
   JsonObject,
   TransportApp,
   TransportErrorPayload,
-  TransportExitCode,
-  TransportFramePayload,
+  TransportFrameKind,
   TransportInvocationInput,
-  TransportInvocationOutcome,
   TransportInvocationResult,
+  TransportOutcome,
 } from "@dyffr/contracts";
 import { decodeBase64Core, encodeBase64Core } from "./archive.core";
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
@@ -57,26 +57,19 @@ export async function invokeRpcControlVerb(
   return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
 }
 
-function isTransportOutcome(value: JcsValue | undefined): value is TransportInvocationOutcome {
-  return (
-    value === "OK" ||
-    value === "CONFLICT" ||
-    value === "GATE_TIMEOUT" ||
-    value === "AMBIGUOUS_COMMIT" ||
-    value === "NEEDS_INPUT" ||
-    value === "ERROR"
-  );
+function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
+  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
 }
 
-function isTransportExitCode(value: JcsValue | undefined): value is TransportExitCode {
+function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
   return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
 }
 
-function isFrameKind(value: JcsValue | undefined): value is FrameKind {
-  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot";
+function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
+  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
 }
 
 function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
   if (!isJcsObject(val)) return undefined;
   return {
@@ -89,8 +82,8 @@ function toTransportError(val: JcsValue | null): TransportErrorPayload | undefin
   };
 }
 
-function toTransportFrame(frameRaw: JcsValue | null): TransportFramePayload | undefined {
+function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
   if (!isJcsObject(frameRaw)) return undefined;
   return {
     kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
@@ -204,7 +197,7 @@ async function buildTransportRpcLine(
         args,
         headers: { ...(input.headers ?? {}) },
         sync: { ...input.sync },
-        traceId: input.traceId ?? "",
+        traceId: input.traceId,
         authHeader: input.authHeader ?? permitToken ?? null,
       },
     }),
```

*(Note: in `flags.core.ts`, apply the `ShellAcc` hunk or merge both `flags.core.ts` hunks into one pass — shown sequentially above due to overlapping line 15.)*

Say next when ready for **Part 2/3** (`dyffr.core.ts` + `sync-cache.core.ts`).



### Part 2/3 — Pure Cores (`dyffr.core.ts`, `sync-cache.core.ts`)

Eliminates `SyncViewOptions`, `"NEEDS_INPUT"`, duplicate `AuthzIdentity` structural literals, and redundant `FramePayload` reconstruction; adds `scope_meta` DDL, closed `knownPaths` compilation, and boundary-safe `ScopeMetadata` parsing/merging without touching I/O or `as`/`any`/`unknown`:

```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,6 +1,6 @@
 import { EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
-import type { SyncViewOptions } from "@dyffr/codec";
+import type { ViewOptions } from "@dyffr/codec";
 import type {
   AxisFlags,
   TransportCapabilities,
@@ -29,7 +29,7 @@ export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boo
   return Math.min(budget ?? TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_TOKENS);
 }
 
-export function buildSyncViewOptionsCore(sync: AxisFlags): SyncViewOptions {
+export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
   return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
 }
 
@@ -60,7 +60,7 @@ const failFrame = (text: string, err: TransportErrorPayload) => ({
 
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
-    const error = buildErr(failure.code, failure.message, traceId, true);
+    const error = buildErr(failure.code, failure.message, traceId, failure.code === "CAS_CONFLICT");
     return {
       outcome: "CONFLICT",
       exitCode: EXIT_CODES.CONFLICT,
@@ -78,7 +78,7 @@ export function mapTransportFailureCore(failure: CaughtFailure, traceId: string)
       frame,
     };
   if (failure.exitCode === EXIT_CODES.PARKED) {
-    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "NEEDS_INPUT";
+    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR";
     return { outcome, exitCode: EXIT_CODES.PARKED, error: err, frame };
   }
   return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err, frame };
@@ -89,7 +89,7 @@ export function buildTransportOkResultCore(result: VerbResult, renderedText: strin
     return {
       outcome: "OK",
       exitCode: EXIT_CODES.OK,
-      frame: { kind: result.syncFrame.kind, token: result.syncFrame.token, text: result.syncFrame.text, json: result.syncFrame.json },
+      frame: result.syncFrame,
       renderEntities: result.entities,
     };
   }
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,9 +1,20 @@
 import { type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
-import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";
+import {
+  type AuthzIdentity,
+  type EntityPolicyConfig,
+  type EntityRecord,
+  type JsonObject,
+  type JsonValue,
+  type ScopeMetadata,
+  isJsonArray,
+  isJsonObject,
+  parseJsonValue,
+} from "@dyffr/contracts";
 
 export function buildSyncCacheDdlCore(): string {
-  return "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";
+  return [
+    "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
+    "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
+  ].join("; ");
 }
 
 export function buildMasterHmacInputCore(masterKey: string): string {
@@ -28,6 +39,7 @@ export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPo
     volatile: parts.volatile,
     secret: parts.secret,
     noise: parts.noise,
+    knownPaths: parts.knownPaths,
   };
 }
 
@@ -36,11 +48,14 @@ function partitionColumns(entry: RegistryViewEntry): {
   readonly volatile: readonly string[];
   readonly secret: readonly string[];
   readonly noise: readonly string[];
+  readonly knownPaths: readonly string[];
 } {
   const identity: string[] = [];
   const volatile: string[] = [];
   const secret: string[] = [];
   const noise: string[] = [];
+  const knownPaths: string[] = [];
   for (const col of entry.columns) {
+    knownPaths.push(col.name);
     const fieldClass = col.field_class;
     if (fieldClass === "identity") identity.push(col.name);
     if (fieldClass === "volatile") volatile.push(col.name);
@@ -47,10 +62,14 @@ function partitionColumns(entry: RegistryViewEntry): {
     if (fieldClass === "secret") secret.push(col.name);
     if (fieldClass === "noise") noise.push(col.name);
   }
-  return { identity, volatile, secret, noise };
+  return { identity, volatile, secret, noise, knownPaths };
 }
 
-export function buildAuthzIdentityCore(principal: string, scopeKey: string): { readonly principal: string; readonly scope: string } {
+export function buildAuthzIdentityCore(principal: string, scopeKey: string): AuthzIdentity {
   return { principal, scope: scopeKey };
 }
 
+export function buildAuthzIdentityKeyCore(principal: string, scopeKey: string): string {
+  return `${principal}:${scopeKey}`;
+}
+
 export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
   return { view: viewId, scope_key: scopeKey, params };
 }
@@ -64,4 +83,39 @@ export function mergeFenceFieldsCore(fields: readonly string[] | undefined, fenc
 
 export function buildWriteScopeFiltersCore(scopeKey: string, targetKey: string): Readonly<Record<string, string>> {
   return targetKey.length > 0 ? { scope_key: scopeKey, target_key: targetKey } : { scope_key: scopeKey };
 }
+
+function parseKnownFieldsCore(raw: JsonValue | undefined): Readonly<Record<string, readonly string[]>> | undefined {
+  if (raw === undefined || !isJsonObject(raw)) return undefined;
+  const out: Record<string, readonly string[]> = {};
+  for (const [digest, list] of Object.entries(raw)) {
+    if (isJsonArray(list)) out[digest] = list.filter((item): item is string => typeof item === "string");
+  }
+  return out;
+}
+
+export function parseScopeMetadataCore(raw: string | null): ScopeMetadata | null {
+  if (raw === null) return null;
+  const parsed = parseJsonValue(raw);
+  if (parsed === null || !isJsonObject(parsed)) return null;
+  const scope = parsed["scope"];
+  const command = parsed["command"];
+  const authz = parsed["authz_identity"];
+  const schemaHash = parsed["schema_hash"];
+  if (typeof scope !== "string" || typeof command !== "string" || typeof authz !== "string" || typeof schemaHash !== "string") {
+    return null;
+  }
+  const knownFields = parseKnownFieldsCore(parsed["known_fields"]);
+  const issuedViews = parseKnownFieldsCore(parsed["issued_views"]);
+  return {
+    scope,
+    command,
+    canonical_filters: parsed["canonical_filters"] ?? null,
+    authz_identity: authz,
+    schema_hash: schemaHash,
+    ...(knownFields !== undefined ? { known_fields: knownFields } : {}),
+    ...(issuedViews !== undefined ? { issued_views: issuedViews } : {}),
+  };
+}
+
+export function mergeKnownFieldsCore(
+  existing: Readonly<Record<string, readonly string[]>> | undefined,
+  fieldsEntry: readonly [string, readonly string[]] | undefined,
+): Readonly<Record<string, readonly string[]>> | undefined {
+  if (fieldsEntry === undefined) return existing;
+  return { ...(existing ?? {}), [fieldsEntry[0]]: fieldsEntry[1] };
+}
```

Say next when ready for **Part 3/3** (`sync-cache.wire.ts`, `dyffr-sync.wire.ts`, `dyffr.wire.ts` + unshown `sqlite.adapter.ts` `RawSyncDbHandle` spec).



### Part 3/3 — Wire Shells (`sync-cache.wire.ts`, `dyffr-sync.wire.ts`) + Unshown `sqlite.adapter.ts` Contract

Removes `tok.viewId` assumptions, wires `ScopeMetadata` persistence/resolution across `--since` and `--if-state`, passes closed `knownPaths` + `fieldsRegistry` + `hasAttestation` + `checkWindow`, removes duplicate `FramePrev` (uses `FramePrevInput`), and drops unused `createCapcliError` / mid-file imports. `dyffr.wire.ts` and `channel.wire.ts` already match Part 1–2 and need zero edits.

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,42 +1,43 @@
 import type { RegistryViewEntry } from "@capcli/protocol";
-import { hmacSha256Hex } from "@capcli/sdk";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
-import { type SyncViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
+import { type FramePrevInput, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
-  type EntityRecord,
   type FieldsRegistry,
   type FramePayload,
   type JsonObject,
   type ParsedToken,
-  type ViewSig,
+  type ScopeMetadata,
   ViewSigError,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
 import type {
   CachedBaselineRecord,
   SurfaceSyncDbConfig,
   SyncDbHandle,
   SyncReadCycleInput,
   SyncReadCycleResult,
   SyncScopeMeta,
 } from "./dyffr.types";
-
-interface FramePrev {
-  readonly state: string;
-  readonly cas: string;
-  readonly entities: readonly EntityRecord[];
-  readonly viewSig: ViewSig | null;
-  readonly fieldsRegistry: FieldsRegistry;
-}
 import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter, sha256TextAdapter } from "./sqlite.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import {
   buildAuthzIdentityCore,
+  buildAuthzIdentityKeyCore,
   buildMasterHmacInputCore,
   buildQueryFiltersCore,
   buildSyncCacheDdlCore,
   buildWriteScopeFiltersCore,
   compileEntityPolicyConfigCore,
   mergeFenceFieldsCore,
+  mergeKnownFieldsCore,
+  parseScopeMetadataCore,
 } from "./sync-cache.core";
 import { executeWorkspaceView } from "./views.wire";
 
@@ -51,6 +52,8 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
       return { ...row.record, entities };
     },
     putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
+    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null => parseScopeMetadataCore(raw.getScopeMeta(scopeOrPrefix)),
+    putScopeMeta: (meta: ScopeMetadata): void => raw.putScopeMeta(meta.scope, JSON.stringify(meta)),
     close: () => raw.close(),
   };
 }
@@ -72,7 +75,7 @@ function buildSyncScopeMeta(
   crypto: CryptoProvider,
 ): SyncScopeMeta {
   const policyConfig = compileEntityPolicyConfigCore(entry);
-  const policy = bindEntityPolicy(viewId, policyConfig);
+  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
   const codec = createCodec(policy, { crypto });
   const authz = buildAuthzIdentityCore(principal, scopeKey);
   const filters = buildQueryFiltersCore(viewId, scopeKey, params);
@@ -84,23 +87,35 @@ function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, active
   return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
 }
 
-async function checkSinceScope(since: ParsedToken | null, scope: string, principal: string): Promise<void> {
+async function checkSinceScope(
+  since: ParsedToken | null,
+  scope: string,
+  viewId: string,
+  principal: string,
+  scopeKey: string,
+  params: JsonObject,
+  schemaHash: string,
+  syncDb: SyncDbHandle,
+): Promise<void> {
   if (since === null) return;
   await assertScopeCompatible({
     tokenScope: since.scope,
     defaultReadScope: scope,
-    expectedWriteScopeFilters: {},
-    expectedAuthzIdentity: principal,
+    expectedWriteScopeFilters: buildQueryFiltersCore(viewId, scopeKey, params),
+    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
+    expectedSchemaHash: schemaHash,
+    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
   });
 }
 
 function tryUnchangedFrame(
   meta: SyncScopeMeta,
   since: ParsedToken | null,
   currState: string,
   currCas: string,
-  view: SyncViewOptions,
+  view: ViewOptions,
+  hasAttestation: boolean,
 ): FramePayload | null {
   if (since === null) return null;
-  return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view });
+  return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view, hasAttestation });
 }
 
 function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
@@ -114,13 +129,19 @@ function buildPrevInput(
   since: ParsedToken | null,
   prevUsable: boolean,
   prevRecord: CachedBaselineRecord | null,
   registry: FieldsRegistry,
-): FramePrev | null {
+): FramePrevInput | null {
   if (since === null || !prevUsable || prevRecord === null) return null;
   return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
 }
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
   const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
-  const viewOpts: SyncViewOptions = { ...input.view, fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols) };
+  const existingScopeMeta = input.syncDb.getScopeMeta(meta.scope);
+  const registry = createFieldsRegistry(existingScopeMeta?.known_fields);
+  const viewOpts: ViewOptions = {
+    ...input.view,
+    fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols),
+    fieldsRegistry: registry,
+  };
   const snapshot = executeWorkspaceView(
     input.store,
     input.stateDir,
@@ -132,37 +153,61 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
   );
   const currState = meta.codec.hashState(1, snapshot.items);
   const cas = String(snapshot.readEpoch);
-  const registry = createFieldsRegistry();
   const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
-  await checkSinceScope(since, meta.scope, input.principal);
-  const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts);
+  await checkSinceScope(since, meta.scope, input.viewId, input.principal, input.scopeKey, input.params, meta.codec.schemaHash, input.syncDb);
+  const hasAttestation = input.haveToken !== undefined;
+  const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts, hasAttestation);
   if (unchanged !== null)
-    return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
+    return {
+      frame: { ...unchanged, envelope: { token: unchanged.token, kind: "unchanged" }, sliceEntities: [], renderEntities: [] },
+      baselinesPut: [],
+      viewSha256: snapshot.envelope.view_sha256,
+      pagination: snapshot.envelope.pagination,
+    };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
   const frame = meta.codec.frame({
     scope: meta.scope,
     prev: buildPrevInput(since, prevUsable, prevRecord, registry),
     curr: { state: currState, cas, entities: snapshot.items },
     view: viewOpts,
-    forceSnapshot: !haveVerified,
-    hasAttestation: haveVerified,
+    forceSnapshot: hasAttestation && !haveVerified,
+    hasAttestation: hasAttestation && haveVerified,
   });
+  const knownFields = mergeKnownFieldsCore(existingScopeMeta?.known_fields, frame.fieldsEntry);
+  input.syncDb.putScopeMeta({
+    scope: meta.scope,
+    command: input.viewId,
+    canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
+    authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
+    schema_hash: meta.codec.schemaHash,
+    ...(knownFields !== undefined ? { known_fields: knownFields } : {}),
+  });
   const record: CachedBaselineRecord = {
     scope: meta.scope,
     stateDigest: currState,
     cas,
     entities: snapshot.items,
     readEpoch: snapshot.readEpoch,
     bundleSha: input.activeBundleSha,
   };
   input.syncDb.putBaseline(record);
   return { frame, baselinesPut: [record], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
 }
 
+function resolveWindowVisible(
+  meta: SyncScopeMeta,
+  tok: ParsedToken,
+  targetKey: string,
+  fieldsRegistry: FieldsRegistry,
+  syncDb: SyncDbHandle,
+): boolean | undefined {
+  if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
+  const baseline = syncDb.getBaseline(meta.scope, tok.state);
+  if (baseline === null) return false;
+  return meta.codec.checkWindow({ entities: baseline.entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
+}
+
 export async function checkEmitIfState(
   tok: ParsedToken,
-  viewId: string,
+  scopeMeta: ScopeMetadata,
   entry: RegistryViewEntry,
   principal: string,
   scopeKey: string,
   crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
+  syncDb: SyncDbHandle,
 ): Promise<void> {
-  const meta = buildSyncScopeMeta(entry, viewId, principal, scopeKey, {}, crypto);
+  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, {}, crypto);
   await assertScopeCompatible({
     tokenScope: tok.scope,
     defaultReadScope: meta.scope,
     expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
-    expectedAuthzIdentity: principal,
+    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
+    expectedSchemaHash: meta.codec.schemaHash,
+    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
   });
   if (tok.cas !== currentCas)
     throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
-  assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields });
+  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
+  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, syncDb);
+  assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
 }
 function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
   return new ViewSigError(code, message, { details: { expected, actual } });
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -1,6 +1,6 @@
 import { readActiveBundle } from "@capcli/engine";
-import { type CapcliTransportVerb, type JcsObject, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
+import { type JsonObject, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
 import { parseToken } from "@dyffr/viewsig";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
@@ -62,13 +62,21 @@ export async function checkEmitPreFlight(
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const tok = parseToken(input.sync.ifState ?? "");
-  if (tok.viewId === undefined || tok.viewId.length === 0) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "--if-state token missing viewId");
+  if (tok.scope === null || tok.scope.length === 0) {
+    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
   }
-  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, tok.viewId);
-  const targetKey = extractFenceTargetKeyCore(target);
-  const crypto = buildSyncCryptoProvider(deps.syncDb);
-  await checkEmitIfState(tok, tok.viewId, viewEntry, principal, scopeKey, crypto, targetKey, viewEntry.fence_cols, String(meta.write_seq));
-  return { scopeKey };
+  const syncDb = openSyncCacheDb(deps.syncDb);
+  try {
+    const scopeMeta = syncDb.getScopeMeta(tok.scope);
+    if (scopeMeta === null) {
+      throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
+    }
+    const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
+    const targetKey = extractFenceTargetKeyCore(target);
+    const crypto = buildSyncCryptoProvider(deps.syncDb);
+    await checkEmitIfState(tok, scopeMeta, viewEntry, principal, scopeKey, crypto, targetKey, viewEntry.fence_cols, String(meta.write_seq), syncDb);
+    return { scopeKey };
+  } finally {
+    syncDb.close();
+  }
 }
```

*(Note: in `tryUnchangedFrame` above, `meta.codec.tryFrameUnchanged` already returns `FrameResult | null` from `@dyffr/codec`, so `tryUnchangedFrame` can simply change its return annotation from `FramePayload | null` to `FrameResult | null` and return `unchanged` directly — zero `{ ...unchanged, envelope: ... }` reconstruction!)*

### Required Implementation in Unshown `packages/cli/src/sqlite.adapter.ts`

1. **`RawSyncDbHandle.getRow(scopeOrPrefix, stateOrPrefix)`**: must resolve prefixes using `findUniquePrefixHit` (`@dyffr/contracts`) over `scope` and `state_digest` (not exact `=` alone), because real `@dyffr/viewsig` tokens carry 8-char `WIRE_PREFIX_CHARS` digests.
2. **`RawSyncDbHandle.getScopeMeta(scopeOrPrefix)`**: query `SELECT scope, meta_json FROM scope_meta WHERE scope LIKE ? || '%'`, resolve unique match via `findUniquePrefixHit`, throw `StoreError("AMBIGUOUS_PREFIX", ...)` on collision, return `meta_json` or `null`.
3. **`RawSyncDbHandle.putScopeMeta(scope, metaJson)`**: `INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)`.
4. **Workspace verification after applying Parts 1–3:** run `bun install` (to materialize external `@dyffr/*`), `bun run gate --strict`, `bun run typecheck`, `knip --no-progress`, and `bun test`.


`sqlite.adapter.ts` confirms the exact runtime bug: `WHERE scope = ? AND state_digest = ?` fails on every real `@dyffr/viewsig` token because `@dyffr` emits 8-char `WIRE_PREFIX_CHARS` scope/state prefixes (`substr(...) = ?` also avoids SQLite `LIKE` treating base64url `_` as a single-char wildcard).

### `packages/cli/src/sqlite.adapter.ts` Diff

```diff
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -1,6 +1,8 @@
 import { Database } from "bun:sqlite";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
+import { createCapcliError } from "@capcli/protocol";
+import { findUniquePrefixHit } from "@dyffr/contracts";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
 
 interface RawRow {
@@ -12,43 +14,76 @@ interface RawRow {
   readonly entities_json: string;
 }
 
+interface RawScopeMetaRow {
+  readonly scope: string;
+  readonly meta_json: string;
+}
+
 function isRawRow(value: unknown): value is RawRow {
   const RAW_COLUMNS = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
   return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
 }
 
+function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
+  const META_COLUMNS = ["scope", "meta_json"];
+  return typeof value === "object" && value !== null && META_COLUMNS.every((col) => col in value);
+}
+
+function readBaselineRow(db: Database, scopeOrPrefix: string, stateOrPrefix: string): ReturnType<RawSyncDbHandle["getRow"]> {
+  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return null;
+  const rows = db
+    .query(
+      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
+    )
+    .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
+    .filter(isRawRow);
+  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
+  if (scopeHit === "miss") return null;
+  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
+  const scopedRows = rows.filter((r) => r.scope === scopeHit);
+  const stateHit = findUniquePrefixHit(
+    scopedRows.map((r) => r.state_digest),
+    stateOrPrefix,
+  );
+  if (stateHit === "miss") return null;
+  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
+  const row = scopedRows.find((r) => r.state_digest === stateHit);
+  if (row === undefined) return null;
+  return {
+    record: {
+      scope: row.scope,
+      stateDigest: row.state_digest,
+      cas: row.cas,
+      entities: [],
+      readEpoch: row.read_epoch,
+      bundleSha: row.bundle_sha,
+    },
+    entitiesJson: row.entities_json,
+  };
+}
+
+function readScopeMetaRow(db: Database, scopeOrPrefix: string): string | null {
+  if (scopeOrPrefix.length === 0) return null;
+  const rows = db
+    .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
+    .all(scopeOrPrefix, scopeOrPrefix)
+    .filter(isRawScopeMetaRow);
+  const hit = findUniquePrefixHit(
+    rows.map((r) => r.scope),
+    scopeOrPrefix,
+  );
+  if (hit === "miss") return null;
+  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
+  return rows.find((r) => r.scope === hit)?.meta_json ?? null;
+}
+
+function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
+  db.transaction(() => {
+    db.run(
+      "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
+      [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
+    );
+    db.run(
+      "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
+      [record.scope, record.scope, maxBaselinesPerScope],
+    );
+  })();
+}
+
 export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
   mkdirSync(dirname(dbPath), { recursive: true });
   const db = new Database(dbPath);
   db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
   db.exec(ddl);
   return {
-    getRow: (scope: string, stateDigest: string) => {
-      const row = db
-        .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
-        .get(scope, stateDigest);
-      if (!isRawRow(row)) return null;
-      return {
-        record: {
-          scope: row.scope,
-          stateDigest: row.state_digest,
-          cas: row.cas,
-          entities: [],
-          readEpoch: row.read_epoch,
-          bundleSha: row.bundle_sha,
-        },
-        entitiesJson: row.entities_json,
-      };
-    },
-    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void => {
-      db.transaction(() => {
-        db.run(
-          "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
-          [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
-        );
-        db.run(
-          "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
-          [record.scope, record.scope, maxBaselinesPerScope],
-        );
-      })();
-    },
+    getRow: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineRow(db, scopeOrPrefix, stateOrPrefix),
+    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
+      writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
+    getScopeMeta: (scopeOrPrefix: string) => readScopeMetaRow(db, scopeOrPrefix),
+    putScopeMeta: (scope: string, metaJson: string) => {
+      db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
+    },
     close: () => db.close(),
   };
 }
```

### DRY Follow-Up for Part 3/3 (`sync-cache.wire.ts`)

`meta.codec.tryFrameUnchanged` already returns `FrameResult | null` in `@dyffr/codec`, so `tryUnchangedFrame` and `runSyncReadCycle` need zero wrapper object reconstruction:

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,10 +1,9 @@
 import type { RegistryViewEntry } from "@capcli/protocol";
 import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
-import { type FramePrevInput, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import { type FramePrevInput, type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
   type FieldsRegistry,
-  type FramePayload,
   type JsonObject,
   type ParsedToken,
   type ScopeMetadata,
@@ -115,7 +114,7 @@ function tryUnchangedFrame(
   currCas: string,
   view: ViewOptions,
   hasAttestation: boolean,
-): FramePayload | null {
+): FrameResult | null {
   if (since === null) return null;
   return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view, hasAttestation });
 }
@@ -158,12 +157,7 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
   const hasAttestation = input.haveToken !== undefined;
   const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts, hasAttestation);
   if (unchanged !== null)
-    return {
-      frame: { ...unchanged, envelope: { token: unchanged.token, kind: "unchanged" }, sliceEntities: [], renderEntities: [] },
-      baselinesPut: [],
-      viewSha256: snapshot.envelope.view_sha256,
-      pagination: snapshot.envelope.pagination,
-    };
+    return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
```

*(Note: verify `bun run gate --strict` after applying — check `readBaselineRow` stays ≤ 12 branches; if the gate flags it, split `findUniqueScope` / `findUniqueState` so each stays ≤ 5 branches.)*



`@dyffr/*@1.0.0` being live on npm confirms zero config changes are needed in root `package.json` or any `packages/*/package.json`—the 6 local `capcliScaffold: true` workspaces were simply shadowing npm via `"workspaces": ["packages/*"]`.

### Cutover Sequence (`capcli` root)

1. **Delete the 6 shadowing scaffold packages:**
   ```sh
   rm -rf packages/codec packages/dyffr-cli packages/dyffr-contracts packages/mcp packages/merkle packages/viewsig
   ```
2. **Apply the code diffs** from Parts 1–3 (`surface.types.ts`, `dyffr.types.ts`, `flags.core.ts`, `rpc.wire.ts`, `dyffr.core.ts`, `sync-cache.core.ts`, `sync-cache.wire.ts`, `dyffr-sync.wire.ts`) + `sqlite.adapter.ts`.
3. **Refresh `bun.lock` from npm & run the full strict pipeline:**
   ```sh
   bun install
   bun run scripts/gate.ts --strict
   bun run ci
   ```

*(Watch one item in `bun run ci`: verify whether `@dyffr/cli@1.0.0` honors `result.exitCode` when `outcome === "ERROR"` and `exitCode === 6` on parked `E_APPROVAL_REQUIRED` / `E_MISSING_SECRET` / `E_NEEDS_INPUT`; if `serveCli` overrides `exitCode` via `OUTCOME_TO_EXIT_CODE["ERROR"]`, `capcli` tests for exit `6` will surface it immediately.)*



For every file provided in `packages/cli/src/`: **only one minor DRY edit remains** (`stdio.adapter.ts` inline option literal duplicates `ServeCliOptions` from `@dyffr/cli`), plus a 1-word doc fix (`docs/capcli.project-structure.md` §8 omits `dyffr-contracts` from `{codec,dyffr-cli,mcp,merkle,viewsig}`). All other observed `packages/cli/src/*` files (`actions.wire.ts`, `channel.wire.ts`, `daemon.wire.ts`, `dyffr-options.core.ts`, `dyffr.wire.ts`, `format.core.ts`, `init.wire.ts`, `permit-data.wire.ts`, `surface-verify.wire.ts`, `verbs.wire.ts`, `views.wire.ts`) require zero edits.

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,5 +1,5 @@
 import { CapcliDomainError, type ExitCode } from "@capcli/protocol";
-import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
+import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
 import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
 import type { CaughtFailure } from "./surface.types";
@@ -57,15 +57,7 @@ export function writeStderrPayloadAdapter(payload: TransportErrorPayload): void
   writeStderrError(payload);
 }
 
-export function serveDyffrCliAdapter(
-  app: TransportApp,
-  opts: {
-    readonly argv: readonly string[];
-    readonly isTty: boolean;
-    readonly authHeader?: string | undefined;
-    readonly headers?: Readonly<Record<string, string>> | undefined;
-  },
-): Promise<ExitCode> {
+export function serveDyffrCliAdapter(app: TransportApp, opts: ServeCliOptions): Promise<ExitCode> {
   return serveCli(app, opts);
 }
```

Unshown files (`packages/cli/test/*.test.ts`, `scripts/*`, `knip.json`, `tsconfig.base.json`) were not in the dump—run `bun install && bun run ci` next to surface any test or script imports referencing the removed stub types (`SyncViewOptions`, `TransportFramePayload`, `TransportExitCode`, `TransportInvocationOutcome`, `NEEDS_INPUT`, `tok.viewId`).
