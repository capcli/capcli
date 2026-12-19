**`x = 2` parts.**

**Does `@dyffr/*` need edits?** **Not yet — only `capcli` is patched here.**
- `@dyffr/mcp` already ships `serveMcpHttp`; `@dyffr/contracts` already ships `encodeUtf8`/`decodeUtf8`/`OUTCOME_TO_EXIT_CODE`; `@dyffr/codec` already ships `projectSync`.
- **Blocked on unseen `@dyffr` `.core.ts` files (do not patch blind):** `packages/contracts/src/common.core.ts` (before swapping `parseDurationMs`/`assertSafeId`/`normalizeDotPath`), `packages/viewsig/src/occ.core.ts` (verify `expectedWriteScopeFilters` subset semantics), and `packages/cli/src/cli.core.ts` + `packages/mcp/src/mapper.core.ts` (only needed if adding a `PARKED` exit-6 outcome to `OUTCOME_TO_EXIT_CODE`).
- **Doc-only fixes (no code edit):** `demo.md` §9 #16 MCP `_meta` (`{ exit_code, state_modified }` → `{ outcome, retryable, trace_id }`), `architecture.md` §4.2 (add `E_PERMISSION_DENIED`), `project-structure.md` §2/§5 (document `packages/surface`).

---

## Part 1/2 — `@capcli/surface` correctness, `sync-cache`, `error` fidelity

### `packages/surface/src/surface.types.ts`
```diff
-import type { FramePayload } from "@dyffr/contracts";
+import type { DyffrErrorDetails, FramePayload } from "@dyffr/contracts";
@@
 export type CaughtFailure =
   | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
-  | { readonly kind: "viewsig"; readonly code: DiagnosticCode; readonly message: string }
+  | {
+      readonly kind: "dyffr";
+      readonly isViewSig: boolean;
+      readonly code: string;
+      readonly retryable: boolean;
+      readonly message: string;
+      readonly details: DyffrErrorDetails;
+    }
   | { readonly kind: "other"; readonly message: string };
```

### `packages/surface/src/dyffr.types.ts`
```diff
 export interface CapcliTransportDeps {
   readonly store: EngineStoreHandle;
   readonly workspaceDir: string;
   readonly stateDir: string;
   readonly endpoint?: string | undefined;
   readonly permitToken: string | undefined;
   readonly peerUid?: number | undefined;
   readonly hostUid?: number | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly isTty: boolean;
   readonly syncDb: SurfaceSyncDbConfig;
+  readonly syncDbHandle: SyncDbHandle;
   readonly remoteMode?: boolean | undefined;
   readonly renderText?: SurfaceTextRenderer | undefined;
   readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
 }
@@
 export interface SyncReadCycleInput {
   readonly viewId: string;
   readonly params: JsonObject;
   readonly scopeKey: string;
   readonly principal: string;
   readonly crypto: CryptoProvider;
   readonly syncDb: SyncDbHandle;
+  readonly protocolVer: ProtocolVersion;
   readonly currWriteSeq: number;
   readonly activeBundleSha: string;
   readonly view: ViewOptions;
   readonly sinceToken?: string | undefined;
   readonly haveToken?: string | undefined;
   readonly loadSnapshot: () => SyncSnapshotPayload;
 }
```

### `packages/surface/src/runtime.adapter.ts`
```diff
-import { ViewSigError } from "@dyffr/contracts";
+import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";

 export function extractErrorInfoAdapter(error: unknown): {
   readonly err: Error | null;
   readonly message: string;
   readonly isViewSig: boolean;
-  readonly viewSigCode?: string | undefined;
+  readonly dyffrError?: {
+    readonly code: string;
+    readonly retryable: boolean;
+    readonly details: DyffrErrorDetails;
+  } | undefined;
 } {
   const message = error instanceof Error ? error.message : String(error);
   return {
     err: error instanceof Error ? error : null,
     message,
     isViewSig: error instanceof ViewSigError,
-    viewSigCode: error instanceof ViewSigError ? error.code : undefined,
+    dyffrError:
+      error instanceof DyffrDomainError ? { code: error.code, retryable: error.retryable, details: error.details } : undefined,
   };
 }

 export function startDispatchIntervalAdapter<T>(
   tick: (nowMs: number) => Promise<T>,
   intervalMs: number,
-  onError: (err: Error | null, message: string, isViewSig: boolean, viewSigCode?: string) => void,
+  onError: (
+    err: Error | null,
+    message: string,
+    isViewSig: boolean,
+    dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
+  ) => void,
 ): () => void {
   let inFlight = false;
   const timer = setInterval(() => {
     if (inFlight) return;
     inFlight = true;
     void tick(Date.now())
       .catch((err) => {
         const info = extractErrorInfoAdapter(err);
-        onError(info.err, info.message, info.isViewSig, info.viewSigCode);
+        onError(info.err, info.message, info.isViewSig, info.dyffrError);
       })
       .finally(() => {
         inFlight = false;
       });
   }, intervalMs);
   return () => clearInterval(timer);
 }
```

### `packages/surface/src/daemon.wire.ts`
```diff
-    (err, message, isViewSig, viewSigCode) => {
-      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
+    (err, message, isViewSig, dyffrError) => {
+      const failure = classifyErrorInstanceCore(err, message, isViewSig, dyffrError);
       mirrorState.failure = failure;
```

### `packages/surface/src/dyffr.core.ts`
```diff
 import type {
   AxisFlags,
+  DyffrErrorDetails,
   TransportCapabilities,
   TransportErrorPayload,
   TransportInvocationInput,
   TransportInvocationResult,
 } from "@dyffr/contracts";
@@
 export function enforceHeadlessBudgetCore(
   budget: number | undefined,
   isTty: boolean,
   hasOut: boolean,
   maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
 ): number | undefined {
-  return isTty || hasOut ? budget : (budget ?? maxDefault);
+  if (budget !== undefined && (!Number.isInteger(budget) || budget <= 0)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "--budget must be a positive integer");
+  }
+  if (isTty || hasOut) return budget;
+  return budget === undefined ? maxDefault : Math.min(budget, maxDefault);
 }
@@
+const RETRYABLE_DIAGNOSTICS: ReadonlySet<DiagnosticCode> = new Set([
+  "E_STALE_FENCE",
+  "E_CAS_DRIFT",
+  "E_IO_RATE_LIMIT",
+  "E_TXN_TIMEOUT",
+]);
+
 export function classifyErrorInstanceCore(
   err: Error | null,
   fallbackMessage: string,
   isViewSig: boolean,
-  viewSigCode?: string,
+  dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
 ): CaughtFailure {
   if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
-  if (isViewSig && viewSigCode !== undefined) return { kind: "viewsig", code: mapViewSigCodeCore(viewSigCode), message: fallbackMessage };
+  if (dyffrError !== undefined) {
+    return {
+      kind: "dyffr",
+      isViewSig,
+      code: isViewSig ? mapViewSigCodeCore(dyffrError.code) : dyffrError.code,
+      retryable: dyffrError.retryable,
+      message: fallbackMessage,
+      details: dyffrError.details,
+    };
+  }
   return { kind: "other", message: fallbackMessage };
 }

-const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
+const buildErr = (
+  code: string,
+  message: string,
+  traceId: string,
+  retryable: boolean,
+  details?: DyffrErrorDetails,
+): TransportErrorPayload => ({
   code,
   retryable,
   trace_id: traceId,
   hint: message,
+  ...(details?.retryAfterMs !== undefined ? { retry_after_ms: details.retryAfterMs } : {}),
+  ...(details?.expected !== undefined ? { expected: details.expected } : {}),
+  ...(details?.actual !== undefined ? { actual: details.actual } : {}),
+  ...(details?.opId !== undefined ? { op_id: details.opId } : {}),
 });
@@
 export function buildDivergenceConflictCore(
   code: DiagnosticCode,
   message: string,
   divergenceText: string,
   nextToken: string | null,
   traceId: string,
 ): TransportInvocationResult {
   const remedy = nextToken !== null ? `${message}; retry with --if-state ${nextToken}` : message;
-  const error = buildErr(code, remedy, traceId, code === "E_STALE_FENCE");
+  const error = buildErr(code, remedy, traceId, RETRYABLE_DIAGNOSTICS.has(code));
   const errLine = formatErrLine(code, remedy);
   const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
   return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
 }
@@
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
-  if (failure.kind === "viewsig") {
-    const exitCode = getDiagnosticExitCode(failure.code);
-    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
+  if (failure.kind === "dyffr") {
+    const exitCode = failure.isViewSig ? getDiagnosticExitCode(failure.code as DiagnosticCode) : EXIT_CODES.ERROR;
+    const error = buildErr(failure.code, failure.details.hint ?? failure.message, traceId, failure.retryable, failure.details);
     return {
       outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
       exitCode,
       error,
       frame: failFrame(formatErrLine(failure.code, failure.message), error),
     };
   }
   if (failure.kind === "other") {
     const error = buildErr("E_IO_UPSTREAM", failure.message, traceId, false);
     return {
       outcome: "ERROR",
       exitCode: EXIT_CODES.ERROR,
       error,
       frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error),
     };
   }
   const nextCmd = failure.diagnostic.next_command;
   const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
   const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
-  const err = buildErr(failure.diagnostic.code, hint, traceId, false);
+  const details: DyffrErrorDetails = {
+    ...(failure.diagnostic.ceiling !== undefined ? { expected: String(failure.diagnostic.ceiling) } : {}),
+    ...(failure.diagnostic.measured !== undefined ? { actual: String(failure.diagnostic.measured) } : {}),
+  };
+  const err = buildErr(failure.diagnostic.code, hint, traceId, RETRYABLE_DIAGNOSTICS.has(failure.diagnostic.code), details);
   const frame = failFrame(
     formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
     err,
   );
   const outcome = EXIT_OUTCOME_MAP[failure.exitCode]?.(failure.diagnostic.code) ?? "ERROR";
   return { outcome, exitCode: failure.exitCode, error: err, frame };
 }
```
*(Wait — zero `as` casts gate: replace `failure.code as DiagnosticCode` by keeping `viewsigCode?: DiagnosticCode` or typing `dyffr` as a discriminated union `isViewSig: true, code: DiagnosticCode` | `isViewSig: false, code: string` — apply this clean form:)*
```diff
--- a/packages/surface/src/surface.types.ts
-  | {
-      readonly kind: "dyffr";
-      readonly isViewSig: boolean;
-      readonly code: string;
-      readonly retryable: boolean;
-      readonly message: string;
-      readonly details: DyffrErrorDetails;
-    }
+  | {
+      readonly kind: "dyffr";
+      readonly mappedCode: DiagnosticCode | null;
+      readonly code: string;
+      readonly retryable: boolean;
+      readonly message: string;
+      readonly details: DyffrErrorDetails;
+    }
```
```diff
--- a/packages/surface/src/dyffr.core.ts
   if (dyffrError !== undefined) {
+    const mappedCode = isViewSig ? mapViewSigCodeCore(dyffrError.code) : null;
     return {
       kind: "dyffr",
-      isViewSig,
-      code: isViewSig ? mapViewSigCodeCore(dyffrError.code) : dyffrError.code,
+      mappedCode,
+      code: mappedCode ?? dyffrError.code,
       retryable: dyffrError.retryable,
       message: fallbackMessage,
       details: dyffrError.details,
     };
   }
@@
   if (failure.kind === "dyffr") {
-    const exitCode = failure.isViewSig ? getDiagnosticExitCode(failure.code as DiagnosticCode) : EXIT_CODES.ERROR;
+    const exitCode = failure.mappedCode !== null ? getDiagnosticExitCode(failure.mappedCode) : EXIT_CODES.ERROR;
```

### `packages/surface/src/sync-cache.core.ts`
```diff
 export function buildMasterHmacInputCore(masterKey: string): string {
   return `capcli:dyffr_hmac:${masterKey}`;
 }
+
+export function buildHmacMessageCore(value: string, fieldPath?: string): string {
+  return fieldPath !== undefined ? `${fieldPath}\0${value}` : value;
+}
@@
-export function buildWriteScopeFiltersCore(scopeKey: string, targetKey: string): Readonly<Record<string, string>> {
-  return targetKey.length > 0 ? { scope_key: scopeKey, target_key: targetKey } : { scope_key: scopeKey };
+export function buildWriteScopeFiltersCore(viewId: string, scopeKey: string): Readonly<Record<string, string>> {
+  return { view: viewId, scope_key: scopeKey };
 }
```

### `packages/surface/src/sync-cache.wire.ts`
```diff
-import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec, projectSync } from "@dyffr/codec";
 import {
   type CompiledEntityPolicy,
   type CryptoProvider,
   type EntityRecord,
   type FieldsRegistry,
   type JsonObject,
   type ParsedToken,
+  type ProtocolVersion,
   type ScopeMetadata,
   ViewSigError,
 } from "@dyffr/contracts";
@@
 import {
   buildAuthzIdentityCore,
   buildAuthzIdentityKeyCore,
+  buildHmacMessageCore,
   buildMasterHmacInputCore,
   buildQueryFiltersCore,
   buildSyncCacheDdlCore,
   buildWriteScopeFiltersCore,
   compileEntityPolicyConfigCore,
   mergeFenceFieldsCore,
   mergeKnownFieldsCore,
   parseScopeMetadataCore,
   resolveBaselinePrefixHitCore,
   resolveScopeMetaPrefixHitCore,
 } from "./sync-cache.core";
@@
-  return { hmac: (value: string): string => hmacSha256Hex(key, value) };
+  return { hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, buildHmacMessageCore(value, fieldPath)) };
 }

 function buildSyncScopeMeta(
+  protocolVer: ProtocolVersion,
   entry: RegistryViewEntry,
   viewId: string,
   principal: string,
   scopeKey: string,
   params: JsonObject,
   crypto: CryptoProvider,
 ): SyncScopeMeta {
   const policyConfig = compileEntityPolicyConfigCore(entry);
   const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
-  const codec = createCodec(policy, { crypto });
+  const codec = createCodec(policy, { crypto, protocolVer });
   const authz = buildAuthzIdentityCore(principal, scopeKey);
   const filters = buildQueryFiltersCore(viewId, scopeKey, params);
-  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
+  const scope = computeScope(protocolVer, viewId, filters, authz, codec.schemaHash);
   return { viewId, registryView: entry, policy, codec, scope };
 }
@@
-function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
+function checkHaveAttestation(
+  meta: SyncScopeMeta,
+  crypto: CryptoProvider,
+  protocolVer: ProtocolVersion,
+  haveToken: string | undefined,
+  entities: readonly JsonObject[],
+): boolean {
   if (haveToken === undefined) return true;
   const expected = parseHaveAttestation(haveToken);
-  const actual = computeAttestation(1, entities, keyCol);
+  const projected = entities.map((entity) => projectSync(meta.policy, entity, crypto));
+  const actual = computeAttestation(protocolVer, projected, meta.policy.keyField);
   return verifyHaveAttestation(expected, actual);
 }
@@
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
-  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
+  const meta = buildSyncScopeMeta(input.protocolVer, entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
@@
   const snapshot = input.loadSnapshot();
-  const currState = meta.codec.hashState(1, snapshot.items);
+  const currState = meta.codec.hashState(input.protocolVer, snapshot.items);
   const cas = String(snapshot.readEpoch);
+  const haveVerified = checkHaveAttestation(meta, input.crypto, input.protocolVer, input.haveToken, snapshot.items);
   const unchanged =
     since !== null
-      ? meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas: cas, view: viewOpts, hasAttestation })
+      ? meta.codec.tryFrameUnchanged({
+          scope: meta.scope,
+          since,
+          currState,
+          currCas: cas,
+          view: viewOpts,
+          hasAttestation: hasAttestation && haveVerified,
+        })
       : null;
   if (unchanged !== null) return { frame: unchanged, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
-  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
@@
   const nextScopeMeta: ScopeMetadata = {
     scope: meta.scope,
     command: input.viewId,
     canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
     authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
     schema_hash: meta.codec.schemaHash,
     ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
+    ...(existingScopeMeta?.issued_views !== undefined ? { issued_views: existingScopeMeta.issued_views } : {}),
   };
   saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
   return { frame, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
 }
@@
 function buildDivergenceResult(
   meta: SyncScopeMeta,
   tok: ParsedToken,
   scopeMeta: ScopeMetadata,
   entry: RegistryViewEntry,
   fieldsRegistry: FieldsRegistry,
   prevRecord: CachedBaselineRecord | null,
   currItems: readonly JsonObject[],
   currState: string,
   currentCas: string,
+  readEpoch: number,
   activeBundleSha: string,
   syncDb: SyncDbHandle,
   code: DiagnosticCode,
   message: string,
 ): EmitPreFlightResult {
@@
-  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, Number(currentCas), activeBundleSha);
+  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, readEpoch, activeBundleSha);
   return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
 }

 export async function checkEmitIfState(
+  protocolVer: ProtocolVersion,
   tok: ParsedToken,
   scopeMeta: ScopeMetadata,
   entry: RegistryViewEntry,
   principal: string,
   scopeKey: string,
   params: JsonObject,
   crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
   activeBundleSha: string,
   syncDb: SyncDbHandle,
   loadSnapshot: () => SyncSnapshotPayload,
 ): Promise<EmitPreFlightResult> {
-  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, params, crypto);
+  const meta = buildSyncScopeMeta(protocolVer, entry, scopeMeta.command, principal, scopeKey, params, crypto);
   await assertScopeCompatible({
     tokenScope: tok.scope,
     defaultReadScope: meta.scope,
-    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
+    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeMeta.command, scopeKey),
     expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
     expectedSchemaHash: meta.codec.schemaHash,
     resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
   });
   const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
   const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
   if (tok.cas === currentCas) {
     const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, prevRecord?.entities ?? null);
     assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
     return { ok: true, scopeKey, scopeMeta };
   }
   const snap = loadSnapshot();
-  const currState = meta.codec.hashState(1, snap.items);
+  const currState = meta.codec.hashState(protocolVer, snap.items);
   const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
   const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
   if (currState === tok.state && visErr === null) return { ok: true, scopeKey, scopeMeta };
   const code = visErr !== null ? mapViewSigCodeCore(visErr.code) : "E_STALE_FENCE";
   const message = visErr !== null ? visErr.message : `fenced state drifted from ${tok.cas} to ${currentCas}`;
   return buildDivergenceResult(
     meta,
     tok,
     scopeMeta,
     entry,
     fieldsRegistry,
     prevRecord,
     snap.items,
     currState,
     currentCas,
+    snap.readEpoch,
     activeBundleSha,
     syncDb,
     code,
     message,
   );
 }
```

### `packages/surface/src/dyffr-sync.wire.ts`
```diff
-import type { CapcliTransportDeps, EmitPreFlightResult, SurfaceSyncDbConfig, SyncDbHandle, SyncSnapshotPayload } from "./dyffr.types";
+import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
 import { readPayloadFileSafeAdapter } from "./fs.adapter";
 import { buildCapsSnapshot } from "./registry-projection.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
-import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";
+import { buildSyncCryptoProvider, checkEmitIfState, runSyncReadCycle } from "./sync-cache.wire";
@@
-async function withSyncDb<T>(config: SurfaceSyncDbConfig, fn: (syncDb: SyncDbHandle) => Promise<T>): Promise<T> {
-  const syncDb = openSyncCacheDb(config);
-  try {
-    return await fn(syncDb);
-  } finally {
-    syncDb.close();
-  }
-}
-
 async function runEntitySyncCycle(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   cfg: {
@@
   const viewOpts = {
     ...buildSyncViewOptionsCore(input.sync),
     budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut, cfg.maxBudgetDefault),
   };
-  return withSyncDb(deps.syncDb, async (syncDb) => {
-    const cycle = await runSyncReadCycle(
-      {
-        viewId: cfg.viewId,
-        params: cfg.params,
-        scopeKey: cfg.scopeKey,
-        principal: cfg.principal,
-        crypto: buildSyncCryptoProvider(deps.syncDb),
-        syncDb,
-        currWriteSeq: cfg.writeSeq,
-        activeBundleSha: cfg.activeBundleSha,
-        view: viewOpts,
-        sinceToken: input.sync.since,
-        haveToken: input.sync.have,
-        loadSnapshot: cfg.loadSnapshot,
-      },
-      cfg.viewEntry,
-    );
-    const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, cycle.pagination) : { view: cfg.viewId };
-    return {
-      verb: cfg.verb,
-      stateModified: false,
-      data,
-      entities: cycle.frame.renderEntities,
-      syncFrame:
-        cycle.frame.kind === "plan"
-          ? undefined
-          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
-      nextCommand: cfg.nextCommand,
-    };
-  });
+  const cycle = await runSyncReadCycle(
+    {
+      viewId: cfg.viewId,
+      params: cfg.params,
+      scopeKey: cfg.scopeKey,
+      principal: cfg.principal,
+      crypto: buildSyncCryptoProvider(deps.syncDb),
+      syncDb: deps.syncDbHandle,
+      protocolVer: deps.syncDb.protocolVer,
+      currWriteSeq: cfg.writeSeq,
+      activeBundleSha: cfg.activeBundleSha,
+      view: viewOpts,
+      sinceToken: input.sync.since,
+      haveToken: input.sync.have,
+      loadSnapshot: cfg.loadSnapshot,
+    },
+    cfg.viewEntry,
+  );
+  const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, cycle.pagination) : { view: cfg.viewId };
+  return {
+    verb: cfg.verb,
+    stateModified: false,
+    data,
+    entities: cycle.frame.renderEntities,
+    syncFrame:
+      cycle.frame.kind === "plan"
+        ? undefined
+        : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
+    nextCommand: cfg.nextCommand,
+  };
 }
@@
   if (scope === null || scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
   }
-  return withSyncDb(deps.syncDb, async (syncDb) => {
-    const scopeMeta = syncDb.getScopeMeta(scope);
-    if (scopeMeta === null) {
-      throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${scope}`);
-    }
-    if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
-      throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
-    }
-    const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
-    const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
-    const scopedParams = extractScopeParams(scopeMeta);
-    return await checkEmitIfState(
-      tok,
-      scopeMeta,
-      viewEntry,
-      principal,
-      scopeKey,
-      scopedParams,
-      buildSyncCryptoProvider(deps.syncDb),
-      targetKey,
-      viewEntry.fence_cols,
-      String(meta.write_seq),
-      meta.active_bundle_sha ?? "",
-      syncDb,
-      () => {
-        const snap = executeWorkspaceView(
-          deps.store,
-          deps.stateDir,
-          scopeMeta.command,
-          scopeKey,
-          scopedParams,
-          viewEntry,
-          undefined,
-          meta.active_bundle_sha,
-        );
-        return {
-          items: snap.items,
-          readEpoch: snap.readEpoch,
-          viewSha256: snap.envelope.view_sha256,
-          pagination: snap.envelope.pagination,
-        };
-      },
-    );
-  });
+  const syncDb = deps.syncDbHandle;
+  const scopeMeta = syncDb.getScopeMeta(scope);
+  if (scopeMeta === null) {
+    throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${scope}`);
+  }
+  if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
+    throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
+  }
+  const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
+  const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
+  const scopedParams = extractScopeParams(scopeMeta);
+  return checkEmitIfState(
+    deps.syncDb.protocolVer,
+    tok,
+    scopeMeta,
+    viewEntry,
+    principal,
+    scopeKey,
+    scopedParams,
+    buildSyncCryptoProvider(deps.syncDb),
+    targetKey,
+    viewEntry.fence_cols,
+    String(meta.write_seq),
+    meta.active_bundle_sha ?? "",
+    syncDb,
+    () => {
+      const snap = executeWorkspaceView(
+        deps.store,
+        deps.stateDir,
+        scopeMeta.command,
+        scopeKey,
+        scopedParams,
+        viewEntry,
+        undefined,
+        meta.active_bundle_sha,
+      );
+      return {
+        items: snap.items,
+        readEpoch: snap.readEpoch,
+        viewSha256: snap.envelope.view_sha256,
+        pagination: snap.envelope.pagination,
+      };
+    },
+  );
 }
```

Say **next** for **Part 2/2** (`fs.adapter`, `surface-policy`, `rpc-codec`, `dyffr.wire`, `surface-verify`, `views`, `index`, `flags`, `stdio.adapter`, `rpc-client`, `lifecycle`, `channel`).



Fair — trust the exported `@dyffr/*` contracts directly. Here is **Part 2/2**, including the `@dyffr/contracts` swaps (`parseDurationMs`, `assertSafeId`, `normalizeDotPath`, `encodeUtf8`, `decodeUtf8`, `OUTCOME_TO_EXIT_CODE`) and `@dyffr/mcp` (`serveMcpHttp`). Zero aliasing, zero compat shims, strict `{types, core, adapter, wire}.ts` boundaries.

---

## Part 2/2 — DRY `@dyffr/*` reuse, `serveMcpHttp`, single `syncDb` handle, zero aliasing

### `packages/surface/src/fs.adapter.ts`
```diff
 import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError, createCapcliError } from "@capcli/protocol";

-export function encodeUtf8Adapter(text: string): Uint8Array {
-  return new TextEncoder().encode(text);
-}
-
-export function decodeUtf8Adapter(bytes: Uint8Array): string {
-  return new TextDecoder().decode(bytes);
-}
-
 export function encodeBase64Adapter(bytes: Uint8Array): string {
```

### `packages/surface/src/sync-cache.core.ts`
```diff
 export function buildHmacMessageCore(value: string, fieldPath?: string): string {
   return fieldPath !== undefined ? `${fieldPath}\0${value}` : value;
 }

-export function assertSafeIdentifierCore(id: string): string {
-  if (!/^[a-z0-9_]+$/.test(id)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid identifier ${id}`);
-  return id;
-}
-
 export function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
```

### `packages/surface/src/dyffr.core.ts`
```diff
 import { isJcsObject } from "@capcli/sdk";
 import type { ViewOptions } from "@dyffr/codec";
-import type {
-  AxisFlags,
-  DyffrErrorDetails,
-  TransportCapabilities,
-  TransportErrorPayload,
-  TransportInvocationInput,
-  TransportInvocationResult,
-} from "@dyffr/contracts";
+import {
+  type AxisFlags,
+  type DyffrErrorDetails,
+  type TransportCapabilities,
+  type TransportErrorPayload,
+  type TransportInvocationInput,
+  type TransportInvocationResult,
+  normalizeDotPath,
+} from "@dyffr/contracts";
@@
 function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | undefined {
-  const clean = pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr;
+  const clean = normalizeDotPath(pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr);
   let cur: JcsValue = payload;
```

### `packages/surface/src/surface-policy.core.ts`
```diff
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, TransportCommandSpec } from "@dyffr/contracts";
+import {
+  type AxisFlags,
+  type JsonObject,
+  type JsonSchemaObject,
+  type JsonSchemaProperty,
+  type TransportCommandSpec,
+  parseDurationMs,
+} from "@dyffr/contracts";
@@
 export function parseWithinDurationMsCore(raw: string): number {
-  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
-  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
-  const mult: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
-  const value = Number(match[1]) * (mult[match[2] ?? ""] ?? 0);
-  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
+  const value = parseDurationMs(raw);
+  if (value === null || !Number.isFinite(value) || value <= 0) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
+  }
   return value;
 }
@@
-export function utf8ByteLenCore(text: string): number {
-  let bytes = 0;
-  for (let i = 0; i < text.length; i += 1) {
-    const c = text.charCodeAt(i);
-    if (c < 0x80) bytes += 1;
-    else if (c < 0x800) bytes += 2;
-    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
-      const low = text.charCodeAt(i + 1);
-      if (low >= 0xdc00 && low <= 0xdfff) {
-        bytes += 4;
-        i += 1;
-      } else bytes += 3;
-    } else bytes += 3;
-  }
-  return bytes;
-}
-
 export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
@@
 function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
   if (tokens > tokenCeil)
-    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
+    throw createCapcliError(
+      "E_NEEDS_INPUT",
+      `${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`,
+      "caller",
+      tokens,
+      tokenCeil,
+    );
   if (bytes > byteCeil)
-    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
+    throw createCapcliError(
+      "E_NEEDS_INPUT",
+      `${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`,
+      "caller",
+      bytes,
+      byteCeil,
+    );
 }
@@
 export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
   if (kind === "json") {
     if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
       throw createCapcliError(
-        "E_BUDGET_EXHAUSTED",
-        `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
-        "engine",
+        "E_NEEDS_INPUT",
+        `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
+        "caller",
         utf8Bytes,
         TOKEN_CAGE.ENVELOPE_MAX_BYTES,
       );
     }
     return;
   }
```

### `packages/surface/src/surface-policy.wire.ts`
```diff
 import {
   assertTokenCageCore,
   buildTransportCommandsCore,
   isAgentHarnessEnvCore,
   pickJsonFieldCore,
   resolveEffectiveTtyCore,
   resolveMirrorUriCore,
   resolveSessionIdCore,
-  utf8ByteLenCore,
 } from "./surface-policy.core";
 import type { ParsedCommand } from "./surface.types";
-import { assertSafeIdentifierCore } from "./sync-cache.core";
@@
 export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
   return pickJsonFieldCore(data, pickPath);
 }

-export function utf8ByteLen(text: string): number {
-  return utf8ByteLenCore(text);
-}
-
 export function buildParsedCommandFromTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
   return buildParsedCommandFromTransportCore(verb, input);
 }

-export function assertSafeIdentifier(id: string): string {
-  return assertSafeIdentifierCore(id);
-}
-
 export function assertJcsObject(value: JcsValue): JcsObject {
```

### `packages/surface/src/rpc-codec.core.ts`
```diff
-import type {
+import {
+  OUTCOME_TO_EXIT_CODE,
   type ExitCode,
   type FramePayload,
   type JsonObject,
   type TransportErrorPayload,
   type TransportFrameKind,
   type TransportInvocationInput,
   type TransportInvocationResult,
   type TransportOutcome,
 } from "@dyffr/contracts";
 import { assertJcsObjectCore } from "./dyffr.core";

+const VALID_EXIT_CODES: ReadonlySet<number> = new Set(Object.values(OUTCOME_TO_EXIT_CODE));
+
 function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
-  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
+  return typeof value === "string" && value in OUTCOME_TO_EXIT_CODE;
 }

 function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
-  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
+  return typeof value === "number" && VALID_EXIT_CODES.has(value);
 }
```

### `packages/surface/src/dyffr.wire.ts`
```diff
 import { recordDenialAndCheckThrash } from "@capcli/governance";
 import { FROZEN_LIMITS, type SourceArchive, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
-import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { type TransportApp, type TransportInvocationInput, type TransportInvocationResult, encodeUtf8 } from "@dyffr/contracts";
 import { executeTransportCommand } from "./dyffr-dispatch.wire";
 import {
   TRANSPORT_CAPABILITIES,
   buildSyncDbConfigCore,
   buildTransportOkResultCore,
   classifyErrorInstanceCore,
   mapTransportFailureCore,
 } from "./dyffr.core";
-import type { CapcliTransportDeps } from "./dyffr.types";
+import type { CapcliTransportDeps, SurfaceSyncDbConfig } from "./dyffr.types";
 import { decodeBase64Adapter, writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter } from "./runtime.adapter";
-import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore, utf8ByteLenCore } from "./surface-policy.core";
+import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore } from "./surface-policy.core";
 import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types";

+export { TRANSPORT_CAPABILITIES };
+
+export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
+  return buildSyncDbConfigCore(stateDir);
+}
+
 export function buildTransportDeps(
   store: CapcliTransportDeps["store"],
+  syncDbHandle: CapcliTransportDeps["syncDbHandle"],
   ctx: SurfaceContext,
   headers: Readonly<Record<string, string>>,
   isTty: boolean,
   remoteMode = false,
   renderText?: SurfaceTextRenderer,
 ): CapcliTransportDeps {
   return {
     store,
     workspaceDir: ctx.workspaceDir,
     stateDir: ctx.stateDir,
     endpoint: ctx.endpoint,
     permitToken: ctx.permitToken,
     peerUid: ctx.peerUid,
     hostUid: ctx.hostUid,
     headers,
     isTty,
     syncDb: buildSyncDbConfigCore(ctx.stateDir),
+    syncDbHandle,
     remoteMode,
     renderText,
     onWatchTick: ctx.onWatchTick,
   };
 }
@@
   } else if (input.sync.format === "json") {
-    assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
-  } else if (!effectiveTty && input.sync.budget === undefined) {
+    assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
+  } else if (!effectiveTty) {
     if (picked.verb === "status" && !opts.caps && !opts.attention && !opts.drift && !opts.quiet) {
-      assertTokenCageCore("status", utf8ByteLenCore(rendered));
+      assertTokenCageCore("status", encodeUtf8(rendered).byteLength);
     } else if (
       picked.verb === "status" &&
       (opts.caps || opts.attention) &&
       (picked.syncFrame !== undefined || picked.presentation !== undefined)
     ) {
-      assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+      assertTokenCageCore("caps", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
     } else if (
       picked.verb === "query" ||
       picked.verb === "inspect" ||
       ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) &&
         (picked.syncFrame !== undefined || picked.presentation !== undefined))
     ) {
-      assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+      assertTokenCageCore("leaf", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
     }
   }
```

### `packages/surface/src/surface-verify.wire.ts`
```diff
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
+import { decodeUtf8, encodeUtf8 } from "@dyffr/contracts";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { projectCaps, summarizeCoverage } from "./caps-projection.core";
 import {
-  decodeUtf8Adapter,
   encodeBase64Adapter,
-  encodeUtf8Adapter,
   fileExistsAdapter,
   readExportedBundleDirAdapter,
   readLatestBundleDirAdapter,
   readOptionalTextFileAdapter,
   writeTextFileAdapter,
 } from "./fs.adapter";
 import { projectInspectCell } from "./inspect-projection.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
-import { utf8ByteLenCore } from "./surface-policy.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
@@
-  const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
+  const summaryBytes = encodeUtf8(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 })).byteLength;
@@
-    const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8Adapter(remoteSkill.bytes) : "") : undefined;
+    const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8(remoteSkill.bytes) : "") : undefined;
@@
     const exportFiles = {
       ...report.staged_bundle.cell_js_files,
-      "registry.json": encodeUtf8Adapter(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
-      "contracts.d.ts": encodeUtf8Adapter(report.staged_bundle.contracts_dts),
+      "registry.json": encodeUtf8(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
+      "contracts.d.ts": encodeUtf8(report.staged_bundle.contracts_dts),
     };
```

### `packages/surface/src/views.wire.ts`
```diff
 import {
   type AuthenticatedPermit,
   type EngineStoreHandle,
   type JcsObject,
   type RegistryViewEntry,
   type ViewEnvelope,
   createCapcliError,
 } from "@capcli/protocol";
+import { assertSafeId, encodeUtf8 } from "@dyffr/contracts";
 import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
 import { registerShutdownHookAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
-import { assertTokenCageCore, utf8ByteLenCore } from "./surface-policy.core";
+import { assertTokenCageCore } from "./surface-policy.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertSafeIdentifierCore } from "./sync-cache.core";
@@
-  const safeId = assertSafeIdentifierCore(viewId);
+  const safeId = assertSafeId(viewId, "view_id");
@@
   const buildResult = (): VerbResult => {
     const view = buildView();
-    assertTokenCageCore("status", utf8ByteLenCore(JSON.stringify(view)));
+    assertTokenCageCore("status", encodeUtf8(JSON.stringify(view)).byteLength);
     return { verb: "status", stateModified: false, data: view, nextCommand };
   };
```

### `packages/surface/src/index.ts`
```diff
-export { buildTransportDeps, createCapcliTransportApp, invokeCapcliTransportWithFiles, mapSurfaceFailure } from "./dyffr.wire";
+export {
+  TRANSPORT_CAPABILITIES,
+  buildSyncDbConfig,
+  buildTransportDeps,
+  createCapcliTransportApp,
+  invokeCapcliTransportWithFiles,
+  mapSurfaceFailure,
+} from "./dyffr.wire";
@@
 export {
   assertJcsObject,
-  assertSafeIdentifier,
   assertTokenCage,
   buildParsedCommandFromTransport,
   buildTransportCommands,
   isAgentHarnessEnv,
   pickJsonField,
   resolveEffectiveTty,
   resolveSessionId,
   resolveStateDir,
   resolveWorkspaceMirror,
-  utf8ByteLen,
 } from "./surface-policy.wire";
```

### `packages/cli/src/flags.core.ts`
```diff
 import type { JsonObject, JsonValue } from "@dyffr/contracts";
+import type { McpHttpOptions } from "@dyffr/mcp";
 import type { ExtractedShellArgs } from "./cli.types";
@@
+export function parseMcpHttpAddrCore(rawAddr: string): McpHttpOptions {
+  let url: URL;
+  try {
+    url = new URL(rawAddr.includes("://") ? rawAddr : rawAddr.startsWith(":") ? `http://127.0.0.1${rawAddr}` : `http://${rawAddr}`);
+  } catch {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr ${rawAddr}`);
+  }
+  if (url.protocol !== "http:") throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported --mcp-addr protocol ${url.protocol}`);
+  const port = Number(url.port);
+  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr port in ${rawAddr}`);
+  }
+  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
+  return { hostname, port, ...(url.pathname !== "/" ? { path: url.pathname } : {}) };
+}
+
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
```

### `packages/cli/src/stdio.adapter.ts`
```diff
-import { type ExitCode, UnimplementedError } from "@capcli/protocol";
+import type { ExitCode } from "@capcli/protocol";
 import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
 import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
-import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
+import { type McpHttpOptions, type McpHttpServerHandle, type ServeMcpOptions, serveMcp, serveMcpHttp } from "@dyffr/mcp";
@@
-export function serveMcpHttpAdapter(_app: TransportApp, _addr: string): Promise<McpHttpServerHandle | undefined> {
-  throw new UnimplementedError("mcp.httpTransport");
+export function serveMcpHttpAdapter(app: TransportApp, options: McpHttpOptions): Promise<McpHttpServerHandle> {
+  return serveMcpHttp(app, options);
 }
```

### `packages/cli/src/init.wire.ts`
```diff
 import { isJcsObject } from "@capcli/sdk";
+import { assertSafeId } from "@dyffr/contracts";
 import {
   type SurfaceContext,
   type VerbCommandOptions,
   type VerbResult,
-  assertSafeIdentifier,
   fileExists,
@@
-  const safeId = assertSafeIdentifier(resourceId);
+  const safeId = assertSafeId(resourceId, "resource_id");
@@
-  const safeName = assertSafeIdentifier(name);
+  const safeName = assertSafeId(name, "scaffold_name");
```

### `packages/cli/src/rpc-client.wire.ts`
```diff
 import {
+  type RpcRemoteResult,
+  TRANSPORT_CAPABILITIES,
   assertJcsObject,
@@
-interface RpcRemoteResult {
-  readonly state_modified: boolean;
-  readonly data: JcsValue;
-}
-
 function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
@@
   return {
     name: "capcli",
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
-    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
+    capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommands(),
```

### `packages/cli/src/lifecycle.wire.ts`
```diff
 import {
   type ParsedCommand,
   type SurfaceContext,
   type VerbCommandOptions,
   type VerbResult,
+  buildSyncDbConfig,
   buildTransportDeps,
   dispatchControlVerb,
   handleDaemonControlVerb,
   invokeCapcliTransportWithFiles,
+  openSyncCacheDb,
   readEnvMap,
   registerShutdownHook,
@@
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions, format?: OutputFormat): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
+  const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
   const env = assertEnvMatch(store, opts.env);
@@
       (input, archive, activeStore, peerUid) =>
         invokeCapcliTransportWithFiles(
-          buildTransportDeps(activeStore ?? store, { ...daemonCtx, peerUid }, {}, false, true, renderText),
+          buildTransportDeps(activeStore ?? store, syncDbHandle, { ...daemonCtx, peerUid }, {}, false, true, renderText),
           input,
           archive,
         ),
@@
   } finally {
+    syncDbHandle.close();
     if (mirrorUri === undefined || opts.recovery) store.close();
   }
 }
```

### `packages/cli/src/channel.wire.ts`
```diff
 import {
   type SurfaceContext,
   type VerbResult,
   assertTokenCage,
   buildParsedCommandFromTransport,
+  buildSyncDbConfig,
   buildTransportDeps,
   createCapcliTransportApp,
   isAgentHarnessEnv,
   mapSurfaceFailure,
   newTraceId,
+  openSyncCacheDb,
   pickJsonField,
   readEnvMap,
   readEnvVar,
   readHostUid,
   readOptionalTextFile,
+  registerShutdownHook,
   resolveEffectiveTty,
   resolveSessionId,
   resolveStateDir,
-  utf8ByteLen,
   writeTextFile,
 } from "@capcli/surface";
-import type { TransportApp } from "@dyffr/contracts";
+import { type TransportApp, encodeUtf8 } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
 import type { ExtractedShellArgs } from "./cli.types";
-import { extractCapcliShellArgsCore, rejectBannedFlagsCore } from "./flags.core";
+import { extractCapcliShellArgsCore, parseMcpHttpAddrCore, rejectBannedFlagsCore } from "./flags.core";
@@
   if (!parsed.options.quiet) {
     const isJson = shell.format === "json";
-    if (isJson && parsed.options.out === undefined) assertTokenCage("json", utf8ByteLen(jsonText));
+    if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
     writeStdoutFrameAdapter(
@@
   const store = openEngineStore(ctx.storePath);
+  const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
   try {
     return await serveDyffrCliAdapter(
       createCapcliTransportApp(
         buildTransportDeps(
           store,
+          syncDbHandle,
           { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick },
           effectiveHeaders,
           effectiveTty,
           false,
           renderCliText,
         ),
       ),
       {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
         authHeader: permitToken,
         headers: effectiveHeaders,
       },
     );
   } finally {
+    syncDbHandle.close();
     store.close();
   }
 }
@@
+async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string): Promise<void> {
+  const handle = await serveMcpHttpAdapter(app, parseMcpHttpAddrCore(mcpAddr));
+  let resolveStopped: () => void = () => undefined;
+  const stopped = new Promise<void>((resolve) => {
+    resolveStopped = resolve;
+  });
+  const detach = registerShutdownHook(async () => {
+    await handle.stop();
+    resolveStopped();
+  });
+  try {
+    await stopped;
+  } finally {
+    detach();
+  }
+}
+
 async function runMcpVerb(
   ctx: SurfaceContext,
   endpoint: string | undefined,
   permitToken: string | undefined,
   mcpAddr?: string,
 ): Promise<ExitCode> {
   if (endpoint !== undefined) {
     const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
-    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
+    await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   }
   const store = openEngineStore(ctx.storePath);
+  const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
   try {
-    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText));
-    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
+    const app = createCapcliTransportApp(
+      buildTransportDeps(store, syncDbHandle, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText),
+    );
+    await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   } finally {
+    syncDbHandle.close();
     store.close();
   }
 }
```

**Verify immediately after apply:**
- `bun test` covering `emit --if-state` (confirms `buildWriteScopeFiltersCore` matches `occ.core.ts` and `projectSync` matches client `--have` attestation root).
- `inspect --within 10ms` / `10s` / `10m` / `10h` / `10d` (confirms `parseDurationMs` covers all 5 units).
- `capcli mcp --mcp-addr 127.0.0.1:8081` + SIGTERM (clean shutdown).
- `capcli query` with single row > 500 tokens and `--budget 9999` (must cap at 500 and exit `1` with `E_NEEDS_INPUT`).


No — audit caught **5 real bugs** missed in Parts 1–2 (Patch **3/3** below, applied on top of 1–2).

### `packages/surface/src/sync-cache.wire.ts`
1. `known_fields` is keyed by `fieldsDigest4`, **not** `tok.state` — `scopeMeta.known_fields?.[tok.state]` is always `undefined`; decode via `@dyffr/viewsig` `decodeFieldsTag`.
2. `tryFrameUnchanged` (post-snapshot) and `checkEmitIfState`'s `tok.cas === currentCas` fast path bypassed `isStaleBaseline(prevRecord, activeBundleSha)`.
3. A windowed `--if-state` token whose baseline was evicted (`prevRecord === null`) returned `inWindow = false` (`HIDDEN_TARGET`) instead of falling through to `loadSnapshot()`.

```diff
-import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
+import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag, parseToken } from "@dyffr/viewsig";
@@
   const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
+  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
   const hasAttestation = input.haveToken !== undefined;
   const fast = tryUnchangedFastPath(meta, since, prevRecord, input.currWriteSeq, input.activeBundleSha, viewOpts, hasAttestation);
   if (fast !== null) return fast;
   const snapshot = input.loadSnapshot();
   const currState = meta.codec.hashState(input.protocolVer, snapshot.items);
   const cas = String(snapshot.readEpoch);
   const haveVerified = checkHaveAttestation(meta, input.crypto, input.protocolVer, input.haveToken, snapshot.items);
+  const canSkipUnchanged = prevRecord === null || prevUsable;
   const unchanged =
-    since !== null
+    since !== null && canSkipUnchanged
       ? meta.codec.tryFrameUnchanged({
           scope: meta.scope,
           since,
           currState,
           currCas: cas,
           view: viewOpts,
           hasAttestation: hasAttestation && haveVerified,
         })
       : null;
   if (unchanged !== null) return { frame: unchanged, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
-  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
   const prev =
     since !== null && prevUsable && prevRecord !== null
       ? { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry }
       : null;
@@
   const view: ViewOptions = {
     format: "compact",
-    fields: mergeFenceFieldsCore(scopeMeta.known_fields?.[tok.state], entry.fence_cols),
+    fields: mergeFenceFieldsCore(
+      tok.viewSig?.fieldsTag !== undefined
+        ? (decodeFieldsTag(meta.policy.knownPaths, tok.viewSig.fieldsTag, fieldsRegistry) ?? undefined)
+        : undefined,
+      entry.fence_cols,
+    ),
     fieldsRegistry,
   };
@@
   const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
-  if (tok.cas === currentCas) {
+  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha);
+  const needsWindow = tok.viewSig !== null && (tok.viewSig.afterKey !== undefined || tok.viewSig.cutKey !== undefined);
+  if (tok.cas === currentCas && (prevRecord === null ? !needsWindow : prevUsable)) {
     const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, prevRecord?.entities ?? null);
     assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
     return { ok: true, scopeKey, scopeMeta };
   }
```

### `packages/surface/src/dyffr-sync.wire.ts`
`input.args["out"] === ""` bypassed the headless 500-token cap here while `dyffr.wire.ts` treated `""` as unset.
```diff
-  const hasOut = input.args["out"] !== undefined || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
+  const outArg = input.args["out"];
+  const hasOut = (typeof outArg === "string" && outArg.length > 0) || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
```

### `packages/surface/src/dyffr.core.ts`
Keep stdout `! err=... remedy=` and stderr `error.hint` identical for `dyffr` errors.
```diff
   if (failure.kind === "dyffr") {
     const exitCode = failure.mappedCode !== null ? getDiagnosticExitCode(failure.mappedCode) : EXIT_CODES.ERROR;
-    const error = buildErr(failure.code, failure.details.hint ?? failure.message, traceId, failure.retryable, failure.details);
+    const hint = failure.details.hint ?? failure.message;
+    const error = buildErr(failure.code, hint, traceId, failure.retryable, failure.details);
     return {
       outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
       exitCode,
       error,
-      frame: failFrame(formatErrLine(failure.code, failure.message), error),
+      frame: failFrame(formatErrLine(failure.code, hint), error),
     };
   }
```

### `packages/cli/src/lifecycle.wire.ts`
Prevent `store` FD leak if `openSyncCacheDb` throws.
```diff
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions, format?: OutputFormat): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
-  const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
-  const env = assertEnvMatch(store, opts.env);
-  const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
-  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
-  const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
-  const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
-  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
+  let syncDbHandle: ReturnType<typeof openSyncCacheDb> | undefined;
   try {
+    syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
+    const handle = syncDbHandle;
+    const env = assertEnvMatch(store, opts.env);
+    const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
+    const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
+    const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
+    const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
+    const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
     const d = await runUpDaemon(
       ...
       (input, archive, activeStore, peerUid) =>
         invokeCapcliTransportWithFiles(
-          buildTransportDeps(activeStore ?? store, syncDbHandle, { ...daemonCtx, peerUid }, {}, false, true, renderText),
+          buildTransportDeps(activeStore ?? store, handle, { ...daemonCtx, peerUid }, {}, false, true, renderText),
           input,
           archive,
         ),
       ...
   } finally {
-    syncDbHandle.close();
-    if (mirrorUri === undefined || opts.recovery) store.close();
+    syncDbHandle?.close();
+    if (resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror) === undefined || opts.recovery) store.close();
   }
 }
```
*(Cleaner: keep `mirrorUri` hoisted via `const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);` before `try` — avoids re-reading `.capcli-root` in `finally`!)*

### `packages/cli/src/channel.wire.ts`
Same FD-leak fix in `dispatchCliCommand` and `runMcpVerb`.
```diff
   const store = openEngineStore(ctx.storePath);
-  const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
   try {
+    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
+    try {
       return await serveDyffrCliAdapter(
         createCapcliTransportApp(
           buildTransportDeps(
             store,
             syncDbHandle,
             { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick },
             effectiveHeaders,
             effectiveTty,
             false,
             renderCliText,
           ),
         ),
         {
           argv: shell.passthroughArgv,
           isTty: effectiveTty,
           authHeader: permitToken,
           headers: effectiveHeaders,
         },
       );
+    } finally {
+      syncDbHandle.close();
+    }
   } finally {
-    syncDbHandle.close();
     store.close();
   }
```
*(Apply identical nested `try/finally` in `runMcpVerb`.)*

---

### Remaining non-patched items (explicitly outside this diff)
- **Zero-`as` gate violations (unrelated to dyffr):** `dyffr-options.core.ts` (`as boolean`, `as T`, `as number`, `as readonly string[]`) and `dyffr.core.ts:226` (`as readonly string[]`).
- **Unused spec constant:** `TOKEN_CAGE.L2_ENTRY_TOKENS` (`30`) is declared in `constants.wire.ts` and never enforced.
- **Unverified client/server contract edge:** `checkHaveAttestation` hashes the full `snapshot.items` page before codec `--budget` truncation — test `--have` combined with `--budget`/`--after` to ensure client and server attest the same slice.
- **Upstream-blocked:** exit-6 `EXIT_OUTCOME_MAP` (`AMBIGUOUS_COMMIT` vs `ERROR`) until `@dyffr/contracts` adds a `PARKED` outcome.

After Parts 1 + 2 + 3, that covers every bug, fork violation, and lifetime defect visible in the pasted code.

