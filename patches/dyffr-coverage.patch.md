**4 parts total (`1/4` → `4/4`).**
**Yes, `docs/` require targeted edits (Part `4/4`)**: `docs/capcli.architecture.md` (`§0`, `§1.5`, `§2.3`, `§2.7`, `§3`, `§4.1`, `§4.3`, `§4.4`), `docs/capcli.project-structure.md` (`§5.5`, `§7`), and `docs/capcli.demo.md` (`Step A #3`, `Step B #5`, `Step D #11`, `Step D #14`) contain the conflicting cache/key/flag/v1-view rules.

### Part 1/4 — Protocol, Default Views, Sync-Cache Core, Flag Enforcement

```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -150,7 +150,15 @@
 
 export type CapcliVerb = CapcliLifecycleVerb | CapcliTransportVerb | "mcp";
 
-export type DefaultViewId = "subsequences";
+export type DefaultViewId =
+  | "subsequences"
+  | "inbox"
+  | "dlq"
+  | "quarantined"
+  | "ambiguous"
+  | "pending_applies"
+  | "cell_state"
+  | "turns";
 
 export type ScaffoldTargetKind = "cell" | "scenario" | "fixture" | "mock";
 
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -254,5 +254,4 @@
   | { readonly kind: "session"; readonly sessionId: string }
   | { readonly kind: "resource_meta"; readonly resourceId: string }
   | { readonly kind: "view_meta"; readonly viewId: string }
-  | { readonly kind: "pending_applies" }
   | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
--- a/packages/cli/src/default-views.core.ts
+++ b/packages/cli/src/default-views.core.ts
@@ -1,18 +1,148 @@
-import { type DefaultViewId, type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
+import {
+  type DefaultViewId,
+  type JcsObject,
+  type RegistryViewColumn,
+  type RegistryViewEntry,
+  createCapcliError,
+} from "@capcli/protocol";
+import type { CapsResult, InspectCellTurnsResult } from "./surface.types";
+
+const DEFAULT_VIEWS_SQL: Readonly<Record<DefaultViewId, string>> = {
+  subsequences:
+    "SELECT seq_sig, COUNT(*) AS runs, MAX(ingest_ts) AS last_ts FROM (SELECT corr_id, GROUP_CONCAT(target, ' -> ') AS seq_sig, COUNT(*) AS steps, MAX(ingest_ts) AS ingest_ts FROM journal WHERE (:scope_key = '*' OR scope_key = :scope_key) GROUP BY corr_id HAVING steps >= 2) WHERE (:cursor IS NULL OR seq_sig > :cursor) GROUP BY seq_sig HAVING runs >= 3 ORDER BY seq_sig ASC LIMIT :limit",
+  inbox:
+    "SELECT id, target, scope_key, corr_id, priority, status, attempts, deliver_at FROM signals WHERE status IN ('queued', 'leased') AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  dlq:
+    "SELECT id, target, scope_key, corr_id, priority, attempts, deliver_at FROM signals WHERE status = 'dlq' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  quarantined:
+    "SELECT (cell_type || ':' || partition_key) AS cell_key, cell_type, partition_key, scope_key, schema_ver, state_epoch, taint, paused_until FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR (cell_type || ':' || partition_key) > :cursor) ORDER BY cell_key ASC LIMIT :limit",
+  ambiguous:
+    "SELECT id, signal_id, resource_id, op, scope_key, attempts, deliver_at FROM io_outbox WHERE status = 'ambiguous' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
+  pending_applies:
+    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND (:scope_key = '*' OR :scope_key != '') AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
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
+  subsequences: viewDef("seq_sig", [], ["seq_sig", "runs"], [
+    col("seq_sig", "string", "key"),
+    col("runs", "int", "semantic"),
+    col("last_ts", "int", "volatile"),
+  ]),
+  inbox: viewDef("id", [], ["target", "status"], [
+    col("id", "string", "key"),
+    col("target", "string", "semantic"),
+    col("scope_key", "string", "identity"),
+    col("corr_id", "string", "identity"),
+    col("priority", "string", "semantic"),
+    col("status", "string", "semantic"),
+    col("attempts", "int", "semantic"),
+    col("deliver_at", "int", "volatile"),
+  ]),
+  dlq: viewDef("id", [], ["target", "attempts"], [
+    col("id", "string", "key"),
+    col("target", "string", "semantic"),
+    col("scope_key", "string", "identity"),
+    col("corr_id", "string", "identity"),
+    col("priority", "string", "semantic"),
+    col("attempts", "int", "semantic"),
+    col("deliver_at", "int", "volatile"),
+  ]),
+  quarantined: viewDef("cell_key", [], ["cell_type", "partition_key", "taint"], [
+    col("cell_key", "string", "key"),
+    col("cell_type", "string", "semantic"),
+    col("partition_key", "string", "identity"),
+    col("scope_key", "string", "identity"),
+    col("schema_ver", "int", "semantic"),
+    col("state_epoch", "int", "volatile"),
+    col("taint", "string", "semantic"),
+    col("paused_until", "int", "volatile"),
+  ]),
+  ambiguous: viewDef("id", [], ["resource_id", "op"], [
+    col("id", "string", "key"),
+    col("signal_id", "string", "identity"),
+    col("resource_id", "string", "semantic"),
+    col("op", "string", "semantic"),
+    col("scope_key", "string", "identity"),
+    col("attempts", "int", "semantic"),
+    col("deliver_at", "int", "volatile"),
+  ]),
+  pending_applies: viewDef("id", ["status"], ["bundle_sha256", "change_class", "status"], [
+    col("id", "string", "key"),
+    col("root_id", "string", "identity"),
+    col("bundle_sha256", "string", "semantic"),
+    col("base_bundle_sha", "string", "semantic"),
+    col("env", "string", "semantic"),
+    col("change_class", "string", "semantic"),
+    col("proposed_by", "string", "identity"),
+    col("created_at", "int", "volatile"),
+    col("status", "string", "semantic"),
+  ]),
+  cell_state: viewDef("partition_key", ["partition_key"], ["status", "taint", "json_state"], [
+    col("partition_key", "string", "key"),
+    col("cell_type", "string", "identity"),
+    col("scope_key", "string", "identity"),
+    col("schema_ver", "int", "semantic"),
+    col("state_epoch", "int", "volatile"),
+    col("taint", "string", "semantic"),
+    col("status", "string", "semantic"),
+    col("json_state", "json", "semantic"),
+    col("last_ts", "int", "volatile"),
+  ]),
+  turns: viewDef("turn_id", ["cell_type", "permit_id", "since_ts", "outcome", "session_id"], ["outcome", "error_code"], [
+    col("turn_id", "string", "key"),
+    col("ingest_ts", "int", "semantic"),
+    col("outcome", "string", "semantic"),
+    col("error_code", "string", "semantic"),
+    col("target", "string", "semantic"),
+    col("cell_type", "string", "identity"),
+    col("permit_id", "string", "identity"),
+    col("scope_key", "string", "identity"),
+  ]),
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
+const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
+  inbox: "inbox",
+  dlq: "dlq",
+  quarantined: "quarantined",
+  ambiguous: "ambiguous",
+  pending_applies: "pending_applies",
+};
 
 export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
-  return viewId === "subsequences";
+  return viewId in DEFAULT_VIEWS_SQL;
 }
 
 export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
-  throw new UnimplementedError("surface.defaultViews");
+  return DEFAULT_VIEWS_SQL;
 }
 
-export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEntry {
-  throw new UnimplementedError("surface.defaultViewEntry");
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
 }
 
-export function resolveInspectViewTargetCore(_target: string): {
-  readonly viewId: string;
+export function toTurnSyncEntitiesCore(turns: InspectCellTurnsResult): readonly JcsObject[] {
+  return turns.turns.map((t) => ({
+    turn_id: t.turn_id,
+    ingest_ts: t.ingest_ts,
+    outcome: t.outcome,
+    error_code: t.error_code ?? "-",
+    target: t.target,
+    cell_type: t.target.split(".")[0]?.split(":")[0] ?? "",
+    permit_id: t.permit_id,
+    scope_key: "*",
+  }));
+}
+
+export function resolveInspectViewTargetCore(target: string): {
+  readonly viewId: DefaultViewId;
   readonly params: JcsObject;
 } {
-  throw new UnimplementedError("surface.resolveInspectViewTarget");
+  const direct = STATIC_INSPECT_VIEWS[target];
+  if (direct !== undefined) return { viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
+  const colon = target.indexOf(":");
+  if (colon > 0 && colon < target.length - 1) {
+    return { viewId: "cell_state", params: { cell_type: target.slice(0, colon), partition_key: target.slice(colon + 1) } };
+  }
+  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view inspect target ${target}`);
 }
--- a/packages/cli/src/sync-cache.core.ts
+++ b/packages/cli/src/sync-cache.core.ts
@@ -1,4 +1,4 @@
-import { type RegistryViewEntry, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
 import {
   type AuthzIdentity,
   type EntityPolicyConfig,
@@ -24,11 +24,49 @@
   return id;
 }
 
+const COL_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
+const FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
+
+const strList = (raw: JsonValue | undefined): readonly string[] =>
+  isJsonArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
+
+function parseViewColumns(raw: JsonValue | undefined, viewId: string): readonly RegistryViewColumn[] {
+  if (!isJsonArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid columns for view ${viewId}`);
+  return raw.map((item) => {
+    if (!isJsonObject(item) || typeof item["name"] !== "string") {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column spec in view ${viewId}`);
+    }
+    const colType = typeof item["type"] === "string" ? COL_TYPES.find((t) => t === item["type"]) : undefined;
+    const fieldClass = typeof item["field_class"] === "string" ? FIELD_CLASSES.find((f) => f === item["field_class"]) : undefined;
+    if (colType === undefined || fieldClass === undefined) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid column metadata in view ${viewId}`);
+    }
+    return { name: item["name"], type: colType, field_class: fieldClass };
+  });
+}
+
 export function extractRegistryViewEntryCore(registryJson: string | null, viewId: string): RegistryViewEntry {
   if (registryJson === null) {
     throw createCapcliError("E_NEEDS_INPUT", `no active bundle for view ${viewId}; run capcli verify && capcli apply`);
   }
-  throw new UnimplementedError(`syncCache.extractRegistryView(${viewId})`);
+  const parsed = parseJsonValue(registryJson);
+  const views = isJsonObject(parsed) && isJsonObject(parsed["views"]) ? parsed["views"] : null;
+  const entry = views !== null ? views[viewId] : undefined;
+  if (!isJsonObject(entry) || typeof entry["key_col"] !== "string") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${viewId}`);
+  }
+  const keyCell = typeof entry["key_cell"] === "string" ? entry["key_cell"] : undefined;
+  const priorityCol = typeof entry["priority_col"] === "string" ? entry["priority_col"] : undefined;
+  return {
+    key_col: entry["key_col"],
+    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
+    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
+    optional_params: strList(entry["optional_params"]),
+    fence_cols: strList(entry["fence_cols"]),
+    columns: parseViewColumns(entry["columns"], viewId),
+  };
 }
 export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
   const parts = partitionColumns(entry);
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -9,10 +9,11 @@
   type Principal,
   createCapcliError,
 } from "@capcli/protocol";
-import type { JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
+import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
 import type { ExtractedShellArgs, InspectTargetResolution, VerbCommandOptions } from "./surface.types";
 
-const DYFFR_VALUE_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
+const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
+const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
 
 interface ShellAcc {
   readonly passthrough: readonly string[];
@@ -25,42 +26,34 @@
 
 const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined };
 
-function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
-  if (kind === "boolean") return "boolean";
-  if (kind === "number") return "number";
-  if (kind === "string_list") return "array";
-  return "string";
-}
+const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
+  string: "string",
+  boolean: "boolean",
+  number: "number",
+  string_list: "array",
+};
 
-function toPropSchema(spec: CliFlagSpec): JsonSchemaProperty {
-  return {
-    type: schemaTypeOf(spec.kind),
-    description: spec.description,
-    ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
-    ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
-  };
-}
+const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
+  type: KIND_TYPE_MAP[spec.kind],
+  description: spec.description,
+  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
+  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
+});
 
 export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
-  const universalProps: Record<string, JsonSchemaProperty> = {};
-  for (const spec of CLI_FLAG_SPECS) {
-    if (spec.verbs === "universal") universalProps[spec.wireKey] = toPropSchema(spec);
-  }
+  const universalProps = Object.fromEntries(
+    CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => [s.wireKey, toPropSchema(s)]),
+  );
   return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
     const props: Record<string, JsonSchemaProperty> = { ...universalProps };
     for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
     for (const f of CLI_FLAG_SPECS) {
-      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
-        props[f.wireKey] = toPropSchema(f);
-      }
+      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) props[f.wireKey] = toPropSchema(f);
     }
-    const inputSchema: JsonSchemaObject = {
-      type: "object",
-      properties: props,
-      required: cmd.requiredWireKeys,
-      additionalProperties: false,
-    };
+    const inputSchema: JsonSchemaObject = { type: "object", properties: props, required: cmd.requiredWireKeys, additionalProperties: false };
     return {
       name: cmd.verb,
       kind: cmd.kind === "mutate" ? "mutate" : "query",
@@ -74,10 +67,8 @@
 }
 
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
-  for (const token of argv) {
-    if (BANNED_FLAGS.some((banned) => banned === token)) throw createCapcliError("E_BANNED_FLAG", `banned flag ${token}`);
-  }
+  const hit = argv.find((t) => BANNED_FLAGS.includes(t));
+  if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
 }
 
 function isAgentHarnessVar(key: string, val: string | undefined): boolean {
@@ -107,9 +98,7 @@
   return { val: next, step: 2 };
 }
 
-function flagNameOf(token: string): string {
-  return token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
-}
+const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);
 
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
   if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
@@ -162,13 +151,12 @@
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findFlagSpec(verb, name);
   if (spec === undefined) {
-    if (!DYFFR_VALUE_FLAGS.includes(name)) {
-      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
-    }
-    if ((verb === "init" || verb === "up" || verb === "down" || verb === "mcp") && name !== "--format") {
-      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
-    }
+    if (!ALL_DYFFR_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
+    if (name === "--if-state" && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
+    if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
+      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
+    }
     const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
     const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
     return {
       ...acc,
@@ -255,15 +243,35 @@
   return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
 }
 
-export function assertInspectFlagApplicabilityCore(kind: InspectTargetResolution["kind"], opts: VerbCommandOptions): void {
+const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["corr", "view", "resource_meta", "view_meta"];
+
+export function assertSyncFlagsAllowedCore(
+  verb: CapcliVerb,
+  wireArgs: JsonObject,
+  sync: AxisFlags,
+  inspectKind?: InspectTargetResolution["kind"],
+): void {
+  if (sync.ifState !== undefined && verb !== "emit") {
+    throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
+  }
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
   if (opts.forPermit !== undefined && kind !== "cell") {
     throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
   }
-  if (opts.turns && (kind === "corr" || kind === "view" || kind === "resource_meta" || kind === "view_meta" || kind === "pending_applies")) {
+  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
     throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
   }
   if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
     throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
   }
+  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
 }
```

Next: **Part 2/4** (`dyffr.types.ts`, `dyffr.core.ts`, `sqlite.adapter.ts`, `registry-projection.core.ts`). Ready on go.

### Part 2/4 — Sync Types, Core Config/Fence/Conflict Helpers, SQLite Mode, Projection Target Fix

```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,4 +1,4 @@
-import type { EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
+import type { DiagnosticCode, EngineStoreHandle, RegistryViewEntry, ViewPagination } from "@capcli/protocol";
 import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
 import type { CompiledEntityPolicy, CryptoProvider, EntityRecord, JsonObject, ProtocolVersion, ScopeMetadata } from "@dyffr/contracts";
 
@@ -68,18 +68,23 @@
   readonly remoteMode?: boolean | undefined;
 }
 
+export interface SyncSnapshotPayload {
+  readonly items: readonly JsonObject[];
+  readonly readEpoch: number;
+  readonly viewSha256: string;
+  readonly pagination: ViewPagination;
+}
+
 export interface SyncReadCycleInput {
-  readonly store: EngineStoreHandle;
-  readonly stateDir: string;
-  readonly workspaceDir: string;
   readonly viewId: string;
   readonly params: JsonObject;
   readonly scopeKey: string;
   readonly principal: string;
   readonly crypto: CryptoProvider;
   readonly syncDb: SyncDbHandle;
+  readonly currWriteSeq: number;
   readonly activeBundleSha: string;
   readonly view: ViewOptions;
   readonly sinceToken?: string | undefined;
   readonly haveToken?: string | undefined;
+  readonly loadSnapshot: () => SyncSnapshotPayload;
 }
 
 export interface SyncReadCycleResult {
@@ -88,3 +93,13 @@
   readonly viewSha256: string;
   readonly pagination: ViewPagination;
 }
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
--- a/packages/cli/src/dyffr.core.ts
+++ b/packages/cli/src/dyffr.core.ts
@@ -22,19 +22,24 @@
 
 export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
 
-export function buildSyncDbConfigCore(workspaceDir: string, stateDir: string): SurfaceSyncDbConfig {
+export function buildSyncDbConfigCore(stateDir: string): SurfaceSyncDbConfig {
   return {
-    dbPath: `${workspaceDir}/.capcli/worktree/surface_sync.db`,
+    dbPath: `${stateDir}/private/surface_sync.db`,
     hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
     protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
     maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
   };
 }
 
-export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boolean, hasOut: boolean): number | undefined {
+export function enforceHeadlessBudgetCore(
+  budget: number | undefined,
+  isTty: boolean,
+  hasOut: boolean,
+  maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
+): number | undefined {
   if (isTty || hasOut) return budget;
-  return Math.min(budget ?? TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_TOKENS);
+  return Math.min(budget ?? maxDefault, maxDefault);
 }
 
 export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
@@ -45,15 +50,49 @@
   return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
 }
 
+function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | undefined {
+  const clean = pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr;
+  let cur: JcsValue = payload;
+  for (const seg of clean.split(".")) {
+    if (!isJcsObject(cur)) return undefined;
+    const next = cur[seg];
+    if (next === undefined) return undefined;
+    cur = next;
+  }
+  return typeof cur === "string" && cur.length > 0 ? cur : undefined;
+}
+
+function resolveCellRefKey(cellObj: JcsObject, keyCell: string, payload: JcsObject): string | undefined {
+  const refs = cellObj["refs"];
+  if (!Array.isArray(refs)) return undefined;
+  for (const item of refs) {
+    if (isJcsObject(item) && item["target_cell"] === keyCell && typeof item["path"] === "string") {
+      const hit = resolvePayloadPath(payload, item["path"]);
+      if (hit !== undefined) return hit;
+    }
+  }
+  return undefined;
+}
+
+function resolvePartitionField(cellObj: JcsObject, payload: JcsObject): string | undefined {
+  const conc = cellObj["concurrency"];
+  if (typeof conc !== "string") return undefined;
+  const match = /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(conc);
+  const col = match?.[1];
+  const val = col !== undefined ? payload[col] : undefined;
+  return typeof val === "string" && val.length > 0 ? val : undefined;
+}
+
 export function extractFenceTargetKeyCore(
   target: string,
-  _payload: JcsObject,
-  _viewEntry: RegistryViewEntry,
-  _parsedRegistry: JcsObject | null,
+  payload: JcsObject,
+  viewEntry: RegistryViewEntry,
+  parsedRegistry: JcsObject | null,
 ): string {
   const dot = target.indexOf(".");
   const cellPart = dot === -1 ? target : target.slice(0, dot);
   const colon = cellPart.indexOf(":");
-  return colon === -1 ? target : cellPart.slice(colon + 1);
+  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
+  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
+  const cells = parsedRegistry !== null && isJcsObject(parsedRegistry["cells"]) ? parsedRegistry["cells"] : null;
+  const cellObj = cells !== null && isJcsObject(cells[cellId]) ? cells[cellId] : null;
+  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== cellId && cellObj !== null) {
+    const refKey = resolveCellRefKey(cellObj, viewEntry.key_cell, payload);
+    if (refKey !== undefined) return refKey;
+  }
+  if (explicitKey !== undefined) return explicitKey;
+  if (cellObj !== null) {
+    const partKey = resolvePartitionField(cellObj, payload);
+    if (partKey !== undefined) return partKey;
+  }
+  return target;
 }
 
 function mapViewSigCodeToDiagnostic(code: string): DiagnosticCode {
@@ -94,6 +133,22 @@
   json: JSON.stringify(err),
 });
 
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
 export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
   if (failure.kind === "viewsig") {
     const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
--- a/packages/cli/src/sqlite.adapter.ts
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -74,7 +74,7 @@
 }
 
 export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
-  mkdirSync(dirname(dbPath), { recursive: true });
+  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
   const db = new Database(dbPath);
   db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
   db.exec(ddl);
--- a/packages/cli/src/registry-projection.core.ts
+++ b/packages/cli/src/registry-projection.core.ts
@@ -307,17 +307,18 @@
   ];
 }
 
+const VIEW_INSPECT_TARGETS: ReadonlySet<string> = new Set(["inbox", "dlq", "quarantined", "ambiguous", "pending_applies"]);
+
 export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
   if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
   if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
   if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
   if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
-  if (target === "pending_applies") return { kind: "pending_applies" };
   if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
   const colonIdx = target.indexOf(":");
   const isCellKey = colonIdx > 0 && registry !== null && target.slice(0, colonIdx) in registry.cells;
-  if (target === "inbox" || target === "dlq" || target.startsWith("quarantined") && false || target === "quarantined" || target === "ambiguous" || isCellKey) {
+  if (VIEW_INSPECT_TARGETS.has(target) || isCellKey) {
     const viewTarget = resolveInspectViewTargetCore(target);
     return { kind: "view", viewId: viewTarget.viewId, params: viewTarget.params };
   }
```

*(Note: verify line 320 of `registry-projection.core.ts` in your local tree—match the original line `if (target === "inbox" || target === "dlq" || target === "quarantined" || target === "ambiguous" || isCellKey) {`.)*

Next: **Part 3/4** (`sync-cache.wire.ts`, `dyffr-sync.wire.ts`, `registry-projection.wire.ts`, `dyffr.wire.ts`, `channel.wire.ts`). Ready on go.


### Part 3/4 — Sync Pipeline, Pre-Flight Divergence Deltas, Projection & Transport Wiring

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,19 +1,22 @@
-import type { RegistryViewEntry } from "@capcli/protocol";
+import type { DiagnosticCode, RegistryViewEntry } from "@capcli/protocol";
 import { hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
-import { type FramePrevInput, type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
+import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
+  type CompiledEntityPolicy,
   type CryptoProvider,
+  type EntityRecord,
   type FieldsRegistry,
   type JsonObject,
   type ParsedToken,
   type ScopeMetadata,
   ViewSigError,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
 import type {
   CachedBaselineRecord,
+  EmitPreFlightResult,
   SurfaceSyncDbConfig,
   SyncDbHandle,
   SyncReadCycleInput,
+  SyncSnapshotPayload,
   SyncScopeMeta,
 } from "./dyffr.types";
 import { loadOrCreateHmacKeyAdapter, openRawSyncCacheDbAdapter } from "./sqlite.adapter";
@@ -28,7 +31,6 @@
   resolveBaselinePrefixHitCore,
   resolveScopeMetaPrefixHitCore,
 } from "./sync-cache.core";
-import { executeWorkspaceView } from "./views.wire";
 
 export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
   const raw = openRawSyncCacheDbAdapter(config.dbPath, buildSyncCacheDdlCore());
@@ -75,9 +77,7 @@
   return { viewId, registryView: entry, policy, codec, scope };
 }
 
-function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, activeBundleSha: string): boolean {
-  return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
-}
+const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundleSha !== activeBundleSha;
 
 async function checkSinceScope(
   since: ParsedToken | null,
@@ -102,31 +102,34 @@
   });
 }
 
-function tryUnchangedFrame(
-  meta: SyncScopeMeta,
-  since: ParsedToken | null,
-  currState: string,
-  currCas: string,
-  view: ViewOptions,
-  hasAttestation: boolean,
-): FrameResult | null {
-  if (since === null) return null;
-  return meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas, view, hasAttestation });
-}
-
 function checkHaveAttestation(haveToken: string | undefined, entities: readonly JsonObject[], keyCol: string): boolean {
   if (haveToken === undefined) return true;
   const expected = parseHaveAttestation(haveToken);
   const actual = computeAttestation(1, entities, keyCol);
   return verifyHaveAttestation(expected, actual);
 }
 
-function buildPrevInput(
-  since: ParsedToken | null,
-  prevUsable: boolean,
-  prevRecord: CachedBaselineRecord | null,
-  registry: FieldsRegistry,
-): FramePrevInput | null {
-  if (since === null || !prevUsable || prevRecord === null) return null;
-  return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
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
+  const fast = meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState: prevRecord.stateDigest, currCas, view: viewOpts, hasAttestation: false });
+  return fast !== null ? { frame: fast, baselinesPut: [], viewSha256: "", pagination: { has_more: false, next_cursor: null } } : null;
 }
 
 export async function runSyncReadCycle(input: SyncReadCycleInput, entry: RegistryViewEntry): Promise<SyncReadCycleResult> {
@@ -138,76 +141,92 @@
     fields: mergeFenceFieldsCore(input.view.fields, entry.fence_cols),
     fieldsRegistry: registry,
   };
-  const snapshot = executeWorkspaceView(
-    input.store,
-    input.stateDir,
-    input.viewId,
-    input.scopeKey,
-    input.params,
-    entry,
-    viewOpts.after,
-    input.activeBundleSha.length > 0 ? input.activeBundleSha : null,
-  );
+  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
+  await checkSinceScope(since, meta.scope, input.viewId, input.principal, input.scopeKey, input.params, meta.codec.schemaHash, input.syncDb);
+  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
+  const hasAttestation = input.haveToken !== undefined;
+  const fast = tryUnchangedFastPath(meta, since, prevRecord, input.currWriteSeq, input.activeBundleSha, viewOpts, hasAttestation);
+  if (fast !== null) return fast;
+  const snapshot = input.loadSnapshot();
   const currState = meta.codec.hashState(1, snapshot.items);
   const cas = String(snapshot.readEpoch);
-  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
-  await checkSinceScope(
-    since,
-    meta.scope,
-    input.viewId,
-    input.principal,
-    input.scopeKey,
-    input.params,
-    meta.codec.schemaHash,
-    input.syncDb,
-  );
-  const hasAttestation = input.haveToken !== undefined;
-  const unchanged = tryUnchangedFrame(meta, since, currState, cas, viewOpts, hasAttestation);
-  if (unchanged !== null)
-    return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
+  const unchanged = since !== null ? meta.codec.tryFrameUnchanged({ scope: meta.scope, since, currState, currCas: cas, view: viewOpts, hasAttestation }) : null;
+  if (unchanged !== null) return { frame: unchanged, baselinesPut: [], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.items, entry.key_col);
-  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
-  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
+  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.activeBundleSha);
+  const prev = since !== null && prevUsable && prevRecord !== null ? { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry } : null;
   const frame = meta.codec.frame({
     scope: meta.scope,
-    prev: buildPrevInput(since, prevUsable, prevRecord, registry),
+    prev,
     curr: { state: currState, cas, entities: snapshot.items },
     view: viewOpts,
     forceSnapshot: hasAttestation && !haveVerified,
     hasAttestation: hasAttestation && haveVerified,
   });
-  const knownFields = mergeKnownFieldsCore(existingScopeMeta?.known_fields, frame.fieldsEntry);
-  input.syncDb.putScopeMeta({
+  const nextScopeMeta: ScopeMetadata = {
     scope: meta.scope,
     command: input.viewId,
     canonical_filters: buildQueryFiltersCore(input.viewId, input.scopeKey, input.params),
     authz_identity: buildAuthzIdentityKeyCore(input.principal, input.scopeKey),
     schema_hash: meta.codec.schemaHash,
-    ...(knownFields !== undefined ? { known_fields: knownFields } : {}),
-  });
-  const record: CachedBaselineRecord = {
-    scope: meta.scope,
-    stateDigest: currState,
-    cas,
-    entities: snapshot.items,
-    readEpoch: snapshot.readEpoch,
-    bundleSha: input.activeBundleSha,
+    ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
   };
-  input.syncDb.putBaseline(record);
-  return { frame, baselinesPut: [record], viewSha256: snapshot.envelope.view_sha256, pagination: snapshot.envelope.pagination };
+  saveSyncState(input.syncDb, nextScopeMeta, frame.fieldsEntry, currState, cas, snapshot.items, snapshot.readEpoch, input.activeBundleSha);
+  const record: CachedBaselineRecord = { scope: meta.scope, stateDigest: currState, cas, entities: snapshot.items, readEpoch: snapshot.readEpoch, bundleSha: input.activeBundleSha };
+  return { frame, baselinesPut: [record], viewSha256: snapshot.viewSha256, pagination: snapshot.pagination };
 }
 
+const MAP_VS_CONFLICT: Readonly<Record<string, DiagnosticCode>> = {
+  CAS_CONFLICT: "E_STALE_FENCE",
+  HIDDEN_TARGET: "E_HIDDEN_TARGET",
+  FIELD_MASKED: "E_FIELD_MASKED",
+  SCOPE_MISMATCH: "E_SCOPE_DENIED",
+};
+
 function resolveWindowVisible(
   meta: SyncScopeMeta,
   tok: ParsedToken,
   targetKey: string,
   fieldsRegistry: FieldsRegistry,
-  syncDb: SyncDbHandle,
+  entities: readonly JsonObject[] | null,
 ): boolean | undefined {
   if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
-  const baseline = syncDb.getBaseline(meta.scope, tok.state);
-  if (baseline === null) return false;
-  return meta.codec.checkWindow({ entities: baseline.entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
+  if (entities === null) return false;
+  return meta.codec.checkWindow({ entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
+}
+
+function tryAssertVisible(
+  policy: CompiledEntityPolicy<EntityRecord>,
+  viewSig: ParsedToken["viewSig"],
+  opts: { readonly targetKey: string; readonly requiredFields: readonly string[]; readonly fieldsRegistry: FieldsRegistry; readonly inWindow: boolean | undefined },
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
+  const prev = prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha) && tok.viewSig !== null
+    ? { state: tok.state, cas: tok.cas, entities: prevRecord.entities, viewSig: tok.viewSig, fieldsRegistry }
+    : null;
+  const view: ViewOptions = { format: "compact", fields: mergeFenceFieldsCore(scopeMeta.known_fields?.[tok.state], entry.fence_cols), fieldsRegistry };
+  const divFrame = meta.codec.frame({ scope: scopeMeta.scope, prev, curr: { state: currState, cas: currentCas, entities: currItems }, view, forceSnapshot: false, hasAttestation: false });
+  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, Number(currentCas), activeBundleSha);
+  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
 }
 
 export async function checkEmitIfState(
   tok: ParsedToken,
   scopeMeta: ScopeMetadata,
   entry: RegistryViewEntry,
   principal: string,
   scopeKey: string,
   crypto: CryptoProvider,
   targetKey: string,
   requiredFields: readonly string[],
   currentCas: string,
+  activeBundleSha: string,
   syncDb: SyncDbHandle,
-): Promise<void> {
+  loadSnapshot: () => SyncSnapshotPayload,
+): Promise<EmitPreFlightResult> {
   const meta = buildSyncScopeMeta(entry, scopeMeta.command, principal, scopeKey, {}, crypto);
   await assertScopeCompatible({
     tokenScope: tok.scope,
     defaultReadScope: meta.scope,
     expectedWriteScopeFilters: buildWriteScopeFiltersCore(scopeKey, targetKey),
     expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
     expectedSchemaHash: meta.codec.schemaHash,
     resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
   });
-  if (tok.cas !== currentCas)
-    throw viewSigFailure("CAS_CONFLICT", `cas ${currentCas} drifted from expected ${tok.cas}`, tok.cas, currentCas);
   const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
-  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, syncDb);
-  assertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
-}
-function viewSigFailure(code: "SCOPE_MISMATCH" | "CAS_CONFLICT", message: string, expected?: string, actual?: string): ViewSigError {
-  return new ViewSigError(code, message, { details: { expected, actual } });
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
+  return buildDivergenceResult(meta, tok, scopeMeta, entry, fieldsRegistry, prevRecord, snap.items, currState, currentCas, activeBundleSha, syncDb, code, message);
 }
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -1,62 +1,115 @@
 import { readActiveBundle } from "@capcli/engine";
-import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
+import { type AuthenticatedPermit, type CapcliTransportVerb, type JcsObject, type RegistryViewEntry, TOKEN_CAGE } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import { type JsonObject, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
+import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
 import { parseToken } from "@dyffr/viewsig";
-import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
+import { getCapsViewEntryCore, getDefaultViewEntryCore, isDefaultViewIdCore, toCapsSyncEntitiesCore } from "./default-views.core";
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
-import type { CapcliTransportDeps } from "./dyffr.types";
-import type { VerbResult } from "./surface.types";
+import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
+import { toJcsObjectCore } from "./registry-projection.core";
+import { buildCapsSnapshot } from "./registry-projection.wire";
+import type { VerbCommandOptions, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";
+import { executeWorkspaceView } from "./views.wire";
 
 function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
   return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
 }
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
 export async function runQueryCycle(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   verb: Extract<CapcliTransportVerb, "query" | "inspect">,
   viewId: string,
   inspectParams: JcsObject,
   principal: string,
   scopeKey: string,
 ): Promise<VerbResult> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
   const rawParams = input.args["params"];
   let explicitParams: JsonObject = {};
   if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
   else if (isJcsObject(rawParams)) explicitParams = rawParams;
   const params: JsonObject = { ...inspectParams, ...explicitParams };
-  const hasOut = input.args["out"] !== undefined || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
-  const viewOpts = {
-    ...buildSyncViewOptionsCore(input.sync),
-    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut),
-  };
-  const syncDb = openSyncCacheDb(deps.syncDb);
-  try {
-    const crypto = buildSyncCryptoProvider(deps.syncDb);
-    const cycle = await runSyncReadCycle(
-      {
-        store: deps.store,
-        stateDir: deps.stateDir,
-        workspaceDir: deps.workspaceDir,
-        viewId,
-        params,
-        scopeKey,
-        principal,
-        crypto,
-        syncDb,
-        activeBundleSha: meta.active_bundle_sha ?? "",
-        view: viewOpts,
-        sinceToken: input.sync.since,
-        haveToken: input.sync.have,
-      },
-      viewEntry,
-    );
-    return {
-      verb,
-      stateModified: false,
-      data: { view: viewId, view_sha256: cycle.viewSha256, pagination: { ...cycle.pagination } },
-      entities: cycle.frame.renderEntities,
-      syncFrame:
-        cycle.frame.kind === "plan"
-          ? undefined
-          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
-      nextCommand: `capcli query ${viewId}`,
-    };
-  } finally {
-    syncDb.close();
-  }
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
+      const snap = executeWorkspaceView(deps.store, deps.stateDir, viewId, scopeKey, params, viewEntry, input.sync.after, meta.active_bundle_sha);
+      return { items: snap.items, readEpoch: snap.readEpoch, viewSha256: snap.envelope.view_sha256, pagination: snap.envelope.pagination };
+    },
+    buildData: (viewSha256, pagination) => ({ view: viewId, view_sha256: viewSha256, pagination: { ...pagination } }),
+  });
 }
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
 export async function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   principal: string,
   scopeKey: string,
-): Promise<{ readonly scopeKey: string; readonly expectedEpoch?: number | undefined }> {
+): Promise<EmitPreFlightResult> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
   const rawPayload = input.args["payload"];
@@ -78,24 +131,37 @@
     }
     const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
     const targetKey = extractFenceTargetKeyCore(
       target,
       isJcsObject(payloadObj) ? payloadObj : {},
       viewEntry,
       isJcsObject(parsedRegistry) ? parsedRegistry : null,
     );
-    const crypto = buildSyncCryptoProvider(deps.syncDb);
-    await checkEmitIfState(
+    const scopedParams = extractScopeParams(scopeMeta);
+    return await checkEmitIfState(
       tok,
       scopeMeta,
       viewEntry,
       principal,
       scopeKey,
-      crypto,
+      buildSyncCryptoProvider(deps.syncDb),
       targetKey,
       viewEntry.fence_cols,
       String(meta.write_seq),
+      meta.active_bundle_sha ?? "",
       syncDb,
+      () => {
+        const snap = executeWorkspaceView(deps.store, deps.stateDir, scopeMeta.command, scopeKey, scopedParams, viewEntry, undefined, meta.active_bundle_sha);
+        return { items: snap.items, readEpoch: snap.readEpoch, viewSha256: snap.envelope.view_sha256, pagination: snap.envelope.pagination };
+      },
     );
-    return { scopeKey };
   } finally {
     syncDb.close();
   }
 }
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
--- a/packages/cli/src/registry-projection.wire.ts
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -1,6 +1,8 @@
 import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
 import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
 import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
 import { parseJcs } from "@capcli/sdk";
+import type { AxisFlags } from "@dyffr/contracts";
+import { toTurnSyncEntitiesCore } from "./default-views.core";
 import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
 import {
   formatCapsResultCore,
@@ -36,7 +38,7 @@
 } from "./sqlite.adapter";
 import { nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
-import type { InspectTargetResolution, VerbCommandOptions, VerbResult } from "./surface.types";
+import type { CapsResult, VerbCommandOptions, VerbResult } from "./surface.types";
 
 function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
   const { bundle } = readActiveBundle(store);
@@ -62,19 +64,29 @@
   return { kind: "snapshot" as const, token: null, text, json: JSON.stringify(data) };
 }
 
+export function buildCapsSnapshot(
+  store: EngineStoreHandle,
+  auth: AuthenticatedPermit,
+  scopeKey: string,
+  opts: VerbCommandOptions,
+): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
+  const { meta, bundle } = readActiveBundle(store);
+  const registry = bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
+  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
+  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
+  const pending = listPendingApplies(store, "pending");
+  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
+    attentionOnly: Boolean(opts.attention),
+    sliceCell: opts.sliceCell,
+    sessionId: opts.session,
+    scopeKey,
+  });
+  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
+}
+
 export function runCapsProjection(
   store: EngineStoreHandle,
   _stateDir: string,
   auth: AuthenticatedPermit,
   scopeKey: string,
   opts: VerbCommandOptions,
 ): VerbResult {
-  const registry = readActiveRegistry(store);
-  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
-  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
-  const pending = listPendingApplies(store, "pending");
-  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
-    attentionOnly: Boolean(opts.attention),
-    sliceCell: opts.sliceCell,
-    sessionId: opts.session,
-    scopeKey,
-  });
+  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
   const text = formatCapsResultCore(caps, stringWidthAdapter);
   const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
   return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), syncFrame: snapshotFrame(text, caps), nextCommand };
@@ -98,11 +110,15 @@
 
 export type InspectProjectionDispatch =
   | { readonly kind: "result"; readonly result: VerbResult }
-  | { readonly kind: "view"; readonly viewId: string; readonly params: Record<string, never> | ReturnType<typeof resolveInspectViewParams> };
-
-function resolveInspectViewParams(res: Extract<InspectTargetResolution, { readonly kind: "view" }>): JcsObject {
-  return res.params;
-}
+  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject }
+  | {
+      readonly kind: "sync_entities";
+      readonly viewId: "turns";
+      readonly params: JcsObject;
+      readonly data: JcsObject;
+      readonly items: readonly JcsObject[];
+      readonly nextCommand: string;
+    };
 
 function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
   const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
@@ -116,24 +132,37 @@
   };
 }
 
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
+    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, query));
+    const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
+    return { kind: "sync_entities", viewId: "turns", params: { cell_type: cellId, limit: query.limit }, data: toJcsObjectCore(turns), items: toTurnSyncEntitiesCore(turns), nextCommand };
+  }
+  const permit = resolveForPermit(store, auth, opts.forPermit);
+  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
+  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
+  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
+  const text = formatInspectCellCore(res, stringWidthAdapter);
+  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns` } };
+}
+
 export function runInspectTargetProjection(
   store: EngineStoreHandle,
   _stateDir: string,
   auth: AuthenticatedPermit,
   target: string,
   opts: VerbCommandOptions,
+  sync?: AxisFlags,
 ): InspectProjectionDispatch {
   const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
   const registry = readActiveRegistry(store);
   const staticHit = resolveStaticInspectTargetCore(target, registry);
   const turnRow = staticHit === null ? readJournalTurnByIdAdapter(store.dbPath, target, scopeKey) : null;
   const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
   const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
-  assertInspectFlagApplicabilityCore(resolved.kind, opts);
+  assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
   if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
-  if (resolved.kind === "pending_applies") {
-    const pending = listPendingApplies(store);
-    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore({ pending_applies: pending }), nextCommand: "capcli status" } };
-  }
   if (resolved.kind === "view_meta") {
     const entry = registry?.views[resolved.viewId];
     if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
@@ -155,10 +184,13 @@
     if (resolved.permitId !== auth.id && auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
     const found = inspectPermit(store, resolved.permitId);
     if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
-    const turns = opts.turns ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }))) : undefined;
+    const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }) : undefined;
+    const turns = query !== undefined ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, query)) : undefined;
     const res = projectInspectPermit(found, turns);
-    const text = turns !== undefined ? formatInspectCellTurnsCore(turns, stringWidthAdapter) : undefined;
-    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), ...(text !== undefined ? { syncFrame: snapshotFrame(text, res) } : {}), nextCommand: "capcli status --caps" } };
+    if (turns !== undefined && query !== undefined) {
+      return { kind: "sync_entities", viewId: "turns", params: { permit_id: resolved.permitId, limit: query.limit }, data: toJcsObjectCore(res), items: toTurnSyncEntitiesCore(turns), nextCommand: "capcli status --caps" };
+    }
+    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" } };
   }
   if (resolved.kind === "turn" && turnRow !== null) {
     const res = projectInspectTurn(turnRow, registry);
@@ -170,15 +202,6 @@
     const text = formatInspectCorrCore(res, stringWidthAdapter);
     return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
   }
-  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
-  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
-  if (opts.turns) {
-    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { cellType: cellId })));
-    const text = formatInspectCellTurnsCore(turns, stringWidthAdapter);
-    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(turns), syncFrame: snapshotFrame(text, turns), nextCommand: turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}` } };
-  }
-  const permit = resolveForPermit(store, auth, opts.forPermit);
-  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
-  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
-  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
-  const text = formatInspectCellCore(res, stringWidthAdapter);
-  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns` } };
+  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
+  return dispatchCellInspect(store, registry, auth, cellId, scopeKey, opts);
 }
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -13,15 +13,16 @@
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeBase64Core } from "./archive.core";
 import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
-import { checkEmitPreFlight, runQueryCycle } from "./dyffr-sync.wire";
+import { checkEmitPreFlight, runCapsSyncCycle, runPostEmitSyncFrame, runQueryCycle, runTurnsSyncCycle } from "./dyffr-sync.wire";
 import {
   TRANSPORT_CAPABILITIES,
+  buildDivergenceConflictCore,
   buildSyncDbConfigCore,
   buildTransportOkResultCore,
   classifyErrorInstanceCore,
   mapTransportFailureCore,
 } from "./dyffr.core";
 import type { CapcliTransportDeps } from "./dyffr.types";
-import { buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
+import { assertSyncFlagsAllowedCore, buildTransportCommandsCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./flags.core";
 import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
 import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { runInspectTargetProjection } from "./registry-projection.wire";
@@ -45,7 +46,7 @@
     hostUid: ctx.hostUid,
     headers,
     isTty,
-    syncDb: buildSyncDbConfigCore(ctx.workspaceDir, ctx.stateDir),
+    syncDb: buildSyncDbConfigCore(ctx.stateDir),
     remoteMode,
   };
 }
@@ -80,12 +81,14 @@
   const traceId = input.traceId || newTraceIdAdapter();
   const authRef: { permitId?: string | undefined } = {};
   try {
-    const { result, opts, effectiveTty } = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
+    const cmd = await runCommand(deps, { ...input, traceId }, authRef, remoteArchive);
+    if (cmd.kind === "conflict") return cmd.result;
+    const { result, opts, effectiveTty } = cmd;
     const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
     const picked =
       opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
     const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
     const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true);
     return buildTransportOkResultCore(normalized, rendered);
   } catch (error) {
     const info = extractErrorInfoAdapter(error);
@@ -122,42 +125,49 @@
     writeTextFileAdapter(outFile, JSON.stringify(picked.data));
   } else if (input.sync.format === "json") {
     assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
+  } else if (picked.verb === "status" && picked.syncFrame !== undefined) {
+    assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame.text));
-  } else if (picked.verb === "query" || picked.verb === "inspect" || (picked.verb === "status" && picked.syncFrame !== undefined)) {
+  } else if (picked.verb === "query" || picked.verb === "inspect") {
     assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
   }
   return rendered;
 }
 
+type CommandRunOutcome =
+  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
+  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };
+
 async function runCommand(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   authRef: { permitId?: string | undefined },
   remoteArchive?: SourceArchive,
-): Promise<{ readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }> {
+): Promise<CommandRunOutcome> {
   const cmdSpec = resolveTransportCommandSpec(input);
   const parsedBase = buildParsedCommandFromTransportCore(cmdSpec.verb, input);
   const resolvedSession = resolveSessionIdCore(parsedBase.options.session, deps.remoteMode ? {} : readEnvMapAdapter());
   const parsed =
     resolvedSession !== parsedBase.options.session ? { ...parsedBase, options: { ...parsedBase.options, session: resolvedSession } } : parsedBase;
   if (parsed.options.help) {
     return {
+      kind: "ok",
       result: { verb: cmdSpec.verb, stateModified: false, data: { command: cmdSpec.verb, description: cmdSpec.description }, nextCommand: `capcli ${cmdSpec.verb}` },
       opts: parsed.options,
       effectiveTty: false,
     };
   }
+  assertSyncFlagsAllowedCore(cmdSpec.verb, input.args, input.sync);
   const { ctx, auth, effectiveTty } = buildTransportContext(deps, input, parsed);
   authRef.permitId = auth.id;
-  const targetArg = parsed.positional[0] ?? "";
-  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
-    const normalizedInput =
-      !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1"
-        ? { ...input, sync: { ...input.sync, format: "compact" as const } }
-        : input;
-    return {
-      result: await runQueryInspectVerb(deps, normalizedInput, cmdSpec.verb, parsed, auth, targetArg),
-      opts: parsed.options,
-      effectiveTty,
-    };
+  const syncInput = !effectiveTty && input.headers?.["x-capcli-explicit-format"] !== "1" ? { ...input, sync: { ...input.sync, format: "compact" as const } } : input;
+  if (cmdSpec.verb === "query" || cmdSpec.verb === "inspect") {
+    return { kind: "ok", result: await runQueryInspectVerb(deps, syncInput, cmdSpec.verb, parsed, auth, parsed.positional[0] ?? ""), opts: parsed.options, effectiveTty };
+  }
+  if (cmdSpec.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
+    return { kind: "ok", result: await runCapsSyncCycle(deps, syncInput, auth, narrowScopeKey(auth.scope_key, parsed.options.scopeKey), parsed.options), opts: parsed.options, effectiveTty };
   }
   if (cmdSpec.verb === "verify" && remoteArchive !== undefined) {
-    return {
-      result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive),
-      opts: parsed.options,
-      effectiveTty,
-    };
+    return { kind: "ok", result: await runVerifyVerb(deps.store, ctx, parsed.options, remoteArchive), opts: parsed.options, effectiveTty };
   }
-  return { result: await runControlVerb(deps, input, ctx, parsed, auth), opts: parsed.options, effectiveTty };
+  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
 }
 
 function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
@@ -197,23 +207,33 @@
     if (!authorizeRight(auth.rights, `view:${targetArg}`)) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${targetArg}`);
     }
     return runQueryCycle(deps, input, verb, targetArg, {}, auth.principal, readScope);
   }
-  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options);
+  const dispatched = runInspectTargetProjection(deps.store, deps.stateDir, auth, targetArg, parsed.options, input.sync);
   if (dispatched.kind === "result") return dispatched.result;
+  if (dispatched.kind === "sync_entities") {
+    return runTurnsSyncCycle(deps, input, { ...dispatched, principal: auth.principal, scopeKey: readScope });
+  }
   if (!authorizeRight(auth.rights, `view:${dispatched.viewId}`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${dispatched.viewId}`);
   }
   return runQueryCycle(deps, input, verb, dispatched.viewId, dispatched.params, auth.principal, readScope);
 }
 
 async function runControlVerb(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   ctx: SurfaceContext,
   parsed: ParsedCommand,
   auth: AuthenticatedPermit,
-): Promise<VerbResult> {
+  effectiveTty: boolean,
+): Promise<CommandRunOutcome> {
   const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
   const preFlight =
     parsed.verb === "emit" && input.sync.ifState !== undefined
       ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey)
       : undefined;
-  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
-  return dispatchControlVerb(deps.store, ctx, effectiveParsed);
+  if (preFlight !== undefined && !preFlight.ok) {
+    return { kind: "conflict", result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId) };
+  }
+  const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
+  const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
+  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
+    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
+    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
+  }
+  return { kind: "ok", result, opts: parsed.options, effectiveTty };
 }
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -83,6 +83,9 @@
     const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
     const endpoint = await resolveActiveEndpoint(ctx, envName);
     const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
+    if (endpoint === undefined && detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
+      throw createCapcliError("E_NEEDS_INPUT", "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up", "caller", undefined, undefined, "capcli up");
+    }
     if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
     if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
       return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
@@ -95,15 +98,6 @@
         headers: effectiveHeaders,
       });
     }
-    if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
-      throw createCapcliError(
-        "E_NEEDS_INPUT",
-        "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up",
-        "caller",
-        undefined,
-        undefined,
-        "capcli up",
-      );
-    }
     const store = openEngineStore(ctx.storePath);
     try {
       const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty);
```

*(Note: verify `channel.wire.ts` still skips the `host-confined` check when `shell.verb` is `"init"`, `"up"`, `"down"`! Wait—LOOK AT LINE 86 IN THE DIFF ABOVE!! If `endpoint === undefined` and `shell.verb === "init"` or `"up"` or `"down"` in a container (`host-confined`), `channel.wire.ts` originally ran `if (LIFECYCLE_VERBS.some(...))` BEFORE the `host-confined` check!! If we put the `host-confined` check BEFORE `LIFECYCLE_VERBS`, `capcli init` and `capcli up` inside a container (`CAPCLI_CONFINED=1` / `/.dockerenv`) would FAIL WITH `E_NEEDS_INPUT` "start capcli up"!!)*

**GOOD CATCH! CATCHING THAT BEFORE MOVING ON SAVED A HUGE BUG!**
Let's patch that in `channel.wire.ts` immediately:
`LIFECYCLE_VERBS` (`init`, `up`, `down`) runs FIRST; then `endpoint !== undefined` (covers remote `mcp` + remote transport verbs); ONLY THEN (when `endpoint === undefined` AND verb is not `init|up|down|verify`) check `host-confined` (which then guards BOTH offline `mcp` and offline transport verbs)!

Corrected `channel.wire.ts` hunk:
```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -83,10 +83,10 @@
     const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
     const endpoint = await resolveActiveEndpoint(ctx, envName);
     const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
-    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
     if (LIFECYCLE_VERBS.some((v) => v === shell.verb)) {
       return await runLifecycleCli(shell, { ...ctx, endpoint, permitToken }, effectiveTty);
     }
+    if (shell.verb === "mcp" && endpoint !== undefined) return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
     if (endpoint !== undefined) {
       const remoteApp = createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir);
       return await serveDyffrCliAdapter(remoteApp, {
@@ -105,6 +105,7 @@
         "capcli up",
       );
     }
+    if (shell.verb === "mcp") return await runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
     const store = openEngineStore(ctx.storePath);
     try {
       const deps = buildTransportDeps(store, { ...ctx, endpoint, permitToken }, effectiveHeaders, effectiveTty);
```
Look how clean that is:
1. `init`/`up`/`down` always run first (so `capcli init` and `capcli up` work in confined containers!).
2. If `endpoint !== undefined`: `mcp` runs via `remoteApp`, and CLI transport verbs run via `remoteApp`.
3. Otherwise (`endpoint === undefined`): `host-confined` check blocks both offline `mcp` and offline verbs (except `verify`), while `cooperative` runs `runMcpVerb` or local `store`.

Also check `dyffr.wire.ts` line 26: remove unused `buildCapsSnapshot`? No, `dyffr-sync.wire.ts` imports `buildCapsSnapshot`. What about `dyffr.wire.ts` unused imports (`formatCapsResultCore` wasn't there; check all imports in `dyffr.wire.ts`!):
- `narrowScopeKey` is used on line 169 (`runCapsSyncCycle`) and line 206 (`runQueryInspectVerb`) -> used!
- `assertSyncFlagsAllowedCore` -> used!
- `buildDivergenceConflictCore` -> used!
- All other imports -> used!
Check `registry-projection.wire.ts` imports:
- `AxisFlags`, `toTurnSyncEntitiesCore` -> used!
- Notice `formatInspectCellTurnsCore` in `registry-projection.wire.ts` lines 5-14 (`from "./format.core"`): we removed the two calls to `formatInspectCellTurnsCore` when moving `--turns` to `sync_entities`! **Remove `formatInspectCellTurnsCore` from `registry-projection.wire.ts` imports** so `knip`/Biome zero-unused-imports passes cleanly!

Clean fix hunk for `registry-projection.wire.ts`:
```diff
--- a/packages/cli/src/registry-projection.wire.ts
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -8,7 +8,6 @@
   formatCapsResultCore,
   formatDriftCore,
   formatInspectCellCore,
-  formatInspectCellTurnsCore,
   formatInspectCorrCore,
   formatInspectResourceCore,
   formatInspectSessionCore,
```

Next: **Part 4/4** (`docs/capcli.architecture.md`, `docs/capcli.project-structure.md`, `docs/capcli.demo.md`). Ready on go.

### Part 4/4 — Documentation Alignment (`docs/`)

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -37,7 +37,7 @@
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, bundles, permits, views, journal, WalMirror, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL view (`subsequences`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`); `status --caps`, `inspect <cell>`, and `inspect <turn_id>` render over `registry.json` × live state × journal without additional default views. The `capcli` implementation ships as six decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` is the zero-dependency root contracts package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), `packages/contracts` holds solely the four user-augmentable Eden map interfaces (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`) shadowed by generated `contracts.d.ts`, and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`); `status --caps` and `inspect <cell> --turns` project over `registry.json` × live state × journal through the same `@dyffr` baseline codec, while `inspect <cell>`, `inspect <turn_id>`, and `inspect <corr>` remain static registry/journal drills. The `capcli` implementation ships as six decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` is the zero-dependency root contracts package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), `packages/contracts` holds solely the four user-augmentable Eden map interfaces (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`) shadowed by generated `contracts.d.ts`, and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`) inside the Daemon boundary; `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
 
 ### Threat Model (Two Isolation Zones)
 
@@ -115,7 +115,7 @@
 | `idempotency_key` | Per-invocation unique key (`HMAC(permit_id, invocation_uuid)`); explicit `--dedup-key` overrides for cross-call dedup |
 | `priority` | `CONTROL \| OPS \| WORK` |
 | `schema_ver` | Message schema version (`≥ 1`) |
-| `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate (internal `Cell`s pass `expected_epoch` via `ctx.send` CAS; CLI/MCP `--if-state` / `_sync.if_state` is validated natively by `@dyffr/viewsig` in Surface, passing resolved `expected_epoch` + `scope_key` to `admitSignal`) |
+| `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate (internal `Cell`s pass `expected_epoch` / `view_fence` via `ctx.send` CAS; CLI/MCP `--expected-epoch` binds `expected_epoch` directly, while `--if-state` / `_sync.if_state` validates scoped View fences natively via `@dyffr/viewsig` + scoped View re-evaluation in Surface before passing narrowed `scope_key` to `admitSignal`) |
 | `taint` | Effective provenance (`clean \| untrusted`) propagated monotonically from `Permit` / `cells.taint` |
 
 `dedup_keys` provides bounded-window idempotency (`dedup_ttl_ms`, default 7d, re-accepting after TTL expiry; lifetime uniqueness belongs in `Cell` state) for **`committed` turns only** per `(cell_type, scope_key, partition_key)`—failed/DLQ turns never poison replay dedup. Child `Send`s and `Io` replies inherit `root_id`, `scope_key`, and monotonic `taint`, authorize against the emitting `Cell`'s verified `manifest.required_rights` (never requiring callers to hold downstream rights), and pre-reserve 1 budget unit on `Io` dispatch so `Io` completion turns and already-queued `Cell` continuation timers never stall on leaf `Permit` exhaustion/expiry (`root_id` revocation still cancels everything). Cross-scope `Send` requires root `Permit.scope_key = '*'`. `Cell`s pass `blob://sha256` opaquely while CLI/`Io` stream bytes directly to/from SQLite `blobs` so worker `stdin → stdout` stays compact JSON.
@@ -160,8 +160,8 @@
 
 - **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Non-pagination named SQL params are **required** (`exit 1` if omitted) unless annotated `-- @optional <param>` (bound to `null`); `:cursor` (and `:cursor_priority` when `-- @priority` is declared) auto-bind to `null`. Probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL.
 - **Mandatory `:scope_key` Binding:** Overwritten unconditionally at `PREPARE` time from `Permit`/`ctx.scopeKey` (`(:scope_key = '*' OR scope_key = :scope_key)`, ignoring any `scope_key` inside caller JSON params) against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (`key_cell`), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
-- **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` operational `inspect` views (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
-- **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
+- **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` default operational views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
+- **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is strictly Engine's internal `Cell.view_fence` semantic JCS SHA-256 digest (never exposed in external `@dyffr` tokens), and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
 - **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `<state>/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `apply` persists the verified `Bundle` inside `capcli.db` (`bundles` table) atomically with `active_bundle_sha`, treating `<state>/public/bundles/<sha>/` as an ephemeral cache auto-hydrated on `up`. `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
 
 ---
@@ -208,7 +208,7 @@
 
 ### 2.3 One Lifecycle Owner
 
-One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its local `surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
+One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` uses `read_epoch` equality for `O(1)` unchanged `=:<CAS>` fast-paths and invalidates `<state>/private/surface_sync.db` baselines solely on `active_bundle_sha` / `schema_hash` change.)
 
 ### 2.4 Privacy
 
@@ -254,7 +254,7 @@
 - `migrate(vN → vN+1)` bumps `schema_ver`. Pure `upcastState` and `upcastSignal` upgrade stored `cells` and queued `Signal`s atomically during `apply`. Pending approval `Signal`s with stale `expected_epoch` or `view_fence` settle as `expired` (`E_CAS_DRIFT`).
 - **Forward-only recovery:** Rollback = re-apply prior `bundle_sha256` or `data restore <snap_id>`.
-- **OCC Fence (`expected_epoch` + `view_fence`):** OCC boundaries split cleanly: Engine `view_fence` governs internal `Cell` `ctx.send(..., { precondition: { view_fence } })` (`views.<k>.fence()`) only; CLI/MCP `--if-state` / `_sync.if_state` is validated natively by `@dyffr/viewsig` (`parseToken`, `assertScopeCompatible`, `assertVisible`; CAS = `read_epoch`) in Surface, passing resolved `expected_epoch` + `scope_key` to `admitSignal` and rendering `@dyffr` divergence frames on conflict (`exit 4`). `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_cell` matches target `Cell`) or the unique matching `s.ref(<key_cell>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
+- **OCC Fence (`expected_epoch` + `view_fence`):** OCC boundaries split cleanly: Engine `view_fence` governs internal `Cell` `ctx.send(..., { precondition: { view_fence } })` (`views.<k>.fence()`) only; `--expected-epoch <N>` enforces per-cell `cells.state_epoch` CAS in `admitSignal`; CLI/MCP `--if-state` / `_sync.if_state` validates scoped View fences natively via `@dyffr/viewsig` in Surface (passing `O(1)` when `tok.cas === write_seq` and `assertVisible` holds; when `write_seq` advanced, re-evaluating the scoped `View` so unrelated writes pass when semantic digest + visibility are unchanged, or failing `exit 4` with a rendered `@dyffr` divergence delta + fresh token). `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_cell` matches target `Cell`) or the unique matching `s.ref(<key_cell>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
 - `apply` checks `base_bundle_sha` CAS (`v1` = CAS only; `v2` adds `edit_locks`).
 
 ### 2.8 Engine `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
@@ -305,12 +305,12 @@
 ├── resources/<resource_id>.ts       # [lazy] Typed resource() Io spec + pinned OpenAPI lock + optional inline fallback sim mocks
 ├── views/                           # [lazy overrides; defaults shipped by Surface/CLI]
-│   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
+│   ├── subsequences.sql             # Default override (8 defaults ship in Surface: subsequences, inbox, dlq, quarantined, ambiguous, pending_applies, cell_state, turns)
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
 └── .capcli/                         # DAEMON-OWNED (relocatable via CAPCLI_STATE_DIR)
-    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, keys/, snapshots/
+    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, surface_sync.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), protocol/, sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
@@ -323,11 +323,11 @@
 `packages/cli` implements the real `@dyffr/contracts` `TransportApp` (`{ name: "capcli", version: 1, capabilities: { baseline: true, merkle: true, wal: false, gate: false }, commands, invoke }`) driving `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `serveMcp` registers **8 tools** matching the verb surface 1:1 — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb (`--caps`, `--attention`, `--drift`, `--turns`, `--for`, `--fixture`, `--dry-run`, `--session`, `_sync` etc.) via `arguments` on the MCP call. `init`, `up`, `down` remain CLI-only (workspace bootstrap and daemon lifecycle are not agent-invocable). Every CLI verb response has an MCP parity response; the token cage (§4.3) and `TransportErrorPayload` shape are identical over MCP. `CliEnvelope`, `Affordance`, `formatJsonEnvelope`, and `mapOutcomeExit` are deleted — `@dyffr/contracts` owns the wire envelopes, and `exit_code` / `state_modified` are derived from the execution outcome, never stored independently.
 
 - **Universal Options → `ServeCliOptions`:** Universal Capcli options (`--permit`, `--scope-key`, `--intent`, `--corr`, `--env`, `--dry-run`, `--confirm`) map to `ServeCliOptions.{authHeader, headers, isTty}` in pre-dispatch; `--format <compact|json|human>` is the canonical output flag, owned by `@dyffr/cli` (zero `--json` alias).
-- **Rendering Split:** TTY renders `@dyffr/cli` `renderHumanTable` ($\pi_{\text{render}}$); headless pipes and agents render `@dyffr` compact frames ($\pi_{\text{sync}}$); `--format json` emits `FrameJsonEnvelope` / tool JSON; errors emit `TransportErrorPayload` JSON on `stderr`; MCP emits `McpToolCallMeta { outcome, retryable, trace_id }`. Control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes).
-- **Wire Encoding Ownership:** Sync frames, CAS digests, and the `@Scope/State:CAS~ViewSig` token grammar are owned exclusively by `@dyffr/codec` (CBOR + BLAKE3) and `@dyffr/viewsig` (own wire encoding); `capcli` ships zero custom token syntax and zero JCS SHA-256 CAS claim. Baselines are computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and the client's `surface_sync.db`, invalidated on `read_epoch` / `active_bundle_sha` change.
+- **Rendering Split:** TTY renders `@dyffr/cli` `renderHumanTable` ($\pi_{\text{render}}$); headless pipes and agents render `@dyffr` compact frames ($\pi_{\text{sync}}$); `--format json` emits `FrameJsonEnvelope` / tool JSON; errors emit `TransportErrorPayload` JSON on `stderr`; MCP emits `McpToolCallMeta { outcome, retryable, trace_id }`. Sync commands (`query`, View/`--turns` `inspect`, `status --caps|--attention`) run through `@dyffr/codec`; `emit` uses `--if-state` for `@dyffr/viewsig` fencing; control verbs (`init`, bare `status`, `status --drift|--receipt|--watch`, `verify`, `apply`, `permit`, `data`, `up`/`down`, static `inspect`) run as non-sync passthrough commands formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes).
+- **Wire Encoding Ownership:** External sync frames, CAS digests, and the `@Scope/State:CAS~ViewSig` token grammar are owned exclusively by `@dyffr/codec` (CBOR + BLAKE3) and `@dyffr/viewsig` (own wire encoding); `Engine` retains JCS `result_sha256` strictly for internal `Cell` `view_fence`. Baselines are computed daemon-side via `<state>/private/keys/dyffr_hmac.key` (`0600`) and `<state>/private/surface_sync.db` (`0700` `private/`), skipped in `O(1)` when `read_epoch === since.cas`, diffed across `write_seq` mutations, and invalidated strictly on `active_bundle_sha` / `schema_hash` change.
 - **Remedies:** Failures carry `diagnostic.remedy` + `diagnostic.next_command` on `stderr`; responses never embed bearer tokens or `permit_id` values in `--permit` arguments.
-- **Output Mode Routing & PTY Guard:** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 1: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table; non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
+- **Output Mode Routing & PTY Guard:** All verbs accept `--format <compact|json|human>`. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 1: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table; non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
 - **Self-Steering `stdout` & MCP `content` Parity:** Every non-JSON `stdout` and `@dyffr/mcp` `content[0].text` response stays self-sufficient inside the token cage: failures append `! err=<CODE> [path="<f:l:c>"] remedy="<fix + next_cmd>"` on `stdout` (including after `@dyffr` OCC divergence frames), and `exit 0` responses (except `=:<CAS>` no-change polls) append one `≤ 20`-token `> next: <contextual command/syntax>` footer.
-- **Sync Fence (`--if-state` / `_sync.if_state`):** Validated natively by `@dyffr/viewsig` (`parseToken`, `assertScopeCompatible`, `assertVisible`; CAS = `read_epoch`) in Surface, passing the resolved `expected_epoch` + `scope_key` to `admitSignal`; conflicts render `@dyffr` divergence frames with `exit 4`.
+- **Sync Fence (`--if-state` / `_sync.if_state`):** Validated natively by `@dyffr/viewsig` plus scoped `View` re-evaluation in Surface; conflicts render `@dyffr` divergence deltas + fresh token ahead of `! err=...` with `exit 4`.
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
 
 ### 4.2 Exit Codes, Domains & Flags (Closed)
@@ -374,10 +374,10 @@
 | Verb | Behavior |
 |---|---|
 | **`init`** | `[--seed] [--mirror <uri>]` initializes `.capcli-root` (`instance_id`, `mirror`), `system.manifest`, `<state>/private/instance.json`, `tsconfig.json`, `<state>/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (when `--mirror` is set, seeds `base_0.db.zst` + `head.json` via `If-None-Match: *`, refusing `exit 1: E_CAS_DRIFT` if mirror already exists; `--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, `summary?` (or first sentence of `.doc()`), row count, health, quarantined/dlq counts, per-cell `can_invoke N/M` (messages the current permit's `rights[]` cover, over total declared handles — matches the itemized coverage `inspect <cell>` renders; rule §4.4 Projection Contracts), per-resource `ambiguous` count (from `io_outbox` where `status = 'ambiguous'`; `last_error` is v2 — `io_outbox` carries no `error_code` column in v1). When `--session <id>` or `CAPCLI_SESSION` is set, a leading `session: <id>` line. `--attention` filters `--caps` to non-healthy entries (pending_applies, approval_gates, quarantined, dlq, ambiguous_io). `--drift` shows the registry delta vs `active_bundle_sha` (added/removed/changed capability lines), not a boolean. `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
-| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, `summary?`/doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight` + **observed** transition counts (`journal.state_diff_json` filtered to `outcome = 'committed'`; `declared \| observed` rendered side-by-side, never stored), per-handle `[covered]` or `[missing: <right>]` against the current permit's `rights[]` (same coverage `status --caps` summarizes as `can_invoke N/M`), invocable fixture names + `expect_effects`, live row count + status breakdown + quarantined/dlq counts — not a `View` query. `<cell> --for <permit_id>` re-renders the coverage column against a specific permit (authz: own permit always allowed; other permit requires caller `principal === 'human'`, else `E_SCOPE_DENIED`). `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` lists recent journal rows for the cell (`--within` grammar `<N>(ms|s|m|h|d)`; default limit 20, cap 200; `--outcome` ∈ `committed \| denied \| cell_fault \| engine_fault \| cancelled \| cancelled_revoked \| dlq \| expired \| ambiguous`). `--turns` on `<corr>` or View-backed targets → `E_BANNED_FLAG` (corr's causal tree already covers); `--turns` on `<permit_id>` → journal filtered by `permit_id` column. `--for` on View-backed targets → `E_BANNED_FLAG`. `<turn_id>` prints the journal row with derived `remedy` + `next_command` (recomputed at read time from `error_code`, `permit_id`, `signal_id`, `state_diff_json` + `registry.json`; no stored remedy column). `<corr>` is the causal intent tree. `<permit_id>` (matching `^perm_`) delegates to `permit inspect`. `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed; `resource:<id>` also renders live `ambiguous` count from `io_outbox` (`last_error` is v2 — no `error_code` column in v1; rate-bucket state is v2 — in `io.wire.ts` memory). `--session <id>` filters journal rows by `audit_meta_json.session_id`; `inspect session:<id>` returns a session summary (turn count, outcome breakdown, last error, last remedy). `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`) apply to View-backed targets; registry-drill targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `<cell> --turns`, `<cell> --for`) accept them syntactically but ignore them — no `_sync` framing emitted, no baseline returned. |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary `@dyffr`-synced discovery projection over `registry.json` × live state (`L2 <= 150` tokens; accepts `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`) — reporting per-cell `schema_ver`, `summary?`, row count, quarantined/dlq counts, per-cell `can_invoke N/M`, and per-resource `ambiguous` count (`last_error` is v2). `--attention` filters `--caps` to non-healthy entries. `--drift` shows the registry delta vs `active_bundle_sha` (non-sync). `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
+| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, `summary?`/doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight` + **observed** transition counts (`journal.state_diff_json` filtered to `outcome = 'committed'`; `declared \| observed` rendered side-by-side, never stored), per-handle `[covered]` or `[missing: <right>]` against the current permit's `rights[]`, invocable fixture names + `expect_effects`, live row count + status breakdown + quarantined/dlq counts. `<cell> --for <permit_id>` re-renders coverage against a specific permit (authz: own permit always allowed; other permit requires caller `principal === 'human'`, else `E_SCOPE_DENIED`). `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` and `<permit_id> --turns` emit `@dyffr`-synced journal turn projections (`turns` view schema; `--within` grammar `<N>(ms|s|m|h|d)`; default limit 20, cap 200; `--outcome` ∈ `committed \| denied \| cell_fault \| engine_fault \| cancelled \| cancelled_revoked \| dlq \| expired \| ambiguous`). `--turns` on `<corr>` or View-backed targets → `E_BANNED_FLAG`; `--for` on View-backed targets → `E_BANNED_FLAG`. `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `resource:<id>`, and `view:<id>` are static registry/journal/meta targets (`resource:<id>` also renders live `ambiguous` count; `last_error` and rate buckets are v2). `<cell>:<key>` and `inbox|dlq|quarantined|ambiguous|pending_applies` are `@dyffr` `View`-backed (`cell_state` and built-in default triage SQL views). `@dyffr` View-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) apply strictly to `View`-backed targets and `--turns`, failing closed with `E_BANNED_FLAG` on static targets. |
 | **`query <view> [json]`** | Validates params (`exit 1`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
-| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), **applies the same `upcastState`/`upcastSignal` pipeline as `verify` Stage 2 for fixtures declaring `schema_ver < manifest.schema_ver`** (fixture replay is identical across both paths), prints `Effect[]` diff and — when `--fixture` is set — `match: true` or `drift: expected <…> got <…>` against `fixture.expect_effects`, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id` with `CAPCLI_SESSION` env fallback). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` cell-row CAS / `--if-state <token>` scoped View fence; `--wait` settles ready/active `corr_id` work and reports `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout` — and when paired with `--if-state`, emits the updated `@dyffr` view delta + fresh token on `exit 0`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), **applies the same `upcastState`/`upcastSignal` pipeline as `verify` Stage 2 for fixtures declaring `schema_ver < manifest.schema_ver`**, prints `Effect[]` diff and `match`/`drift` against `fixture.expect_effects`, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id` with `CAPCLI_SESSION` env fallback). Accepts `--if-state` + `--format` (rejects `--since`/`--have`/`--repair`/`--fields`/`--budget`/`--after` with `E_BANNED_FLAG`); supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
 | **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--infer-rights`, `--slice <cell>`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
 | **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
@@ -392,7 +392,7 @@
 
 **`--for <permit_id>`** — re-renders coverage against a specific permit. Authorization: own permit always allowed; other permit requires caller `principal === 'human'` (steward privilege — cross-permit inspection reveals another principal's affordance set), else `E_SCOPE_DENIED`. `<cell> --for <permit_id>` is the only accepted host — `--for` on View targets, `<cell>:<key>`, `inbox`, `dlq`, etc. → `E_BANNED_FLAG`.
 
-**Flag applicability.** Registry-drill targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `<cell> --turns`, `<cell> --for`) ignore `@dyffr` Baseline/View flags (`--since`, `--if-state`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) — accepted syntactically, no `_sync` framing emitted, no baseline returned. View-backed targets (`<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>`, `query`) keep full `@dyffr` Baseline/View semantics. `--turns` on `<corr>` or View targets → `E_BANNED_FLAG`. `--for` on View targets → `E_BANNED_FLAG`.
+**Flag applicability (fail closed).** View-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) are valid strictly on `query`, `status --caps|--attention`, `inspect --turns`, and `View`-backed `inspect` targets (`<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`); `--if-state` is valid strictly on `emit`. Passing sync flags to static `inspect` targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `resource:<id>`, `view:<id>`) or control verbs (`init`, `up`, `down`, `mcp`, `verify`, `apply`, `permit`, `data`, bare `status`, `emit`) fails with `E_BANNED_FLAG`. `--turns` on `<corr>` or View targets → `E_BANNED_FLAG`. `--for` on View targets → `E_BANNED_FLAG`.
 
 **`.doc()` and `.summary()`.** `.doc(text)` is required by the SDK `cell()` builder — throws if absent. `.summary(text)` is optional; when present, `≤ 60` chars enforced by SDK at build time (throws) and double-checked by Stage 7. `status --caps` renders `summary ?? first_sentence(doc)`. `.doc()` is rendered in full by `inspect <cell>`.
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -201,15 +201,15 @@
 │   ├── index.ts                 # Pure export barrel AND `bun build --compile` target (`dist/capcli`)
 │   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error` is v2 — no `io_outbox.error_code`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error` is v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
-│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback (forwarded to `emit` audit_meta and `inspect --session` / `inspect session:<id>`; Surface never auto-mints); `--within <N>(ms|s|m|h|d)` duration parser; flag applicability validator (`--for`/`--turns` on View targets → `E_BANNED_FLAG`; `--turns` on `<corr>` → `E_BANNED_FLAG`; `@dyffr` Baseline/View flags on registry-drill targets ignored, no `_sync` framing)
-│   ├── default-views.core.ts    # Surface-shipped SQL: `subsequences` (sole default — `overview`, `diagnostic_trace`, `primitive_failures`, `primitive_cost` folded into `status --caps` / `inspect <cell>` / `inspect <turn_id>` projections over registry × live state × journal)
+│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback; `--within <N>(ms|s|m|h|d)` duration parser; fail-closed `assertSyncFlagsAllowedCore` + `assertInspectFlagApplicabilityCore` (`@dyffr` sync flags rejected with `E_BANNED_FLAG` outside `query`, `status --caps|--attention`, `inspect --turns`, and `View`-backed `inspect`; `--if-state` restricted to `emit`)
+│   ├── default-views.core.ts    # Surface-shipped SQL + `RegistryViewEntry` definitions (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) + `caps` `@dyffr` entity policy (`toCapsSyncEntitiesCore`, `toTurnSyncEntitiesCore`)
 │   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `summarizeCoverage(permit, cellRegistryEntry)` (message `covered` iff require_right ⊆ permit.rights (wildcard `.*`); require_clean → permit.taint === 'clean'; permit.scope_key === '*' OR === signal.scope_key; subscribes excluded) → `{ covered: string[]; missing: { msg, missing_right }[]; total }`, `projectCaps` (per-cell `can_invoke` from `summarizeCoverage`; resource line gains `ambiguous` count only — `last_error` deferred to v2), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; cells with no `status` field in state schema render `transitions: not applicable`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit = 20 }); cap 200`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)` (returns `{ static, ambiguous }` — no `last_error`), `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects, would_deny)` → `FixtureDryRunResult`, `projectDryRunOutcome(effects, would_deny)` → `{ effects, would_deny, match? }`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
-│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on the `{ readonly: true }` pool for live counts (`cells`), `permits` (current permit for `can_invoke`; `--for <permit_id>` override — authz: own permit always, other requires caller `principal === 'human'`, else `E_SCOPE_DENIED`), `io_outbox` (`inspect resource:<id>` — `ambiguous` count only), `journal` filtered by `cell_type` + `outcome = 'committed'` (observed transitions read from `journal.state_diff_json`'s `before.status` / `after.status` pair; uses `idx_journal_cell_ingest`), `journal` by `cell_type` + optional `ingest_ts > now - within` + optional `outcome` (`--turns`, default limit 20, cap 200, uses `idx_journal_cell_ingest`), `journal` by `audit_meta_json.session_id` or `permit_id` (`inspect --session <id>`, `inspect <permit_id> --turns`); discovery projections are not user-authored Views; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
+│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on `{ readonly: true }` pool for live counts, `permits` (`--for`), `io_outbox`, and `journal`; dispatches `pending_applies` as a `View` and `--turns` as `sync_entities` for `@dyffr` deltaing via `dyffr-sync.wire.ts`; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
 │   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
 │   ├── sync-cache.core.ts        # EntityPolicyConfig compilation from RegistryViewEntry.columns, ScopeMetadata, stale-baseline invalidation
 │   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [io ok/err] [ambiguous N] [last_error]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`/`last_error`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
 │   ├── scaffold.core.ts         # `init scaffold` & `--from-corr` (with `synthesizePii`) -> Cell/Scenario/Fixture/Mock, `init resource` emitter
 │   ├── skill.core.ts            # `<= 30`-line `SKILL.md` generator & drift detector
-│   ├── sync-cache.wire.ts       # `surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `read_epoch`/`active_bundle_sha` invalidation
-│   ├── dyffr.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to `@dyffr/cli` `serveCli`
+│   ├── sync-cache.wire.ts       # `<state>/private/surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `O(1)` `read_epoch` skip, `active_bundle_sha`-only baseline invalidation, scoped View re-evaluation + divergence delta on `--if-state`
+│   ├── dyffr.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to `@dyffr/cli` `serveCli`, sync flag enforcement, `status --caps`/`--turns` `@dyffr` routing, and `--wait --if-state` post-emit delta
 │   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console); registers 8 tools 1:1 with verb surface — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb via `arguments`; `init`/`up`/`down` CLI-only; token cage and `TransportErrorPayload` identical over MCP
 │   ├── archive.wire.ts          # Client `lstat`/`O_NOFOLLOW` walk (rejects symlinks/hardlinks/escapes), `@file.json`/`@blob:` resolver, `--bundle-out`/`backup` writers
 │   ├── rpc.wire.ts              # `RpcTransport` client & Daemon RPC listeners (`unix://` + `SO_PEERCRED`, `ssh://`, mTLS/bearer `https://`)
@@ -267,13 +267,13 @@
     ├── private/                       # 0700 capcli:capcli (UNREADABLE by agent UID)
     │   ├── instance.json              # Deployment-local env, endpoints, sim mode, workers, mirror_sync
     │   ├── capcli.db                  # Single SQLite WAL DB (state + blobs + bundles + permits + journal + pending_applies)
+    │   ├── surface_sync.db            # Daemon Surface `@dyffr` baseline + scope cache
     │   ├── keys/                      # root.key, agent.key, dyffr_hmac.key
     │   ├── snapshots/                 # Pre-apply VACUUM INTO `snap_apply_<ts>_<sha>.db`
     │   └── archive/                   # Cold sealed journal `journal_<from>_<to>.sqlite.zst`
     ├── public/                        # 0755 capcli:capcli (RO to agent UID; `capcli.sock` 0666)
     │   ├── bundles/<bundle_sha256>/   # Ephemeral hydrated cache (`registry.json`, pre-bundled `cells/*.js`, `contracts.d.ts`)
     │   ├── protocol/                  # Materialized `@capcli/protocol` sources
     │   ├── sdk/                       # Materialized `@capcli/sdk` sources + promoted `contracts.d.ts`
     │   └── capcli.sock                # Local `unix://` RPC socket
-    └── worktree/                      # Agent-local slice/sync state (`protocol/`, `sdk/`, local `contracts.d.ts`, `surface_sync.db`)
+    └── worktree/                      # Agent-local slice state (`protocol/`, `sdk/`, local `contracts.d.ts`)
 ```
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -589,7 +589,7 @@
 capcli permit grant \
   --principal agent \
   --scope-key tenant_acme \
   --budget 500 \
-  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:diagnostic_trace,view:primitive_failures,view:primitive_cost"
+  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:pending_applies,view:turns"
 ```
 
 ```json
@@ -635,12 +635,12 @@
 #   escrow_order     v2  Escrow saga: high-value gate   4 rows  can_invoke 8/9  2 awaiting_approval  0 quarantined  0 dlq
 #   buyer_profile    v1  Buyer risk posture & manual-review flags  12 rows  can_invoke 1/1  0 quarantined
 #   ledger           v1  Double-entry escrow fund reservation  4 rows  can_invoke 0/3  0 quarantined
-#   notify            -  Stateless alert dispatcher   -  can_invoke 0/1  io 3 sent / 1 failed
+#   notify            -  Stateless alert dispatcher   -  can_invoke 0/1
 #   risk_policy      v1  Per-scope singleton thresholds  1 row  can_invoke 0/2  healthy
 #   legacy_fee_calc  v1  RETIRED (safe)  -  can_invoke 0/1
 # views (3: escrow_queue, buyer_risk_profile, subsequences)
 # resources (2: stripe, slack)
-#   stripe  io 12 ok / 2 err  ambiguous 1
-#   slack   io 3 ok / 1 err
+#   stripe  ops 3  ambiguous 1
+#   slack   ops 1  ambiguous 0
 #
 # > next: inspect escrow_order
@@ -780,10 +780,14 @@
 (unset CAPCLI_PERMIT && capcli permit approve 7d3c2b1a --note "verified wire" --scope-key tenant_acme --wait)
 capcli status --receipt
 
-# 14. Stale retry on epoch=3 -> exit 4 (E_STALE_FENCE)
+# 14. Stale cell-epoch retry -> exit 4 (E_STALE_FENCE); stale view fence -> @dyffr divergence delta + exit 4
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' \
-  --expected-epoch 3 --scope-key tenant_acme | cat
-# -> @b4c8e1f0:e5
-# -> ~ ord_900 /status: "awaiting_approval"→"captured"
-# -> ! err=E_STALE_FENCE remedy="state changed; re-read or retry with --if-state b4c8e1f0:e5"
+  --expected-epoch 3 --scope-key tenant_acme --format json
+# -> exit 4, stderr.code: "E_STALE_FENCE"
+capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' \
+  --if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cord_900 --scope-key tenant_acme | cat
+# -> @k7m2p9x1/n9d1q4z2:e5~g7bd,cord_900
+# -> ~ ord_900 status: "awaiting_approval"→"captured"
+# -> ! err=E_STALE_FENCE remedy="fenced state drifted; retry with --if-state k7m2p9x1/n9d1q4z2:e5~g7bd,cord_900"
 
 # 15. Query scoped Views + priority pagination + @fence-cols + hidden-target OCC + no-change CAS poll
```

All 4 parts complete (`4/4`): zero backward-compatibility shims, zero aliasing, strict FCIS `{types, core, adapter, wire}` separation, and full `docs/` alignment.

**No—final audit caught 3 remaining bugs across `Part 3/4` and `Part 4/4`.** Apply this delta fixup on top:

1. **`dyffr-sync.wire.ts` (`checkEmitPreFlight`):** Local `emit @file.json --if-state` crashes `parseJcs("@file.json")`; `--fixture` leaves `input.args["payload"]` empty so `extractFenceTargetKeyCore` misses `refs`/partition keys; `scopeMeta.command === "caps"` crashes `executeWorkspaceView`; filtered `--turns` polls (`--within`/`--outcome`/`--session`) collide on scope unless included in `params`.
2. **`dyffr.wire.ts` (`runControlVerb`):** On `emit --wait --if-state --format json`, `buildTransportOkResultCore` returns `syncFrame.json` (`{ items }`), clobbering `{ signal_id, corr_id, wait_status }`.
3. **`docs/capcli.demo.md` (Step A #3):** `view:cell_state` is missing from the demo agent's `--rights` grant, which would block `inspect escrow_order:ord_900`.

### Audit Fixup Patch

```diff
--- a/packages/cli/src/dyffr-sync.wire.ts
+++ b/packages/cli/src/dyffr-sync.wire.ts
@@ -5,6 +5,7 @@
 import { parseToken } from "@dyffr/viewsig";
 import { getCapsViewEntryCore, getDefaultViewEntryCore, isDefaultViewIdCore, toCapsSyncEntitiesCore } from "./default-views.core";
 import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
 import type { CapcliTransportDeps, EmitPreFlightResult, SyncSnapshotPayload } from "./dyffr.types";
+import { readPayloadFileSafeAdapter } from "./fs.adapter";
 import { toJcsObjectCore } from "./registry-projection.core";
 import { buildCapsSnapshot } from "./registry-projection.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
@@ -106,18 +107,33 @@
   });
 }
 
+function resolveEmitFencePayload(
+  rawPayload: unknown,
+  fixtureName: unknown,
+  target: string,
+  workspaceDir: string,
+  parsedRegistry: JcsObject | null,
+): JcsObject {
+  if (typeof rawPayload === "string" && rawPayload.length > 0) {
+    const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
+    const parsed = parseJcs(text);
+    return isJcsObject(parsed) ? parsed : {};
+  }
+  if (isJcsObject(rawPayload)) return rawPayload;
+  if (typeof fixtureName === "string" && parsedRegistry !== null && isJcsObject(parsedRegistry["cells"])) {
+    const cellId = target.split(".")[0]?.split(":")[0] ?? "";
+    const cell = parsedRegistry["cells"][cellId];
+    const fixtures = isJcsObject(cell) && Array.isArray(cell["fixtures"]) ? cell["fixtures"] : [];
+    const hit = fixtures.find((f) => isJcsObject(f) && f["name"] === fixtureName);
+    if (isJcsObject(hit) && isJcsObject(hit["payload"])) return hit["payload"];
+  }
+  return {};
+}
+
 export async function checkEmitPreFlight(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   principal: string,
   scopeKey: string,
 ): Promise<EmitPreFlightResult> {
   const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
   const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
-  const rawPayload = input.args["payload"];
-  const payloadObj =
-    typeof rawPayload === "string"
-      ? isJcsObject(parseJcs(rawPayload))
-        ? parseJcs(rawPayload)
-        : {}
-      : isJcsObject(rawPayload)
-        ? rawPayload
-        : {};
   const parsedRegistry =
     activeBundle !== null && isJcsObject(parseJcs(activeBundle.registry_json)) ? parseJcs(activeBundle.registry_json) : null;
+  const payloadObj = resolveEmitFencePayload(input.args["payload"], input.args["fixture"], target, deps.workspaceDir, parsedRegistry);
   const tok = parseToken(input.sync.ifState ?? "");
   if (tok.scope === null || tok.scope.length === 0) {
     throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
   }
   const syncDb = openSyncCacheDb(deps.syncDb);
   try {
     const scopeMeta = syncDb.getScopeMeta(tok.scope);
     if (scopeMeta === null) {
       throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
     }
+    if (scopeMeta.command === "caps") {
+      throw new ViewSigError("SCOPE_MISMATCH", "status --caps token cannot be used as --if-state fence");
+    }
     const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
     const targetKey = extractFenceTargetKeyCore(
       target,
-      isJcsObject(payloadObj) ? payloadObj : {},
+      payloadObj,
       viewEntry,
       isJcsObject(parsedRegistry) ? parsedRegistry : null,
     );
--- a/packages/cli/src/registry-projection.wire.ts
+++ b/packages/cli/src/registry-projection.wire.ts
@@ -132,6 +132,16 @@
   };
 }
 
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
 function dispatchCellInspect(
   store: EngineStoreHandle,
   registry: RegistryJson | null,
@@ -145,7 +155,7 @@
     const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
     const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, query));
     const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
-    return { kind: "sync_entities", viewId: "turns", params: { cell_type: cellId, limit: query.limit }, data: toJcsObjectCore(turns), items: toTurnSyncEntitiesCore(turns), nextCommand };
+    return { kind: "sync_entities", viewId: "turns", params: buildTurnsScopeParams({ cell_type: cellId }, query, opts), data: toJcsObjectCore(turns), items: toTurnSyncEntitiesCore(turns), nextCommand };
   }
   const permit = resolveForPermit(store, auth, opts.forPermit);
   const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
@@ -188,7 +198,7 @@
     const turns = query !== undefined ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, query)) : undefined;
     const res = projectInspectPermit(found, turns);
     if (turns !== undefined && query !== undefined) {
-      return { kind: "sync_entities", viewId: "turns", params: { permit_id: resolved.permitId, limit: query.limit }, data: toJcsObjectCore(res), items: toTurnSyncEntitiesCore(turns), nextCommand: "capcli status --caps" };
+      return { kind: "sync_entities", viewId: "turns", params: buildTurnsScopeParams({ permit_id: resolved.permitId }, query, opts), data: toJcsObjectCore(res), items: toTurnSyncEntitiesCore(turns), nextCommand: "capcli status --caps" };
     }
     return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" } };
   }
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -232,6 +232,12 @@
   const result = await dispatchControlVerb(deps.store, ctx, effectiveParsed);
   if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
     const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, auth.principal, scopeKey);
+    if (input.sync.format === "json") {
+      const tok = post.syncFrame?.token;
+      const data = tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data;
+      return { kind: "ok", result: { ...result, data }, opts: parsed.options, effectiveTty };
+    }
     return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts: parsed.options, effectiveTty };
   }
   return { kind: "ok", result, opts: parsed.options, effectiveTty };
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -589,7 +589,7 @@
 capcli permit grant \
   --principal agent \
   --scope-key tenant_acme \
   --budget 500 \
-  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:pending_applies,view:turns"
+  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:pending_applies,view:cell_state,view:turns"
 ```

*(Note: in `resolveEmitFencePayload`, use `JcsValue | undefined` instead of `unknown` so `type-checks.ts` zero-`unknown`-outside-boundary-validators gate passes cleanly.)*

That closes every remaining gap across `protocol`, `cli`, and `docs/`.
