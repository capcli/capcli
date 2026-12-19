**`x = 4` parts** (Part 1/4 below).

Plan across parts:
* **1/4:** `@capcli/protocol` + `@capcli/engine` (`capcli.db` read boundary moved out of `cli`)
* **2/4:** `@capcli/surface` (`package.json`, `*.types.ts`, `*.core.ts`, `*.adapter.ts`)
* **3/4:** `@capcli/surface` (`*.wire.ts`, `src/index.ts`)
* **4/4:** `@capcli/cli` (slimmed CLI/MCP channel, file deletions, root workspace wiring note for unprinted `scripts/`/`tsconfig`)

---

### Part 1/4 — `@capcli/protocol` + `@capcli/engine` Read Boundary

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -5,6 +5,7 @@
   Effect,
   JcsObject,
   JcsValue,
+  JournalOutcome,
   SignalPrecondition,
   SignalPriority,
   Taint,
@@ -208,3 +209,28 @@
   readonly would_deny: readonly DiagnosticCode[];
   readonly state_modified: false;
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
+export interface JournalTurnsFilter {
+  readonly cellType?: string | undefined;
+  readonly permitId?: string | undefined;
+  readonly scopeKey: string;
+  readonly sinceTs?: number | undefined;
+  readonly outcome?: JournalOutcome | undefined;
+  readonly sessionId?: string | undefined;
+  readonly limit: number;
+}
+
+export interface AttentionSnapshot {
+  readonly quarantined: number;
+  readonly dlq: number;
+  readonly ambiguousIo: number;
+  readonly awaitingApproval: number;
+}
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -71,12 +71,15 @@
   AdmissionEmitInput,
   AdmissionEmitResult,
   AppliedBundleInput,
+  AttentionSnapshot,
   BlobRefInput,
   BlobRow,
   BundleRow,
   CellRepairResult,
   DispatchCycleResult,
   EngineStoreHandle,
   IoExecutionResult,
+  JournalTurnsFilter,
   LifecycleSweepResult,
+  LiveCellSummary,
   MirrorConfig,
   MirrorHead,
   MirrorLease,
```

```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -1,6 +1,7 @@
 import {
   type AdmissionEmitInput,
   type AdmissionEmitResult,
+  type AttentionSnapshot,
   type DispatchCycleResult,
   type EngineStoreHandle,
   type IoExecutionResult,
@@ -127,9 +128,6 @@
   throw new UnimplementedError("sqlite.restoreSnapshot");
 }
 
-export function readAttentionSnapshotAdapter(
-  _store: EngineStoreHandle,
-  _scopeKey: string,
-): { readonly quarantined: number; readonly dlq: number; readonly ambiguousIo: number; readonly awaitingApproval: number } {
+export function readAttentionSnapshotAdapter(_store: EngineStoreHandle, _scopeKey: string): AttentionSnapshot {
   throw new UnimplementedError("sqlite.readAttentionSnapshot");
 }
```

```diff
--- /dev/null
+++ b/packages/engine/src/sqlite-read.adapter.ts
@@ -0,0 +1,152 @@
+import { Database } from "bun:sqlite";
+import { type EngineStoreHandle, type JournalOutcome, type JournalTurnsFilter, type LiveCellSummary, parseTargetPrefix } from "@capcli/protocol";
+import type { JournalRow } from "./store.types";
+
+const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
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
+const JOURNAL_COLS = [
+  "seq",
+  "turn_id",
+  "signal_id",
+  "corr_id",
+  "target",
+  "cell_type",
+  "partition_key",
+  "scope_key",
+  "permit_id",
+  "audit_meta_json",
+  "input_json",
+  "pre_state_json",
+  "prefetched_json",
+  "ctx_ts",
+  "outcome",
+  "duration_ms",
+  "attempts",
+  "budget_spent",
+  "error_code",
+  "state_diff_json",
+  "effects_json",
+  "logs_json",
+  "ingest_ts",
+] as const;
+
+const str = (v: unknown): string => (typeof v === "string" ? v : "");
+const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
+const num = (v: unknown): number => (typeof v === "number" ? v : 0);
+
+function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
+  return typeof value === "object" && value !== null && keys.every((k) => k in value);
+}
+
+function decodeJournalRow(value: unknown): JournalRow | null {
+  if (typeof value !== "object" || value === null) return null;
+  const entries = new Map(Object.entries(value));
+  if (!JOURNAL_COLS.every((k) => entries.has(k))) return null;
+  const outcome = JOURNAL_OUTCOMES.find((o) => o === entries.get("outcome"));
+  if (outcome === undefined) return null;
+  return {
+    seq: num(entries.get("seq")),
+    turn_id: str(entries.get("turn_id")),
+    signal_id: str(entries.get("signal_id")),
+    corr_id: str(entries.get("corr_id")),
+    target: str(entries.get("target")),
+    cell_type: str(entries.get("cell_type")),
+    partition_key: str(entries.get("partition_key")),
+    scope_key: str(entries.get("scope_key")),
+    permit_id: str(entries.get("permit_id")),
+    audit_meta_json: optStr(entries.get("audit_meta_json")),
+    input_json: str(entries.get("input_json")),
+    pre_state_json: optStr(entries.get("pre_state_json")),
+    prefetched_json: optStr(entries.get("prefetched_json")),
+    ctx_ts: num(entries.get("ctx_ts")),
+    outcome,
+    duration_ms: num(entries.get("duration_ms")),
+    attempts: num(entries.get("attempts")),
+    budget_spent: num(entries.get("budget_spent")),
+    error_code: optStr(entries.get("error_code")),
+    state_diff_json: optStr(entries.get("state_diff_json")),
+    effects_json: str(entries.get("effects_json")),
+    logs_json: str(entries.get("logs_json")),
+    ingest_ts: num(entries.get("ingest_ts")),
+  };
+}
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
+function queryJournalRows(dbPath: string, whereSql: string, tailSql: string, params: readonly (string | number)[]): readonly JournalRow[] {
+  return withReadonlyCapcliDb(dbPath, (db) =>
+    db
+      .query(`SELECT * FROM journal WHERE ${whereSql} ${tailSql}`)
+      .all(...params)
+      .flatMap((row) => {
+        const decoded = decodeJournalRow(row);
+        return decoded !== null ? [decoded] : [];
+      }),
+  );
+}
+
+export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
+  return queryJournalRows(store.dbPath, "cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)", "ORDER BY seq ASC", [
+    cellType,
+    scopeKey,
+    scopeKey,
+  ]);
+}
+
+export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
+  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
+  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
+  const optionalClauses: readonly [boolean, string, string | number | undefined][] = [
+    [filter.cellType !== undefined, "cell_type = ?", filter.cellType],
+    [filter.permitId !== undefined, "permit_id = ?", filter.permitId],
+    [filter.sinceTs !== undefined, "ingest_ts >= ?", filter.sinceTs],
+    [filter.outcome !== undefined, "outcome = ?", filter.outcome],
+    [filter.sessionId !== undefined, "json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
+  ];
+  for (const [present, clause, value] of optionalClauses) {
+    if (present && value !== undefined) {
+      clauses.push(clause);
+      params.push(value);
+    }
+  }
+  params.push(filter.limit);
+  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
+}
+
+export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
+  return queryJournalRows(store.dbPath, "turn_id = ? AND (? = '*' OR scope_key = ?)", "LIMIT 1", [turnId, scopeKey, scopeKey])[0] ?? null;
+}
+
+export function readJournalByCorrScopedAdapter(
+  store: EngineStoreHandle,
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
+  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY seq ASC", params);
+}
+
+export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
+  return queryJournalRows(
+    store.dbPath,
+    "json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?)",
+    "ORDER BY seq ASC",
+    [sessionId, scopeKey, scopeKey],
+  );
+}
+
+export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
+  return queryJournalRows(store.dbPath, "(? = '*' OR scope_key = ?)", "ORDER BY seq DESC LIMIT 1", [scopeKey, scopeKey])[0] ?? null;
+}
+
+export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
+  return withReadonlyCapcliDb(store.dbPath, (db) => {
+    const cellRows = db
+      .query(
+        "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
+      )
+      .all(scopeKey, scopeKey);
+    const dlqRows = db
+      .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
+      .all(scopeKey, scopeKey);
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
+      if (!hasProps(r, ["cell_type", "status", "cnt"])) continue;
+      const acc = getAcc(str(r.cell_type));
+      acc.rows += num(r.cnt);
+      acc.statuses[str(r.status)] = (acc.statuses[str(r.status)] ?? 0) + num(r.cnt);
+      if (r.status === "quarantined") acc.quarantined += num(r.cnt);
+    }
+    for (const d of dlqRows) {
+      if (!hasProps(d, ["target", "cnt"])) continue;
+      const cellType = parseTargetPrefix(str(d.target)).cellId;
+      if (cellType.length > 0) getAcc(cellType).dlq += num(d.cnt);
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
+export function readResourceAmbiguousCountAdapter(
+  store: EngineStoreHandle,
+  resourceId: string | null,
+  scopeKey: string,
): Readonly<Record<string, number>> {
+  return withReadonlyCapcliDb(store.dbPath, (db) =>
+    Object.fromEntries(
+      db
+        .query(
+          "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
+        )
+        .all(resourceId, resourceId, scopeKey, scopeKey)
+        .flatMap((r) => (hasProps(r, ["resource_id", "cnt"]) ? ([[str(r.resource_id), num(r.cnt)]] as const) : [])),
+    ),
+  );
+}
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -1,16 +1,29 @@
 import {
+  type AttentionSnapshot,
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type InstanceConfig,
   type IsolationLevel,
+  type JournalTurnsFilter,
+  type LiveCellSummary,
   type RegistryJson,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
   parseCellRef,
 } from "@capcli/protocol";
 import type { CutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
 import { compressBytesMapZstAdapter, detectIsolationLevelAdapter, extractBundleZstAdapter, nowMsAdapter } from "./fs-vault.adapter";
 import { readAttentionSnapshotAdapter } from "./sqlite-ops.adapter";
+import {
+  readCellSummariesAdapter,
+  readCommittedCellJournalRowsAdapter,
+  readJournalByCorrScopedAdapter,
+  readJournalTurnByIdAdapter,
+  readJournalTurnsAdapter,
+  readLastJournalRowAdapter,
+  readResourceAmbiguousCountAdapter,
+  readSessionJournalRowsAdapter,
+} from "./sqlite-read.adapter";
 import {
   commitCutoverAtomicAdapter,
   execSqliteDdlAdapter,
@@ -34,6 +47,7 @@
   parseRegistryJsonCore,
   parseRuntimeInstanceConfigCore,
 } from "./store.core";
+import type { JournalRow } from "./store.types";
 
 export function openEngineStore(dbPath: string): EngineStoreHandle {
   const safePath = assertSafeDbPathCore(dbPath);
@@ -108,9 +122,42 @@
   return compressBytesMapZstAdapter(cellJsFiles);
 }
 
-export function readAttentionSnapshot(
+export function readAttentionSnapshot(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
+  return readAttentionSnapshotAdapter(store, scopeKey);
+}
+
+export function readCommittedCellJournalRows(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
+  return readCommittedCellJournalRowsAdapter(store, cellType, scopeKey);
+}
+
+export function readJournalTurns(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
+  return readJournalTurnsAdapter(store, filter);
+}
+
+export function readJournalTurnById(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
+  return readJournalTurnByIdAdapter(store, turnId, scopeKey);
+}
+
+export function readJournalByCorrScoped(
   store: EngineStoreHandle,
+  corrId: string,
   scopeKey: string,
-): { readonly quarantined: number; readonly dlq: number; readonly ambiguousIo: number; readonly awaitingApproval: number } {
-  return readAttentionSnapshotAdapter(store, scopeKey);
+  sessionId?: string,
+): readonly JournalRow[] {
+  return readJournalByCorrScopedAdapter(store, corrId, scopeKey, sessionId);
+}
+
+export function readSessionJournalRows(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
+  return readSessionJournalRowsAdapter(store, sessionId, scopeKey);
+}
+
+export function readLastJournalRow(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
+  return readLastJournalRowAdapter(store, scopeKey);
+}
+
+export function readCellSummaries(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
+  return readCellSummariesAdapter(store, scopeKey);
+}
+
+export function readResourceAmbiguousCounts(
+  store: EngineStoreHandle,
+  resourceId: string | null,
+  scopeKey: string,
+): Readonly<Record<string, number>> {
+  return readResourceAmbiguousCountAdapter(store, resourceId, scopeKey);
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -55,10 +55,18 @@
   readActiveRegistry,
   readAppliedBundle,
   readAttentionSnapshot,
+  readCellSummaries,
+  readCommittedCellJournalRows,
   readInstanceConfig,
+  readJournalByCorrScoped,
+  readJournalTurnById,
+  readJournalTurns,
+  readLastJournalRow,
   parseRegistryJson,
   readPendingUpcastCells,
   readPendingUpcastSignals,
+  readResourceAmbiguousCounts,
   readRuntimeMeta,
+  readSessionJournalRows,
   reconcileCellIndexes,
   repairQuarantinedCell,
 } from "./store.wire";
```



Reply `next` for **Part 2/4 (`@capcli/surface` manifest, types, core, adapters)**.


### Part 2/4 — `@capcli/surface` Package Manifest, Types, Core & Adapters

```diff
--- /dev/null
+++ b/packages/surface/package.json
@@ -0,0 +1,22 @@
+{
+  "name": "@capcli/surface",
+  "version": "1.0.0",
+  "type": "module",
+  "files": ["dist"],
+  "dependencies": {
+    "@capcli/protocol": "workspace:*",
+    "@capcli/engine": "workspace:*",
+    "@capcli/governance": "workspace:*",
+    "@capcli/sdk": "workspace:*",
+    "@dyffr/codec": "^1.0.0",
+    "@dyffr/contracts": "^1.0.0",
+    "@dyffr/merkle": "^1.0.0",
+    "@dyffr/viewsig": "^1.0.0"
+  },
+  "exports": {
+    ".": {
+      "bun": "./src/index.ts",
+      "types": "./dist/index.d.ts",
+      "default": "./dist/index.js"
+    }
+  }
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/projection.types.ts
@@ -0,0 +1,163 @@
+import type {
+  Effect,
+  ExpectedEffectSpec,
+  JcsObject,
+  JournalOutcome,
+  LiveCellSummary,
+  PendingApplyRow,
+  PermitSummary,
+  Principal,
+  RegistryCellEntry,
+  SimulateTurnResult,
+  Taint,
+  VaultRef,
+} from "@capcli/protocol";
+
+export interface CoveragePermitInput {
+  readonly id: string;
+  readonly principal: Principal;
+  readonly taint: Taint;
+  readonly scope_key: string;
+  readonly rights: readonly string[];
+}
+
+export interface CellCoverageSummary {
+  readonly covered: readonly string[];
+  readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
+  readonly total: number;
+  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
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
+    readonly cell_type: string;
+    readonly scope_key: string;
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
+export type FixtureDryRunResult =
+  | (SimulateTurnResult & { readonly match: true })
+  | (SimulateTurnResult & {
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
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
```

```diff
--- /dev/null
+++ b/packages/surface/src/surface.types.ts
@@ -0,0 +1,134 @@
+import type {
+  AuthenticatedPermit,
+  CapcliVerb,
+  Diagnostic,
+  ExitCode,
+  JcsObject,
+  JournalOutcome,
+  Principal,
+  RuntimeEnv,
+  ScaffoldTargetKind,
+  SimulateTurnResult,
+  Taint,
+} from "@capcli/protocol";
+import type { FramePayload } from "@dyffr/contracts";
+import type {
+  CapsResult,
+  DriftEntry,
+  FixtureDryRunResult,
+  InspectCellResult,
+  InspectCorrResult,
+  InspectResourceResult,
+  InspectSessionResult,
+  InspectTurnResult,
+} from "./projection.types";
+
+export type SurfacePresentation =
+  | { readonly kind: "caps"; readonly value: CapsResult }
+  | { readonly kind: "drift"; readonly value: readonly DriftEntry[] }
+  | { readonly kind: "inspect_cell"; readonly value: InspectCellResult }
+  | { readonly kind: "inspect_turn"; readonly value: InspectTurnResult }
+  | { readonly kind: "inspect_session"; readonly value: InspectSessionResult }
+  | { readonly kind: "inspect_corr"; readonly value: InspectCorrResult }
+  | { readonly kind: "inspect_resource"; readonly value: InspectResourceResult }
+  | { readonly kind: "dry_run"; readonly value: SimulateTurnResult | FixtureDryRunResult };
+
+export interface VerbResult {
+  readonly verb: CapcliVerb;
+  readonly stateModified: boolean;
+  readonly data: JcsObject;
+  readonly presentation?: SurfacePresentation | undefined;
+  readonly entities?: readonly JcsObject[] | undefined;
+  readonly syncFrame?: FramePayload | undefined;
+  readonly clientFiles?: Readonly<Record<string, string>> | undefined;
+  readonly nextCommand: string;
+}
+
+export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;
+
+export interface VerbCommandOptions {
+  readonly env?: RuntimeEnv | undefined;
+  readonly permit?: string | undefined;
+  readonly scopeKey?: string | undefined;
+  readonly intent?: string | undefined;
+  readonly corrId?: string | undefined;
+  readonly pick?: string | undefined;
+  readonly out?: string | undefined;
+  readonly dryRun?: boolean | undefined;
+  readonly confirm?: boolean | undefined;
+  readonly quiet?: boolean | undefined;
+  readonly noColor?: boolean | undefined;
+  readonly help?: boolean | undefined;
+  readonly sliceCell?: string | undefined;
+  readonly seed?: boolean | undefined;
+  readonly mirror?: string | undefined;
+  readonly refreshSurface?: boolean | undefined;
+  readonly fromCorr?: string | undefined;
+  readonly toKind?: ScaffoldTargetKind | undefined;
+  readonly openapi?: string | undefined;
+  readonly ops?: readonly string[] | undefined;
+  readonly fetchRemote?: boolean | undefined;
+  readonly inferFromProbe?: string | undefined;
+  readonly attention?: boolean | undefined;
+  readonly caps?: boolean | undefined;
+  readonly drift?: boolean | undefined;
+  readonly receipt?: boolean | undefined;
+  readonly watch?: boolean | undefined;
+  readonly fast?: boolean | undefined;
+  readonly contractsOnly?: boolean | undefined;
+  readonly inferRights?: boolean | undefined;
+  readonly noSurface?: boolean | undefined;
+  readonly bundleOut?: string | undefined;
+  readonly stageOnly?: boolean | undefined;
+  readonly approveId?: string | undefined;
+  readonly rejectId?: string | undefined;
+  readonly expectedEpoch?: number | undefined;
+  readonly dedupKey?: string | undefined;
+  readonly wait?: boolean | undefined;
+  readonly replayDlq?: string | undefined;
+  readonly target?: string | undefined;
+  readonly session?: string | undefined;
+  readonly forPermit?: string | undefined;
+  readonly turns?: boolean | undefined;
+  readonly within?: string | undefined;
+  readonly outcome?: JournalOutcome | undefined;
+  readonly limit?: number | undefined;
+  readonly fixture?: string | undefined;
+  readonly state?: string | undefined;
+  readonly principal?: Principal | undefined;
+  readonly taint?: Taint | undefined;
+  readonly rights?: readonly string[] | undefined;
+  readonly turnBudget?: number | undefined;
+  readonly webhook?: string | undefined;
+  readonly note?: string | undefined;
+  readonly mime?: string | undefined;
+  readonly dropPoison?: boolean | undefined;
+  readonly resolution?: "ok" | "fail" | undefined;
+  readonly payload?: string | undefined;
+  readonly recovery?: boolean | undefined;
+  readonly webhookAddr?: string | undefined;
+  readonly rpcAddr?: string | undefined;
+  readonly mcpAddr?: string | undefined;
+}
+
+export interface ParsedCommand {
+  readonly verb: CapcliVerb;
+  readonly positional: readonly string[];
+  readonly options: VerbCommandOptions;
+}
+
+export interface RpcServerHandle {
+  readonly endpoint: string;
+  readonly stop: () => Promise<void>;
+}
+
+export interface SurfaceContext {
+  readonly workspaceDir: string;
+  readonly stateDir: string;
+  readonly storePath: string;
+  readonly isTty: boolean;
+  readonly endpoint?: string | undefined;
+  readonly permitToken?: string | undefined;
+  readonly peerUid?: number | undefined;
+  readonly hostUid?: number | undefined;
+  readonly preAuth?: AuthenticatedPermit | undefined;
+  readonly remoteMode?: boolean | undefined;
+  readonly traceId?: string | undefined;
+  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
+}
+
+export type CaughtFailure =
+  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
+  | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
+  | { readonly kind: "other"; readonly message: string };
+
+export interface DaemonStartOptions {
+  readonly env: RuntimeEnv;
+  readonly workspaceDir: string;
+  readonly stateDir: string;
+  readonly mirrorUri?: string | undefined;
+  readonly webhookAddr: string;
+  readonly rpcAddr?: string | undefined;
+  readonly recovery?: boolean | undefined;
+}
+
+export interface DaemonHandle {
+  readonly rpcEndpoint: string;
+  readonly webhookAddr: string;
+  readonly stop: () => Promise<void>;
+  readonly waitUntilStopped: () => Promise<void>;
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr.types.ts
@@ -0,0 +1,100 @@
+import type { DiagnosticCode, EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
+import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
+import type { CompiledEntityPolicy, CryptoProvider, EntityRecord, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
+import type { SurfaceTextRenderer, VerbResult } from "./surface.types";
+
+export interface RawSyncDbHandle {
+  readonly findBaselineCandidates: (
+    scope: string,
+    stateDigest: string,
+  ) => readonly {
+    readonly scope: string;
+    readonly stateDigest: string;
+    readonly cas: string;
+    readonly readEpoch: number;
+    readonly bundleSha: string;
+    readonly entitiesJson: string;
+  }[];
+  readonly putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) => void;
+  readonly findScopeMetaCandidates: (scopeOrPrefix: string) => readonly { readonly scope: string; readonly metaJson: string }[];
+  readonly putScopeMeta: (scope: string, metaJson: string) => void;
+  readonly close: () => void;
+}
+
+export interface SyncDbHandle {
+  readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
+  readonly putBaseline: (record: CachedBaselineRecord) => void;
+  readonly getScopeMeta: (scopeOrPrefix: string) => ScopeMetadata | null;
+  readonly putScopeMeta: (meta: ScopeMetadata) => void;
+  readonly close: () => void;
+}
+
+export interface SurfaceSyncDbConfig {
+  readonly dbPath: string;
+  readonly hmacKeyPath: string;
+  readonly protocolVer: ProtocolVersion;
+  readonly maxBaselinesPerScope: number;
+}
+
+export interface CachedBaselineRecord {
+  readonly scope: string;
+  readonly stateDigest: string;
+  readonly cas: string;
+  readonly entities: readonly EntityRecord[];
+  readonly readEpoch: number;
+  readonly bundleSha: string;
+}
+
+export interface SyncScopeMeta {
+  readonly viewId: string;
+  readonly registryView: RegistryViewEntry;
+  readonly policy: CompiledEntityPolicy<EntityRecord>;
+  readonly codec: CodecInstance<EntityRecord>;
+  readonly scope: string;
+}
+
+export interface CapcliTransportDeps {
+  readonly store: EngineStoreHandle;
+  readonly workspaceDir: string;
+  readonly stateDir: string;
+  readonly endpoint?: string | undefined;
+  readonly permitToken: string | undefined;
+  readonly peerUid?: number | undefined;
+  readonly hostUid?: number | undefined;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly isTty: boolean;
+  readonly syncDb: SurfaceSyncDbConfig;
+  readonly remoteMode?: boolean | undefined;
+  readonly renderText?: SurfaceTextRenderer | undefined;
+  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
+}
+
+export interface SyncSnapshotPayload {
+  readonly items: readonly JsonObject[];
+  readonly readEpoch: number;
+  readonly viewSha256: string;
+  readonly pagination: ViewPagination;
+}
+
+export interface SyncReadCycleInput {
+  readonly viewId: string;
+  readonly params: JsonObject;
+  readonly scopeKey: string;
+  readonly principal: string;
+  readonly crypto: CryptoProvider;
+  readonly syncDb: SyncDbHandle;
+  readonly currWriteSeq: number;
+  readonly activeBundleSha: string;
+  readonly view: ViewOptions;
+  readonly sinceToken?: string | undefined;
+  readonly haveToken?: string | undefined;
+  readonly loadSnapshot: () => SyncSnapshotPayload;
+}
+
+export interface SyncReadCycleResult {
+  readonly frame: FrameResult;
+  readonly baselinesPut: readonly CachedBaselineRecord[];
+  readonly viewSha256: string;
+  readonly pagination: ViewPagination;
+}
+
+export type EmitPreFlightResult =
+  | { readonly ok: true; readonly scopeKey: string; readonly scopeMeta: ScopeMetadata }
+  | {
+      readonly ok: false;
+      readonly code: DiagnosticCode;
+      readonly message: string;
+      readonly divergenceText: string;
+      readonly nextToken: string | null;
+    };
```

```diff
--- /dev/null
+++ b/packages/surface/src/archive.core.ts
@@ -0,0 +1,51 @@
+import {
+  DEFAULT_SYSTEM_BLOBS,
+  type JcsValue,
+  type SourceArchive,
+  type SourceArchiveEntry,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/protocol";
+
+export function normalizeWorktreeArchiveCore(_entries: readonly SourceArchiveEntry[], _sliceCell?: string): SourceArchive {
+  throw new UnimplementedError("archive.normalizeWorktree");
+}
+
+export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
+  throw new UnimplementedError("archive.validateBundleExport");
+}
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
+
+export function parseSystemBlobPolicyCore(manifestJson: string | null): {
+  readonly maxUploadBytes: number;
+  readonly allowedMime: readonly string[];
+  readonly strictBlobIsolation: boolean;
+} {
+  if (manifestJson === null) {
+    return {
+      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
+      allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime,
+      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
+    };
+  }
+  throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/surface-policy.core.ts
@@ -0,0 +1,158 @@
+import {
+  CLI_COMMAND_SPECS,
+  CLI_FLAG_SPECS,
+  type CapcliVerb,
+  type CliFlagSpec,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type Principal,
+  TOKEN_CAGE,
+  createCapcliError,
+} from "@capcli/protocol";
+import { isJcsObject } from "@capcli/sdk";
+import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, TransportCommandSpec } from "@dyffr/contracts";
+import type { InspectTargetResolution } from "./projection.types";
+import type { VerbCommandOptions } from "./surface.types";
+
+const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
+  string: "string",
+  boolean: "boolean",
+  number: "number",
+  string_list: "array",
+};
+
+const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
+  type: KIND_TYPE_MAP[spec.kind],
+  description: spec.description,
+  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
+  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
+});
+
+export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
+  const universalProps = Object.fromEntries(CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => [s.wireKey, toPropSchema(s)]));
+  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
+    const props: Record<string, JsonSchemaProperty> = { ...universalProps };
+    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
+    for (const f of CLI_FLAG_SPECS) {
+      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) props[f.wireKey] = toPropSchema(f);
+    }
+    const inputSchema: JsonSchemaObject = {
+      type: "object",
+      properties: props,
+      required: cmd.requiredWireKeys,
+      additionalProperties: false,
+    };
+    return {
+      name: cmd.verb,
+      kind: cmd.kind === "mutate" ? "mutate" : "query",
+      description: cmd.description,
+      inputSchema,
+      requireOpId: false,
+      argKeys: Object.keys(props),
+    };
+  });
+}
+
+function isAgentHarnessVar(key: string, val: string | undefined): boolean {
+  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
+}
+
+export function resolveEffectiveTtyCore(
+  isTty: boolean,
+  principal: Principal,
+  envVars: Readonly<Record<string, string | undefined>>,
+): boolean {
+  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
+  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
+  const dumbTerm = envVars["TERM"] === "dumb";
+  return isTty && !noColor && !dumbTerm && !Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
+}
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
+  if (!Number.isInteger(raw) || raw <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "--limit must be a positive integer");
+  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
+}
+
+const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = [
+  "turn",
+  "corr",
+  "session",
+  "view",
+  "resource_meta",
+  "view_meta",
+];
+
+export function assertSyncFlagsAllowedCore(
+  verb: CapcliVerb,
+  wireArgs: JsonObject,
+  sync: AxisFlags,
+  inspectKind?: InspectTargetResolution["kind"],
+): void {
+  if (sync.ifState !== undefined && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
+  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
+  if (!hasViewSync) return;
+  if (verb === "query") return;
+  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
+  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
+  throw createCapcliError("E_BANNED_FLAG", `sync flags are invalid for ${verb}`);
+}
+
+export function assertInspectFlagApplicabilityCore(
+  kind: InspectTargetResolution["kind"],
+  opts: VerbCommandOptions,
+  sync?: AxisFlags,
+): void {
+  if (opts.forPermit !== undefined && kind !== "cell") throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
+  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
+    throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
+  }
+  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
+    throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
+  }
+  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
+}
+
+export function utf8ByteLenCore(text: string): number {
+  return new TextEncoder().encode(text).byteLength;
+}
+
+export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
+  if (pickPath === undefined || pickPath.length === 0) return data;
+  let cur: JcsValue = data;
+  for (const seg of pickPath.split(".")) {
+    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)] ?? null;
+    else if (isJcsObject(cur)) cur = cur[seg] ?? null;
+    else return null;
+  }
+  return cur;
+}
+
+function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
+  if (tokens > tokenCeil)
+    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
+  if (bytes > byteCeil)
+    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
+}
+
+export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
+  const tokenCount = Math.ceil(utf8Bytes / 4);
+  switch (kind) {
+    case "status":
+      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
+      break;
+    case "caps":
+      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
+      break;
+    case "leaf":
+      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
+      break;
+    case "json":
+      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
+        throw createCapcliError(
+          "E_BUDGET_EXHAUSTED",
+          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
+          "engine",
+          utf8Bytes,
+          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
+        );
+      break;
+  }
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/caps-projection.core.ts
@@ -0,0 +1,129 @@
+import {
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type LiveCellSummary,
+  type PendingApplyRow,
+  type RegistryCellEntry,
+  type RegistryJson,
+  createCapcliError,
+} from "@capcli/protocol";
+import { assertStrictJcs, isJcsObject } from "@capcli/sdk";
+import type {
+  CapsCellEntry,
+  CapsResourceEntry,
+  CapsResult,
+  CellCoverageSummary,
+  CoveragePermitInput,
+  DriftEntry,
+} from "./projection.types";
+
+export function toJcsObjectCore(value: object): JcsObject {
+  const parsed: JcsValue = JSON.parse(JSON.stringify(value));
+  const jcs = assertStrictJcs(parsed);
+  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
+  return jcs;
+}
+
+function firstSentenceCore(doc: string): string {
+  const trimmed = doc.trim().replace(/\s+/g, " ");
+  const endIdx = trimmed.search(/[.!?](?:\s|$)/);
+  const sentence = endIdx === -1 ? trimmed : trimmed.slice(0, endIdx + 1);
+  if (sentence.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS) return sentence;
+  return `${sentence.slice(0, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS - 3)}...`;
+}
+
+function resolveCellSummaryCore(entry: RegistryCellEntry): string {
+  return entry.summary !== undefined && entry.summary.length > 0 ? entry.summary : firstSentenceCore(entry.doc);
+}
+
+export function summarizeCoverage(
+  permit: CoveragePermitInput,
+  cellId: string,
+  cellEntry: RegistryCellEntry,
+  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
+  scopeKey?: string,
+): CellCoverageSummary {
+  const covered: string[] = [];
+  const missing: { readonly msg: string; readonly missing_right: string }[] = [];
+  const perMessage: Record<string, { readonly covered: boolean; readonly missing_right?: string }> = {};
+  for (const [msg, spec] of Object.entries(cellEntry.messages)) {
+    const reqRight = spec.require_right ?? `emit:${cellId}.${msg}`;
+    let missingRight: string | undefined;
+    if (!matchRight(permit.rights, reqRight)) missingRight = reqRight;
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
+  opts: {
+    readonly attentionOnly: boolean;
+    readonly sliceCell?: string | undefined;
+    readonly sessionId?: string | undefined;
+    readonly scopeKey?: string | undefined;
+  },
+  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
+): CapsResult {
+  const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
+  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
+    .map(([id, entry]): CapsCellEntry => {
+      const live = liveMap.get(id);
+      const cov = summarizeCoverage(permit, id, entry, matchRight, opts.scopeKey);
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
+function diffRecordKind<T>(
+  kind: DriftEntry["kind"],
+  candidate: Readonly<Record<string, T>>,
+  active: Readonly<Record<string, T>>,
+  describeChange: (id: string, nextVal: T, prevVal: T) => string | null,
+): DriftEntry[] {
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
```

```diff
--- /dev/null
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -0,0 +1,218 @@
+import type { JournalRow } from "@capcli/engine";
+import {
+  type DefaultViewId,
+  type LiveCellSummary,
+  type PermitSummary,
+  type RegistryFixtureEntry,
+  type RegistryJson,
+  type ResourceSpec,
+  type SchemaNode,
+  type SimulateTurnResult,
+  createCapcliError,
+  parseTargetPrefix,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import type {
+  CellCoverageSummary,
+  DerivedRemedy,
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
+  ObservedTransition,
+} from "./projection.types";
+
+function projectObservedTransitions(
+  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
+): readonly ObservedTransition[] {
+  const counts = new Map<string, ObservedTransition>();
+  for (const row of committedRows) {
+    if (row.state_diff_json === null) continue;
+    const msg = parseTargetPrefix(row.target).msgName || row.target;
+    const diff = parseJcs(row.state_diff_json);
+    if (!isJcsObject(diff)) continue;
+    const before = isJcsObject(diff["before"]) ? diff["before"] : null;
+    const after = isJcsObject(diff["after"]) ? diff["after"] : null;
+    const toStatus = after !== null && typeof after["status"] === "string" ? after["status"] : null;
+    if (toStatus === null) continue;
+    const fromStatus = before !== null && typeof before["status"] === "string" ? before["status"] : null;
+    const key = `${msg}\0${fromStatus ?? ""}\0${toStatus}`;
+    counts.set(key, { msg, from_status: fromStatus, to_status: toStatus, count: (counts.get(key)?.count ?? 0) + 1 });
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
+  permitId: string,
+  cov: CellCoverageSummary,
+  live: LiveCellSummary | undefined,
+  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
+): InspectCellResult {
+  const entry = registry.cells[cellId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
+  const observed = projectObservedTransitions(committedRows);
+  const obsIndex = new Map(observed.map((o) => [`${o.msg}\0${o.from_status ?? ""}\0${o.to_status}`, o.count]));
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
+    permit_id: permitId,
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
+function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
+  const msgName = parseTargetPrefix(row.target).msgName;
+  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
+  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
+  if (row.error_code === "E_CONTRACT_VIOLATION" && reqRight !== undefined) {
+    return { remedy: `grant ${reqRight} or use a human permit`, next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}` };
+  }
+  const map: Readonly<Record<string, DerivedRemedy>> = {
+    E_TAINT_REJECTED: {
+      remedy: `signal untrusted for ${row.target}; re-emit from clean permit`,
+      next_command: `capcli inspect ${row.cell_type}`,
+    },
+    E_BUDGET_EXHAUSTED: { remedy: `permit ${row.permit_id} budget exhausted`, next_command: `capcli permit inspect ${row.permit_id}` },
+    E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
+    E_CAS_DRIFT: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
+    E_SCOPE_DENIED: { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: "capcli status" },
+    E_IO_AMBIGUOUS: {
+      remedy: `reconcile ambiguous io for ${row.signal_id}`,
+      next_command: "capcli data reconcile-io <io_id> --resolution ok",
+    },
+    E_MISSING_SECRET: { remedy: "configure missing vault secret", next_command: "capcli permit secret set <vault_ref>" },
+    E_APPROVAL_REQUIRED: { remedy: "pending apply requires human approval", next_command: "capcli inspect pending_applies" },
+  };
+  const hit = row.error_code !== null ? map[row.error_code] : undefined;
+  if (hit !== undefined) return hit;
+  return {
+    remedy: row.error_code ?? row.outcome,
+    next_command: row.cell_type.length > 0 ? `capcli inspect ${row.cell_type}` : "capcli status --caps",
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
+      cell_type: r.cell_type,
+      scope_key: r.scope_key,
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
+    static: {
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
+export function projectDryRunMatch(fixture: RegistryFixtureEntry, outcome: SimulateTurnResult): FixtureDryRunResult {
+  const expected = fixture.expect_effects.map((e) => e.kind);
+  const got = outcome.effects.map((e) => e.kind);
+  if (expected.length === got.length && expected.every((k, i) => k === got[i])) return { ...outcome, match: true };
+  return { ...outcome, match: false, drift: { expected, got } };
+}
+
+const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
+  inbox: "inbox",
+  dlq: "dlq",
+  quarantined: "quarantined",
+  ambiguous: "ambiguous",
+  pending_applies: "pending_applies",
+};
+
+export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
+  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
+  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
+  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
+  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
+  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
+  const direct = STATIC_INSPECT_VIEWS[target];
+  if (direct !== undefined) return { kind: "view", viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
+  const colonIdx = target.indexOf(":");
+  if (colonIdx > 0 && colonIdx < target.length - 1 && registry !== null && target.slice(0, colonIdx) in registry.cells) {
+    return {
+      kind: "view",
+      viewId: "cell_state",
+      params: { cell_type: target.slice(0, colonIdx), partition_key: target.slice(colonIdx + 1) },
+    };
+  }
+  return null;
+}
+
+export function resolveInspectTargetCore(
+  target: string,
+  registry: RegistryJson | null,
+  hasTurn: boolean,
+  hasCorr: boolean,
+): InspectTargetResolution {
+  const staticTarget = resolveStaticInspectTargetCore(target, registry);
+  if (staticTarget !== null) return staticTarget;
+  if (hasTurn) return { kind: "turn", turnId: target };
+  if (hasCorr) return { kind: "corr", corrId: target };
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/default-views.core.ts
@@ -0,0 +1,218 @@
+import type { DefaultViewId, JcsObject, RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
+import type { CapsResult, InspectCellTurnsResult } from "./projection.types";
+
+const DEFAULT_VIEWS_SQL: Readonly<Record<DefaultViewId, string>> = {
+  subsequences:
+    "SELECT seq_sig, COUNT(*) AS runs, MAX(ingest_ts) AS last_ts FROM (SELECT corr_id, GROUP_CONCAT(target, ' -> ') AS seq_sig, COUNT(*) AS steps, MAX(ingest_ts) AS ingest_ts FROM journal WHERE (:scope_key = '*' OR scope_key = :scope_key) GROUP BY corr_id HAVING steps >= 2) WHERE (:cursor IS NULL OR seq_sig > :cursor) GROUP BY seq_sig HAVING runs >= 3 ORDER BY seq_sig ASC LIMIT :limit",
+  inbox:
+    "SELECT id, target, scope_key, corr_id, priority, status, attempts, deliver_at FROM signals WHERE status IN ('queued', 'leased') AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  dlq: "SELECT id, target, scope_key, corr_id, priority, attempts, deliver_at FROM signals WHERE status = 'dlq' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  quarantined:
+    "SELECT (cell_type || ':' || partition_key) AS cell_key, cell_type, partition_key, scope_key, schema_ver, state_epoch, taint, paused_until FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR (cell_type || ':' || partition_key) > :cursor) ORDER BY cell_key ASC LIMIT :limit",
+  ambiguous:
+    "SELECT id, signal_id, resource_id, op, scope_key, attempts, deliver_at FROM io_outbox WHERE status = 'ambiguous' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  pending_applies:
+    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND :scope_key = '*' AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  cell_state:
+    "SELECT partition_key, cell_type, scope_key, schema_ver, state_epoch, taint, status, json_state, last_ts FROM cells WHERE cell_type = :cell_type AND deleted_at IS NULL AND (:partition_key IS NULL OR partition_key = :partition_key) AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit",
+  turns:
+    "SELECT turn_id, ingest_ts, outcome, error_code, target, cell_type, permit_id, scope_key FROM journal WHERE (:scope_key = '*' OR scope_key = :scope_key) AND (:cell_type IS NULL OR cell_type = :cell_type) AND (:permit_id IS NULL OR permit_id = :permit_id) AND (:since_ts IS NULL OR ingest_ts >= :since_ts) AND (:outcome IS NULL OR outcome = :outcome) AND (:session_id IS NULL OR json_extract(audit_meta_json, '$.session_id') = :session_id) AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
+};
+
+const col = (name: string, type: RegistryViewColumn["type"], field_class: RegistryViewColumn["field_class"]): RegistryViewColumn => ({
+  name,
+  type,
+  field_class,
+});
+
+const viewDef = (
+  key_col: string,
+  optional_params: readonly string[],
+  fence_cols: readonly string[],
+  columns: readonly RegistryViewColumn[],
+): RegistryViewEntry => ({ key_col, optional_params, fence_cols, columns });
+
+const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, RegistryViewEntry>> = {
+  subsequences: viewDef(
+    "seq_sig",
+    [],
+    ["seq_sig", "runs"],
+    [col("seq_sig", "string", "key"), col("runs", "int", "semantic"), col("last_ts", "int", "volatile")],
+  ),
+  inbox: viewDef(
+    "id",
+    [],
+    ["target", "status"],
+    [
+      col("id", "string", "key"),
+      col("target", "string", "semantic"),
+      col("scope_key", "string", "identity"),
+      col("corr_id", "string", "identity"),
+      col("priority", "string", "semantic"),
+      col("status", "string", "semantic"),
+      col("attempts", "int", "semantic"),
+      col("deliver_at", "int", "volatile"),
+    ],
+  ),
+  dlq: viewDef(
+    "id",
+    [],
+    ["target", "attempts"],
+    [
+      col("id", "string", "key"),
+      col("target", "string", "semantic"),
+      col("scope_key", "string", "identity"),
+      col("corr_id", "string", "identity"),
+      col("priority", "string", "semantic"),
+      col("attempts", "int", "semantic"),
+      col("deliver_at", "int", "volatile"),
+    ],
+  ),
+  quarantined: viewDef(
+    "cell_key",
+    [],
+    ["cell_type", "partition_key", "taint"],
+    [
+      col("cell_key", "string", "key"),
+      col("cell_type", "string", "semantic"),
+      col("partition_key", "string", "identity"),
+      col("scope_key", "string", "identity"),
+      col("schema_ver", "int", "semantic"),
+      col("state_epoch", "int", "volatile"),
+      col("taint", "string", "semantic"),
+      col("paused_until", "int", "volatile"),
+    ],
+  ),
+  ambiguous: viewDef(
+    "id",
+    [],
+    ["resource_id", "op"],
+    [
+      col("id", "string", "key"),
+      col("signal_id", "string", "identity"),
+      col("resource_id", "string", "semantic"),
+      col("op", "string", "semantic"),
+      col("scope_key", "string", "identity"),
+      col("attempts", "int", "semantic"),
+      col("deliver_at", "int", "volatile"),
+    ],
+  ),
+  pending_applies: viewDef(
+    "id",
+    ["status"],
+    ["bundle_sha256", "change_class", "status"],
+    [
+      col("id", "string", "key"),
+      col("root_id", "string", "identity"),
+      col("bundle_sha256", "string", "semantic"),
+      col("base_bundle_sha", "string", "semantic"),
+      col("env", "string", "semantic"),
+      col("change_class", "string", "semantic"),
+      col("proposed_by", "string", "identity"),
+      col("created_at", "int", "volatile"),
+      col("status", "string", "semantic"),
+    ],
+  ),
+  cell_state: viewDef(
+    "partition_key",
+    ["partition_key"],
+    ["status", "taint", "json_state"],
+    [
+      col("partition_key", "string", "key"),
+      col("cell_type", "string", "identity"),
+      col("scope_key", "string", "identity"),
+      col("schema_ver", "int", "semantic"),
+      col("state_epoch", "int", "volatile"),
+      col("taint", "string", "semantic"),
+      col("status", "string", "semantic"),
+      col("json_state", "json", "semantic"),
+      col("last_ts", "int", "volatile"),
+    ],
+  ),
+  turns: viewDef(
+    "turn_id",
+    ["cell_type", "permit_id", "since_ts", "outcome", "session_id"],
+    ["outcome", "error_code"],
+    [
+      col("turn_id", "string", "key"),
+      col("ingest_ts", "int", "semantic"),
+      col("outcome", "string", "semantic"),
+      col("error_code", "string", "semantic"),
+      col("target", "string", "semantic"),
+      col("cell_type", "string", "identity"),
+      col("permit_id", "string", "identity"),
+      col("scope_key", "string", "identity"),
+    ],
+  ),
+};
+
+const CAPS_VIEW_ENTRY: RegistryViewEntry = viewDef(
+  "id",
+  ["attention", "slice", "permit_id"],
+  ["kind", "rows", "quarantined", "dlq", "ambiguous", "can_invoke"],
+  [
+    col("id", "string", "key"),
+    col("kind", "string", "semantic"),
+    col("name", "string", "semantic"),
+    col("schema_ver", "int", "semantic"),
+    col("summary", "string", "semantic"),
+    col("retired", "boolean", "semantic"),
+    col("rows", "int", "semantic"),
+    col("quarantined", "int", "semantic"),
+    col("dlq", "int", "semantic"),
+    col("ambiguous", "int", "semantic"),
+    col("can_invoke", "string", "semantic"),
+    col("in_slice", "boolean", "semantic"),
+  ],
+);
+
+export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
+  return viewId in DEFAULT_VIEWS_SQL;
+}
+
+export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
+  return DEFAULT_VIEWS_SQL;
+}
+
+export function getDefaultViewEntryCore(viewId: DefaultViewId): RegistryViewEntry {
+  return DEFAULT_VIEW_ENTRIES[viewId];
+}
+
+export function getCapsViewEntryCore(): RegistryViewEntry {
+  return CAPS_VIEW_ENTRY;
+}
+
+export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
+  const cells: readonly JcsObject[] = caps.cells.map((c) => ({
+    id: `cell:${c.id}`,
+    kind: "cell",
+    name: c.id,
+    schema_ver: c.schema_ver,
+    summary: c.summary,
+    retired: c.retired,
+    rows: c.rows,
+    quarantined: c.quarantined,
+    dlq: c.dlq,
+    ambiguous: 0,
+    can_invoke: `${c.can_invoke.covered}/${c.can_invoke.total}`,
+    in_slice: Boolean(c.in_slice),
+  }));
+  const resources: readonly JcsObject[] = caps.resources.map((r) => ({
+    id: `resource:${r.id}`,
+    kind: "resource",
+    name: r.id,
+    schema_ver: 0,
+    summary: `${r.ops_count} ops`,
+    retired: false,
+    rows: r.ops_count,
+    quarantined: 0,
+    dlq: 0,
+    ambiguous: r.ambiguous,
+    can_invoke: "-",
+    in_slice: false,
+  }));
+  const views: readonly JcsObject[] = caps.views.map((v) => ({
+    id: `view:${v}`,
+    kind: "view",
+    name: v,
+    schema_ver: 0,
+    summary: "view",
+    retired: false,
+    rows: 0,
+    quarantined: 0,
+    dlq: 0,
+    ambiguous: 0,
+    can_invoke: "-",
+    in_slice: false,
+  }));
+  const applies: readonly JcsObject[] = caps.pending_applies.map((p) => ({
+    id: `pending:${p.id}`,
+    kind: "pending_apply",
+    name: p.id,
+    schema_ver: 0,
+    summary: `${p.change_class} ${p.env}`,
+    retired: false,
+    rows: 1,
+    quarantined: 0,
+    dlq: 0,
+    ambiguous: 0,
+    can_invoke: "-",
+    in_slice: false,
+  }));
+  return [...cells, ...resources, ...views, ...applies];
+}
+
+export function toTurnSyncEntitiesCore(turns: InspectCellTurnsResult): readonly JcsObject[] {
+  return turns.turns.map((t) => ({
+    turn_id: t.turn_id,
+    ingest_ts: t.ingest_ts,
+    outcome: t.outcome,
+    error_code: t.error_code ?? "-",
+    target: t.target,
+    cell_type: t.cell_type,
+    permit_id: t.permit_id,
+    scope_key: t.scope_key,
+  }));
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr.core.ts
@@ -0,0 +1,219 @@
+import {
+  CapcliDomainError,
+  type DiagnosticCode,
+  EXIT_CODES,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  type RegistryJson,
+  type RegistryViewEntry,
+  TOKEN_CAGE,
+  createCapcliError,
+  extractPartitionBy,
+  parseTargetPrefix,
+} from "@capcli/protocol";
+import { isJcsObject } from "@capcli/sdk";
+import type { ViewOptions } from "@dyffr/codec";
+import type {
+  AxisFlags,
+  TransportCapabilities,
+  TransportErrorPayload,
+  TransportInvocationInput,
+  TransportInvocationResult,
+} from "@dyffr/contracts";
+import type { SurfaceSyncDbConfig } from "./dyffr.types";
+import type { CaughtFailure, VerbResult } from "./surface.types";
+
+export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
+
+export function buildSyncDbConfigCore(stateDir: string): SurfaceSyncDbConfig {
+  return {
+    dbPath: `${stateDir}/private/surface_sync.db`,
+    hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
+    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
+    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
+  };
+}
+
+export function enforceHeadlessBudgetCore(
+  budget: number | undefined,
+  isTty: boolean,
+  hasOut: boolean,
+  maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
+): number | undefined {
+  if (isTty || hasOut) return budget;
+  return Math.min(budget ?? maxDefault, maxDefault);
+}
+
+export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
+  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
+}
+
+export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
+  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
+}
+
+function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | undefined {
+  const clean = pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr;
+  let cur: JcsValue = payload;
+  for (const seg of clean.split(".")) {
+    if (!isJcsObject(cur)) return undefined;
+    const next: JcsValue | undefined = cur[seg];
+    if (next === undefined) return undefined;
+    cur = next;
+  }
+  return typeof cur === "string" && cur.length > 0 ? cur : undefined;
+}
+
+export function extractFenceTargetKeyCore(
+  target: string,
+  payload: JcsObject,
+  viewEntry: RegistryViewEntry,
+  registry: RegistryJson | null,
+): string {
+  if (target.length === 0) return target;
+  const parsed = parseTargetPrefix(target);
+  const cell = registry?.cells[parsed.cellId];
+  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
+    const refEdge = cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
+    const refKey = refEdge !== undefined ? resolvePayloadPath(payload, refEdge.path) : undefined;
+    if (refKey !== undefined) return refKey;
+  }
+  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
+  if (cell !== undefined) {
+    const partCol = extractPartitionBy(cell.concurrency);
+    const partVal = partCol !== null ? payload[partCol] : undefined;
+    if (typeof partVal === "string" && partVal.length > 0) return partVal;
+  }
+  return target;
+}
+
+function mapViewSigCodeToDiagnostic(code: string): DiagnosticCode {
+  if (code === "CAS_CONFLICT") return "E_STALE_FENCE";
+  if (code === "HIDDEN_TARGET") return "E_HIDDEN_TARGET";
+  if (code === "FIELD_MASKED") return "E_FIELD_MASKED";
+  if (code === "SCOPE_MISMATCH") return "E_SCOPE_DENIED";
+  return "E_CONTRACT_VIOLATION";
+}
+
+export function classifyErrorInstanceCore(
+  err: Error | null,
+  fallbackMessage: string,
+  isViewSig: boolean,
+  viewSigCode?: string,
+): CaughtFailure {
+  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
+  if (isViewSig && viewSigCode !== undefined)
+    return { kind: "viewsig", code: mapViewSigCodeToDiagnostic(viewSigCode), message: fallbackMessage };
+  return { kind: "other", message: fallbackMessage };
+}
+
+const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
+  code,
+  retryable,
+  trace_id: traceId,
+  hint: message,
+});
+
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
+export function buildDivergenceConflictCore(
+  code: DiagnosticCode,
+  message: string,
+  divergenceText: string,
+  nextToken: string | null,
+  traceId: string,
+): TransportInvocationResult {
+  const remedy = nextToken !== null ? `${message}; retry with --if-state ${nextToken}` : message;
+  const error = buildErr(code, remedy, traceId, code === "E_STALE_FENCE");
+  const errLine = formatErrLine(code, remedy);
+  const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
+  return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
+}
+
+export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
+  if (failure.kind === "viewsig") {
+    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
+    return {
+      outcome: "CONFLICT",
+      exitCode: EXIT_CODES.CONFLICT,
+      error,
+      frame: failFrame(formatErrLine(failure.code, failure.message), error),
+    };
+  }
+  if (failure.kind === "other") {
+    const error = buildErr("E_IO_UPSTREAM", failure.message, traceId, false);
+    return {
+      outcome: "ERROR",
+      exitCode: EXIT_CODES.ERROR,
+      error,
+      frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error),
+    };
+  }
+  const nextCmd = failure.diagnostic.next_command;
+  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
+  const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
+  const err = buildErr(failure.diagnostic.code, hint, traceId, false);
+  const frame = failFrame(
+    formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
+    err,
+  );
+  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err, frame };
+  if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
+    return {
+      outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR",
+      exitCode: EXIT_CODES.GATE_OR_LEAK,
+      error: err,
+      frame,
+    };
+  if (failure.exitCode === EXIT_CODES.PARKED) {
+    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR";
+    return { outcome, exitCode: EXIT_CODES.PARKED, error: err, frame };
+  }
+  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err, frame };
+}
+
+export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
+  if (result.syncFrame !== undefined) {
+    return {
+      outcome: "OK",
+      exitCode: EXIT_CODES.OK,
+      frame: result.syncFrame,
+      renderEntities: result.entities,
+    };
+  }
+  return {
+    outcome: "OK",
+    exitCode: EXIT_CODES.OK,
+    frame: { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) },
+    renderEntities: result.entities,
+  };
+}
+
+export function assertJcsObjectCore(value: JcsValue): JcsObject {
+  if (!isJcsObject(value)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
+  }
+  return value;
+}
+
+function toStringRecord(val: JcsValue | undefined): Readonly<Record<string, string>> {
+  const rec: JcsObject = isJcsObject(val) ? val : {};
+  const out: Record<string, string> = {};
+  for (const [k, v] of Object.entries(rec)) {
+    if (typeof v === "string") out[k] = v;
+  }
+  return out;
+}
+
+const strField = (rec: JcsObject, key: string): string | undefined => (typeof rec[key] === "string" ? rec[key] : undefined);
+const numField = (rec: JcsObject, key: string): number | undefined => (typeof rec[key] === "number" ? rec[key] : undefined);
+const strListField = (rec: JcsObject, key: string): readonly string[] | undefined => {
+  const raw = rec[key];
+  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : undefined;
+};
+
+export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
+  const obj = assertJcsObjectCore(value ?? null);
+  const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
+  const argsObj = assertJcsObjectCore(obj["args"] ?? {});
+  const formatRaw = syncObj["format"];
+  const format = formatRaw === "compact" || formatRaw === "json" || formatRaw === "human" ? formatRaw : undefined;
+  return {
+    command: strField(obj, "command") ?? "",
+    args: argsObj,
+    headers: toStringRecord(obj["headers"]),
+    traceId: strField(obj, "traceId") ?? "",
+    authHeader: strField(obj, "authHeader"),
+    sync: {
+      format,
+      fields: strListField(syncObj, "fields"),
+      since: strField(syncObj, "since"),
+      have: strField(syncObj, "have"),
+      repair: strField(syncObj, "repair"),
+      budget: numField(syncObj, "budget"),
+      after: strField(syncObj, "after"),
+      ifState: strField(syncObj, "ifState"),
+    },
+  };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -0,0 +1,173 @@
+import {
+  CLI_COMMAND_SPECS,
+  type CapcliVerb,
+  type JcsValue,
+  type JournalOutcome,
+  type Principal,
+  type RuntimeEnv,
+  type ScaffoldTargetKind,
+  type Taint,
+  createCapcliError,
+} from "@capcli/protocol";
+import type { TransportInvocationInput } from "@dyffr/contracts";
+import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
+
+const badEnum = (field: string, v: string): never => {
+  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} value ${v}`);
+};
+
+const parseEnv = (v: string | undefined): RuntimeEnv | undefined => {
+  if (v === undefined) return undefined;
+  return v === "dev" || v === "sim" || v === "prod" ? v : badEnum("env", v);
+};
+
+const parsePrincipal = (v: string | undefined): Principal | undefined => {
+  if (v === undefined) return undefined;
+  return v === "human" || v === "agent" || v === "service" ? v : badEnum("principal", v);
+};
+
+const parseTaint = (v: string | undefined): Taint | undefined => {
+  if (v === undefined) return undefined;
+  return v === "clean" || v === "untrusted" ? v : badEnum("taint", v);
+};
+
+const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => {
+  if (v === undefined) return undefined;
+  return v === "ok" || v === "fail" ? v : badEnum("resolution", v);
+};
+
+const OUTCOMES: readonly JournalOutcome[] = [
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
+const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
+  if (v === undefined) return undefined;
+  const hit = OUTCOMES.find((o) => o === v);
+  return hit ?? badEnum("outcome", v);
+};
+
+const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);
+
+function boolOpt(val: JcsValue | undefined): boolean | undefined {
+  if (typeof val === "boolean") return val;
+  if (val === "true") return true;
+  if (val === "false") return false;
+  return undefined;
+}
+
+function numOpt(val: JcsValue | undefined): number | undefined {
+  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
+  if (typeof val === "string" && val.length > 0) return Number.isFinite(Number(val)) ? Number(val) : undefined;
+  return undefined;
+}
+
+function listOpt(val: JcsValue | undefined): readonly string[] | undefined {
+  if (Array.isArray(val)) return val.filter((s): s is string => typeof s === "string" && s.length > 0);
+  return typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
+}
+
+function hdrOrArgStr(
+  h: Readonly<Record<string, string>>,
+  hKey: string,
+  a: Readonly<Record<string, JcsValue | undefined>>,
+  aKey: string,
+): string | undefined {
+  return h[hKey] ?? strOpt(a[aKey]);
+}
+
+function hdrOrArgBool(
+  h: Readonly<Record<string, string>>,
+  hKey: string,
+  a: Readonly<Record<string, JcsValue | undefined>>,
+  aKey: string,
+): boolean {
+  if (h[hKey] !== undefined) return h[hKey] === "true";
+  return boolOpt(a[aKey]) === true;
+}
+
+function parseScaffoldKind(a: Readonly<Record<string, JcsValue | undefined>>): ScaffoldTargetKind | undefined {
+  if (boolOpt(a["to_cell"])) return "cell";
+  if (boolOpt(a["to_scenario"])) return "scenario";
+  if (boolOpt(a["to_fixture"])) return "fixture";
+  if (boolOpt(a["to_mock"])) return "mock";
+  return undefined;
+}
+
+function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOptions {
+  const a = input.args;
+  const h = input.headers ?? {};
+  return {
+    env: parseEnv(hdrOrArgStr(h, "x-capcli-env", a, "env")),
+    permit: strOpt(a["permit"]),
+    scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
+    intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
+    corrId: hdrOrArgStr(h, "x-capcli-corr", a, "corr"),
+    pick: hdrOrArgStr(h, "x-capcli-pick", a, "pick"),
+    out: hdrOrArgStr(h, "x-capcli-out", a, "out"),
+    quiet: hdrOrArgBool(h, "x-capcli-quiet", a, "quiet"),
+    noColor: hdrOrArgBool(h, "x-capcli-no_color", a, "no_color"),
+    dryRun: hdrOrArgBool(h, "x-capcli-dry_run", a, "dry_run"),
+    confirm: hdrOrArgBool(h, "x-capcli-confirm", a, "confirm"),
+    help: boolOpt(a["help"]),
+  };
+}
+
+function buildQueryAndVerifyOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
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
+function buildLifecycleExtraOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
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
+    mcpAddr: strOpt(a["mcp_addr"]),
+  };
+}
+
+function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
+  const a = input.args;
+  return {
+    ...buildUniversalOptions(input),
+    ...buildQueryAndVerifyOptions(a),
+    ...buildLifecycleExtraOptions(a),
+    stageOnly: boolOpt(a["stage"]),
+    approveId: strOpt(a["approve"]),
+    rejectId: strOpt(a["reject"]),
+    expectedEpoch: numOpt(a["expected_epoch"]),
+    dedupKey: strOpt(a["dedup_key"]),
+    wait: boolOpt(a["wait"]),
+    replayDlq: strOpt(a["replay_dlq"]),
+    target: strOpt(a["target"]),
+    session: hdrOrArgStr(input.headers ?? {}, "x-capcli-session", a, "session"),
+    forPermit: strOpt(a["for"]),
+    turns: boolOpt(a["turns"]),
+    within: strOpt(a["within"]),
+    outcome: parseOutcome(strOpt(a["outcome"])),
+    limit: numOpt(a["limit"]),
+    fixture: strOpt(a["fixture"]),
+    state: strOpt(a["state"]),
+    principal: parsePrincipal(strOpt(a["principal"])),
+    taint: parseTaint(strOpt(a["taint"])),
+    rights: listOpt(a["rights"]),
+    turnBudget: numOpt(a["turn_budget"]),
+    webhook: strOpt(a["webhook"]),
+    note: strOpt(a["note"]),
+    mime: strOpt(a["mime"]),
+    dropPoison: boolOpt(a["drop_poison"]),
+    resolution: parseResolution(strOpt(a["resolution"])),
+    payload: strOpt(a["payload"]),
+  };
+}
+
+export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
+  const a = input.args;
+  const posKeys = CLI_COMMAND_SPECS.find((c) => c.verb === verb)?.positionalKeys ?? [];
+  const positional: string[] = [];
+  for (const key of posKeys) {
+    const v = strOpt(a[key]);
+    if (v !== undefined) positional.push(v);
+  }
+  return { verb, positional, options: buildOptionsFromInput(input) };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/rpc-codec.core.ts
@@ -0,0 +1,111 @@
+import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
+import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import type {
+  ExitCode,
+  FramePayload,
+  JsonObject,
+  TransportErrorPayload,
+  TransportFrameKind,
+  TransportInvocationInput,
+  TransportInvocationResult,
+  TransportOutcome,
+} from "@dyffr/contracts";
+
+function requireJcsObject(value: JcsValue): JcsObject {
+  if (!isJcsObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
+  return value;
+}
+
+function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
+  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
+}
+
+function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
+  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
+}
+
+function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
+  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
+}
+
+function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
+  if (!isJcsObject(val)) return undefined;
+  return {
+    code: typeof val["code"] === "string" ? val["code"] : "E_IO_UPSTREAM",
+    retryable: val["retryable"] === true,
+    trace_id: typeof val["trace_id"] === "string" ? val["trace_id"] : "",
+    hint: typeof val["hint"] === "string" ? val["hint"] : "",
+  };
+}
+
+function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
+  if (!isJcsObject(frameRaw)) return undefined;
+  return {
+    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
+    token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
+    text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
+    json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
+  };
+}
+
+export function decodeTransportResultCore(raw: string): {
+  readonly result: TransportInvocationResult;
+  readonly clientFiles: Readonly<Record<string, string>>;
+} {
+  const obj = requireJcsObject(parseJcs(raw));
+  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
+  const entitiesRaw = obj["renderEntities"];
+  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
+  const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
+  const clientFiles: Record<string, string> = {};
+  for (const [k, v] of Object.entries(filesRaw)) {
+    if (typeof v === "string") clientFiles[k] = v;
+  }
+  return {
+    result: {
+      outcome: obj["outcome"],
+      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
+      error: toTransportError(obj["error"] ?? null),
+      renderEntities,
+      frame: toTransportFrame(obj["frame"] ?? null),
+    },
+    clientFiles,
+  };
+}
+
+export function stripUndefinedArgsCore(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
+  const out: Record<string, JcsValue> = {};
+  for (const [key, value] of Object.entries(args)) {
+    if (value !== undefined) out[key] = value;
+  }
+  return out;
+}
+
+export function buildWireTransportEnvelopeCore(
+  input: TransportInvocationInput,
+  args: Record<string, JcsValue>,
+  permitToken: string | undefined,
+  sessionFromEnv: string | undefined,
+  wireArchive: JcsObject,
+): JcsObject {
+  const headers: Record<string, JcsValue> = {};
+  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
+  if (sessionFromEnv !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = sessionFromEnv;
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
+export function encodeTransportResultCore(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
+  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
+  if (res.error !== undefined) out["error"] = assertStrictJcs({ ...res.error });
+  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
+  if (res.frame !== undefined) out["frame"] = { ...res.frame };
+  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
+  return out;
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/skill.core.ts
@@ -0,0 +1,41 @@
+import type { RegistryJson } from "@capcli/protocol";
+
+const WIRE_LINES: readonly string[] = [
+  "# capcli SKILL.md",
+  "",
+  "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
+  "- Invariant 2: halt cleanly on exit 6 (E_APPROVAL_REQUIRED / E_MISSING_SECRET / E_NEEDS_INPUT); never guess secrets.",
+  "",
+  "## @dyffr wire legend (compact stdout)",
+  "",
+  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (scope optional; opaque @dyffr CAS + ViewSig).",
+  "- `=` / `=:<cas>`: unchanged frame (no rows) since the given CAS token.",
+  "- `+ <key> <field>=<v> ...`: upserted entity row.",
+  "- `~ <key> <field>:<old>→<new>` / `- <key>`: field delta / deleted entity.",
+  "- `> next: <cmd>` / `< <since>`: recommended next command / rewind cursor.",
+  "- `... <shown>/<total> >lastKey`: pagination boundary.",
+  "- `!big`: frame exceeds --budget; re-read with explicit --fields/--budget.",
+  "",
+  "## Flags",
+  "",
+  "- `--since <token>`: delta poll from token; `--if-state <token>`: OCC guard on emit (exit 4 on drift).",
+  "- `--have <attest>`: boolean attestation check (false forces full snapshot).",
+  "- `--repair <subtree>`: server-side subtree extraction instead of full snapshot.",
+  "- `--budget <tokens>`: compact frame token ceiling; `--fields <a,b>`: projection.",
+  "- `--format <compact|json|human>`: output mode (compact is headless default).",
+  "",
+  "## Loop",
+  "",
+  "1. `capcli status --caps` → 2. `capcli inspect <cell>` → 3. `capcli emit <target> [--fixture --dry-run] [--if-state <token>]` → `query <view> --since <token>`.",
+  "On `! err=E_*` run `inspect <turn_id>` / follow remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
+];
+
+export function renderSkillMdCore(_registry: RegistryJson | null): string {
+  return `${WIRE_LINES.join("\n")}\n`;
+}
+
+export function checkSkillDriftCore(actualSkillMd: string, expectedSkillMd: string): readonly string[] {
+  const actual = actualSkillMd.split("\n").map((l) => l.trimEnd());
+  const expected = expectedSkillMd.split("\n").map((l) => l.trimEnd());
+  const drift: string[] = [];
+  const shared = Math.min(actual.length, expected.length);
+  if (actual.length !== expected.length) drift.push(`skill line count drift: expected ${expected.length}, found ${actual.length}`);
+  for (let i = 0; i < shared; i += 1) {
+    if (actual[i] !== expected[i]) drift.push(`skill line ${i + 1} drift: expected '${expected[i]}'`);
+  }
+  return drift;
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/sync-cache.core.ts
@@ -0,0 +1,161 @@
+import { type RegistryJson, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import {
+  type AuthzIdentity,
+  type EntityPolicyConfig,
+  type EntityRecord,
+  type JsonObject,
+  type JsonValue,
+  type ScopeMetadata,
+  findUniquePrefixHit,
+  isJsonArray,
+  isJsonObject,
+  parseJsonValue,
+} from "@dyffr/contracts";
+import type { CachedBaselineRecord } from "./dyffr.types";
+
+export function buildSyncCacheDdlCore(): string {
+  return [
+    "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
+    "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
+  ].join("; ");
+}
+
+export function buildMasterHmacInputCore(masterKey: string): string {
+  return `capcli:dyffr_hmac:${masterKey}`;
+}
+
+export function assertSafeIdentifierCore(id: string): string {
+  if (!/^[a-z0-9_]+$/.test(id)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid identifier ${id}`);
+  return id;
+}
+
+export function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
+  if (registry === null) {
+    throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
+  }
+  const entry = registry.views[viewId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
+  return entry;
+}
+
+export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
+  const parts = partitionColumns(entry);
+  return {
+    key: entry.key_col,
+    identity: parts.identity,
+    volatile: parts.volatile,
+    secret: parts.secret,
+    noise: parts.noise,
+    knownPaths: parts.knownPaths,
+  };
+}
+
+function partitionColumns(entry: RegistryViewEntry): {
+  readonly identity: readonly string[];
+  readonly volatile: readonly string[];
+  readonly secret: readonly string[];
+  readonly noise: readonly string[];
+  readonly knownPaths: readonly string[];
+} {
+  const identity: string[] = [];
+  const volatile: string[] = [];
+  const secret: string[] = [];
+  const noise: string[] = [];
+  const knownPaths: string[] = [];
+  for (const col of entry.columns) {
+    knownPaths.push(col.name);
+    const fieldClass = col.field_class;
+    if (fieldClass === "identity") identity.push(col.name);
+    if (fieldClass === "volatile") volatile.push(col.name);
+    if (fieldClass === "secret") secret.push(col.name);
+    if (fieldClass === "noise") noise.push(col.name);
+  }
+  return { identity, volatile, secret, noise, knownPaths };
+}
+
+export function buildAuthzIdentityCore(principal: string, scopeKey: string): AuthzIdentity {
+  return { principal, scope: scopeKey };
+}
+
+export function buildAuthzIdentityKeyCore(principal: string, scopeKey: string): string {
+  return `${principal}:${scopeKey}`;
+}
+
+export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
+  return { view: viewId, scope_key: scopeKey, params };
+}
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
+
+export function resolveBaselinePrefixHitCore(
+  rows: readonly {
+    readonly scope: string;
+    readonly stateDigest: string;
+    readonly cas: string;
+    readonly readEpoch: number;
+    readonly bundleSha: string;
+    readonly entitiesJson: string;
+  }[],
+  scopeOrPrefix: string,
+  stateOrPrefix: string,
+): { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null {
+  const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
+  if (scopeHit === "miss") return null;
+  if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
+  const scopedRows = rows.filter((r) => r.scope === scopeHit);
+  const stateHit = findUniquePrefixHit(
+    scopedRows.map((r) => r.stateDigest),
+    stateOrPrefix,
+  );
+  if (stateHit === "miss") return null;
+  if (stateHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline state prefix ${stateOrPrefix}`);
+  const row = scopedRows.find((r) => r.stateDigest === stateHit);
+  if (row === undefined) return null;
+  return {
+    record: {
+      scope: row.scope,
+      stateDigest: row.stateDigest,
+      cas: row.cas,
+      entities: [],
+      readEpoch: row.readEpoch,
+      bundleSha: row.bundleSha,
+    },
+    entitiesJson: row.entitiesJson,
+  };
+}
+
+export function resolveScopeMetaPrefixHitCore(
+  rows: readonly { readonly scope: string; readonly metaJson: string }[],
+  scopeOrPrefix: string,
+): string | null {
+  const hit = findUniquePrefixHit(
+    rows.map((r) => r.scope),
+    scopeOrPrefix,
+  );
+  if (hit === "miss") return null;
+  if (hit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous scope prefix ${scopeOrPrefix}`);
+  return rows.find((r) => r.scope === hit)?.metaJson ?? null;
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/fs.adapter.ts
@@ -0,0 +1,45 @@
+import { type SourceArchiveEntry, UnimplementedError } from "@capcli/protocol";
+
+export function fileExistsAdapter(_filePath: string): boolean {
+  throw new UnimplementedError("fs.fileExists");
+}
+
+export function walkWorktreeSafeAdapter(_worktreeDir: string, _sliceCell?: string): readonly SourceArchiveEntry[] {
+  throw new UnimplementedError("fs.walkWorktree");
+}
+
+export function readPayloadFileSafeAdapter(_rawPath: string, _worktreeDir: string): string {
+  throw new UnimplementedError("fs.readPayloadFile");
+}
+
+export function writeBundleFilesAdapter(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
+  throw new UnimplementedError("fs.writeBundleFiles");
+}
+
+export function writeBinaryFileAdapter(_outPath: string, _bytes: Uint8Array): void {
+  throw new UnimplementedError("fs.writeBinaryFile");
+}
+
+export function readOptionalTextFileAdapter(_filePath: string): string | null {
+  throw new UnimplementedError("fs.readOptionalText");
+}
+
+export function writeTextFileAdapter(_filePath: string, _content: string): void {
+  throw new UnimplementedError("fs.writeText");
+}
+
+export function readFileBytesAdapter(_filePath: string): Uint8Array {
+  throw new UnimplementedError("fs.readFileBytes");
+}
+
+export function materializeEmbeddedSdkAdapter(_publicDir: string): void {
+  throw new UnimplementedError("fs.materializeSdk");
+}
+
+export function readWorktreeBlobSafeAdapter(_rawPath: string, _worktreeDir: string): Uint8Array {
+  throw new UnimplementedError("fs.readWorktreeBlob");
+}
+
+export function readLatestBundleDirAdapter(_bundlesDir: string): string | null {
+  throw new UnimplementedError("fs.readLatestBundleDir");
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -0,0 +1,110 @@
+import { Database } from "bun:sqlite";
+import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
+import { dirname } from "node:path";
+import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
+
+interface RawRow {
+  readonly scope: string;
+  readonly state_digest: string;
+  readonly cas: string;
+  readonly read_epoch: number;
+  readonly bundle_sha: string;
+  readonly entities_json: string;
+}
+
+interface RawScopeMetaRow {
+  readonly scope: string;
+  readonly meta_json: string;
+}
+
+function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
+  return typeof value === "object" && value !== null && keys.every((k) => k in value);
+}
+
+function isRawRow(value: unknown): value is RawRow {
+  return hasProps(value, ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]);
+}
+
+function isRawScopeMetaRow(value: unknown): value is RawScopeMetaRow {
+  return hasProps(value, ["scope", "meta_json"]);
+}
+
+function readBaselineCandidates(
+  db: Database,
+  scopeOrPrefix: string,
+  stateOrPrefix: string,
+): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
+  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
+  return db
+    .query(
+      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE substr(scope, 1, length(?)) = ? AND substr(state_digest, 1, length(?)) = ?",
+    )
+    .all(scopeOrPrefix, scopeOrPrefix, stateOrPrefix, stateOrPrefix)
+    .filter(isRawRow)
+    .map((r) => ({
+      scope: r.scope,
+      stateDigest: r.state_digest,
+      cas: r.cas,
+      readEpoch: r.read_epoch,
+      bundleSha: r.bundle_sha,
+      entitiesJson: r.entities_json,
+    }));
+}
+
+function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
+  if (scopeOrPrefix.length === 0) return [];
+  return db
+    .query("SELECT scope, meta_json FROM scope_meta WHERE substr(scope, 1, length(?)) = ?")
+    .all(scopeOrPrefix, scopeOrPrefix)
+    .filter(isRawScopeMetaRow)
+    .map((r) => ({ scope: r.scope, metaJson: r.meta_json }));
+}
+
+function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
+  db.transaction(() => {
+    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
+      record.scope,
+      record.stateDigest,
+      record.cas,
+      record.readEpoch,
+      record.bundleSha,
+      entitiesJson,
+    ]);
+    db.run(
+      "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
+      [record.scope, record.scope, maxBaselinesPerScope],
+    );
+  })();
+}
+
+export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
+  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
+  const db = new Database(dbPath);
+  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
+  db.exec(ddl);
+  return {
+    findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
+    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
+      writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
+    findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
+    putScopeMeta: (scope: string, metaJson: string) => {
+      db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
+    },
+    close: () => db.close(),
+  };
+}
+
+export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
+  if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
+  mkdirSync(dirname(hmacKeyPath), { recursive: true });
+  const bytes = new Uint8Array(32);
+  crypto.getRandomValues(bytes);
+  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
+  try {
+    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
+    return generated;
+  } catch {
+    return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
+  }
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/rpc-server.adapter.ts
@@ -0,0 +1,100 @@
+import { chmodSync, existsSync, unlinkSync } from "node:fs";
+import { FROZEN_LIMITS, UnimplementedError } from "@capcli/protocol";
+import type { RpcServerHandle } from "./surface.types";
+
+export function startRpcHttpServerAdapter(
+  _addr: string,
+  _onLine: (line: string, peerUid?: number) => Promise<string>,
+): Promise<RpcServerHandle> {
+  throw new UnimplementedError("rpc.httpRpc");
+}
+
+function readUnixPeerUidAdapter(_socket: object): number | undefined {
+  return undefined;
+}
+
+function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
+  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
+  const out = new Uint8Array(total);
+  let offset = 0;
+  for (const c of chunks) {
+    out.set(c, offset);
+    offset += c.byteLength;
+  }
+  return out;
+}
+
+function drainSocketLines(
+  socket: { readonly write: (data: string) => number; readonly terminate: () => void },
+  buffer: Uint8Array,
+  initialChain: Promise<void>,
+  onLine: (line: string) => Promise<string>,
+  formatLineError: (msg: string) => string,
+): { readonly buffer: Uint8Array; readonly chain: Promise<void> } {
+  type ReplyChain = (prev: Promise<void>) => Promise<void>;
+  let rem = buffer;
+  let nl = rem.indexOf(0x0a);
+  const replies: ReplyChain[] = [];
+  while (nl !== -1) {
+    const line = new TextDecoder().decode(rem.subarray(0, nl));
+    rem = rem.subarray(nl + 1);
+    replies.push((prev) =>
+      prev
+        .then(() => onLine(line))
+        .then((reply) => {
+          socket.write(`${reply}\n`);
+        })
+        .catch((err: unknown) => {
+          socket.write(`${formatLineError(err instanceof Error ? err.message : String(err))}\n`);
+        }),
+    );
+    nl = rem.indexOf(0x0a);
+  }
+  return { buffer: rem, chain: replies.reduce((acc, next) => next(acc), initialChain) };
+}
+
+export async function startRpcSocketServerAdapter(
+  socketPath: string,
+  onLine: (line: string, peerUid?: number) => Promise<string>,
+  formatLineError: (msg: string) => string,
+): Promise<RpcServerHandle> {
+  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
+  if (existsSync(rawPath)) unlinkSync(rawPath);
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
+          return;
+        }
+        const peerUid = readUnixPeerUidAdapter(sock);
+        const drained = drainSocketLines(
+          sock,
+          concatBytes([st.buffer, new Uint8Array(chunk)]),
+          st.queue.current,
+          (line) => onLine(line, peerUid),
+          formatLineError,
+        );
+        stateMap.set(sock, { buffer: drained.buffer, queue: { current: drained.chain } });
+      },
+      close(sock) {
+        stateMap.delete(sock);
+      },
+    },
+  });
+  chmodSync(rawPath, 0o666);
+  return { endpoint: rawPath, stop: () => Promise.resolve(listener.stop(true)) };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/runtime.adapter.ts
@@ -0,0 +1,70 @@
+import { readFileSync } from "node:fs";
+import { ViewSigError } from "@dyffr/contracts";
+
+export function extractErrorInfoAdapter(error: unknown): {
+  readonly err: Error | null;
+  readonly message: string;
+  readonly isViewSig: boolean;
+  readonly viewSigCode?: string | undefined;
+} {
+  const message = error instanceof Error ? error.message : String(error);
+  return {
+    err: error instanceof Error ? error : null,
+    message,
+    isViewSig: error instanceof ViewSigError,
+    viewSigCode: error instanceof ViewSigError ? error.code : undefined,
+  };
+}
+
+export function startDispatchIntervalAdapter<T>(
+  tick: (nowMs: number) => Promise<T>,
+  intervalMs: number,
+  onError: (err: Error | null, message: string, isViewSig: boolean, viewSigCode?: string) => void,
+): () => void {
+  let inFlight = false;
+  const timer = setInterval(() => {
+    if (inFlight) return;
+    inFlight = true;
+    void tick(Date.now())
+      .catch((err) => {
+        const info = extractErrorInfoAdapter(err);
+        onError(info.err, info.message, info.isViewSig, info.viewSigCode);
+      })
+      .finally(() => {
+        inFlight = false;
+      });
+  }, intervalMs);
+  return () => clearInterval(timer);
+}
+
+export function newTraceIdAdapter(): string {
+  return crypto.randomUUID();
+}
+
+export function nowMsCliAdapter(): number {
+  return Date.now();
+}
+
+export function readEnvVarAdapter(name: string): string | undefined {
+  return process.env[name];
+}
+
+export function readEnvMapAdapter(): Readonly<Record<string, string | undefined>> {
+  return process.env;
+}
+
+export function readHostUidAdapter(): number | undefined {
+  return typeof process.getuid === "function" ? process.getuid() : undefined;
+}
+
+export function readPipedStdinSyncAdapter(): string | null {
+  if (process.stdin.isTTY) return null;
+  return new TextDecoder().decode(readFileSync(0)).trimEnd() || null;
+}
+
+export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () => void {
+  const handler = (): void => {
+    void onSignal().then(() => undefined, () => undefined);
+  };
+  process.on("SIGINT", handler);
+  process.on("SIGTERM", handler);
+  return () => {
+    process.off("SIGINT", handler);
+    process.off("SIGTERM", handler);
+  };
+}
```

Reply `next` for **Part 3/4 (`@capcli/surface` wire layer & barrel)**.



### Part 3/4 — `@capcli/surface` Wire Layer & Barrel

```diff
--- /dev/null
+++ b/packages/surface/src/archive.wire.ts
@@ -0,0 +1,91 @@
+import { putBlob } from "@capcli/engine";
+import type { EngineStoreHandle, JcsObject, JcsValue, SourceArchive } from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import {
+  decodeBase64Core,
+  encodeBase64Core,
+  normalizeWorktreeArchiveCore,
+  parseSystemBlobPolicyCore,
+  validateBundleExportFilesCore,
+} from "./archive.core";
+import {
+  readOptionalTextFileAdapter,
+  readPayloadFileSafeAdapter,
+  readWorktreeBlobSafeAdapter,
+  walkWorktreeSafeAdapter,
+  writeBinaryFileAdapter,
+  writeBundleFilesAdapter,
+} from "./fs.adapter";
+
+export function encodeBase64(bytes: Uint8Array): string {
+  return encodeBase64Core(bytes);
+}
+
+export function decodeBase64(b64: string): Uint8Array {
+  return decodeBase64Core(b64);
+}
+
+export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
+  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
+}
+
+function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (bytes: Uint8Array) => string): JcsValue {
+  if (typeof value === "string" && value.startsWith("@blob:")) {
+    return `blob://${uploadBlob(readWorktreeBlobSafeAdapter(value.slice(6), worktreeDir))}`;
+  }
+  if (Array.isArray(value)) return value.map((item) => resolveBlobRefs(item, worktreeDir, uploadBlob));
+  if (isJcsObject(value)) {
+    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBlobRefs(v, worktreeDir, uploadBlob)]));
+  }
+  return value;
+}
+
+export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
+  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
+  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
+  if (isJcsObject(value)) {
+    const entries = await Promise.all(
+      Object.entries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const),
+    );
+    return Object.fromEntries(entries);
+  }
+  return value;
+}
+
+export function readWorkspaceBlobPolicy(workspaceDir: string): {
+  readonly maxUploadBytes: number;
+  readonly allowedMime: readonly string[];
+  readonly strictBlobIsolation: boolean;
+} {
+  return parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
+}
+
+export function uploadWorkspaceBlob(
+  store: EngineStoreHandle,
+  workspaceDir: string,
+  scopeKey: string,
+  bytes: Uint8Array,
+  mime = "application/octet-stream",
+): string {
+  const policy = readWorkspaceBlobPolicy(workspaceDir);
+  return putBlob(store, scopeKey, bytes, mime, policy.allowedMime, policy.maxUploadBytes, policy.strictBlobIsolation);
+}
+
+export function encodeTransportArchive(archive: SourceArchive): JcsObject {
+  return { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })) };
+}
+
+export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
+  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
+  const entries = rawArchive["entries"]
+    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
+    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
+  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
+}
+
+export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
+  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
+  const parsed = parseJcs(text);
+  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parsed;
+}
+
+export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
+  validateBundleExportFilesCore(bundleFiles);
+  writeBundleFilesAdapter(outDir, bundleFiles);
+}
+
+export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
+  writeBinaryFileAdapter(outPath, bytes);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/surface-policy.wire.ts
@@ -0,0 +1,52 @@
+import type { CapcliVerb, JcsObject, JcsValue, Principal } from "@capcli/protocol";
+import type { TransportCommandSpec, TransportInvocationInput } from "@dyffr/contracts";
+import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
+import { assertJcsObjectCore, resolveStateDirCore } from "./dyffr.core";
+import {
+  assertTokenCageCore,
+  buildTransportCommandsCore,
+  pickJsonFieldCore,
+  resolveEffectiveTtyCore,
+  resolveSessionIdCore,
+  utf8ByteLenCore,
+} from "./surface-policy.core";
+import type { ParsedCommand } from "./surface.types";
+import { assertSafeIdentifierCore } from "./sync-cache.core";
+
+export function buildTransportCommands(): readonly TransportCommandSpec[] {
+  return buildTransportCommandsCore();
+}
+
+export function resolveEffectiveTty(
+  isTty: boolean,
+  principal: Principal,
+  envVars: Readonly<Record<string, string | undefined>>,
+): boolean {
+  return resolveEffectiveTtyCore(isTty, principal, envVars);
+}
+
+export function resolveSessionId(explicitSession: string | undefined, envVars: Readonly<Record<string, string | undefined>>): string | undefined {
+  return resolveSessionIdCore(explicitSession, envVars);
+}
+
+export function assertTokenCage(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
+  assertTokenCageCore(kind, utf8Bytes);
+}
+
+export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
+  return pickJsonFieldCore(data, pickPath);
+}
+
+export function utf8ByteLen(text: string): number {
+  return utf8ByteLenCore(text);
+}
+
+export function buildParsedCommandFromTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
+  return buildParsedCommandFromTransportCore(verb, input);
+}
+
+export function assertSafeIdentifier(id: string): string {
+  return assertSafeIdentifierCore(id);
+}
+
+export function assertJcsObject(value: JcsValue): JcsObject {
+  return assertJcsObjectCore(value);
+}
+
+export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
+  return resolveStateDirCore(envStateDir, workspaceDir);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/surface-io.wire.ts
@@ -0,0 +1,54 @@
+import {
+  fileExistsAdapter,
+  materializeEmbeddedSdkAdapter,
+  readFileBytesAdapter,
+  readOptionalTextFileAdapter,
+  readWorktreeBlobSafeAdapter,
+  writeTextFileAdapter,
+} from "./fs.adapter";
+import {
+  newTraceIdAdapter,
+  readEnvMapAdapter,
+  readEnvVarAdapter,
+  readHostUidAdapter,
+  registerShutdownHookAdapter,
+} from "./runtime.adapter";
+
+export function fileExists(filePath: string): boolean {
+  return fileExistsAdapter(filePath);
+}
+
+export function readOptionalTextFile(filePath: string): string | null {
+  return readOptionalTextFileAdapter(filePath);
+}
+
+export function writeTextFile(filePath: string, content: string): void {
+  writeTextFileAdapter(filePath, content);
+}
+
+export function readFileBytes(filePath: string): Uint8Array {
+  return readFileBytesAdapter(filePath);
+}
+
+export function materializeEmbeddedSdk(publicDir: string): void {
+  materializeEmbeddedSdkAdapter(publicDir);
+}
+
+export function readWorktreeBlobSafe(rawPath: string, worktreeDir: string): Uint8Array {
+  return readWorktreeBlobSafeAdapter(rawPath, worktreeDir);
+}
+
+export function newTraceId(): string {
+  return newTraceIdAdapter();
+}
+
+export function readEnvVar(name: string): string | undefined {
+  return readEnvVarAdapter(name);
+}
+
+export function readEnvMap(): Readonly<Record<string, string | undefined>> {
+  return readEnvMapAdapter();
+}
+
+export function readHostUid(): number | undefined {
+  return readHostUidAdapter();
+}
+
+export function registerShutdownHook(onSignal: () => Promise<void>): () => void {
+  return registerShutdownHookAdapter(onSignal);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/sync-cache.wire.ts
@@ -0,0 +1,246 @@
+import type { DiagnosticCode, RegistryViewEntry } from "@capcli/protocol";
+import { hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
+import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import {
+  type CompiledEntityPolicy,
+  type CryptoProvider,
+  type EntityRecord,
+  type FieldsRegistry,
+  type JsonObject,
+  type ParsedToken,
+  type ScopeMetadata,
+  ViewSigError,
+} from "@dyffr/contracts";
+import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
+import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
+import type {
+  CachedBaselineRecord,
+  EmitPreFlightResult,
+  SurfaceSyncDbConfig,
+  SyncDbHandle,
+  SyncReadCycleInput,
+  SyncReadCycleResult,
+  SyncScopeMeta,
+  SyncSnapshotPayload,
+} from "./dyffr.types";
+import { readEnvVarAdapter } from "./runtime.adapter";
+import {
+  buildAuthzIdentityCore,
+  buildAuthzIdentityKeyCore,
+  buildMasterHmacInputCore,
+  buildQueryFiltersCore,
+  buildSyncCacheDdlCore,
+  buildWriteScopeFiltersCore,
+  compileEntityPolicyConfigCore,
+  mergeFenceFieldsCore,
+  mergeKnownFieldsCore,
+  parseScopeMetadataCore,
+  resolveBaselinePrefixHitCore,
+  resolveScopeMetaPrefixHitCore,
+} from "./sync-cache.core";
+import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sync-db.adapter";
+
+export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
+  const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
+  return {
+    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
+      const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
+      if (row === null) return null;
+      const parsed = parseJcs(row.entitiesJson);
+      const entities = Array.isArray(parsed) ? parsed.filter(isJcsObject) : [];
+      return { ...row.record, entities };
+    },
+    putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
+    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
+      parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
+    putScopeMeta: (meta: ScopeMetadata): void => raw.putScopeMeta(meta.scope, JSON.stringify(meta)),
+    close: () => raw.close(),
+  };
+}
+
+export function buildSyncCryptoProvider(config: SurfaceSyncDbConfig): CryptoProvider {
+  const masterKey = readEnvVarAdapter("CAPCLI_MASTER_KEY");
+  const key =
+    masterKey !== undefined && masterKey.length > 0
+      ? sha256Hex(buildMasterHmacInputCore(masterKey))
+      : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
+  return { hmac: (value: string): string => hmacSha256Hex(key, value) };
+}
+
+function buildSyncScopeMeta(
+  entry: RegistryViewEntry,
+  viewId: string,
+  principal: string,
+  scopeKey: string,
+  params: JsonObject,
+  crypto: CryptoProvider,
+): SyncScopeMeta {
+  const policyConfig = compileEntityPolicyConfigCore(entry);
+  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
+  const codec = createCodec(policy, { crypto });
+  const authz = buildAuthzIdentityCore(principal, scopeKey);
+  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
+  const scope = computeScope(1, viewId, filters, authz, codec.schemaHash);
+  return { viewId, registryView: entry, policy, codec, scope };
+}
+
+const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundleSha !== activeBundleSha;
+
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
+  if (since === null) return;
+  await assertScopeCompatible({
+    tokenScope: since.scope,
+    defaultReadScope: scope,
+    expectedWriteScopeFilters: buildQueryFiltersCore(viewId, scopeKey, params),
+    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
+    expectedSchemaHash: schemaHash,
+    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
+  });
+}
+
+function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
+  if (haveToken === undefined) return true;
+  const expected = parseHaveAttestation(haveToken);
+  const actual = computeAttestation(1, entities, keyCol);
+  return verifyHaveAttestation(expected, actual);
+}
+
+function saveSyncState(
+  syncDb: SyncDbHandle,
+  scopeMeta: ScopeMetadata,
+  fieldsEntry: FrameResult["fieldsEntry"],
+  stateDigest: string,
+  cas: string,
+  entities: readonly JsonObject[],
+  readEpoch: number,
+  bundleSha: string,
+): void {
+  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
+  syncDb.putScopeMeta({ ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) });
+  syncDb.putBaseline({ scope: scopeMeta.scope, stateDigest, cas, entities, readEpoch, bundleSha });
+}
+
+function tryUnchangedFastPath(
+  meta: SyncScopeMeta,
+  since: ParsedToken | null,
+  prevRecord: CachedBaselineRecord | null,
+  currWriteSeq: number,
+  activeBundleSha: string,
+  viewOpts: ViewOptions,
+  hasAttestation: boolean,
+): SyncReadCycleResult | null {
+  if (since === null || prevRecord === null || isStaleBaseline(prevRecord, activeBundleSha) || hasAttestation) return null;
+  const currCas = String(currWriteSeq);
+  if (since.cas !== currCas) return null;
+  const fast = meta.codec.tryFrameUnchanged({
+    scope: meta.scope,
+    since,
+    currState: prevRecord.stateDigest,
+    currCas,
+    view: viewOpts,
+    hasAttestation: false,
+  });
+  return fast !== null ? { frame: fast, baselinesPut: [], viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
+}
+
+export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
+  const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.params, input.crypto);
+  const existingScopeMeta = input.syncDb.getScopeMeta(meta.scope);
+  const registry = createFieldsRegistry(existingScopeMeta?.known_fields);
+  const viewOpts: ViewOptions = {
+    ...input.view,
+    fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols),
+    fieldsRegistry: registry,
+  };
+  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
+  await checkSinceScope(
+    since,
+    meta.scope,
+    input.viewId,
+    input.principal,
+    input.scopeKey,
+    input.params,
+    meta.codec.schemaHash,
+    input.syncDb,
+  );
+  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
+  const hasAttestation = input.haveToken !== undefined;
+  const fast = tryUnchangedFastPath(meta, since, prevRecord, input.currWriteSeq, input.activeBundleSha, viewOpts, hasAttestation);
+  if (fast !== null) return fast;
+  const snapshot = input.loadSnapshot();
+  const currState = meta.codec.hashState(1, snapshot.items);
+  const cas = String(snapshot.readEpoch);
+  const unchanged =
+    since !== null
+      ? meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas: cas, view: viewOpts, hasAttestation })
+      : null;
+  if (unchanged !== null) return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
+  const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
+  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
+  const prev =
+    since !== null && prevUsable && prevRecord !== null
+      ? { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry }
+      : null;
+  const frame = meta.codec.frame({
+    scope: meta.scope,
+    prev,
+    curr: { state: currState, cas, entities: snapshot.items },
+    view: viewOpts,
+    forceSnapshot: hasAttestation && !haveVerified,
+    hasAttestation: hasAttestation && haveVerified,
+  });
+  const nextScopeMeta: ScopeMetadata = {
+    scope: meta.scope,
+    command: input.viewId,
+    canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
+    authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
+    schema_hash: meta.codec.schemaHash,
+    ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
+  };
+  saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
+  const record: CachedBaselineRecord = {
+    scope: meta.scope,
+    stateDigest: currState,
+    cas,
+    entities: snapshot.items,
+    readEpoch: snapshot.readEpoch,
+    bundleSha: input.activeBundleSha,
+  };
+  return { frame, baselinesPut: [record], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
+}
+
+const MAP_VS_CONFLICT: Readonly<Record<string, DiagnosticCode>> = {
+  CAS_CONFLICT: "E_STALE_FENCE",
+  HIDDEN_TARGET: "E_HIDDEN_TARGET",
+  FIELD_MASKED: "E_FIELD_MASKED",
+  SCOPE_MISMATCH: "E_SCOPE_DENIED",
+};
+
+function resolveWindowVisible(
+  meta: SyncScopeMeta,
+  tok: ParsedToken,
+  targetKey: string,
+  fieldsRegistry: FieldsRegistry,
+  entities: readonly EntityRecord[] | null,
+): boolean | undefined {
+  if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
+  if (entities === null) return false;
+  return meta.codec.checkWindow({ entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
+}
+
+function tryAssertVisible(
+  policy: CompiledEntityPolicy<EntityRecord>,
+  viewSig: ParsedToken["viewSig"],
+  opts: {
+    readonly targetKey: string;
+    readonly requiredFields: readonly string[];
+    readonly fieldsRegistry: FieldsRegistry;
+    readonly inWindow: boolean | undefined;
+  },
+): ViewSigError | null {
+  try {
+    assertVisible(policy, viewSig, opts);
+    return null;
+  } catch (err) {
+    return err instanceof ViewSigError ? err : new ViewSigError("HIDDEN_TARGET", String(err));
+  }
+}
+
+function buildDivergenceResult(
+  meta: SyncScopeMeta,
+  tok: ParsedToken,
+  scopeMeta: ScopeMetadata,
+  entry: RegistryViewEntry,
+  fieldsRegistry: FieldsRegistry,
+  prevRecord: CachedBaselineRecord | null,
+  currItems: readonly JsonObject[],
+  currState: string,
+  currentCas: string,
+  activeBundleSha: string,
+  syncDb: SyncDbHandle,
+  code: DiagnosticCode,
+  message: string,
+): EmitPreFlightResult {
+  const prev =
+    prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha) && tok.viewSig !== null
+      ? { state: tok.state, cas: tok.cas, entities: prevRecord.entities, viewSig: tok.viewSig, fieldsRegistry }
+      : null;
+  const view: ViewOptions = {
+    format: "compact",
+    fields: mergeFenceFieldsCore(scopeMeta.known_fields?.[tok.state], entry.fence_cols),
+    fieldsRegistry,
+  };
+  const divFrame = meta.codec.frame({
+    scope: scopeMeta.scope,
+    prev,
+    curr: { state: currState, cas: currentCas, entities: currItems },
+    view,
+    forceSnapshot: false,
+    hasAttestation: false,
+  });
+  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, Number(currentCas), activeBundleSha);
+  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
+}
+
+export async function checkEmitIfState(
+  tok: ParsedToken,
+  scopeMeta: ScopeMetadata,
+  entry: RegistryViewEntry,
+  principal: string,
+  scopeKey: string,
+  params: JsonObject,
+  crypto: CryptoProvider,
+  targetKey: string,
+  requiredFields: readonly string[],
+  currentCas: string,
+  activeBundleSha: string,
+  syncDb: SyncDbHandle,
+  loadSnapshot: () => SyncSnapshotPayload,
+): Promise<EmitPreFlightResult> {
+  const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, params, crypto);
+  await assertScopeCompatible({
+    tokenScope: tok.scope,
+    defaultReadScope: meta.scope,
+    expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
+    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
+    expectedSchemaHash: meta.codec.schemaHash,
+    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
+  });
+  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
+  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
+  if (tok.cas === currentCas) {
+    const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, prevRecord?.entities ?? null);
+    assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
+    return { ok: true, scopeKey, scopeMeta };
+  }
+  const snap = loadSnapshot();
+  const currState = meta.codec.hashState(1, snap.items);
+  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
+  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
+  if (currState === tok.state && visErr === null) return { ok: true, scopeKey, scopeMeta };
+  const code = visErr !== null ? (MAP_VS_CONFLICT[visErr.code] ?? "E_STALE_FENCE") : "E_STALE_FENCE";
+  const message = visErr !== null ? visErr.message : `fenced state drifted from ${tok.cas} to ${currentCas}`;
+  return buildDivergenceResult(
+    meta,
+    tok,
+    scopeMeta,
+    entry,
+    fieldsRegistry,
+    prevRecord,
+    snap.items,
+    currState,
+    currentCas,
+    activeBundleSha,
+    syncDb,
+    code,
+    message,
+  );
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -0,0 +1,226 @@
+import {
+  authorizeRight,
+  inspectPermit,
+  narrowScopeKey,
+  readActiveBundle,
+  readActiveRegistry,
+  readCellSummaries,
+  readCommittedCellJournalRows,
+  readJournalByCorrScoped,
+  readJournalTurnById,
+  readJournalTurns,
+  readResourceAmbiguousCounts,
+  readSessionJournalRows,
+} from "@capcli/engine";
+import { listPendingApplies, loadStagedBundle } from "@capcli/governance";
+import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
+import type { AxisFlags } from "@dyffr/contracts";
+import { projectCaps, projectDrift, summarizeCoverage, toJcsObjectCore } from "./caps-projection.core";
+import { toTurnSyncEntitiesCore } from "./default-views.core";
+import { readLatestBundleDirAdapter } from "./fs.adapter";
+import {
+  projectInspectCell,
+  projectInspectCellTurns,
+  projectInspectCorr,
+  projectInspectPermit,
+  projectInspectResource,
+  projectInspectTurn,
+  projectSessionSummary,
+  resolveInspectTargetCore,
+  resolveStaticInspectTargetCore,
+} from "./inspect-projection.core";
+import type { CapsResult, CoveragePermitInput } from "./projection.types";
+import { nowMsCliAdapter } from "./runtime.adapter";
+import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./surface-policy.core";
+import type { VerbCommandOptions, VerbResult } from "./surface.types";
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
+  const row = inspectPermit(store, forPermitId);
+  if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
+  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: row.rights };
+}
+
+export function buildCapsSnapshot(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
+  const { meta } = readActiveBundle(store);
+  const registry = readActiveRegistry(store);
+  const liveCells = readCellSummaries(store, scopeKey);
+  const ambiguousByRes = readResourceAmbiguousCounts(store, null, scopeKey);
+  const pending = listPendingApplies(store, "pending");
+  const caps = projectCaps(
+    registry,
+    toCoveragePermit(auth),
+    liveCells,
+    ambiguousByRes,
+    pending,
+    {
+      attentionOnly: Boolean(opts.attention),
+      sliceCell: opts.sliceCell,
+      sessionId: opts.session,
+      scopeKey,
+    },
+    authorizeRight,
+  );
+  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
+}
+
+export function runCapsProjection(
+  store: EngineStoreHandle,
+  _stateDir: string,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
+  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
+  return {
+    verb: "status",
+    stateModified: false,
+    data: toJcsObjectCore(caps),
+    presentation: { kind: "caps", value: caps },
+    nextCommand,
+  };
+}
+
+export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
+  const active = readActiveRegistry(store);
+  const bundlesDir = `${stateDir}/public/bundles`;
+  const latestSha = readLatestBundleDirAdapter(bundlesDir);
+  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
+  const entries = projectDrift(candidate, active);
+  return {
+    verb: "status",
+    stateModified: false,
+    data: toJcsObjectCore({ entries }),
+    presentation: { kind: "drift", value: entries },
+    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
+  };
+}
+
+type InspectProjectionDispatch =
+  | { readonly kind: "result"; readonly result: VerbResult }
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject }
+  | {
+      readonly kind: "sync_entities";
+      readonly viewId: "turns";
+      readonly params: JcsObject;
+      readonly data: JcsObject;
+      readonly items: readonly JcsObject[];
+      readonly nextCommand: string;
+    };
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
+function buildTurnsScopeParams(base: JcsObject, query: ReturnType<typeof buildTurnsQuery>, opts: VerbCommandOptions): JcsObject {
+  return {
+    ...base,
+    limit: query.limit,
+    ...(opts.within !== undefined ? { within: opts.within } : {}),
+    ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
+    ...(opts.session !== undefined ? { session: opts.session } : {}),
+  };
+}
+
+function dispatchCellInspect(
+  store: EngineStoreHandle,
+  registry: RegistryJson | null,
+  auth: AuthenticatedPermit,
+  cellId: string,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): InspectProjectionDispatch {
+  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  if (opts.turns) {
+    const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
+    const turns = projectInspectCellTurns(cellId, readJournalTurns(store, query));
+    const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
+    return {
+      kind: "sync_entities",
+      viewId: "turns",
+      params: buildTurnsScopeParams({ cell_type: cellId }, query, opts),
+      data: toJcsObjectCore(turns),
+      items: toTurnSyncEntitiesCore(turns),
+      nextCommand,
+    };
+  }
+  const permit = resolveForPermit(store, auth, opts.forPermit);
+  const live = readCellSummaries(store, scopeKey).find((c) => c.cell_type === cellId);
+  const committed = readCommittedCellJournalRows(store, cellId, scopeKey);
+  const cellEntry = registry.cells[cellId];
+  if (cellEntry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
+  const cov = summarizeCoverage(permit, cellId, cellEntry, authorizeRight, scopeKey);
+  const res = projectInspectCell(registry, cellId, permit.id, cov, live, committed);
+  return {
+    kind: "result",
+    result: {
+      verb: "inspect",
+      stateModified: false,
+      data: toJcsObjectCore(res),
+      presentation: { kind: "inspect_cell", value: res },
+      nextCommand: res.fixtures[0]
+        ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run`
+        : `capcli inspect ${cellId} --turns`,
+    },
+  };
+}
+
+function inspectMetaTarget(
+  store: EngineStoreHandle,
+  registry: RegistryJson | null,
+  resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
+  scopeKey: string,
+): InspectProjectionDispatch {
+  if (resolved.kind === "view_meta") {
+    const entry = registry?.views[resolved.viewId];
+    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
+    const data = {
+      id: resolved.viewId,
+      key_col: entry.key_col,
+      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
+      fence_cols: entry.fence_cols,
+    };
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
+  }
+  const spec = registry?.resources[resolved.resourceId];
+  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
+  const ambiguous = readResourceAmbiguousCounts(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
+  const res = projectInspectResource(spec, ambiguous);
+  return {
+    kind: "result",
+    result: {
+      verb: "inspect",
+      stateModified: false,
+      data: toJcsObjectCore(res),
+      presentation: { kind: "inspect_resource", value: res },
+      nextCommand: "capcli status --caps",
+    },
+  };
+}
+
+function inspectPermitTarget(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  permitId: string,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): InspectProjectionDispatch {
+  if (permitId !== auth.id && auth.principal !== "human") {
+    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} inspection requires human principal`);
+  }
+  const found = inspectPermit(store, permitId);
+  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${permitId} not found`);
+  const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
+  const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurns(store, query)) : undefined;
+  const res = projectInspectPermit(found, turns);
+  if (turns !== undefined && query !== undefined) {
+    return {
+      kind: "sync_entities",
+      viewId: "turns",
+      params: buildTurnsScopeParams({ permit_id: permitId }, query, opts),
+      data: toJcsObjectCore(res),
+      items: toTurnSyncEntitiesCore(turns),
+      nextCommand: "capcli status --caps",
+    };
+  }
+  return {
+    kind: "result",
+    result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
+  };
+}
+
+export function runInspectTargetProjection(
+  store: EngineStoreHandle,
+  _stateDir: string,
+  auth: AuthenticatedPermit,
+  target: string,
+  opts: VerbCommandOptions,
+  sync?: AxisFlags,
+): InspectProjectionDispatch {
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const registry = readActiveRegistry(store);
+  const staticHit = resolveStaticInspectTargetCore(target, registry);
+  const turnRow = staticHit === null ? readJournalTurnById(store, target, scopeKey) : null;
+  const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScoped(store, target, scopeKey, opts.session) : [];
+  const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
+  assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
+  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
+  if (resolved.kind === "view_meta" || resolved.kind === "resource_meta") return inspectMetaTarget(store, registry, resolved, scopeKey);
+  if (resolved.kind === "permit") return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
+  if (resolved.kind === "session") {
+    const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRows(store, resolved.sessionId, scopeKey), registry);
+    return {
+      kind: "result",
+      result: {
+        verb: "inspect",
+        stateModified: false,
+        data: toJcsObjectCore(summary),
+        presentation: { kind: "inspect_session", value: summary },
+        nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps",
+      },
+    };
+  }
+  if (resolved.kind === "turn" && turnRow !== null) {
+    const res = projectInspectTurn(turnRow, registry);
+    return {
+      kind: "result",
+      result: {
+        verb: "inspect",
+        stateModified: false,
+        data: toJcsObjectCore(res),
+        presentation: { kind: "inspect_turn", value: res },
+        nextCommand: res.next_command,
+      },
+    };
+  }
+  if (resolved.kind === "corr") {
+    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
+    return {
+      kind: "result",
+      result: {
+        verb: "inspect",
+        stateModified: false,
+        data: toJcsObjectCore(res),
+        presentation: { kind: "inspect_corr", value: res },
+        nextCommand: "capcli status --caps",
+      },
+    };
+  }
+  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
+  return dispatchCellInspect(store, registry, auth, cellId, scopeKey, opts);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/actions.wire.ts
@@ -0,0 +1,226 @@
+import {
+  admitSignal,
+  assertAgentIntent,
+  assertEnvMatch,
+  hydrateBundleArtifacts,
+  narrowScopeKey,
+  parseRegistryJson,
+  readActiveBundle,
+  replayDlqSignal,
+  simulateTurn,
+  upcastFixtureInput,
+  waitCorrSettled,
+} from "@capcli/engine";
+import {
+  type AuthenticatedPermit,
+  DEFAULT_SYSTEM_LIMITS,
+  type EngineStoreHandle,
+  type JcsObject,
+  type JcsValue,
+  type RegistryCellEntry,
+  type RegistryFixtureEntry,
+  type RegistryJson,
+  type RuntimeEnv,
+  type SchemaNode,
+  type TurnViewData,
+  createCapcliError,
+  extractPartitionBy,
+  parseCellRef,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import { assertResolvedPayloadCore } from "./archive.core";
+import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
+import { toJcsObjectCore } from "./caps-projection.core";
+import { fileExistsAdapter } from "./fs.adapter";
+import { projectDryRunMatch } from "./inspect-projection.core";
+import { newTraceIdAdapter } from "./runtime.adapter";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
+
+function resolveEmitTarget(
+  registry: RegistryJson | null,
+  target: string,
+  env: string,
+  confirm: boolean,
+): { readonly schema: SchemaNode; readonly requireClean: boolean } {
+  const parsed = parseSignalTarget(target);
+  if (parsed.kind === "io") {
+    if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
+    const opSpec =
+      parsed.resourceId !== undefined && parsed.op !== undefined
+        ? registry?.resources[parsed.resourceId]?.operations[parsed.op]
+        : undefined;
+    if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
+    return { schema: opSpec.req, requireClean: true };
+  }
+  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
+  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown emit target ${target}`);
+  return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
+}
+
+async function runReplayDlq(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  env: RuntimeEnv,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
+  assertAgentIntent(auth.principal, env, opts.intent, false);
+  if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
+  const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
+  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun));
+  return {
+    verb: "emit",
+    stateModified: replayed.state_modified,
+    data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
+    nextCommand: "capcli status",
+  };
+}
+
+function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
+  if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
+  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes));
+}
+
+function resolveFixtureTarget(
+  registry: RegistryJson,
+  rawTarget: string,
+  fixtureName: string,
+): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
+  const colon = rawTarget.indexOf(":");
+  const dot = rawTarget.lastIndexOf(".");
+  const headRef = parseCellRef(rawTarget.split(".")[0] ?? rawTarget);
+  const tailMsg = dot > 0 ? rawTarget.slice(dot + 1) : "";
+  const hasMsg = dot > 0 && (colon === -1 || (tailMsg.length > 0 && tailMsg in (registry.cells[headRef.cellId]?.messages ?? {})));
+  const parsed = hasMsg ? parseSignalTarget(rawTarget) : { ...parseCellRef(rawTarget), msgName: "" };
+  const cellId = parsed.cellId;
+  const cellEntry = registry.cells[cellId];
+  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
+  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
+  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
+  if (parsed.msgName.length > 0 && parsed.msgName !== fixture.message) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${parsed.msgName} mismatches fixture ${fixture.message}`);
+  }
+  const partitionBy = extractPartitionBy(cellEntry.concurrency);
+  let partitionKey = parsed.partitionKey;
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
+  if (!fileExistsAdapter(`${bundleDir}/cells`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
+  return bundleDir;
+}
+
+async function runDryRunEmit(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  auth: AuthenticatedPermit,
+  bundleSha: string,
+  scopeKey: string,
+  effectiveTarget: string,
+  payload: JcsValue,
+  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
+  let preStateOverride: JcsValue | undefined;
+  let preStateSource: "override" | "fixture" | undefined;
+  if (opts.state !== undefined) {
+    preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store);
+    preStateSource = "override";
+  } else if (fixResolved !== null) {
+    preStateOverride = fixResolved.fixture.state;
+    preStateSource = "fixture";
+  }
+  const sim = await simulateTurn(store, bundleDir, {
+    target: effectiveTarget,
+    payload,
+    permitId: auth.id,
+    scopeKey,
+    taint: fixResolved?.fixture.taint ?? auth.taint,
+    preStateOverride,
+    preStateSource,
+    prefetchedOverride: fixResolved !== null ? toDryRunPrefetchedViews(fixResolved.fixture.prefetched ?? {}) : undefined,
+    sourceSchemaVer: fixResolved?.fixture.schema_ver,
+    expectedEpoch: opts.expectedEpoch,
+    tsOverride: fixResolved?.fixture.ts,
+  });
+  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
+  return {
+    verb: "emit",
+    stateModified: false,
+    data: toJcsObjectCore(outcome),
+    presentation: { kind: "dry_run", value: outcome },
+    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
+  };
+}
+
+function buildEmitAuditMeta(opts: VerbCommandOptions): string | undefined {
+  const auditObj = {
+    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
+    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
+  };
+  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
+}
+
+async function runLiveEmit(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  auth: AuthenticatedPermit,
+  env: RuntimeEnv,
+  registry: RegistryJson,
+  bundleSha: string,
+  scopeKey: string,
+  effectiveTarget: string,
+  payload: JcsValue,
+  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  if (opts.wait && ctx.endpoint === undefined) {
+    throw createCapcliError(
+      "E_NEEDS_INPUT",
+      "daemon offline; start capcli up before emit --wait",
+      "caller",
+      undefined,
+      undefined,
+      "capcli up",
+    );
+  }
+  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
+  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
+  let admittedPayload = payload;
+  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
+    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
+    const upcasted = await upcastFixtureInput(
+      bundleDir,
+      fixResolved.fixture.schema_ver,
+      fixResolved.cellEntry.schema_ver,
+      fixResolved.fixture.message,
+      null,
+      payload,
+      DEFAULT_SYSTEM_LIMITS.timeout_ms,
+    );
+    admittedPayload = upcasted.payload;
+  }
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
+    auditMetaJson: buildEmitAuditMeta(opts),
+  });
+  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
+  return {
+    verb: "emit",
+    stateModified: emitted.state_modified,
+    data:
+      waitStatus !== undefined
+        ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
+        : { signal_id: emitted.signal_id, corr_id: emitted.corr_id },
+    nextCommand: "capcli status --caps",
+  };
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
+  const { bundle: activeBundle } = readActiveBundle(store);
+  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const registry = parseRegistryJson(activeBundle.registry_json);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
+  if (rawTarget.length === 0) throw createCapcliError("E_NEEDS_INPUT", "emit requires a target");
+  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
+  if (fixResolved !== null && rawPayload.length > 0) {
+    throw createCapcliError("E_BANNED_FLAG", "cannot supply both explicit payload and --fixture");
+  }
+  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
+  const payload =
+    fixResolved !== null ? fixResolved.fixture.payload : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store);
+  if (opts.dryRun) {
+    return runDryRunEmit(store, ctx, auth, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
+  }
+  return runLiveEmit(store, ctx, auth, env, registry, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/views.wire.ts
@@ -0,0 +1,105 @@
+import {
+  authenticatePermit,
+  buildViewDefinition,
+  detectStoreIsolation,
+  executeViewQuery,
+  narrowScopeKey,
+  readActiveBundle,
+  readAttentionSnapshot,
+  readLastJournalRow,
+} from "@capcli/engine";
+import { listPendingApplies } from "@capcli/governance";
+import {
+  type AuthenticatedPermit,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type RegistryViewEntry,
+  type ViewEnvelope,
+  createCapcliError,
+} from "@capcli/protocol";
+import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
+import { registerShutdownHookAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
+import { assertTokenCageCore, utf8ByteLenCore } from "./surface-policy.core";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { assertSafeIdentifierCore } from "./sync-cache.core";
+
+export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
+  if (ctx.preAuth !== undefined) return ctx.preAuth;
+  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
+}
+
+function resolveViewSql(stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
+  if (isDefaultViewIdCore(safeId)) return getDefaultViewsSqlCore()[safeId];
+  if (activeBundleSha === null) return null;
+  return readOptionalTextFileAdapter(`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql`);
+}
+
+export function executeWorkspaceView(
+  store: EngineStoreHandle,
+  stateDir: string,
+  viewId: string,
+  scopeKey: string,
+  params: JcsObject,
+  entry: RegistryViewEntry,
+  afterKey?: string,
+  activeBundleSha?: string | null,
+): { readonly items: readonly JcsObject[]; readonly readEpoch: number; readonly envelope: ViewEnvelope } {
+  const safeId = assertSafeIdentifierCore(viewId);
+  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readActiveBundle(store).meta.active_bundle_sha;
+  const sql = resolveViewSql(stateDir, safeId, bundleSha);
+  if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
+  const def = buildViewDefinition(safeId, sql, entry);
+  const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
+  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
+}
+
+function statusBlockingReasons(turnBudget: number, endpoint: string | undefined): readonly string[] {
+  const blockingReasons: string[] = [];
+  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
+  if (endpoint === undefined) blockingReasons.push("dispatcher_offline");
+  return blockingReasons;
+}
+
+export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+  if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  const session = opts.session;
+  if (opts.caps || opts.attention) {
+    return runCapsProjection(store, ctx.stateDir, auth, scopeKey, opts);
+  }
+  if (opts.drift) {
+    return runDriftProjection(store, ctx.stateDir);
+  }
+  const { meta } = readActiveBundle(store);
+  const snapshot = readAttentionSnapshot(store, scopeKey);
+  const pending = listPendingApplies(store, "pending");
+  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
+  const lastRow = opts.receipt === true ? readLastJournalRow(store, scopeKey) : null;
+  const nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
+  const buildView = () => ({
+    principal: auth.principal,
+    taint: auth.taint,
+    scope_key: scopeKey,
+    ...(session !== undefined ? { session } : {}),
+    isolation: detectStoreIsolation(store.dbPath),
+    turn_budget: auth.turn_budget,
+    tightest_constraint: `turn_budget: ${auth.turn_budget}`,
+    can_invoke_now: blockingReasons.length === 0,
+    blocking_reasons: blockingReasons,
+    active_bundle_sha: meta.active_bundle_sha,
+    write_seq: meta.write_seq,
+    pending_applies: pending.length,
+    approval_gates: snapshot.awaitingApproval,
+    quarantined: snapshot.quarantined,
+    dlq: snapshot.dlq,
+    ambiguous_io: snapshot.ambiguousIo,
+    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
+    ...(lastRow !== null ? { receipt: { turn_id: lastRow.turn_id, outcome: lastRow.outcome, error_code: lastRow.error_code } } : {}),
+  });
+  const buildResult = (): VerbResult => {
+    const view = buildView();
+    assertTokenCageCore("status", utf8ByteLenCore(JSON.stringify(view)));
+    return { verb: "status", stateModified: false, data: view, nextCommand };
+  };
+  if (opts.watch) {
+    let stopWatch: () => void = () => undefined;
+    const stopped = new Promise<void>((resolve) => {
+      stopWatch = resolve;
+    });
+    const stopHook = registerShutdownHookAdapter(async () => {
+      stopWatch();
+    });
+    const stopTimer = startDispatchIntervalAdapter(
+      async () => {
+        ctx.onWatchTick?.({ ...buildResult(), data: buildView() });
+      },
+      FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
+      () => undefined,
+    );
+    await stopped;
+    stopTimer();
+    stopHook();
+  }
+  return buildResult();
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/permit-data.wire.ts
@@ -0,0 +1,226 @@
+import {
+  admitSignal,
+  authorizeRight,
+  createBackupSnapshot,
+  findApprovalGate,
+  getBlob,
+  grantPermit,
+  inspectPermit,
+  listPermits,
+  narrowScopeKey,
+  readActiveRegistry,
+  reconcileAmbiguousIo,
+  repairQuarantinedCell,
+  resolveVaultSecrets,
+  restoreFromSnapshot,
+  revokePermit,
+  setVaultSecret,
+} from "@capcli/engine";
+import {
+  type AuthenticatedPermit,
+  type DataSubcommand,
+  type EngineStoreHandle,
+  type PermitGrantInput,
+  type PermitSubcommand,
+  type VaultRef,
+  createCapcliError,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
+import { encodeBase64Core } from "./archive.core";
+import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
+import { toJcsObjectCore } from "./caps-projection.core";
+import { readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
+import { projectInspectPermit } from "./inspect-projection.core";
+import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./runtime.adapter";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
+
+function runPermitListVerb(store: EngineStoreHandle, opts: VerbCommandOptions): VerbResult {
+  const permits = listPermits(store, opts.scopeKey);
+  return {
+    verb: "permit",
+    stateModified: false,
+    data: { count: permits.length, ids: permits.map((p) => p.id) },
+    nextCommand: "capcli permit inspect <id>",
+  };
+}
+
+function runPermitInspectVerb(store: EngineStoreHandle, target: string): VerbResult {
+  const found = inspectPermit(store, target);
+  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
+  return {
+    verb: "permit",
+    stateModified: false,
+    data: toJcsObjectCore(projectInspectPermit(found)),
+    nextCommand: "capcli status",
+  };
+}
+
+async function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
+  if (opts.dryRun)
+    return {
+      verb: "permit",
+      stateModified: false,
+      data: { permit_id: target, dry_run: true },
+      nextCommand: `capcli permit revoke ${target} --confirm`,
+    };
+  if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "permit revoke requires --dry-run or --confirm");
+  const revoked = await revokePermit(store, target);
+  return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
+}
+
+function runPermitSecretReloadVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
+  const registry = readActiveRegistry(store);
+  const refs: readonly VaultRef[] =
+    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
+  resolveVaultSecrets(refs, ctx.stateDir);
+  return { verb: "permit", stateModified: false, data: { reloaded_count: refs.length }, nextCommand: "capcli status" };
+}
+
+function runPermitSecretSetVerb(ctx: SurfaceContext, target: string): VerbResult {
+  const secretValue = readPipedStdinSyncAdapter();
+  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
+  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
+  setVaultSecret(ctx.stateDir, ref, secretValue);
+  return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
+}
+
+function runPermitApproveVerb(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  gateId: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  const reg = readActiveRegistry(store);
+  if (reg === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
+  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
+  if (!authorizeRight(auth.rights, match.requireRight))
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
+  const parsedTarget = parseSignalTarget(match.target);
+  const msgSpec = reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName];
+  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
+  const emitted = admitSignal(store, {
+    target: match.target,
+    payload: match.payload,
+    schema: msgSpec.schema,
+    permitId: auth.id,
+    signalId: newTraceIdAdapter(),
+    taint: auth.taint,
+    requireClean: msgSpec.require_clean,
+    scopeKey: match.scopeKey,
+    precondition: { expected_epoch: match.expectedEpoch },
+  });
+  return {
+    verb: "permit",
+    stateModified: emitted.state_modified,
+    data: { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId },
+    nextCommand: "capcli status",
+  };
+}
+
+export async function runPermitVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  sub: PermitSubcommand,
+  target: string,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
+  if (sub === "list") return runPermitListVerb(store, opts);
+  if (sub === "inspect") return runPermitInspectVerb(store, target);
+  if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
+  if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
+  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, ctx, target);
+  if (sub === "secret-set") return runPermitSecretSetVerb(ctx, target);
+  return runPermitApproveVerb(store, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
+}
+
+function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
+  const grantSpec: PermitGrantInput = {
+    root_id: auth.root_id,
+    principal: opts.principal ?? "agent",
+    taint: opts.taint ?? "clean",
+    scope_key: opts.scopeKey ?? "*",
+    rights: opts.rights ?? [],
+    turn_budget: opts.turnBudget ?? 100,
+    webhook_resource: opts.webhook,
+  };
+  const granted = grantPermit(store, grantSpec);
+  return {
+    verb: "permit",
+    stateModified: true,
+    data: {
+      permit_id: granted.permit_id,
+      token: granted.token,
+      root_id: granted.root_id,
+      principal: granted.principal,
+      taint: granted.taint,
+      scope_key: granted.scope_key,
+      turn_budget: granted.turn_budget,
+    },
+    nextCommand: "capcli status",
+  };
+}
+
+function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
+  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : target);
+  const clientFiles = ctx.remoteMode
+    ? { [`${target}/${snap.snapshotId}.db`]: encodeBase64Core(readFileBytesAdapter(snap.filePath)) }
+    : undefined;
+  return {
+    verb: "data",
+    stateModified: false,
+    data: { snapshot_id: snap.snapshotId, file_path: ctx.remoteMode ? `${target}/${snap.snapshotId}.db` : snap.filePath },
+    clientFiles,
+    nextCommand: "capcli status",
+  };
+}
+
+async function runDataRestoreVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  target: string,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
+  await restoreFromSnapshot(store.dbPath, target, opts.mirror !== undefined ? { uri: opts.mirror } : undefined);
+  return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
+}
+
+function runDataBlobPutVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  scopeKey: string,
+  target: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  const sha256 = uploadWorkspaceBlob(
+    store,
+    ctx.workspaceDir,
+    scopeKey,
+    readFileBytesAdapter(target),
+    opts.mime ?? "application/octet-stream",
+  );
+  return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
+}
+
+function runDataBlobGetVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  scopeKey: string,
+  target: string,
+  opts: VerbCommandOptions,
+): VerbResult {
+  if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
+  const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
+  const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
+  if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
+  const clientFiles = ctx.remoteMode ? { [opts.out]: encodeBase64Core(blob.bytes) } : undefined;
+  if (!ctx.remoteMode) writeBinaryFileAdapter(opts.out, blob.bytes);
+  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, clientFiles, nextCommand: "capcli status" };
+}
+
+function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
+  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison));
+  return {
+    verb: "data",
+    stateModified: true,
+    data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
+    nextCommand: "capcli status",
+  };
+}
+
+export async function runDataVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  sub: DataSubcommand,
+  target: string,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
+  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
+  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
+  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
+  if (sub === "backup") {
+    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
+    return runDataBackupVerb(store, ctx, target);
+  }
+  if (sub === "restore") return runDataRestoreVerb(store, ctx, target, opts);
+  if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
+  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
+  const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
+  return {
+    verb: "data",
+    stateModified: reconciled,
+    data: { io_id: target, reconciled },
+    nextCommand: "capcli status",
+  };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -0,0 +1,196 @@
+import { authorizeRight, parseRegistryJson, readActiveBundle } from "@capcli/engine";
+import {
+  applyBundleCutover,
+  loadStagedBundle,
+  materializeStagedBundle,
+  resolvePendingApply,
+  verifySystemArchive,
+} from "@capcli/governance";
+import {
+  BANNED_FLAGS,
+  CapcliDomainError,
+  EXIT_CODES,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type RegistryJson,
+  type SourceArchive,
+  TOKEN_CAGE,
+  type VerifyReport,
+  createCapcliError,
+  createDiagnostic,
+} from "@capcli/protocol";
+import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
+import { encodeBase64Core } from "./archive.core";
+import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
+import { projectCaps, summarizeCoverage } from "./caps-projection.core";
+import { fileExistsAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { projectInspectCell } from "./inspect-projection.core";
+import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
+import { resolveSessionIdCore, utf8ByteLenCore } from "./surface-policy.core";
+import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { resolveRequestPermit } from "./views.wire";
+
+export function generateSkillMd(registry: RegistryJson | null): string {
+  return renderSkillMdCore(registry);
+}
+
+export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
+  const expected = renderSkillMdCore(report.registry);
+  const lineCount = expected.trimEnd().split("\n").length;
+  if (lineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
+    throw createCapcliError(
+      "E_CONTRACT_VIOLATION",
+      `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`,
+      "engine",
+      lineCount,
+      FROZEN_LIMITS.MAX_SKILL_LINES,
+    );
+  }
+  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
+  const drift = [...checkSkillDriftCore(onDisk, expected)];
+  for (const flag of BANNED_FLAGS) {
+    if (onDisk.includes(flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
+  }
+  const summaryBytes = utf8ByteLenCore(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 }));
+  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
+  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
+  const caps = projectCaps(report.registry, rootPermit, [], {}, [], { attentionOnly: false }, authorizeRight);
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
+    const cov = summarizeCoverage(rootPermit, cellId, cell, authorizeRight);
+    const inspected = projectInspectCell(report.registry, cellId, rootPermit.id, cov, undefined, []);
+    for (const msg of Object.keys(cell.messages)) {
+      if (!inspected.handles.some((h) => h.msg === msg)) drift.push(`inspect ${cellId} missing handle ${msg}`);
+    }
+    for (const fix of cell.fixtures) {
+      if (!Array.isArray(fix.expect_effects)) drift.push(`fixture ${cellId}.${fix.name} missing expect_effects`);
+      if (!inspected.fixtures.some((f) => f.name === fix.name)) drift.push(`inspect ${cellId} missing fixture ${fix.name}`);
+    }
+  }
+  if (
+    resolveSessionIdCore("flag_s", { CAPCLI_SESSION: "env_s" }) !== "flag_s" ||
+    resolveSessionIdCore(undefined, { CAPCLI_SESSION: "env_s" }) !== "env_s"
+  ) {
+    drift.push("CAPCLI_SESSION precedence check failed");
+  }
+  return drift;
+}
+
+export async function runVerifyVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+  remoteArchive?: SourceArchive,
+): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  if (!authorizeRight(auth.rights, "verify")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right verify");
+  }
+  const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
+  const report = await verifySystemArchive(store, archive, {
+    fast: opts.fast,
+    contractsOnly: opts.contractsOnly,
+    inferRights: opts.inferRights,
+    sliceCell: opts.sliceCell,
+    worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
+    bundlesDir: undefined,
+  });
+  if (!report.ok) {
+    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
+    throw new CapcliDomainError("VerifyError", EXIT_CODES.ERROR, diag ?? createDiagnostic("E_VERIFY_COMPILE", "verify failed", "cell"));
+  }
+  if (!opts.noSurface) {
+    const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
+    const skillText = remoteSkill !== undefined ? new TextDecoder().decode(remoteSkill.bytes) : "";
+    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
+    if (drift.length > 0) {
+      throw createCapcliError("E_VERIFY_SCOPE", drift[0] ?? "SKILL.md drift", "caller", drift.length, 0, "capcli init --refresh-surface");
+    }
+  }
+  if (report.staged_bundle !== undefined) {
+    materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
+  }
+  let clientFiles: Record<string, string> | undefined;
+  if (opts.bundleOut !== undefined && report.staged_bundle !== undefined) {
+    const enc = new TextEncoder();
+    const exportFiles = {
+      ...report.staged_bundle.cell_js_files,
+      "registry.json": enc.encode(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
+      "contracts.d.ts": enc.encode(report.staged_bundle.contracts_dts),
+    };
+    if (remoteArchive !== undefined) {
+      clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${opts.bundleOut}/${k}`, encodeBase64Core(v)]));
+    } else {
+      writeBundleExportFiles(opts.bundleOut, exportFiles);
+    }
+  }
+  return {
+    verb: "verify",
+    stateModified: false,
+    data: { ok: report.ok, bundle_sha256: report.bundle_sha256 },
+    clientFiles,
+    nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
+  };
+}
+
+async function resolvePendingApplyVerb(
+  store: EngineStoreHandle,
+  opts: VerbCommandOptions,
+  principal: "human" | "agent" | "service",
+  bundlesDir: string,
+  snapshotDir: string,
+): Promise<VerbResult | undefined> {
+  if (opts.approveId !== undefined) {
+    return {
+      verb: "apply",
+      stateModified: true,
+      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", principal, bundlesDir, snapshotDir)).outcome },
+      nextCommand: "capcli status",
+    };
+  }
+  if (opts.rejectId !== undefined) {
+    return {
+      verb: "apply",
+      stateModified: false,
+      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", principal, bundlesDir, snapshotDir)).outcome },
+      nextCommand: "capcli status",
+    };
+  }
+  return undefined;
+}
+
+function resolveTargetBundleSha(target: string, bundlesDir: string): string {
+  const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
+  if (bundleSha === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
+  if (!/^[a-f0-9]{12,64}$/.test(bundleSha)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha ${bundleSha}`);
+  return bundleSha;
+}
+
+export async function runApplyVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+  target = "",
+): Promise<VerbResult> {
+  const auth = resolveRequestPermit(store, ctx, opts);
+  if (!authorizeRight(auth.rights, "apply")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right apply");
+  }
+  const bundlesDir = `${ctx.stateDir}/public/bundles`;
+  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
+  const pending = await resolvePendingApplyVerb(store, opts, auth.principal, bundlesDir, snapshotDir);
+  if (pending !== undefined) return pending;
+  const bundleSha = resolveTargetBundleSha(target, bundlesDir);
+  const stagedBundle = loadStagedBundle(bundlesDir, bundleSha);
+  const { bundle: activeBundle } = readActiveBundle(store);
+  const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
+  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
+  const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
+    env: opts.env,
+    principal: auth.principal,
+    rootId: auth.root_id,
+    proposedBy: auth.id,
+    intent: opts.intent,
+    baseBundleSha: prevRegistry?.bundle_sha256 ?? null,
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
+  if (res.outcome === "applied" && fileExistsAdapter(`${ctx.workspaceDir}/SKILL.md`)) {
+    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore(stagedBundle.registry));
+  }
+  return {
+    verb: "apply",
+    stateModified: res.outcome === "applied",
+    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
+    nextCommand: "capcli status",
+  };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -0,0 +1,229 @@
+import { readActiveBundle, readActiveRegistry } from "@capcli/engine";
+import {
+  type AuthenticatedPermit,
+  type CapcliTransportVerb,
+  type JcsObject,
+  type JcsValue,
+  type RegistryJson,
+  type RegistryViewEntry,
+  TOKEN_CAGE,
+  parseTargetPrefix,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
+import { parseToken } from "@dyffr/viewsig";
+import { toJcsObjectCore } from "./caps-projection.core";
+import { getCapsViewEntryCore, getDefaultViewEntryCore, isDefaultViewIdCore, toCapsSyncEntitiesCore } from "./default-views.core";
+import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
+import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
+import { readPayloadFileSafeAdapter } from "./fs.adapter";
+import { buildCapsSnapshot } from "./registry-projection.wire";
+import type { VerbCommandOptions, VerbResult } from "./surface.types";
+import { extractRegistryViewEntryCore } from "./sync-cache.core";
+import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";
+import { executeWorkspaceView } from "./views.wire";
+
+function resolveRegisteredViewEntry(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
+  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
+}
+
+function extractScopeParams(scopeMeta: ScopeMetadata): JsonObject {
+  const filters = scopeMeta.canonical_filters;
+  return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
+}
+
+async function runEntitySyncCycle(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  cfg: {
+    readonly verb: Extract<CapcliTransportVerb, "query" | "inspect" | "status">;
+    readonly viewId: string;
+    readonly viewEntry: RegistryViewEntry;
+    readonly params: JsonObject;
+    readonly principal: string;
+    readonly scopeKey: string;
+    readonly writeSeq: number;
+    readonly activeBundleSha: string;
+    readonly maxBudgetDefault: number;
+    readonly nextCommand: string;
+    readonly loadSnapshot: () => SyncSnapshotPayload;
+    readonly buildData?: (viewSha256: string, pagination: SyncSnapshotPayload["pagination"]) => JcsObject;
+  },
+): Promise<VerbResult> {
+  const hasOut = input.args["out"] !== undefined || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
+  const viewOpts = {
+    ...buildSyncViewOptionsCore(input.sync),
+    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut, cfg.maxBudgetDefault),
+  };
+  const syncDb = openSyncCacheDb(deps.syncDb);
+  try {
+    const cycle = await runSyncReadCycle(
+      {
+        viewId: cfg.viewId,
+        params: cfg.params,
+        scopeKey: cfg.scopeKey,
+        principal: cfg.principal,
+        crypto: buildSyncCryptoProvider(deps.syncDb),
+        syncDb,
+        currWriteSeq: cfg.writeSeq,
+        activeBundleSha: cfg.activeBundleSha,
+        view: viewOpts,
+        sinceToken: input.sync.since,
+        haveToken: input.sync.have,
+        loadSnapshot: cfg.loadSnapshot,
+      },
+      cfg.viewEntry,
+    );
+    const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, cycle.pagination) : { view: cfg.viewId };
+    return {
+      verb: cfg.verb,
+      stateModified: false,
+      data,
+      entities: cycle.frame.renderEntities,
+      syncFrame:
+        cycle.frame.kind === "plan"
+          ? undefined
+          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
+      nextCommand: cfg.nextCommand,
+    };
+  } finally {
+    syncDb.close();
+  }
+}
+
+export async function runQueryCycle(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
+  viewId: string,
+  inspectParams: JcsObject,
+  principal: string,
+  scopeKey: string,
+): Promise<VerbResult> {
+  const { meta } = readActiveBundle(deps.store);
+  const viewEntry = resolveRegisteredViewEntry(readActiveRegistry(deps.store), viewId);
+  const rawParams = input.args["params"];
+  let explicitParams: JsonObject = {};
+  if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
+  else if (isJcsObject(rawParams)) explicitParams = rawParams;
+  const params: JsonObject = { ...inspectParams, ...explicitParams };
+  return runEntitySyncCycle(deps, input, {
+    verb,
+    viewId,
+    viewEntry,
+    params,
+    principal,
+    scopeKey,
+    writeSeq: meta.write_seq,
+    activeBundleSha: meta.active_bundle_sha ?? "",
+    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
+    nextCommand: `capcli query ${viewId}`,
+    loadSnapshot: () => {
+      const snap = executeWorkspaceView(
+        deps.store,
+        deps.stateDir,
+        viewId,
+        scopeKey,
+        params,
+        viewEntry,
+        input.sync.after,
+        meta.active_bundle_sha,
+      );
+      return { items: snap.items, readEpoch: snap.readEpoch, viewSha256: snap.envelope.view_sha256, pagination: snap.envelope.pagination };
+    },
+    buildData: (viewSha256, pagination) => ({ view: viewId, view_sha256: viewSha256, pagination: { ...pagination } }),
+  });
+}
+
+export function runCapsSyncCycle(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): Promise<VerbResult> {
+  const { caps, writeSeq, activeBundleSha } = buildCapsSnapshot(deps.store, auth, scopeKey, opts);
+  const params: JsonObject = {
+    attention: Boolean(opts.attention),
+    permit_id: auth.id,
+    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
+  };
+  return runEntitySyncCycle(deps, input, {
+    verb: "status",
+    viewId: "caps",
+    viewEntry: getCapsViewEntryCore(),
+    params,
+    principal: auth.principal,
+    scopeKey,
+    writeSeq,
+    activeBundleSha,
+    maxBudgetDefault: TOKEN_CAGE.L2_CAPS_TOKENS,
+    nextCommand: caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify",
+    loadSnapshot: () => ({
+      items: toCapsSyncEntitiesCore(caps),
+      readEpoch: writeSeq,
+      viewSha256: "",
+      pagination: { has_more: false, next_cursor: null },
+    }),
+    buildData: () => toJcsObjectCore(caps),
+  });
+}
+
+export function runTurnsSyncCycle(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  cfg: {
+    readonly params: JcsObject;
+    readonly data: JcsObject;
+    readonly items: readonly JcsObject[];
+    readonly principal: string;
+    readonly scopeKey: string;
+    readonly nextCommand: string;
+  },
+): Promise<VerbResult> {
+  const { meta } = readActiveBundle(deps.store);
+  return runEntitySyncCycle(deps, input, {
+    verb: "inspect",
+    viewId: "turns",
+    viewEntry: getDefaultViewEntryCore("turns"),
+    params: cfg.params,
+    principal: cfg.principal,
+    scopeKey: cfg.scopeKey,
+    writeSeq: meta.write_seq,
+    activeBundleSha: meta.active_bundle_sha ?? "",
+    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
+    nextCommand: cfg.nextCommand,
+    loadSnapshot: () => ({
+      items: cfg.items,
+      readEpoch: meta.write_seq,
+      viewSha256: "",
+      pagination: { has_more: false, next_cursor: null },
+    }),
+    buildData: () => cfg.data,
+  });
+}
+
+function resolveEmitFencePayload(
+  rawPayload: JcsValue | undefined,
+  fixtureName: JcsValue | undefined,
+  target: string,
+  workspaceDir: string,
+  registry: RegistryJson | null,
+): JcsObject {
+  if (typeof rawPayload === "string" && rawPayload.length > 0) {
+    const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
+    const parsed = parseJcs(text);
+    return isJcsObject(parsed) ? parsed : {};
+  }
+  if (isJcsObject(rawPayload)) return rawPayload;
+  if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
+    const hit = registry.cells[parseTargetPrefix(target).cellId]?.fixtures.find((f) => f.name === fixtureName);
+    if (hit !== undefined && isJcsObject(hit.payload)) return hit.payload;
+  }
+  return {};
+}
+
+export async function checkEmitPreFlight(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  principal: string,
+  scopeKey: string,
+): Promise<EmitPreFlightResult> {
+  const { meta } = readActiveBundle(deps.store);
+  const registry = readActiveRegistry(deps.store);
+  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
+  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, registry);
+  const tok = parseToken(input.sync.ifState ?? "");
+  if (tok.scope === null || tok.scope.length === 0) {
+    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
+  }
+  const syncDb = openSyncCacheDb(deps.syncDb);
+  try {
+    const scopeMeta = syncDb.getScopeMeta(tok.scope);
+    if (scopeMeta === null) {
+      throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
+    }
+    if (scopeMeta.command === "caps") {
+      throw new ViewSigError("SCOPE_MISMATCH", "status --caps token cannot be used as --if-state fence");
+    }
+    const viewEntry = resolveRegisteredViewEntry(registry, scopeMeta.command);
+    const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
+    const scopedParams = extractScopeParams(scopeMeta);
+    return await checkEmitIfState(
+      tok,
+      scopeMeta,
+      viewEntry,
+      principal,
+      scopeKey,
+      scopedParams,
+      buildSyncCryptoProvider(deps.syncDb),
+      targetKey,
+      viewEntry.fence_cols,
+      String(meta.write_seq),
+      meta.active_bundle_sha ?? "",
+      syncDb,
+      () => {
+        const snap = executeWorkspaceView(
+          deps.store,
+          deps.stateDir,
+          scopeMeta.command,
+          scopeKey,
+          scopedParams,
+          viewEntry,
+          undefined,
+          meta.active_bundle_sha,
+        );
+        return {
+          items: snap.items,
+          readEpoch: snap.readEpoch,
+          viewSha256: snap.envelope.view_sha256,
+          pagination: snap.envelope.pagination,
+        };
+      },
+    );
+  } finally {
+    syncDb.close();
+  }
+}
+
+export async function runPostEmitSyncFrame(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  scopeMeta: ScopeMetadata,
+  principal: string,
+  scopeKey: string,
+): Promise<{ readonly syncFrame: FramePayload | undefined; readonly entities: readonly JcsObject[] | undefined }> {
+  const viewId = scopeMeta.command;
+  const nextInput: TransportInvocationInput = {
+    ...input,
+    args: { params: extractScopeParams(scopeMeta) },
+    sync: { ...input.sync, since: input.sync.ifState, ifState: undefined },
+  };
+  const cycle = await runQueryCycle(deps, nextInput, "query", viewId, {}, principal, scopeKey);
+  return { syncFrame: cycle.syncFrame, entities: cycle.entities };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/verbs.wire.ts
@@ -0,0 +1,47 @@
+import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
+import { runEmitVerb } from "./actions.wire";
+import { runDataVerb, runPermitVerb } from "./permit-data.wire";
+import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
+import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
+import { runStatusVerb } from "./views.wire";
+
+type ControlRouteVerb = "status" | "emit" | "verify" | "apply" | "permit" | "data";
+
+function localVerbRoutes(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  opts: VerbCommandOptions,
+  positional: readonly string[],
+): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
+  const target = positional[0] ?? "";
+  const arg2 = positional[1] ?? "";
+  const emitPayload = positional[1] ?? "";
+  return {
+    status: () => runStatusVerb(store, ctx, opts),
+    emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
+    verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
+    apply: () => runApplyVerb(store, ctx, opts, target),
+    permit: () => {
+      const sub = PERMIT_SUBCOMMANDS[target];
+      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
+      return runPermitVerb(store, ctx, sub, arg2, opts);
+    },
+    data: () => {
+      const sub = DATA_SUBCOMMANDS[target];
+      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
+      return runDataVerb(store, ctx, sub, arg2, opts);
+    },
+  };
+}
+
+export function dispatchControlVerb(
+  store: EngineStoreHandle,
+  ctx: SurfaceContext,
+  parsed: ParsedCommand,
+): Promise<VerbResult> | VerbResult {
+  const routeVerb = parsed.verb;
+  if (routeVerb === "init" || routeVerb === "up" || routeVerb === "down" || routeVerb === "mcp" || routeVerb === "query" || routeVerb === "inspect") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
+  }
+  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb]();
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -0,0 +1,158 @@
+import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
+import {
+  type AuthenticatedPermit,
+  CLI_COMMAND_SPECS,
+  type CapcliTransportVerb,
+  type CliCommandSpec,
+  type SourceArchive,
+  UnimplementedError,
+  createCapcliError,
+} from "@capcli/protocol";
+import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
+import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
+import { buildDivergenceConflictCore } from "./dyffr.core";
+import type { CapcliTransportDeps } from "./dyffr.types";
+import { runInspectTargetProjection } from "./registry-projection.wire";
+import { readEnvMapAdapter } from "./runtime.adapter";
+import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./surface-policy.core";
+import { runVerifyVerb } from "./surface-verify.wire";
+import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
+import { dispatchControlVerb } from "./verbs.wire";
+
+type CommandRunOutcome =
+  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
+  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };
+
+function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
+  const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
+  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  return cmdSpec;
+}
+
+function buildTransportContext(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  parsed: ParsedCommand,
+): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
+  assertEnvMatch(deps.store, parsed.options.env);
+  const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
+  const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
+  const effectiveTty = resolveEffectiveTtyCore(deps.isTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
+  return {
+    ctx: {
+      workspaceDir: deps.workspaceDir,
+      stateDir: deps.stateDir,
+      storePath: deps.store.dbPath,
+      isTty: effectiveTty,
+      endpoint: deps.endpoint,
+      permitToken: authToken,
+      peerUid: deps.peerUid,
+      hostUid: deps.hostUid,
+      preAuth: auth,
+      remoteMode: deps.remoteMode,
+      traceId: input.traceId,
+      onWatchTick: deps.onWatchTick,
+    },
+    auth,
+    effectiveTty,
+  };
+}
+
+async function runQueryInspectVerb(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
+  parsed: ParsedCommand,
+  auth: AuthenticatedPermit,
+  targetArg: string,
+): Promise<VerbResult> {
+  if (targetArg.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${verb} requires a target`);
+  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  if (verb === "query") {
+    if (!authorizeRight(auth.rights, `view:${targetArg}`))
+      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
+    return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
+  }
+  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options, input.sync);
+  if (dispatched.kind === "result") return dispatched.result;
+  if (dispatched.kind === "sync_entities")
+    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope });
+  if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`))
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
+  return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
+}
+
+async function runControlVerb(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  ctx: SurfaceContext,
+  parsed: ParsedCommand,
+  auth: AuthenticatedPermit,
+  effectiveTty: boolean,
+): Promise<CommandRunOutcome> {
+  const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
+  const preFlight =
+    parsed.verb === "emit" && input.sync.ifState !== undefined
+      ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey)
+      : undefined;
+  if (preFlight !== undefined && !preFlight.ok) {
+    return {
+      kind: "conflict",
+      result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId),
+    };
+  }
+  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
+  const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
+  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
+    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
+    if (input.sync.format === "json") {
+      const tok = post.syncFrame?.token;
+      return {
+        kind: "ok",
+        result: { ...result, data: tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data },
+        opts: parsed.options,
+        effectiveTty,
+      };
+    }
+    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
+  }
+  return { kind: "ok", result, opts: parsed.options, effectiveTty };
+}
+
+export async function executeTransportCommand(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  authRef: { permitId?: string | undefined },
+  remoteArchive?: SourceArchive,
+): Promise<CommandRunOutcome> {
+  const cmdSpec = resolveTransportCommandSpec(input);
+  const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
+  const session = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
+  const parsed = session !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session } } : parsedBase;
+  if (parsed.options.help) {
+    return {
+      kind: "ok",
+      result: { verb: cmdSpec.verb, stateModified: false, data: { verb: cmdSpec.verb, help: true }, nextCommand: `capcli ${cmdSpec.verb}` },
+      opts: parsed.options,
+      effectiveTty: false,
+    };
+  }
+  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
+  const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
+  authRef.permitId = auth.id;
+  const syncInput =
+    !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
+      ? { ...input, sync: { ...input.sync, format: "compact" as const } }
+      : input;
+  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
+    return {
+      kind: "ok",
+      result: await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? ""),
+      opts: parsed.options,
+      effectiveTty,
+    };
+  }
+  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
+    return {
+      kind: "ok",
+      result: await runCapsSyncCycle(deps, syncInput, auth, narrowScopeKey(auth.scope_key, parsed.options.scopeKey), parsed.options),
+      opts: parsed.options,
+      effectiveTty,
+    };
+  }
+  if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
+    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive), opts: parsed.options, effectiveTty };
+  }
+  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/dyffr.wire.ts
@@ -0,0 +1,126 @@
+import { recordDenialAndCheckThrash } from "@capcli/governance";
+import { CapcliDomainError, FROZEN_LIMITS, type SourceArchive, createCapcliError } from "@capcli/protocol";
+import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { decodeBase64Core } from "./archive.core";
+import { executeTransportCommand } from "./dyffr-dispatch.wire";
+import {
+  TRANSPORT_CAPABILITIES,
+  buildSyncDbConfigCore,
+  buildTransportOkResultCore,
+  classifyErrorInstanceCore,
+  mapTransportFailureCore,
+} from "./dyffr.core";
+import type { CapcliTransportDeps } from "./dyffr.types";
+import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter } from "./runtime.adapter";
+import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore, utf8ByteLenCore } from "./surface-policy.core";
+import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types";
+
+export function buildTransportDeps(
+  store: CapcliTransportDeps["store"],
+  ctx: SurfaceContext,
+  headers: Readonly<Record<string, string>>,
+  isTty: boolean,
+  remoteMode = false,
+  renderText?: SurfaceTextRenderer,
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
+    syncDb: buildSyncDbConfigCore(ctx.stateDir),
+    remoteMode,
+    renderText,
+    onWatchTick: ctx.onWatchTick,
+  };
+}
+
+export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
+  return {
+    name: "capcli",
+    version: FROZEN_LIMITS.PROTOCOL_VERSION,
+    capabilities: TRANSPORT_CAPABILITIES,
+    commands: buildTransportCommandsCore(),
+    invoke: (input) => invokeCapcliTransport(deps, input),
+  };
+}
+
+export function mapSurfaceFailure(error: unknown, traceId: string): TransportInvocationResult {
+  const info = extractErrorInfoAdapter(error);
+  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode), traceId);
+}
+
+function recordDenialThrash(
+  deps: CapcliTransportDeps,
+  permitId: string | undefined,
+  input: TransportInvocationInput,
+  error: CapcliDomainError,
+): CapcliDomainError {
+  const code = error.diagnostic.code;
+  if (permitId === undefined) return error;
+  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return error;
+  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
+  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
+  return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
+}
+
+export async function invokeCapcliTransportWithFiles(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  remoteArchive?: SourceArchive,
+): Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }> {
+  const traceId = input.traceId || newTraceIdAdapter();
+  const authRef: { permitId?: string | undefined } = {};
+  try {
+    const cmd = await executeTransportCommand(deps, { ...input, traceId }, authRef, remoteArchive);
+    if (cmd.kind === "conflict") return { result: cmd.result };
+    const { result, opts, effectiveTty } = cmd;
+    const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
+    const picked =
+      opts.pick !== undefined
+        ? { ...result, syncFrame: undefined, presentation: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } }
+        : result;
+    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
+    const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true, deps.renderText);
+    return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
+  } catch (error) {
+    const info = extractErrorInfoAdapter(error);
+    if (info.err instanceof CapcliDomainError) {
+      return { result: mapSurfaceFailure(recordDenialThrash(deps, authRef.permitId, input, info.err), traceId) };
+    }
+    return { result: mapSurfaceFailure(error, traceId) };
+  }
+}
+
+async function invokeCapcliTransport(
+  deps: CapcliTransportDeps,
+  input: TransportInvocationInput,
+  remoteArchive?: SourceArchive,
+): Promise<TransportInvocationResult> {
+  return (await invokeCapcliTransportWithFiles(deps, input, remoteArchive)).result;
+}
+
+function renderTransportOutput(
+  picked: VerbResult,
+  opts: VerbCommandOptions,
+  input: TransportInvocationInput,
+  effectiveTty: boolean,
+  remoteMode: boolean,
+  renderText?: SurfaceTextRenderer,
+): string {
+  const rendered =
+    opts.quiet || picked.syncFrame !== undefined ? "" : renderText !== undefined ? renderText(picked, effectiveTty) : JSON.stringify(picked.data);
+  if (!remoteMode && picked.clientFiles !== undefined) {
+    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
+      writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
+    }
+  }
+  if (!remoteMode && opts.out !== undefined && opts.out.length > 0) {
+    writeTextFileAdapter(opts.out, JSON.stringify(picked.data));
+  } else if (input.sync.format === "json") {
+    assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
+  } else if (picked.verb === "status" && (opts.caps || opts.attention) && (picked.syncFrame !== undefined || picked.presentation !== undefined)) {
+    assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+  } else if (
+    picked.verb === "query" ||
+    picked.verb === "inspect" ||
+    ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) && (picked.syncFrame !== undefined || picked.presentation !== undefined))
+  ) {
+    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
+  }
+  return rendered;
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/rpc-server.wire.ts
@@ -0,0 +1,86 @@
+import { type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
+import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { decodeTransportArchive } from "./archive.wire";
+import { assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
+import {
+  buildWireTransportEnvelopeCore,
+  decodeTransportResultCore,
+  encodeTransportResultCore,
+  stripUndefinedArgsCore,
+} from "./rpc-codec.core";
+import { startRpcHttpServerAdapter, startRpcSocketServerAdapter } from "./rpc-server.adapter";
+import type { RpcServerHandle } from "./surface.types";
+
+export interface RpcRemoteResult {
+  readonly state_modified: boolean;
+  readonly data: JcsValue;
+}
+
+export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
+  return rpcAddr ?? `${stateDir}/public/capcli.sock`;
+}
+
+export function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
+  return stripUndefinedArgsCore(args);
+}
+
+export function buildWireTransportEnvelope(
+  input: TransportInvocationInput,
+  args: Record<string, JcsValue>,
+  permitToken: string | undefined,
+  sessionFromEnv: string | undefined,
+  wireArchive: JcsObject,
+): JcsObject {
+  return buildWireTransportEnvelopeCore(input, args, permitToken, sessionFromEnv, wireArchive);
+}
+
+export function decodeTransportResult(raw: string): {
+  readonly result: TransportInvocationResult;
+  readonly clientFiles: Readonly<Record<string, string>>;
+} {
+  return decodeTransportResultCore(raw);
+}
+
+export function createDaemonRpcLineHandler(
+  onTransport?: (
+    input: TransportInvocationInput,
+    archive?: SourceArchive,
+    peerUid?: number,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
+  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
+): (line: string, peerUid?: number) => Promise<string> {
+  return async (line, peerUid) => {
+    const raw = assertJcsObjectCore(parseJcs(line));
+    if (raw["kind"] === "transport" && onTransport !== undefined) {
+      const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]), peerUid);
+      return canonicalizeJcs(encodeTransportResultCore(out.result, out.clientFiles));
+    }
+    if (raw["kind"] === "control" && onControl !== undefined) {
+      const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
+      const payload = assertJcsObjectCore(raw["payload"] ?? {});
+      const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
+      const result = await onControl(verb, payload, permitToken, peerUid);
+      return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
+    }
+    throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
+  };
+}
+
+export function startDaemonRpcListener(
+  socketPath: string,
+  onTransport?: (
+    input: TransportInvocationInput,
+    archive?: SourceArchive,
+    peerUid?: number,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
+  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
+): Promise<RpcServerHandle> {
+  return startRpcSocketServerAdapter(socketPath, createDaemonRpcLineHandler(onTransport, onControl), (msg) =>
+    canonicalizeJcs({
+      outcome: "ERROR",
+      exitCode: 1,
+      error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg },
+    }),
+  );
+}
+
+export function startDaemonRpcHttpListener(
+  addr: string,
+  onLine: (line: string, peerUid?: number) => Promise<string>,
+): Promise<RpcServerHandle> {
+  return startRpcHttpServerAdapter(addr, onLine);
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/daemon.wire.ts
@@ -0,0 +1,222 @@
+import {
+  assertEnvMatch,
+  authenticatePermit,
+  claimMirrorOnBoot,
+  flushMirrorCheckpoint,
+  hydrateBundleArtifacts,
+  narrowScopeKey,
+  openEngineStore,
+  parseRegistryJson,
+  readActiveBundle,
+  readInstanceConfig,
+  readRuntimeMeta,
+  reclaimExpiredLeases,
+  refreshMirrorHeartbeat,
+  runDispatchTick,
+  runIoOutboxTick,
+  runLifecycleSweep,
+  shipWalChunks,
+  startWebhookServer,
+} from "@capcli/engine";
+import { loadStagedBundle } from "@capcli/governance";
+import {
+  DEFAULT_SYSTEM_LIMITS,
+  type EngineStoreHandle,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type MirrorLease,
+  type ResourceSpec,
+  type SchemaNode,
+  type SourceArchive,
+  createCapcliError,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
+import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { decodeBase64Core } from "./archive.core";
+import { uploadWorkspaceBlob } from "./archive.wire";
+import { classifyErrorInstanceCore } from "./dyffr.core";
+import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
+import {
+  createDaemonRpcLineHandler,
+  resolveDaemonBindSocket,
+  startDaemonRpcHttpListener,
+  startDaemonRpcListener,
+} from "./rpc-server.wire";
+import { startDispatchIntervalAdapter } from "./runtime.adapter";
+import { renderSkillMdCore } from "./skill.core";
+import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbResult } from "./surface.types";
+
+function loadDaemonRuntime(
+  store: EngineStoreHandle,
+  stateDir: string,
+): {
+  readonly journalArchiveDir: string | null;
+  readonly resources: Readonly<Record<string, ResourceSpec>>;
+  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
+} {
+  const bundlesDir = `${stateDir}/public/bundles`;
+  const config = readInstanceConfig(store);
+  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
+  const { meta, bundle } = readActiveBundle(store);
+  if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
+  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
+  const registry = parseRegistryJson(bundle.registry_json);
+  const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
+  for (const res of Object.values(registry.resources)) {
+    if (res.webhook === undefined) continue;
+    const parsed = parseSignalTarget(res.webhook.target);
+    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
+    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
+  }
+  return { journalArchiveDir, resources: registry.resources, webhooks };
+}
+
+function readRootInstanceId(workspaceDir: string, store: EngineStoreHandle): string {
+  const raw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
+  const parsed = raw !== null ? parseJcs(raw) : null;
+  if (isJcsObject(parsed) && typeof parsed["instance_id"] === "string") return parsed["instance_id"];
+  return readRuntimeMeta(store).instance_id;
+}
+
+async function bootDaemonStore(
+  store: EngineStoreHandle,
+  opts: DaemonStartOptions,
+): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
+  assertEnvMatch(store, opts.env);
+  let mirrorLease: MirrorLease | undefined;
+  let activeStore = store;
+  if (opts.mirrorUri !== undefined && !opts.recovery) {
+    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
+    store.close();
+    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
+    activeStore = openEngineStore(store.dbPath);
+  }
+  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
+    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
+    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
+    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  }
+  return { activeStore, mirrorLease };
+}
+
+function startDaemonLoop(
+  activeStore: EngineStoreHandle,
+  opts: DaemonStartOptions,
+  bundlesDir: string,
+  journalArchiveDir: string | null,
+  resources: Readonly<Record<string, ResourceSpec>>,
+  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
+  onFatal: () => void,
+): () => void {
+  let lastHeartbeat = 0;
+  let lastSweep = 0;
+  const activeMirror = () =>
+    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
+      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
+      : undefined;
+  return startDispatchIntervalAdapter(
+    async (now) => {
+      if (opts.recovery) return;
+      await runDispatchTick(activeStore, bundlesDir, now);
+      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
+      if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
+      if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined) {
+        mirrorState.lease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
+        if (mirrorState.lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
+          mirrorState.lease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
+        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
+          mirrorState.lease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorState.lease, now);
+          lastHeartbeat = now;
+        }
+      }
+      if (now - lastSweep >= 60_000) {
+        await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
+        lastSweep = now;
+      }
+    },
+    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
+    (err, message, isViewSig, viewSigCode) => {
+      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
+      mirrorState.failure = failure;
+      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine"))
+        onFatal();
+    },
+  );
+}
+
+export async function runUpDaemon(
+  store: EngineStoreHandle,
+  opts: DaemonStartOptions,
+  onTransport?: (
+    input: TransportInvocationInput,
+    archive?: SourceArchive,
+    activeStore?: EngineStoreHandle,
+    peerUid?: number,
+  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
+  onControl?: (
+    verb: string,
+    payload: JcsObject,
+    permitToken: string | undefined,
+    activeStore: EngineStoreHandle,
+    peerUid?: number,
+  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
+): Promise<DaemonHandle> {
+  const bundlesDir = `${opts.stateDir}/public/bundles`;
+  const booted = await bootDaemonStore(store, opts);
+  const activeStore = booted.activeStore;
+  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
+    lease: booted.mirrorLease,
+    failure: undefined,
+  };
+  const transportCb =
+    onTransport === undefined
+      ? undefined
+      : (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => onTransport(input, archive, activeStore, peerUid);
+  const controlCb =
+    onControl === undefined
+      ? undefined
+      : (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) =>
+          onControl(verb, payload, token, activeStore, peerUid);
+  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
+  const rpc =
+    opts.rpcAddr !== undefined
+      ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
+      : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
+  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
+  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+  if (!opts.recovery) reclaimExpiredLeases(activeStore);
+  const activeMirror = () =>
+    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
+      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
+      : undefined;
+  if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
+  const firstIo = opts.recovery
+    ? { processed: 0, mirror: mirrorState.lease }
+    : await runIoOutboxTick(activeStore, resources, activeMirror());
+  if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
+  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
+  const stopTimer = startDaemonLoop(
+    activeStore,
+    opts,
+    bundlesDir,
+    journalArchiveDir,
+    resources,
+    mirrorState,
+    () => void stopFnRef.current?.(),
+  );
+  let resolveStopped: (() => void) | undefined;
+  const stoppedPromise = new Promise<void>((resolve) => {
+    resolveStopped = resolve;
+  });
+  let stopped = false;
+  const handle: DaemonHandle = {
+    rpcEndpoint: rpc.endpoint,
+    webhookAddr: webhook.addr,
+    stop: async () => {
+      if (stopped) return;
+      stopped = true;
+      stopTimer();
+      try {
+        if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli")
+          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease);
+      } finally {
+        await rpc.stop();
+        await webhook.stop();
+        if (activeStore !== store) activeStore.close();
+        resolveStopped?.();
+      }
+      if (mirrorState.failure !== undefined) {
+        const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
+        throw createCapcliError(
+          mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM",
+          msg,
+          "engine",
+        );
+      }
+    },
+    waitUntilStopped: () => stoppedPromise,
+  };
+  stopFnRef.current = handle.stop;
+  return handle;
+}
+
+function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
+  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
+  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
+  const scopeKey = narrowScopeKey(permitScope, reqScope);
+  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Core(b64)) };
+}
+
+export async function handleDaemonControlVerb(
+  verb: string,
+  payload: JcsObject,
+  token: string | undefined,
+  activeStore: EngineStoreHandle,
+  ctx: SurfaceContext,
+  stopFn: (() => Promise<void>) | undefined,
+  peerUid?: number,
+): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
+  const auth = authenticatePermit(activeStore, { bearerToken: token?.replace(/^Bearer\s+/, ""), peerUid, hostUid: ctx.hostUid });
+  if (verb === "blob_put")
+    return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
+  if (verb === "worktree_sync") {
+    const bundleSha = typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
+    const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
+    const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
+    const dts = staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "";
+    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null);
+    return { state_modified: false, data: { contracts_dts: dts, skill_md: renderSkillMdCore(reg) } };
+  }
+  if (verb === "down") {
+    if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
+    if (stopFn !== undefined) await stopFn();
+    return { state_modified: false, data: { stopped: true } };
+  }
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
+}
+
+export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
+  await handle.stop();
+  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
+}
```

```diff
--- /dev/null
+++ b/packages/surface/src/index.ts
@@ -0,0 +1,89 @@
+export {
+  collectWorktreeArchive,
+  decodeBase64,
+  decodeTransportArchive,
+  encodeBase64,
+  encodeTransportArchive,
+  resolveBlobRefsAsync,
+  resolveClientPayloadInput,
+  writeBundleExportFiles,
+  writeClientOutputFile,
+} from "./archive.wire";
+export { handleDaemonControlVerb, runDownDaemon, runUpDaemon } from "./daemon.wire";
+export type { CapcliTransportDeps, CachedBaselineRecord, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types";
+export { buildTransportDeps, createCapcliTransportApp, invokeCapcliTransportWithFiles, mapSurfaceFailure } from "./dyffr.wire";
+export type {
+  CapsCellEntry,
+  CapsCoverage,
+  CapsResourceEntry,
+  CapsResult,
+  CellCoverageSummary,
+  CoveragePermitInput,
+  DerivedRemedy,
+  DriftEntry,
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
+  ObservedTransition,
+  RegistryResourceEntry,
+} from "./projection.types";
+export {
+  type RpcRemoteResult,
+  buildWireTransportEnvelope,
+  createDaemonRpcLineHandler,
+  decodeTransportResult,
+  resolveDaemonBindSocket,
+  startDaemonRpcHttpListener,
+  startDaemonRpcListener,
+  stripUndefinedArgs,
+} from "./rpc-server.wire";
+export {
+  fileExists,
+  materializeEmbeddedSdk,
+  newTraceId,
+  readEnvMap,
+  readEnvVar,
+  readFileBytes,
+  readHostUid,
+  readOptionalTextFile,
+  readWorktreeBlobSafe,
+  registerShutdownHook,
+  writeTextFile,
+} from "./surface-io.wire";
+export {
+  assertJcsObject,
+  assertSafeIdentifier,
+  assertTokenCage,
+  buildParsedCommandFromTransport,
+  buildTransportCommands,
+  pickJsonField,
+  resolveEffectiveTty,
+  resolveSessionId,
+  resolveStateDir,
+  utf8ByteLen,
+} from "./surface-policy.wire";
+export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
+export type {
+  CaughtFailure,
+  DaemonHandle,
+  DaemonStartOptions,
+  ParsedCommand,
+  RpcServerHandle,
+  SurfaceContext,
+  SurfacePresentation,
+  SurfaceTextRenderer,
+  VerbCommandOptions,
+  VerbResult,
+} from "./surface.types";
+export { buildSyncCryptoProvider, openSyncCacheDb } from "./sync-cache.wire";
+export { dispatchControlVerb } from "./verbs.wire";
+export { executeWorkspaceView, runStatusVerb } from "./views.wire";
```

Reply `next` for **Part 4/4 (`@capcli/cli` slimming, deletions, and root config wiring)**.


### Part 4/4 — `@capcli/cli` Slimming, Deletions & Workspace Wiring

#### A. Modified & New `@capcli/cli` Files

```diff
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -7,12 +7,10 @@
     "@capcli/protocol": "workspace:*",
     "@capcli/engine": "workspace:*",
     "@capcli/governance": "workspace:*",
     "@capcli/sdk": "workspace:*",
+    "@capcli/surface": "workspace:*",
     "@dyffr/cli": "^1.0.0",
-    "@dyffr/codec": "^1.0.0",
     "@dyffr/contracts": "^1.0.0",
-    "@dyffr/mcp": "^1.0.0",
-    "@dyffr/merkle": "^1.0.0",
-    "@dyffr/viewsig": "^1.0.0"
+    "@dyffr/mcp": "^1.0.0"
   },
   "exports": {
     ".": {
```

```diff
--- /dev/null
+++ b/packages/cli/src/cli.types.ts
@@ -0,0 +1,12 @@
+import type { CapcliVerb, OutputFormat } from "@capcli/protocol";
+import type { JsonObject } from "@dyffr/contracts";
+
+export interface ExtractedShellArgs {
+  readonly passthroughArgv: readonly string[];
+  readonly permitToken?: string | undefined;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly verb: CapcliVerb;
+  readonly positional: readonly string[];
+  readonly wireArgs: JsonObject;
+  readonly format?: OutputFormat | undefined;
+}
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -5,65 +5,19 @@
   type CapcliVerb,
   type CliCommandSpec,
   type CliFlagSpec,
-  FROZEN_LIMITS,
   type OutputFormat,
-  type Principal,
   createCapcliError,
 } from "@capcli/protocol";
-import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
-import type { InspectTargetResolution } from "./projection.types";
-import type { ExtractedShellArgs, VerbCommandOptions } from "./surface.types";
+import type { JsonObject, JsonValue } from "@dyffr/contracts";
+import type { ExtractedShellArgs } from "./cli.types";
 
 const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
 const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
@@ -16,58 +16,12 @@
   readonly wireArgs: JsonObject;
   readonly format: OutputFormat | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
 }
 
 const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined };
 
-const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
-  string: "string",
-  boolean: "boolean",
-  number: "number",
-  string_list: "array",
-};
-
-const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
-  type: KIND_TYPE_MAP[spec.kind],
-  description: spec.description,
-  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
-  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
-});
-
-export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
-  const universalProps = Object.fromEntries(CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => [s.wireKey, toPropSchema(s)]));
-  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
-    const props: Record<string, JsonSchemaProperty> = { ...universalProps };
-    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
-    for (const f of CLI_FLAG_SPECS) {
-      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) props[f.wireKey] = toPropSchema(f);
-    }
-    const inputSchema: JsonSchemaObject = {
-      type: "object",
-      properties: props,
-      required: cmd.requiredWireKeys,
-      additionalProperties: false,
-    };
-    return {
-      name: cmd.verb,
-      kind: cmd.kind === "mutate" ? "mutate" : "query",
-      description: cmd.description,
-      inputSchema,
-      requireOpId: false,
-      argKeys: Object.keys(props),
-    };
-  });
-}
-
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
   const hit = argv.find((t) => BANNED_FLAGS.includes(t));
   if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
 }
-
-function isAgentHarnessVar(key: string, val: string | undefined): boolean {
-  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
-}
-
-export function resolveEffectiveTtyCore(
-  isTty: boolean,
-  principal: Principal,
-  envVars: Readonly<Record<string, string | undefined>>,
-): boolean {
-  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
-  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
-  const dumbTerm = envVars["TERM"] === "dumb";
-  return isTty && !noColor && !dumbTerm && !Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
-}
 
 function findFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
   const scoped = CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb));
@@ -188,63 +142,3 @@
   if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
   return found;
 }
-
-export function resolveSessionIdCore(
-  explicitSession: string | undefined,
-  envVars: Readonly<Record<string, string | undefined>>,
-): string | undefined {
-  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
-  if (candidate === undefined || candidate.length === 0) return undefined;
-  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
-    throw createCapcliError(
-      "E_CONTRACT_VIOLATION",
-      `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
-      "caller",
-      candidate.length,
-      FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
-    );
-  }
-  return candidate;
-}
-
-export function parseWithinDurationMsCore(raw: string): number {
-  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
-  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
-  const mult: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
-  const value = Number(match[1]) * (mult[match[2] ?? ""] ?? 0);
-  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
-  return value;
-}
-
-export function normalizeTurnsLimitCore(raw: number | undefined): number {
-  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
-  if (!Number.isInteger(raw) || raw <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "--limit must be a positive integer");
-  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
-}
-
-const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = [
-  "turn",
-  "corr",
-  "session",
-  "view",
-  "resource_meta",
-  "view_meta",
-];
-
-export function assertSyncFlagsAllowedCore(
-  verb: CapcliVerb,
-  wireArgs: JsonObject,
-  sync: AxisFlags,
-  inspectKind?: InspectTargetResolution["kind"],
-): void {
-  if (sync.ifState !== undefined && verb !== "emit") {
-    throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
-  }
-  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
-  if (!hasViewSync) return;
-  if (verb === "query") return;
-  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
-  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
-  throw createCapcliError("E_BANNED_FLAG", `sync flags are invalid for ${verb}`);
-}
-
-export function assertInspectFlagApplicabilityCore(
-  kind: InspectTargetResolution["kind"],
-  opts: VerbCommandOptions,
-  sync?: AxisFlags,
-): void {
-  if (opts.forPermit !== undefined && kind !== "cell") {
-    throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
-  }
-  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
-    throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
-  }
-  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
-    throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
-  }
-  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
-}
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,31 +1,16 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SimulateTurnResult, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
-import { isJcsObject } from "@capcli/sdk";
+import { FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
 import type {
   CapsResult,
   DriftEntry,
   FixtureDryRunResult,
   InspectCellResult,
   InspectCorrResult,
   InspectResourceResult,
   InspectSessionResult,
   InspectTurnResult,
-} from "./projection.types";
-import type { VerbResult } from "./surface.types";
-
-export function utf8ByteLenCore(text: string): number {
-  return new TextEncoder().encode(text).byteLength;
-}
-
-export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
-  if (pickPath === undefined || pickPath.length === 0) return data;
-  let cur: JcsValue = data;
-  for (const seg of pickPath.split(".")) {
-    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
-      cur = cur[Number(seg)] ?? null;
-    } else if (isJcsObject(cur)) {
-      cur = cur[seg] ?? null;
-    } else {
-      return null;
-    }
-  }
-  return cur;
-}
+  SurfacePresentation,
+  VerbResult,
+} from "@capcli/surface";
 
 function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
   if (measureWidth(text) <= maxCols) return text;
@@ -49,33 +34,6 @@
 export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
   const body = formatEntriesTree(result.data, isTty, measureWidth);
   const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
   return `${body}\n${footer}`;
 }
-
-export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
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
-  }
-}
-
-function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
-  if (tokens > tokenCeil)
-    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
-  if (bytes > byteCeil)
-    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
-}
 
 const line = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);
 
@@ -201,3 +159,28 @@
   out.push(line("> next: capcli status --caps", w));
   return out.join("\n");
 }
+
+function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number): string {
+  switch (p.kind) {
+    case "caps":
+      return formatCapsResultCore(p.value, w);
+    case "drift":
+      return formatDriftCore(p.value, w);
+    case "inspect_cell":
+      return formatInspectCellCore(p.value, w);
+    case "inspect_turn":
+      return formatInspectTurnCore(p.value, w);
+    case "inspect_session":
+      return formatInspectSessionCore(p.value, w);
+    case "inspect_corr":
+      return formatInspectCorrCore(p.value, w);
+    case "inspect_resource":
+      return formatInspectResourceCore(p.value, w);
+    case "dry_run":
+      return formatDryRunCore(p.value, w);
+  }
+}
+
+export function formatSurfaceResultCore(result: VerbResult, isTty: boolean, w: (s: string) => number): string {
+  return result.presentation !== undefined ? formatPresentationCore(result.presentation, w) : formatControlResultCore(result, isTty, w);
+}
```

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -1,5 +1,4 @@
 import {
-  DEFAULT_SYSTEM_BLOBS,
   FROZEN_LIMITS,
   type JcsValue,
   type RuntimeEnv,
@@ -39,18 +38,3 @@
     2,
   );
 }
-
-export function parseSystemBlobPolicyCore(_manifestJson: string | null): {
-  readonly maxUploadBytes: number;
-  readonly allowedMime: readonly string[];
-  readonly strictBlobIsolation: boolean;
-} {
-  if (_manifestJson === null)
-    return {
-      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
-      allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime,
-      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
-    };
-  throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
-}
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,71 +1,11 @@
-import { readFileSync } from "node:fs";
 import { type ExitCode, UnimplementedError } from "@capcli/protocol";
 import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
-import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
+import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
 
-export function extractErrorInfoAdapter(error: unknown): {
-  readonly err: Error | null;
-  readonly message: string;
-  readonly isViewSig: boolean;
-  readonly viewSigCode?: string | undefined;
-} {
-  const message = error instanceof Error ? error.message : String(error);
-  return {
-    err: error instanceof Error ? error : null,
-    message,
-    isViewSig: error instanceof ViewSigError,
-    viewSigCode: error instanceof ViewSigError ? error.code : undefined,
-  };
-}
-
-export function startDispatchIntervalAdapter<T>(
-  tick: (nowMs: number) => Promise<T>,
-  intervalMs: number,
-  onError: (err: Error | null, message: string, isViewSig: boolean, viewSigCode?: string) => void,
-): () => void {
-  let inFlight = false;
-  const timer = setInterval(() => {
-    if (inFlight) return;
-    inFlight = true;
-    void tick(Date.now())
-      .catch((err) => {
-        const info = extractErrorInfoAdapter(err);
-        onError(info.err, info.message, info.isViewSig, info.viewSigCode);
-      })
-      .finally(() => {
-        inFlight = false;
-      });
-  }, intervalMs);
-  return () => clearInterval(timer);
-}
-
 export function stringWidthAdapter(text: string): number {
   return Bun.stringWidth(text);
 }
-
-export function newTraceIdAdapter(): string {
-  return crypto.randomUUID();
-}
-
-export function nowMsCliAdapter(): number {
-  return Date.now();
-}
-
-export function readEnvVarAdapter(name: string): string | undefined {
-  return process.env[name];
-}
-
-export function readEnvMapAdapter(): Readonly<Record<string, string | undefined>> {
-  return process.env;
-}
-
-export function readHostUidAdapter(): number | undefined {
-  return typeof process.getuid === "function" ? process.getuid() : undefined;
-}
 
 export function writeStdoutFrameAdapter(text: string): void {
   writePrimaryFrame(text);
@@ -88,24 +28,6 @@
   throw new UnimplementedError("mcp.httpTransport");
 }
 
-export function readPipedStdinSyncAdapter(): string | null {
-  if (process.stdin.isTTY) return null;
-  return new TextDecoder().decode(readFileSync(0)).trimEnd() || null;
-}
-
-export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () => void {
-  const handler = (): void => {
-    void onSignal().then(
-      () => undefined,
-      () => undefined,
-    );
-  };
-  process.on("SIGINT", handler);
-  process.on("SIGTERM", handler);
-  return () => {
-    process.off("SIGINT", handler);
-    process.off("SIGTERM", handler);
-  };
-}
-
 export function registerCliEntrypointAdapter(
   runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
 ): void {
```

```diff
--- /dev/null
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -0,0 +1,93 @@
+import { existsSync } from "node:fs";
+import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
+
+export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
+  throw new UnimplementedError("rpc.sshTransport");
+}
+
+export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
+  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
+  if (!existsSync(rawPath)) return false;
+  try {
+    const socket = await Bun.connect({
+      unix: rawPath,
+      socket: {
+        data: () => undefined,
+        error: () => undefined,
+      },
+    });
+    socket.end();
+    return true;
+  } catch {
+    return false;
+  }
+}
+
+async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
+  const res = await fetch(endpoint, {
+    method: "POST",
+    headers: { "content-type": "application/json" },
+    body: lineJson,
+    signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
+  });
+  if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
+  return (await res.text()).trim();
+}
+
+export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
+  if (endpoint.startsWith("https://") || endpoint.startsWith("http://")) return invokeHttpRpc(endpoint, lineJson);
+  const socketPath = endpoint.startsWith("unix://") ? endpoint.slice(7) : endpoint;
+  return new Promise((resolve, reject) => {
+    const decoder = new TextDecoder();
+    let text = "";
+    let total = 0;
+    let settled = false;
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
+          text += decoder.decode(chunk, { stream: true });
+          if (chunk.indexOf(0x0a) !== -1 && !settled) {
+            settled = true;
+            if (timer !== undefined) clearTimeout(timer);
+            sock.end();
+            resolve((text + decoder.decode()).trim());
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
+          const body = (text + decoder.decode()).trim();
+          if (body.length === 0) reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
+          else resolve(body);
+        },
+      },
+    }).catch((err: unknown) => {
+      if (!settled) {
+        settled = true;
+        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
+      }
+    });
+  });
+}
```

```diff
--- /dev/null
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -0,0 +1,150 @@
+import { FROZEN_LIMITS, type JcsObject, type JcsValue } from "@capcli/protocol";
+import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import {
+  assertJcsObject,
+  buildTransportCommands,
+  buildWireTransportEnvelope,
+  collectWorktreeArchive,
+  decodeBase64,
+  decodeTransportResult,
+  encodeBase64,
+  encodeTransportArchive,
+  readEnvMap,
+  readEnvVar,
+  readFileBytes,
+  readOptionalTextFile,
+  readWorktreeBlobSafe,
+  resolveBlobRefsAsync,
+  resolveClientPayloadInput,
+  resolveSessionId,
+  stripUndefinedArgs,
+  writeClientOutputFile,
+  writeTextFile,
+} from "@capcli/surface";
+import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
+import { formatControlResultCore } from "./format.core";
+import { invokeRpcSocketAdapter, invokeSshRpcAdapter } from "./rpc-client.adapter";
+import { stringWidthAdapter } from "./stdio.adapter";
+
+interface RpcRemoteResult {
+  readonly state_modified: boolean;
+  readonly data: JcsValue;
+}
+
+function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
+  if (workspaceDir === undefined) return undefined;
+  const rootRaw = readOptionalTextFile(`${workspaceDir}/.capcli-root`);
+  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
+  if (!isJcsObject(rootObj)) return undefined;
+  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
+  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
+  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
+}
+
+export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
+  const fromEnv = readEnvVar("CAPCLI_ENDPOINT");
+  return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
+}
+
+async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
+  return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
+}
+
+export async function invokeRpcControlVerb(
+  endpoint: string,
+  verb: string,
+  payload: JcsObject,
+  permitToken?: string,
+): Promise<RpcRemoteResult> {
+  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
+  const record = assertJcsObject(parseJcs(await sendRpcWireLine(endpoint, encoded)));
+  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
+}
+
+async function syncRemoteWorktree(
+  endpoint: string,
+  permitToken: string | undefined,
+  workspaceDir: string,
+  bundleSha?: string,
+): Promise<void> {
+  const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
+  const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
+  if (dts.length > 0) writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  const skillMd = isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
+  if (skillMd.length > 0) writeTextFile(`${workspaceDir}/SKILL.md`, skillMd);
+}
+
+function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
+  const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
+  if (outFile !== undefined && outFile.length > 0) writeTextFile(outFile, jsonText);
+}
+
+export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
+  return {
+    name: "capcli",
+    version: FROZEN_LIMITS.PROTOCOL_VERSION,
+    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
+    commands: buildTransportCommands(),
+    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
+      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
+        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+        const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
+        const res = await invokeRpcControlVerb(
+          endpoint,
+          "blob_put",
+          { scope_key: scopeKey, b64: encodeBase64(readFileBytes(input.args["arg"])) },
+          token,
+        );
+        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+        const json = JSON.stringify({ sha256: sha });
+        writeRequestedOutFile(input, json);
+        const text = formatControlResultCore(
+          { verb: "data", stateModified: true, data: { sha256: sha }, nextCommand: "capcli status" },
+          false,
+          stringWidthAdapter,
+        );
+        return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
+      }
+      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
+      const { result: res, clientFiles } = decodeTransportResult(await sendRpcWireLine(endpoint, line));
+      if (res.outcome === "OK") {
+        for (const [path, b64] of Object.entries(clientFiles)) writeClientOutputFile(path, decodeBase64(b64));
+        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
+        if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
+          const meta = parseJcs(res.frame.json);
+          const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
+          await syncRemoteWorktree(endpoint, permitToken, workspaceDir, bundleSha);
+        }
+      }
+      return res;
+    },
+  };
+}
+
+async function resolveClientJsonArg(
+  rawArg: string,
+  endpoint: string,
+  permitToken: string | undefined,
+  workspaceDir: string,
+  scopeKey: string,
+): Promise<string> {
+  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
+  const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
+    const bytes = readWorktreeBlobSafe(blobPath, workspaceDir);
+    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64(bytes) }, permitToken);
+    return isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+  });
+  return canonicalizeJcs(resolved);
+}
+
+async function resolveTransportArgs(
+  endpoint: string,
+  permitToken: string | undefined,
+  workspaceDir: string,
+  input: TransportInvocationInput,
+): Promise<Record<string, JcsValue>> {
+  if (input.command !== "emit") return stripUndefinedArgs(input.args);
+  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
+  const next = stripUndefinedArgs(input.args);
+  if (typeof next["payload"] === "string")
+    next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
+  if (typeof next["state"] === "string")
+    next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
+  return next;
+}
+
+async function buildTransportRpcLine(
+  endpoint: string,
+  permitToken: string | undefined,
+  workspaceDir: string,
+  input: TransportInvocationInput,
+): Promise<string> {
+  const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
+  const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
+  const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
+  const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
+  const session = resolveSessionId(input.headers?.["x-capcli-session"], readEnvMap());
+  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
+}
```

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -2,8 +2,18 @@
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
 import { UnimplementedError, createCapcliError } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
-import { fileExistsAdapter, materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { invokeRpcControlVerb } from "./rpc.wire";
+import {
+  type SurfaceContext,
+  type VerbCommandOptions,
+  type VerbResult,
+  assertSafeIdentifier,
+  fileExists,
+  generateSkillMd,
+  materializeEmbeddedSdk,
+  newTraceId,
+  readOptionalTextFile,
+  writeTextFile,
+} from "@capcli/surface";
+import { invokeRpcControlVerb } from "./rpc-client.wire";
 import {
   renderInstanceConfigCore,
   renderRootConfigCore,
@@ -12,19 +22,15 @@
   renderWorkspaceManifestCore,
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
-import { renderSkillMdCore } from "./skill.core";
-import { newTraceIdAdapter } from "./stdio.adapter";
-import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertSafeIdentifierCore } from "./sync-cache.core";
 
 async function runInitResourceVerb(
   workspaceDir: string,
   resourceId: string,
   openapi: string,
   options: VerbCommandOptions,
 ): Promise<VerbResult> {
-  const safeId = assertSafeIdentifierCore(resourceId);
+  const safeId = assertSafeIdentifier(resourceId);
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
-  const rawLocal = options.fetchRemote ? null : readOptionalTextFileAdapter(openapi);
+  const rawLocal = options.fetchRemote ? null : readOptionalTextFile(openapi);
   if (!options.fetchRemote && rawLocal === null) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
   const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, rawLocal ?? "");
-  writeTextFileAdapter(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
+  writeTextFile(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
   return {
@@ -54,11 +60,11 @@
 
 async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Promise<VerbResult> {
   const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
-  materializeEmbeddedSdkAdapter(worktreeDir);
+  materializeEmbeddedSdk(worktreeDir);
   if (ctx.endpoint !== undefined) {
     const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
     const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
-    if (dts.length > 0) writeTextFileAdapter(`${worktreeDir}/contracts.d.ts`, dts);
+    if (dts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, dts);
   }
   return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
 }
@@ -66,20 +72,20 @@
 async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
   const { workspaceDir, stateDir } = ctx;
-  if (fileExistsAdapter(ctx.storePath) || fileExistsAdapter(`${workspaceDir}/.capcli-root`)) {
+  if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
   }
-  const instanceId = newTraceIdAdapter();
-  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
-  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
-  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
-  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
-  materializeEmbeddedSdkAdapter(`${stateDir}/public`);
-  if (stateDir !== `${workspaceDir}/.capcli`) materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/worktree`);
+  const instanceId = newTraceId();
+  writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
+  writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
+  writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
+  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+  materializeEmbeddedSdk(`${stateDir}/public`);
+  if (stateDir !== `${workspaceDir}/.capcli`) materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
   const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
-  writeTextFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
+  writeTextFile(`${stateDir}/private/instance.json`, instanceConfigJson);
   if (options.seed) {
-    writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
-    writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
-    writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
+    writeTextFile(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
+    writeTextFile(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
+    writeTextFile(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
   }
   const store = openEngineStore(ctx.storePath);
@@ -115,8 +121,8 @@
 
 function runInitSurfaceRefreshVerb(workspaceDir: string): VerbResult {
   const tsconfig = renderWorktreeTsconfigCore();
-  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
-  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
+  writeTextFile(`${workspaceDir}/tsconfig.json`, tsconfig);
+  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
   return {
     verb: "init",
     stateModified: true,
@@ -152,10 +158,10 @@
 }
 
 function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
-  const safeName = assertSafeIdentifierCore(name);
+  const safeName = assertSafeIdentifier(name);
   const content = renderScaffoldTargetCore(kind, safeName);
   const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
-  writeTextFileAdapter(`${workspaceDir}/${relPath}`, content);
+  writeTextFile(`${workspaceDir}/${relPath}`, content);
   return {
     verb: "init",
     stateModified: true,
```

```diff
--- /dev/null
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -0,0 +1,93 @@
+import { assertEnvMatch, openEngineStore } from "@capcli/engine";
+import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
+import {
+  type ParsedCommand,
+  type SurfaceContext,
+  type VerbCommandOptions,
+  type VerbResult,
+  buildTransportDeps,
+  dispatchControlVerb,
+  handleDaemonControlVerb,
+  invokeCapcliTransportWithFiles,
+  readEnvMap,
+  registerShutdownHook,
+  resolveDaemonBindSocket,
+  resolveSessionId,
+  runUpDaemon,
+} from "@capcli/surface";
+import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
+import { runInitVerb } from "./init.wire";
+import { invokeRpcControlVerb } from "./rpc-client.wire";
+import { stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
+
+export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
+  const store = openEngineStore(ctx.storePath);
+  const env = assertEnvMatch(store, opts.env);
+  const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
+  const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
+  const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
+  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
+  try {
+    const d = await runUpDaemon(
+      store,
+      {
+        env,
+        workspaceDir: ctx.workspaceDir,
+        stateDir: ctx.stateDir,
+        mirrorUri: opts.mirror,
+        webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
+        rpcAddr: opts.rpcAddr,
+        recovery: opts.recovery,
+      },
+      (input, archive, activeStore, peerUid) =>
+        invokeCapcliTransportWithFiles(
+          buildTransportDeps(activeStore ?? store, { ...daemonCtx, peerUid }, {}, false, true, renderText),
+          input,
+          archive,
+        ),
+      (verb, payload, token, activeStore, peerUid) =>
+        handleDaemonControlVerb(verb, payload, token, activeStore, ctx, stopRef.current, peerUid),
+    );
+    stopRef.current = d.stop;
+    const detach = registerShutdownHook(() => d.stop());
+    const ready: VerbResult = {
+      verb: "up",
+      stateModified: false,
+      data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
+      nextCommand: "capcli status",
+    };
+    writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
+    try {
+      await d.waitUntilStopped();
+    } finally {
+      detach();
+    }
+    return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
+  } finally {
+    if (opts.mirror === undefined || opts.recovery) store.close();
+  }
+}
+
+async function routeRemoteLifecycleVerb(
+  ctx: SurfaceContext,
+  parsed: ParsedCommand,
+  opts: VerbCommandOptions,
+  permitToken: string | undefined,
+): Promise<VerbResult | undefined> {
+  if (parsed.verb === "init") return runInitVerb(ctx, opts, parsed.positional);
+  if (parsed.verb === "down") {
+    if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
+    const remote = await invokeRpcControlVerb(ctx.endpoint, "down", { mirror: opts.mirror ?? null }, permitToken);
+    return { verb: "down", stateModified: remote.state_modified, data: { stopped: true }, nextCommand: "capcli up" };
+  }
+  if (parsed.verb === "up" || parsed.verb === "mcp" || parsed.verb === "query" || parsed.verb === "inspect") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `${parsed.verb} routes through daemon/TransportApp`);
+  }
+  return undefined;
+}
+
+export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
+  const session = resolveSessionId(parsed.options.session, ctx.remoteMode ? {} : readEnvMap());
+  const opts = session !== parsed.options.session ? { ...parsed.options, session } : parsed.options;
+  const normalized = opts === parsed.options ? parsed : { ...parsed, options: opts };
+  const permitToken = ctx.permitToken ?? opts.permit;
+  const routed = await routeRemoteLifecycleVerb(ctx, normalized, opts, permitToken);
+  if (routed !== undefined) return routed;
+  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
+  const store = openEngineStore(ctx.storePath);
+  let storeOpen = true;
+  try {
+    const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
+    if (!isRestore) assertEnvMatch(store, opts.env);
+    if (isRestore) {
+      storeOpen = false;
+      store.close();
+    }
+    return await dispatchControlVerb(store, { ...ctx, permitToken }, normalized);
+  } finally {
+    if (storeOpen) store.close();
+  }
+}
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,49 +1,52 @@
 import { detectStoreIsolation, openEngineStore } from "@capcli/engine";
 import { EXIT_CODES, type ExitCode, LIFECYCLE_VERBS, createCapcliError } from "@capcli/protocol";
+import {
+  type SurfaceContext,
+  type VerbResult,
+  assertTokenCage,
+  buildParsedCommandFromTransport,
+  buildTransportDeps,
+  createCapcliTransportApp,
+  mapSurfaceFailure,
+  newTraceId,
+  pickJsonField,
+  readEnvMap,
+  readEnvVar,
+  readHostUid,
+  resolveEffectiveTty,
+  resolveSessionId,
+  resolveStateDir,
+  utf8ByteLen,
+  writeTextFile,
+} from "@capcli/surface";
 import type { TransportApp } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
-import { runUpCommand } from "./daemon.wire";
-import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
-import { mapTransportFailureCore, resolveStateDirCore } from "./dyffr.core";
-import { classifyErrorInstanceCore } from "./dyffr.core";
-import { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
-import { extractCapcliShellArgsCore, rejectBannedFlagsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
-import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
-import { writeTextFileAdapter } from "./fs.adapter";
-import { probeUnixSocketAdapter } from "./rpc.adapter";
-import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc.wire";
+import type { ExtractedShellArgs } from "./cli.types";
+import { extractCapcliShellArgsCore, rejectBannedFlagsCore } from "./flags.core";
+import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
+import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
+import { probeUnixSocketAdapter } from "./rpc-client.adapter";
+import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc-client.wire";
 import {
-  extractErrorInfoAdapter,
-  newTraceIdAdapter,
-  readEnvMapAdapter,
-  readEnvVarAdapter,
-  readHostUidAdapter,
   registerCliEntrypointAdapter,
   serveDyffrCliAdapter,
   serveMcpAdapter,
   serveMcpHttpAdapter,
   stringWidthAdapter,
   writeStderrPayloadAdapter,
   writeStdoutFrameAdapter,
 } from "./stdio.adapter";
-import type { CaughtFailure, ExtractedShellArgs, SurfaceContext } from "./surface.types";
-import { dispatchVerb } from "./verbs.wire";
 
 export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
   return serveMcpAdapter(app, options);
 }
 
+const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
+const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));
+
 async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean): Promise<ExitCode> {
-  const parsed = buildParsedCommandFromTransportCore(shell.verb, {
+  const parsed = buildParsedCommandFromTransport(shell.verb, {
     command: shell.verb,
     args: shell.wireArgs,
     headers: shell.headers,
     traceId: "",
     sync: { format: shell.format },
   });
   if (parsed.options.help) {
     writeStdoutFrameAdapter(JSON.stringify({ verb: parsed.verb, help: true }));
     return EXIT_CODES.OK;
   }
   const result =
     parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options) : await dispatchVerb(ctx, parsed);
-  const picked = parsed.options.pick !== undefined ? { picked: pickJsonFieldCore(result.data, parsed.options.pick) } : result.data;
+  const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
   const jsonText = JSON.stringify(picked);
-  if (parsed.options.out !== undefined) writeTextFileAdapter(parsed.options.out, jsonText);
+  if (parsed.options.out !== undefined) writeTextFile(parsed.options.out, jsonText);
   if (!parsed.options.quiet) {
     const isJson = shell.format === "json";
-    if (isJson && parsed.options.out === undefined) assertTokenCageCore("json", utf8ByteLenCore(jsonText));
+    if (isJson && parsed.options.out === undefined) assertTokenCage("json", utf8ByteLen(jsonText));
     writeStdoutFrameAdapter(
       isJson
         ? jsonText
         : formatControlResultCore({ ...result, data: picked }, effectiveTty && parsed.options.noColor !== true, stringWidthAdapter),
     );
   }
   return EXIT_CODES.OK;
 }
@@ -80,7 +83,10 @@
   const store = openEngineStore(ctx.storePath);
   try {
     return await serveDyffrCliAdapter(
-      createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty)),
+      createCapcliTransportApp(
+        buildTransportDeps(store, { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick }, effectiveHeaders, effectiveTty, false, renderCliText),
+      ),
       {
         argv: shell.passthroughArgv,
         isTty: effectiveTty,
@@ -98,14 +104,14 @@
     if (shell.wireArgs["help"] === true && LIFECYCLE_VERBS.every((v) => v !== shell.verb)) {
       writeStdoutFrameAdapter(JSON.stringify({ verb: shell.verb, help: true }));
       return EXIT_CODES.OK;
     }
-    const env = readEnvMapAdapter();
-    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
-    const sessionId = resolveSessionIdCore(
+    const env = readEnvMap();
+    const permitToken = shell.permitToken ?? readEnvVar("CAPCLI_PERMIT");
+    const sessionId = resolveSessionId(
       shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
       env,
     );
     const effectiveHeaders =
       sessionId !== undefined && shell.headers["x-capcli-session"] === undefined
         ? { ...shell.headers, "x-capcli-session": sessionId }
         : shell.headers;
-    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, "human", env);
+    const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
     return await dispatchNonLifecycleCli(shell, ctx, effectiveHeaders, effectiveTty, permitToken);
   } catch (error) {
-    const info = extractErrorInfoAdapter(error);
-    return handleCliFailure(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode));
+    return handleCliFailure(error);
   }
 }
@@ -126,7 +132,7 @@
   }
   const store = openEngineStore(ctx.storePath);
   try {
-    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false));
+    const app = createCapcliTransportApp(buildTransportDeps(store, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText));
     await (mcpAddr !== undefined ? serveMcpHttpAdapter(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   } finally {
     store.close();
   }
 }
 
-function handleCliFailure(failure: CaughtFailure): ExitCode {
-  const mapped = mapTransportFailureCore(failure, newTraceIdAdapter());
+function handleCliFailure(error: unknown): ExitCode {
+  const mapped = mapSurfaceFailure(error, newTraceId());
   if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
   if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
   return mapped.exitCode;
 }
 
 registerCliEntrypointAdapter((argv, env, isTty) => {
-  const stateDir = resolveStateDirCore(env["CAPCLI_STATE_DIR"], ".");
+  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], ".");
   return runCliMain(argv, {
     workspaceDir: ".",
     stateDir,
     storePath: `${stateDir}/private/capcli.db`,
     isTty,
-    hostUid: readHostUidAdapter(),
+    hostUid: readHostUid(),
   });
 });
```

```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -1,19 +1,5 @@
-export { collectWorktreeArchive, resolveClientPayloadInput, writeBundleExportFiles, writeClientOutputFile } from "./archive.wire";
 export { runCapcliMcpServer, runCliMain } from "./channel.wire";
-export { buildTransportDeps, createCapcliTransportApp } from "./dyffr.wire";
-export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
-export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
-export type {
-  DaemonHandle,
-  DaemonStartOptions,
-  ParsedCommand,
-  RpcServerHandle,
-  SurfaceContext,
-  VerbCommandOptions,
-  VerbResult,
-} from "./surface.types";
-export { runDownDaemon, runUpCommand, runUpDaemon } from "./daemon.wire";
-export { dispatchVerb } from "./verbs.wire";
+export type { ExtractedShellArgs } from "./cli.types";
+export { runInitVerb } from "./init.wire";
+export { dispatchVerb, runUpCommand } from "./lifecycle.wire";
+export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint } from "./rpc-client.wire";
```

#### B. Deleted Files in `packages/cli/src/` (Moved to `@capcli/engine` / `@capcli/surface`)

Remove these 29 files:
* Moved to `@capcli/engine`: `journal-sqlite.adapter.ts`, `sqlite.adapter.ts` *(split into `engine/sqlite-read.adapter.ts` + `surface/sync-db.adapter.ts`)*
* Moved to `@capcli/surface`: `actions.wire.ts`, `archive.core.ts`, `archive.wire.ts`, `caps-projection.core.ts`, `daemon.wire.ts`, `default-views.core.ts`, `dyffr-dispatch.wire.ts`, `dyffr-options.core.ts`, `dyffr-sync.wire.ts`, `dyffr.core.ts`, `dyffr.types.ts`, `dyffr.wire.ts`, `fs.adapter.ts`, `inspect-projection.core.ts`, `permit-data.wire.ts`, `projection.types.ts`, `registry-projection.wire.ts`, `rpc-codec.core.ts`, `rpc.adapter.ts`, `rpc.wire.ts`, `skill.core.ts`, `surface-verify.wire.ts`, `surface.types.ts`, `sync-cache.core.ts`, `sync-cache.wire.ts`, `verbs.wire.ts`, `views.wire.ts`

#### C. Root Config / Gate Wiring (Outside `repomix.md` Dump)

Update these root files to register `@capcli/surface` in topological order (`governance → surface → cli`):
1. `scripts/build-packages.ts`: build `packages/surface` after `packages/governance` and before `packages/cli`.
2. `scripts/gate/types.ts`:
   * Add `surface` package DAG entry allowing `["@capcli/protocol", "@capcli/sdk", "@capcli/engine", "@capcli/governance", "@dyffr/contracts", "@dyffr/codec", "@dyffr/viewsig", "@dyffr/merkle"]`.
   * Update `cli` package DAG entry to allow `@capcli/surface` and remove `@dyffr/{codec,viewsig,merkle}`.
3. `tsconfig.base.json` / `package.json` / `knip.json`: include `packages/surface` workspace/path entry if packages are listed explicitly rather than `packages/*`.
4. `packages/*/test/*.test.ts` (if not covered by wildcard): update direct test imports for `buildTransportDeps`, `createCapcliTransportApp`, `verifySurfaceConformance`, `runUpDaemon`, `runDownDaemon`, `dispatchControlVerb`, `VerbResult`, `SurfaceContext` to `@capcli/surface`.

Run `bun run lint && bun run typecheck && bun run gate && bun test` to verify all checks pass.
