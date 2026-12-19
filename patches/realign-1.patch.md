Total parts: **4** (`x = 4`).

* **Part 1/4:** Unfork `@dyffr/*` workspace + `@capcli/protocol` & `@capcli/engine` canonical contracts/types.
* **Part 2/4:** `@capcli/engine` hardening (per-turn batch isolation, pre-debit/engine-rollback, UTF-8 egress, webhook permit/taint enforcement, echo-leak revocation, OS isolation detection, pinned env resolution).
* **Part 3/4:** `@capcli/governance` canonical env pinning, staging safety, and atomic cutover alignment.
* **Part 4/4:** `@capcli/cli` auth gates, `@dyffr` OCC/ViewSig/params/`@fence-cols`/`--pick` separation, self-steering `stdout`, daemon-offline semantics, and RPC `workspaceDir`.

---

### Part 1/4 — Unfork `@dyffr/*` & Canonical Protocol/Engine Contracts

#### 1. Delete forked scaffold packages (untracked/removed from workspace)
Remove directories completely:
* `packages/dyffr-contracts/`
* `packages/codec/`
* `packages/dyffr-cli/`
* `packages/mcp/`
* `packages/merkle/`
* `packages/viewsig/`

#### 2. `packages/cli/package.json`
```diff
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -9,12 +9,12 @@
     "@capcli/engine": "workspace:*",
     "@capcli/governance": "workspace:*",
     "@capcli/sdk": "workspace:*",
-    "@dyffr/cli": "1.0.0",
-    "@dyffr/codec": "1.0.0",
-    "@dyffr/contracts": "1.0.0",
-    "@dyffr/mcp": "1.0.0",
-    "@dyffr/merkle": "1.0.0",
-    "@dyffr/viewsig": "1.0.0"
+    "@dyffr/cli": "^1.0.0",
+    "@dyffr/codec": "^1.0.0",
+    "@dyffr/contracts": "^1.0.0",
+    "@dyffr/mcp": "^1.0.0",
+    "@dyffr/merkle": "^1.0.0",
+    "@dyffr/viewsig": "^1.0.0"
   },
   "exports": {
     ".": {
```

#### 3. `packages/protocol/src/constants.wire.ts`
```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,5 +1,5 @@
 import type { SystemBlobConfig, SystemLimits } from "./system.types";
-import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types";
+import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, SourceSpan } from "./wire.types";
 
 export class CapcliDomainError extends Error {
   public override readonly name: string;
@@ -20,9 +20,10 @@
   measured?: number,
   ceiling?: number,
   nextCommand?: string,
+  span?: SourceSpan,
 ): Diagnostic {
   const [domain] = DIAGNOSTIC_META[code];
-  return { code, domain, culprit, remedy, measured, ceiling, next_command: nextCommand };
+  return { code, domain, culprit, span, remedy, measured, ceiling, next_command: nextCommand };
 }
 
 export function createCapcliError(
@@ -32,9 +33,10 @@
   measured?: number,
   ceiling?: number,
   nextCommand?: string,
+  span?: SourceSpan,
 ): CapcliDomainError {
   const [, exitCode] = DIAGNOSTIC_META[code];
-  return new CapcliDomainError("CapcliDomainError", exitCode, createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand));
+  return new CapcliDomainError("CapcliDomainError", exitCode, createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand, span));
 }
 
 export class UnimplementedError extends Error {
```

#### 4. `packages/protocol/src/protocol.types.ts`
```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -59,7 +59,7 @@
 }
 
 export interface ApplyOptions {
-  readonly env: RuntimeEnv;
+  readonly env?: RuntimeEnv | undefined;
   readonly principal: Principal;
   readonly rootId: string;
   readonly proposedBy: string;
```

#### 5. `packages/engine/src/driver.types.ts`
```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -3,6 +3,7 @@
   BlobRow,
   CellMode,
   JcsObject,
+  RuntimeEnv,
   Taint,
   TransitionPair,
   VaultRef,
@@ -38,6 +39,7 @@
 }
 
 export interface AdmissionContext {
+  readonly instanceEnv: RuntimeEnv;
   readonly liveEpoch: number;
   readonly fenceCols: readonly string[];
   readonly targetKey: string;
```

Ready for **Part 2/4** (`@capcli/engine` hardening) on your go.


### Part 2/4 — `@capcli/engine` Security, Isolation, Batch Faults, UTF-8 Egress & Webhook Hardening

#### 1. `packages/engine/src/driver.types.ts`
```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -22,6 +22,7 @@
 
 export interface IoOutboxQuotaRecord {
   readonly row: IoOutboxRow;
+  readonly permitId: string;
   readonly minCount: number;
   readonly monthCount: number;
 }
```

#### 2. `packages/engine/src/fs-vault.adapter.ts`
```diff
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -1,4 +1,5 @@
-import { UnimplementedError, type VaultRef } from "@capcli/protocol";
+import { existsSync, readFileSync, statSync } from "node:fs";
+import { type IsolationLevel, UnimplementedError, type VaultRef } from "@capcli/protocol";
 
 export function nowMsAdapter(): number {
   return Date.now();
@@ -47,3 +48,18 @@
 export function utf8ByteLengthAdapter(text: string): number {
   return new TextEncoder().encode(text).byteLength;
 }
+
+export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
+  if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
+  try {
+    if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
+      return "host-confined";
+    }
+    if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
+      return "host-confined";
+    }
+  } catch {
+    return "host-confined";
+  }
+  return "cooperative";
+}
```

#### 3. `packages/engine/src/store.core.ts`
```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,4 +1,4 @@
-import { type InstanceConfig, type RuntimeEnv, UnimplementedError } from "@capcli/protocol";
+import { type InstanceConfig, type RuntimeEnv, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function assertSafeDbPathCore(_dbPath: string): string {
   throw new UnimplementedError("store.open");
@@ -16,8 +16,11 @@
   throw new UnimplementedError("store.parseInstanceConfig");
 }
 
-export function assertEnvMatchCore(_actualEnv: RuntimeEnv, _requestedEnv: RuntimeEnv): void {
-  throw new UnimplementedError("store.assertEnvMatch");
+export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: RuntimeEnv): RuntimeEnv {
+  if (requestedEnv !== undefined && requestedEnv !== actualEnv) {
+    throw createCapcliError("E_ENV_MISMATCH", `requested env ${requestedEnv} mismatches pinned instance env ${actualEnv}`, "caller");
+  }
+  return actualEnv;
 }
 
 export function assertTxnBudgetCore(_elapsedMs: number, _ceilingMs: number): void {
```

#### 4. `packages/engine/src/store.wire.ts`
```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -2,11 +2,12 @@
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
   type InstanceConfig,
+  type IsolationLevel,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
 } from "@capcli/protocol";
 import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
-import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
+import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter } from "./fs-vault.adapter";
 import {
   commitCutoverAtomicAdapter,
   execSqliteDdlAdapter,
@@ -71,8 +72,12 @@
   return parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
 }
 
-export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
-  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
+export function assertEnvMatch(store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv {
+  return assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);
+}
+
+export function detectStoreIsolation(dbPath: string): IsolationLevel {
+  return detectIsolationLevelAdapter(dbPath);
 }
 
 export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
```

#### 5. `packages/engine/src/index.ts`
```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -46,6 +46,7 @@
   assertEnvMatch,
   commitCutoverAtomic,
   compressBundleCells,
+  detectStoreIsolation,
   hydrateBundleArtifacts,
   initRuntimeMeta,
   openEngineStore,
```

#### 6. `packages/engine/src/worker.core.ts`
```diff
--- a/packages/engine/src/worker.core.ts
+++ b/packages/engine/src/worker.core.ts
@@ -1,7 +1,9 @@
-import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope } from "@capcli/protocol";
+import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope, createCapcliError } from "@capcli/protocol";
 
-export function validateWorkerEgressCore(_bytesLength: number, _ceilingBytes: number): void {
-  throw new UnimplementedError("worker.validateEgress");
+export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
+  if (bytesLength > ceilingBytes) {
+    throw createCapcliError("E_EGRESS_OVERFLOW", `worker payload ${bytesLength} bytes exceeds ${ceilingBytes}`, "cell", bytesLength, ceilingBytes);
+  }
 }
 
 export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
```

#### 7. `packages/engine/src/worker.wire.ts`
```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -6,12 +6,13 @@
   type UpcastOutputEnvelope,
 } from "@capcli/protocol";
 import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
+import { utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { assertNoVaultLeakCore } from "./privacy.core";
 import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
 import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";
 
 function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
   const encoded = canonicalizeEnvelope(input);
-  validateWorkerEgressCore(encoded.length, maxEgressBytes);
+  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), maxEgressBytes);
   assertNoVaultLeakCore(encoded, vaultLiterals);
   return encoded;
 }
@@ -47,6 +48,7 @@
   timeoutMs: number,
 ): Promise<UpcastOutputEnvelope> {
   const encoded = canonicalizeEnvelope(input);
+  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
   const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
   return decodeUpcastOutputCore(parseJcs(rawOut));
 }
```

#### 8. `packages/engine/src/sqlite-ops.adapter.ts`
```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -48,6 +48,10 @@
   throw new UnimplementedError("sqlite.preDebitPermitBudget");
 }
 
+export function refundPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
+  throw new UnimplementedError("sqlite.refundPermitBudget");
+}
+
 export function stageIoProbeOutboxAdapter(_store: EngineStoreHandle, _signal: SignalRow): DispatchCycleResult {
   throw new UnimplementedError("sqlite.stageIoProbeOutbox");
 }
```

#### 9. `packages/engine/src/dispatch.wire.ts`
```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -42,6 +42,7 @@
   preDebitPermitBudgetAdapter,
   readAdmissionContextAdapter,
   readSignalTurnContextAdapter,
   readWaitSignalStatusAdapter,
   reclaimExpiredLeasesAdapter,
   recordSignalFaultAdapter,
+  refundPermitBudgetAdapter,
   replayDlqSignalAdapter,
   stageIoProbeOutboxAdapter,
 } from "./sqlite-ops.adapter";
@@ -61,11 +62,12 @@
   assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
   const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
   if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
-  if (!canSatisfyTaintCore(input.taint, input.requireClean ?? false)) {
+  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.permitId, input.corrId, input.precondition);
+  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && input.target.startsWith("io."));
+  if (!canSatisfyTaintCore(input.taint, requireClean)) {
     throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
   }
-  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.permitId, input.corrId, input.precondition);
   narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
   if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(input.target))) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${input.target}`, "caller");
@@ -94,7 +96,7 @@
   return out;
 }
 
-function prepareTurnExecution(store: EngineStoreHandle, sig: SignalRow, turnStart: number, limits: SystemLimits): PreparedTurn {
+function prepareTurnExecution(store: EngineStoreHandle, sig: SignalRow, turnStart: number, limits: SystemLimits, onDebit: () => void): PreparedTurn {
   const turnCtx = readSignalTurnContextAdapter(store, sig);
   assertPreTurnPermitCore(turnCtx, sig, turnStart);
   assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
@@ -102,6 +104,7 @@
   if (!sig.target.startsWith("io.")) {
     evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
+  onDebit();
   if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
   const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
   const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs));
@@ -122,12 +125,14 @@
   return committed;
 }
 
-function recordTurnFailure(store: EngineStoreHandle, signalId: string, err: unknown): DispatchCycleResult {
+function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, debited: boolean, err: unknown): DispatchCycleResult {
   if (err instanceof CapcliDomainError) {
-    if (err.diagnostic.culprit === "engine") throw err;
-    return recordSignalFaultAdapter(store, signalId, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
+    if (err.diagnostic.culprit === "engine" && debited) {
+      refundPermitBudgetAdapter(store, sig.permit_id, 1);
+    }
+    return recordSignalFaultAdapter(store, sig.id, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
   }
-  return recordSignalFaultAdapter(store, signalId, "E_WORKER_CRASH", "cell", err instanceof Error ? err.message : String(err));
+  return recordSignalFaultAdapter(store, sig.id, "E_WORKER_CRASH", "cell", err instanceof Error ? err.message : String(err));
 }
 
 async function executeSingleTurn(
@@ -137,13 +142,14 @@
   turnStart: number,
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
+  let debited = false;
   try {
-    const prep = prepareTurnExecution(store, sig, turnStart, limits);
+    const prep = prepareTurnExecution(store, sig, turnStart, limits, () => { debited = true; });
     if (prep.kind === "staged") return prep.result;
     const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
     return finalizeTurnExecution(store, sig, prep.turnCtx, output, prep.vaultLiterals);
   } catch (err) {
-    return recordTurnFailure(store, sig.id, err);
+    return recordTurnFailure(store, sig, debited, err);
   }
 }
 
@@ -174,8 +180,9 @@
   let committed = 0;
   let failed = 0;
   for (const sig of claimed) {
+    let debited = false;
     try {
-      const prep = prepareTurnExecution(store, sig, tickNow, limits);
+      const prep = prepareTurnExecution(store, sig, tickNow, limits, () => { debited = true; });
       const cycle =
         prep.kind === "staged"
           ? prep.result
@@ -188,7 +195,7 @@
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
-      const fault = recordTurnFailure(store, sig.id, err);
+      const fault = recordTurnFailure(store, sig, debited, err);
       committed += fault.committed;
       failed += fault.failed;
     }
```

#### 10. `packages/engine/src/permit.core.ts`
```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,4 +1,4 @@
-import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError } from "@capcli/protocol";
+import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import type { PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
@@ -13,10 +13,18 @@
   throw new UnimplementedError("permit.canSatisfyTaint");
 }
 
-export function validateWebhookScopeCore(_resolvedScope: string): string {
-  throw new UnimplementedError("permit.validateWebhookScope");
+export function validateWebhookScopeCore(resolvedScope: string): string {
+  if (resolvedScope.length === 0 || resolvedScope === "*") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook scope_key cannot be empty or wildcard", "caller");
+  }
+  return resolvedScope;
 }
 
 export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
   throw new UnimplementedError("permit.assertActive");
 }
+
+export function assertWebhookPermitActiveCore(row: PermitRow | null, nowMs: number): PermitRow {
+  if (row === null) throw createCapcliError("E_PERMIT_INVALID", "missing webhook permit", "caller");
+  if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "webhook permit revoked", "caller");
+  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError("E_PERMIT_INVALID", "webhook permit expired", "caller");
+  if (row.paused_until !== null && row.paused_until > nowMs) throw createCapcliError("E_THRASH_COOLDOWN", "webhook permit paused", "caller");
+  if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "webhook permit budget exhausted", "caller");
+  return row;
+}
```

#### 11. `packages/engine/src/webhook.wire.ts`
```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -10,7 +10,7 @@
 import { admitSignal } from "./dispatch.wire";
 import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
-import { validateWebhookScopeCore } from "./permit.core";
+import { assertWebhookPermitActiveCore, validateWebhookScopeCore } from "./permit.core";
 import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
 import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
 import {
@@ -24,7 +24,7 @@
 function mapWebhookErrorStatus(err: unknown): 400 | 401 | 429 {
   if (!(err instanceof CapcliDomainError)) return 400;
   if (err.diagnostic.code === "E_PERMIT_INVALID" || err.diagnostic.code === "E_PERMIT_REVOKED") return 401;
-  if (err.diagnostic.code === "E_QUEUE_FULL") return 429;
+  if (err.diagnostic.code === "E_QUEUE_FULL" || err.diagnostic.code === "E_THRASH_COOLDOWN" || err.diagnostic.code === "E_BUDGET_EXHAUSTED") return 429;
   return 400;
 }
 
@@ -39,9 +39,8 @@
 ): WebhookIngressResult {
   if (resource.webhook === undefined) return { httpStatus: 400 };
   if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
-  const permit = readWebhookPermitAdapter(store, resource.id);
-  if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
   try {
+    const permit = assertWebhookPermitActiveCore(readWebhookPermitAdapter(store, resource.id), input.nowMs);
     const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
     assertWebhookSignatureCore(
       resource.webhook.scheme,
@@ -58,7 +57,7 @@
       schema: targetSchema,
       permitId: permit.id,
       signalId: newEngineUuidAdapter(),
-      taint: permit.taint,
+      taint: "untrusted",
       requireClean,
       scopeKey: validateWebhookScopeCore(extracted.scopeKey),
     });
```

#### 12. `packages/engine/src/io.wire.ts`
```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -34,17 +34,20 @@
   markIoOutboxResultAdapter,
   readIoOutboxItemAdapter,
   reconcileAmbiguousIoAdapter,
 } from "./sqlite-ops.adapter";
+import { revokePermitAdapter } from "./sqlite-store.adapter";
 import { readInstanceConfig } from "./store.wire";
 
 function checkUpstreamEchoLeak(
   store: EngineStoreHandle,
   outboxId: string,
+  permitId: string,
   body: string,
   secretValues: readonly string[],
 ): IoExecutionResult | null {
   try {
     assertNoVaultLeakCore(body, secretValues);
     return null;
   } catch {
+    revokePermitAdapter(store, permitId);
     const poisoned: IoExecutionResult = {
       status: "failed",
       error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
@@ -76,6 +79,7 @@
   spec: ResourceSpec,
   opSpec: ResourceOpSpec,
   row: IoOutboxQuotaRecord["row"],
+  permitId: string,
   minCount: number,
   monthCount: number,
   nowMs: number,
@@ -94,7 +98,7 @@
       : mirror?.lease;
   const reqBody = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : row.req_json;
   const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, reqBody);
-  const leaked = checkUpstreamEchoLeak(store, outboxId, response.body, secretValues);
+  const leaked = checkUpstreamEchoLeak(store, outboxId, permitId, response.body, secretValues);
   if (leaked !== null) return { result: leaked, mirror: nextLease };
   const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
   const parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
@@ -124,7 +128,7 @@
     }
     return Promise.resolve({ result: runIoSimulation(store, record.row.id, opSpec, simMode), mirror: mirror?.lease });
   }
-  return executeIoRealCall(store, record.row.id, binding, spec, opSpec, record.row, record.minCount, record.monthCount, nowMs, mirror);
+  return executeIoRealCall(store, record.row.id, binding, spec, opSpec, record.row, record.permitId, record.minCount, record.monthCount, nowMs, mirror);
 }
```

Ready for **Part 3/4** (`@capcli/governance`) on your go.


### Part 3/4 — `@capcli/governance` Canonical Env Pinning, Staging Path Hygiene & Atomic Cutover Alignment

#### 1. `packages/protocol/src/protocol.types.ts`
```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -63,7 +63,7 @@
   readonly rootId: string;
   readonly proposedBy: string;
   readonly intent?: string | undefined;
-  readonly baseBundleSha?: string | undefined;
+  readonly baseBundleSha?: string | null | undefined;
   readonly stageOnly?: boolean | undefined;
   readonly approvePendingId?: string | undefined;
   readonly bundlesDir: string;
```

#### 2. `packages/governance/src/diff.core.ts`
```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -1,11 +1,13 @@
 import {
   type ApplyResult,
   type ChangeClass,
   type Diagnostic,
+  FROZEN_LIMITS,
   type Principal,
   type RegistryJson,
   type RiskCard,
   type RuntimeEnv,
   UnimplementedError,
+  createCapcliError,
 } from "@capcli/protocol";
 
 export function checkGoldenDiffCore(_prevRegistry: RegistryJson | null, _nextRegistry: RegistryJson): readonly Diagnostic[] {
@@ -20,12 +22,22 @@
   throw new UnimplementedError("apply.computeChangedCellIds");
 }
 
-export function assertBaseBundleCasCore(_actualBaseSha: string | null, _expectedBaseSha: string | undefined): void {
-  throw new UnimplementedError("apply.assertBaseBundleCas");
+export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBaseSha: string | null | undefined): void {
+  if (expectedBaseSha !== undefined && actualBaseSha !== expectedBaseSha) {
+    throw createCapcliError(
+      "E_CAS_DRIFT",
+      `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expectedBaseSha ?? "none"}`,
+      "caller",
+    );
+  }
 }
 
-export function evaluateApplyGateMatrixCore(_changeClass: ChangeClass, _env: RuntimeEnv, _principal: Principal): "auto" | "confirm" {
-  throw new UnimplementedError("apply.gateMatrix");
+export function evaluateApplyGateMatrixCore(changeClass: ChangeClass, env: RuntimeEnv, principal: Principal): "auto" | "confirm" {
+  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
+  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
+  if (changeClass === "loosening") return env === "dev" && principal === "human" ? "auto" : "confirm";
+  if (env === "dev" && principal === "human") return "auto";
+  return "confirm";
 }
 
 export function buildSemanticRiskCardCore(
@@ -47,6 +59,10 @@
   throw new UnimplementedError("apply.buildDecision");
 }
 
-export function assertApplyIntentCore(_principal: Principal, _intent: string | undefined): void {
-  throw new UnimplementedError("apply.assertIntent");
+export function assertApplyIntentCore(principal: Principal, intent: string | undefined): void {
+  if (principal !== "agent") return;
+  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `agent apply requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
+  }
 }
```

#### 3. `packages/governance/src/apply.wire.ts`
```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -1,8 +1,9 @@
 import {
+  assertEnvMatch,
   commitCutoverAtomic,
   compressBundleCells,
   createBackupSnapshot,
-  readAppliedBundle,
+  readActiveBundle,
   reconcileCellIndexes,
   resolveVaultSecrets,
 } from "@capcli/engine";
@@ -16,6 +17,7 @@
   type Principal,
   type RegistryJson,
   type RiskCard,
+  type RuntimeEnv,
   type StagedBundleArtifact,
   type SystemLimits,
   createCapcliError,
@@ -52,6 +54,7 @@
 function stagePendingApply(
   store: EngineStoreHandle,
   bundle: StagedBundleArtifact,
+  env: RuntimeEnv,
   options: ApplyOptions,
   changeClass: ChangeClass,
   riskCard: RiskCard,
@@ -65,7 +68,7 @@
       root_id: options.rootId,
       bundle_sha256: bundle.bundle_sha256,
       base_bundle_sha: options.baseBundleSha ?? null,
-      env: options.env,
+      env,
       change_class: changeClass,
       proposed_by: options.proposedBy,
       created_at: createdAt,
@@ -88,16 +91,20 @@
   options: ApplyOptions,
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
 ): Promise<ApplyResult> {
+  const env = assertEnvMatch(store, options.env);
   assertApplyIntentCore(options.principal, options.intent);
   assertBaseBundleCasCore(prevRegistry?.bundle_sha256 ?? null, options.baseBundleSha);
   const changeClass = classifyBundleDiffCore(prevRegistry, bundle.registry);
-  const gate = evaluateApplyGateMatrixCore(changeClass, options.env, options.principal);
+  const gate = evaluateApplyGateMatrixCore(changeClass, env, options.principal);
   const affectedCells = countAffectedCellsAdapter(store, computeChangedCellIdsCore(prevRegistry, bundle.registry));
   const riskCard = buildSemanticRiskCardCore(prevRegistry, bundle.registry, affectedCells);
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
-    return stagePendingApply(store, bundle, options, changeClass, riskCard, limits.max_pending_applies);
+    return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies);
   }
   resolveVaultSecrets(bundle.vault_refs);
+  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
+    reconcileCellIndexes(store, cellId, cellEntry.indexes);
+  }
   const snap = createBackupSnapshot(store, options.snapshotDir);
   const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
   commitCutoverAtomic(store, {
@@ -111,9 +118,6 @@
     signalUpgrades,
     writeSeqDelta: 1,
   });
-  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
-    reconcileCellIndexes(store, cellId, cellEntry.indexes);
-  }
   materializeBundleDirAdapter(options.bundlesDir, bundle);
   promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
   if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
@@ -132,7 +136,8 @@
   if (principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "pending apply resolution requires human principal");
   const existing = listPendingAppliesAdapter(store, "pending").find((item) => item.id === pendingId);
   if (existing === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply ${pendingId} not found`);
-  const prevBundle = existing.base_bundle_sha !== null ? readAppliedBundle(store, existing.base_bundle_sha) : null;
+  assertEnvMatch(store, existing.env);
+  const { bundle: prevBundle } = readActiveBundle(store);
   const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
   const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
   if (action === "reject") {
@@ -151,7 +156,7 @@
       env: existing.env,
       principal,
       rootId: existing.root_id,
       proposedBy: existing.proposed_by,
-      baseBundleSha: existing.base_bundle_sha ?? undefined,
+      baseBundleSha: existing.base_bundle_sha,
       approvePendingId: existing.id,
       bundlesDir,
       snapshotDir,
```

#### 4. `packages/governance/src/contracts.core.ts`
```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -7,10 +7,20 @@
   type StagedBundleArtifact,
   UnimplementedError,
   type VaultRef,
+  createCapcliError,
 } from "@capcli/protocol";
 
-export function normalizeArchivePathsCore(_archive: SourceArchive): SourceArchive {
-  throw new UnimplementedError("governance.normalizeArchivePaths");
+export function normalizeArchivePathsCore(archive: SourceArchive): SourceArchive {
+  const entries = archive.entries.map((entry) => {
+    if (entry.path.includes("\0") || entry.path.includes("\\") || entry.path.startsWith("/")) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe archive path ${entry.path}`, "caller");
+    }
+    const clean = entry.path.replace(/^\.\//, "");
+    const segments = clean.split("/");
+    if (clean.length === 0 || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid archive path ${entry.path}`, "caller");
+    }
+    return { path: clean, bytes: entry.bytes };
+  });
+  return { entries: [...entries].sort((a, b) => a.path.localeCompare(b.path)), sliceCell: archive.sliceCell };
 }
```

#### 5. `packages/governance/src/verify-run.wire.ts`
```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -85,10 +85,10 @@
     };
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
     if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
+    if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
     if (options.contractsOnly) {
-      if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, staged.contracts_dts);
       return assembleVerifyReportCore(staged, [mergedCompileStage], inferred);
     }
     if (options.fast) return assembleVerifyReportCore(staged, [mergedCompileStage, viewProofStage], inferred);
```

Ready for **Part 4/4** (`@capcli/cli` auth gates, `@dyffr` OCC/ViewSig/params/`@fence-cols`/`--pick`, self-steering `stdout`, daemon-offline parity, RPC `workspaceDir`) on your go.




### Part 4/4 — `@capcli/cli` Auth Gates, `@dyffr` OCC/ViewSig Alignment, Self-Steering `stdout`, Isolation & RPC `workspaceDir`

#### 1. `packages/cli/src/dyffr.core.ts`
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -54,23 +54,37 @@
   hint: message,
 });
 
+const formatErrLine = (
+  code: string,
+  remedy: string,
+  span?: { readonly file: string; readonly line: number; readonly col: number },
+  nextCmd?: string,
+): string => {
+  const path = span !== undefined ? ` path="${span.file}:${span.line}:${span.col}"` : "";
+  const fullRemedy = nextCmd !== undefined && nextCmd.length > 0 ? `${remedy} (${nextCmd})` : remedy;
+  return `! err=${code}${path} remedy=${JSON.stringify(fullRemedy)}`;
+};
+
+const failFrame = (text: string, err: TransportErrorPayload) => ({
+  kind: "snapshot" as const,
+  token: null,
+  text,
+  json: JSON.stringify(err),
+});
+
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
-  if (failure.kind === "viewsig")
-    return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: buildErr(failure.code, failure.message, traceId, true) };
-  if (failure.kind === "other")
-    return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: buildErr("E_IO_UPSTREAM", failure.message, traceId, false) };
+  if (failure.kind === "viewsig") {
+    const error = buildErr(failure.code, failure.message, traceId, true);
+    return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(formatErrLine(failure.code, failure.message), error) };
+  }
+  if (failure.kind === "other") {
+    const error = buildErr("E_IO_UPSTREAM", failure.message, traceId, false);
+    return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error, frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error) };
+  }
   const err = buildErr(failure.diagnostic.code, failure.diagnostic.remedy, traceId, false);
-  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err };
+  const frame = failFrame(formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command), err);
+  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err, frame };
   if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
     return {
       outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR",
       exitCode: EXIT_CODES.GATE_OR_LEAK,
       error: err,
+      frame,
     };
   if (failure.exitCode === EXIT_CODES.PARKED) {
     const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "NEEDS_INPUT";
-    return { outcome, exitCode: EXIT_CODES.PARKED, error: err };
+    return { outcome, exitCode: EXIT_CODES.PARKED, error: err, frame };
   }
-  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err };
+  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err, frame };
 }
```

#### 2. `packages/cli/src/sync-cache.core.ts`
```diff
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -63,3 +63,13 @@
 export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
   return { view: viewId, scope_key: scopeKey, params };
 }
+
+export function mergeFenceFieldsCore(fields: readonly string[] | undefined, fenceCols: readonly string[]): readonly string[] | undefined {
+  if (fields === undefined || fenceCols.length === 0) return fields;
+  const merged = new Set(fields);
+  for (const col of fenceCols) merged.add(col);
+  return [...merged];
+}
+
+export function buildWriteScopeFiltersCore(scopeKey: string, targetKey: string): Readonly<Record<string, string>> {
+  return targetKey.length > 0 ? { scope_key: scopeKey, target_key: targetKey } : { scope_key: scopeKey };
+}
```

#### 3. `packages/cli/src/sync-cache.wire.ts`
```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -35,6 +35,8 @@
   buildMasterHmacInputCore,
   buildQueryFiltersCore,
   buildSyncCacheDdlCore,
+  buildWriteScopeFiltersCore,
   compileEntityPolicyConfigCore,
+  mergeFenceFieldsCore,
 } from "./sync-cache.core";
 import { executeWorkspaceView } from "./views.wire";
 
@@ -112,26 +114,28 @@
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
   const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
+  const viewOpts: SyncViewOptions = { ...input.view, fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols) };
   const snapshot = executeWorkspaceView(
     input.store,
     input.stateDir,
     input.viewId,
     input.scopeKey,
     input.params,
     entry,
-    input.view.after,
+    viewOpts.after,
     input.activeBundleSha.length > 0 ? input.activeBundleSha : null,
   );
   const currState = meta.codec.hashState(1, snapshot.items);
   const cas = String(snapshot.readEpoch);
   const registry = createFieldsRegistry();
   const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
   await checkSinceScope(since, meta.scope, input.principal);
-  const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
+  const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts);
   if (unchanged !== null)
     return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
   const frame = meta.codec.frame({
     scope: meta.scope,
     prev: buildPrevInput(since, prevUsable, prevRecord, registry),
     curr: { state: currState, cas, entities: snapshot.items },
-    view: input.view,
+    view: viewOpts,
     forceSnapshot: !haveVerified,
     hasAttestation: haveVerified,
   });
@@ -149,7 +153,7 @@
   return { frame, baselinesPut: [record], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
 }
 
-export function checkEmitIfState(
+export async function checkEmitIfState(
   ifStateToken: string,
   viewId: string,
   entry: RegistryViewEntry,
@@ -159,15 +163,18 @@
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
-): number {
+): Promise<void> {
   const meta = buildSyncScopeMeta(entry, viewId, principal, scopeKey, {}, crypto);
   const tok = parseToken(ifStateToken);
-  if (tok.scope !== null && tok.scope !== meta.scope)
-    throw viewSigFailure("SCOPE_MISMATCH", `scope ${tok.scope} does not match expected scope`);
+  await assertScopeCompatible({
+    tokenScope: tok.scope,
+    defaultReadScope: meta.scope,
+    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
+    expectedAuthzIdentity: principal,
+  });
   if (tok.cas !== currentCas)
     throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
   assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields });
-  return Number(tok.cas);
 }
 function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
   return new ViewSigError(code, message, { details: { expected, actual } });
```

#### 4. `packages/cli/src/dyffr-sync.wire.ts`
```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -57,21 +57,21 @@
     syncDb.close();
   }
 }
-export function checkEmitPreFlight(
+export async function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   principal: string,
   scopeKey: string,
-): { readonly scopeKey: string; readonly expectedEpoch: number } {
+): Promise<{ readonly scopeKey: string }> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
   const targetKey = extractFenceTargetKeyCore(target);
   const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
-  const expectedEpoch = checkEmitIfState(
+  await checkEmitIfState(
     input.sync.ifState ?? "",
     metaView.viewId,
     viewEntry,
     principal,
     scopeKey,
     crypto,
     targetKey,
     metaView.requiredFields,
     String(meta.write_seq),
   );
-  return { scopeKey, expectedEpoch };
+  return { scopeKey };
 }
```

#### 5. `packages/cli/src/format.core.ts`
```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -10,8 +10,13 @@
   if (pickPath === undefined || pickPath.length === 0) return data;
   let cur: JcsValue = data;
   for (const seg of pickPath.split(".")) {
-    if (!isJcsObject(cur)) return null;
-    cur = cur[seg] ?? null;
+    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
+      cur = cur[Number(seg)] ?? null;
+    } else if (isJcsObject(cur)) {
+      cur = cur[seg] ?? null;
+    } else {
+      return null;
+    }
   }
   return cur;
 }
```

#### 6. `packages/cli/src/actions.wire.ts`
```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -1,4 +1,5 @@
-import { admitSignal, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
+import { admitSignal, assertEnvMatch, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
 import { parseRegistryJson } from "@capcli/governance";
 import {
+  type AuthenticatedPermit,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type RegistryJson,
+  type RuntimeEnv,
   type SchemaNode,
   createCapcliError,
 } from "@capcli/protocol";
@@ -32,7 +34,9 @@
   return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
 }
 
-async function runReplayDlq(store: EngineStoreHandle, opts: VerbCommandOptions): Promise<VerbResult> {
+async function runReplayDlq(store: EngineStoreHandle, auth: AuthenticatedPermit, env: RuntimeEnv, opts: VerbCommandOptions): Promise<VerbResult> {
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
+  assertAgentIntent(auth, "dlq", env, opts);
   if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
   const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
   const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun));
@@ -44,9 +48,9 @@
   };
 }
 
-function assertAgentIntent(auth: { readonly principal: string }, target: string, opts: VerbCommandOptions): void {
+function assertAgentIntent(auth: { readonly principal: string }, target: string, env: RuntimeEnv, opts: VerbCommandOptions): void {
   if (auth.principal !== "agent") return;
-  if (opts.env !== "prod" && !target.startsWith("io.")) return;
+  if (env !== "prod" && !target.startsWith("io.")) return;
   if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/io emit requires --intent <= 120 chars");
   }
@@ -55,10 +59,11 @@
 function resolveActiveEmitTargetSpec(
   store: EngineStoreHandle,
   target: string,
+  env: RuntimeEnv,
   opts: VerbCommandOptions,
 ): { readonly schema: SchemaNode; readonly requireClean: boolean } {
   const { bundle: activeBundle } = readActiveBundle(store);
   if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, opts.env ?? "dev", opts.confirm === true);
+  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, env, opts.confirm === true);
 }
 
 export async function runEmitVerb(
@@ -68,10 +73,14 @@
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
-  if (opts.replayDlq !== undefined) return runReplayDlq(store, opts);
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const env = assertEnvMatch(store, opts.env);
+  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, env, opts);
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", "daemon offline; start capcli up before emit --wait", "caller", undefined, undefined, "capcli up");
+  }
   const effectiveTarget = target.length > 0 ? target : (opts.target ?? "");
-  const auth = resolveRequestPermit(store, ctx, opts);
-  assertAgentIntent(auth, effectiveTarget, opts);
+  assertAgentIntent(auth, effectiveTarget, env, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
@@ -85,7 +94,7 @@
     ),
   );
   const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
-  const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, opts);
+  const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, env, opts);
   const emitted = admitSignal(store, {
     target: effectiveTarget,
     payload,
```

#### 7. `packages/cli/src/permit-data.wire.ts`
```diff
--- a/packages/cli/src/permit-data.wire.ts
+++ b/packages/cli/src/permit-data.wire.ts
@@ -71,9 +71,10 @@
   opts: VerbCommandOptions,
 ): VerbResult {
   const auth = resolveRequestPermit(store, ctx, opts);
+  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
   if (sub === "list") return runPermitListVerb(store, opts);
   if (sub === "inspect") return runPermitInspectVerb(store, target);
-  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "permit mutation requires human principal");
   if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
   if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
   if (sub === "secret-reload") return runPermitSecretReloadVerb(store, target);
@@ -131,9 +132,10 @@
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
 }
 
-function runDataBlobGetVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
+function runDataBlobGetVerb(store: EngineStoreHandle, ctx: SurfaceContext, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
   if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
-  const blob = getBlob(store, scopeKey, target, true);
+  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
+  const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
   if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
   writeBinaryFileAdapter(opts.out, blob.bytes);
   return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
@@ -156,10 +158,10 @@
 ): VerbResult {
   const auth = resolveRequestPermit(store, ctx, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
-  if (sub === "backup") return runDataBackupVerb(store, target);
   if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
-  if (sub === "blob-get") return runDataBlobGetVerb(store, scopeKey, target, opts);
+  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
+  if (sub === "backup") {
+    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
+    return runDataBackupVerb(store, target);
+  }
   if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
   if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
```

#### 8. `packages/cli/src/views.wire.ts`
```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,4 +1,4 @@
-import { authenticatePermit, buildViewDefinition, executeViewQuery, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { authenticatePermit, buildViewDefinition, detectStoreIsolation, executeViewQuery, narrowScopeKey, readActiveBundle } from "@capcli/engine";
 import { listPendingApplies } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
@@ -89,7 +89,7 @@
     principal: auth.principal,
     taint: auth.taint,
     scope_key: scopeKey,
-    isolation: "cooperative",
+    isolation: detectStoreIsolation(store.dbPath),
     turn_budget: auth.turn_budget,
     tightest_constraint: `turn_budget: ${auth.turn_budget}`,
     can_invoke_now: blockingReasons.length === 0,
@@ -103,5 +103,5 @@
     ...(telemetry.lastTrace !== null ? { receipt: telemetry.lastTrace } : {}),
   };
   assertTokenCageCore("status", utf8ByteLenCore(JSON.stringify(view)));
-  return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
+  return { verb: "status", stateModified: false, data: view, nextCommand: ctx.endpoint === undefined ? "capcli up" : "capcli query overview" };
 }
```

#### 9. `packages/cli/src/surface-verify.wire.ts`
```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,4 +1,4 @@
-import { readActiveBundle } from "@capcli/engine";
+import { authorizeRight, readActiveBundle } from "@capcli/engine";
 import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply, verifySystemArchive } from "@capcli/governance";
 import {
   BANNED_FLAGS,
@@ -47,6 +47,10 @@
   opts: VerbCommandOptions,
   remoteArchive?: SourceArchive,
 ): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  if (!authorizeRight(auth.rights, "verify")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right verify");
+  }
   const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
   const report = await verifySystemArchive(store, archive, {
     fast: opts.fast,
@@ -112,6 +116,9 @@
   target = "",
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
+  if (!authorizeRight(auth.rights, "apply")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right apply");
+  }
   const bundlesDir = `${ctx.stateDir}/public/bundles`;
   const snapshotDir = `${ctx.stateDir}/private/snapshots`;
   const pending = await resolvePendingApplyVerb(store, opts, auth.principal, bundlesDir, snapshotDir);
@@ -122,10 +129,11 @@
   const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
   const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
   const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
-    env: opts.env ?? "dev",
+    env: opts.env,
     principal: auth.principal,
     rootId: auth.root_id,
     proposedBy: auth.id,
     intent: opts.intent,
+    baseBundleSha: prevRegistry?.bundle_sha256 ?? null,
     stageOnly: opts.stageOnly,
     bundlesDir,
```

#### 10. `packages/cli/src/dyffr.wire.ts`
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -73,8 +73,7 @@
   const authRef: { permitId?: string | undefined } = {};
   try {
     const { result, opts, effectiveTty } = await runCommand(deps, input, authRef, remoteArchive);
-    const pickSource =
-      result.entities !== undefined && result.entities.length > 0 && isJcsObject(result.entities[0]) ? result.entities[0] : result.data;
+    const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
     const picked =
       opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
     const rendered = renderTransportOutput(picked, opts, input, effectiveTty, deps.remoteMode === true);
@@ -165,7 +164,7 @@
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   parsed: ParsedCommand,
 ): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
-  if (parsed.options.env !== undefined) assertEnvMatch(deps.store, parsed.options.env);
+  assertEnvMatch(deps.store, parsed.options.env);
   const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
   const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
@@ -201,17 +200,11 @@
   auth: AuthenticatedPermit,
 ): Promise<VerbResult> {
   const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
-  const preFlight =
-    parsed.verb === "emit" && input.sync.ifState !== undefined ? checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
-  const effectiveParsed =
-    preFlight === undefined
-      ? parsed
-      : {
-          ...parsed,
-          options: {
-            ...parsed.options,
-            scopeKey: preFlight.scopeKey,
-            expectedEpoch: parsed.options.expectedEpoch ?? preFlight.expectedEpoch,
-          },
-        };
+  const preFlight =
+    parsed.verb === "emit" && input.sync.ifState !== undefined ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
+  const effectiveParsed =
+    preFlight === undefined
+      ? parsed
+      : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
   return dispatchControlVerb(deps.store, ctx, effectiveParsed);
 }
```

#### 11. `packages/cli/src/rpc.wire.ts`
```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -106,13 +106,13 @@
   };
 }
 
-export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined): TransportApp {
+export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
   return {
     name: "capcli",
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
-      const line = await buildTransportRpcLine(endpoint, permitToken, input);
+      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
       return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
     },
   };
@@ -129,16 +129,17 @@
   value: JcsValue,
   endpoint: string,
   permitToken: string | undefined,
+  workspaceDir: string,
   scopeKey: string,
 ): Promise<JcsValue> {
   if (typeof value === "string" && value.startsWith("@blob:")) {
-    const bytes = readWorktreeBlobSafeAdapter(value.slice(6), ".");
+    const bytes = readWorktreeBlobSafeAdapter(value.slice(6), workspaceDir);
     const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
     const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
     return `blob://${sha}`;
   }
-  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveClientBlobsValue(v, endpoint, permitToken, scopeKey)));
+  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)));
   if (isJcsObject(value)) {
     const entries = await Promise.all(
-      Object.entries(value).map(async ([k, v]) => [k, await resolveClientBlobsValue(v, endpoint, permitToken, scopeKey)] as const),
+      Object.entries(value).map(async ([k, v]) => [k, await resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)] as const),
     );
     return Object.fromEntries(entries);
   }
@@ -156,19 +157,20 @@
 async function resolveTransportArgs(
   endpoint: string,
   permitToken: string | undefined,
+  workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<Record<string, JcsValue>> {
   if (input.command !== "emit" || typeof input.args["payload"] !== "string") return stripUndefinedArgs(input.args);
-  const parsed = resolveClientPayloadInput(input.args["payload"], ".");
+  const parsed = resolveClientPayloadInput(input.args["payload"], workspaceDir);
   const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
-  const blobbed = await resolveClientBlobsValue(parsed, endpoint, permitToken, scopeKey);
+  const blobbed = await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey);
   return { ...stripUndefinedArgs(input.args), payload: canonicalizeJcs(blobbed) };
 }
 
-async function buildTransportRpcLine(endpoint: string, permitToken: string | undefined, input: TransportInvocationInput): Promise<string> {
+async function buildTransportRpcLine(endpoint: string, permitToken: string | undefined, workspaceDir: string, input: TransportInvocationInput): Promise<string> {
   if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
   const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
-  const archive = input.command === "verify" ? collectWorktreeArchive(".", sliceVal) : undefined;
+  const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
   const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
-  const args = await resolveTransportArgs(endpoint, permitToken, input);
+  const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
   const wireLine = JSON.parse(
```

#### 12. `packages/cli/src/daemon.wire.ts`
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -1,4 +1,5 @@
 import {
+  assertEnvMatch,
   claimMirrorOnBoot,
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
@@ -80,6 +81,7 @@
 ): Promise<DaemonHandle> {
   if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
   if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
+  assertEnvMatch(store, opts.env);
   const bundlesDir = `${opts.stateDir}/public/bundles`;
   const dbPath = store.dbPath;
   let mirrorLease: MirrorLease | undefined;
@@ -198,17 +200,19 @@
 
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
+  const env = assertEnvMatch(store, opts.env);
+  const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
+  const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
   const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
   try {
     const d = await runUpDaemon(
       store,
       {
-        env: opts.env ?? "dev",
+        env,
         stateDir: ctx.stateDir,
         mirrorUri: opts.mirror,
         webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
         rpcAddr: opts.rpcAddr,
         recovery: opts.recovery,
       },
       (input, archive, activeStore) =>
-        invokeCapcliTransport(buildTransportDeps(activeStore ?? store, ctx, {}, false, true), input, archive),
+        invokeCapcliTransport(buildTransportDeps(activeStore ?? store, daemonCtx, {}, false, true), input, archive),
       async (verb, payload, _token, activeStore) => {
```

#### 13. `packages/cli/src/verbs.wire.ts`
```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -73,10 +73,11 @@
   const store = openEngineStore(ctx.storePath);
   let storeOpen = true;
   try {
-    if (opts.env !== undefined) assertEnvMatch(store, opts.env);
-    if (parsed.verb === "data" && parsed.positional[0] === "restore") {
+    const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
+    if (!isRestore) assertEnvMatch(store, opts.env);
+    if (isRestore) {
       storeOpen = false;
       store.close();
     }
     return await dispatchControlVerb(store, { ...ctx, permitToken }, parsed);
```

#### 14. `packages/cli/src/channel.wire.ts`
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,5 +1,5 @@
-import { openEngineStore } from "@capcli/engine";
-import { EXIT_CODES, type ExitCode, LIFECYCLE_VERBS } from "@capcli/protocol";
+import { detectStoreIsolation, openEngineStore } from "@capcli/engine";
+import { EXIT_CODES, type ExitCode, LIFECYCLE_VERBS, createCapcliError } from "@capcli/protocol";
 import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
 import { runUpCommand } from "./daemon.wire";
@@ -68,7 +68,7 @@
       return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
     }
     if (endpoint !== undefined) {
-      const remoteApp = createRemoteTransportApp(endpoint, permitToken);
+      const remoteApp = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
       return await serveDyffrCliAdapter(remoteApp, {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
@@ -76,6 +76,9 @@
         headers: shell.headers,
       });
     }
+    if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
+      throw createCapcliError("E_NEEDS_INPUT", "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up", "caller", undefined, undefined, "capcli up");
+    }
     const store = openEngineStore(ctx.storePath);
     try {
       const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, shell.headers, effectiveTty);
@@ -101,7 +104,7 @@
 
 async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined): Promise<ExitCode> {
   if (endpoint !== undefined) {
-    await runCapcliMcpServer(createRemoteTransportApp(endpoint, permitToken), { transport: "stdio" });
+    await runCapcliMcpServer(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), { transport: "stdio" });
     return EXIT_CODES.OK;
   }
   const store = openEngineStore(ctx.storePath);
@@ -115,6 +118,7 @@
 
 function handleCliFailure(failure: CaughtFailure): ExitCode {
   const mapped = mapTransportFailureCore(failure, newTraceIdAdapter());
+  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
   if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
   return mapped.exitCode;
 }
```

---

### Post-Patch Audit Checklist
* **`{types, wire, core, adapter}.ts` separation:** Zero I/O in `*.core.ts`, zero cross-`*.core.ts` imports, OS probes isolated in `fs-vault.adapter.ts`, raw SQLite budget rollback isolated in `sqlite-ops.adapter.ts`.
* **Zero backward-compat / aliasing:** Old `@dyffr/*` workspace forks deleted, `checkEmitIfState` returns `Promise<void>` cleanly instead of mixing `write_seq` into `expectedEpoch`, `createRemoteTransportApp` takes `workspaceDir` unconditionally, `opts.env` defaults removed (`assertEnvMatch` reads DB pin directly).
* **Self-steering parity:** Every error across CLI, `@dyffr/cli`, and `@dyffr/mcp` emits `! err=<CODE> remedy=...` to `stdout` alongside structured JSON on `stderr`.


Benar. Selain 6 direktori `packages/{dyffr-contracts,codec,dyffr-cli,mcp,merkle,viewsig}`, sisa fork `@dyffr` masih tertinggal di dalam `packages/protocol` dan `packages/cli/src/`:

1. **`packages/protocol/src/commands.wire.ts` (`AXIS_FLAGS`):** Mendefinisikan flag `@dyffr` (`--since`, `--have`, `--repair`, `--fields`, `--budget`, `--after`, `--format`, `--if-state`) di dalam `@capcli/protocol`. Melanggar `project-structure.md` §8 (`protocol` harus bersih dari konsep `@dyffr`).
2. **`packages/cli/src/flags.core.ts` (`applyAxisFlag`, `syncFlags`):** Mem-fork parser CLI milik `@dyffr/cli`. Seharusnya flag `@dyffr` langsung diteruskan mentah ke `serveCli` milik `@dyffr/cli` (hanya verb lifecycle `init`/`up`/`down` yang membaca `--format`).
3. **`packages/cli/src/dyffr.types.ts` (`SyncViewOptions`, `SyncFrameResult`):** Menduplikasi tipe `@dyffr/codec` (`SyncViewOptions`) dan meng-alias `FramePayload` milik `@dyffr/contracts`.
4. **`packages/cli/src/sync-cache.core.ts` & `dyffr-sync.wire.ts` (`resolveIfStateViewMetaCore`):** Mem-fork parsing token `@dyffr` (`viewId` & `requiredFields`) menjadi stub `UnimplementedError`, padahal `@dyffr/viewsig` `parseToken` sudah mengembalikan `ParsedToken.viewId` dan `requiredFields` bersumber dari `RegistryViewEntry.fence_cols`.
5. **`packages/cli/src/dyffr.core.ts` (`encodeBase64Core` / `decodeBase64Core`):** Menaruh helper base64 milik `rpc`/`archive` di modul `dyffr`.

Patch bersih (post-Part 4, nol alias/compat):

#### 1. `packages/protocol/src/commands.wire.ts` & `packages/protocol/src/index.ts`
```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -2,8 +2,6 @@
 
 export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
 
-export const AXIS_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
-
 export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = ["init", "up", "down"];
```
```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -27,7 +27,6 @@
   UpcastStepFn,
 } from "./cell.types";
 export {
-  AXIS_FLAGS,
   BANNED_FLAGS,
   CLI_COMMAND_SPECS,
   CLI_FLAG_SPECS,
```

#### 2. `packages/cli/src/dyffr.types.ts`
```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,6 +1,6 @@
 import type { EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
-import type { CodecInstance } from "@dyffr/codec";
-import type { CompiledEntityPolicy, EntityRecord, FrameJsonEnvelope, FramePayload, JsonObject, ProtocolVersion } from "@dyffr/contracts";
+import type { CodecInstance, SyncViewOptions } from "@dyffr/codec";
+import type { CompiledEntityPolicy, EntityRecord, FramePayload, JsonObject, ProtocolVersion } from "@dyffr/contracts";
 
 export interface RawSyncDbHandle {
   readonly getRow: (scope: string, stateDigest: string) => { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null;
@@ -49,27 +49,6 @@
   readonly remoteMode?: boolean | undefined;
 }
 
-export interface DyffrHmacConfig {
-  readonly algorithm: "hmac-sha256";
-  readonly key: string;
-}
-
-export interface SyncViewOptions {
-  readonly after?: string | undefined;
-  readonly budget?: number | undefined;
-  readonly fields?: readonly string[] | undefined;
-  readonly format?: "compact" | "json" | "human" | undefined;
-  readonly repairPrefix?: string | undefined;
-}
-
-export interface SyncFrameResult extends FramePayload {
-  readonly envelope: FrameJsonEnvelope;
-  readonly sliceEntities: readonly JsonObject[];
-  readonly renderEntities: readonly JsonObject[];
-}
-
 export interface SyncReadCycleInput {
   readonly store: EngineStoreHandle;
   readonly stateDir: string;
@@ -87,7 +66,7 @@
 }
 
 export interface SyncReadCycleResult {
-  readonly frame: SyncFrameResult;
+  readonly frame: FramePayload;
   readonly baselinesPut: readonly CachedBaselineRecord[];
   readonly viewSha256: string;
   readonly pagination: ViewPagination;
```

#### 3. `packages/cli/src/archive.core.ts` & `packages/cli/src/dyffr.core.ts`
```diff
--- a/packages/cli/src/archive.core.ts
+++ b/packages/cli/src/archive.core.ts
@@ -7,3 +7,17 @@
 export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
   throw new UnimplementedError("archive.validateBundleExport");
 }
+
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
```
```diff
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -1,13 +1,14 @@
 import { EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
+import type { SyncViewOptions } from "@dyffr/codec";
 import type {
   AxisFlags,
   TransportCapabilities,
   TransportErrorPayload,
   TransportInvocationInput,
   TransportInvocationResult,
 } from "@dyffr/contracts";
-import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
+import type { SurfaceSyncDbConfig } from "./dyffr.types";
 import type { CaughtFailure, VerbResult } from "./surface.types";
 
 export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
@@ -20,21 +21,6 @@
     maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
   };
 }
-
-export function encodeBase64Core(bytes: Uint8Array): string {
-  let bin = "";
-  for (let i = 0; i < bytes.length; i += 8192) {
-    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
-  }
-  return btoa(bin);
-}
-
-export function decodeBase64Core(b64: string): Uint8Array {
-  const bin = atob(b64);
-  const bytes = new Uint8Array(bin.length);
-  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
-  return bytes;
-}
 
 export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boolean, hasOut: boolean): number | undefined {
```
*(Perbarui import `encodeBase64Core` / `decodeBase64Core` di `rpc.wire.ts` dan `daemon.wire.ts` dari `./dyffr.core` ke `./archive.core`.)*

#### 4. `packages/cli/src/sync-cache.core.ts`, `sync-cache.wire.ts`, & `dyffr-sync.wire.ts`
```diff
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -28,13 +28,6 @@
   };
 }
 
-export function resolveIfStateViewMetaCore(
-  _ifStateToken: string,
-  _target: string,
-): { readonly viewId: string; readonly requiredFields: readonly string[] } {
-  throw new UnimplementedError("syncCache.resolveIfStateViewMeta");
-}
-
 function partitionColumns(entry: RegistryViewEntry): {
```
```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,22 +1,20 @@
 import type { RegistryViewEntry } from "@capcli/protocol";
 import { hmacSha256Hex } from "@capcli/sdk";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import { type SyncViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
   type EntityRecord,
   type FieldsRegistry,
+  type FramePayload,
   type JsonObject,
   type ParsedToken,
   type ViewSig,
   ViewSigError,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
 import type {
   CachedBaselineRecord,
-  DyffrHmacConfig,
   SurfaceSyncDbConfig,
   SyncDbHandle,
-  SyncFrameResult,
   SyncReadCycleInput,
   SyncReadCycleResult,
   SyncScopeMeta,
-  SyncViewOptions,
 } from "./dyffr.types";
@@ -52,17 +50,13 @@
   };
 }
 
-export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
+export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
   const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
   const key =
     masterKey !== undefined && masterKey.length > 0
       ? sha256TextAdapter(buildMasterHmacInputCore(masterKey))
       : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
-  return { algorithm: "hmac-sha256", key };
-}
-
-export function buildSyncCryptoProvider(config: DyffrHmacConfig): CryptoProvider {
-  return { hmac: (value: string): string => hmacSha256Hex(config.key, value) };
+  return { algorithm: "hmac-sha256", hmac: (value: string): string => hmacSha256Hex(key, value) };
 }
 
 function buildSyncScopeMeta(
@@ -94,7 +88,7 @@
   currState: string,
   currCas: string,
   view: SyncViewOptions,
-): SyncFrameResult | null {
+): FramePayload | null {
   if (since === null) return null;
   return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view });
 }
@@ -154,18 +148,17 @@
 }
 
 export async function checkEmitIfState(
-  ifStateToken: string,
+  tok: ParsedToken,
   viewId: string,
   entry: RegistryViewEntry,
   principal: string,
   scopeKey: string,
   crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
 ): Promise<void> {
   const meta = buildSyncScopeMeta(entry, viewId, principal, scopeKey, {}, crypto);
-  const tok = parseToken(ifStateToken);
   await assertScopeCompatible({
     tokenScope: tok.scope,
     defaultReadScope: meta.scope,
```
```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -1,11 +1,12 @@
 import { readActiveBundle } from "@capcli/engine";
-import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
+import { type CapcliTransportVerb, type JcsObject, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
+import { parseToken } from "@dyffr/viewsig";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import type { VerbResult } from "./surface.types";
-import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
-import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";
+import { extractRegistryViewEntryCore } from "./sync-cache.core";
+import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";
 
 function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
   return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
@@ -30,7 +31,7 @@
   };
   const syncDb = openSyncCacheDb(deps.syncDb);
   try {
-    const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
+    const crypto = buildSyncCryptoProvider(deps.syncDb);
     const cycle = await runSyncReadCycle(
       {
         store: deps.store,
@@ -64,20 +65,22 @@
   scopeKey: string,
 ): Promise<{ readonly scopeKey: string }> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
-  const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
-  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
+  const tok = parseToken(input.sync.ifState ?? "");
+  if (tok.viewId === undefined || tok.viewId.length === 0) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "--if-state token missing viewId");
+  }
+  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, tok.viewId);
   const targetKey = extractFenceTargetKeyCore(target);
-  const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
+  const crypto = buildSyncCryptoProvider(deps.syncDb);
   await checkEmitIfState(
-    input.sync.ifState ?? "",
-    metaView.viewId,
+    tok,
+    tok.viewId,
     viewEntry,
     principal,
     scopeKey,
     crypto,
     targetKey,
-    metaView.requiredFields,
+    viewEntry.fence_cols,
     String(meta.write_seq),
   );
   return { scopeKey };
```

#### 5. `packages/cli/src/surface.types.ts`, `flags.core.ts`, & `channel.wire.ts`
```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -9,7 +9,7 @@
   ScaffoldTargetKind,
   Taint,
 } from "@capcli/protocol";
-import type { AxisFlags, JsonValue, TransportFramePayload } from "@dyffr/contracts";
+import type { JsonValue, TransportFramePayload } from "@dyffr/contracts";
 
 export interface VerbResult {
   readonly verb: CapcliVerb;
@@ -83,7 +83,7 @@
   readonly verb: CapcliVerb;
   readonly positional: readonly string[];
   readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
-  readonly syncFlags: AxisFlags;
+  readonly format?: OutputFormat | undefined;
 }
```
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -1,19 +1,18 @@
 import {
-  AXIS_FLAGS,
   BANNED_FLAGS,
   CLI_COMMAND_SPECS,
   CLI_FLAG_SPECS,
   type CapcliVerb,
   type CliCommandSpec,
   type CliFlagSpec,
+  type OutputFormat,
   type Principal,
   createCapcliError,
 } from "@capcli/protocol";
-import type { AxisFlags, JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
+import type { JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
 import type { ExtractedShellArgs } from "./surface.types";
 
 interface ShellAcc {
   readonly passthrough: readonly string[];
   readonly positional: readonly string[];
   readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
-  readonly syncFlags: AxisFlags;
+  readonly format: OutputFormat | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
 }
 
-const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, syncFlags: {}, headers: {}, permitToken: undefined };
+const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined };
@@ -95,7 +94,6 @@
       verb: "status",
       positional: [],
       wireArgs: { help: true },
-      syncFlags: {},
     };
   }
   const cmdSpec = resolveCommandSpec(argv[0]);
@@ -112,7 +110,7 @@
     verb: cmdSpec.verb,
     positional,
     wireArgs,
-    syncFlags: acc.syncFlags,
+    format: acc.format,
   };
 }
 
@@ -137,43 +135,28 @@
   return acc;
 }
 
-function applyFormatFlag(val: string, syncFlags: AxisFlags): AxisFlags {
-  if (val === "compact" || val === "json" || val === "human") return { ...syncFlags, format: val };
-  return syncFlags;
-}
-
-function applyAxisFlag(name: string, val: string, syncFlags: AxisFlags): AxisFlags {
-  if (name === "--format") return applyFormatFlag(val, syncFlags);
-  if (name === "--since") return { ...syncFlags, since: val };
-  if (name === "--have") return { ...syncFlags, have: val };
-  if (name === "--repair") return { ...syncFlags, repair: val };
-  if (name === "--fields") return { ...syncFlags, fields: val.split(",").filter((s) => s.length > 0) };
-  if (name === "--budget") return { ...syncFlags, budget: Number.isFinite(Number(val)) ? Number(val) : undefined };
-  if (name === "--after") return { ...syncFlags, after: val };
-  if (name === "--if-state") return { ...syncFlags, ifState: val };
-  return syncFlags;
-}
-
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findFlagSpec(verb, name);
   if (spec === undefined) {
-    if (AXIS_FLAGS.includes(name)) {
-      const extraHdr = name === "--format" ? { "x-capcli-explicit-format": "1" } : {};
-      return {
-        ...acc,
-        passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name],
-        syncFlags: applyAxisFlag(name, val, acc.syncFlags),
-        headers: { ...acc.headers, ...extraHdr },
-      };
-    }
-    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
+    const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
+    const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
+    return {
+      ...acc,
+      passthrough: [...acc.passthrough, token.includes("=") || val.length === 0 ? token : `${name}=${val}`],
+      format: explicitFmt ?? acc.format,
+      headers: nextHeaders,
+    };
   }
   const wireVal = wireOptionValue(spec, val);
   const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
   const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
   const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
   const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
   const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
   return {
     passthrough: nextPass,
     positional: acc.positional,
     wireArgs: nextWire,
-    syncFlags: acc.syncFlags,
+    format: acc.format,
     headers: nextHeaders,
     permitToken: nextPermit,
   };
```
*(Catatan di `flags.core.ts` / `foldTokens`: pastikan flag tak dikenal di `findFlagSpec` tetap meneruskan nilai argumen berikutnya bila bukan boolean (`!token.includes("=") && next && !next.startsWith("--")`) atau validasi via `@dyffr/cli` `serveCli` agar flag `@dyffr` tidak terbuang sebagai positional!)*
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -24,7 +24,7 @@
     args: shell.wireArgs,
     headers: shell.headers,
     traceId: "",
-    sync: shell.syncFlags,
+    sync: { format: shell.format },
   });
   if (parsed.options.help) {
     writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
@@ -36,7 +36,7 @@
   const jsonText = JSON.stringify(picked);
   if (parsed.options.out !== undefined) writeBinaryFileAdapter(parsed.options.out, new TextEncoder().encode(jsonText));
   if (!parsed.options.quiet) {
-    const isJson = shell.syncFlags.format === "json";
+    const isJson = shell.format === "json";
     if (isJson && parsed.options.out === undefined) assertTokenCageCore("json", utf8ByteLenCore(jsonText));
     writeStdoutFrameAdapter(
       isJson
```

*(Note jujur soal `flags.core.ts` -> `foldTokens`: kalau `--format json` atau `--since tok` dipisah spasi dan `AXIS_FLAGS` dihapus dari `flags.core.ts`, `spec` adalah `undefined` sehingga `isBool` fallback ke `false` dan `readFlagValue` otomatis membaca token berikutnya `val = next, step = 2`! Jadi `--since tok` / `--format json` / `--budget 200` otomatis terbaca 2-token, sedangkan kalau ada flag boolean tak dikenal sebelum positional, `@dyffr/cli` `serveCli` yang akan memvalidasi skema flag terhadap `app.commands` + axis flags.)*



### Part 5 — Penutupan 7 Bug Wiring Tersisa

#### 1. `packages/cli/src/surface.types.ts`
```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -112,6 +112,7 @@
   readonly peerUid?: number | undefined;
   readonly hostUid?: number | undefined;
   readonly preAuth?: AuthenticatedPermit | undefined;
+  readonly remoteMode?: boolean | undefined;
 }
 
 export type CaughtFailure =
@@ -121,6 +122,7 @@
 
 export interface DaemonStartOptions {
   readonly env: RuntimeEnv;
+  readonly workspaceDir: string;
   readonly stateDir: string;
   readonly mirrorUri?: string | undefined;
   readonly webhookAddr: string;
```

#### 2. `packages/cli/src/archive.core.ts`
```diff
--- a/packages/cli/src/archive.core.ts
+++ b/packages/cli/src/archive.core.ts
@@ -1,4 +1,4 @@
-import { type SourceArchive, type SourceArchiveEntry, UnimplementedError } from "@capcli/protocol";
+import { type JcsValue, type SourceArchive, type SourceArchiveEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function normalizeWorktreeArchiveCore(_entries: readonly SourceArchiveEntry[], _sliceCell?: string): SourceArchive {
   throw new UnimplementedError("archive.normalizeWorktree");
@@ -21,3 +21,15 @@
   for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
   return bytes;
 }
+
+export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
+  if (typeof value === "string" && value.startsWith("@blob:")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
+  }
+  if (Array.isArray(value)) return value.map((item) => assertResolvedPayloadCore(item));
+  if (typeof value === "object" && value !== null) {
+    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertResolvedPayloadCore(v)]));
+  }
+  return value;
+}
```

#### 3. `packages/cli/src/actions.wire.ts`
```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -11,6 +11,8 @@
   type SchemaNode,
   createCapcliError,
 } from "@capcli/protocol";
+import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import { assertResolvedPayloadCore } from "./archive.core";
 import { resolveClientPayloadInput } from "./archive.wire";
 import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { parseSystemBlobPolicyCore } from "./scaffold.core";
@@ -81,16 +83,18 @@
   const effectiveTarget = target.length > 0 ? target : (opts.target ?? "");
   assertAgentIntent(auth, effectiveTarget, env, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
-  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
-  const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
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
+  const payload = ctx.remoteMode
+    ? assertResolvedPayloadCore(parseJcs(rawPayload))
+    : (() => {
+        const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
+        return resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
+          putBlob(
+            store,
+            scopeKey,
+            bytes,
+            "application/octet-stream",
+            blobPolicy.allowedMime,
+            blobPolicy.maxUploadBytes,
+            blobPolicy.strictBlobIsolation,
+          ),
+        );
+      })();
   const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
   const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, env, opts);
   const emitted = admitSignal(store, {
@@ -106,7 +110,7 @@
     scopeKey,
     dedupKey: opts.dedupKey,
     precondition,
-    auditMetaJson: opts.intent,
+    auditMetaJson: opts.intent !== undefined ? canonicalizeJcs({ intent: opts.intent }) : undefined,
   });
```

#### 4. `packages/cli/src/dyffr-sync.wire.ts`
```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -26,9 +26,10 @@
   if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
   else if (isJcsObject(rawParams)) explicitParams = rawParams;
   const params: JsonObject = { ...inspectParams, ...explicitParams };
+  const hasOut = input.args["out"] !== undefined || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
   const viewOpts = {
     ...buildSyncViewOptionsCore(input.sync),
-    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, input.args["out"] !== undefined),
+    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut),
   };
```

#### 5. `packages/cli/src/dyffr.wire.ts`
```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -179,6 +179,7 @@
     peerUid: deps.peerUid,
     hostUid: deps.hostUid,
     preAuth: auth,
+    remoteMode: deps.remoteMode,
   };
   return { ctx, auth, effectiveTty };
 }
```

#### 6. `packages/governance/src/apply.wire.ts`
```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -102,11 +102,11 @@
     return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies);
   }
   resolveVaultSecrets(bundle.vault_refs);
-  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
-    reconcileCellIndexes(store, cellId, cellEntry.indexes);
-  }
   const snap = createBackupSnapshot(store, options.snapshotDir);
   const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
+  for (const [cellId, cellEntry] of Object.entries(bundle.registry.cells)) {
+    reconcileCellIndexes(store, cellId, cellEntry.indexes);
+  }
   commitCutoverAtomic(store, {
```

#### 7. `packages/cli/src/init.wire.ts`
```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -2,8 +2,7 @@
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
 import { UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
-import { resolveStateDirCore } from "./dyffr.core";
-import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { fileExistsAdapter, materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { invokeRpcControlVerb } from "./rpc.wire";
 import {
   renderInstanceConfigCore,
@@ -14,7 +13,7 @@
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
 import { renderSkillMdCore } from "./skill.core";
-import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter } from "./stdio.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeIdentifierCore } from "./sync-cache.core";
 
@@ -47,9 +46,12 @@
   return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
 }
 
-async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
+async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
+  const { workspaceDir, stateDir } = ctx;
+  if (fileExistsAdapter(ctx.storePath) || fileExistsAdapter(`${workspaceDir}/.capcli-root`)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
+  }
   const instanceId = newTraceIdAdapter();
-  const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
   writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
   writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
   writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
@@ -63,7 +65,7 @@
     writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
     writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
   }
-  const store = openEngineStore(`${stateDir}/private/capcli.db`);
+  const store = openEngineStore(ctx.storePath);
   try {
     initRuntimeMeta(store, instanceId, instanceConfigJson);
     if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, instanceId);
@@ -127,7 +129,7 @@
 ): Promise<VerbResult> {
   const routed = await routeInitSubVerb(ctx, options, positional);
   if (routed !== undefined) return routed;
-  return runInitWorkspaceVerb(ctx.workspaceDir, options);
+  return runInitWorkspaceVerb(ctx, options);
 }
```

#### 8. `packages/cli/src/daemon.wire.ts`
```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -15,7 +15,7 @@
   shipWalChunks,
   startWebhookServer,
 } from "@capcli/engine";
-import { parseRegistryJson } from "@capcli/governance";
+import { loadStagedBundle, parseRegistryJson } from "@capcli/governance";
 import {
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
@@ -87,7 +87,7 @@
   let mirrorLease: MirrorLease | undefined;
   let activeStore = store;
   if (opts.mirrorUri !== undefined) {
-    const expectedInstanceId = readRootInstanceId(".", store);
+    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
     store.close();
     mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, expectedInstanceId);
     activeStore = openEngineStore(dbPath);
@@ -209,6 +209,7 @@
       store,
       {
         env,
+        workspaceDir: ctx.workspaceDir,
         stateDir: ctx.stateDir,
         mirrorUri: opts.mirror,
         webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
@@ -220,8 +221,11 @@
       async (verb, payload, _token, activeStore) => {
         if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, payload) };
-        if (verb === "worktree_sync")
-          return { state_modified: false, data: { contracts_dts: readActiveBundle(activeStore).bundle?.contracts_dts ?? "" } };
+        if (verb === "worktree_sync") {
+          const bundleSha = typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
+          const dts = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha).contracts_dts : (readActiveBundle(activeStore).bundle?.contracts_dts ?? "");
+          return { state_modified: false, data: { contracts_dts: dts } };
+        }
         if (verb === "down" && stopRef.current !== undefined) await stopRef.current();
```

#### 9. `packages/cli/src/surface-verify.wire.ts` & `packages/cli/src/rpc.wire.ts`
```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -57,7 +57,7 @@
     contractsOnly: opts.contractsOnly,
     inferRights: opts.inferRights,
     sliceCell: opts.sliceCell,
-    worktreeDir: `${ctx.workspaceDir}/.capcli/worktree`,
+    worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
     bundlesDir: `${ctx.stateDir}/public/bundles`,
   });
```
```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -16,7 +16,7 @@
 import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
 import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
 import { buildTransportCommandsCore } from "./flags.core";
-import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter } from "./fs.adapter";
+import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
 import type { RpcServerHandle } from "./surface.types";
@@ -114,7 +114,17 @@
     commands: buildTransportCommandsCore(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
-      return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
+      const res = toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
+      if (input.command === "verify" && res.outcome === "OK" && res.frame !== undefined) {
+        const meta = parseJcs(res.frame.json);
+        const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
+        if (bundleSha !== undefined && bundleSha.length > 0) {
+          const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", { bundle_sha: bundleSha }, permitToken);
+          const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
+          if (dts.length > 0) writeTextFileAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+        }
+      }
+      return res;
     },
   };
 }
```

#### 10. `packages/cli/src/flags.core.ts`
```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -13,6 +13,8 @@
 import type { JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
 import type { ExtractedShellArgs } from "./surface.types";
 
+const DYFFR_VALUE_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
+
 interface ShellAcc {
   readonly passthrough: readonly string[];
   readonly positional: readonly string[];
@@ -139,6 +141,12 @@
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findFlagSpec(verb, name);
   if (spec === undefined) {
+    if (!DYFFR_VALUE_FLAGS.includes(name)) {
+      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
+    }
+    if ((verb === "init" || verb === "up" || verb === "down" || verb === "mcp") && name !== "--format") {
+      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
+    }
     const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
     const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
     return {
```

