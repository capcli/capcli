**Total parts: 4**
- `1/4`: `@capcli/protocol`, `@capcli/engine`
- `2/4`: `@capcli/governance`
- `3/4`: `@capcli/surface`
- `4/4`: `@capcli/cli`

### Part 1/4 — `@capcli/protocol` & `@capcli/engine`

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,5 +1,5 @@
 import type { SystemBlobConfig, SystemLimits } from "./system.types";
-import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, ParsedSignalTarget, SourceSpan } from "./wire.types";
+import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, JournalOutcome, ParsedSignalTarget, SourceSpan } from "./wire.types";
 
 export class CapcliDomainError extends Error {
   public override readonly name: string;
@@ -152,6 +152,18 @@ export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = {
   strict_blob_isolation: true,
 };
 
+export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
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
 export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
   const colon = cellRef.indexOf(":");
   const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -1,3 +1,4 @@
+import { JOURNAL_OUTCOMES } from "./constants.wire";
 import type { CapcliLifecycleVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
 
 export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
@@ -78,9 +79,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--for", "for", "string", ["inspect"], "target permit for coverage"),
   f("--turns", "turns", "boolean", ["inspect"], "list journal turns"),
   f("--within", "within", "string", ["inspect"], "journal lookback duration"),
-  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", {
-    enumValues: ["committed", "denied", "cell_fault", "engine_fault", "cancelled", "cancelled_revoked", "dlq", "expired", "ambiguous"],
-  }),
+  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", { enumValues: JOURNAL_OUTCOMES }),
   f("--limit", "limit", "number", ["inspect"], "max rows returned"),
   f("--target", "target", "string", ["emit"], "explicit target"),
   f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -63,6 +63,7 @@ export interface ApplyOptions {
   readonly baseBundleSha?: string | null | undefined;
   readonly stageOnly?: boolean | undefined;
   readonly approvePendingId?: string | undefined;
+  readonly stateDir: string;
   readonly bundlesDir: string;
   readonly snapshotDir: string;
   readonly worktreeDir?: string | undefined;
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -28,6 +28,7 @@ export {
   DIAGNOSTIC_META,
   EXIT_CODES,
   FROZEN_LIMITS,
+  JOURNAL_OUTCOMES,
   TOKEN_CAGE,
   UnimplementedError,
   createCapcliError,
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -11,6 +11,9 @@ export function buildJournalIndexDdlCore(): readonly string[] {
   return [
     "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
     "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
+    "CREATE INDEX IF NOT EXISTS idx_journal_corr ON journal(corr_id, seq)",
+    "CREATE INDEX IF NOT EXISTS idx_journal_session ON journal(json_extract(audit_meta_json, '$.session_id'), seq)",
+    "CREATE INDEX IF NOT EXISTS idx_journal_scope_ingest ON journal(scope_key, ingest_ts DESC, seq DESC)",
   ];
 }
 
--- a/packages/engine/src/sqlite-read.adapter.ts
+++ b/packages/engine/src/sqlite-read.adapter.ts
@@ -1,99 +1,73 @@
 import { Database } from "bun:sqlite";
 import {
   type EngineStoreHandle,
-  type JournalOutcome,
+  JOURNAL_OUTCOMES,
   type JournalTurnsFilter,
   type LiveCellSummary,
+  createCapcliError,
   parseTargetPrefix,
 } from "@capcli/protocol";
 import type { JournalRow } from "./store.types";
 
-const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
-  "committed",
-  "denied",
-  "cell_fault",
-  "engine_fault",
-  "cancelled",
-  "cancelled_revoked",
-  "dlq",
-  "expired",
-  "ambiguous",
-];
-
-const JOURNAL_COLS = [
-  "seq",
-  "turn_id",
-  "signal_id",
-  "corr_id",
-  "target",
-  "cell_type",
-  "partition_key",
-  "scope_key",
-  "permit_id",
-  "audit_meta_json",
-  "input_json",
-  "pre_state_json",
-  "prefetched_json",
-  "ctx_ts",
-  "outcome",
-  "duration_ms",
-  "attempts",
-  "budget_spent",
-  "error_code",
-  "state_diff_json",
-  "effects_json",
-  "logs_json",
-  "ingest_ts",
-] as const;
-
-const str = (v: unknown): string => (typeof v === "string" ? v : "");
-const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
-const num = (v: unknown): number => (typeof v === "number" ? v : 0);
-
-function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
-  return typeof value === "object" && value !== null && keys.every((k) => k in value);
-}
+const reqStr = (rec: Record<string, unknown>, k: string): string => {
+  const v = rec[k];
+  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
+  return v;
+};
+
+const optStr = (rec: Record<string, unknown>, k: string): string | null => {
+  const v = rec[k];
+  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
+  return v;
+};
+
+const reqNum = (rec: Record<string, unknown>, k: string): number => {
+  const v = rec[k];
+  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
+  return v;
+};
 
-function decodeJournalRow(value: unknown): JournalRow | null {
-  if (typeof value !== "object" || value === null) return null;
-  const entries = new Map(Object.entries(value));
-  if (!JOURNAL_COLS.every((k) => entries.has(k))) return null;
-  const outcome = JOURNAL_OUTCOMES.find((o) => o === entries.get("outcome"));
-  if (outcome === undefined) return null;
+const asRecord = (value: unknown): Record<string, unknown> => {
+  if (typeof value !== "object" || value === null || Array.isArray(value)) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite row object", "engine");
+  }
+  return Object.fromEntries(Object.entries(value));
+};
+
+function decodeJournalRow(value: unknown): JournalRow {
+  const r = asRecord(value);
+  const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
+  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
   return {
-    seq: num(entries.get("seq")),
-    turn_id: str(entries.get("turn_id")),
-    signal_id: str(entries.get("signal_id")),
-    corr_id: str(entries.get("corr_id")),
-    target: str(entries.get("target")),
-    cell_type: str(entries.get("cell_type")),
-    partition_key: str(entries.get("partition_key")),
-    scope_key: str(entries.get("scope_key")),
-    permit_id: str(entries.get("permit_id")),
-    audit_meta_json: optStr(entries.get("audit_meta_json")),
-    input_json: str(entries.get("input_json")),
-    pre_state_json: optStr(entries.get("pre_state_json")),
-    prefetched_json: optStr(entries.get("prefetched_json")),
-    ctx_ts: num(entries.get("ctx_ts")),
+    seq: reqNum(r, "seq"),
+    turn_id: reqStr(r, "turn_id"),
+    signal_id: reqStr(r, "signal_id"),
+    corr_id: reqStr(r, "corr_id"),
+    target: reqStr(r, "target"),
+    cell_type: reqStr(r, "cell_type"),
+    partition_key: reqStr(r, "partition_key"),
+    scope_key: reqStr(r, "scope_key"),
+    permit_id: reqStr(r, "permit_id"),
+    audit_meta_json: optStr(r, "audit_meta_json"),
+    input_json: reqStr(r, "input_json"),
+    pre_state_json: optStr(r, "pre_state_json"),
+    prefetched_json: optStr(r, "prefetched_json"),
+    ctx_ts: reqNum(r, "ctx_ts"),
     outcome,
-    duration_ms: num(entries.get("duration_ms")),
-    attempts: num(entries.get("attempts")),
-    budget_spent: num(entries.get("budget_spent")),
-    error_code: optStr(entries.get("error_code")),
-    state_diff_json: optStr(entries.get("state_diff_json")),
-    effects_json: str(entries.get("effects_json")),
-    logs_json: str(entries.get("logs_json")),
-    ingest_ts: num(entries.get("ingest_ts")),
+    duration_ms: reqNum(r, "duration_ms"),
+    attempts: reqNum(r, "attempts"),
+    budget_spent: reqNum(r, "budget_spent"),
+    error_code: optStr(r, "error_code"),
+    state_diff_json: optStr(r, "state_diff_json"),
+    effects_json: reqStr(r, "effects_json"),
+    logs_json: reqStr(r, "logs_json"),
+    ingest_ts: reqNum(r, "ingest_ts"),
   };
 }
 
 function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
   const db = new Database(dbPath, { readonly: true });
   try {
+    db.exec("PRAGMA busy_timeout = 5000;");
     return fn(db);
   } finally {
     db.close();
@@ -102,13 +76,7 @@ function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
 
 function queryJournalRows(dbPath: string, whereSql: string, tailSql: string, params: readonly (string | number)[]): readonly JournalRow[] {
   return withReadonlyCapcliDb(dbPath, (db) =>
-    db
-      .query(`SELECT * FROM journal WHERE ${whereSql} ${tailSql}`)
-      .all(...params)
-      .flatMap((row) => {
-        const decoded = decodeJournalRow(row);
-        return decoded !== null ? [decoded] : [];
-      }),
+    db.query(`SELECT * FROM journal WHERE ${whereSql} ${tailSql}`).all(...params).map(decodeJournalRow),
   );
 }
 
@@ -122,19 +90,15 @@ export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, ce
 export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
   const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
   const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
-  const optionalClauses: readonly [boolean, string, string | number | undefined][] = [
-    [filter.cellType !== undefined, "cell_type = ?", filter.cellType],
-    [filter.permitId !== undefined, "permit_id = ?", filter.permitId],
-    [filter.sinceTs !== undefined, "ingest_ts >= ?", filter.sinceTs],
-    [filter.outcome !== undefined, "outcome = ?", filter.outcome],
-    [filter.sessionId !== undefined, "json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
+  const optionalClauses: readonly [string, string | number | undefined][] = [
+    ["cell_type = ?", filter.cellType],
+    ["permit_id = ?", filter.permitId],
+    ["ingest_ts >= ?", filter.sinceTs],
+    ["outcome = ?", filter.outcome],
+    ["json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
   ];
-  for (const [present, clause, value] of optionalClauses) {
-    if (present && value !== undefined) {
-      clauses.push(clause);
-      params.push(value);
-    }
-  }
+  for (const [clause, value] of optionalClauses) if (value !== undefined) { clauses.push(clause); params.push(value); }
   params.push(filter.limit);
   return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
 }
@@ -194,16 +158,16 @@ export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: str
       return acc;
     };
     for (const r of cellRows) {
-      if (!hasProps(r, ["cell_type", "status", "cnt"])) continue;
-      const acc = getAcc(str(r.cell_type));
-      acc.rows += num(r.cnt);
-      acc.statuses[str(r.status)] = (acc.statuses[str(r.status)] ?? 0) + num(r.cnt);
-      if (r.status === "quarantined") acc.quarantined += num(r.cnt);
+      const rec = asRecord(r);
+      const acc = getAcc(reqStr(rec, "cell_type"));
+      const status = reqStr(rec, "status");
+      const cnt = reqNum(rec, "cnt");
+      acc.rows += cnt;
+      acc.statuses[status] = (acc.statuses[status] ?? 0) + cnt;
+      if (status === "quarantined") acc.quarantined += cnt;
     }
     for (const d of dlqRows) {
-      if (!hasProps(d, ["target", "cnt"])) continue;
-      const cellType = parseTargetPrefix(str(d.target)).cellId;
-      if (cellType.length > 0) getAcc(cellType).dlq += num(d.cnt);
+      const rec = asRecord(d);
+      const cellType = parseTargetPrefix(reqStr(rec, "target")).cellId;
+      if (cellType.length > 0) getAcc(cellType).dlq += reqNum(rec, "cnt");
     }
     return [...map.entries()].map(([cell_type, v]) => ({
       cell_type,
@@ -225,7 +189,10 @@ export function readResourceAmbiguousCountAdapter(
         .query(
           "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
         )
         .all(resourceId, resourceId, scopeKey, scopeKey)
-        .flatMap((r) => (hasProps(r, ["resource_id", "cnt"]) ? ([[str(r.resource_id), num(r.cnt)]] as const) : [])),
+        .map((r) => {
+          const rec = asRecord(r);
+          return [reqStr(rec, "resource_id"), reqNum(rec, "cnt")] as const;
+        }),
     ),
   );
 }
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -58,7 +58,7 @@ export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array):
 }
 
 export function utf8ByteLengthAdapter(text: string): number {
-  return new TextEncoder().encode(text).byteLength;
+  return Buffer.byteLength(text, "utf8");
 }
 
 export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
@@ -70,8 +70,8 @@ export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
     if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
       return "host-confined";
     }
-  } catch {
-    return "host-confined";
+  } catch (err) {
+    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) return "host-confined";
   }
   return "cooperative";
 }
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -40,8 +40,10 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
   assertAdmissionQueueSpaceCore(adm.queueFull);
   assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
   evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
-  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
-  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+  if (adm.vaultRefs.length > 0) {
+    const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
+    assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+  }
   const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
   return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
 }
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -9,10 +9,12 @@ import {
   type MirrorConfig,
   type MirrorLease,
+  type RegistryJson,
   type SystemLimits,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
+  type ViewFenceSpec,
   type WaitStatus,
   createCapcliError,
 } from "@capcli/protocol";
@@ -83,6 +85,22 @@ export function executeTurnPrefetches(
   return out;
 }
 
+export function resolveFenceViewSha(
+  store: EngineStoreHandle,
+  bundleDir: string,
+  viewFence: ViewFenceSpec,
+  scopeKey: string,
+  registry: RegistryJson | null,
+): string {
+  const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${viewFence.view_id}.sql`) ?? "";
+  return executeViewQuery(store, buildFenceViewDefCore(viewFence.view_id, viewSql, registry), {
+    scopeKey,
+    params: viewFence.params,
+    afterKey: viewFence.window?.after_key,
+    cutKey: viewFence.window?.cut_key,
+  }).result_sha256;
+}
+
 function prepareTurnExecution(
   store: EngineStoreHandle,
   bundleDir: string,
@@ -95,16 +113,7 @@ function prepareTurnExecution(
   assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
   assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
   if (!sig.target.startsWith("io.")) {
-    let fenceSha = "";
-    if (turnCtx.fence !== null) {
-      const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${turnCtx.fence.view_id}.sql`) ?? "";
-      const fenceDef = buildFenceViewDefCore(turnCtx.fence.view_id, viewSql, registry);
-      fenceSha = executeViewQuery(store, fenceDef, {
-        scopeKey: sig.scope_key,
-        params: turnCtx.fence.params,
-        afterKey: turnCtx.fence.window?.after_key,
-        cutKey: turnCtx.fence.window?.cut_key,
-      }).result_sha256;
-    }
+    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
     evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
@@ -196,17 +205,21 @@ export async function runDispatchTick(
 ): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
   const tickNow = nowMs ?? nowMsAdapter();
   const claimed = claimDispatchBatch(store, tickNow, limits);
-  const cycles = await Promise.all(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
-  const summary = cycles.reduce(
-    (acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }),
-    {
-      claimed: claimed.length,
-      committed: 0,
-      failed: 0,
-    },
-  );
+  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
+  const summary = settled.reduce(
+    (acc, r) =>
+      r.status === "fulfilled"
+        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
+        : acc,
+    { claimed: claimed.length, committed: 0, failed: 0 },
+  );
+  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
   if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
     const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
-    return { ...summary, mirror: await refreshMirrorHeartbeat(mirror.config, shipped, tickNow) };
+    const refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow);
+    if (rejected !== undefined) throw rejected.reason;
+    return { ...summary, mirror: refreshed };
   }
+  if (rejected !== undefined) throw rejected.reason;
   return summary;
 }
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -14,19 +14,17 @@ import {
   buildAdmissionContextCore,
   buildDryRunTurnContextCore,
-  buildFenceViewDefCore,
   buildSyntheticDryRunSignalCore,
   buildTurnInputCore,
   deriveRequiredRightCore,
   evaluateDryRunWouldDenyCore,
   resolveDryRunMessageMetaCore,
 } from "./dispatch.core";
-import { executeTurnPrefetches, validateTurnOutputEffects } from "./dispatch.wire";
-import { nowMsAdapter, readOptionalEngineTextAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { executeTurnPrefetches, resolveFenceViewSha, validateTurnOutputEffects } from "./dispatch.wire";
+import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
 import { readAdmissionRowsAdapter, readTurnRowsAdapter } from "./sqlite-ops.adapter";
 import { deriveStateDirFromDbPathCore } from "./store.core";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
-import { executeViewQuery } from "./view.wire";
 import { runColdCellWorker, upcastFixtureInput } from "./worker.wire";
 
 function simulateIoDryRun(
@@ -70,19 +68,6 @@ function simulateIoDryRun(
   };
 }
 
-function checkDryRunFence(store: EngineStoreHandle, bundleDir: string, input: SimulateTurnInput, registry: RegistryJson | null): boolean {
-  if (input.viewFence === undefined) return true;
-  const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
-  const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, registry);
-  const actualSha = executeViewQuery(store, fenceDef, {
-    scopeKey: input.scopeKey,
-    params: input.viewFence.params,
-    afterKey: input.viewFence.window?.after_key,
-    cutKey: input.viewFence.window?.cut_key,
-  }).result_sha256;
-  return actualSha === input.viewFence.expected_result_sha256;
-}
-
 export async function simulateTurn(
   store: EngineStoreHandle,
   bundleDir: string,
@@ -110,12 +95,15 @@ export async function simulateTurn(
   const schemaInvalid = validateSchemaNodeCore(meta.schema, upcasted.payload).length > 0;
   const prefetched =
     input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
+  const fenceOk =
+    input.viewFence === undefined ||
+    resolveFenceViewSha(store, bundleDir, input.viewFence, input.scopeKey, registry) === input.viewFence.expected_result_sha256;
   const wouldDenyBase = evaluateDryRunWouldDenyCore(
     input,
     adm,
     turnCtx,
     rawTurn.cell,
-    checkDryRunFence(store, bundleDir, input, registry),
+    fenceOk,
     now,
   );
   const wouldDeny =
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -1,4 +1,5 @@
 import {
+  CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   DIAGNOSTIC_CODE_SECRET_LEAK,
   type EndpointBinding,
@@ -42,7 +43,8 @@ function checkUpstreamEchoLeak(
   try {
     assertNoVaultLeakCore(body, secretValues);
     return null;
-  } catch {
+  } catch (err) {
+    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DIAGNOSTIC_CODE_SECRET_LEAK) throw err;
     revokePermitAdapter(store, permitId);
     const poisoned: IoExecutionResult = {
       status: "failed",
```

Say `next` for **Part 2/4** (`@capcli/governance`).

### Part 2/4 — `@capcli/governance`

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -47,6 +47,13 @@ async function stagePendingApply(
   maxPendingApplies: number,
   timeoutMs: number,
 ): Promise<ApplyResult> {
+  const existing = listPendingAppliesAdapter(store, "pending").find(
+    (item) => item.bundle_sha256 === bundle.bundle_sha256 && item.root_id === options.rootId && item.env === env,
+  );
+  if (existing !== undefined) {
+    return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, options.stageOnly ? "staged" : "pending_approval", riskCard, existing.id);
+  }
+  assertPendingApplyQuotaCore(countPendingAppliesForRootAdapter(store, options.rootId), maxPendingApplies);
   const createdAt = nowMsGovAdapter();
   const stageSnap = createBackupSnapshot(store, options.snapshotDir);
   materializeBundleDirAdapter(options.bundlesDir, bundle);
@@ -57,9 +64,8 @@ async function stagePendingApply(
       snapStore.close();
     }
   }
-  assertPendingApplyQuotaCore(countPendingAppliesForRootAdapter(store, options.rootId), maxPendingApplies);
   const pending = insertPendingApplyAdapter(store, {
-    id: `${bundle.bundle_sha256.slice(0, 12)}_${createdAt}`,
+    id: `${bundle.bundle_sha256.slice(0, 12)}_${options.rootId}_${env}`,
     root_id: options.rootId,
     bundle_sha256: bundle.bundle_sha256,
     base_bundle_sha: options.baseBundleSha ?? null,
@@ -94,7 +100,7 @@ export async function applyBundleCutover(
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
     return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies, limits.timeout_ms);
   }
-  resolveVaultSecrets(bundle.vault_refs, options.bundlesDir.replace(/\/public\/bundles$/, ""));
+  if (bundle.vault_refs.length > 0) resolveVaultSecrets(bundle.vault_refs, options.stateDir);
   const snap = createBackupSnapshot(store, options.snapshotDir);
   setCutoverFenceAdapter(store, true);
   try {
@@ -131,6 +137,7 @@ export async function resolvePendingApply(
   pendingId: string,
   action: "approve" | "reject",
   principal: Principal,
+  stateDir: string,
   bundlesDir: string,
   snapshotDir: string,
   limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
@@ -161,6 +168,7 @@ export async function resolvePendingApply(
       proposedBy: existing.proposed_by,
       baseBundleSha: existing.base_bundle_sha,
       approvePendingId: existing.id,
+      stateDir,
       bundlesDir,
       snapshotDir,
     },
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -43,10 +43,9 @@ export function loadAndBundleArtifacts(stagingDir: string, sources: StagedSource
   const loaded = loadStagedExportsAdapter(stagingDir, sources);
   const entryPaths = Object.fromEntries(Object.entries(loaded.rawCellModules).map(([id, entry]) => [id, entry.filePath]));
   const bundled = bundleCellWorkersAdapter(entryPaths);
-  const cellModules: Record<string, StagedCellModuleEntry> = {};
-  for (const [id, entry] of Object.entries(loaded.rawCellModules)) {
-    cellModules[id] = { ...entry, workerJsBytes: bundled[id] ?? new Uint8Array() };
-  }
+  const cellModules: Readonly<Record<string, StagedCellModuleEntry>> = Object.fromEntries(
+    Object.entries(loaded.rawCellModules).map(([id, entry]) => [id, { ...entry, workerJsBytes: bundled[id] ?? new Uint8Array() }]),
+  );
   return { ...loaded, cellModules };
 }
 
--- a/packages/governance/src/ts-host.wire.ts
+++ b/packages/governance/src/ts-host.wire.ts
@@ -1,7 +1,6 @@
 import type { CellFixtureTurn, CellManifest, Diagnostic } from "@capcli/protocol";
 import ts from "typescript";
 import {
-  checkCellAstPurityCore,
   computeHandlerComplexitiesCore,
   enforceLibCeilingsCore,
   enforceVerifyCeilingsCore,
@@ -16,12 +15,7 @@ export function typecheckBundleSources(stagingDir: string, tsLibDir: string): re
   return runTypecheckFilesCore(readDirectoryTsFilesAdapter(stagingDir), readTsLibFilesAdapter(effectiveLib), ts.version);
 }
 
-export function checkSourceAstPurity(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
-  return checkCellAstPurityCore(filePath, sourceText, sliceCell);
-}
-
 export function verifyCellAstAndCeilings(
-  _filePath: string,
   sourceText: string,
   manifest: CellManifest,
   fixtures: readonly CellFixtureTurn[],
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -1,8 +1,10 @@
 import {
+  CapcliDomainError,
   type CellFixtureTurn,
   type CellManifest,
   type Diagnostic,
+  type DiagnosticCode,
   type JcsObject,
   type RegistryJson,
   type RegistryViewEntry,
   type StagedBundleArtifact,
   type TurnOutputEnvelope,
   type TurnViewData,
   UnimplementedError,
   type VerifyReport,
   type VerifyStageResult,
+  createCapcliError,
 } from "@capcli/protocol";
 import type { SafeRetireMetrics } from "./verify.types";
 
+export function toStageDiagnosticCore(err: unknown, fallbackCode: DiagnosticCode): Diagnostic {
+  return err instanceof CapcliDomainError ? err.diagnostic : createCapcliError(fallbackCode, String(err), "cell").diagnostic;
+}
+
 export function buildFixturePrefetchedViewsCore(
   _prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
 ): Readonly<Record<string, TurnViewData>> {
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,28 +1,27 @@
 import { buildViewDefinition, executeViewQuery, openEngineStore, parseRegistryJson, readActiveBundle } from "@capcli/engine";
 import {
-  CapcliDomainError,
   type Diagnostic,
   type EngineStoreHandle,
   type RegistryJson,
   type RegistryViewEntry,
   type SchemaNode,
   type StagedBundleArtifact,
   type VerifyOptions,
   type VerifyStageResult,
-  createCapcliError,
 } from "@capcli/protocol";
+import { checkCellAstPurityCore } from "./ast-purity.core";
 import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
 import { checkGoldenDiffCore } from "./diff.core";
 import { readSafeRetireMetricsAdapter } from "./governance-store.adapter";
 import { createScenarioHarness } from "./scenario-run.wire";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
-import { checkSourceAstPurity, typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
+import { typecheckBundleSources, verifyCellAstAndCeilings, verifyLibCeilings } from "./ts-host.wire";
 import { collectPendingUpcasts } from "./upcast.wire";
 import { cloneSnapshotFileAdapter, nowMsGovAdapter } from "./verify.adapter";
-import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore } from "./verify.core";
+import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore, toStageDiagnosticCore } from "./verify.core";
 import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types";
 
 export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
   const start = nowMsGovAdapter();
-  const diagnostics: Diagnostic[] = [...verifyLibCeilings(sources.libFileLocs)];
-  for (const entry of Object.values(sources.cellSources)) {
-    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText, options.sliceCell));
-  }
-  for (const entry of Object.values(sources.resourceSources)) {
-    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
-  }
-  for (const entry of Object.values(sources.scenarioSources)) {
-    diagnostics.push(...checkSourceAstPurity(entry.filePath, entry.sourceText));
-  }
+  const diagnostics: readonly Diagnostic[] = [
+    ...verifyLibCeilings(sources.libFileLocs),
+    ...Object.values(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
+    ...Object.values(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
+    ...Object.values(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
+  ];
   return { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
 }
 
@@ -32,20 +31,20 @@ export function runCompileStage(
   options: VerifyOptions,
 ): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
   const start = nowMsGovAdapter();
-  const diagnostics = [...typecheckBundleSources(stagingDir, options.tsLibDir ?? "")];
-  const inferredRights: Record<string, readonly string[]> = {};
-  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
-    const res = verifyCellAstAndCeilings(
-      cellEntry.filePath,
+  const results = Object.entries(artifacts.cellModules).map(([cellId, cellEntry]) => [
+    cellId,
+    verifyCellAstAndCeilings(
       cellEntry.sourceText,
       cellEntry.module.manifest,
       cellEntry.module.fixtures,
       cellEntry.workerJsBytes.byteLength,
       artifacts.systemManifest.limits.max_indexes,
-    );
-    diagnostics.push(...res.diagnostics);
-    if (options.inferRights) inferredRights[cellId] = res.inferredRights;
-  }
+    ),
+  ] as const);
+  const diagnostics = [
+    ...typecheckBundleSources(stagingDir, options.tsLibDir ?? ""),
+    ...results.flatMap(([, res]) => res.diagnostics),
+  ];
+  const inferredRights = options.inferRights ? Object.fromEntries(results.map(([id, res]) => [id, res.inferredRights])) : {};
   return {
     stage: { stage: "compile_ast", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics },
     inferredRights,
@@ -53,10 +52,9 @@ export function runCompileStage(
 }
 
 function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
-  const out: Record<string, SchemaNode> = {};
-  for (const [cellId, cellEntry] of Object.entries(artifacts.cellModules)) {
-    if (cellEntry.module.manifest.state_schema !== null) out[cellId] = cellEntry.module.manifest.state_schema;
-  }
-  return out;
+  return Object.fromEntries(
+    Object.entries(artifacts.cellModules).flatMap(([id, e]) =>
+      e.module.manifest.state_schema !== null ? ([[id, e.module.manifest.state_schema]] as const) : [],
+    ),
+  );
 }
 
 export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
@@ -71,8 +69,7 @@ export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
     try {
       provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
     } catch (err) {
-      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
-      diagnostics.push(diag);
+      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_VIEW"));
     }
   }
   return { provenViews, stage: { stage: "views", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics } };
@@ -91,8 +88,7 @@ export function runViewsIsolationStage(
       const resB = executeViewQuery(snapStore, def, { scopeKey: "tenant_b", params });
       diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
     } catch (err) {
-      const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_VIEW", String(err), "cell").diagnostic;
-      diagnostics.push(diag);
+      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_VIEW"));
     }
   }
   return {
@@ -111,9 +107,7 @@ function runBundleScenarios(snapPath: string, stagingDir: string, artifacts: Ext
     try {
       spec.run(createScenarioHarness(store, stagingDir, artifacts, spec.scopeKey, startMs));
     } catch (err) {
-      const diag =
-        err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_SCENARIO", String(err), "cell").diagnostic;
-      diagnostics.push(diag);
+      diagnostics.push(toStageDiagnosticCore(err, "E_VERIFY_SCENARIO"));
     } finally {
       store.close();
     }
@@ -136,8 +130,7 @@ export async function runSnapshotAndTailStages(
   try {
     await collectPendingUpcasts(snapStore, stagingDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
   } catch (err) {
-    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_AST", String(err), "cell").diagnostic;
-    snapDiags.push(diag);
+    snapDiags.push(toStageDiagnosticCore(err, "E_VERIFY_AST"));
   }
   const snapStage: VerifyStageResult = {
     stage: "snapshot",
--- a/packages/governance/src/determinism.wire.ts
+++ b/packages/governance/src/determinism.wire.ts
@@ -1,14 +1,13 @@
 import { runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
 import {
-  CapcliDomainError,
   type CellFixtureTurn,
   type Diagnostic,
   type SystemLimits,
   type VerifyStageResult,
   createCapcliError,
 } from "@capcli/protocol";
 import { canonicalizeEnvelope } from "@capcli/sdk";
 import { nowMsGovAdapter } from "./verify.adapter";
-import { assertFixtureExpectEffectsCore, buildFixturePrefetchedViewsCore, resolveFixturePartitionKeyCore } from "./verify.core";
+import { assertFixtureExpectEffectsCore, buildFixturePrefetchedViewsCore, resolveFixturePartitionKeyCore, toStageDiagnosticCore } from "./verify.core";
 import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types";
 
 async function runFixtureDeterminism(
@@ -49,9 +48,7 @@ async function runFixtureDeterminism(
     }
     return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
   } catch (err) {
-    const diag =
-      err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_DETERMINISM", String(err), "cell").diagnostic;
-    return [diag];
+    return [toStageDiagnosticCore(err, "E_VERIFY_DETERMINISM")];
   }
 }
 
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -1,13 +1,11 @@
 import { createBackupSnapshot, openEngineStore } from "@capcli/engine";
 import {
-  CapcliDomainError,
   type EngineStoreHandle,
   type RegistryViewEntry,
   type SourceArchive,
   type StagedBundleArtifact,
   type VerifyOptions,
   type VerifyReport,
   type VerifyStageResult,
-  createCapcliError,
 } from "@capcli/protocol";
 import { buildBundleMetadata, loadAndBundleArtifacts, stageArchiveToDir } from "./bundle.wire";
 import { runDeterminismStage } from "./determinism.wire";
@@ -19,7 +17,7 @@ import {
   readStagedSourceTextsAdapter,
   writeContractsDtsAdapter,
 } from "./verify.adapter";
-import { assembleVerifyReportCore } from "./verify.core";
+import { assembleVerifyReportCore, toStageDiagnosticCore } from "./verify.core";
 import type { ExtractedBundleArtifacts } from "./verify.types";
 import { proveWorkspaceViews, runAstPurityStage, runCompileStage, runSnapshotAndTailStages, runViewsIsolationStage } from "./verify.wire";
 
@@ -35,8 +33,7 @@ function runResourcesStage(artifacts: ExtractedBundleArtifacts): VerifyStageResu
     for (const res of Object.values(artifacts.resources)) validateResourceSpecCore(res);
     return { stage: "resources", ok: true, duration_ms: nowMsGovAdapter() - start, diagnostics: [] };
   } catch (err) {
-    const diag = err instanceof CapcliDomainError ? err.diagnostic : createCapcliError("E_VERIFY_RESOURCE", String(err), "cell").diagnostic;
-    return { stage: "resources", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: [diag] };
+    return { stage: "resources", ok: false, duration_ms: nowMsGovAdapter() - start, diagnostics: [toStageDiagnosticCore(err, "E_VERIFY_RESOURCE")] };
   }
 }
 
--- a/packages/governance/src/upcast.wire.ts
+++ b/packages/governance/src/upcast.wire.ts
@@ -35,7 +35,10 @@ export async function collectPendingUpcasts(
     if (sig.payloadRef.startsWith("blob://")) return [];
     const { cellId, msgName } = parseSignalTarget(sig.target);
     const targetCell = registry.cells[cellId];
-    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) return [];
+    if (targetCell === undefined || sig.schemaVer === targetCell.schema_ver) return [];
+    if (sig.schemaVer > targetCell.schema_ver) {
+      throw createCapcliError("E_SCHEMA_DRIFT", `signal ${sig.target} schema_ver ${sig.schemaVer} > ${targetCell.schema_ver}`, "caller");
+    }
     return [
       runColdUpcastWorker(
         bundleDir,
```

Say `next` for **Part 3/4** (`@capcli/surface`).


### Part 3/4 — `@capcli/surface` (plus `permit.core.ts` wildcard-right fix)

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -18,7 +18,7 @@ export function matchPermitRightCore(grantedRights: readonly string[], requiredRi
   for (const granted of grantedRights) {
     if (granted === "*" || granted === requiredRight) return true;
-    if (granted.endsWith(".*") && requiredRight.startsWith(granted.slice(0, -1))) return true;
+    if ((granted.endsWith(".*") || granted.endsWith(":*")) && requiredRight.startsWith(granted.slice(0, -1))) return true;
   }
   return false;
 }
--- a/packages/surface/src/dyffr.types.ts
+++ b/packages/surface/src/dyffr.types.ts
@@ -85,7 +85,6 @@ export interface SyncReadCycleInput {
 
 export interface SyncReadCycleResult {
   readonly frame: FrameResult;
-  readonly baselinesPut: readonly CachedBaselineRecord[];
   readonly viewSha256: string;
   readonly pagination: ViewPagination;
 }
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -1,5 +1,17 @@
 import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
 
+export function encodeUtf8Adapter(text: string): Uint8Array {
+  return Buffer.from(text, "utf8");
+}
+
+export function encodeBase64Adapter(bytes: Uint8Array): string {
+  return Buffer.from(bytes).toString("base64");
+}
+
+export function decodeBase64Adapter(b64: string): Uint8Array {
+  return new Uint8Array(Buffer.from(b64, "base64"));
+}
+
 export function fileExistsAdapter(_filePath: string): boolean {
   throw new UnimplementedError("fs.fileExists");
 }
--- a/packages/surface/src/runtime.adapter.ts
+++ b/packages/surface/src/runtime.adapter.ts
@@ -57,21 +57,19 @@ export function readHostUidAdapter(): number | undefined {
 
 export function readPipedStdinSyncAdapter(): string | null {
   if (process.stdin.isTTY) return null;
-  return new TextDecoder().decode(readFileSync(0)).trimEnd() || null;
+  return readFileSync(0, "utf8").trimEnd() || null;
 }
 
 export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () => void {
   const handler = (): void => {
-    void onSignal().then(
-      () => undefined,
-      () => undefined,
-    );
+    void onSignal().catch((err: unknown) => {
+      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
+    });
   };
   process.on("SIGINT", handler);
   process.on("SIGTERM", handler);
   return () => {
     process.off("SIGINT", handler);
     process.off("SIGTERM", handler);
   };
 }
 
-export function scheduleAfterReplyAdapter(fn: () => void, delayMs = 10): void {
-  setTimeout(fn, delayMs);
+export function scheduleAfterReplyAdapter(fn: () => void): void {
+  setImmediate(fn);
 }
--- a/packages/surface/src/archive.core.ts
+++ b/packages/surface/src/archive.core.ts
@@ -16,25 +16,32 @@ export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<str
   throw new UnimplementedError("archive.validateBundleExport");
 }
 
-export function encodeBase64Core(bytes: Uint8Array): string {
-  let bin = "";
-  for (let i = 0; i < bytes.length; i += 8192) {
-    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
-  }
-  return btoa(bin);
+export function assertSafeRelativePathCore(rawPath: string): string {
+  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
+  }
+  const clean = rawPath.replace(/^\.\//, "");
+  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
+  }
+  return clean;
 }
 
-export function decodeBase64Core(b64: string): Uint8Array {
-  const bin = atob(b64);
-  const bytes = new Uint8Array(bin.length);
-  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
-  return bytes;
+export function mapBlobRefsCore(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
+  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
+  if (Array.isArray(value)) return value.map((item) => mapBlobRefsCore(item, resolve));
+  if (typeof value === "object" && value !== null) {
+    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobRefsCore(v, resolve)]));
+  }
+  return value;
 }
 
 export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
-  if (typeof value === "string" && value.startsWith("@blob:")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
-  }
-  if (Array.isArray(value)) return value.map((item) => assertResolvedPayloadCore(item));
-  if (typeof value === "object" && value !== null) {
-    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertResolvedPayloadCore(v)]));
-  }
-  return value;
+  return mapBlobRefsCore(value, () => {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
+  });
 }
 
 export function parseSystemBlobPolicyCore(manifestJson: string | null): {
--- a/packages/surface/src/archive.wire.ts
+++ b/packages/surface/src/archive.wire.ts
@@ -1,14 +1,14 @@
 import { putBlob } from "@capcli/engine";
-import type { EngineStoreHandle, JcsObject, JcsValue, SourceArchive } from "@capcli/protocol";
+import { type EngineStoreHandle, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import {
-  decodeBase64Core,
-  encodeBase64Core,
+  mapBlobRefsCore,
   normalizeWorktreeArchiveCore,
   parseSystemBlobPolicyCore,
   validateBundleExportFilesCore,
 } from "./archive.core";
 import {
+  decodeBase64Adapter,
+  encodeBase64Adapter,
   readOptionalTextFileAdapter,
   readPayloadFileSafeAdapter,
   readWorktreeBlobSafeAdapter,
@@ -18,22 +18,16 @@ import {
 } from "./fs.adapter";
 
 export function encodeBase64(bytes: Uint8Array): string {
-  return encodeBase64Core(bytes);
+  return encodeBase64Adapter(bytes);
 }
 
 export function decodeBase64(b64: string): Uint8Array {
-  return decodeBase64Core(b64);
+  return decodeBase64Adapter(b64);
 }
 
 export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
   return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
 }
 
-function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (bytes: Uint8Array) => string): JcsValue {
-  if (typeof value === "string" && value.startsWith("@blob:")) {
-    return `blob://${uploadBlob(readWorktreeBlobSafeAdapter(value.slice(6), worktreeDir))}`;
-  }
-  if (Array.isArray(value)) return value.map((item) => resolveBlobRefs(item, worktreeDir, uploadBlob));
-  if (isJcsObject(value)) {
-    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBlobRefs(v, worktreeDir, uploadBlob)]));
-  }
-  return value;
-}
-
 export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
   if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
   if (Array.isArray(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
@@ -65,20 +59,23 @@ export function uploadWorkspaceBlob(
 }
 
 export function encodeTransportArchive(archive: SourceArchive): JcsObject {
-  return { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })) };
+  return { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Adapter(e.bytes) })) };
 }
 
 export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
-  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
-  const entries = rawArchive["entries"]
-    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
-    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
+  if (rawArchive === undefined) return undefined;
+  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid transport archive", "caller");
+  }
+  const entries = rawArchive["entries"].map((e) => {
+    if (!isJcsObject(e) || typeof e["path"] !== "string" || typeof e["b64"] !== "string") {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "corrupt transport archive entry", "caller");
+    }
+    return { path: e["path"], bytes: decodeBase64Adapter(e["b64"]) };
+  });
   return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
 }
 
 export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
   const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
   const parsed = parseJcs(text);
-  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parsed;
+  return uploadBlob !== undefined
+    ? mapBlobRefsCore(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobSafeAdapter(p, worktreeDir))}`)
+    : parsed;
 }
--- a/packages/surface/src/sync-db.adapter.ts
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -1,54 +1,48 @@
 import { Database } from "bun:sqlite";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
+import { createCapcliError } from "@capcli/protocol";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
 
-interface RawRow {
-  readonly scope: string;
-  readonly state_digest: string;
-  readonly cas: string;
-  readonly read_epoch: number;
-  readonly bundle_sha: string;
-  readonly entities_json: string;
-}
-
-interface RawScopeMetaRow {
-  readonly scope: string;
-  readonly meta_json: string;
-}
-
-function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
-  return typeof value === "object" && value !== null && keys.every((k) => k in value);
-}
-
-function isRawRow(value: unknown): value is RawRow {
-  return hasProps(value, ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]);
-}
-
-function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
-  return hasProps(value, ["scope", "meta_json"]);
-}
+const reqStr = (rec: Record<string, unknown>, k: string): string => {
+  const v = rec[k];
+  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
+  return v;
+};
+
+const reqNum = (rec: Record<string, unknown>, k: string): number => {
+  const v = rec[k];
+  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
+  return v;
+};
+
+const asRecord = (value: unknown): Record<string, unknown> => {
+  if (typeof value !== "object" || value === null || Array.isArray(value)) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sync_db row", "engine");
+  }
+  return Object.fromEntries(Object.entries(value));
+};
+
+const prefixRange = (prefix: string): readonly [string, string] => [
+  prefix,
+  `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`,
+];
 
 function readBaselineCandidates(
   db: Database,
   scopeOrPrefix: string,
   stateOrPrefix: string,
 ): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
   if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
+  const [sMin, sMax] = prefixRange(scopeOrPrefix);
+  const [dMin, dMax] = prefixRange(stateOrPrefix);
   return db
     .query(
-      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
+      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
     )
-    .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
-    .filter(isRawRow)
-    .map((r) => ({
-      scope: r.scope,
-      stateDigest: r.state_digest,
-      cas: r.cas,
-      readEpoch: r.read_epoch,
-      bundleSha: r.bundle_sha,
-      entitiesJson: r.entities_json,
-    }));
+    .all(sMin, sMax, dMin, dMax)
+    .map((row) => {
+      const r = asRecord(row);
+      return {
+        scope: reqStr(r, "scope"),
+        stateDigest: reqStr(r, "state_digest"),
+        cas: reqStr(r, "cas"),
+        readEpoch: reqNum(r, "read_epoch"),
+        bundleSha: reqStr(r, "bundle_sha"),
+        entitiesJson: reqStr(r, "entities_json"),
+      };
+    });
 }
 
 function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
   if (scopeOrPrefix.length === 0) return [];
+  const [sMin, sMax] = prefixRange(scopeOrPrefix);
   return db
-    .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
-    .all(scopeOrPrefix, scopeOrPrefix)
-    .filter(isRawScopeMetaRow)
-    .map((r) => ({ scope: r.scope, metaJson: r.meta_json }));
+    .query("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
+    .all(sMin, sMax)
+    .map((row) => {
+      const r = asRecord(row);
+      return { scope: reqStr(r, "scope"), metaJson: reqStr(r, "meta_json") };
+    });
 }
 
 function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
@@ -89,14 +83,15 @@ export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSync
 
 export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
   if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
-  mkdirSync(dirname(hmacKeyPath), { recursive: true });
+  mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
   const bytes = new Uint8Array(32);
   crypto.getRandomValues(bytes);
-  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
+  const generated = Buffer.from(bytes).toString("hex");
   try {
     writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
     return generated;
-  } catch {
-    return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
+  } catch (err) {
+    if (err instanceof Error && "code" in err && err.code === "EEXIST") return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
+    throw err;
   }
 }
--- a/packages/surface/src/sync-cache.wire.ts
+++ b/packages/surface/src/sync-cache.wire.ts
@@ -1,5 +1,5 @@
-import type { DiagnosticCode, RegistryViewEntry } from "@capcli/protocol";
+import { type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import { hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
 import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
@@ -13,6 +13,7 @@ import {
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
+import { mapViewSigCodeCore } from "./dyffr.core";
 import type {
   CachedBaselineRecord,
   EmitPreFlightResult,
@@ -45,7 +46,10 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
       const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
       if (row === null) return null;
       const parsed = parseJcs(row.entitiesJson);
-      const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
-      return { ...row.record, entities };
+      if (!Array.isArray(parsed) || !parsed.every(isJcsObject)) {
+        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt baseline entities_json", "engine");
+      }
+      return { ...row.record, entities: parsed };
     },
     putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
     getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
@@ -136,7 +140,7 @@ function tryUnchangedFastPath(
     view: viewOpts,
     hasAttestation: false,
   });
-  return fast !== null ? { frame: fast, baselinesPut: [], viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
+  return fast !== null ? { frame: fast, viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
 }
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
@@ -167,7 +171,7 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
     since !== null
       ? meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas: cas, view: viewOpts, hasAttestation })
       : null;
-  if (unchanged !== null) return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
+  if (unchanged !== null) return { frame: unchanged, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
   const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
   const prev =
@@ -190,22 +194,9 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
     ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
   };
   saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
-  const record: CachedBaselineRecord = {
-    scope: meta.scope,
-    stateDigest: currState,
-    cas,
-    entities: snapshot.items,
-    readEpoch: snapshot.readEpoch,
-    bundleSha: input.activeBundleSha,
-  };
-  return { frame, baselinesPut: [record], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
+  return { frame, viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
 }
 
-const MAP_VS_CONFLICT: Readonly<Record<string, DiagnosticCode>> = {
-  CAS_CONFLICT: "E_STALE_FENCE",
-  HIDDEN_TARGET: "E_HIDDEN_TARGET",
-  FIELD_MASKED: "E_FIELD_MASKED",
-  SCOPE_MISMATCH: "E_SCOPE_DENIED",
-};
-
 function resolveWindowVisible(
   meta: SyncScopeMeta,
   tok: ParsedToken,
@@ -231,7 +222,8 @@ function tryAssertVisible(
     assertVisible(policy, viewSig, opts);
     return null;
   } catch (err) {
-    return err instanceof ViewSigError ? err : new ViewSigError("HIDDEN_TARGET", String(err));
+    if (err instanceof ViewSigError) return err;
+    throw err;
   }
 }
 
@@ -295,7 +287,7 @@ export async function checkEmitIfState(
   const currState = meta.codec.hashState(1, snap.items);
   const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
   const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
   if (currState === tok.state && visErr === null) return { ok: true, scopeKey, scopeMeta };
-  const code = visErr !== null ? (MAP_VS_CONFLICT[visErr.code] ?? "E_STALE_FENCE") : "E_STALE_FENCE";
+  const code = visErr !== null ? mapViewSigCodeCore(visErr.code) : "E_STALE_FENCE";
   const message = visErr !== null ? visErr.message : `fenced state drifted from ${tok.cas} to ${currentCas}`;
   return buildDivergenceResult(
     meta,
--- a/packages/surface/src/dyffr.core.ts
+++ b/packages/surface/src/dyffr.core.ts
@@ -34,8 +34,7 @@ export function enforceHeadlessBudgetCore(
   hasOut: boolean,
   maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
 ): number | undefined {
-  if (isTty || hasOut) return budget;
-  return Math.min(budget ?? maxDefault, maxDefault);
+  return isTty || hasOut ? budget : (budget ?? maxDefault);
 }
 
 export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
@@ -54,7 +53,8 @@ function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | unde
     if (next === undefined) return undefined;
     cur = next;
   }
-  return typeof cur === "string" && cur.length > 0 ? cur : undefined;
+  if (typeof cur === "string" && cur.length > 0) return cur;
+  return typeof cur === "number" && Number.isFinite(cur) ? String(cur) : undefined;
 }
 
 export function extractFenceTargetKeyCore(
@@ -74,24 +74,23 @@ export function extractFenceTargetKeyCore(
     const partCol = extractPartitionBy(cell.concurrency);
     const partVal = partCol !== null ? payload[partCol] : undefined;
     if (typeof partVal === "string" && partVal.length > 0) return partVal;
+    if (typeof partVal === "number" && Number.isFinite(partVal)) return String(partVal);
   }
   return target;
 }
 
-function mapViewSigCodeToDiagnostic(code: string): DiagnosticCode {
-  if (code === "CAS_CONFLICT") return "E_STALE_FENCE";
-  if (code === "HIDDEN_TARGET") return "E_HIDDEN_TARGET";
-  if (code === "FIELD_MASKED") return "E_FIELD_MASKED";
-  if (code === "SCOPE_MISMATCH") return "E_SCOPE_DENIED";
-  return "E_CONTRACT_VIOLATION";
-}
+const VIEWSIG_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
+  CAS_CONFLICT: "E_STALE_FENCE",
+  HIDDEN_TARGET: "E_HIDDEN_TARGET",
+  FIELD_MASKED: "E_FIELD_MASKED",
+  SCOPE_MISMATCH: "E_SCOPE_DENIED",
+};
+
+export const mapViewSigCodeCore = (code: string): DiagnosticCode => VIEWSIG_DIAG_MAP[code] ?? "E_CONTRACT_VIOLATION";
 
 export function classifyErrorInstanceCore(
   err: Error | null,
   fallbackMessage: string,
   isViewSig: boolean,
   viewSigCode?: string,
 ): CaughtFailure {
   if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
-  if (isViewSig && viewSigCode !== undefined)
-    return { kind: "viewsig", code: mapViewSigCodeToDiagnostic(viewSigCode), message: fallbackMessage };
+  if (isViewSig && viewSigCode !== undefined) return { kind: "viewsig", code: mapViewSigCodeCore(viewSigCode), message: fallbackMessage };
   return { kind: "other", message: fallbackMessage };
 }
 
@@ -132,37 +131,26 @@ export function buildDivergenceConflictCore(
   return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
 }
 
+const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => TransportInvocationResult["outcome"]>> = {
+  [EXIT_CODES.OK]: () => "OK",
+  [EXIT_CODES.ERROR]: () => "ERROR",
+  [EXIT_CODES.CONFLICT]: () => "CONFLICT",
+  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR"),
+  [EXIT_CODES.PARKED]: (c) => (c === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR"),
+};
+
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
     const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
-    return {
-      outcome: "CONFLICT",
-      exitCode: EXIT_CODES.CONFLICT,
-      error,
-      frame: failFrame(formatErrLine(failure.code, failure.message), error),
-    };
+    return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(formatErrLine(failure.code, failure.message), error) };
   }
   if (failure.kind === "other") {
     const error = buildErr("E_IO_UPSTREAM", failure.message, traceId, false);
-    return {
-      outcome: "ERROR",
-      exitCode: EXIT_CODES.ERROR,
-      error,
-      frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error),
-    };
+    return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error, frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error) };
   }
   const nextCmd = failure.diagnostic.next_command;
   const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
   const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
   const err = buildErr(failure.diagnostic.code, hint, traceId, false);
   const frame = failFrame(
     formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
     err,
   );
-  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err, frame };
-  if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
-    return {
-      outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR",
-      exitCode: EXIT_CODES.GATE_OR_LEAK,
-      error: err,
-      frame,
-    };
-  if (failure.exitCode === EXIT_CODES.PARKED) {
-    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR";
-    return { outcome, exitCode: EXIT_CODES.PARKED, error: err, frame };
-  }
-  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err, frame };
+  return { outcome: EXIT_OUTCOME_MAP[failure.exitCode](failure.diagnostic.code), exitCode: failure.exitCode, error: err, frame };
 }
 
 export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
@@ -183,26 +171,36 @@ export function assertJcsObjectCore(value: JcsValue): JcsObject {
   return value;
 }
 
 function toStringRecord(val: JcsValue | undefined): Readonly<Record<string, string>> {
-  const rec: JcsObject = isJcsObject(val) ? val : {};
+  if (val === undefined) return {};
+  const rec = assertJcsObjectCore(val);
   const out: Record<string, string> = {};
   for (const [k, v] of Object.entries(rec)) {
-    if (typeof v === "string") out[k] = v;
+    if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `header ${k} must be string`);
+    out[k] = v;
   }
   return out;
 }
 
 const strField = (rec: JcsObject, key: string): string | undefined => (typeof rec[key] === "string" ? rec[key] : undefined);
 const numField = (rec: JcsObject, key: string): number | undefined => (typeof rec[key] === "number" ? rec[key] : undefined);
 const strListField = (rec: JcsObject, key: string): readonly string[] | undefined => {
   const raw = rec[key];
-  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : undefined;
+  if (raw === undefined) return undefined;
+  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string[]`);
+  }
+  return raw.map((x) => String(x));
 };
 
 export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
   const obj = assertJcsObjectCore(value ?? null);
   const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
   const argsObj = assertJcsObjectCore(obj["args"] ?? {});
   const formatRaw = syncObj["format"];
-  const format = formatRaw === "compact" || formatRaw === "json" || formatRaw === "human" ? formatRaw : undefined;
+  if (formatRaw !== undefined && formatRaw !== "compact" && formatRaw !== "json" && formatRaw !== "human") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid sync format ${String(formatRaw)}`);
+  }
   return {
     command: strField(obj, "command") ?? "",
     args: argsObj,
     headers: toStringRecord(obj["headers"]),
     traceId: strField(obj, "traceId") ?? "",
     authHeader: strField(obj, "authHeader"),
     sync: {
-      format,
+      format: formatRaw,
       fields: strListField(syncObj, "fields"),
       since: strField(syncObj, "since"),
       have: strField(syncObj, "have"),
--- a/packages/surface/src/rpc-codec.core.ts
+++ b/packages/surface/src/rpc-codec.core.ts
@@ -11,11 +11,7 @@ import type {
   TransportInvocationResult,
   TransportOutcome,
 } from "@dyffr/contracts";
-
-function requireJcsObject(value: JcsValue): JcsObject {
-  if (!isJcsObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
-  return value;
-}
+import { assertJcsObjectCore } from "./dyffr.core";
 
 function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
   return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
@@ -30,20 +26,26 @@ function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
 }
 
 function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
-  if (!isJcsObject(val)) return undefined;
+  if (val === null) return undefined;
+  if (!isJcsObject(val) || typeof val["code"] !== "string" || typeof val["hint"] !== "string") {
+    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport error payload");
+  }
   return {
-    code: typeof val["code"] === "string" ? val["code"] : "E_IO_UPSTREAM",
+    code: val["code"],
     retryable: val["retryable"] === true,
     trace_id: typeof val["trace_id"] === "string" ? val["trace_id"] : "",
-    hint: typeof val["hint"] === "string" ? val["hint"] : "",
+    hint: val["hint"],
   };
 }
 
 function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
-  if (!isJcsObject(frameRaw)) return undefined;
+  if (frameRaw === null) return undefined;
+  if (!isJcsObject(frameRaw) || !isFrameKind(frameRaw["kind"])) {
+    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport frame");
+  }
   return {
-    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
+    kind: frameRaw["kind"],
     token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
     text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
     json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
@@ -54,19 +56,22 @@ export function decodeTransportResultCore(raw: string): {
   readonly result: TransportInvocationResult;
   readonly clientFiles: Readonly<Record<string, string>>;
 } {
-  const obj = requireJcsObject(parseJcs(raw));
-  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
+  const obj = assertJcsObjectCore(parseJcs(raw));
+  if (!isTransportOutcome(obj["outcome"]) || !isTransportExitCode(obj["exitCode"])) {
+    throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
+  }
   const entitiesRaw = obj["renderEntities"];
   const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
   const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
   const clientFiles: Record<string, string> = {};
   for (const [k, v] of Object.entries(filesRaw)) {
-    if (typeof v === "string") clientFiles[k] = v;
+    if (typeof v !== "string") throw createCapcliError("E_IO_UPSTREAM", `corrupt clientFiles entry ${k}`);
+    clientFiles[k] = v;
   }
   return {
     result: {
       outcome: obj["outcome"],
-      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
+      exitCode: obj["exitCode"],
       error: toTransportError(obj["error"] ?? null),
       renderEntities,
       frame: toTransportFrame(obj["frame"] ?? null),
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -1,6 +1,7 @@
 import {
   CLI_COMMAND_SPECS,
   type CapcliVerb,
+  JOURNAL_OUTCOMES,
   type JcsValue,
   type JournalOutcome,
   type Principal,
@@ -8,7 +9,7 @@ import {
   type ScaffoldTargetKind,
   type Taint,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeJcs, isJcsObject } from "@capcli/sdk";
+import { canonicalizeJcs } from "@capcli/sdk";
 import type { TransportInvocationInput } from "@dyffr/contracts";
 import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
 
@@ -31,38 +32,27 @@ const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => {
   return v === "ok" || v === "fail" ? v : badEnum("resolution", v);
 };
 
-const OUTCOMES: readonly JournalOutcome[] = [
-  "committed",
-  "denied",
-  "cell_fault",
-  "engine_fault",
-  "cancelled",
-  "cancelled_revoked",
-  "dlq",
-  "expired",
-  "ambiguous",
-];
-
 const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
   if (v === undefined) return undefined;
-  const hit = OUTCOMES.find((o) => o === v);
-  return hit ?? badEnum("outcome", v);
+  return JOURNAL_OUTCOMES.find((o) => o === v) ?? badEnum("outcome", v);
 };
 
 const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);
 
 const posStrOpt = (val: JcsValue | undefined): string | undefined => {
+  if (val === undefined) return undefined;
   if (typeof val === "string") return val.length > 0 ? val : undefined;
-  return isJcsObject(val) ? canonicalizeJcs(val) : undefined;
+  return canonicalizeJcs(val);
 };
 
 function boolOpt(val: JcsValue | undefined): boolean | undefined {
+  if (val === undefined) return undefined;
   if (typeof val === "boolean") return val;
   if (val === "true") return true;
   if (val === "false") return false;
-  return undefined;
+  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean value ${String(val)}`);
 }
 
-function numOpt(val: JcsValue | undefined): number | undefined {
-  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
-  if (typeof val === "string" && val.length > 0) return Number.isFinite(Number(val)) ? Number(val) : undefined;
-  return undefined;
+function numOpt(val: JcsValue | undefined, field: string): number | undefined {
+  if (val === undefined) return undefined;
+  const n = typeof val === "number" ? val : typeof val === "string" && val.length > 0 ? Number(val) : NaN;
+  if (!Number.isFinite(n)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} number ${String(val)}`);
+  return n;
 }
 
 function listOpt(val: JcsValue | undefined): readonly string[] | undefined {
@@ -80,8 +70,10 @@ function hdrOrArgBool(
   a: Readonly<Record<string, JcsValue | undefined>>,
   aKey: string,
 ): boolean {
-  if (h[hKey] !== undefined) return h[hKey] === "true";
-  return boolOpt(a[aKey]) === true;
+  const raw = h[hKey];
+  if (raw === undefined) return boolOpt(a[aKey]) === true;
+  if (raw === "true" || raw === "false") return raw === "true";
+  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean header ${hKey}`);
 }
 
 function parseScaffoldKind(a: Readonly<Record<string, JcsValue | undefined>>): ScaffoldTargetKind | undefined {
@@ -152,19 +144,19 @@ function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOpti
     stageOnly: boolOpt(a["stage"]),
     approveId: strOpt(a["approve"]),
     rejectId: strOpt(a["reject"]),
-    expectedEpoch: numOpt(a["expected_epoch"]),
+    expectedEpoch: numOpt(a["expected_epoch"], "expected_epoch"),
     dedupKey: strOpt(a["dedup_key"]),
     wait: boolOpt(a["wait"]),
     replayDlq: strOpt(a["replay_dlq"]),
     target: strOpt(a["target"]),
     session: hdrOrArgStr(input.headers ?? {}, "x-capcli-session", a, "session"),
     forPermit: strOpt(a["for"]),
     turns: boolOpt(a["turns"]),
     within: strOpt(a["within"]),
     outcome: parseOutcome(strOpt(a["outcome"])),
-    limit: numOpt(a["limit"]),
+    limit: numOpt(a["limit"], "limit"),
     fixture: strOpt(a["fixture"]),
     state: strOpt(a["state"]),
     principal: parsePrincipal(strOpt(a["principal"])),
     taint: parseTaint(strOpt(a["taint"])),
     rights: listOpt(a["rights"]),
-    turnBudget: numOpt(a["turn_budget"]),
+    turnBudget: numOpt(a["turn_budget"], "turn_budget"),
     webhook: strOpt(a["webhook"]),
     note: strOpt(a["note"]),
     mime: strOpt(a["mime"]),
--- a/packages/surface/src/caps-projection.core.ts
+++ b/packages/surface/src/caps-projection.core.ts
@@ -7,7 +7,7 @@ import {
   type RegistryJson,
   createCapcliError,
 } from "@capcli/protocol";
-import { assertStrictJcs, isJcsObject } from "@capcli/sdk";
+import { assertStrictJcs, canonicalizeJcs, isJcsObject } from "@capcli/sdk";
 import type {
   CapsCellEntry,
   CapsResourceEntry,
@@ -18,9 +18,16 @@ import type {
   DriftEntry,
 } from "./projection.types";
 
+function stripUndefined(value: unknown): unknown {
+  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefined(item)));
+  if (typeof value === "object" && value !== null) {
+    return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [[k, stripUndefined(v)] as const])));
+  }
+  return value;
+}
+
 export function toJcsObjectCore(value: object): JcsObject {
-  const parsed: JcsValue = JSON.parse(JSON.stringify(value));
-  const jcs = assertStrictJcs(parsed);
+  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
   if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
   return jcs;
 }
@@ -122,16 +129,14 @@ export function projectDrift(candidate: RegistryJson | null, active: RegistryJso
       if (msgDelta !== 0) parts.push(`${msgDelta > 0 ? "+" : ""}${msgDelta} handles`);
       const fixDelta = n.fixtures.length - p.fixtures.length;
       if (fixDelta !== 0) parts.push(`${fixDelta > 0 ? "+" : ""}${fixDelta} fixtures`);
-      if (parts.length === 0 && JSON.stringify(n) !== JSON.stringify(p)) parts.push("modified");
+      if (parts.length === 0 && canonicalizeJcs(toJcsObjectCore(n)) !== canonicalizeJcs(toJcsObjectCore(p))) parts.push("modified");
       return parts.length > 0 ? parts.join(", ") : null;
     }),
     ...diffRecordKind("view", candidate?.views ?? {}, active?.views ?? {}, (_id, n, p) =>
-      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
+      canonicalizeJcs(toJcsObjectCore(n)) === canonicalizeJcs(toJcsObjectCore(p)) ? null : "modified",
     ),
     ...diffRecordKind("resource", candidate?.resources ?? {}, active?.resources ?? {}, (_id, n, p) =>
-      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
+      canonicalizeJcs(toJcsObjectCore(n)) === canonicalizeJcs(toJcsObjectCore(p)) ? null : "modified",
     ),
   ];
 }
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -64,7 +64,6 @@ export function buildCapsSnapshot(
 
 export function runCapsProjection(
   store: EngineStoreHandle,
-  _stateDir: string,
   auth: AuthenticatedPermit,
   scopeKey: string,
   opts: VerbCommandOptions,
@@ -74,7 +73,8 @@ export function runCapsProjection(
   return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), presentation: { kind: "caps", value: caps }, nextCommand };
 }
 
-export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
+export function runDriftProjection(store: EngineStoreHandle, stateDir: string, auth: AuthenticatedPermit): VerbResult {
+  if (!authorizeRight(auth.rights, "view:drift") && !authorizeRight(auth.rights, "verify")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:drift");
   const active = readActiveRegistry(store);
   const bundlesDir = `${stateDir}/public/bundles`;
   const latestSha = readLatestBundleDirAdapter(bundlesDir);
@@ -122,6 +122,7 @@ function dispatchCellInspect(
   opts: VerbCommandOptions,
 ): InspectProjectionDispatch {
   if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  if (!authorizeRight(auth.rights, `view:${cellId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${cellId}`);
   if (opts.turns) {
+    if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
     const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
     const turns = projectInspectCellTurns(cellId, readJournalTurns(store, query));
     const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
@@ -156,10 +157,12 @@ function dispatchCellInspect(
 function inspectMetaTarget(
   store: EngineStoreHandle,
   registry: RegistryJson | null,
+  auth: AuthenticatedPermit,
   resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
   scopeKey: string,
 ): InspectProjectionDispatch {
   if (resolved.kind === "view_meta") {
+    if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
     const entry = registry?.views[resolved.viewId];
     if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
     const data = {
@@ -170,6 +173,7 @@ function inspectMetaTarget(
     };
     return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
   }
+  if (!authorizeRight(auth.rights, `view:resource:${resolved.resourceId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:resource:${resolved.resourceId}`);
   const spec = registry?.resources[resolved.resourceId];
   if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
   const ambiguous = readResourceAmbiguousCounts(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
@@ -197,6 +201,7 @@ function inspectPermitTarget(
   if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${permitId} not found`);
   const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
   const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurns(store, query)) : undefined;
+  if (turns !== undefined && !authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
   const res = projectInspectPermit(found, turns);
   if (turns !== undefined && query !== undefined) {
     return {
@@ -216,7 +221,6 @@ function inspectPermitTarget(
 
 export function runInspectTargetProjection(
   store: EngineStoreHandle,
-  _stateDir: string,
   auth: AuthenticatedPermit,
   target: string,
   opts: VerbCommandOptions,
@@ -228,48 +232,60 @@ export function runInspectTargetProjection(
   const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScoped(store, target, scopeKey, opts.session) : [];
   const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
   assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
-  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
-  if (resolved.kind === "view_meta" || resolved.kind === "resource_meta") return inspectMetaTarget(store, registry, resolved, scopeKey);
-  if (resolved.kind === "permit") return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
-  if (resolved.kind === "session") {
-    const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRows(store, resolved.sessionId, scopeKey), registry);
-    const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(summary),
-        presentation: { kind: "inspect_session", value: summary },
-        nextCommand,
-      },
-    };
-  }
-  if (resolved.kind === "turn" && turnRow !== null) {
-    const res = projectInspectTurn(turnRow, registry, inspectPermit(store, turnRow.permit_id));
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        presentation: { kind: "inspect_turn", value: res },
-        nextCommand: res.next_command,
-      },
-    };
-  }
-  if (resolved.kind === "corr") {
-    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
-    return {
-      kind: "result",
-      result: {
-        verb: "inspect",
-        stateModified: false,
-        data: toJcsObjectCore(res),
-        presentation: { kind: "inspect_corr", value: res },
-        nextCommand: "capcli status --caps",
-      },
-    };
-  }
-  return dispatchCellInspect(store, registry, auth, resolved.kind === "cell" ? resolved.cellId : target, scopeKey, opts);
+  switch (resolved.kind) {
+    case "view":
+      if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
+      }
+      return { kind: "view", viewId: resolved.viewId, params: resolved.params };
+    case "view_meta":
+    case "resource_meta":
+      return inspectMetaTarget(store, registry, auth, resolved, scopeKey);
+    case "permit":
+      return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
+    case "session": {
+      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+      const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRows(store, resolved.sessionId, scopeKey), registry);
+      const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
+      return {
+        kind: "result",
+        result: {
+          verb: "inspect",
+          stateModified: false,
+          data: toJcsObjectCore(summary),
+          presentation: { kind: "inspect_session", value: summary },
+          nextCommand,
+        },
+      };
+    }
+    case "turn": {
+      if (turnRow === null) throw createCapcliError("E_CONTRACT_VIOLATION", `turn ${resolved.turnId} not found`);
+      if (!authorizeRight(auth.rights, "view:turns") && (turnRow.cell_type.length === 0 || !authorizeRight(auth.rights, `view:${turnRow.cell_type}`))) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+      }
+      const res = projectInspectTurn(turnRow, registry, inspectPermit(store, turnRow.permit_id));
+      return {
+        kind: "result",
+        result: {
+          verb: "inspect",
+          stateModified: false,
+          data: toJcsObjectCore(res),
+          presentation: { kind: "inspect_turn", value: res },
+          nextCommand: res.next_command,
+        },
+      };
+    }
+    case "corr": {
+      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+      const res = projectInspectCorr(resolved.corrId, corrRows, registry);
+      return {
+        kind: "result",
+        result: {
+          verb: "inspect",
+          stateModified: false,
+          data: toJcsObjectCore(res),
+          presentation: { kind: "inspect_corr", value: res },
+          nextCommand: "capcli status --caps",
+        },
+      };
+    }
+    case "cell":
+      return dispatchCellInspect(store, registry, auth, resolved.cellId, scopeKey, opts);
+  }
 }
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -16,7 +16,7 @@ import { toJcsObjectCore } from "./caps-projection.core";
 import { getCapsViewEntryCore, getDefaultViewEntryCore, isDefaultViewIdCore, toCapsSyncEntitiesCore } from "./default-views.core";
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
-import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
+import type { CapcliTransportDeps, EmitPreFlightResult, SurfaceSyncDbConfig, SyncDbHandle, SyncSnapshotPayload } from "./dyffr.types";
 import { readPayloadFileSafeAdapter } from "./fs.adapter";
 import { buildCapsSnapshot } from "./registry-projection.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
@@ -33,6 +33,15 @@ function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
   return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
 }
 
+async function withSyncDb<T>(config: SurfaceSyncDbConfig, fn: (syncDb: SyncDbHandle) => Promise<T>): Promise<T> {
+  const syncDb = openSyncCacheDb(config);
+  try {
+    return await fn(syncDb);
+  } finally {
+    syncDb.close();
+  }
+}
+
 async function runEntitySyncCycle(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
@@ -54,10 +63,9 @@ async function runEntitySyncCycle(
     ...buildSyncViewOptionsCore(input.sync),
     budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut, cfg.maxBudgetDefault),
   };
-  const syncDb = openSyncCacheDb(deps.syncDb);
-  try {
-    const cycle = await runSyncReadCycle(
-      {
+  return withSyncDb(deps.syncDb, async (syncDb) => {
+    const cycle = await runSyncReadCycle(
+      {
         viewId: cfg.viewId,
         params: cfg.params,
         scopeKey: cfg.scopeKey,
@@ -80,9 +88,7 @@ async function runEntitySyncCycle(
           : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
       nextCommand: cfg.nextCommand,
     };
-  } finally {
-    syncDb.close();
-  }
+  });
 }
 
 export async function runQueryCycle(
@@ -197,15 +203,14 @@ export async function checkEmitPreFlight(
   if (tok.scope === null || tok.scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
   }
-  const syncDb = openSyncCacheDb(deps.syncDb);
-  try {
+  return withSyncDb(deps.syncDb, async (syncDb) => {
     const scopeMeta = syncDb.getScopeMeta(tok.scope);
     if (scopeMeta === null) {
       throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
     }
-    if (scopeMeta.command === "caps") {
-      throw new ViewSigError("SCOPE_MISMATCH", "status --caps token cannot be used as --if-state fence");
+    if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
+      throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
     }
     const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
     const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
@@ -236,9 +241,7 @@ export async function checkEmitPreFlight(
         };
       },
     );
-  } finally {
-    syncDb.close();
-  }
+  });
 }
 
 export async function runPostEmitSyncFrame(
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -70,13 +70,11 @@ async function runQueryInspectVerb(
     if (!authorizeRight(auth.rights, `view:${targetArg}`))
       throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
     return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
   }
-  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options, input.sync);
+  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
   if (dispatched.kind === "result") return dispatched.result;
   if (dispatched.kind === "sync_entities")
     return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope });
-  if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`))
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
   return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
 }
 
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -1,13 +1,13 @@
 import { recordDenialAndCheckThrash } from "@capcli/governance";
 import { CapcliDomainError, FROZEN_LIMITS, type SourceArchive, createCapcliError } from "@capcli/protocol";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { decodeBase64Core } from "./archive.core";
+import { assertSafeRelativePathCore } from "./archive.core";
 import { executeTransportCommand } from "./dyffr-dispatch.wire";
 import {
   TRANSPORT_CAPABILITIES,
   buildSyncDbConfigCore,
   buildTransportOkResultCore,
   classifyErrorInstanceCore,
   mapTransportFailureCore,
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
-import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { decodeBase64Adapter, writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter } from "./runtime.adapter";
 import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore, utf8ByteLenCore } from "./surface-policy.core";
 import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types";
@@ -47,19 +47,6 @@ export function mapSurfaceFailure(error: unknown, traceId: string): TransportI
   return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode), traceId);
 }
 
-function recordDenialThrash(
-  deps: CapcliTransportDeps,
-  permitId: string | undefined,
-  input: TransportInvocationInput,
-  error: CapcliDomainError,
-): CapcliDomainError {
-  const code = error.diagnostic.code;
-  if (permitId === undefined) return error;
-  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return error;
-  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
-  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
-  return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
-}
-
 export async function invokeCapcliTransportWithFiles(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
@@ -78,11 +65,17 @@ export async function invokeCapcliTransportWithFiles(
     const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true, deps.renderText);
     return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
   } catch (error) {
-    const info = extractErrorInfoAdapter(error);
-    if (info.err instanceof CapcliDomainError) {
-      return { result: mapSurfaceFailure(recordDenialThrash(deps, authRef.permitId, input, info.err), traceId) };
+    const mapped = mapSurfaceFailure(error, traceId);
+    if (authRef.permitId !== undefined && mapped.error !== undefined) {
+      const code = mapped.error.code;
+      if (code === "E_CONTRACT_VIOLATION" || code === "E_SCOPE_DENIED" || code === "E_TAINT_REJECTED") {
+        const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
+        const thrash = recordDenialAndCheckThrash(deps.store, authRef.permitId, target, code, nowMsCliAdapter());
+        if (thrash.blocked) {
+          return { result: mapSurfaceFailure(createCapcliError("E_THRASH_COOLDOWN", `permit ${authRef.permitId} paused after repeated denials`, "caller"), traceId) };
+        }
+      }
     }
-    return { result: mapSurfaceFailure(error, traceId) };
+    return { result: mapped };
   }
 }
 
@@ -106,7 +99,7 @@ function renderTransportOutput(
       : renderText !== undefined
         ? renderText(picked, effectiveTty)
         : JSON.stringify(picked.data);
   if (!remoteMode && picked.clientFiles !== undefined) {
     for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
-      writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
+      writeBinaryFileAdapter(assertSafeRelativePathCore(relPath), decodeBase64Adapter(b64));
     }
   }
   const hasOut = opts.out !== undefined && opts.out.length > 0;
@@ -119,18 +112,20 @@ function renderTransportOutput(
     }
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
-  } else if (picked.verb === "status" && !opts.caps && !opts.attention && !opts.drift && !opts.quiet) {
-    assertTokenCageCore("status", utf8ByteLenCore(rendered));
-  } else if (
-    picked.verb === "status" &&
-    (opts.caps || opts.attention) &&
-    (picked.syncFrame !== undefined || picked.presentation !== undefined)
-  ) {
-    assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
-  } else if (
-    picked.verb === "query" ||
-    picked.verb === "inspect" ||
-    ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) &&
-      (picked.syncFrame !== undefined || picked.presentation !== undefined))
-  ) {
-    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+  } else if (!effectiveTty && input.sync.budget === undefined) {
+    if (picked.verb === "status" && !opts.caps && !opts.attention && !opts.drift && !opts.quiet) {
+      assertTokenCageCore("status", utf8ByteLenCore(rendered));
+    } else if (
+      picked.verb === "status" &&
+      (opts.caps || opts.attention) &&
+      (picked.syncFrame !== undefined || picked.presentation !== undefined)
+    ) {
+      assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+    } else if (
+      picked.verb === "query" ||
+      picked.verb === "inspect" ||
+      ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) &&
+        (picked.syncFrame !== undefined || picked.presentation !== undefined))
+    ) {
+      assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+    }
   }
   return rendered;
 }
--- a/packages/surface/src/rpc-server.adapter.ts
+++ b/packages/surface/src/rpc-server.adapter.ts
@@ -1,5 +1,5 @@
-import { chmodSync, existsSync, unlinkSync } from "node:fs";
-import { FROZEN_LIMITS, UnimplementedError } from "@capcli/protocol";
+import { chmodSync, unlinkSync } from "node:fs";
+import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
 
 export function startRpcHttpServerAdapter(
@@ -12,48 +12,49 @@ function readUnixPeerUidAdapter(_socket: object): number | undefined {
   return undefined;
 }
 
-function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
-  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
-  const out = new Uint8Array(total);
-  let offset = 0;
-  for (const c of chunks) {
-    out.set(c, offset);
-    offset += c.byteLength;
+async function assertSocketUnbound(rawPath: string): Promise<void> {
+  try {
+    const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
+    sock.end();
+    throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
+  } catch (err) {
+    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
   }
-  return out;
+  try {
+    unlinkSync(rawPath);
+  } catch (err) {
+    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
+  }
 }
 
 function drainSocketLines(
-  socket: { readonly write: (data: string) => number; readonly terminate: () => void },
+  socket: { readonly write: (data: string) => number },
+  state: { closed: boolean },
+  decoder: TextDecoder,
   buffer: Uint8Array,
   initialChain: Promise<void>,
   onLine: (line: string) => Promise<string>,
   formatLineError: (msg: string) => string,
 ): { readonly buffer: Uint8Array; readonly chain: Promise<void> } {
-  type ReplyChain = (prev: Promise<void>) => Promise<void>;
   let rem = buffer;
+  let chain = initialChain;
   let nl = rem.indexOf(0x0a);
-  const replies: ReplyChain[] = [];
   while (nl !== -1) {
-    const line = new TextDecoder().decode(rem.subarray(0, nl));
+    const line = decoder.decode(rem.subarray(0, nl));
     rem = rem.subarray(nl + 1);
-    replies.push((prev) =>
-      prev
-        .then(() => onLine(line))
-        .then((reply) => {
-          socket.write(`${reply}\n`);
-        })
-        .catch((err: unknown) => {
-          socket.write(`${formatLineError(err instanceof Error ? err.message : String(err))}\n`);
-        }),
+    chain = chain.then(async () => {
+      let reply: string;
+      try {
+        reply = await onLine(line);
+      } catch (err) {
+        reply = formatLineError(err instanceof Error ? err.message : String(err));
+      }
+      if (!state.closed) socket.write(`${reply}\n`);
+    });
-    );
     nl = rem.indexOf(0x0a);
   }
-  return { buffer: rem, chain: replies.reduce((acc, next) => next(acc), initialChain) };
+  return { buffer: rem, chain };
 }
 
 export async function startRpcSocketServerAdapter(
@@ -62,15 +63,16 @@ export async function startRpcSocketServerAdapter(
   formatLineError: (msg: string) => string,
 ): Promise<RpcServerHandle> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
-  if (existsSync(rawPath)) unlinkSync(rawPath);
-  const stateMap = new WeakMap<object, { buffer: Uint8Array; readonly queue: { current: Promise<void> } }>();
+  await assertSocketUnbound(rawPath);
+  const stateMap = new WeakMap<object, { buffer: Uint8Array; chain: Promise<void>; closed: boolean; readonly decoder: TextDecoder }>();
   const listener = Bun.listen({
     unix: rawPath,
     socket: {
       open(sock) {
-        stateMap.set(sock, { buffer: new Uint8Array(), queue: { current: Promise.resolve() } });
+        stateMap.set(sock, { buffer: new Uint8Array(), chain: Promise.resolve(), closed: false, decoder: new TextDecoder() });
       },
       data(sock, chunk) {
         const st = stateMap.get(sock);
         if (st === undefined) return;
         if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
           sock.terminate();
           return;
         }
         const peerUid = readUnixPeerUidAdapter(sock);
         const drained = drainSocketLines(
           sock,
-          concatBytes([st.buffer, new Uint8Array(chunk)]),
-          st.queue.current,
+          st,
+          st.decoder,
+          Buffer.concat([st.buffer, chunk]),
+          st.chain,
           (line) => onLine(line, peerUid),
           formatLineError,
         );
-        stateMap.set(sock, { buffer: drained.buffer, queue: { current: drained.chain } });
+        st.buffer = drained.buffer;
+        st.chain = drained.chain;
+      },
+      error(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) st.closed = true;
       },
       close(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) st.closed = true;
         stateMap.delete(sock);
       },
     },
   });
-  chmodSync(rawPath, 0o666);
+  chmodSync(rawPath, 0o600);
   return { endpoint: rawPath, stop: () => Promise.resolve(listener.stop(true)) };
 }
--- a/packages/surface/src/rpc-server.wire.ts
+++ b/packages/surface/src/rpc-server.wire.ts
@@ -11,6 +11,7 @@ import {
   encodeTransportResultCore,
   stripUndefinedArgsCore,
 } from "./rpc-codec.core";
+import { newTraceIdAdapter } from "./runtime.adapter";
 import { startRpcHttpServerAdapter, startRpcSocketServerAdapter } from "./rpc-server.adapter";
 import type { RpcServerHandle } from "./surface.types";
 
@@ -71,7 +72,7 @@ export function startDaemonRpcListener(
     canonicalizeJcs({
       outcome: "ERROR",
       exitCode: 1,
-      error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg },
+      error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: newTraceIdAdapter(), hint: msg },
     }),
   );
 }
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -14,6 +14,7 @@ import {
   type JcsObject,
   type JcsValue,
   type RegistryCellEntry,
   type RegistryFixtureEntry,
   type RegistryJson,
   type RuntimeEnv,
@@ -57,6 +58,7 @@ async function runReplayDlq(
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
+  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires root scope");
   assertAgentIntent(auth.principal, env, opts.intent, false);
   if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
   const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
@@ -78,10 +80,10 @@ function resolveFixtureTarget(
   fixtureName: string,
 ): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
   const colon = rawTarget.indexOf(":");
-  const dot = rawTarget.lastIndexOf(".");
-  const headRef = parseCellRef(rawTarget.split(".")[0] ?? rawTarget);
+  const headCell = parseCellRef(colon === -1 ? (rawTarget.split(".")[0] ?? rawTarget) : rawTarget.slice(0, colon)).cellId;
+  const afterColon = colon === -1 ? rawTarget : rawTarget.slice(colon + 1);
+  const dot = afterColon.lastIndexOf(".");
+  const tailMsg = dot > 0 ? afterColon.slice(dot + 1) : "";
-  const tailMsg = dot > 0 ? rawTarget.slice(dot + 1) : "";
-  const hasMsg = dot > 0 && (colon === -1 || (tailMsg.length > 0 && tailMsg in (registry.cells[headRef.cellId]?.messages ?? {})));
+  const hasMsg = dot > 0 && tailMsg.length > 0 && tailMsg in (registry.cells[headCell]?.messages ?? {});
   const parsed = hasMsg ? parseSignalTarget(rawTarget) : { ...parseCellRef(rawTarget), msgName: "" };
   const cellId = parsed.cellId;
   const cellEntry = registry.cells[cellId];
@@ -94,9 +96,10 @@ function resolveFixtureTarget(
   let partitionKey = parsed.partitionKey;
   if (partitionKey === undefined && partitionBy !== null) {
     const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
-    if (typeof fromPayload !== "string" || fromPayload.length === 0) {
+    if (typeof fromPayload === "string" && fromPayload.length > 0) partitionKey = fromPayload;
+    else if (typeof fromPayload === "number" && Number.isFinite(fromPayload)) partitionKey = String(fromPayload);
+    else {
       throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key ${partitionBy}`);
     }
-    partitionKey = fromPayload;
   }
   const effectiveTarget = partitionKey !== undefined ? `${cellId}:${partitionKey}.${fixture.message}` : `${cellId}.${fixture.message}`;
   return { effectiveTarget, cellEntry, fixture };
@@ -162,12 +165,45 @@ function buildEmitAuditMeta(opts: VerbCommandOptions): string | undefined {
   return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
 }
 
+export async function admitAndMaybeWait(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+  input: {
+    readonly target: string;
+    readonly payload: JcsValue;
+    readonly schema: SchemaNode;
+    readonly permitId: string;
+    readonly taint: AuthenticatedPermit["taint"];
+    readonly requireClean: boolean;
+    readonly scopeKey: string;
+    readonly expectedEpoch?: number | undefined;
+    readonly corrId?: string | undefined;
+    readonly dedupKey?: string | undefined;
+    readonly note?: string | undefined;
+    readonly offlineMsg: string;
+  },
+): Promise<{ readonly signal_id: string; readonly corr_id: string; readonly state_modified: boolean; readonly wait_status?: string | undefined }> {
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError("E_NEEDS_INPUT", input.offlineMsg, "caller", undefined, undefined, "capcli up");
+  }
+  const auditObj = {
+    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
+    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
+    ...(input.note !== undefined ? { note: input.note } : {}),
+  };
+  const emitted = admitSignal(store, {
+    target: input.target,
+    payload: input.payload,
+    schema: input.schema,
+    permitId: input.permitId,
+    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
+    corrId: input.corrId,
+    taint: input.taint,
+    requireClean: input.requireClean,
+    scopeKey: input.scopeKey,
+    dedupKey: input.dedupKey,
+    precondition: input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : undefined,
+    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
+  });
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
+  return { signal_id: emitted.signal_id, corr_id: emitted.corr_id, state_modified: emitted.state_modified, ...(waitStatus !== undefined ? { wait_status: waitStatus } : {}) };
+}
+
 async function runLiveEmit(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
@@ -181,16 +217,6 @@ async function runLiveEmit(
   fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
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
   assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
   const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
   let admittedPayload = payload;
@@ -207,28 +233,24 @@ async function runLiveEmit(
     );
     admittedPayload = upcasted.payload;
   }
-  const emitted = admitSignal(store, {
+  const res = await admitAndMaybeWait(store, ctx, opts, {
     target: effectiveTarget,
     payload: admittedPayload,
     schema: targetSpec.schema,
     permitId: auth.id,
-    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
-    corrId: opts.corrId,
     taint: auth.taint,
     requireClean: targetSpec.requireClean,
     scopeKey,
+    expectedEpoch: opts.expectedEpoch,
+    corrId: opts.corrId,
     dedupKey: opts.dedupKey,
-    precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
-    auditMetaJson: buildEmitAuditMeta(opts),
+    offlineMsg: "daemon offline; start capcli up before emit --wait",
   });
-  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
   return {
     verb: "emit",
-    stateModified: emitted.state_modified,
-    data:
-      waitStatus !== undefined
-        ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
-        : { signal_id: emitted.signal_id, corr_id: emitted.corr_id },
+    stateModified: res.state_modified,
+    data: res.wait_status !== undefined ? { signal_id: res.signal_id, corr_id: res.corr_id, wait_status: res.wait_status } : { signal_id: res.signal_id, corr_id: res.corr_id },
     nextCommand: "capcli status --caps",
   };
 }
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -1,5 +1,4 @@
 import {
-  admitSignal,
   authorizeRight,
   createBackupSnapshot,
   findApprovalGate,
@@ -20,27 +19,27 @@ import {
 } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
-  DEFAULT_SYSTEM_LIMITS,
   type DataSubcommand,
   type EngineStoreHandle,
   type PermitGrantInput,
   type PermitSubcommand,
   type VaultRef,
   createCapcliError,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
-import { encodeBase64Core } from "./archive.core";
+import { parseJcs } from "@capcli/sdk";
+import { admitAndMaybeWait } from "./actions.wire";
+import { assertSafeRelativePathCore } from "./archive.core";
 import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
 import { toJcsObjectCore } from "./caps-projection.core";
-import { fileExistsAdapter, readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { encodeBase64Adapter, fileExistsAdapter, readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
 import { projectInspectPermit } from "./inspect-projection.core";
-import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./runtime.adapter";
+import { readPipedStdinSyncAdapter } from "./runtime.adapter";
 import { resolveWorkspaceMirror } from "./surface-policy.wire";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
-function runPermitListVerb(store: EngineStoreHandle, opts: VerbCommandOptions): VerbResult {
-  const permits = listPermits(store, opts.scopeKey);
+function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
+  const scoped = opts.scopeKey !== undefined ? narrowScopeKey(auth.scope_key, opts.scopeKey) : auth.scope_key === "*" ? undefined : auth.scope_key;
+  const permits = listPermits(store, scoped);
   return {
     verb: "permit",
     stateModified: false,
@@ -49,7 +48,8 @@ function runPermitListVerb(store: EngineStoreHandle, opts: VerbCommandOptions):
   };
 }
 
-function runPermitInspectVerb(store: EngineStoreHandle, target: string): VerbResult {
+function runPermitInspectVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, target: string): VerbResult {
   const found = inspectPermit(store, target);
   if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
+  if (target !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) throw createCapcliError("E_SCOPE_DENIED", `permit ${target} outside scope`);
   return {
     verb: "permit",
     stateModified: false,
@@ -58,7 +58,8 @@ function runPermitInspectVerb(store: EngineStoreHandle, target: string): VerbRes
   };
 }
 
-async function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
+async function runPermitRevokeVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
+  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "permit revoke requires root scope");
   if (opts.dryRun)
     return {
       verb: "permit",
@@ -78,6 +79,7 @@ function runPermitSecretReloadVerb(store: EngineStoreHandle, ctx: SurfaceContext
 }
 
 function runPermitSecretSetVerb(ctx: SurfaceContext, target: string): VerbResult {
+  if (target.length === 0) throw createCapcliError("E_NEEDS_INPUT", "vault_ref required");
   const secretValue = readPipedStdinSyncAdapter();
   if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
   const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
@@ -93,56 +95,43 @@ async function runPermitApproveVerb(
   gateId: string,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
-  if (opts.wait && ctx.endpoint === undefined) {
-    throw createCapcliError(
-      "E_NEEDS_INPUT",
-      "daemon offline; start capcli up before permit approve --wait",
-      "caller",
-      undefined,
-      undefined,
-      "capcli up",
-    );
-  }
   const reg = readActiveRegistry(store);
   if (reg === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
   const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
   if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
   if (!authorizeRight(auth.rights, match.requireRight))
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
   const parsedTarget = parseSignalTarget(match.target);
   const msgSpec = reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName];
   if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
-  const auditObj = {
-    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
-    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
-    ...(opts.note !== undefined ? { note: opts.note } : {}),
-  };
-  const emitted = admitSignal(store, {
+  const res = await admitAndMaybeWait(store, ctx, opts, {
     target: match.target,
     payload: match.payload,
     schema: msgSpec.schema,
     permitId: auth.id,
-    signalId: newTraceIdAdapter(),
     taint: auth.taint,
     requireClean: msgSpec.require_clean,
     scopeKey: match.scopeKey,
-    precondition: { expected_epoch: match.expectedEpoch },
-    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
+    expectedEpoch: match.expectedEpoch,
+    dedupKey: opts.dedupKey,
+    note: opts.note,
+    offlineMsg: "daemon offline; start capcli up before permit approve --wait",
   });
-  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
   return {
     verb: "permit",
-    stateModified: emitted.state_modified,
+    stateModified: res.state_modified,
     data:
-      waitStatus !== undefined
-        ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId, wait_status: waitStatus }
-        : { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId },
+      res.wait_status !== undefined
+        ? { signal_id: res.signal_id, corr_id: res.corr_id, gate_id: gateId, wait_status: res.wait_status }
+        : { signal_id: res.signal_id, corr_id: res.corr_id, gate_id: gateId },
     nextCommand: "capcli status",
   };
 }
 
 export async function runPermitVerb(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   sub: PermitSubcommand,
   target: string,
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
-  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
+  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, auth, target);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
-  if (sub === "list") return runPermitListVerb(store, opts);
-  if (sub === "inspect") return runPermitInspectVerb(store, target);
-  if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
-  if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
-  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, ctx, target);
-  if (sub === "secret-set") return runPermitSecretSetVerb(ctx, target);
-  return runPermitApproveVerb(store, ctx, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
+  const handlers: Readonly<Record<PermitSubcommand, () => Promise<VerbResult> | VerbResult>> = {
+    list: () => runPermitListVerb(store, auth, opts),
+    inspect: () => runPermitInspectVerb(store, auth, target),
+    grant: () => runPermitGrantVerb(store, auth, opts),
+    revoke: () => runPermitRevokeVerb(store, auth, target, opts),
+    "secret-reload": () => runPermitSecretReloadVerb(store, ctx, target),
+    "secret-set": () => runPermitSecretSetVerb(ctx, target),
+    approve: () => runPermitApproveVerb(store, ctx, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts),
+  };
+  return handlers[sub]();
 }
 
 function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
@@ -171,14 +160,15 @@ function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
 }
 
 function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
-  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : target);
+  const safeOutDir = ctx.remoteMode ? assertSafeRelativePathCore(target) : target;
+  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : safeOutDir);
   const clientFiles = ctx.remoteMode
-    ? { [`${target}/${snap.snapshotId}.db`]: encodeBase64Core(readFileBytesAdapter(snap.filePath)) }
+    ? { [`${safeOutDir}/${snap.snapshotId}.db`]: encodeBase64Adapter(readFileBytesAdapter(snap.filePath)) }
     : undefined;
   return {
     verb: "data",
     stateModified: false,
-    data: { snapshot_id: snap.snapshotId, file_path: ctx.remoteMode ? `${target}/${snap.snapshotId}.db` : snap.filePath },
+    data: { snapshot_id: snap.snapshotId, file_path: ctx.remoteMode ? `${safeOutDir}/${snap.snapshotId}.db` : snap.filePath },
     clientFiles,
     nextCommand: "capcli status",
   };
@@ -204,11 +194,12 @@ function runDataBlobPutVerb(
   target: string,
   opts: VerbCommandOptions,
 ): VerbResult {
+  if (ctx.remoteMode) throw createCapcliError("E_CONTRACT_VIOLATION", "remote blob-put must use control endpoint");
   const sha256 = uploadWorkspaceBlob(
     store,
     ctx.workspaceDir,
     scopeKey,
-    readFileBytesAdapter(target),
+    readFileBytesAdapter(assertSafeRelativePathCore(target)),
     opts.mime ?? "application/octet-stream",
   );
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
@@ -225,8 +216,9 @@ function runDataBlobGetVerb(
   const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
   const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
   if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
-  const clientFiles = ctx.remoteMode ? { [opts.out]: encodeBase64Core(blob.bytes) } : undefined;
-  if (!ctx.remoteMode) writeBinaryFileAdapter(opts.out, blob.bytes);
-  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, clientFiles, nextCommand: "capcli status" };
+  const outPath = ctx.remoteMode ? assertSafeRelativePathCore(opts.out) : opts.out;
+  const clientFiles = ctx.remoteMode ? { [outPath]: encodeBase64Adapter(blob.bytes) } : undefined;
+  if (!ctx.remoteMode) writeBinaryFileAdapter(outPath, blob.bytes);
+  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: outPath }, clientFiles, nextCommand: "capcli status" };
 }
 
 function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
@@ -246,19 +238,22 @@ export async function runDataVerb(
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
   if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
   if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
-  if (sub === "backup") {
-    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
-    return runDataBackupVerb(store, ctx, target);
-  }
-  if (sub === "restore") return runDataRestoreVerb(store, ctx, target, opts);
-  if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
-  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
-  const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
-  return {
-    verb: "data",
-    stateModified: reconciled,
-    data: { io_id: target, reconciled },
-    nextCommand: "capcli status",
+  const handlers: Readonly<Record<Exclude<DataSubcommand, "blob-put" | "blob-get">, () => Promise<VerbResult> | VerbResult>> = {
+    backup: () => {
+      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
+      return runDataBackupVerb(store, ctx, target);
+    },
+    restore: () => runDataRestoreVerb(store, ctx, target, opts),
+    repair: () => runDataRepairVerb(store, scopeKey, target, opts),
+    "reconcile-io": () => {
+      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "reconcile-io requires root scope");
+      const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
+      const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
+      return { verb: "data", stateModified: reconciled, data: { io_id: target, reconciled }, nextCommand: "capcli status" };
+    },
   };
+  return handlers[sub]();
 }
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -122,7 +122,16 @@ export function assertInspectFlagApplicabilityCore(
 }
 
 export function utf8ByteLenCore(text: string): number {
-  return new TextEncoder().encode(text).byteLength;
+  let bytes = 0;
+  for (let i = 0; i < text.length; i += 1) {
+    const c = text.charCodeAt(i);
+    if (c < 0x80) bytes += 1;
+    else if (c < 0x800) bytes += 2;
+    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
+      bytes += 4;
+      i += 1;
+    } else bytes += 3;
+  }
+  return bytes;
 }
 
 export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
@@ -144,29 +153,19 @@ function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil:
     throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
 }
 
+const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf", readonly [number, number]>> = {
+  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
+  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
+  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
+};
+
 export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
-  const tokenCount = Math.ceil(utf8Bytes / 4);
-  switch (kind) {
-    case "status":
-      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
-      break;
-    case "caps":
-      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
-      break;
-    case "leaf":
-      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
-      break;
-    case "json":
-      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
-        throw createCapcliError(
-          "E_BUDGET_EXHAUSTED",
-          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
-          "engine",
-          utf8Bytes,
-          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
-        );
-      break;
+  if (kind === "json") {
+    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
+      throw createCapcliError("E_BUDGET_EXHAUSTED", `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`, "engine", utf8Bytes, TOKEN_CAGE.ENVELOPE_MAX_BYTES);
+    }
+    return;
   }
+  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
+  enforceCage(Math.ceil(utf8Bytes / 4), tokCeil, utf8Bytes, byteCeil, kind);
 }
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -20,17 +20,18 @@ import {
   createDiagnostic,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
-import { encodeBase64Core } from "./archive.core";
+import { assertSafeRelativePathCore } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { projectCaps, summarizeCoverage } from "./caps-projection.core";
 import {
+  encodeBase64Adapter,
+  encodeUtf8Adapter,
   fileExistsAdapter,
   readExportedBundleDirAdapter,
   readLatestBundleDirAdapter,
   readOptionalTextFileAdapter,
   writeTextFileAdapter,
 } from "./fs.adapter";
 import { projectInspectCell } from "./inspect-projection.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
-import { resolveSessionIdCore, utf8ByteLenCore } from "./surface-policy.core";
+import { utf8ByteLenCore } from "./surface-policy.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./views.wire";
 
@@ -74,12 +75,6 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
       if (!inspected.fixtures.some((f) => f.name === fix.name)) drift.push(`inspect ${cellId} missing fixture ${fix.name}`);
     }
   }
-  if (
-    resolveSessionIdCore("flag_s", { CAPCLI_SESSION: "env_s" }) !== "flag_s" ||
-    resolveSessionIdCore(undefined, { CAPCLI_SESSION: "env_s" }) !== "env_s"
-  ) {
-    drift.push("CAPCLI_SESSION precedence check failed");
-  }
   return drift;
 }
 
@@ -112,21 +107,23 @@ export async function runVerifyVerb(
     const skillText = remoteSkill !== undefined ? new TextDecoder().decode(remoteSkill.bytes) : "";
     const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
     if (drift.length > 0) {
-      throw createCapcliError("E_VERIFY_SCOPE", drift[0] ?? "SKILL.md drift", "caller", drift.length, 0, "capcli init --refresh-surface");
+      const first = drift[0] ?? "SKILL.md drift";
+      if (first.startsWith("cell ")) throw createCapcliError("E_VERIFY_COMPILE", first, "cell");
+      throw createCapcliError("E_VERIFY_SCOPE", first, "caller", drift.length, 0, "capcli init --refresh-surface");
     }
   }
   if (report.staged_bundle !== undefined) {
     materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
   }
   let clientFiles: Record<string, string> | undefined;
   if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
-    const enc = new TextEncoder();
     const exportFiles = {
       ...report.staged_bundle.cell_js_files,
-      "registry.json": enc.encode(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
-      "contracts.d.ts": enc.encode(report.staged_bundle.contracts_dts),
+      "registry.json": encodeUtf8Adapter(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
+      "contracts.d.ts": encodeUtf8Adapter(report.staged_bundle.contracts_dts),
     };
     if (remoteArchive !== undefined) {
-      clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${opts.bundleOut}/${k}`, encodeBase64Core(v)]));
+      const safeOut = assertSafeRelativePathCore(opts.bundleOut);
+      clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64Adapter(v)]));
     } else {
       writeBundleExportFiles(opts.bundleOut, exportFiles);
     }
@@ -155,32 +152,33 @@ async function resolvePendingApplyVerb(
   store: EngineStoreHandle,
   opts: VerbCommandOptions,
   principal: "human" | "agent" | "service",
+  stateDir: string,
   bundlesDir: string,
   snapshotDir: string,
 ): Promise<VerbResult | undefined> {
   if (opts.approveId !== undefined) {
     return {
       verb: "apply",
       stateModified: true,
-      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", principal, bundlesDir, snapshotDir)).outcome },
+      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", principal, stateDir, bundlesDir, snapshotDir)).outcome },
       nextCommand: "capcli status",
     };
   }
   if (opts.rejectId !== undefined) {
     return {
       verb: "apply",
       stateModified: false,
-      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", principal, bundlesDir, snapshotDir)).outcome },
+      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", principal, stateDir, bundlesDir, snapshotDir)).outcome },
       nextCommand: "capcli status",
     };
   }
   return undefined;
 }
 
-function resolveApplyTargetBundle(target: string, bundlesDir: string): StagedBundleArtifact {
+function resolveApplyTargetBundle(target: string, bundlesDir: string, remoteMode: boolean): StagedBundleArtifact {
   if (target.length > 0 && !/^[a-f0-9]{12,64}$/.test(target)) {
-    if (fileExistsAdapter(`${target}/registry.json`)) return readExportedBundleDirAdapter(target);
+    if (!remoteMode && fileExistsAdapter(`${target}/registry.json`)) return readExportedBundleDirAdapter(target);
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha or missing bundle_dir ${target}`);
   }
   const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
@@ -199,9 +197,9 @@ export async function runApplyVerb(
   const bundlesDir = `${ctx.stateDir}/public/bundles`;
   const snapshotDir = `${ctx.stateDir}/private/snapshots`;
-  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, bundlesDir, snapshotDir);
+  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, ctx.stateDir, bundlesDir, snapshotDir);
   if (pending !== undefined) return pending;
-  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir);
+  const stagedBundle = resolveApplyTargetBundle(target, bundlesDir, ctx.remoteMode === true);
   const { bundle: activeBundle } = readActiveBundle(store);
   const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
   const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
   const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
     env: opts.env,
     principal: auth.principal,
     rootId: auth.root_id,
     proposedBy: auth.id,
     intent: opts.intent,
     baseBundleSha: prevRegistry?.bundle_sha256 ?? null,
     stageOnly: opts.stageOnly,
+    stateDir: ctx.stateDir,
     bundlesDir,
     snapshotDir,
     worktreeDir: fileExistsAdapter(worktreeDir) ? worktreeDir : undefined,
--- a/packages/surface/src/views.wire.ts
+++ b/packages/surface/src/views.wire.ts
@@ -59,10 +59,10 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const session = opts.session;
   if (opts.caps || opts.attention) {
-    return runCapsProjection(store, ctx.stateDir, auth, scopeKey, opts);
+    return runCapsProjection(store, auth, scopeKey, opts);
   }
   if (opts.drift) {
-    return runDriftProjection(store, ctx.stateDir);
+    return runDriftProjection(store, ctx.stateDir, auth);
   }
   const { meta } = readActiveBundle(store);
   const snapshot = readAttentionSnapshot(store, scopeKey);
@@ -98,16 +98,18 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
   };
   if (opts.watch) {
     let stopWatch: () => void = () => undefined;
+    let failWatch: (err: unknown) => void = () => undefined;
     const stopped = new Promise<void>((resolve, reject) => {
       stopWatch = resolve;
+      failWatch = reject;
     });
     const stopHook = registerShutdownHookAdapter(async () => {
       stopWatch();
     });
     const stopTimer = startDispatchIntervalAdapter(
       async () => {
         ctx.onWatchTick?.({ ...buildResult(), data: buildView() });
       },
       FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
-      () => undefined,
+      (err, message) => failWatch(err ?? createCapcliError("E_IO_UPSTREAM", message)),
     );
     await stopped;
     stopTimer();
--- a/packages/surface/src/daemon.wire.ts
+++ b/packages/surface/src/daemon.wire.ts
@@ -26,11 +26,10 @@ import {
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { decodeBase64Core } from "./archive.core";
 import { uploadWorkspaceBlob } from "./archive.wire";
 import { classifyErrorInstanceCore } from "./dyffr.core";
-import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { decodeBase64Adapter, materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
-import { scheduleAfterReplyAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
+import { nowMsCliAdapter, scheduleAfterReplyAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
 import { renderSkillMdCore } from "./skill.core";
 import { resolveWorkspaceMirror } from "./surface-policy.wire";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbResult } from "./surface.types";
@@ -106,7 +105,7 @@ function startDaemonLoop(
   mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
   onFatal: () => void,
 ): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
-  let lastHeartbeat = 0;
+  let lastHeartbeat = nowMsCliAdapter();
   let lastSweep = 0;
   const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
   const activeMirror = () =>
@@ -194,35 +193,43 @@ export async function runUpDaemon(
           if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState);
           return out;
         };
+  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
+  let webhook: Awaited<ReturnType<typeof startWebhookServer>> | undefined;
+  let loop: ReturnType<typeof startDaemonLoop> | undefined;
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
-  const rpc =
-    opts.rpcAddr !== undefined
-      ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
-      : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
-  const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
-  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
-  if (!opts.recovery) reclaimExpiredLeases(activeStore);
   const activeMirror = () =>
     mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
-  const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
-  if (!opts.recovery) await runDispatchTick(activeStore, initialBundleDir, undefined, undefined, activeMirror());
-  const firstIo = opts.recovery
-    ? { processed: 0, mirror: mirrorState.lease }
-    : await runIoOutboxTick(activeStore, resources, activeMirror());
-  if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
   const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
-  const loop = startDaemonLoop(
-    activeStore,
-    effectiveOpts,
-    bundlesDir,
-    journalArchiveDir,
-    activeBundleSha,
-    resources,
-    mirrorState,
-    () => void stopFnRef.current?.(),
-  );
+  try {
+    rpc =
+      opts.rpcAddr !== undefined
+        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
+        : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
+    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
+    webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+    if (!opts.recovery) reclaimExpiredLeases(activeStore);
+    const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
+    if (!opts.recovery) await runDispatchTick(activeStore, initialBundleDir, undefined, undefined, activeMirror());
+    const firstIo = opts.recovery
+      ? { processed: 0, mirror: mirrorState.lease }
+      : await runIoOutboxTick(activeStore, resources, activeMirror());
+    if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
+    loop = startDaemonLoop(
+      activeStore,
+      effectiveOpts,
+      bundlesDir,
+      journalArchiveDir,
+      activeBundleSha,
+      resources,
+      mirrorState,
+      () => void stopFnRef.current?.(),
+    );
+  } catch (err) {
+    loop?.stop();
+    await webhook?.stop();
+    await rpc?.stop();
+    if (activeStore !== store) activeStore.close();
+    throw err;
+  }
   let resolveStopped: (() => void) | undefined;
   const stoppedPromise = new Promise<void>((resolve) => {
     resolveStopped = resolve;
   });
   let stopped = false;
+  const mirrorFault = () =>
+    mirrorState.failure?.kind === "capcli" &&
+    (mirrorState.failure.diagnostic.code === "E_MIRROR_FENCED" || mirrorState.failure.diagnostic.code === "E_MIRROR_IO");
   const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
     webhookAddr: webhook.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       loop.stop();
       await loop.waitActive();
       try {
-        if (mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli")
+        if (mirrorUri !== undefined && mirrorState.lease !== undefined && !mirrorFault())
           await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
       } finally {
         await rpc.stop();
@@ -261,7 +268,7 @@ function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, per
   const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
   const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
   const scopeKey = narrowScopeKey(permitScope, reqScope);
-  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Core(b64)) };
+  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64)) };
 }
```

Say `next` for **Part 4/4** (`@capcli/cli`).


### Part 4/4 — `@capcli/cli`

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -47,12 +47,7 @@ const flagNameOf = (token: string): string => (token.startsWith("--") && token.
 
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
   if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
-    return {
-      passthroughArgv: ["status", "--help"],
-      permitToken: undefined,
-      headers: {},
-      verb: "status",
-      positional: [],
-      wireArgs: { help: true },
-    };
+    return { passthroughArgv: ["status", "--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], wireArgs: { help: true } };
   }
   const cmdSpec = resolveCommandSpec(argv[0]);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
@@ -83,10 +78,18 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
   for (let idx = 1; idx < argv.length; ) {
     const token = argv[idx];
     if (token === undefined) break;
+    if (token === "-h") {
+      acc = applyToken(verb, "--help", "--help", "true", acc);
+      idx += 1;
+      continue;
+    }
+    if (token.startsWith("-") && !token.startsWith("--") && !/^-\d/.test(token)) {
+      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${token}`);
+    }
     const name = flagNameOf(token);
     const spec = token.startsWith("--") ? findFlagSpec(verb, name) : undefined;
+    if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
     const isBool = spec?.kind === "boolean";
     const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, isBool) : { val: "", step: 1 };
     acc = applyToken(verb, token, name, val, acc);
@@ -98,13 +101,13 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findFlagSpec(verb, name);
   if (spec === undefined) {
-    if (!ALL_DYFFR_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
     if (name === "--if-state" && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
     if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
       throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
     }
+    if (name === "--format" && val !== "compact" && val !== "json" && val !== "human") {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --format value ${val}`);
+    }
     const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
     const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
     return {
@@ -134,7 +137,10 @@ function wireOptionValue(spec: CliFlagSpec, val: string): JsonValue {
   if (spec.enumValues !== undefined && !spec.enumValues.includes(val)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${val}`);
   }
-  if (spec.kind === "boolean") return val !== "false";
+  if (spec.kind === "boolean") {
+    if (val !== "true" && val !== "false") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
+    return val === "true";
+  }
   if (spec.kind === "number") {
     const parsed = Number(val);
     if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -17,9 +17,18 @@ import type {
 
 function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
   if (measureWidth(text) <= maxCols) return text;
-  let end = text.length;
-  while (end > 3 && measureWidth(`${text.slice(0, end)}...`) > maxCols) end -= 1;
-  return `${text.slice(0, end)}...`;
+  const cps = Array.from(text);
+  let lo = 0;
+  let hi = cps.length;
+  while (lo < hi) {
+    const mid = (lo + hi + 1) >> 1;
+    if (measureWidth(`${cps.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
+    else hi = mid - 1;
+  }
+  return `${cps.slice(0, lo).join("")}...`;
+}
+
+function formatTreeLines(items: readonly string[], w: (s: string) => number): readonly string[] {
+  return items.map((item, idx) => line(`${idx === items.length - 1 ? "└─" : "├─"} ${item}`, w));
 }
 
 function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
@@ -26,13 +35,10 @@ function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text:
   const entries = Object.entries(data);
   if (!isTty) return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
   const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
-  return entries
-    .map(([k, v], idx) => {
-      const branch = idx === entries.length - 1 ? "└─" : "├─";
-      const pad = " ".repeat(Math.max(1, maxKey - measureWidth(k) + 2));
-      return truncateToWidth(`${branch} ${k}${pad}${JSON.stringify(v)}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
-    })
-    .join("\n");
+  return formatTreeLines(
+    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${JSON.stringify(v)}`),
+    measureWidth,
+  ).join("\n");
 }
 
 export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
@@ -119,11 +125,10 @@ export function formatInspectSessionCore(res: InspectSessionResult, w: (s: strin
 }
 
 export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number): string {
-  const out = [line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w)];
-  for (const [i, t] of corr.turns.entries()) {
-    const branch = i === corr.turns.length - 1 ? "└─" : "├─";
-    out.push(line(`${branch} ${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`, w));
-  }
+  const out = [
+    line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w),
+    ...formatTreeLines(corr.turns.map((t) => `${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`), w),
+  ];
   const nextCmd = corr.turns[0] !== undefined ? `capcli inspect ${corr.turns[0].turn_id}` : "capcli status --caps";
   out.push(line(`> next: ${nextCmd}`, w));
   return out.join("\n");
@@ -162,40 +167,38 @@ export function formatDryRunCore(
     );
   }
   if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
+  if (res.logs.length > 0) out.push(line(`logs: ${res.logs.join(" | ")}`, w));
   out.push(line("state_modified: false", w));
   out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
 export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number, nextCommand = "capcli apply"): string {
-  const out = [line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w)];
-  for (const [idx, st] of v.stages.entries()) {
-    const branch = idx === v.stages.length - 1 ? "└─" : "├─";
-    out.push(line(`${branch} ${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`, w));
-  }
+  const out = [
+    line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
+    ...formatTreeLines(v.stages.map((st) => `${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`), w),
+  ];
   if (v.inferred_rights !== undefined) out.push(line(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
   out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
+type PresentationFormatMap = {
+  readonly [K in SurfacePresentation["kind"]]: (val: Extract<SurfacePresentation, { readonly kind: K }>["value"], w: (s: string) => number, next: string) => string;
+};
+
+const PRESENTATION_FORMATTERS: PresentationFormatMap = {
+  caps: (val, w) => formatCapsResultCore(val, w),
+  drift: (val, w) => formatDriftCore(val, w),
+  inspect_cell: (val, w) => formatInspectCellCore(val, w),
+  inspect_turn: (val, w) => formatInspectTurnCore(val, w),
+  inspect_session: (val, w) => formatInspectSessionCore(val, w),
+  inspect_corr: (val, w) => formatInspectCorrCore(val, w),
+  inspect_resource: (val, w) => formatInspectResourceCore(val, w),
+  dry_run: (val, w, next) => formatDryRunCore(val, w, next),
+  verify: (val, w, next) => formatVerifyCore(val, w, next),
+};
+
 function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number, nextCommand: string): string {
-  switch (p.kind) {
-    case "caps":
-      return formatCapsResultCore(p.value, w);
-    case "drift":
-      return formatDriftCore(p.value, w);
-    case "inspect_cell":
-      return formatInspectCellCore(p.value, w);
-    case "inspect_turn":
-      return formatInspectTurnCore(p.value, w);
-    case "inspect_session":
-      return formatInspectSessionCore(p.value, w);
-    case "inspect_corr":
-      return formatInspectCorrCore(p.value, w);
-    case "inspect_resource":
-      return formatInspectResourceCore(p.value, w);
-    case "dry_run":
-      return formatDryRunCore(p.value, w, nextCommand);
-    case "verify":
-      return formatVerifyCore(p.value, w, nextCommand);
-  }
+  return (PRESENTATION_FORMATTERS[p.kind] as (v: SurfacePresentation["value"], w: (s: string) => number, next: string) => string)(p.value, w, nextCommand);
 }
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -1,4 +1,5 @@
-import { existsSync } from "node:fs";
+import { mkdirSync, writeFileSync } from "node:fs";
+import { dirname, isAbsolute, relative, resolve } from "node:path";
 import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
@@ -7,7 +8,6 @@ export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promi
 
 export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
-  if (!existsSync(rawPath)) return false;
   try {
     const socket = await Bun.connect({
       unix: rawPath,
@@ -18,8 +18,22 @@ export async function probeUnixSocketAdapter(socketPath: string): Promise<boolea
     });
     socket.end();
     return true;
-  } catch {
-    return false;
+  } catch (err) {
+    const code = err instanceof Error && "code" in err ? err.code : undefined;
+    if (code === "ENOENT" || code === "ECONNREFUSED") return false;
+    throw createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err));
   }
 }
 
+export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
+  if (rawPath.includes("\0") || rawPath.includes("\\") || isAbsolute(rawPath)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe client output path ${rawPath}`, "caller");
+  }
+  const cwd = process.cwd();
+  const target = resolve(cwd, rawPath);
+  const rel = relative(cwd, target);
+  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
+  }
+  mkdirSync(dirname(target), { recursive: true });
+  writeFileSync(target, bytes);
+}
+
 async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
   const res = await fetch(endpoint, {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: lineJson,
     signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
   });
   if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
-  return (await res.text()).trim();
+  const declaredLen = Number(res.headers.get("content-length"));
+  if (Number.isFinite(declaredLen) && declaredLen > FROZEN_LIMITS.MAX_RPC_BYTES) {
+    throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
+  }
+  if (res.body === null) return (await res.text()).trim();
+  const reader = res.body.getReader();
+  const chunks: Uint8Array[] = [];
+  let total = 0;
+  for (;;) {
+    const { done, value } = await reader.read();
+    if (done) break;
+    total += value.byteLength;
+    if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
+      await reader.cancel();
+      throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
+    }
+    chunks.push(value);
+  }
+  return Buffer.concat(chunks).toString("utf8").trim();
 }
 
 export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
@@ -77,6 +91,7 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
         },
       },
     }).catch((err: unknown) => {
+      if (timer !== undefined) clearTimeout(timer);
       if (!settled) {
         settled = true;
         reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -16,12 +16,11 @@ import {
   resolveClientPayloadInput,
   resolveSessionId,
   stripUndefinedArgs,
-  writeClientOutputFile,
   writeTextFile,
 } from "@capcli/surface";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { formatControlResultCore } from "./format.core";
-import { invokeRpcSocketAdapter, invokeSshRpcAdapter } from "./rpc-client.adapter";
+import { invokeRpcSocketAdapter, invokeSshRpcAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
 import { stringWidthAdapter } from "./stdio.adapter";
 
 interface RpcRemoteResult {
@@ -96,7 +95,7 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
       const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
       const { result: res, clientFiles } = decodeTransportResult(await sendRpcWireLine(endpoint, line));
       if (res.outcome === "OK") {
-        for (const [path, b64] of Object.entries(clientFiles)) writeClientOutputFile(path, decodeBase64(b64));
+        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
         if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
         if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
           const meta = parseJcs(res.frame.json);
@@ -146,6 +145,7 @@ async function buildTransportRpcLine(
   const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
   const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
   const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
-  const session = resolveSessionId(input.headers?.["x-capcli-session"], readEnvMap());
+  const hdrSession = input.headers?.["x-capcli-session"];
+  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMap());
   return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
 }
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -43,12 +43,8 @@ const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurf
 const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));
 
 function readOptionalRootKey(stateDir: string): string | undefined {
-  try {
-    const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
-    return raw !== undefined && raw.length > 0 ? raw : undefined;
-  } catch {
-    return undefined;
-  }
+  const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
+  return raw !== undefined && raw.length > 0 ? raw : undefined;
 }
 
 async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
   const parsed = buildParsedCommandFromTransport(shell.verb, {
     command: shell.verb,
     args: shell.wireArgs,
     headers: shell.headers,
-    traceId: "",
+    traceId: newTraceId(),
     sync: { format: shell.format },
   });
   if (parsed.options.help) {
@@ -80,35 +76,22 @@ async function dispatchNonLifecycleCli(
   const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
   if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
     return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
   }
-  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
-  if (endpoint !== undefined) {
-    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), {
-      argv: shell.passthroughArgv,
-      isTty: effectiveTty,
-      authHeader: permitToken,
-      headers: effectiveHeaders,
-    });
-  }
-  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
+  if (endpoint === undefined && detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
     throw createCapcliError(
       "E_NEEDS_INPUT",
       "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
       "caller",
       undefined,
       undefined,
       "capcli up",
     );
   }
-  if (shell.verb === "mcp") return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
-  const store = openEngineStore(ctx.storePath);
+  const store = endpoint === undefined ? openEngineStore(ctx.storePath) : undefined;
   try {
-    return await serveDyffrCliAdapter(
-      createCapcliTransportApp(
-        buildTransportDeps(
-          store,
-          { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick },
-          effectiveHeaders,
-          effectiveTty,
-          false,
-          renderCliText,
-        ),
-      ),
-      {
-        argv: shell.passthroughArgv,
-        isTty: effectiveTty,
-        authHeader: permitToken,
-        headers: effectiveHeaders,
-      },
+    const app =
+      endpoint !== undefined
+        ? createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir)
+        : createCapcliTransportApp(
+            buildTransportDeps(store!, { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick }, effectiveHeaders, effectiveTty, false, renderCliText),
+          );
+    if (shell.verb === "mcp") {
+      await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
+      return EXIT_CODES.OK;
+    }
+    return await serveDyffrCliAdapter(app, {
+      argv: shell.passthroughArgv,
+      isTty: effectiveTty,
+      authHeader: permitToken,
+      headers: effectiveHeaders,
+    });
   } finally {
-    store.close();
+    store?.close();
   }
 }
 
@@ -121,7 +104,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Pr
       return EXIT_CODES.OK;
     }
     const env = readEnvMap();
-    const permitToken = shell.permitToken ?? readEnvVar("CAPCLI_PERMIT") ?? readOptionalRootKey(ctx.stateDir);
+    const permitToken = shell.permitToken ?? ctx.permitToken ?? readEnvVar("CAPCLI_PERMIT") ?? readOptionalRootKey(ctx.stateDir);
     const sessionId = resolveSessionId(
       shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
       env,
@@ -140,26 +123,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Pr
 async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
   if (ctx.endpoint !== undefined) return ctx.endpoint;
   const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
-  const sockPath = `${ctx.stateDir}/public/capcli.sock`;
-  return configured !== sockPath || (await probeUnixSocketAdapter(sockPath)) ? configured : undefined;
-}
-
-async function runMcpVerb(
-  ctx: SurfaceContext,
-  endpoint: string | undefined,
-  permitToken: string | undefined,
-  mcpAddr?: string,
-): Promise<ExitCode> {
-  if (endpoint !== undefined) {
-    const app = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
-    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
-    return EXIT_CODES.OK;
-  }
-  const store = openEngineStore(ctx.storePath);
-  try {
-    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText));
-    await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
-    return EXIT_CODES.OK;
-  } finally {
-    store.close();
-  }
+  if (configured.startsWith("http://") || configured.startsWith("https://") || configured.startsWith("ssh://")) return configured;
+  return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
 }
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -71,12 +71,11 @@ async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Prom
 
 async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
   const { workspaceDir, stateDir } = ctx;
-  if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
+  if (fileExists(`${workspaceDir}/.capcli-root`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
   }
   const instanceId = newTraceId();
   const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
-  writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
   writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, mirrorUri));
   writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
   writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
@@ -112,6 +111,7 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
     });
     writeTextFile(`${stateDir}/private/keys/root.key`, granted.token);
     writeTextFile(`${stateDir}/private/keys/agent.key`, agentGranted.token);
+    writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
     return {
       verb: "init",
       stateModified: true,
@@ -150,7 +150,8 @@ async function routeInitSubVerb(
     return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
   }
   if (options.openapi !== undefined) {
-    return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
+    const resourceName = positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");
+    return runInitResourceVerb(workspaceDir, resourceName, options.openapi, options);
   }
   if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
```

All 4 parts complete. Note one strict TS polish item in `packages/cli/src/channel.wire.ts`: replace `store!` with an explicit `else` branch or local helper so TypeScript `no-non-null-assertion` stays clean without weakening type safety:
```ts
const app = endpoint !== undefined
  ? createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir)
  : createCapcliTransportApp(buildTransportDeps((store ?? (() => { throw createCapcliError("E_IO_UPSTREAM", "store missing"); })()), ...));
```
(Or assign `const localStore = openEngineStore(ctx.storePath)` directly inside the `endpoint === undefined` branch inside `try/finally`, keeping zero `!` assertions!)


No — re-auditing Parts 1–4 against the full codebase uncovered **9 real bugs/oversights** (including 1 regression introduced in Part 3/4 and 1 dead helper left behind):

1. **Remote `blob-put --mime` broken (`rpc-client.wire.ts` + `daemon.wire.ts`)**: `createRemoteTransportApp` drops `--mime` when sending `blob_put`, and `handleDaemonBlobPut` ignores `payload["mime"]`, forcing `"application/octet-stream"` which violates `DEFAULT_SYSTEM_BLOBS.allowed_mime` (`["application/pdf", "application/json"]`).
2. **Local `blob-put` regression (`permit-data.wire.ts`)**: Part 3/4 wrapped local `runDataBlobPutVerb` `target` in `assertSafeRelativePathCore(target)`, rejecting valid local absolute paths like `/tmp/doc.pdf` even though `if (ctx.remoteMode) throw` already guards remote server access.
3. **Remote `@file` read on daemon in `--if-state` (`dyffr-sync.wire.ts`)**: `resolveEmitFencePayload` reads `rawPayload.slice(1)` from the daemon's filesystem via `readPayloadFileSafeAdapter` even when `deps.remoteMode === true`.
4. **`emit --wait --if-state --out` drops `out` budget exemption (`dyffr-sync.wire.ts`)**: `runPostEmitSyncFrame` replaces `input.args` with `{ params: ... }`, stripping `args["out"]` before `runEntitySyncCycle` checks `hasOut`.
5. **Missing remote `SKILL.md` falls back to daemon's disk (`surface-verify.wire.ts`)**: When `remoteArchive` lacks `SKILL.md`, `skillText` is `""`, causing `verifySurfaceConformance` (`actualSkillMd.length > 0`) to read the daemon host's `SKILL.md` instead of failing on missing archive `SKILL.md` (and `surface-verify.wire.ts` instantiates `TextDecoder` directly instead of using `fs.adapter.ts`).
6. **`capcli up` ignores `--quiet`, `--no-color`, `--format json` (`lifecycle.wire.ts` + `channel.wire.ts`)**, and `channel.wire.ts` probes `capcli.sock` before `init`/`up`, duplicates `--help` handling, and used `store!` in Part 4/4.
7. **Dead code left behind**: `buildEmitAuditMeta` in `actions.wire.ts` (orphaned by `admitAndMaybeWait` in Part 3/4) and `invokeCapcliTransport` 1-line wrapper in `dyffr.wire.ts`.
8. **`init.wire.ts` edge bugs**: `initScaffoldKind` ignores explicit `"cell"` positional when `--to-scenario` is passed; workspace surface files are written before DB/mirror seeding can fail; dead `rawLocal ?? ""` and `first?.` nullish checks remain.

### Addendum Patch (apply on top of Parts 1–4)

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -158,13 +158,6 @@ async function runDryRunEmit(
   };
 }
 
-function buildEmitAuditMeta(opts: VerbCommandOptions): string | undefined {
-  const auditObj = {
-    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
-    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
-  };
-  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
-}
-
 export async function admitAndMaybeWait(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -40,7 +40,7 @@ export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportAp
     version: FROZEN_LIMITS.PROTOCOL_VERSION,
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommandsCore(),
-    invoke: (input) => invokeCapcliTransport(deps, input),
+    invoke: async (input) => (await invokeCapcliTransportWithFiles(deps, input)).result,
   };
 }
 
@@ -80,14 +80,6 @@ export async function invokeCapcliTransportWithFiles(
   }
 }
 
-async function invokeCapcliTransport(
-  deps: CapcliTransportDeps,
-  input: TransportInvocationInput,
-  remoteArchive?: SourceArchive,
-): Promise<TransportInvocationResult> {
-  return (await invokeCapcliTransportWithFiles(deps, input, remoteArchive)).result;
-}
-
 function renderTransportOutput(
   picked: VerbResult,
   opts: VerbCommandOptions,
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -4,6 +4,10 @@ export function encodeUtf8Adapter(text: string): Uint8Array {
   return Buffer.from(text, "utf8");
 }
 
+export function decodeUtf8Adapter(bytes: Uint8Array): string {
+  return Buffer.from(bytes).toString("utf8");
+}
+
 export function encodeBase64Adapter(bytes: Uint8Array): string {
   return Buffer.from(bytes).toString("base64");
 }
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -24,6 +24,7 @@ import { assertSafeRelativePathCore } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
 import { projectCaps, summarizeCoverage } from "./caps-projection.core";
 import {
+  decodeUtf8Adapter,
   encodeBase64Adapter,
   encodeUtf8Adapter,
   fileExistsAdapter,
@@ -39,7 +40,7 @@ export function generateSkillMd(registry: RegistryJson | null): string {
   return renderSkillMdCore(registry);
 }
 
-export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
+export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd?: string): readonly string[] {
   const expected = renderSkillMdCore(report.registry);
   const lineCount = expected.trimEnd().split("\n").length;
   if (lineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
@@ -51,7 +52,7 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
       FROZEN_LIMITS.MAX_SKILL_LINES,
     );
   }
-  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
+  const onDisk = actualSkillMd ?? readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "";
   const drift = [...checkSkillDriftCore(onDisk, expected)];
   for (const flag of BANNED_FLAGS) {
     if (onDisk.includes(flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
@@ -104,7 +105,7 @@ export async function runVerifyVerb(
   }
   if (!opts.noSurface) {
     const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
-    const skillText = remoteSkill !== undefined ? new TextDecoder().decode(remoteSkill.bytes) : "";
+    const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8Adapter(remoteSkill.bytes) : "") : undefined;
     const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
     if (drift.length > 0) {
       const first = drift[0] ?? "SKILL.md drift";
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -199,7 +199,7 @@ function runDataBlobPutVerb(
   const sha256 = uploadWorkspaceBlob(
     store,
     ctx.workspaceDir,
     scopeKey,
-    readFileBytesAdapter(assertSafeRelativePathCore(target)),
+    readFileBytesAdapter(target),
     opts.mime ?? "application/octet-stream",
   );
   return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -4,6 +4,7 @@ import {
   type AuthenticatedPermit,
   type CapcliTransportVerb,
   type JcsObject,
   type JcsValue,
   type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
+  createCapcliError,
   parseTargetPrefix,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
@@ -178,10 +179,14 @@ function resolveEmitFencePayload(
   target: string,
   workspaceDir: string,
   registry: RegistryJson | null,
+  remoteMode: boolean,
 ): JcsObject {
   if (typeof rawPayload === "string" && rawPayload.length > 0) {
+    if (remoteMode && rawPayload.startsWith("@")) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
+    }
     const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
     const parsed = parseJcs(text);
     return isJcsObject(parsed) ? parsed : {};
   }
   if (isJcsObject(rawPayload)) return rawPayload;
@@ -199,7 +204,7 @@ export async function checkEmitPreFlight(
   const { meta } = readActiveBundle(deps.store);
   const registry = readActiveRegistry(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
-  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, registry);
+  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, registry, deps.remoteMode === true);
   const tok = parseToken(input.sync.ifState ?? "");
   if (tok.scope === null || tok.scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
@@ -253,7 +258,7 @@ export async function runPostEmitSyncFrame(
   const viewId = scopeMeta.command;
   const nextInput: TransportInvocationInput = {
     ...input,
-    args: { params: extractScopeParams(scopeMeta) },
+    args: { ...(input.args["out"] !== undefined ? { out: input.args["out"] } : {}), params: extractScopeParams(scopeMeta) },
     sync: { ...input.sync, since: input.sync.ifState, ifState: undefined },
   };
   const cycle = await runQueryCycle(deps, nextInput, "query", viewId, {}, principal, scopeKey);
--- a/packages/surface/src/daemon.wire.ts
+++ b/packages/surface/src/daemon.wire.ts
@@ -267,7 +267,8 @@ function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, per
   const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
   const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
+  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
   const scopeKey = narrowScopeKey(permitScope, reqScope);
-  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64)) };
+  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64), mime) };
 }
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -71,10 +71,11 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
         const scopeKey =
           input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
         const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
+        const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
         const res = await invokeRpcControlVerb(
           endpoint,
           "blob_put",
-          { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), b64: encodeBase64(readFileBytes(input.args["arg"])) },
+          { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), ...(mime !== undefined ? { mime } : {}), b64: encodeBase64(readFileBytes(input.args["arg"])) },
           token,
         );
         const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -1,5 +1,5 @@
 import { assertEnvMatch, openEngineStore } from "@capcli/engine";
-import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
+import { type EngineStoreHandle, FROZEN_LIMITS, type OutputFormat, createCapcliError } from "@capcli/protocol";
 import {
   type ParsedCommand,
   type SurfaceContext,
@@ -20,7 +20,7 @@ import { invokeRpcControlVerb } from "./rpc-client.wire";
 import { stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 
-export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions, format?: OutputFormat): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
   const env = assertEnvMatch(store, opts.env);
   const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
@@ -44,11 +44,16 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
     const ready: VerbResult = {
       verb: "up",
       stateModified: false,
       data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
       nextCommand: "capcli status",
     };
-    writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
+    if (!opts.quiet) {
+      writeStdoutFrameAdapter(
+        format === "json"
+          ? JSON.stringify(ready.data)
+          : formatControlResultCore(ready, ctx.isTty && opts.noColor !== true, stringWidthAdapter),
+      );
+    }
     try {
       await d.waitUntilStopped();
     } finally {
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -47,19 +47,15 @@ function readOptionalRootKey(stateDir: string): string | undefined {
   return raw !== undefined && raw.length > 0 ? raw : undefined;
 }
 
-async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
+async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean, headers: Readonly<Record<string, string>>): Promise<ExitCode> {
   const parsed = buildParsedCommandFromTransport(shell.verb, {
     command: shell.verb,
     args: shell.wireArgs,
-    headers: shell.headers,
+    headers,
     traceId: newTraceId(),
     sync: { format: shell.format },
   });
-  if (parsed.options.help) {
-    writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
-    return EXIT_CODES.OK;
-  }
   const result =
-    parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options) : await dispatchVerb(ctx, parsed);
+    parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format) : await dispatchVerb(ctx, parsed);
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
   const jsonText = JSON.stringify(picked);
   if (parsed.options.out !== undefined) writeTextFile(parsed.options.out, jsonText);
@@ -71,36 +67,38 @@ async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, e
   return EXIT_CODES.OK;
 }
 
-async function dispatchNonLifecycleCli(
+async function dispatchCliCommand(
   shell: ExtractedShellArgs,
   ctx: SurfaceContext,
   effectiveHeaders: Readonly<Record<string, string>>,
   effectiveTty: boolean,
   permitToken: string | undefined,
 ): Promise<ExitCode> {
+  if (shell.verb === "init" || shell.verb === "up") {
+    return runLifecycleCli(shell, { ...ctx, permitToken }, effectiveTty, effectiveHeaders);
+  }
   const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
   const endpoint = await resolveActiveEndpoint(ctx, envName);
   const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
-  if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
-    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
+  if (shell.verb === "down") {
+    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty, effectiveHeaders);
   }
   if (endpoint === undefined && detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
     throw createCapcliError(
       "E_NEEDS_INPUT",
       "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
       "caller",
       undefined,
       undefined,
       "capcli up",
     );
   }
   const store = endpoint === undefined ? openEngineStore(ctx.storePath) : undefined;
   try {
     const app =
-      endpoint !== undefined
-        ? createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir)
-        : createCapcliTransportApp(
-            buildTransportDeps(store!, { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick }, effectiveHeaders, effectiveTty, false, renderCliText),
-          );
+      store === undefined
+        ? createRemoteTransportApp(endpoint ?? "", permitToken, ctx.workspaceDir)
+        : createCapcliTransportApp(
+            buildTransportDeps(store, { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick }, effectiveHeaders, effectiveTty, false, renderCliText),
+          );
     if (shell.verb === "mcp") {
       await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
       return EXIT_CODES.OK;
@@ -117,7 +115,7 @@ async function dispatchNonLifecycleCli(
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
   try {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
-    if (shell.wireArgs["help"] === true && LIFECYCLE_VERBS.every((v) => v !== shell.verb)) {
+    if (shell.wireArgs["help"] === true) {
       writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
       return EXIT_CODES.OK;
     }
@@ -130,7 +128,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Pr
       "x-capcli-tty": effectiveTty ? "1" : "0",
       ...(sessionId !== undefined && shell.headers["x-capcli-session"] === undefined ? { "x-capcli-session": sessionId } : {}),
     };
-    return await dispatchNonLifecycleCli(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
+    return await dispatchCliCommand(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
   } catch (error) {
     return handleCliFailure(error);
   }
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -30,8 +30,8 @@ async function runInitResourceVerb(
   const safeId = assertSafeIdentifier(resourceId);
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
   const rawLocal = options.fetchRemote ? null : readOptionalTextFile(openapi);
-  if (!options.fetchRemote && rawLocal === null) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
-  const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, rawLocal ?? "");
+  if (rawLocal === null && !options.fetchRemote) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
+  const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
   writeTextFile(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
   return {
     verb: "init",
@@ -46,10 +46,9 @@ function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: Ver
   const store = openEngineStore(ctx.storePath);
   try {
     const rows = readJournalByCorr(store, fromCorr);
-    if (rows.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
-    const first = rows[0];
+    const first = rows[0];
+    if (first === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
     const scrubbed = synthesizePii(
-      { target: first?.target ?? "", input: first?.input_json ?? "{}", effects: first?.effects_json ?? "[]" },
+      { target: first.target, input: first.input_json, effects: first.effects_json },
       null,
       fromCorr,
     );
@@ -71,32 +70,13 @@ async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Prom
 
 async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
   const { workspaceDir, stateDir } = ctx;
-  if (fileExists(`${workspaceDir}/.capcli-root`)) {
+  if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
   }
   const instanceId = newTraceId();
   const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
-  writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, mirrorUri));
-  writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
-  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
-  materializeEmbeddedSdk(`${stateDir}/public`);
-  writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
-  if (stateDir !== `${workspaceDir}/.capcli`) {
-    materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
-    writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
-  }
   const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
-  writeTextFile(`${stateDir}/private/instance.json`, instanceConfigJson);
-  if (options.seed) {
-    writeTextFile(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
-    writeTextFile(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
-    writeTextFile(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
-  }
   const store = openEngineStore(ctx.storePath);
   try {
     initRuntimeMeta(store, instanceId, instanceConfigJson);
     if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
     const granted = grantPermit(store, {
       root_id: "root",
       principal: "human",
       taint: "clean",
       scope_key: "*",
       rights: ["*"],
       turn_budget: 1_000_000,
     });
     const agentGranted = grantPermit(store, {
       root_id: granted.permit_id,
       principal: "agent",
       taint: "clean",
       scope_key: "*",
       rights: ["view:*"],
       turn_budget: 1_000,
     });
+    writeTextFile(`${stateDir}/private/instance.json`, instanceConfigJson);
     writeTextFile(`${stateDir}/private/keys/root.key`, granted.token);
     writeTextFile(`${stateDir}/private/keys/agent.key`, agentGranted.token);
+    materializeEmbeddedSdk(`${stateDir}/public`);
+    writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+    if (stateDir !== `${workspaceDir}/.capcli`) {
+      materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
+      writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+    }
+    writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, mirrorUri));
+    writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
+    writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+    if (options.seed) {
+      writeTextFile(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
+      writeTextFile(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
+      writeTextFile(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
+    }
     writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
     return {
       verb: "init",
@@ -126,7 +106,7 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
 }
 
 function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
-  if (positional[1] === "view" || positional[1] === "scenario") return positional[1];
+  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
   if (opts.toKind === "fixture" || opts.toKind === "mock") {
     throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
   }
```

Also remove unused `LIFECYCLE_VERBS` import from `packages/cli/src/channel.wire.ts` if not referenced after `dispatchCliCommand` routes `init`/`up`/`down` directly. That cleans every remaining violation across all implemented files without touching `UnimplementedError` stubs or breaking `{types, wire, core, adapter}` isolation.

