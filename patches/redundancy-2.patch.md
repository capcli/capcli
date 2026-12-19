**Plan: `x = 6` parts**
1. `@capcli/protocol` — canonical shared helpers, single-source flag/path/wire specs, `E_PERMISSION_DENIED` (root fix for thrash-on-typo & false authz remedies)
2. `@capcli/engine` — SQLite row helper & dynamic wildcard SQL, single bundle+registry read, HTTP 200 parse fix, dispatch settlement/IO error fix, dry-run permit reuse
3. `@capcli/governance` — deduplicate archive path check, defer backup snapshot past lease/upcast checks
4. `@capcli/surface` (runtime/RPC/sync/fs) — daemon `stop()` leak/deadlock, hot webhook reload, unhandled `down`, `--watch` leak, socket backpressure, `prefixRange`, eager blob scan, `Buffer` base64/utf8
5. `@capcli/surface` (dispatch/projections/errors/options) — `ViewSigError` exit code, thrash filter, `deriveRemedy`, `preFlight.scopeKey`, silent drops, `CLI_FLAG_SPECS`-driven option parsing
6. `@capcli/cli` — deduplicate `concatBytes`, confine `--out`, honor `result.nextCommand`, fix pre-auth TTY/root-key loading, unify `flags.core.ts`

---

### Part 1/6 — `@capcli/protocol`

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -15,6 +15,7 @@ export type DiagnosticCode =
   | "E_PERMIT_REVOKED"
   | "E_BUDGET_EXHAUSTED"
   | "E_SCOPE_DENIED"
+  | "E_PERMISSION_DENIED"
   | "E_TAINT_REJECTED"
   | "E_CONTRACT_VIOLATION"
   | "E_THRASH_COOLDOWN"
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -6,6 +6,7 @@ import type {
   DiagnosticDomain,
   ExitCode,
+  JcsObject,
   JournalOutcome,
   ParsedSignalTarget,
   SourceSpan,
@@ -78,6 +79,7 @@ export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [Diagnost
   E_PERMIT_REVOKED: ["policy", 1],
   E_BUDGET_EXHAUSTED: ["policy", 1],
   E_SCOPE_DENIED: ["policy", 4],
+  E_PERMISSION_DENIED: ["policy", 1],
   E_TAINT_REJECTED: ["policy", 1],
   E_CONTRACT_VIOLATION: ["policy", 1],
   E_THRASH_COOLDOWN: ["policy", 1],
@@ -208,3 +210,49 @@ export function parseTargetPrefix(target: string): ParsedSignalTarget {
 export function extractPartitionBy(concurrency: string): string | null {
   return /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(concurrency)?.[1] ?? null;
 }
+
+export function getDiagnosticExitCode(code: DiagnosticCode): ExitCode {
+  return DIAGNOSTIC_META[code][1];
+}
+
+export function createNoActiveBundleError(context: string): CapcliDomainError {
+  return createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
+}
+
+export function assertSafeRelativePath(rawPath: string): string {
+  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
+  }
+  const clean = rawPath.replace(/^\.\//, "");
+  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
+  }
+  return clean;
+}
+
+export function stripBearerPrefix(header: string | undefined): string | undefined {
+  return header === undefined ? undefined : header.replace(/^Bearer\s+/, "");
+}
+
+export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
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
+export function extractPartitionKeyFromPayload(concurrency: string, payload: JcsObject): string | undefined {
+  const partCol = extractPartitionBy(concurrency);
+  if (partCol === null) return undefined;
+  const val = payload[partCol];
+  if (typeof val === "string" && val.length > 0) return val;
+  return typeof val === "number" && Number.isFinite(val) ? String(val) : undefined;
+}
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -1,7 +1,12 @@
-import { JOURNAL_OUTCOMES } from "./constants.wire";
-import type { CapcliLifecycleVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
+import { JOURNAL_OUTCOMES, createCapcliError } from "./constants.wire";
+import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
+import type { OutputFormat } from "./system.types";
+import type { JcsValue } from "./wire.types";
 
 export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
+export const OUTPUT_FORMATS: readonly OutputFormat[] = ["compact", "json", "human"];
+export const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
+export const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
 
 export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = ["init", "up", "down"];
@@ -137,3 +142,46 @@ export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
   { verb: "permit", kind: "mutate", description: "permit subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
   { verb: "data", kind: "mutate", description: "data subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
 ];
+
+export function isOutputFormat(value: unknown): value is OutputFormat {
+  return typeof value === "string" && OUTPUT_FORMATS.includes(value as OutputFormat);
+}
+
+export function resolveCommandSpec(verb: string | undefined): CliCommandSpec | undefined {
+  return CLI_COMMAND_SPECS.find((c) => c.verb === verb);
+}
+
+export function findCliFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
+  return (
+    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb)) ??
+    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal")
+  );
+}
+
+export function coerceCliFlagValue(spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined {
+  if (raw === undefined) return undefined;
+  if (spec.kind === "boolean") {
+    if (typeof raw === "boolean") return raw;
+    if (raw === "true" || raw === "false") return raw === "true";
+    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
+  }
+  if (spec.kind === "number") {
+    const parsed = typeof raw === "number" ? raw : typeof raw === "string" && raw.length > 0 ? Number(raw) : Number.NaN;
+    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
+    return parsed;
+  }
+  if (spec.kind === "string_list") {
+    if (Array.isArray(raw)) {
+      if (raw.some((item) => typeof item !== "string")) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
+      }
+      return raw.filter((s) => s.length > 0);
+    }
+    if (typeof raw === "string") return raw.split(",").filter((s) => s.length > 0);
+    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
+  }
+  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
+  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
+  }
+  return raw;
+}
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -26,12 +26,19 @@ export type {
 } from "./cell.types";
 export {
+  ALL_DYFFR_FLAGS,
   BANNED_FLAGS,
   CLI_COMMAND_SPECS,
   CLI_FLAG_SPECS,
   DATA_SUBCOMMANDS,
   LIFECYCLE_VERBS,
+  OUTPUT_FORMATS,
   PERMIT_SUBCOMMANDS,
+  VIEW_SYNC_FLAGS,
+  coerceCliFlagValue,
+  findCliFlagSpec,
+  isOutputFormat,
+  resolveCommandSpec,
 } from "./commands.wire";
 export {
   CapcliDomainError,
@@ -43,12 +50,18 @@ export {
   JOURNAL_OUTCOMES,
   TOKEN_CAGE,
   UnimplementedError,
+  assertSafeRelativePath,
+  concatBytes,
   createCapcliError,
   createDiagnostic,
+  createNoActiveBundleError,
   extractPartitionBy,
+  extractPartitionKeyFromPayload,
+  getDiagnosticExitCode,
   parseCellRef,
   parseSignalTarget,
   parseTargetPrefix,
+  stripBearerPrefix,
 } from "./constants.wire";
```

Say `next` for **Part 2/6 (`@capcli/engine`)**.


### Part 2/6 — `@capcli/engine`

```diff
--- /dev/null
+++ b/packages/engine/src/sqlite-row.core.ts
@@ -0,0 +1,27 @@
+import { createCapcliError } from "@capcli/protocol";
+
+export function asSqlRecord(value: unknown, label = "sqlite"): Record<string, unknown> {
+  if (typeof value !== "object" || value === null || Array.isArray(value)) {
+    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} row object`, "engine");
+  }
+  return value as Record<string, unknown>;
+}
+
+export function reqSqlStr(rec: Record<string, unknown>, key: string, label = "sqlite"): string {
+  const v = rec[key];
+  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
+  return v;
+}
+
+export function optSqlStr(rec: Record<string, unknown>, key: string, label = "sqlite"): string | null {
+  const v = rec[key];
+  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
+  return v;
+}
+
+export function reqSqlNum(rec: Record<string, unknown>, key: string, label = "sqlite"): number {
+  const v = rec[key];
+  if (typeof v !== "number" || !Number.isFinite(v)) {
+    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
+  }
+  return v;
+}
```

```diff
--- a/packages/engine/src/sqlite-read.adapter.ts
+++ b/packages/engine/src/sqlite-read.adapter.ts
@@ -7,65 +7,51 @@ import {
   createCapcliError,
   parseTargetPrefix,
 } from "@capcli/protocol";
+import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
 import type { JournalRow } from "./store.types";
 
-const reqStr = (rec: Record<string, unknown>, k: string): string => {
-  const v = rec[k];
-  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
-  return v;
-};
-
-const optStr = (rec: Record<string, unknown>, k: string): string | null => {
-  const v = rec[k];
-  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
-  return v;
-};
-
-const reqNum = (rec: Record<string, unknown>, k: string): number => {
-  const v = rec[k];
-  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
-  return v;
-};
-
-const asRecord = (value: unknown): Record<string, unknown> => {
-  if (typeof value !== "object" || value === null || Array.isArray(value)) {
-    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite row object", "engine");
-  }
-  return Object.fromEntries(Object.entries(value));
-};
+function pushScopeClause(clauses: string[], params: (string | number)[], scopeKey: string): void {
+  if (scopeKey !== "*") {
+    clauses.push("scope_key = ?");
+    params.push(scopeKey);
+  }
+}
+
+const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");
 
 function decodeJournalRow(value: unknown): JournalRow {
-  const r = asRecord(value);
+  const r = asSqlRecord(value);
   const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
   if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
   return {
-    seq: reqNum(r, "seq"),
-    turn_id: reqStr(r, "turn_id"),
-    signal_id: reqStr(r, "signal_id"),
-    corr_id: reqStr(r, "corr_id"),
-    target: reqStr(r, "target"),
-    cell_type: reqStr(r, "cell_type"),
-    partition_key: reqStr(r, "partition_key"),
-    scope_key: reqStr(r, "scope_key"),
-    permit_id: reqStr(r, "permit_id"),
-    audit_meta_json: optStr(r, "audit_meta_json"),
-    input_json: reqStr(r, "input_json"),
-    pre_state_json: optStr(r, "pre_state_json"),
-    prefetched_json: optStr(r, "prefetched_json"),
-    ctx_ts: reqNum(r, "ctx_ts"),
+    seq: reqSqlNum(r, "seq"),
+    turn_id: reqSqlStr(r, "turn_id"),
+    signal_id: reqSqlStr(r, "signal_id"),
+    corr_id: reqSqlStr(r, "corr_id"),
+    target: reqSqlStr(r, "target"),
+    cell_type: reqSqlStr(r, "cell_type"),
+    partition_key: reqSqlStr(r, "partition_key"),
+    scope_key: reqSqlStr(r, "scope_key"),
+    permit_id: reqSqlStr(r, "permit_id"),
+    audit_meta_json: optSqlStr(r, "audit_meta_json"),
+    input_json: reqSqlStr(r, "input_json"),
+    pre_state_json: optSqlStr(r, "pre_state_json"),
+    prefetched_json: optSqlStr(r, "prefetched_json"),
+    ctx_ts: reqSqlNum(r, "ctx_ts"),
     outcome,
-    duration_ms: reqNum(r, "duration_ms"),
-    attempts: reqNum(r, "attempts"),
-    budget_spent: reqNum(r, "budget_spent"),
-    error_code: optStr(r, "error_code"),
-    state_diff_json: optStr(r, "state_diff_json"),
-    effects_json: reqStr(r, "effects_json"),
-    logs_json: reqStr(r, "logs_json"),
-    ingest_ts: reqNum(r, "ingest_ts"),
+    duration_ms: reqSqlNum(r, "duration_ms"),
+    attempts: reqSqlNum(r, "attempts"),
+    budget_spent: reqSqlNum(r, "budget_spent"),
+    error_code: optSqlStr(r, "error_code"),
+    state_diff_json: optSqlStr(r, "state_diff_json"),
+    effects_json: reqSqlStr(r, "effects_json"),
+    logs_json: reqSqlStr(r, "logs_json"),
+    ingest_ts: reqSqlNum(r, "ingest_ts"),
   };
 }
 
@@ -78,24 +64,29 @@ function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
   }
 }
 
-function queryJournalRows(dbPath: string, whereSql: string, tailSql: string, params: readonly (string | number)[]): readonly JournalRow[] {
+function queryJournalRows(
+  dbPath: string,
+  clauses: readonly string[],
+  tailSql: string,
+  params: readonly (string | number)[],
+): readonly JournalRow[] {
   return withReadonlyCapcliDb(dbPath, (db) =>
     db
-      .query(`SELECT * FROM journal WHERE ${whereSql} ${tailSql}`)
+      .query(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`)
       .all(...params)
       .map(decodeJournalRow),
   );
 }
 
 export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
-  return queryJournalRows(store.dbPath, "cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)", "ORDER BY seq ASC", [
-    cellType,
-    scopeKey,
-    scopeKey,
-  ]);
+  const clauses = ["cell_type = ?", "outcome = 'committed'"];
+  const params: (string | number)[] = [cellType];
+  pushScopeClause(clauses, params, scopeKey);
+  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
-  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
-  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
+  const clauses: string[] = [];
+  const params: (string | number)[] = [];
+  pushScopeClause(clauses, params, filter.scopeKey);
   const optionalClauses: readonly [string, string | number | undefined][] = [
     ["cell_type = ?", filter.cellType],
     ["permit_id = ?", filter.permitId],
@@ -109,11 +100,14 @@ export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: Journa
       params.push(value);
     }
   params.push(filter.limit);
-  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
+  return queryJournalRows(store.dbPath, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
 }
 
 export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
-  return queryJournalRows(store.dbPath, "turn_id = ? AND (? = '*' OR scope_key = ?)", "LIMIT 1", [turnId, scopeKey, scopeKey])[0] ?? null;
+  const clauses = ["turn_id = ?"];
+  const params: (string | number)[] = [turnId];
+  pushScopeClause(clauses, params, scopeKey);
+  return queryJournalRows(store.dbPath, clauses, "LIMIT 1", params)[0] ?? null;
 }
 
 export function readJournalByCorrScopedAdapter(
@@ -122,35 +116,42 @@ export function readJournalByCorrScopedAdapter(
   scopeKey: string,
   sessionId?: string,
 ): readonly JournalRow[] {
-  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
-  const params: string[] = [corrId, scopeKey, scopeKey];
+  const clauses = ["corr_id = ?"];
+  const params: (string | number)[] = [corrId];
+  pushScopeClause(clauses, params, scopeKey);
   if (sessionId !== undefined) {
     clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
     params.push(sessionId);
   }
-  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY seq ASC", params);
+  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
-  return queryJournalRows(
-    store.dbPath,
-    "json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?)",
-    "ORDER BY seq ASC",
-    [sessionId, scopeKey, scopeKey],
-  );
+  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
+  const params: (string | number)[] = [sessionId];
+  pushScopeClause(clauses, params, scopeKey);
+  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
-  return queryJournalRows(store.dbPath, "(? = '*' OR scope_key = ?)", "ORDER BY seq DESC LIMIT 1", [scopeKey, scopeKey])[0] ?? null;
+  const clauses: string[] = [];
+  const params: (string | number)[] = [];
+  pushScopeClause(clauses, params, scopeKey);
+  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
 }
 
 export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
   return withReadonlyCapcliDb(store.dbPath, (db) => {
+    const cellClauses = ["deleted_at IS NULL"];
+    const cellParams: (string | number)[] = [];
+    pushScopeClause(cellClauses, cellParams, scopeKey);
+    const dlqClauses = ["status = 'dlq'"];
+    const dlqParams: (string | number)[] = [];
+    pushScopeClause(dlqClauses, dlqParams, scopeKey);
     const cellRows = db
-      .query(
-        "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
-      )
-      .all(scopeKey, scopeKey);
+      .query(`SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellClauses)} GROUP BY cell_type, status`)
+      .all(...cellParams);
     const dlqRows = db
-      .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
-      .all(scopeKey, scopeKey);
+      .query(`SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqClauses)} GROUP BY target`)
+      .all(...dlqParams);
     const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
     const getAcc = (cellType: string) => {
       let acc = map.get(cellType);
@@ -161,17 +162,17 @@ export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: str
       return acc;
     };
     for (const r of cellRows) {
-      const rec = asRecord(r);
-      const acc = getAcc(reqStr(rec, "cell_type"));
-      const status = reqStr(rec, "status");
-      const cnt = reqNum(rec, "cnt");
+      const rec = asSqlRecord(r);
+      const acc = getAcc(reqSqlStr(rec, "cell_type"));
+      const status = reqSqlStr(rec, "status");
+      const cnt = reqSqlNum(rec, "cnt");
       acc.rows += cnt;
       acc.statuses[status] = (acc.statuses[status] ?? 0) + cnt;
       if (status === "quarantined") acc.quarantined += cnt;
     }
     for (const d of dlqRows) {
-      const rec = asRecord(d);
-      const cellType = parseTargetPrefix(reqStr(rec, "target")).cellId;
-      if (cellType.length > 0) getAcc(cellType).dlq += reqNum(rec, "cnt");
+      const rec = asSqlRecord(d);
+      const cellType = parseTargetPrefix(reqSqlStr(rec, "target")).cellId;
+      if (cellType.length > 0) getAcc(cellType).dlq += reqSqlNum(rec, "cnt");
     }
     return [...map.entries()].map(([cell_type, v]) => ({
       cell_type,
@@ -188,16 +189,22 @@ export function readResourceAmbiguousCountAdapter(
   resourceId: string | null,
   scopeKey: string,
 ): Readonly<Record<string, number>> {
+  const clauses = ["status = 'ambiguous'"];
+  const params: (string | number)[] = [];
+  if (resourceId !== null) {
+    clauses.push("resource_id = ?");
+    params.push(resourceId);
+  }
+  pushScopeClause(clauses, params, scopeKey);
   return withReadonlyCapcliDb(store.dbPath, (db) =>
     Object.fromEntries(
       db
-        .query(
-          "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
-        )
-        .all(resourceId, resourceId, scopeKey, scopeKey)
+        .query(`SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`)
+        .all(...params)
         .map((r) => {
-          const rec = asRecord(r);
-          return [reqStr(rec, "resource_id"), reqNum(rec, "cnt")] as const;
+          const rec = asSqlRecord(r);
+          return [reqSqlStr(rec, "resource_id"), reqSqlNum(rec, "cnt")] as const;
         }),
     ),
   );
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -47,12 +47,12 @@ export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthC
   throw new UnimplementedError("permit.assertActive");
 }
 
-export function assertWebhookPermitActiveCore(row: PermitRow | null, nowMs: number): PermitRow {
-  if (row === null) throw createCapcliError("E_PERMIT_INVALID", "missing webhook permit", "caller");
-  if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "webhook permit revoked", "caller");
-  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError("E_PERMIT_INVALID", "webhook permit expired", "caller");
+export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
+  if (row === null) throw createCapcliError("E_PERMIT_INVALID", `missing ${label}`, "caller");
+  if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", `${label} revoked`, "caller");
+  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError("E_PERMIT_INVALID", `${label} expired`, "caller");
   if (row.paused_until !== null && row.paused_until > nowMs)
-    throw createCapcliError("E_THRASH_COOLDOWN", "webhook permit paused", "caller");
-  if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "webhook permit budget exhausted", "caller");
+    throw createCapcliError("E_THRASH_COOLDOWN", `${label} paused`, "caller");
+  if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `${label} budget exhausted`, "caller");
   return row;
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -10,7 +10,7 @@ import {
 import { admitSignal } from "./admission.wire";
 import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
-import { assertWebhookPermitActiveCore, validateWebhookScopeCore } from "./permit.core";
+import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core";
 import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
 import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
 import { deriveStateDirFromDbPathCore } from "./store.core";
@@ -42,7 +42,7 @@ export function handleWebhookIngress(
   if (resource.webhook === undefined) return { httpStatus: 400 };
   if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
   try {
-    const permit = assertWebhookPermitActiveCore(readWebhookPermitAdapter(store, resource.id), input.nowMs);
+    const permit = assertPermitRowActiveCore(readWebhookPermitAdapter(store, resource.id), "webhook permit", input.nowMs);
     const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
     assertWebhookSignatureCore(
```

```diff
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -39,7 +39,7 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
   }
   narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
   if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
+    throw createCapcliError("E_PERMISSION_DENIED", `missing right for target ${adm.resolvedTarget}`, "caller");
   }
   const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
   if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
```

```diff
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -1,4 +1,5 @@
 import {
+  CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type DiagnosticCode,
   type EngineStoreHandle,
@@ -22,7 +23,7 @@ import {
 import { executeTurnPrefetches, resolveFenceViewSha, validateTurnOutputEffects } from "./dispatch.wire";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { validateSchemaNodeCore } from "./json-schema.core";
-import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
+import { assertPermitRowActiveCore, canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
 import { readAdmissionRowsAdapter, readTurnRowsAdapter } from "./sqlite-ops.adapter";
 import { deriveStateDirFromDbPathCore } from "./store.core";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
@@ -43,20 +44,15 @@ function simulateIoDryRun(
   if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
   if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) wouldDeny.push("E_SCOPE_DENIED");
   if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
-  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_CONTRACT_VIOLATION");
-  if (validateSchemaNodeCore(opSpec.req, input.payload).length > 0 && !wouldDeny.includes("E_CONTRACT_VIOLATION")) {
-    wouldDeny.push("E_CONTRACT_VIOLATION");
-  }
-  if (
-    rawAdm.permit === null ||
-    rawAdm.permit.revoked_at !== null ||
-    (rawAdm.permit.expires_at !== null && rawAdm.permit.expires_at <= now)
-  ) {
-    wouldDeny.push(rawAdm.permit !== null && rawAdm.permit.revoked_at !== null ? "E_PERMIT_REVOKED" : "E_PERMIT_INVALID");
-  } else if (rawAdm.permit.paused_until !== null && rawAdm.permit.paused_until > now) {
-    wouldDeny.push("E_THRASH_COOLDOWN");
-  } else if (rawAdm.permit.turn_budget <= 0) {
-    wouldDeny.push("E_BUDGET_EXHAUSTED");
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_PERMISSION_DENIED");
+  if (validateSchemaNodeCore(opSpec.req, input.payload).length > 0) wouldDeny.push("E_CONTRACT_VIOLATION");
+  try {
+    assertPermitRowActiveCore(rawAdm.permit, "permit", now);
+  } catch (err) {
+    if (err instanceof CapcliDomainError) wouldDeny.push(err.diagnostic.code);
+    else throw err;
   }
   return {
     pre_state: null,
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -165,3 +165,9 @@ export function evaluateDryRunWouldDenyCore(
 ): readonly DiagnosticCode[] {
   throw new UnimplementedError("dispatch.evaluateDryRunWouldDeny");
 }
+
+export function assertAllSettledCore(settled: readonly PromiseSettledResult<unknown>[], label: string): void {
+  const reasons = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
+  if (reasons.length === 1) throw reasons[0];
+  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
+}
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -19,6 +19,7 @@ import {
 import { canonicalizeEnvelope, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import {
   assertAdmissionTurnCeilingCore,
+  assertAllSettledCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
@@ -211,14 +212,13 @@ export async function runDispatchTick(
         : acc,
     { claimed: claimed.length, committed: 0, failed: 0 },
   );
-  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
   if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
     const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
     const refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow);
-    if (rejected !== undefined) throw rejected.reason;
+    assertAllSettledCore(settled, "dispatch turn");
     return { ...summary, mirror: refreshed };
   }
-  if (rejected !== undefined) throw rejected.reason;
+  assertAllSettledCore(settled, "dispatch turn");
   return summary;
 }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -14,7 +14,7 @@ import {
   createCapcliError,
 } from "@capcli/protocol";
 import { assertStrictJcs, parseJcs } from "@capcli/sdk";
-import { computeWorkerBatchSizeCore } from "./dispatch.core";
+import { assertAllSettledCore, computeWorkerBatchSizeCore } from "./dispatch.core";
 import type { IoOutboxQuotaRecord } from "./driver.types";
 import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
 import { executeHardenedFetchAdapter } from "./http.adapter";
@@ -122,17 +122,15 @@ async function executeIoRealCall(
   let parsedBody: ReturnType<typeof parseJcs> | undefined;
   try {
     parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
-  } catch (err) {
-    const fault = classifyIoTransportFaultCore(
-      opSpec.delivery,
-      row.attempts,
-      DEFAULT_SYSTEM_LIMITS.max_attempts,
-      nowMs,
-      outboxId,
-      err instanceof Error ? err.message : String(err),
-    );
-    markIoOutboxResultAdapter(store, outboxId, fault);
-    return { result: fault, mirror: nextLease };
+  } catch {
+    const badBody: IoExecutionResult = {
+      status: "failed",
+      http_status: response.status,
+      error_code: "E_CONTRACT_VIOLATION",
+      reply_payload: normalizeIoReplyCore(false, undefined, "E_CONTRACT_VIOLATION", response.status, outboxId),
+    };
+    markIoOutboxResultAdapter(store, outboxId, badBody);
+    return { result: badBody, mirror: nextLease };
   }
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
@@ -201,12 +199,13 @@ export async function runIoOutboxTick(
   const config = readInstanceConfig(store);
   const ids = claimPendingIoOutboxIdsAdapter(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
   if (mirror === undefined) {
-    await Promise.all(
-      ids.map((id) => {
+    const settled = await Promise.allSettled(
+      ids.map(async (id) => {
         const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode);
         return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
       }),
     );
+    assertAllSettledCore(settled, "io outbox");
     return { processed: ids.length };
   }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -101,6 +101,15 @@ export function readActiveBundle(store: EngineStoreHandle): { readonly meta: Run
   return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundleAdapter(store, meta.active_bundle_sha) : null };
 }
 
+export function readActiveState(store: EngineStoreHandle): {
+  readonly meta: RuntimeMetaRow;
+  readonly bundle: BundleRow | null;
+  readonly registry: RegistryJson | null;
+} {
+  const { meta, bundle } = readActiveBundle(store);
+  return { meta, bundle, registry: bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null };
+}
+
 export function readInstanceConfig(store: EngineStoreHandle): InstanceConfig {
   return parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -63,6 +63,7 @@ export type {
   PermitRow,
   SignalRow,
 } from "./store.types";
+export { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
 export {
   assertEnvMatch,
   commitCutoverAtomic,
@@ -74,6 +75,7 @@ export {
   openEngineStore,
   readActiveBundle,
   readActiveRegistry,
+  readActiveState,
   readAppliedBundle,
   readAttentionSnapshot,
   readCellSummaries,
```

Say `next` for **Part 3/6 (`@capcli/governance`)**.



### Part 3/6 — `@capcli/governance`

```diff
--- a/packages/governance/src/contracts.core.ts
+++ b/packages/governance/src/contracts.core.ts
@@ -8,22 +8,11 @@ import {
   type StagedBundleArtifact,
   UnimplementedError,
   type VaultRef,
-  createCapcliError,
+  assertSafeRelativePath,
 } from "@capcli/protocol";
 
 export function normalizeArchivePathsCore(archive: SourceArchive): SourceArchive {
-  const entries = archive.entries.map((entry) => {
-    if (entry.path.includes("\0") || entry.path.includes("\\") || entry.path.startsWith("/")) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe archive path ${entry.path}`, "caller");
-    }
-    const clean = entry.path.replace(/^\.\//, "");
-    const segments = clean.split("/");
-    if (clean.length === 0 || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid archive path ${entry.path}`, "caller");
-    }
-    return { path: clean, bytes: entry.bytes };
-  });
+  const entries = archive.entries.map((entry) => ({ path: assertSafeRelativePath(entry.path), bytes: entry.bytes }));
   return { entries: [...entries].sort((a, b) => a.path.localeCompare(b.path)), sliceCell: archive.sliceCell };
 }
```

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -113,12 +113,13 @@ export async function applyBundleCutover(
     return stagePendingApply(store, bundle, env, options, changeClass, riskCard, limits.max_pending_applies, limits.timeout_ms);
   }
   if (bundle.vault_refs.length > 0) resolveVaultSecrets(bundle.vault_refs, options.stateDir);
-  const snap = createBackupSnapshot(store, options.snapshotDir);
+  let snapshotId: string | undefined;
   setCutoverFenceAdapter(store, true);
   try {
     if (readLeasedTurnCountAdapter(store) > 0) {
       throw createCapcliError("E_QUEUE_FULL", "leased turns active during cutover; retry cutover", "engine");
     }
     const { cellUpgrades, signalUpgrades } = await collectPendingUpcasts(store, bundle.bundle_dir, bundle.registry, limits.timeout_ms);
+    snapshotId = createBackupSnapshot(store, options.snapshotDir).snapshotId;
     commitCutoverAtomic(store, {
       bundle: {
         bundle_sha256: bundle.bundle_sha256,
@@ -140,7 +141,7 @@ export async function applyBundleCutover(
   promotePublicSdkContractsAdapter(options.bundlesDir, bundle.contracts_dts);
   if (options.worktreeDir !== undefined) writeContractsDtsAdapter(`${options.worktreeDir}/contracts.d.ts`, bundle.contracts_dts);
   if (options.approvePendingId !== undefined) updatePendingApplyStatusAdapter(store, options.approvePendingId, "approved");
-  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snap.snapshotId);
+  return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, "applied", riskCard, options.approvePendingId, snapshotId);
 }
```

Say `next` for **Part 4/6 (`@capcli/surface` — runtime, RPC, sync DB, fs adapters)**.


### Part 4/6 — `@capcli/surface` (runtime, RPC, sync DB, fs adapters)

```diff
--- a/packages/surface/src/runtime.adapter.ts
+++ b/packages/surface/src/runtime.adapter.ts
@@ -76,6 +76,12 @@ export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () =
   };
 }
 
-export function scheduleAfterReplyAdapter(fn: () => void): void {
-  setImmediate(fn);
+export function scheduleAfterReplyAdapter(fn: () => Promise<void> | void): void {
+  setImmediate(() => {
+    Promise.resolve()
+      .then(fn)
+      .catch((err: unknown) => {
+        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
+      });
+  });
 }
```

```diff
--- a/packages/surface/src/daemon.wire.ts
+++ b/packages/surface/src/daemon.wire.ts
@@ -29,8 +29,10 @@ import {
   type ResourceSpec,
   type SchemaNode,
   type SourceArchive,
+  type WebhookServerHandle,
   createCapcliError,
   parseSignalTarget,
+  stripBearerPrefix,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
@@ -43,12 +45,14 @@ import { renderSkillMdCore } from "./skill.core";
 import { resolveWorkspaceMirror } from "./surface-policy.wire";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbResult } from "./surface.types";
 
+type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
+
 function loadDaemonRuntime(
   store: EngineStoreHandle,
   stateDir: string,
 ): {
   readonly activeBundleSha: string | null;
   readonly journalArchiveDir: string | null;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
-  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
+  readonly webhooks: readonly WebhookEntry[];
 } {
@@ -112,6 +116,7 @@ function startDaemonLoop(
   initialBundleSha: string | null,
   initialResources: Readonly<Record<string, ResourceSpec>>,
   mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
+  onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>,
   onFatal: () => void,
 ): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
   let lastHeartbeat = nowMsCliAdapter();
@@ -129,6 +134,7 @@ function startDaemonLoop(
           const reloaded = loadDaemonRuntime(activeStore, opts.stateDir);
           rt.bundleSha = reloaded.activeBundleSha;
           rt.resources = reloaded.resources;
+          await onReloadWebhooks(reloaded.webhooks);
         }
         const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
         const disp = await runDispatchTick(activeStore, bundleDir, now, undefined, activeMirror());
@@ -197,7 +203,7 @@ export async function runUpDaemon(
           return out;
         };
   let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
-  let webhook: Awaited<ReturnType<typeof startWebhookServer>> | undefined;
+  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
   let loop: ReturnType<typeof startDaemonLoop> | undefined;
   const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
   const activeMirror = () =>
@@ -209,7 +215,12 @@ export async function runUpDaemon(
         ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
         : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
     const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
-    webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+    const startHooks = (entries: readonly WebhookEntry[]) =>
+      startWebhookServer(activeStore, opts.webhookAddr, entries, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+    webhookRef.current = await startHooks(webhooks);
+    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
+      await webhookRef.current?.stop();
+      webhookRef.current = await startHooks(entries);
+    };
     if (!opts.recovery) reclaimExpiredLeases(activeStore);
     const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
     if (!opts.recovery) await runDispatchTick(activeStore, initialBundleDir, undefined, undefined, activeMirror());
@@ -225,11 +236,12 @@ export async function runUpDaemon(
       activeBundleSha,
       resources,
       mirrorState,
+      reloadWebhooks,
       () => void stopFnRef.current?.(),
     );
   } catch (err) {
     loop?.stop();
-    await webhook?.stop();
+    await webhookRef.current?.stop();
     await rpc?.stop();
     if (activeStore !== store) activeStore.close();
     throw err;
@@ -243,20 +255,26 @@ export async function runUpDaemon(
     mirrorState.failure?.kind === "capcli" &&
     (mirrorState.failure.diagnostic.code === "E_MIRROR_FENCED" || mirrorState.failure.diagnostic.code === "E_MIRROR_IO");
   const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
-    webhookAddr: webhook.addr,
+    webhookAddr: webhookRef.current.addr,
     stop: async () => {
       if (stopped) return;
       stopped = true;
       loop.stop();
-      await loop.waitActive();
+      let tickErr: unknown;
       try {
+        try {
+          await loop.waitActive();
+        } catch (err) {
+          tickErr = err;
+        }
         if (mirrorUri !== undefined && mirrorState.lease !== undefined && !mirrorFault())
           await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
       } finally {
         await rpc.stop();
-        await webhook.stop();
+        await webhookRef.current?.stop();
         if (activeStore !== store) activeStore.close();
         resolveStopped?.();
       }
       if (mirrorState.failure !== undefined) {
         const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
         throw createCapcliError(
           mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM",
           msg,
           "engine",
         );
       }
+      if (tickErr !== undefined) throw tickErr;
     },
     waitUntilStopped: () => stoppedPromise,
   };
@@ -280,7 +298,7 @@ export async function handleDaemonControlVerb(
   stopFn: (() => Promise<void>) | undefined,
   peerUid?: number,
 ): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
-  const auth = authenticatePermit(activeStore, { bearerToken: token?.replace(/^Bearer\s+/, ""), peerUid, hostUid: ctx.hostUid });
+  const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), peerUid, hostUid: ctx.hostUid });
   if (verb === "blob_put")
     return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
   if (verb === "worktree_sync") {
@@ -293,7 +311,7 @@ export async function handleDaemonControlVerb(
   }
   if (verb === "down") {
     if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
-    if (stopFn !== undefined) scheduleAfterReplyAdapter(() => void stopFn());
+    if (stopFn !== undefined) scheduleAfterReplyAdapter(stopFn);
     return { state_modified: false, data: { stopped: true } };
   }
   throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
```

```diff
--- a/packages/surface/src/views.wire.ts
+++ b/packages/surface/src/views.wire.ts
@@ -11,7 +11,6 @@ import {
 import { listPendingApplies } from "@capcli/governance";
 import {
   type AuthenticatedPermit,
   type EngineStoreHandle,
-  FROZEN_LIMITS,
   type JcsObject,
   type RegistryViewEntry,
   type ViewEnvelope,
@@ -26,6 +25,8 @@ import { assertTokenCageCore, utf8ByteLenCore } from "./surface-policy.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { assertSafeIdentifierCore } from "./sync-cache.core";
 
+const WATCH_INTERVAL_MS = 1_000;
+
 export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
   if (ctx.preAuth !== undefined) return ctx.preAuth;
   return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
@@ -110,12 +111,15 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
       async () => {
         ctx.onWatchTick?.({ ...buildResult(), data: buildView() });
       },
-      FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
+      WATCH_INTERVAL_MS,
       (err, message) => failWatch(err ?? createCapcliError("E_IO_UPSTREAM", message)),
     );
-    await stopped;
-    stopTimer();
-    stopHook();
+    try {
+      await stopped;
+    } finally {
+      stopTimer();
+      stopHook();
+    }
   }
   return buildResult();
 }
```

```diff
--- a/packages/surface/src/rpc-server.adapter.ts
+++ b/packages/surface/src/rpc-server.adapter.ts
@@ -1,6 +1,29 @@
 import { chmodSync, unlinkSync } from "node:fs";
-import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, UnimplementedError, concatBytes, createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
 
+interface SocketState {
+  buffer: Uint8Array;
+  pendingWrite: Uint8Array;
+  chain: Promise<void>;
+  closed: boolean;
+  readonly decoder: TextDecoder;
+}
+
+const encoder = new TextEncoder();
+
+function flushPendingWrite(socket: { readonly write: (data: Uint8Array) => number }, state: SocketState): void {
+  if (state.pendingWrite.byteLength === 0) return;
+  const written = socket.write(state.pendingWrite);
+  state.pendingWrite = written >= state.pendingWrite.byteLength ? new Uint8Array() : state.pendingWrite.subarray(written);
+}
+
+function writeFramed(socket: { readonly write: (data: Uint8Array) => number }, state: SocketState, text: string): void {
+  const bytes = encoder.encode(text);
+  state.pendingWrite = state.pendingWrite.byteLength === 0 ? bytes : concatBytes([state.pendingWrite, bytes]);
+  flushPendingWrite(socket, state);
+}
+
 export function startRpcHttpServerAdapter(
@@ -26,18 +49,8 @@ async function assertSocketUnbound(rawPath: string): Promise<void> {
   }
 }
 
-function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
-  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
-  const out = new Uint8Array(total);
-  let offset = 0;
-  for (const c of chunks) {
-    out.set(c, offset);
-    offset += c.byteLength;
-  }
-  return out;
-}
-
 function drainSocketLines(
-  socket: { readonly write: (data: string) => number },
-  state: { closed: boolean },
+  socket: { readonly write: (data: Uint8Array) => number },
+  state: SocketState,
   decoder: TextDecoder,
   buffer: Uint8Array,
   initialChain: Promise<void>,
@@ -57,7 +70,7 @@ function drainSocketLines(
         } catch (err) {
           reply = formatLineError(err instanceof Error ? err.message : String(err));
         }
-        if (!state.closed) socket.write(`${reply}\n`);
+        if (!state.closed) writeFramed(socket, state, `${reply}\n`);
       }),
     );
     nl = rem.indexOf(0x0a);
@@ -72,18 +85,20 @@ export async function startRpcSocketServerAdapter(
 ): Promise<RpcServerHandle> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
   await assertSocketUnbound(rawPath);
-  const stateMap = new WeakMap<object, { buffer: Uint8Array; chain: Promise<void>; closed: boolean; readonly decoder: TextDecoder }>();
+  const stateMap = new WeakMap<object, SocketState>();
   const listener = Bun.listen({
     unix: rawPath,
     socket: {
       open(sock) {
-        stateMap.set(sock, { buffer: new Uint8Array(), chain: Promise.resolve(), closed: false, decoder: new TextDecoder() });
+        stateMap.set(sock, { buffer: new Uint8Array(), pendingWrite: new Uint8Array(), chain: Promise.resolve(), closed: false, decoder: new TextDecoder() });
       },
       data(sock, chunk) {
         const st = stateMap.get(sock);
         if (st === undefined) return;
         if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
-          sock.terminate();
+          st.closed = true;
+          writeFramed(sock, st, `${formatLineError("rpc request exceeds 16MB")}\n`);
+          sock.end();
           return;
         }
         const peerUid = readUnixPeerUidAdapter(sock);
@@ -98,6 +113,10 @@ export async function startRpcSocketServerAdapter(
         st.buffer = drained.buffer;
         st.chain = drained.chain;
       },
+      drain(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) flushPendingWrite(sock, st);
+      },
       error(sock) {
         const st = stateMap.get(sock);
         if (st !== undefined) st.closed = true;
```

```diff
--- a/packages/surface/src/dyffr.types.ts
+++ b/packages/surface/src/dyffr.types.ts
@@ -12,8 +12,8 @@ export interface RawSyncDbHandle {
     readonly cas: string;
     readonly readEpoch: number;
     readonly bundleSha: string;
-    readonly entitiesJson: string;
   }[];
+  readonly readEntitiesJson: (scope: string, stateDigest: string) => string | null;
   readonly putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) => void;
   readonly findScopeMetaCandidates: (scopeOrPrefix: string) => readonly { readonly scope: string; readonly metaJson: string }[];
   readonly putScopeMeta: (scope: string, metaJson: string) => void;
```

```diff
--- a/packages/surface/src/sync-db.adapter.ts
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -1,62 +1,43 @@
 import { Database } from "bun:sqlite";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
-import { createCapcliError } from "@capcli/protocol";
+import { asSqlRecord, reqSqlNum, reqSqlStr } from "@capcli/engine";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
 
-const reqStr = (rec: Record<string, unknown>, k: string): string => {
-  const v = rec[k];
-  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
-  return v;
-};
-
-const reqNum = (rec: Record<string, unknown>, k: string): number => {
-  const v = rec[k];
-  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
-  return v;
-};
-
-const asRecord = (value: unknown): Record<string, unknown> => {
-  if (typeof value !== "object" || value === null || Array.isArray(value)) {
-    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sync_db row", "engine");
-  }
-  return Object.fromEntries(Object.entries(value));
-};
-
-const prefixRange = (prefix: string): readonly [string, string] => [
-  prefix,
-  `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`,
-];
-
 function readBaselineCandidates(
   db: Database,
   scopeOrPrefix: string,
   stateOrPrefix: string,
 ): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
   if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
-  const [sMin, sMax] = prefixRange(scopeOrPrefix);
-  const [dMin, dMax] = prefixRange(stateOrPrefix);
   return db
     .query(
-      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
+      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE instr(scope, ?) = 1 AND instr(state_digest, ?) = 1",
     )
-    .all(sMin, sMax, dMin, dMax)
+    .all(scopeOrPrefix, stateOrPrefix)
     .map((row) => {
-      const r = asRecord(row);
+      const r = asSqlRecord(row, "sync_db");
       return {
-        scope: reqStr(r, "scope"),
-        stateDigest: reqStr(r, "state_digest"),
-        cas: reqStr(r, "cas"),
-        readEpoch: reqNum(r, "read_epoch"),
-        bundleSha: reqStr(r, "bundle_sha"),
-        entitiesJson: reqStr(r, "entities_json"),
+        scope: reqSqlStr(r, "scope", "sync_db"),
+        stateDigest: reqSqlStr(r, "state_digest", "sync_db"),
+        cas: reqSqlStr(r, "cas", "sync_db"),
+        readEpoch: reqSqlNum(r, "read_epoch", "sync_db"),
+        bundleSha: reqSqlStr(r, "bundle_sha", "sync_db"),
       };
     });
 }
 
+function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
+  const row = db.query("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?").get(scope, stateDigest);
+  return row === null ? null : reqSqlStr(asSqlRecord(row, "sync_db"), "entities_json", "sync_db");
+}
+
 function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
   if (scopeOrPrefix.length === 0) return [];
-  const [sMin, sMax] = prefixRange(scopeOrPrefix);
   return db
-    .query("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
-    .all(sMin, sMax)
+    .query("SELECT scope, meta_json FROM scope_meta WHERE instr(scope, ?) = 1")
+    .all(scopeOrPrefix)
     .map((row) => {
-      const r = asRecord(row);
-      return { scope: reqStr(r, "scope"), metaJson: reqStr(r, "meta_json") };
+      const r = asSqlRecord(row, "sync_db");
+      return { scope: reqSqlStr(r, "scope", "sync_db"), metaJson: reqSqlStr(r, "meta_json", "sync_db") };
     });
 }
@@ -84,6 +65,7 @@ export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncD
   db.exec(ddl);
   return {
     findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
+    readEntitiesJson: (scope: string, stateDigest: string) => readBaselineEntities(db, scope, stateDigest),
     putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
       writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
     findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
```

```diff
--- a/packages/surface/src/sync-cache.core.ts
+++ b/packages/surface/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryJson, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
+import { type RegistryJson, type RegistryViewEntry, createCapcliError, createNoActiveBundleError } from "@capcli/protocol";
 import {
   type AuthzIdentity,
   type EntityPolicyConfig,
@@ -28,9 +28,7 @@ export function assertSafeIdentifierCore(id: string): string {
 }
 
 export function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
-  if (registry === null) {
-    throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
-  }
+  if (registry === null) throw createNoActiveBundleError(`view ${viewId}`);
   const entry = registry.views[viewId];
   if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
   return entry;
@@ -61,11 +59,20 @@ function partitionColumns(entry: RegistryViewEntry): {
   const knownPaths: string[] = [];
   for (const col of entry.columns) {
     knownPaths.push(col.name);
-    const fieldClass = col.field_class;
-    if (fieldClass === "identity") identity.push(col.name);
-    if (fieldClass === "volatile") volatile.push(col.name);
-    if (fieldClass === "secret") secret.push(col.name);
-    if (fieldClass === "noise") noise.push(col.name);
+    switch (col.field_class) {
+      case "identity":
+        identity.push(col.name);
+        break;
+      case "volatile":
+        volatile.push(col.name);
+        break;
+      case "secret":
+        secret.push(col.name);
+        break;
+      case "noise":
+        noise.push(col.name);
+        break;
+    }
   }
   return { identity, volatile, secret, noise, knownPaths };
 }
@@ -134,11 +141,10 @@ export function resolveBaselinePrefixHitCore(
     readonly cas: string;
     readonly readEpoch: number;
     readonly bundleSha: string;
-    readonly entitiesJson: string;
   }[],
   scopeOrPrefix: string,
   stateOrPrefix: string,
-): { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null {
+): CachedBaselineRecord | null {
   const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scopeOrPrefix);
   if (scopeHit === "miss") return null;
   if (scopeHit === "ambiguous") throw createCapcliError("E_CONTRACT_VIOLATION", `ambiguous baseline scope prefix ${scopeOrPrefix}`);
@@ -152,15 +158,12 @@ export function resolveBaselinePrefixHitCore(
   const row = scopedRows.find((r) => r.stateDigest === stateHit);
   if (row === undefined) return null;
   return {
-    record: {
-      scope: row.scope,
-      stateDigest: row.stateDigest,
-      cas: row.cas,
-      entities: [],
-      readEpoch: row.readEpoch,
-      bundleSha: row.bundleSha,
-    },
-    entitiesJson: row.entitiesJson,
+    scope: row.scope,
+    stateDigest: row.stateDigest,
+    cas: row.cas,
+    entities: [],
+    readEpoch: row.readEpoch,
+    bundleSha: row.bundleSha,
   };
 }
```

```diff
--- a/packages/surface/src/sync-cache.wire.ts
+++ b/packages/surface/src/sync-cache.wire.ts
@@ -47,12 +47,14 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
   return {
     getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
       const row = resolveBaselinePrefixHitCore(raw.findBaselineCandidates(scope, stateDigest), scope, stateDigest);
       if (row === null) return null;
-      const parsed = parseJcs(row.entitiesJson);
+      const entitiesJson = raw.readEntitiesJson(row.scope, row.stateDigest);
+      if (entitiesJson === null) return null;
+      const parsed = parseJcs(entitiesJson);
       if (!Array.isArray(parsed) || !parsed.every(isJcsObject)) {
         throw createCapcliError("E_SCHEMA_DRIFT", "corrupt baseline entities_json", "engine");
       }
-      return { ...row.record, entities: parsed };
+      return { ...row, entities: parsed };
     },
     putBaseline: (record: CachedBaselineRecord): void => raw.putRow(record, JSON.stringify(record.entities), config.maxBaselinesPerScope),
```

```diff
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -1,4 +1,4 @@
-import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";
+import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError, createCapcliError } from "@capcli/protocol";
 
 export function encodeUtf8Adapter(text: string): Uint8Array {
   return new TextEncoder().encode(text);
@@ -9,18 +9,13 @@ export function decodeUtf8Adapter(bytes: Uint8Array): string {
 }
 
 export function encodeBase64Adapter(bytes: Uint8Array): string {
-  let bin = "";
-  for (let i = 0; i < bytes.length; i += 8192) {
-    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
-  }
-  return btoa(bin);
+  return Buffer.from(bytes).toString("base64");
 }
 
 export function decodeBase64Adapter(b64: string): Uint8Array {
-  const bin = atob(b64);
-  const bytes = new Uint8Array(bin.length);
-  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
-  return bytes;
+  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid base64 payload", "caller");
+  }
+  return new Uint8Array(Buffer.from(b64, "base64"));
 }
```

*Note*: `daemon.wire.ts` reloads webhooks on bundle change by stop+restarting `webhookRef.current`. To make reload atomic with zero port-drop window, change `startWebhookServer` in `@capcli/engine` to accept a getter callback returning current entries.

Say `next` for **Part 5/6 (`@capcli/surface` — dispatch, projections, errors, options)**.



### Part 5/6 — `@capcli/surface` (dispatch, projections, errors, options)

```diff
--- a/packages/surface/src/archive.core.ts
+++ b/packages/surface/src/archive.core.ts
@@ -16,16 +16,6 @@ export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<stri
   throw new UnimplementedError("archive.validateBundleExport");
 }
 
-export function assertSafeRelativePathCore(rawPath: string): string {
-  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
-  }
-  const clean = rawPath.replace(/^\.\//, "");
-  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
-  }
-  return clean;
-}
-
 export function mapBlobRefsCore(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
```

```diff
--- a/packages/surface/src/dyffr.core.ts
+++ b/packages/surface/src/dyffr.core.ts
@@ -8,7 +8,9 @@ import {
   type RegistryViewEntry,
   TOKEN_CAGE,
   createCapcliError,
-  extractPartitionBy,
+  extractPartitionKeyFromPayload,
+  getDiagnosticExitCode,
+  isOutputFormat,
   parseTargetPrefix,
 } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
@@ -71,12 +73,7 @@ export function extractFenceTargetKeyCore(
     if (refKey !== undefined) return refKey;
   }
   if (parsed.partitionKey !== undefined) return parsed.partitionKey;
-  if (cell !== undefined) {
-    const partCol = extractPartitionBy(cell.concurrency);
-    const partVal = partCol !== null ? payload[partCol] : undefined;
-    if (typeof partVal === "string" && partVal.length > 0) return partVal;
-    if (typeof partVal === "number" && Number.isFinite(partVal)) return String(partVal);
-  }
+  if (cell !== undefined) return extractPartitionKeyFromPayload(cell.concurrency, payload) ?? target;
   return target;
 }
 
@@ -143,11 +140,12 @@ const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => Tran
 
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
-    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
+    const diagCode = failure.code as DiagnosticCode;
+    const exitCode = getDiagnosticExitCode(diagCode);
+    const error = buildErr(diagCode, failure.message, traceId, diagCode === "E_STALE_FENCE");
     return {
-      outcome: "CONFLICT",
-      exitCode: EXIT_CODES.CONFLICT,
+      outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
+      exitCode,
       error,
       frame: failFrame(formatErrLine(failure.code, failure.message), error),
     };
@@ -216,14 +214,14 @@ const strListField = (rec: JcsObject, key: string): readonly string[] | undefine
   if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string[]`);
   }
-  return raw.map((x) => String(x));
+  return raw as readonly string[];
 };
 
 export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
   const obj = assertJcsObjectCore(value ?? null);
   const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
   const argsObj = assertJcsObjectCore(obj["args"] ?? {});
   const formatRaw = syncObj["format"];
-  if (formatRaw !== undefined && formatRaw !== "compact" && formatRaw !== "json" && formatRaw !== "human") {
+  if (formatRaw !== undefined && !isOutputFormat(formatRaw)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid sync format ${String(formatRaw)}`);
   }
   return {
```

```diff
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -1,7 +1,6 @@
 import { recordDenialAndCheckThrash } from "@capcli/governance";
-import { FROZEN_LIMITS, type SourceArchive, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, type SourceArchive, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
-import { assertSafeRelativePathCore } from "./archive.core";
 import { executeTransportCommand } from "./dyffr-dispatch.wire";
 import {
   TRANSPORT_CAPABILITIES,
@@ -72,7 +71,7 @@ export async function invokeCapcliTransportWithFiles(
     const mapped = mapSurfaceFailure(error, traceId);
     if (authRef.permitId !== undefined && mapped.error !== undefined) {
       const code = mapped.error.code;
-      if (code === "E_CONTRACT_VIOLATION" || code === "E_SCOPE_DENIED" || code === "E_TAINT_REJECTED") {
+      if (code === "E_PERMISSION_DENIED" || code === "E_SCOPE_DENIED" || code === "E_TAINT_REJECTED") {
         const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
         const thrash = recordDenialAndCheckThrash(deps.store, authRef.permitId, target, code, nowMsCliAdapter());
         if (thrash.blocked) {
@@ -106,7 +105,7 @@ function renderTransportOutput(
         : JSON.stringify(picked.data);
   if (!remoteMode && picked.clientFiles !== undefined) {
     for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
-      writeBinaryFileAdapter(assertSafeRelativePathCore(relPath), decodeBase64Adapter(b64));
+      writeBinaryFileAdapter(assertSafeRelativePath(relPath), decodeBase64Adapter(b64));
     }
   }
```

```diff
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -1,10 +1,11 @@
 import { assertEnvMatch, authenticatePermit, authorizeRight, narrowScopeKey } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
-  CLI_COMMAND_SPECS,
   type CapcliTransportVerb,
   type CliCommandSpec,
   type SourceArchive,
   UnimplementedError,
   createCapcliError,
+  resolveCommandSpec,
+  stripBearerPrefix,
 } from "@capcli/protocol";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
@@ -23,7 +24,7 @@ type CommandRunOutcome =
   | { readonly kind: "conflict"; readonly result: TransportInvocationResult };
 
 function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
-  const cmdSpec = CLI_COMMAND_SPECS.find((c) => (c.kind === "query" || c.kind === "mutate") && c.verb === input.command);
-  if (cmdSpec === undefined) throw new UnimplementedError(`transport.command(${input.command})`);
+  const cmdSpec = resolveCommandSpec(input.command);
+  if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate")) {
+    throw new UnimplementedError(`transport.command(${input.command})`);
+  }
   return cmdSpec;
 }
@@ -34,7 +35,7 @@ function buildTransportContext(
   parsed: ParsedCommand,
 ): { readonly ctx: SurfaceContext; readonly auth: AuthenticatedPermit; readonly effectiveTty: boolean } {
   assertEnvMatch(deps.store, parsed.options.env);
-  const authToken = input.authHeader?.replace(/^Bearer\s+/, "") ?? parsed.options.permit ?? deps.permitToken;
+  const authToken = stripBearerPrefix(input.authHeader) ?? parsed.options.permit ?? deps.permitToken;
   const auth = authenticatePermit(deps.store, { bearerToken: authToken, peerUid: deps.peerUid, hostUid: deps.hostUid });
   const clientTty = input.headers?.["x-capcli-tty"] !== undefined ? input.headers["x-capcli-tty"] === "1" : deps.isTty;
   const effectiveTty = resolveEffectiveTtyCore(clientTty && parsed.options.noColor !== true, auth.principal, readEnvMapAdapter());
@@ -68,7 +69,7 @@ async function runQueryInspectVerb(
   const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
   if (verb === "query") {
     if (!authorizeRight(auth.rights, `view:${targetArg}`))
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
+      throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${targetArg}`);
     return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
   }
   const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
@@ -98,7 +99,7 @@ async function runControlVerb(
   const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
   const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
   if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
-    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
+    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, preFlight.scopeKey);
     if (input.sync.format === "json") {
       const tok = post.syncFrame?.token;
```

```diff
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -1,4 +1,4 @@
-import { readActiveBundle, readActiveRegistry } from "@capcli/engine";
+import { readActiveBundle, readActiveState } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type CapcliTransportVerb,
@@ -8,7 +8,7 @@ import {
   type RegistryViewEntry,
   TOKEN_CAGE,
   createCapcliError,
-  parseTargetPrefix,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
@@ -101,8 +101,8 @@ export async function runQueryCycle(
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
-  const { meta } = readActiveBundle(deps.store);
-  const viewEntry = resolveRegisteredViewEntry(readActiveRegistry(deps.store), viewId);
+  const { meta, registry } = readActiveState(deps.store);
+  const viewEntry = resolveRegisteredViewEntry(registry, viewId);
   const rawParams = input.args["params"];
   let explicitParams: JsonObject = {};
   if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
@@ -207,19 +207,23 @@ function resolveEmitFencePayload(
   registry: RegistryJson | null,
   remoteMode: boolean,
 ): JcsObject {
-  if (typeof rawPayload === "string" && rawPayload.length > 0) {
+  if (typeof rawPayload === "string" && rawPayload.length > 0) {
     if (remoteMode && rawPayload.startsWith("@")) {
       throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
     }
     const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
-    const parsed = parseJcs(text);
-    return isJcsObject(parsed) ? parsed : {};
+    return assertJcsObjectCore(parseJcs(text));
   }
   if (isJcsObject(rawPayload)) return rawPayload;
   if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
-    const hit = registry.cells[parseTargetPrefix(target).cellId]?.fixtures.find((f) => f.name === fixtureName);
-    if (hit !== undefined && isJcsObject(hit.payload)) return hit.payload;
+    const parsedTarget = parseSignalTarget(target);
+    if (parsedTarget.kind !== "cell") return {};
+    const hit = registry.cells[parsedTarget.cellId]?.fixtures.find((f) => f.name === fixtureName);
+    if (hit === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${parsedTarget.cellId}`);
+    return isJcsObject(hit.payload) ? hit.payload : {};
   }
   return {};
 }
@@ -230,8 +234,7 @@ export async function checkEmitPreFlight(
   principal: string,
   scopeKey: string,
 ): Promise<EmitPreFlightResult> {
-  const { meta } = readActiveBundle(deps.store);
-  const registry = readActiveRegistry(deps.store);
+  const { meta, registry } = readActiveState(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -23,7 +23,8 @@ import {
   type SchemaNode,
   type TurnViewData,
   createCapcliError,
-  extractPartitionBy,
+  createNoActiveBundleError,
+  extractPartitionKeyFromPayload,
   parseCellRef,
   parseSignalTarget,
 } from "@capcli/protocol";
@@ -98,11 +99,11 @@ function resolveFixtureTarget(
   if (parsed.msgName.length > 0 && parsed.msgName !== fixture.message) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${parsed.msgName} mismatches fixture ${fixture.message}`);
   }
-  const partitionBy = extractPartitionBy(cellEntry.concurrency);
   let partitionKey = parsed.partitionKey;
-  if (partitionKey === undefined && partitionBy !== null) {
-    const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
-    if (typeof fromPayload === "string" && fromPayload.length > 0) partitionKey = fromPayload;
-    else if (typeof fromPayload === "number" && Number.isFinite(fromPayload)) partitionKey = String(fromPayload);
-    else {
+  if (partitionKey === undefined) {
+    partitionKey = isJcsObject(fixture.payload)
+      ? extractPartitionKeyFromPayload(cellEntry.concurrency, fixture.payload)
+      : undefined;
+    if (partitionKey === undefined && cellEntry.concurrency.startsWith("partitioned")) {
       throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key for ${cellId}`);
     }
   }
@@ -276,7 +277,7 @@ export async function runEmitVerb(
   if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, env, opts);
   if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_BANNED_FLAG", "--state requires --dry-run");
   const { bundle: activeBundle } = readActiveBundle(store);
-  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  if (activeBundle === null) throw createNoActiveBundleError("emit");
   const registry = parseRegistryJson(activeBundle.registry_json);
```

```diff
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -21,11 +21,12 @@ import {
   type PermitGrantInput,
   type PermitSubcommand,
   type VaultRef,
+  assertSafeRelativePath,
   createCapcliError,
+  createNoActiveBundleError,
   parseSignalTarget,
 } from "@capcli/protocol";
 import { parseJcs } from "@capcli/sdk";
 import { admitAndMaybeWait } from "./actions.wire";
-import { assertSafeRelativePathCore } from "./archive.core";
 import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
@@ -100,11 +101,11 @@ async function runPermitApproveVerb(
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   const reg = readActiveRegistry(store);
-  if (reg === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
+  if (reg === null) throw createNoActiveBundleError("permit approve");
   const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
   if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
   if (!authorizeRight(auth.rights, match.requireRight))
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
+    throw createCapcliError("E_PERMISSION_DENIED", `missing right ${match.requireRight}`);
@@ -177,7 +178,7 @@ function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
 }
 
 function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
-  const safeOutDir = ctx.remoteMode ? assertSafeRelativePathCore(target) : target;
+  const safeOutDir = ctx.remoteMode ? assertSafeRelativePath(target) : target;
   const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : safeOutDir);
@@ -228,7 +229,7 @@ function runDataBlobGetVerb(
   const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
   const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
   if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
-  const outPath = ctx.remoteMode ? assertSafeRelativePathCore(opts.out) : opts.out;
+  const outPath = ctx.remoteMode ? assertSafeRelativePath(opts.out) : opts.out;
   const clientFiles = ctx.remoteMode ? { [outPath]: encodeBase64Adapter(blob.bytes) } : undefined;
```

```diff
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -1,7 +1,7 @@
 import {
   authorizeRight,
   inspectPermit,
   narrowScopeKey,
-  readActiveBundle,
   readActiveRegistry,
+  readActiveState,
   readCellSummaries,
   readCommittedCellJournalRows,
   readJournalByCorrScoped,
@@ -12,7 +12,7 @@ import {
   readSessionJournalRows,
 } from "@capcli/engine";
 import { listPendingApplies, loadStagedBundle } from "@capcli/governance";
-import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
+import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError, createNoActiveBundleError } from "@capcli/protocol";
 import type { AxisFlags } from "@dyffr/contracts";
@@ -51,8 +51,7 @@ export function buildCapsSnapshot(
   scopeKey: string,
   opts: VerbCommandOptions,
 ): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
-  const { meta } = readActiveBundle(store);
-  const registry = readActiveRegistry(store);
+  const { meta, registry } = readActiveState(store);
   const liveCells = readCellSummaries(store, scopeKey);
   const ambiguousByRes = readResourceAmbiguousCounts(store, null, scopeKey);
   const pending = listPendingApplies(store, "pending");
@@ -78,7 +77,7 @@ export function runCapsProjection(
 
 export function runDriftProjection(store: EngineStoreHandle, stateDir: string, auth: AuthenticatedPermit): VerbResult {
   if (!authorizeRight(auth.rights, "view:drift") && !authorizeRight(auth.rights, "verify"))
-    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:drift");
+    throw createCapcliError("E_PERMISSION_DENIED", "missing right view:drift");
   const active = readActiveRegistry(store);
@@ -124,10 +123,10 @@ function dispatchCellInspect(
   scopeKey: string,
   opts: VerbCommandOptions,
 ): InspectProjectionDispatch {
-  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  if (!authorizeRight(auth.rights, `view:${cellId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${cellId}`);
+  if (registry === null) throw createNoActiveBundleError(`inspect ${cellId}`);
+  if (!authorizeRight(auth.rights, `view:${cellId}`)) throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${cellId}`);
   if (opts.turns) {
-    if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+    if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
     const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
@@ -169,7 +168,7 @@ function inspectMetaTarget(
 ): InspectProjectionDispatch {
   if (resolved.kind === "view_meta") {
     if (!authorizeRight(auth.rights, `view:${resolved.viewId}`))
-      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
+      throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${resolved.viewId}`);
     const entry = registry?.views[resolved.viewId];
@@ -183,7 +182,7 @@ function inspectMetaTarget(
     return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
   }
   if (!authorizeRight(auth.rights, `view:resource:${resolved.resourceId}`))
-    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:resource:${resolved.resourceId}`);
+    throw createCapcliError("E_PERMISSION_DENIED", `missing right view:resource:${resolved.resourceId}`);
   const spec = registry?.resources[resolved.resourceId];
@@ -211,7 +210,7 @@ function inspectPermitTarget(
   const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
   const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurns(store, query)) : undefined;
   if (turns !== undefined && !authorizeRight(auth.rights, "view:turns"))
-    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+    throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
   const res = projectInspectPermit(found, turns);
@@ -246,7 +245,7 @@ export function runInspectTargetProjection(
   switch (resolved.kind) {
     case "view":
       if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
-        throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${resolved.viewId}`);
+        throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${resolved.viewId}`);
       }
       return { kind: "view", viewId: resolved.viewId, params: resolved.params };
     case "view_meta":
@@ -255,7 +254,7 @@ export function runInspectTargetProjection(
     case "permit":
       return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
     case "session": {
-      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
       const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRows(store, resolved.sessionId, scopeKey), registry);
@@ -276,7 +275,7 @@ export function runInspectTargetProjection(
         !authorizeRight(auth.rights, "view:turns") &&
         (turnRow.cell_type.length === 0 || !authorizeRight(auth.rights, `view:${turnRow.cell_type}`))
       ) {
-        throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+        throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
       }
       const res = projectInspectTurn(turnRow, registry, inspectPermit(store, turnRow.permit_id));
@@ -291,7 +290,7 @@ export function runInspectTargetProjection(
       };
     }
     case "corr": {
-      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_CONTRACT_VIOLATION", "missing right view:turns");
+      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
       const res = projectInspectCorr(resolved.corrId, corrRows, registry);
```

```diff
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -94,7 +94,7 @@ function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRe
   const msgName = parseTargetPrefix(row.target).msgName;
   const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
   const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
-  if (row.error_code === "E_CONTRACT_VIOLATION" && reqRight !== undefined) {
+  if (row.error_code === "E_PERMISSION_DENIED" && reqRight !== undefined) {
     return { remedy: `grant ${reqRight} or use a human permit`, next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}` };
   }
   const map: Readonly<Record<string, DerivedRemedy>> = {
@@ -106,6 +106,7 @@ function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRe
     E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
     E_CAS_DRIFT: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
     E_SCOPE_DENIED: { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: "capcli status" },
+    E_PERMISSION_DENIED: { remedy: `permit ${row.permit_id} missing required right for ${row.target}`, next_command: "capcli status --caps" },
     E_IO_AMBIGUOUS: {
       remedy: `reconcile ambiguous io for ${row.signal_id}`,
       next_command: "capcli data reconcile-io <io_id> --resolution ok",
@@ -124,7 +125,7 @@ function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRe
 export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null, permit?: PermitSummary | null): InspectTurnResult {
   const derived = deriveRemedy(row, registry);
   const msgName = parseTargetPrefix(row.target).msgName;
-  const reqRight = row.error_code === "E_CONTRACT_VIOLATION" ? registry?.cells[row.cell_type]?.messages[msgName]?.require_right : undefined;
+  const reqRight = row.error_code === "E_PERMISSION_DENIED" ? registry?.cells[row.cell_type]?.messages[msgName]?.require_right : undefined;
   return {
```

```diff
--- a/packages/surface/src/rpc-codec.core.ts
+++ b/packages/surface/src/rpc-codec.core.ts
@@ -57,7 +57,10 @@ export function decodeTransportResultCore(raw: string): {
     throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
   }
   const entitiesRaw = obj["renderEntities"];
-  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
+  if (entitiesRaw !== undefined && (!Array.isArray(entitiesRaw) || !entitiesRaw.every(isJcsObject))) {
+    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport renderEntities");
+  }
+  const renderEntities: readonly JsonObject[] | undefined = entitiesRaw;
   const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
```

```diff
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -16,11 +16,11 @@ import {
   type StagedBundleArtifact,
   TOKEN_CAGE,
   type VerifyReport,
+  assertSafeRelativePath,
   createCapcliError,
   createDiagnostic,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
-import { assertSafeRelativePathCore } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
@@ -55,7 +55,8 @@ export function verifySurfaceConformance(workspaceDir: string, report: VerifyRep
   const onDisk = actualSkillMd ?? readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "";
   const drift = [...checkSkillDriftCore(onDisk, expected)];
   for (const flag of BANNED_FLAGS) {
-    if (onDisk.includes(flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
+    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
+    if (new RegExp(`(?:^|[\\s\`"'(=])${escaped}(?=$|[\\s\`"'),=])`).test(onDisk)) drift.push(`SKILL.md contains banned flag ${flag}`);
   }
@@ -91,7 +92,7 @@ export async function runVerifyVerb(
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   if (!authorizeRight(auth.rights, "verify")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right verify");
+    throw createCapcliError("E_PERMISSION_DENIED", "missing right verify");
   }
@@ -129,7 +130,7 @@ export async function runVerifyVerb(
       "contracts.d.ts": encodeUtf8Adapter(report.staged_bundle.contracts_dts),
     };
     if (remoteArchive !== undefined) {
-      const safeOut = assertSafeRelativePathCore(opts.bundleOut);
+      const safeOut = assertSafeRelativePath(opts.bundleOut);
       clientFiles = Object.fromEntries(Object.entries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64Adapter(v)]));
     } else {
@@ -194,7 +195,7 @@ export async function runApplyVerb(
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   if (!authorizeRight(auth.rights, "apply")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "missing right apply");
+    throw createCapcliError("E_PERMISSION_DENIED", "missing right apply");
   }
```

```diff
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -134,8 +134,11 @@ export function utf8ByteLenCore(text: string): number {
     if (c < 0x80) bytes += 1;
     else if (c < 0x800) bytes += 2;
     else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
-      bytes += 4;
-      i += 1;
+      const low = text.charCodeAt(i + 1);
+      if (low >= 0xdc00 && low <= 0xdfff) {
+        bytes += 4;
+        i += 1;
+      } else bytes += 3;
     } else bytes += 3;
   }
   return bytes;
```

```diff
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -1,171 +1,128 @@
 import {
-  CLI_COMMAND_SPECS,
+  CLI_FLAG_SPECS,
   type CapcliVerb,
-  JOURNAL_OUTCOMES,
   type JcsValue,
   type JournalOutcome,
   type Principal,
   type RuntimeEnv,
   type ScaffoldTargetKind,
   type Taint,
+  coerceCliFlagValue,
   createCapcliError,
+  resolveCommandSpec,
 } from "@capcli/protocol";
 import { canonicalizeJcs } from "@capcli/sdk";
 import type { TransportInvocationInput } from "@dyffr/contracts";
 import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
 
-const badEnum = (field: string, v: string): never => {
-  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} value ${v}`);
-};
-
-const parseEnv = (v: string | undefined): RuntimeEnv | undefined => {
-  if (v === undefined) return undefined;
-  return v === "dev" || v === "sim" || v === "prod" ? v : badEnum("env", v);
-};
-
-const parsePrincipal = (v: string | undefined): Principal | undefined => {
-  if (v === undefined) return undefined;
-  return v === "human" || v === "agent" || v === "service" ? v : badEnum("principal", v);
-};
-
-const parseTaint = (v: string | undefined): Taint | undefined => {
-  if (v === undefined) return undefined;
-  return v === "clean" || v === "untrusted" ? v : badEnum("taint", v);
-};
-
-const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => {
-  if (v === undefined) return undefined;
-  return v === "ok" || v === "fail" ? v : badEnum("resolution", v);
-};
-
-const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
-  if (v === undefined) return undefined;
-  return JOURNAL_OUTCOMES.find((o) => o === v) ?? badEnum("outcome", v);
-};
-
-const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);
+const SPEC_BY_WIRE_KEY = new Map(CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]));
 
 const posStrOpt = (val: JcsValue | undefined): string | undefined => {
   if (val === undefined) return undefined;
   if (typeof val === "string") return val.length > 0 ? val : undefined;
   return canonicalizeJcs(val);
 };
 
-function boolOpt(val: JcsValue | undefined): boolean | undefined {
-  if (val === undefined) return undefined;
-  if (typeof val === "boolean") return val;
-  if (val === "true") return true;
-  if (val === "false") return false;
-  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean value ${String(val)}`);
-}
-
-function numOpt(val: JcsValue | undefined, field: string): number | undefined {
-  if (val === undefined) return undefined;
-  let n = Number.NaN;
-  if (typeof val === "number") n = val;
-  else if (typeof val === "string" && val.length > 0) n = Number(val);
-  if (!Number.isFinite(n)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} number ${String(val)}`);
-  return n;
-}
-
-function listOpt(val: JcsValue | undefined): readonly string[] | undefined {
-  if (Array.isArray(val)) return val.filter((s): s is string => typeof s === "string" && s.length > 0);
-  return typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
-}
-
-function hdrOrArgStr(
-  h: Readonly<Record<string, string>>,
-  hKey: string,
-  a: Readonly<Record<string, JcsValue | undefined>>,
-  aKey: string,
-): string | undefined {
-  return h[hKey] ?? strOpt(a[aKey]);
-}
-
-function hdrOrArgBool(
-  h: Readonly<Record<string, string>>,
-  hKey: string,
-  a: Readonly<Record<string, JcsValue | undefined>>,
-  aKey: string,
-): boolean {
-  const raw = h[hKey];
-  if (raw === undefined) return boolOpt(a[aKey]) === true;
-  if (raw === "true" || raw === "false") return raw === "true";
-  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean header ${hKey}`);
-}
-
-function parseScaffoldKind(a: Readonly<Record<string, JcsValue | undefined>>): ScaffoldTargetKind | undefined {
-  if (boolOpt(a["to_cell"])) return "cell";
-  if (boolOpt(a["to_scenario"])) return "scenario";
-  if (boolOpt(a["to_fixture"])) return "fixture";
-  if (boolOpt(a["to_mock"])) return "mock";
-  return undefined;
-}
-
-function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOptions {
-  const a = input.args;
-  const h = input.headers ?? {};
-  return {
-    env: parseEnv(hdrOrArgStr(h, "x-capcli-env", a, "env")),
-    permit: strOpt(a["permit"]),
-    scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
-    intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
-    corrId: hdrOrArgStr(h, "x-capcli-corr", a, "corr"),
-    pick: hdrOrArgStr(h, "x-capcli-pick", a, "pick"),
-    out: hdrOrArgStr(h, "x-capcli-out", a, "out"),
-    quiet: hdrOrArgBool(h, "x-capcli-quiet", a, "quiet"),
-    noColor: hdrOrArgBool(h, "x-capcli-no_color", a, "no_color"),
-    dryRun: hdrOrArgBool(h, "x-capcli-dry_run", a, "dry_run"),
-    confirm: hdrOrArgBool(h, "x-capcli-confirm", a, "confirm"),
-    help: boolOpt(a["help"]),
-  };
-}
-
-function buildQueryAndVerifyOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
-  return {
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
-  };
-}
-
-function buildLifecycleExtraOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
-  return {
-    seed: boolOpt(a["seed"]),
-    mirror: strOpt(a["mirror"]),
-    refreshSurface: boolOpt(a["refresh_surface"]),
-    fromCorr: strOpt(a["from_corr"]),
-    toKind: parseScaffoldKind(a),
-    openapi: strOpt(a["openapi"]),
-    ops: listOpt(a["ops"]),
-    fetchRemote: boolOpt(a["fetch"]),
-    inferFromProbe: strOpt(a["infer_from_probe"]),
-    recovery: boolOpt(a["recovery"]),
-    webhookAddr: strOpt(a["webhook_addr"]),
-    rpcAddr: strOpt(a["rpc_addr"]),
-    mcpAddr: strOpt(a["mcp_addr"]),
-  };
-}
-
-function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
+function createOptionReader(input: TransportInvocationInput) {
   const a = input.args;
-  return {
-    ...buildUniversalOptions(input),
-    ...buildQueryAndVerifyOptions(a),
-    ...buildLifecycleExtraOptions(a),
-    stageOnly: boolOpt(a["stage"]),
-    approveId: strOpt(a["approve"]),
-    rejectId: strOpt(a["reject"]),
-    expectedEpoch: numOpt(a["expected_epoch"], "expected_epoch"),
-    dedupKey: strOpt(a["dedup_key"]),
-    wait: boolOpt(a["wait"]),
-    replayDlq: strOpt(a["replay_dlq"]),
-    target: strOpt(a["target"]),
-    session: hdrOrArgStr(input.headers ?? {}, "x-capcli-session", a, "session"),
-    forPermit: strOpt(a["for"]),
-    turns: boolOpt(a["turns"]),
-    within: strOpt(a["within"]),
-    outcome: parseOutcome(strOpt(a["outcome"])),
-    limit: numOpt(a["limit"], "limit"),
-    fixture: strOpt(a["fixture"]),
-    state: strOpt(a["state"]),
-    principal: parsePrincipal(strOpt(a["principal"])),
-    taint: parseTaint(strOpt(a["taint"])),
-    rights: listOpt(a["rights"]),
-    turnBudget: numOpt(a["turn_budget"], "turn_budget"),
-    webhook: strOpt(a["webhook"]),
-    note: strOpt(a["note"]),
-    mime: strOpt(a["mime"]),
-    dropPoison: boolOpt(a["drop_poison"]),
-    resolution: parseResolution(strOpt(a["resolution"])),
-    payload: posStrOpt(a["payload"]),
+  const h = input.headers ?? {};
+  const read = (wireKey: string): JcsValue | undefined => {
+    const spec = SPEC_BY_WIRE_KEY.get(wireKey);
+    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown wire key ${wireKey}`);
+    const raw = (spec.headerKey !== undefined ? h[spec.headerKey] : undefined) ?? a[wireKey];
+    return coerceCliFlagValue(spec, raw);
+  };
+  return {
+    str: <T extends string = string>(k: string): T | undefined => {
+      const v = read(k);
+      return typeof v === "string" && v.length > 0 ? (v as T) : undefined;
+    },
+    bool: (k: string): boolean | undefined => read(k) as boolean | undefined,
+    flag: (k: string): boolean => read(k) === true,
+    num: (k: string): number | undefined => read(k) as number | undefined,
+    list: (k: string): readonly string[] | undefined => read(k) as readonly string[] | undefined,
+  };
+}
+
+function parseScaffoldKind(r: ReturnType<typeof createOptionReader>): ScaffoldTargetKind | undefined {
+  if (r.bool("to_cell")) return "cell";
+  if (r.bool("to_scenario")) return "scenario";
+  if (r.bool("to_fixture")) return "fixture";
+  if (r.bool("to_mock")) return "mock";
+  return undefined;
+}
+
+function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
+  const r = createOptionReader(input);
+  return {
+    env: r.str<RuntimeEnv>("env"),
+    permit: r.str("permit"),
+    scopeKey: r.str("scope_key"),
+    intent: r.str("intent"),
+    corrId: r.str("corr"),
+    pick: r.str("pick"),
+    out: r.str("out"),
+    quiet: r.flag("quiet"),
+    noColor: r.flag("no_color"),
+    dryRun: r.flag("dry_run"),
+    confirm: r.flag("confirm"),
+    help: r.bool("help"),
+    sliceCell: r.str("slice"),
+    attention: r.bool("attention"),
+    caps: r.bool("caps"),
+    drift: r.bool("drift"),
+    receipt: r.bool("receipt"),
+    watch: r.bool("watch"),
+    fast: r.bool("fast"),
+    contractsOnly: r.bool("contracts_only"),
+    inferRights: r.bool("infer_rights"),
+    noSurface: r.bool("no_surface"),
+    bundleOut: r.str("bundle_out"),
+    seed: r.bool("seed"),
+    mirror: r.str("mirror"),
+    refreshSurface: r.bool("refresh_surface"),
+    fromCorr: r.str("from_corr"),
+    toKind: parseScaffoldKind(r),
+    openapi: r.str("openapi"),
+    ops: r.list("ops"),
+    fetchRemote: r.bool("fetch"),
+    inferFromProbe: r.str("infer_from_probe"),
+    recovery: r.bool("recovery"),
+    webhookAddr: r.str("webhook_addr"),
+    rpcAddr: r.str("rpc_addr"),
+    mcpAddr: r.str("mcp_addr"),
+    stageOnly: r.bool("stage"),
+    approveId: r.str("approve"),
+    rejectId: r.str("reject"),
+    expectedEpoch: r.num("expected_epoch"),
+    dedupKey: r.str("dedup_key"),
+    wait: r.bool("wait"),
+    replayDlq: r.str("replay_dlq"),
+    target: r.str("target"),
+    session: r.str("session"),
+    forPermit: r.str("for"),
+    turns: r.bool("turns"),
+    within: r.str("within"),
+    outcome: r.str<JournalOutcome>("outcome"),
+    limit: r.num("limit"),
+    fixture: r.str("fixture"),
+    state: r.str("state"),
+    principal: r.str<Principal>("principal"),
+    taint: r.str<Taint>("taint"),
+    rights: r.list("rights"),
+    turnBudget: r.num("turn_budget"),
+    webhook: r.str("webhook"),
+    note: r.str("note"),
+    mime: r.str("mime"),
+    dropPoison: r.bool("drop_poison"),
+    resolution: r.str<"ok" | "fail">("resolution"),
+    payload: posStrOpt(input.args["payload"]),
   };
 }
 
 export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
-  const a = input.args;
-  const posKeys = CLI_COMMAND_SPECS.find((c) => c.verb === verb)?.positionalKeys ?? [];
+  const posKeys = resolveCommandSpec(verb)?.positionalKeys ?? [];
   const positional: string[] = [];
   for (const key of posKeys) {
-    const v = posStrOpt(a[key]);
+    const v = posStrOpt(input.args[key]);
     if (v !== undefined) positional.push(v);
   }
   return { verb, positional, options: buildOptionsFromInput(input) };
```

Say `next` for **Part 6/6 (`@capcli/cli`)**.



### Part 6/6 — `@capcli/cli`

```diff
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -1,6 +1,6 @@
 import { mkdirSync, writeFileSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
-import { FROZEN_LIMITS, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, UnimplementedError, assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";
 
 export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
   throw new UnimplementedError("rpc.sshTransport");
@@ -26,11 +26,9 @@ export async function probeUnixSocketAdapter(socketPath: string): Promise<boolea
 }
 
 export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
-  if (rawPath.includes("\0") || rawPath.includes("\\") || isAbsolute(rawPath)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe client output path ${rawPath}`, "caller");
-  }
+  const clean = assertSafeRelativePath(rawPath);
   const cwd = process.cwd();
-  const target = resolve(cwd, rawPath);
+  const target = resolve(cwd, clean);
   const rel = relative(cwd, target);
   if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
@@ -39,17 +37,6 @@ export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Arra
   writeFileSync(target, bytes);
 }
 
-function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
-  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
-  const out = new Uint8Array(total);
-  let offset = 0;
-  for (const c of chunks) {
-    out.set(c, offset);
-    offset += c.byteLength;
-  }
-  return out;
-}
-
 async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
```

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -1,4 +1,4 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsObject, type JcsValue, stripBearerPrefix } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import {
@@ -66,7 +66,7 @@ async function syncRemoteWorktree(
 
 function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
   const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
-  if (outFile !== undefined && outFile.length > 0) writeTextFile(outFile, jsonText);
+  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
 }
 
 export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
@@ -79,7 +79,7 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
       if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
         const scopeKey =
           input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
-        const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
+        const token = stripBearerPrefix(input.authHeader) ?? permitToken;
         const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -1,17 +1,16 @@
 import {
+  ALL_DYFFR_FLAGS,
   BANNED_FLAGS,
-  CLI_COMMAND_SPECS,
-  CLI_FLAG_SPECS,
   type CapcliVerb,
-  type CliCommandSpec,
   type CliFlagSpec,
   type OutputFormat,
+  VIEW_SYNC_FLAGS,
+  coerceCliFlagValue,
   createCapcliError,
+  findCliFlagSpec,
+  isOutputFormat,
+  resolveCommandSpec,
 } from "@capcli/protocol";
 import type { JsonObject, JsonValue } from "@dyffr/contracts";
 import type { ExtractedShellArgs } from "./cli.types";
 
-const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
-const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
-
 interface ShellAcc {
@@ -30,12 +29,6 @@ export function rejectBannedFlagsCore(argv: readonly string[]): void {
   if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
 }
 
-function findFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
-  const scoped = CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb));
-  if (scoped !== undefined) return scoped;
-  return CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal");
-}
-
 function readFlagValue(
   argv: readonly string[],
   idx: number,
@@ -62,7 +55,8 @@ export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedSh
       wireArgs: { help: true },
     };
   }
-  const cmdSpec = resolveCommandSpec(argv[0]);
+  const cmdSpec = resolveCommandSpec(argv[0]);
+  if (cmdSpec === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${argv[0] ?? ""}`);
   const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
   const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
   const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
@@ -98,7 +92,7 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
       throw createCapcliError("E_BANNED_FLAG", `unknown flag ${token}`);
     }
     const name = flagNameOf(token);
-    const spec = token.startsWith("--") ? findFlagSpec(verb, name) : undefined;
+    const spec = token.startsWith("--") ? findCliFlagSpec(verb, name) : undefined;
     if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name))
       throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
     const isBool = spec?.kind === "boolean";
@@ -110,16 +104,19 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
 
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
-  const spec = findFlagSpec(verb, name);
+  const spec = findCliFlagSpec(verb, name);
   if (spec === undefined) {
     if (name === "--if-state" && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
     if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
       throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
     }
-    if (name === "--format" && val !== "compact" && val !== "json" && val !== "human") {
+    if (name === "--budget" && (val.trim().length === 0 || !Number.isFinite(Number(val)))) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `flag --budget requires a finite number`);
+    }
+    if (name === "--format" && !isOutputFormat(val)) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --format value ${val}`);
     }
-    const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
+    const explicitFmt = name === "--format" && isOutputFormat(val) ? val : undefined;
     const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
     return {
       ...acc,
@@ -129,7 +126,7 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
       headers: nextHeaders,
     };
   }
-  const wireVal = wireOptionValue(spec, val);
+  const wireVal = coerceCliFlagValue(spec, val) ?? val;
   const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
   const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
   const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
@@ -144,24 +141,3 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
     permitToken: nextPermit,
   };
 }
-
-function wireOptionValue(spec: CliFlagSpec, val: string): JsonValue {
-  if (spec.enumValues !== undefined && !spec.enumValues.includes(val)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${val}`);
-  }
-  if (spec.kind === "boolean") {
-    if (val !== "true" && val !== "false") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
-    return val === "true";
-  }
-  if (spec.kind === "number") {
-    const parsed = Number(val);
-    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
-    return parsed;
-  }
-  if (spec.kind === "string_list") return val.split(",").filter((s) => s.length > 0);
-  return val;
-}
-
-function resolveCommandSpec(first: string | undefined): CliCommandSpec {
-  const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
-  if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
-  return found;
-}
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -42,6 +42,11 @@ function readOptionalRootKey(stateDir: string): string | undefined {
   return raw !== undefined && raw.length > 0 ? raw : undefined;
 }
 
+const hasAgentHarnessVar = (envVars: Readonly<Record<string, string | undefined>>): boolean =>
+  Object.entries(envVars).some(
+    ([k, v]) => v !== undefined && v !== "" && (k.startsWith("CLAUDE_CODE_") || k.startsWith("CODEX_") || k === "CURSOR_AGENT"),
+  );
+
 async function runLifecycleCli(
@@ -129,7 +134,11 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
       return EXIT_CODES.OK;
     }
     const env = readEnvMap();
-    const permitToken = shell.permitToken ?? ctx.permitToken ?? readEnvVar("CAPCLI_PERMIT") ?? readOptionalRootKey(ctx.stateDir);
+    const permitToken =
+      shell.permitToken ??
+      ctx.permitToken ??
+      readEnvVar("CAPCLI_PERMIT") ??
+      (hasAgentHarnessVar(env) ? undefined : readOptionalRootKey(ctx.stateDir));
     const sessionId = resolveSessionId(
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -46,7 +46,7 @@ export function formatControlResultCore(result: VerbResult, isTty: boolean, meas
 
 const line = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);
 
-export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number): string {
+export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number, nextCommand: string): string {
   const out: string[] = [];
   if (caps.session !== undefined) out.push(line(`session: ${caps.session}`, w));
   out.push(line(`cells (${caps.cells.length})`, w));
@@ -69,8 +69,7 @@ export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number)
     for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
   }
   if (caps.pending_applies.length > 0) out.push(line(`pending_applies ${caps.pending_applies.length}`, w));
-  const nextCmd = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
-  out.push(line(`> next: ${nextCmd}`, w));
+  out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
@@ -81,7 +80,7 @@ function formatInspectHandleLine(h: InspectHandleEntry, transitionsApplicable: b
   return line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w);
 }
 
-export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number): string {
+export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number, nextCommand: string): string {
   const out: string[] = [
     line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
     line(
@@ -95,14 +94,11 @@ export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) =>
   if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
   if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
   out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
-  const nextCmd =
-    cell.fixtures[0] !== undefined
-      ? `capcli emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run`
-      : `capcli inspect ${cell.id} --turns`;
-  out.push(line(`> next: ${nextCmd}`, w));
+  out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
-export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
+export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number, nextCommand: string): string {
   return [
     line(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
     line(`signal:  ${turn.target}  (${turn.signal_id})`, w),
@@ -112,48 +108,46 @@ export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) =>
     ...(turn.pre_state_json !== null ? [line(`pre_state: ${turn.pre_state_json}`, w)] : []),
     ...(turn.state_diff_json !== null ? [line(`state_diff: ${turn.state_diff_json}`, w)] : []),
     line(`remedy:  ${turn.remedy}`, w),
-    line(`> next: ${turn.next_command}`, w),
+    line(`> next: ${nextCommand}`, w),
   ].join("\n");
 }
 
-export function formatInspectSessionCore(res: InspectSessionResult, w: (s: string) => number): string {
+export function formatInspectSessionCore(res: InspectSessionResult, w: (s: string) => number, nextCommand: string): string {
   const summary = Object.entries(res.outcomes)
     .map(([k, v]) => `${k} ${v}`)
     .join("  ");
   const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
   if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
   if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
-  const nextCmd = res.last_turn_id !== null ? `capcli inspect ${res.last_turn_id}` : "capcli status --caps";
-  out.push(line(`> next: ${nextCmd}`, w));
+  out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
-export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number): string {
+export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number, nextCommand: string): string {
   const out = [
     line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w),
     ...formatTreeLines(
       corr.turns.map((t) => `${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`),
       w,
     ),
   ];
-  const nextCmd = corr.turns[0] !== undefined ? `capcli inspect ${corr.turns[0].turn_id}` : "capcli status --caps";
-  out.push(line(`> next: ${nextCmd}`, w));
+  out.push(line(`> next: ${nextCommand}`, w));
   return out.join("\n");
 }
 
-export function formatInspectResourceCore(res: InspectResourceResult, w: (s: string) => number): string {
+export function formatInspectResourceCore(res: InspectResourceResult, w: (s: string) => number, nextCommand: string): string {
   return [
     line(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
     line(`ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}`, w),
-    line("> next: capcli status --caps", w),
+    line(`> next: ${nextCommand}`, w),
   ].join("\n");
 }
 
-export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number): string {
-  if (entries.length === 0) return [line("drift: none", w), line("> next: capcli status --caps", w)].join("\n");
+export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number, nextCommand: string): string {
+  if (entries.length === 0) return [line("drift: none", w), line(`> next: ${nextCommand}`, w)].join("\n");
   return [
     ...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)),
-    line("> next: capcli verify && capcli apply", w),
+    line(`> next: ${nextCommand}`, w),
   ].join("\n");
 }
 
 export function formatDryRunCore(
   res: SimulateTurnResult | FixtureDryRunResult,
   w: (s: string) => number,
-  nextCommand = "capcli status --caps",
+  nextCommand: string,
 ): string {
@@ -177,7 +171,7 @@ export function formatDryRunCore(
   return out.join("\n");
 }
 
-export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number, nextCommand = "capcli apply"): string {
+export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number, nextCommand: string): string {
   const out = [
     line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
     ...formatTreeLines(
@@ -193,19 +187,19 @@ export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number
 function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number, nextCommand: string): string {
   switch (p.kind) {
     case "caps":
-      return formatCapsResultCore(p.value, w);
+      return formatCapsResultCore(p.value, w, nextCommand);
     case "drift":
-      return formatDriftCore(p.value, w);
+      return formatDriftCore(p.value, w, nextCommand);
     case "inspect_cell":
-      return formatInspectCellCore(p.value, w);
+      return formatInspectCellCore(p.value, w, nextCommand);
     case "inspect_turn":
-      return formatInspectTurnCore(p.value, w);
+      return formatInspectTurnCore(p.value, w, nextCommand);
     case "inspect_session":
-      return formatInspectSessionCore(p.value, w);
+      return formatInspectSessionCore(p.value, w, nextCommand);
     case "inspect_corr":
-      return formatInspectCorrCore(p.value, w);
+      return formatInspectCorrCore(p.value, w, nextCommand);
     case "inspect_resource":
-      return formatInspectResourceCore(p.value, w);
+      return formatInspectResourceCore(p.value, w, nextCommand);
     case "dry_run":
       return formatDryRunCore(p.value, w, nextCommand);
     case "verify":
```

All 6/6 parts done. Two remaining structural follow-ups intentionally deferred (they change public signatures / unimplemented contracts):
1. Export `isAgentHarnessEnv` from `@capcli/surface` to remove the 3-line env check shared by `surface-policy.core.ts` and `channel.wire.ts`.
2. When implementing `sqlite-store.adapter.ts`, share the open DB handle across `sqlite-read.adapter.ts` / `sync-db.adapter.ts` and accept a webhook-entry getter in `engine/src/webhook.wire.ts` for zero-drop hot reload.

No. Self-review caught **3 bugs/regressions in Parts 4–6** plus **4 real misses** from the original audit. Here is the fixup patch (`Part 7/7`):

```diff
--- a/packages/surface/src/surface.types.ts
+++ b/packages/surface/src/surface.types.ts
@@ -1,6 +1,7 @@
 import type {
   AuthenticatedPermit,
   CapcliVerb,
   Diagnostic,
+  DiagnosticCode,
   ExitCode,
   JcsObject,
@@ -143,7 +144,7 @@ export interface SurfaceContext {
 
 export type CaughtFailure =
   | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
-  | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
+  | { readonly kind: "viewsig"; readonly code: DiagnosticCode; readonly message: string }
   | { readonly kind: "other"; readonly message: string };
```

```diff
--- a/packages/surface/src/dyffr.core.ts
+++ b/packages/surface/src/dyffr.core.ts
@@ -140,12 +140,11 @@ const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => Tran
 
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
-    const diagCode = failure.code as DiagnosticCode;
-    const exitCode = getDiagnosticExitCode(diagCode);
-    const error = buildErr(diagCode, failure.message, traceId, diagCode === "E_STALE_FENCE");
+    const exitCode = getDiagnosticExitCode(failure.code);
+    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
     return {
       outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
       exitCode,
```

```diff
--- a/packages/surface/src/daemon.wire.ts
+++ b/packages/surface/src/daemon.wire.ts
@@ -203,6 +203,7 @@ export async function runUpDaemon(
           return out;
         };
   let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
+  let initialWebhook: WebhookServerHandle;
   const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
   let loop: ReturnType<typeof startDaemonLoop> | undefined;
@@ -217,7 +218,8 @@ export async function runUpDaemon(
     const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
     const startHooks = (entries: readonly WebhookEntry[]) =>
       startWebhookServer(activeStore, opts.webhookAddr, entries, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
-    webhookRef.current = await startHooks(webhooks);
+    initialWebhook = await startHooks(webhooks);
+    webhookRef.current = initialWebhook;
     const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
       await webhookRef.current?.stop();
       webhookRef.current = await startHooks(entries);
@@ -255,7 +257,7 @@ export async function runUpDaemon(
     mirrorState.failure?.kind === "capcli" &&
     (mirrorState.failure.diagnostic.code === "E_MIRROR_FENCED" || mirrorState.failure.diagnostic.code === "E_MIRROR_IO");
   const handle: DaemonHandle = {
     rpcEndpoint: rpc.endpoint,
-    webhookAddr: webhookRef.current.addr,
+    webhookAddr: initialWebhook.addr,
     stop: async () => {
```

```diff
--- a/packages/surface/src/rpc-server.adapter.ts
+++ b/packages/surface/src/rpc-server.adapter.ts
@@ -94,7 +94,7 @@ export async function startRpcSocketServerAdapter(
       },
       data(sock, chunk) {
         const st = stateMap.get(sock);
-        if (st === undefined) return;
+        if (st === undefined || st.closed) return;
         if (st.buffer.byteLength + chunk.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
           st.closed = true;
```

```diff
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -75,6 +75,7 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
     const decoder = new TextDecoder();
     let text = "";
     let total = 0;
+    let pendingWrite = new Uint8Array();
     let settled = false;
     let timer: ReturnType<typeof setTimeout> | undefined;
+    const flushWrite = (sock: { readonly write: (data: Uint8Array) => number }): void => {
+      if (pendingWrite.byteLength === 0) return;
+      const written = sock.write(pendingWrite);
+      pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
+    };
     void Bun.connect({
       unix: socketPath,
       socket: {
@@ -87,7 +88,11 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
               reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
             }
           }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
-          sock.write(`${lineJson}\n`);
+          pendingWrite = new TextEncoder().encode(`${lineJson}\n`);
+          flushWrite(sock);
+        },
+        drain(sock) {
+          flushWrite(sock);
         },
         data(sock, chunk) {
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -24,6 +24,7 @@ import {
   type TurnViewData,
   createCapcliError,
   createNoActiveBundleError,
+  extractPartitionBy,
   extractPartitionKeyFromPayload,
   parseCellRef,
   parseSignalTarget,
@@ -104,7 +105,7 @@ function resolveFixtureTarget(
     partitionKey = isJcsObject(fixture.payload)
       ? extractPartitionKeyFromPayload(cellEntry.concurrency, fixture.payload)
       : undefined;
-    if (partitionKey === undefined && cellEntry.concurrency.startsWith("partitioned")) {
+    if (partitionKey === undefined && extractPartitionBy(cellEntry.concurrency) !== null) {
       throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key for ${cellId}`);
     }
   }
```

```diff
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -52,14 +52,18 @@ function isAgentHarnessVar(key: string, val: string | undefined): boolean {
   return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
 }
 
+export function isAgentHarnessEnvCore(envVars: Readonly<Record<string, string | undefined>>): boolean {
+  return Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
+}
+
 export function resolveEffectiveTtyCore(
   isTty: boolean,
   principal: Principal,
   envVars: Readonly<Record<string, string | undefined>>,
 ): boolean {
   if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
   const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
   const dumbTerm = envVars["TERM"] === "dumb";
-  return isTty && !noColor && !dumbTerm && !Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
+  return isTty && !noColor && !dumbTerm && !isAgentHarnessEnvCore(envVars);
 }
```

```diff
--- a/packages/surface/src/surface-policy.wire.ts
+++ b/packages/surface/src/surface-policy.wire.ts
@@ -7,6 +7,7 @@ import {
 import {
   assertTokenCageCore,
   buildTransportCommandsCore,
+  isAgentHarnessEnvCore,
   pickJsonFieldCore,
   resolveEffectiveTtyCore,
   resolveMirrorUriCore,
@@ -20,6 +21,10 @@ export function buildTransportCommands(): readonly TransportCommandSpec[] {
   return buildTransportCommandsCore();
 }
 
+export function isAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
+  return isAgentHarnessEnvCore(envVars);
+}
+
 export function resolveEffectiveTty(isTty: boolean, principal: Principal, envVars: Readonly<Record<string, string | undefined>>): boolean {
```

```diff
--- a/packages/surface/src/index.ts
+++ b/packages/surface/src/index.ts
@@ -63,6 +63,7 @@ export {
   assertTokenCage,
   buildParsedCommandFromTransport,
   buildTransportCommands,
+  isAgentHarnessEnv,
   pickJsonField,
   resolveEffectiveTty,
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -7,6 +7,7 @@ import {
   buildTransportDeps,
   createCapcliTransportApp,
+  isAgentHarnessEnv,
   mapSurfaceFailure,
   newTraceId,
   pickJsonField,
@@ -42,11 +43,6 @@ function readOptionalRootKey(stateDir: string): string | undefined {
   return raw !== undefined && raw.length > 0 ? raw : undefined;
 }
 
-const hasAgentHarnessVar = (envVars: Readonly<Record<string, string | undefined>>): boolean =>
-  Object.entries(envVars).some(
-    ([k, v]) => v !== undefined && v !== "" && (k.startsWith("CLAUDE_CODE_") || k.startsWith("CODEX_") || k === "CURSOR_AGENT"),
-  );
-
 async function runLifecycleCli(
@@ -138,7 +134,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
       shell.permitToken ??
       ctx.permitToken ??
       readEnvVar("CAPCLI_PERMIT") ??
-      (hasAgentHarnessVar(env) ? undefined : readOptionalRootKey(ctx.stateDir));
+      (isAgentHarnessEnv(env) ? undefined : readOptionalRootKey(ctx.stateDir));
     const sessionId = resolveSessionId(
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -2,7 +2,6 @@ import {
   ALL_DYFFR_FLAGS,
   BANNED_FLAGS,
   type CapcliVerb,
-  type CliFlagSpec,
   type OutputFormat,
   VIEW_SYNC_FLAGS,
   coerceCliFlagValue,
@@ -113,10 +112,10 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
     if (name === "--budget" && (val.trim().length === 0 || !Number.isFinite(Number(val)))) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `flag --budget requires a finite number`);
     }
-    if (name === "--format" && !isOutputFormat(val)) {
+    const explicitFmt = name === "--format" ? (isOutputFormat(val) ? val : undefined) : undefined;
+    if (name === "--format" && explicitFmt === undefined) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --format value ${val}`);
     }
-    const explicitFmt = name === "--format" && isOutputFormat(val) ? val : undefined;
     const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
     return {
```

---

### What's genuinely left (not patched — design/signature refactors, not targeted fixes)

1. **`VerbCommandOptions` god interface** (`surface/src/surface.types.ts`) — split into per-verb discriminated union when refactoring verb handlers.
2. **1-line forwarding modules** (`surface-io.wire.ts`, most of `surface-policy.wire.ts`, trivial wrappers in `archive.wire.ts` / `rpc-server.wire.ts`) — delete and re-export directly from `surface/src/index.ts`.
3. **Structured `verifySurfaceConformance` result** (`surface-verify.wire.ts`) — replace `readonly string[]` + `first.startsWith("cell ")` with typed drift entries.
4. **Local `runLifecycleCli` round-trip** (`cli/src/channel.wire.ts`) — skip encoding local flags into `TransportInvocationInput` just to re-parse them.
5. **Unimplemented contract obligations** — `sqlite-read.adapter.ts` / `sync-db.adapter.ts` should share the open DB handle once `sqlite-store.adapter.ts` exists; `dispatch.core.ts` stubs (`assertPreTurnPermitCore`, `evaluateDryRunWouldDenyCore`) must emit `E_PERMISSION_DENIED` (not `E_CONTRACT_VIOLATION`) for missing rights; `engine/src/webhook.wire.ts` should accept an entries getter to eliminate the reload restart window; `rpc-client.wire.ts` `blob-put` special case stays until control/transport RPC is unified.
6. **Note**: `dyffr-options.core.ts` now rejects `--env ""` / `--principal ""` instead of silently turning empty string into `undefined` (stricter, intended).
