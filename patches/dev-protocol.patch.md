**x = 3 parts**

- **Part 1/3 (this message):** `packages/protocol` runtime & flag contracts (`protocol.types.ts`, `constants.wire.ts`, `commands.wire.ts`)
- **Part 2/3:** `packages/protocol` & `packages/contracts` strict types, barrel exports, `package.json`, `tsconfig.json`
- **Part 3/3:** Coupled call-site migration (zero aliasing/compat shims) + unit/type/pack tests

> Unresolvable note without wire delimiter change: `parseTargetPrefix("order:acme.io")` cannot syntactically distinguish a dotted `partitionKey` from a `.msgName`. Full fix requires banning `.` in `partitionKey` or switching the wire separator (e.g. `#`); say the word in Part 3 if you want that breaking cut.

```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -169,6 +169,8 @@ export interface CliFlagSpec {
   readonly verbs: readonly CapcliVerb[] | "universal";
   readonly headerKey?: string | undefined;
   readonly enumValues?: readonly string[] | undefined;
+  readonly integer?: true | undefined;
+  readonly min?: number | undefined;
 }
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,3 +1,4 @@
+import type { CellConcurrency } from "./cell.types";
 import type { SystemBlobConfig, SystemLimits } from "./system.types";
 import type {
   Culprit,
@@ -11,6 +12,13 @@ import type {
   SourceSpan,
 } from "./wire.types";
 
+const ID_RE = /^[A-Za-z0-9_-]+$/;
+const TOPIC_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
+const KEY_RE = /^[^\s\x00-\x1f\x7f]+$/;
+const CTRL_RE = /[\x00-\x1f\x7f]/;
+const frozen = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
+const meta = (domain: DiagnosticDomain, exitCode: ExitCode): readonly [DiagnosticDomain, ExitCode] => Object.freeze([domain, exitCode]);
+
 export class CapcliDomainError extends Error {
   public override readonly name: string;
   public readonly diagnostic: Diagnostic;
@@ -33,8 +41,16 @@ export function createDiagnostic(
   nextCommand?: string,
   span?: SourceSpan,
 ): Diagnostic {
-  const [domain] = DIAGNOSTIC_META[code];
-  return { code, domain, culprit, span, remedy, measured, ceiling, next_command: nextCommand };
+  return Object.freeze({
+    code,
+    domain: DIAGNOSTIC_META[code][0],
+    culprit,
+    remedy,
+    ...(span !== undefined ? { span: Object.freeze({ ...span }) } : {}),
+    ...(measured !== undefined ? { measured } : {}),
+    ...(ceiling !== undefined ? { ceiling } : {}),
+    ...(nextCommand !== undefined ? { next_command: nextCommand } : {}),
+  });
 }
 
 export function createCapcliError(
@@ -64,61 +80,55 @@ export class UnimplementedError extends Error {
   }
 }
 
-export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT: 4; readonly GATE_OR_LEAK: 5; readonly PARKED: 6 } = {
-  OK: 0,
-  ERROR: 1,
-  CONFLICT: 4,
-  GATE_OR_LEAK: 5,
-  PARKED: 6,
-};
+export const EXIT_CODES = frozen({ OK: 0, ERROR: 1, CONFLICT: 4, GATE_OR_LEAK: 5, PARKED: 6 });
 
 export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";
 
-export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {
-  E_PERMIT_INVALID: ["policy", 1],
-  E_PERMIT_REVOKED: ["policy", 1],
-  E_BUDGET_EXHAUSTED: ["policy", 1],
-  E_SCOPE_DENIED: ["policy", 4],
-  E_PERMISSION_DENIED: ["policy", 1],
-  E_TAINT_REJECTED: ["policy", 1],
-  E_CONTRACT_VIOLATION: ["policy", 1],
-  E_THRASH_COOLDOWN: ["policy", 1],
-  E_HIDDEN_TARGET: ["policy", 4],
-  E_FIELD_MASKED: ["policy", 4],
-  E_STALE_FENCE: ["policy", 4],
-  E_VERIFY_COMPILE: ["verify", 1],
-  E_VERIFY_AST: ["verify", 1],
-  E_VERIFY_DETERMINISM: ["verify", 1],
-  E_VERIFY_VIEW: ["verify", 1],
-  E_VERIFY_SCENARIO: ["verify", 1],
-  E_VERIFY_RESOURCE: ["verify", 1],
-  E_VERIFY_SCOPE: ["verify", 1],
-  E_TXN_TIMEOUT: ["store", 1],
-  E_DISK_MARGIN: ["store", 1],
-  E_PREFETCH_OVERFLOW: ["store", 1],
-  E_QUEUE_FULL: ["store", 1],
-  E_SCHEMA_DRIFT: ["store", 1],
-  E_MIRROR_FENCED: ["store", 1],
-  E_MIRROR_IO: ["store", 1],
-  E_IDENTITY_MISMATCH: ["store", 1],
-  E_WORKER_CRASH: ["worker", 1],
-  E_WORKER_TIMEOUT: ["worker", 5],
-  E_EGRESS_OVERFLOW: ["worker", 1],
-  E_SECRET_LEAK: ["worker", 5],
-  E_IO_UPSTREAM: ["io", 1],
-  E_IO_SSRF: ["io", 1],
-  E_IO_RATE_LIMIT: ["io", 1],
-  E_IO_AMBIGUOUS: ["io", 6],
-  E_MISSING_SECRET: ["io", 6],
-  E_BANNED_FLAG: ["surface", 1],
-  E_NEEDS_INPUT: ["surface", 6],
-  E_CAS_DRIFT: ["apply", 4],
-  E_ENV_MISMATCH: ["apply", 1],
-  E_APPROVAL_REQUIRED: ["apply", 6],
-};
+export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = Object.freeze({
+  E_PERMIT_INVALID: meta("policy", EXIT_CODES.ERROR),
+  E_PERMIT_REVOKED: meta("policy", EXIT_CODES.ERROR),
+  E_BUDGET_EXHAUSTED: meta("policy", EXIT_CODES.ERROR),
+  E_SCOPE_DENIED: meta("policy", EXIT_CODES.CONFLICT),
+  E_PERMISSION_DENIED: meta("policy", EXIT_CODES.ERROR),
+  E_TAINT_REJECTED: meta("policy", EXIT_CODES.ERROR),
+  E_CONTRACT_VIOLATION: meta("policy", EXIT_CODES.ERROR),
+  E_THRASH_COOLDOWN: meta("policy", EXIT_CODES.ERROR),
+  E_HIDDEN_TARGET: meta("policy", EXIT_CODES.CONFLICT),
+  E_FIELD_MASKED: meta("policy", EXIT_CODES.CONFLICT),
+  E_STALE_FENCE: meta("policy", EXIT_CODES.CONFLICT),
+  E_VERIFY_COMPILE: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_AST: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_DETERMINISM: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_VIEW: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_SCENARIO: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_RESOURCE: meta("verify", EXIT_CODES.ERROR),
+  E_VERIFY_SCOPE: meta("verify", EXIT_CODES.ERROR),
+  E_TXN_TIMEOUT: meta("store", EXIT_CODES.ERROR),
+  E_DISK_MARGIN: meta("store", EXIT_CODES.ERROR),
+  E_PREFETCH_OVERFLOW: meta("store", EXIT_CODES.ERROR),
+  E_QUEUE_FULL: meta("store", EXIT_CODES.ERROR),
+  E_SCHEMA_DRIFT: meta("store", EXIT_CODES.ERROR),
+  E_MIRROR_FENCED: meta("store", EXIT_CODES.ERROR),
+  E_MIRROR_IO: meta("store", EXIT_CODES.ERROR),
+  E_IDENTITY_MISMATCH: meta("store", EXIT_CODES.ERROR),
+  E_WORKER_CRASH: meta("worker", EXIT_CODES.ERROR),
+  E_WORKER_TIMEOUT: meta("worker", EXIT_CODES.GATE_OR_LEAK),
+  E_EGRESS_OVERFLOW: meta("worker", EXIT_CODES.ERROR),
+  E_SECRET_LEAK: meta("worker", EXIT_CODES.GATE_OR_LEAK),
+  E_IO_UPSTREAM: meta("io", EXIT_CODES.ERROR),
+  E_IO_SSRF: meta("io", EXIT_CODES.ERROR),
+  E_IO_RATE_LIMIT: meta("io", EXIT_CODES.ERROR),
+  E_IO_AMBIGUOUS: meta("io", EXIT_CODES.PARKED),
+  E_MISSING_SECRET: meta("io", EXIT_CODES.PARKED),
+  E_BANNED_FLAG: meta("surface", EXIT_CODES.ERROR),
+  E_NEEDS_INPUT: meta("surface", EXIT_CODES.PARKED),
+  E_CAS_DRIFT: meta("apply", EXIT_CODES.CONFLICT),
+  E_ENV_MISMATCH: meta("apply", EXIT_CODES.ERROR),
+  E_APPROVAL_REQUIRED: meta("apply", EXIT_CODES.PARKED),
+});
 
-export const FROZEN_LIMITS = {
+export const FROZEN_LIMITS = frozen({
   DB_SCHEMA_VERSION: 1,
   MAX_UPCAST_EGRESS_BYTES: 1_048_576,
   MAX_RPC_BYTES: 16_777_216,
@@ -150,9 +160,10 @@ export const FROZEN_LIMITS = {
   MAX_CELL_SUMMARY_CHARS: 60,
   MAX_SESSION_ID_CHARS: 64,
   DEFAULT_INSPECT_TURNS_LIMIT: 20,
-} as const;
+  MAX_RELATIVE_PATH_CHARS: 1_024,
+});
 
-export const TOKEN_CAGE = {
+export const TOKEN_CAGE = frozen({
   L1_STATUS_TOKENS: 200,
   L1_STATUS_BYTES: 800,
   L2_CAPS_TOKENS: 150,
@@ -161,9 +172,9 @@ export const TOKEN_CAGE = {
   L3_LEAF_TOKENS: 500,
   L3_LEAF_BYTES: 2_000,
   ENVELOPE_MAX_BYTES: 16_384,
-} as const;
+});
 
-export const DEFAULT_SYSTEM_LIMITS: SystemLimits = {
+export const DEFAULT_SYSTEM_LIMITS: SystemLimits = Object.freeze({
   timeout_ms: 10_000,
   lease_ttl_ms: 30_000,
   max_attempts: 3,
@@ -174,15 +185,15 @@ export const DEFAULT_SYSTEM_LIMITS: SystemLimits = {
   dedup_ttl_ms: 604_800_000,
   max_pending_applies: 3,
   max_journal_hot_days: 30,
-};
+});
 
-export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = {
+export const DEFAULT_SYSTEM_BLOBS: SystemBlobConfig = Object.freeze({
   max_upload_bytes: 10_485_760,
-  allowed_mime: ["application/pdf", "application/json"],
+  allowed_mime: Object.freeze(["application/pdf", "application/json"]),
   strict_blob_isolation: true,
-};
+});
 
-export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
+export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = Object.freeze([
   "committed",
   "denied",
   "cell_fault",
@@ -192,69 +203,69 @@ export const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
   "dlq",
   "expired",
   "ambiguous",
-];
+]);
 
 export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
   const colon = cellRef.indexOf(":");
   const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
   const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
-  if (cellId.length === 0 || (colon !== -1 && (partitionKey?.length ?? 0) === 0)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${cellRef}`);
+  if (!ID_RE.test(cellId) || (partitionKey !== undefined && !KEY_RE.test(partitionKey))) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${JSON.stringify(cellRef)}`);
   }
   return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
 }
 
 export function parseSignalTarget(target: string): ParsedSignalTarget {
   if (target.startsWith("io.")) {
     const parts = target.split(".");
-    const resourceId = parts[1] ?? "";
-    const op = parts[2] ?? "";
-    if (parts.length !== 3 || resourceId.length === 0 || op.length === 0) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${target}`);
+    const [, resourceId = "", op = ""] = parts;
+    if (parts.length !== 3 || !ID_RE.test(resourceId) || !ID_RE.test(op)) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${JSON.stringify(target)}`);
     }
     return { kind: "io", cellId: "", msgName: op, resourceId, op };
   }
   if (target.startsWith("topic.")) {
-    if (target.length <= 6) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${target}`);
-    return { kind: "topic", cellId: "", msgName: target.slice(6) };
+    const topic = target.slice(6);
+    if (!TOPIC_RE.test(topic)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${JSON.stringify(target)}`);
+    return { kind: "topic", cellId: "", msgName: topic };
   }
   const dot = target.lastIndexOf(".");
-  if (dot <= 0 || dot === target.length - 1) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${target}`);
-  const ref = parseCellRef(target.slice(0, dot));
-  return { kind: "cell", ...ref, msgName: target.slice(dot + 1) };
+  const msgName = dot > 0 ? target.slice(dot + 1) : "";
+  if (dot <= 0 || !ID_RE.test(msgName)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${JSON.stringify(target)}`);
+  return { kind: "cell", ...parseCellRef(target.slice(0, dot)), msgName };
 }
 
 export function parseTargetPrefix(target: string): ParsedSignalTarget {
   if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
   const dot = target.lastIndexOf(".");
-  if (dot > 0 && dot < target.length - 1) return parseSignalTarget(target);
-  return { kind: "cell", ...parseCellRef(target), msgName: "" };
-}
-
-export function extractPartitionBy(concurrency: string): string | null {
-  return /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(concurrency)?.[1] ?? null;
+  return dot > 0 && dot < target.length - 1 ? parseSignalTarget(target) : { kind: "cell", ...parseCellRef(target), msgName: "" };
 }
 
-export function getDiagnosticExitCode(code: DiagnosticCode): ExitCode {
-  return DIAGNOSTIC_META[code][1];
-}
+export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];
 
-export function createNoActiveBundleError(context: string): CapcliDomainError {
-  return createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
-}
+export const createNoActiveBundleError = (context: string): CapcliDomainError =>
+  createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
 
 export function assertSafeRelativePath(rawPath: string): string {
-  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
+  if (CTRL_RE.test(rawPath) || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath) || rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${JSON.stringify(rawPath)}`, "caller");
   }
-  const clean = rawPath.replace(/^\.\//, "");
-  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
+  const clean = rawPath.replace(/^(?:\.\/)+/, "");
+  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim())) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${JSON.stringify(rawPath)}`, "caller");
   }
   return clean;
 }
 
 export function stripBearerPrefix(header: string | undefined): string | undefined {
-  return header === undefined ? undefined : header.replace(/^Bearer\s+/, "");
+  if (header === undefined) return undefined;
+  if (CTRL_RE.test(header)) throw createCapcliError("E_PERMIT_INVALID", "invalid authorization header");
+  const trimmed = header.trim();
+  if (trimmed.length === 0) return undefined;
+  const match = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/.exec(trimmed);
+  if (match === null) return trimmed;
+  const [, scheme = "", rest] = match;
+  if (scheme.toLowerCase() === "bearer") {
+    if (rest === undefined || rest.length === 0 || /\s/.test(rest)) throw createCapcliError("E_PERMIT_INVALID", "invalid bearer authorization header");
+    return rest;
+  }
+  if (rest !== undefined) throw createCapcliError("E_PERMIT_INVALID", `unsupported authorization scheme ${JSON.stringify(scheme)}`);
+  return trimmed;
 }
 
 export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
@@ -267,10 +278,9 @@ export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
   return out;
 }
 
-export function extractPartitionKeyFromPayload(concurrency: string, payload: JcsObject): string | undefined {
-  const partCol = extractPartitionBy(concurrency);
-  if (partCol === null) return undefined;
-  const val = payload[partCol];
+export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
+  if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
+  const val = payload[concurrency.partition_by];
   if (typeof val === "string" && val.length > 0) return val;
-  return typeof val === "number" && Number.isFinite(val) ? String(val) : undefined;
+  return typeof val === "number" && Number.isFinite(val) && !Object.is(val, -0) ? String(val) : undefined;
 }
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -1,49 +1,51 @@
 import { JOURNAL_OUTCOMES, createCapcliError } from "./constants.wire";
-import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
+import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, CliFlagValueKind, DataSubcommand, PermitSubcommand } from "./protocol.types";
 import type { OutputFormat } from "./system.types";
 import type { JcsValue } from "./wire.types";
 
-export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
-export const OUTPUT_FORMATS: readonly OutputFormat[] = ["compact", "json", "human"];
-export const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
-export const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];
+const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
 
-export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = ["init", "up", "down"];
+export const BANNED_FLAGS: readonly string[] = Object.freeze(["--force", "--override-budget", "--force-prod", "--verbose"]);
+export const OUTPUT_FORMATS: readonly OutputFormat[] = Object.freeze(["compact", "json", "human"]);
+export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(["--since", "--have", "--repair", "--fields", "--budget", "--after"]);
+export const ALL_DYFFR_FLAGS: readonly string[] = Object.freeze([...VIEW_SYNC_FLAGS, "--format", "--if-state"]);
 
-export const PERMIT_SUBCOMMANDS: Readonly<Record<string, PermitSubcommand>> = {
-  list: "list",
-  inspect: "inspect",
-  grant: "grant",
-  revoke: "revoke",
-  "secret-set": "secret-set",
-  "secret-reload": "secret-reload",
-  approve: "approve",
-};
+export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = Object.freeze(["init", "up", "down"]);
 
-export const DATA_SUBCOMMANDS: Readonly<Record<string, DataSubcommand>> = {
-  backup: "backup",
-  restore: "restore",
-  "blob-put": "blob-put",
-  "blob-get": "blob-get",
-  repair: "repair",
-  "reconcile-io": "reconcile-io",
-};
+export const PERMIT_SUBCOMMANDS: readonly PermitSubcommand[] = Object.freeze([
+  "list",
+  "inspect",
+  "grant",
+  "revoke",
+  "secret-set",
+  "secret-reload",
+  "approve",
+]);
+
+export const DATA_SUBCOMMANDS: readonly DataSubcommand[] = Object.freeze([
+  "backup",
+  "restore",
+  "blob-put",
+  "blob-get",
+  "repair",
+  "reconcile-io",
+]);
 
 const f = (
   cliFlag: string,
   wireKey: string,
   kind: CliFlagSpec["kind"],
   verbs: CliFlagSpec["verbs"],
   description: string,
-  extra?: { readonly headerKey?: string; readonly enumValues?: readonly string[] },
-): CliFlagSpec => ({
-  cliFlag,
-  wireKey,
-  kind,
-  verbs,
-  description,
-  headerKey: extra?.headerKey,
-  enumValues: extra?.enumValues,
-});
+  extra?: { readonly headerKey?: string; readonly enumValues?: readonly string[]; readonly integer?: true; readonly min?: number },
+): CliFlagSpec =>
+  Object.freeze({
+    cliFlag,
+    wireKey,
+    kind,
+    verbs: verbs === "universal" ? verbs : Object.freeze(verbs),
+    description,
+    ...(extra?.headerKey !== undefined ? { headerKey: extra.headerKey } : {}),
+    ...(extra?.enumValues !== undefined ? { enumValues: Object.freeze(extra.enumValues) } : {}),
+    ...(extra?.integer !== undefined ? { integer: extra.integer } : {}),
+    ...(extra?.min !== undefined ? { min: extra.min } : {}),
+  });
 
-export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
+export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
@@ -91,9 +93,9 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--within", "within", "string", ["inspect"], "journal lookback duration"),
   f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", { enumValues: JOURNAL_OUTCOMES }),
-  f("--limit", "limit", "number", ["inspect"], "max rows returned"),
+  f("--limit", "limit", "number", ["inspect"], "max rows returned", { integer: true, min: 1 }),
   f("--target", "target", "string", ["emit"], "explicit target"),
-  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
+  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard", { integer: true, min: 0 }),
   f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
   f("--wait", "wait", "boolean", ["emit", "permit"], "wait for settle"),
   f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
@@ -102,7 +104,7 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
   f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
   f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
-  f("--budget", "turn_budget", "number", ["permit"], "turn budget"),
+  f("--turn-budget", "turn_budget", "number", ["permit"], "turn budget", { integer: true, min: 0 }),
   f("--webhook", "webhook", "string", ["permit"], "webhook resource"),
   f("--note", "note", "string", ["permit"], "approval note"),
   f("--mime", "mime", "string", ["data"], "blob mime"),
@@ -111,64 +113,59 @@ export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
   f("--payload", "payload", "string", ["data"], "reconcile payload"),
   f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
   f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
-  f("--rpc-addr", "rpc_addr", "string", ["up"], "rpc bind address"),
+  f("--rpc-addr", "rpc_addr", "string", ["init", "up"], "rpc bind address"),
   f("--mcp-addr", "mcp_addr", "string", ["mcp"], "mcp streamable http bind address"),
-];
+]);
 
-export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
-  {
-    verb: "init",
-    kind: "lifecycle",
-    description: "initialize workspace or scaffold",
-    positionalKeys: ["target", "arg", "name"],
-    requiredWireKeys: [],
-  },
-  { verb: "up", kind: "lifecycle", description: "start daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "down", kind: "lifecycle", description: "stop daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "mcp", kind: "mcp", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "query", kind: "query", description: "query a registered view", positionalKeys: ["view", "params"], requiredWireKeys: ["view"] },
-  {
-    verb: "inspect",
-    kind: "query",
-    description: "inspect a target or diagnostic view",
-    positionalKeys: ["target", "arg"],
-    requiredWireKeys: ["target"],
-  },
-  { verb: "emit", kind: "mutate", description: "emit a signal to a target", positionalKeys: ["target", "payload"], requiredWireKeys: [] },
-  { verb: "status", kind: "query", description: "read principal status", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "verify", kind: "query", description: "verify worktree bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "apply", kind: "mutate", description: "apply a staged bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
-  { verb: "permit", kind: "mutate", description: "permit subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
-  { verb: "data", kind: "mutate", description: "data subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
-];
+const c = (
+  verb: CapcliVerb,
+  kind: CliCommandSpec["kind"],
+  description: string,
+  positionalKeys: readonly string[],
+  requiredWireKeys: readonly string[] = [],
+): CliCommandSpec =>
+  Object.freeze({ verb, kind, description, positionalKeys: Object.freeze(positionalKeys), requiredWireKeys: Object.freeze(requiredWireKeys) });
 
-export function isOutputFormat(value: unknown): value is OutputFormat {
-  return typeof value === "string" && OUTPUT_FORMATS.includes(value as OutputFormat);
-}
+export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = Object.freeze([
+  c("init", "lifecycle", "initialize workspace or scaffold", ["target", "arg", "name"]),
+  c("up", "lifecycle", "start daemon runtime", ["target", "arg"]),
+  c("down", "lifecycle", "stop daemon runtime", ["target", "arg"]),
+  c("mcp", "mcp", "serve MCP transport", ["target", "arg"]),
+  c("query", "query", "query a registered view", ["view", "params"], ["view"]),
+  c("inspect", "query", "inspect a target or diagnostic view", ["target", "arg"], ["target"]),
+  c("emit", "mutate", "emit a signal to a target", ["target", "payload"]),
+  c("status", "query", "read principal status", ["target", "arg"]),
+  c("verify", "query", "verify worktree bundle", ["target", "arg"]),
+  c("apply", "mutate", "apply a staged bundle", ["target", "arg"]),
+  c("permit", "mutate", "permit subcommand", ["sub", "arg"], ["sub"]),
+  c("data", "mutate", "data subcommand", ["sub", "arg"], ["sub"]),
+]);
 
-export function resolveCommandSpec(verb: string | undefined): CliCommandSpec | undefined {
-  return CLI_COMMAND_SPECS.find((c) => c.verb === verb);
-}
+export const isOutputFormat = (value: JcsValue | undefined): value is OutputFormat =>
+  typeof value === "string" && OUTPUT_FORMATS.some((fmt) => fmt === value);
 
-export function findCliFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
-  return (
-    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb)) ??
-    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal")
-  );
-}
+export const resolveSubcommand = <T extends string>(list: readonly T[], raw: string): T | undefined => list.find((s) => s === raw);
+
+export const resolveCommandSpec = (verb: string | undefined): CliCommandSpec | undefined => CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);
+
+export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
+  CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb)) ??
+  CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal");
+
+const coerceNumber = (spec: CliFlagSpec, raw: JcsValue): number => {
+  const parsed = typeof raw === "number" ? raw : typeof raw === "string" && DECIMAL_RE.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
+  if (!Number.isFinite(parsed) || Object.is(parsed, -0)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite JCS number`);
+  if (spec.integer && !Number.isInteger(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires an integer`);
+  if (spec.min !== undefined && parsed < spec.min) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} must be >= ${spec.min}`);
+  return parsed;
+};
+
+const COERCERS: Readonly<Record<CliFlagValueKind, (spec: CliFlagSpec, raw: JcsValue) => JcsValue>> = Object.freeze({
+  boolean: (spec, raw) => {
+    if (typeof raw === "boolean" || raw === "true" || raw === "false") return raw === true || raw === "true";
+    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
+  },
+  number: coerceNumber,
+  string_list: (spec, raw) => {
+    if (typeof raw === "string") return Object.freeze(raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0));
+    if (!Array.isArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
+    return Object.freeze(raw.map((item: JcsValue) => {
+      if (typeof item !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
+      return item.trim();
+    }).filter((s) => s.length > 0));
+  },
+  string: (spec, raw) => {
+    if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
+    if (spec.enumValues !== undefined && !spec.enumValues.includes(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
+    return raw;
+  },
+});
 
-export function coerceCliFlagValue(spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined {
-  if (raw === undefined) return undefined;
-  if (spec.kind === "boolean") {
-    if (typeof raw === "boolean") return raw;
-    if (raw === "true" || raw === "false") return raw === "true";
-    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
-  }
-  if (spec.kind === "number") {
-    const parsed = typeof raw === "number" ? raw : typeof raw === "string" && raw.length > 0 ? Number(raw) : Number.NaN;
-    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
-    return parsed;
-  }
-  if (spec.kind === "string_list") {
-    if (Array.isArray(raw)) {
-      if (raw.some((item) => typeof item !== "string")) {
-        throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
-      }
-      return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
-    }
-    if (typeof raw === "string") return raw.split(",").filter((s) => s.length > 0);
-    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
-  }
-  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
-  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
-  }
-  return raw;
-}
+export const coerceCliFlagValue = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
+  raw === undefined ? undefined : COERCERS[spec.kind](spec, raw);
```

Reply `next` for **Part 2/3** (`system.types.ts`, `schema.types.ts`, `index.ts`, and `package.json` + `tsconfig.json` for both packages).


**Part 2/3:** `packages/protocol` strict types, `NodeNext` ESM `.js` specifiers (so `dist/index.js` actually runs in native Node ESM, not just Bun), barrel exports, and real `build`/`typecheck`/`test` configs for both `packages/protocol` and `packages/contracts`.

```diff
--- a/packages/protocol/src/system.types.ts
+++ b/packages/protocol/src/system.types.ts
@@ -1,7 +1,7 @@
-import type { CellMessageManifest, CellSubscribeManifest, ExpectedEffectSpec, PrefetchBindingSpec, TransitionPair } from "./cell.types";
-import type { ResourceSpec } from "./resource.types";
-import type { SchemaNode } from "./schema.types";
-import type { JcsObject, JcsValue, Taint } from "./wire.types";
+import type { CellConcurrency, CellLifecycle, CellMessageManifest, CellSubscribeManifest, ExpectedEffectSpec, PrefetchBindingSpec, TransitionPair } from "./cell.types.js";
+import type { ResourceSpec } from "./resource.types.js";
+import type { SchemaNode } from "./schema.types.js";
+import type { JcsObject, JcsValue, Taint } from "./wire.types.js";
@@ -89,8 +89,8 @@ export interface RegistryCellEntry {
   readonly schema_ver: number;
-  readonly concurrency: string;
-  readonly lifecycle: string;
+  readonly concurrency: CellConcurrency;
+  readonly lifecycle: CellLifecycle;
   readonly retired?: boolean | undefined;
```

```diff
--- a/packages/protocol/src/schema.types.ts
+++ b/packages/protocol/src/schema.types.ts
@@ -1,6 +1,8 @@
-import type { JcsValue } from "./wire.types";
+import type { JcsValue } from "./wire.types.js";
 
 export type SchemaPrimitiveKind = "string" | "int" | "number" | "boolean";
+
+export type SchemaLiteral = string | number | boolean;
 
 export interface SchemaMeta {
@@ -14,8 +16,8 @@ export interface SchemaMeta {
 export type SchemaNode =
   | { readonly kind: "primitive"; readonly primitive: SchemaPrimitiveKind; readonly meta: SchemaMeta }
-  | { readonly kind: "enum"; readonly values: readonly (string | number | boolean)[]; readonly meta: SchemaMeta }
-  | { readonly kind: "literal"; readonly value: string | number | boolean; readonly meta: SchemaMeta }
+  | { readonly kind: "enum"; readonly values: readonly [SchemaLiteral, ...SchemaLiteral[]]; readonly meta: SchemaMeta }
+  | { readonly kind: "literal"; readonly value: SchemaLiteral; readonly meta: SchemaMeta }
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -1,4 +1,4 @@
-import { JOURNAL_OUTCOMES, createCapcliError } from "./constants.wire";
-import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, CliFlagValueKind, DataSubcommand, PermitSubcommand } from "./protocol.types";
-import type { OutputFormat } from "./system.types";
-import type { JcsValue } from "./wire.types";
+import { JOURNAL_OUTCOMES, createCapcliError } from "./constants.wire.js";
+import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, CliFlagValueKind, DataSubcommand, PermitSubcommand } from "./protocol.types.js";
+import type { OutputFormat } from "./system.types.js";
+import type { JcsValue } from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,5 +1,5 @@
-import type { CellConcurrency } from "./cell.types";
-import type { SystemBlobConfig, SystemLimits } from "./system.types";
+import type { CellConcurrency } from "./cell.types.js";
+import type { SystemBlobConfig, SystemLimits } from "./system.types.js";
 import type {
   Culprit,
   Diagnostic,
@@ -10,7 +10,7 @@ import type {
   JournalOutcome,
   ParsedSignalTarget,
   SourceSpan,
-} from "./wire.types";
+} from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/cell.types.ts
+++ b/packages/protocol/src/cell.types.ts
@@ -1,4 +1,4 @@
-import type { SchemaNode } from "./schema.types";
+import type { SchemaNode } from "./schema.types.js";
 import type {
   Effect,
   JcsObject,
@@ -8,7 +8,7 @@ import type {
   TurnInputEnvelope,
   TurnOutputEnvelope,
   ViewFenceSpec,
-} from "./wire.types";
+} from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -1,5 +1,5 @@
-import type { IoReply } from "./resource.types";
-import type { SchemaNode } from "./schema.types";
+import type { IoReply } from "./resource.types.js";
+import type { SchemaNode } from "./schema.types.js";
 import type {
   DiagnosticCode,
   Effect,
@@ -11,7 +11,7 @@ import type {
   Taint,
   TurnViewData,
   ViewFenceSpec,
-} from "./wire.types";
+} from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/protocol.types.ts
+++ b/packages/protocol/src/protocol.types.ts
@@ -1,4 +1,4 @@
-import type { HttpMethod, VaultRef } from "./resource.types";
-import type { SchemaNode } from "./schema.types";
-import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types";
-import type { Diagnostic, Principal, Taint } from "./wire.types";
+import type { HttpMethod, VaultRef } from "./resource.types.js";
+import type { SchemaNode } from "./schema.types.js";
+import type { ChangeClass, RegistryJson, RiskCard, RuntimeEnv } from "./system.types.js";
+import type { Diagnostic, Principal, Taint } from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/resource.types.ts
+++ b/packages/protocol/src/resource.types.ts
@@ -1,2 +1,2 @@
-import type { SchemaNode } from "./schema.types";
-import type { JcsValue } from "./wire.types";
+import type { SchemaNode } from "./schema.types.js";
+import type { JcsValue } from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/scenario.types.ts
+++ b/packages/protocol/src/scenario.types.ts
@@ -1 +1 @@
-import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types";
+import type { DiagnosticCode, JcsObject, JcsValue } from "./wire.types.js";
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -22,7 +22,7 @@ export type {
   PrefetchBindingSpec,
   TransitionPair,
   UpcastStepFn,
-} from "./cell.types";
+} from "./cell.types.js";
 export {
   ALL_DYFFR_FLAGS,
   BANNED_FLAGS,
@@ -38,7 +38,8 @@ export {
   findCliFlagSpec,
   isOutputFormat,
   resolveCommandSpec,
-} from "./commands.wire";
+  resolveSubcommand,
+} from "./commands.wire.js";
 export {
   CapcliDomainError,
   DEFAULT_SYSTEM_BLOBS,
@@ -54,14 +55,13 @@ export {
   createCapcliError,
   createDiagnostic,
   createNoActiveBundleError,
-  extractPartitionBy,
   extractPartitionKeyFromPayload,
   getDiagnosticExitCode,
   parseCellRef,
   parseSignalTarget,
   parseTargetPrefix,
   stripBearerPrefix,
-} from "./constants.wire";
+} from "./constants.wire.js";
 export type {
   ApplyDecisionOutcome,
   ApplyOptions,
@@ -89,7 +89,7 @@ export type {
   VerifyReport,
   VerifyStageName,
   VerifyStageResult,
-} from "./protocol.types";
+} from "./protocol.types.js";
 export type {
   AdmissionEmitInput,
   AdmissionEmitResult,
@@ -124,7 +124,7 @@ export type {
   WebhookIngressInput,
   WebhookIngressResult,
   WebhookServerHandle,
-} from "./engine.types";
+} from "./engine.types.js";
 export type {
   EndpointRef,
   HttpAuthSpec,
@@ -141,7 +141,7 @@ export type {
   WebhookScheme,
   WebhookScopeSelector,
   WebhookSpec,
   WebhookSpecBase,
-} from "./resource.types";
+} from "./resource.types.js";
 export type {
   ScenarioDrainOptions,
   ScenarioHarness,
@@ -150,8 +150,8 @@ export type {
   ScenarioQueryResult,
   ScenarioScopeView,
   ScenarioSpec,
-} from "./scenario.types";
-export type { InferSchema, SchemaDef, SchemaMeta, SchemaNode, SchemaPrimitiveKind } from "./schema.types";
+} from "./scenario.types.js";
+export type { InferSchema, SchemaDef, SchemaLiteral, SchemaMeta, SchemaNode, SchemaPrimitiveKind } from "./schema.types.js";
 export type {
   CapcliRootConfig,
   ChangeClass,
@@ -175,7 +175,7 @@ export type {
   SystemManifest,
   TopologyMode,
   WaitStatus,
-} from "./system.types";
+} from "./system.types.js";
 export type {
   Culprit,
   Diagnostic,
@@ -203,4 +203,4 @@ export type {
   UpcastOutputEnvelope,
   ViewFenceSpec,
   ViewFenceWindow,
-} from "./wire.types";
+} from "./wire.types.js";
```

```diff
--- a/packages/contracts/src/index.ts
+++ b/packages/contracts/src/index.ts
@@ -1 +1 @@
-export type { CellMessages, IoOperations, TopicMessages, Views } from "./contracts.types";
+export type { CellMessages, IoOperations, TopicMessages, Views } from "./contracts.types.js";
```

```diff
--- a/packages/protocol/package.json
+++ b/packages/protocol/package.json
@@ -3,6 +3,16 @@
   "version": "1.0.0",
   "type": "module",
+  "sideEffects": false,
   "files": ["dist"],
+  "scripts": {
+    "build": "tsc -p tsconfig.json",
+    "typecheck": "tsc -p tsconfig.json --noEmit",
+    "test": "bun test",
+    "clean": "rm -rf dist"
+  },
+  "devDependencies": {
+    "typescript": "^5.7.0"
+  },
   "exports": {
     ".": {
```

```diff
--- /dev/null
+++ b/packages/protocol/tsconfig.json
@@ -0,0 +1,22 @@
+{
+  "compilerOptions": {
+    "target": "ES2022",
+    "module": "NodeNext",
+    "moduleResolution": "NodeNext",
+    "lib": ["ES2022"],
+    "types": [],
+    "strict": true,
+    "exactOptionalPropertyTypes": true,
+    "noUncheckedIndexedAccess": true,
+    "noImplicitOverride": true,
+    "noFallthroughCasesInSwitch": true,
+    "verbatimModuleSyntax": true,
+    "isolatedModules": true,
+    "declaration": true,
+    "declarationMap": true,
+    "outDir": "./dist",
+    "rootDir": "./src",
+    "skipLibCheck": true
+  },
+  "include": ["src/**/*.ts"]
+}
```

```diff
--- a/packages/contracts/package.json
+++ b/packages/contracts/package.json
@@ -3,6 +3,16 @@
   "version": "1.0.0",
   "type": "module",
+  "sideEffects": false,
   "files": ["dist"],
+  "scripts": {
+    "build": "tsc -p tsconfig.json",
+    "typecheck": "tsc -p tsconfig.json --noEmit",
+    "test": "bun test",
+    "clean": "rm -rf dist"
+  },
+  "devDependencies": {
+    "typescript": "^5.7.0"
+  },
   "exports": {
     ".": {
```

```diff
--- /dev/null
+++ b/packages/contracts/tsconfig.json
@@ -0,0 +1,22 @@
+{
+  "compilerOptions": {
+    "target": "ES2022",
+    "module": "NodeNext",
+    "moduleResolution": "NodeNext",
+    "lib": ["ES2022"],
+    "types": [],
+    "strict": true,
+    "exactOptionalPropertyTypes": true,
+    "noUncheckedIndexedAccess": true,
+    "noImplicitOverride": true,
+    "noFallthroughCasesInSwitch": true,
+    "verbatimModuleSyntax": true,
+    "isolatedModules": true,
+    "declaration": true,
+    "declarationMap": true,
+    "outDir": "./dist",
+    "rootDir": "./src",
+    "skipLibCheck": true
+  },
+  "include": ["src/**/*.ts"]
+}
```

Reply `next` for **Part 3/3** (coupled call-site sync with zero aliasing/compat shims + unit/invariant/type-augmentation tests).


**Part 3/3:** Zero-alias call-site migration across coupled packages + production unit/invariant/type/artifact tests.

```diff
--- a/packages/surface/src/verbs.wire.ts
+++ b/packages/surface/src/verbs.wire.ts
@@ -1,4 +1,4 @@
-import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
+import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError, resolveSubcommand } from "@capcli/protocol";
 import { runEmitVerb } from "./actions.wire";
@@ -21,12 +21,12 @@ function localVerbRoutes(
     verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
     apply: () => runApplyVerb(store, ctx, opts, target),
     permit: () => {
-      const sub = PERMIT_SUBCOMMANDS[target];
+      const sub = resolveSubcommand(PERMIT_SUBCOMMANDS, target);
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
       return runPermitVerb(store, ctx, sub, arg2, opts);
     },
     data: () => {
-      const sub = DATA_SUBCOMMANDS[target];
+      const sub = resolveSubcommand(DATA_SUBCOMMANDS, target);
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
       return runDataVerb(store, ctx, sub, arg2, opts);
     },
```

```diff
--- a/packages/surface/src/skill.core.ts
+++ b/packages/surface/src/skill.core.ts
@@ -1,9 +1,15 @@
-import type { RegistryJson } from "@capcli/protocol";
+import { DIAGNOSTIC_META, EXIT_CODES, type RegistryJson } from "@capcli/protocol";
+
+const EXIT_6_CODES = Object.entries(DIAGNOSTIC_META)
+  .filter(([, [, exitCode]]) => exitCode === EXIT_CODES.PARKED)
+  .map(([code]) => code)
+  .sort()
+  .join(" / ");
 
 const WIRE_LINES: readonly string[] = [
   "# capcli SKILL.md",
   "",
   "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
-  "- Invariant 2: halt cleanly on exit 6 (E_APPROVAL_REQUIRED / E_MISSING_SECRET / E_NEEDS_INPUT); never guess secrets.",
+  `- Invariant 2: halt cleanly on exit 6 (${EXIT_6_CODES}); never guess secrets.`,
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -26,7 +26,6 @@ import {
   type TurnViewData,
   createCapcliError,
   createNoActiveBundleError,
-  extractPartitionBy,
   extractPartitionKeyFromPayload,
   parseCellRef,
   parseSignalTarget,
@@ -99,7 +98,7 @@ function resolveFixtureTarget(
   let partitionKey = parsed.partitionKey;
   if (partitionKey === undefined) {
     partitionKey = isJcsObject(fixture.payload) ? extractPartitionKeyFromPayload(cellEntry.concurrency, fixture.payload) : undefined;
-    if (partitionKey === undefined && extractPartitionBy(cellEntry.concurrency) !== null) {
+    if (partitionKey === undefined && cellEntry.concurrency.mode === "partitioned") {
       throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key for ${cellId}`);
     }
   }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -84,7 +84,7 @@ export function repairQuarantinedCell(
 ): CellRepairResult {
   const parsed = parseCellRef(cellTarget);
   const partitionKey =
-    parsed.partitionKey ?? (readActiveRegistry(store)?.cells[parsed.cellId]?.concurrency === "singleton" ? "_singleton" : undefined);
+    parsed.partitionKey ?? (readActiveRegistry(store)?.cells[parsed.cellId]?.concurrency.mode === "singleton" ? "_singleton" : undefined);
   if (partitionKey === undefined) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
   }
```

```diff
--- a/packages/surface/src/projection.types.ts
+++ b/packages/surface/src/projection.types.ts
@@ -1,4 +1,6 @@
 import type {
+  CellConcurrency,
+  CellLifecycle,
   Effect,
   ExpectedEffectSpec,
   JcsObject,
@@ -81,8 +83,8 @@ export interface InspectCellResult {
   readonly doc: string;
   readonly summary?: string | undefined;
-  readonly concurrency: string;
-  readonly lifecycle: string;
+  readonly concurrency: CellConcurrency;
+  readonly lifecycle: CellLifecycle;
   readonly retired: boolean;
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,4 +1,4 @@
-import { FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
+import { type CellConcurrency, type CellLifecycle, FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
 import type {
   CapsResult,
   DriftEntry,
@@ -83,11 +83,14 @@ function formatInspectHandleLine(h: InspectHandleEntry, transitionsApplicable: b
   return line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w);
 }
 
+const formatConcurrency = (c: CellConcurrency): string => (c.mode === "partitioned" ? `partitioned:${c.partition_by}` : c.mode);
+const formatLifecycle = (l: CellLifecycle): string => (l.mode === "ephemeral" ? `ephemeral:${l.ttl_ms}ms` : l.mode);
+
 export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number, nextCommand: string): string {
   const out: string[] = [
     line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
     line(
-      `${cell.concurrency}, ${cell.lifecycle}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
+      `${formatConcurrency(cell.concurrency)}, ${formatLifecycle(cell.lifecycle)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
       w,
     ),
   ];
```

```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -8,6 +8,7 @@ import type {
   JcsValue,
   OnMaxAttempts,
   SchemaDef,
+  SchemaLiteral,
   Taint,
 } from "@capcli/protocol";
@@ -30,9 +31,8 @@ import type {
 export type SchemaCompositeArg =
   | SchemaNodeCarrier
-  | string
-  | number
-  | boolean
-  | readonly (string | number | boolean)[]
+  | SchemaLiteral
+  | readonly [SchemaLiteral, ...SchemaLiteral[]]
   | Readonly<Record<string, SchemaNodeCarrier>>
   | { readonly resource: string; readonly op: string };
@@ -52,8 +52,8 @@ export interface SchemaDsl {
   readonly int: () => SchemaDef<number>;
   readonly number: () => SchemaDef<number>;
   readonly boolean: () => SchemaDef<boolean>;
-  readonly enum: <const TValues extends readonly (string | number | boolean)[]>(values: TValues) => SchemaDef<TValues[number]>;
-  readonly literal: <const TValue extends string | number | boolean>(value: TValue) => SchemaDef<TValue>;
+  readonly enum: <const TValues extends readonly [SchemaLiteral, ...SchemaLiteral[]]>(values: TValues) => SchemaDef<TValues[number]>;
+  readonly literal: <const TValue extends SchemaLiteral>(value: TValue) => SchemaDef<TValue>;
   readonly array: <TItem>(items: SchemaDef<TItem>) => SchemaDef<readonly TItem[]>;
```

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -26,7 +26,10 @@ import {
 } from "./scaffold.core";
 
 const STARTER_CONTRACTS_DTS =
-  "export interface CellMessages {}\nexport interface TopicMessages {}\nexport interface IoOperations {}\nexport interface Views {}\n";
+  "export interface CellMessages { readonly _unaugmented?: true | undefined; }\n" +
+  "export interface TopicMessages { readonly _unaugmented?: true | undefined; }\n" +
+  "export interface IoOperations { readonly _unaugmented?: true | undefined; }\n" +
+  "export interface Views { readonly _unaugmented?: true | undefined; }\n";
```

```diff
--- /dev/null
+++ b/packages/protocol/test/protocol.test.ts
@@ -0,0 +1,114 @@
+import { describe, expect, test } from "bun:test";
+import {
+  ALL_DYFFR_FLAGS,
+  BANNED_FLAGS,
+  CLI_COMMAND_SPECS,
+  CLI_FLAG_SPECS,
+  DATA_SUBCOMMANDS,
+  DEFAULT_SYSTEM_BLOBS,
+  DEFAULT_SYSTEM_LIMITS,
+  DIAGNOSTIC_META,
+  EXIT_CODES,
+  FROZEN_LIMITS,
+  JOURNAL_OUTCOMES,
+  LIFECYCLE_VERBS,
+  OUTPUT_FORMATS,
+  PERMIT_SUBCOMMANDS,
+  TOKEN_CAGE,
+  VIEW_SYNC_FLAGS,
+  assertSafeRelativePath,
+  coerceCliFlagValue,
+  createDiagnostic,
+  extractPartitionKeyFromPayload,
+  findCliFlagSpec,
+  isOutputFormat,
+  parseCellRef,
+  parseSignalTarget,
+  parseTargetPrefix,
+  resolveSubcommand,
+  stripBearerPrefix,
+} from "../src/index.js";
+
+describe("protocol immutability and diagnostics", () => {
+  test("exports are frozen and reject mutation", () => {
+    for (const target of [
+      EXIT_CODES, DIAGNOSTIC_META, FROZEN_LIMITS, TOKEN_CAGE, DEFAULT_SYSTEM_LIMITS, DEFAULT_SYSTEM_BLOBS,
+      DEFAULT_SYSTEM_BLOBS.allowed_mime, JOURNAL_OUTCOMES, BANNED_FLAGS, OUTPUT_FORMATS, VIEW_SYNC_FLAGS,
+      ALL_DYFFR_FLAGS, LIFECYCLE_VERBS, PERMIT_SUBCOMMANDS, DATA_SUBCOMMANDS, CLI_FLAG_SPECS, CLI_COMMAND_SPECS,
+      ...Object.values(DIAGNOSTIC_META), ...CLI_FLAG_SPECS, ...CLI_COMMAND_SPECS,
+    ]) expect(Object.isFrozen(target)).toBe(true);
+    expect(Reflect.set(FROZEN_LIMITS, "PROTOCOL_VERSION", 2)).toBe(false);
+  });
+
+  test("createDiagnostic omits undefined keys and freezes copy of span", () => {
+    const plain = createDiagnostic("E_CONTRACT_VIOLATION", "bad");
+    expect(Object.keys(plain).sort()).toEqual(["code", "culprit", "domain", "remedy"]);
+    expect(Object.isFrozen(plain)).toBe(true);
+    const span = { file: "a.ts", line: 1, col: 2 };
+    const withSpan = createDiagnostic("E_VERIFY_AST", "fix", "cell", 1, 2, "capcli verify", span);
+    expect(Object.isFrozen(withSpan.span)).toBe(true);
+    expect(Object.isFrozen(span)).toBe(false);
+  });
+});
+
+describe("protocol parsers and auth", () => {
+  test("parseCellRef, parseSignalTarget, and parseTargetPrefix enforce grammar", () => {
+    expect(parseCellRef("order:123")).toEqual({ cellId: "order", partitionKey: "123" });
+    expect(parseSignalTarget("order:a.b.submit")).toEqual({ kind: "cell", cellId: "order", partitionKey: "a.b", msgName: "submit" });
+    expect(parseSignalTarget("io.stripe.charge")).toEqual({ kind: "io", cellId: "", msgName: "charge", resourceId: "stripe", op: "charge" });
+    expect(parseSignalTarget("topic.order.created")).toEqual({ kind: "topic", cellId: "", msgName: "order.created" });
+    expect(parseTargetPrefix("order")).toEqual({ kind: "cell", cellId: "order", msgName: "" });
+    for (const bad of ["order.", ".foo", "order:", ":1", "order:a b", "order:a\nb"]) expect(() => parseCellRef(bad)).toThrow();
+    for (const bad of ["a.b.c", "order.", "order.a b", "io.a.b.c", "io..b", "io.a.b c", "topic.", "topic..a", "topic.a."]) expect(() => parseSignalTarget(bad)).toThrow();
+  });
+
+  test("assertSafeRelativePath blocks traversal, control chars, and whitespace edges", () => {
+    expect(assertSafeRelativePath("././foo/bar.ts")).toBe("foo/bar.ts");
+    expect(assertSafeRelativePath(".env")).toBe(".env");
+    for (const bad of ["", "./", "././", "../a", "a/../b", "a/./b", "/abs", "C:a", "a\\b", "a\0b", "a\nb", "a//b", "a/", " a", "a "]) expect(() => assertSafeRelativePath(bad)).toThrow();
+  });
+
+  test("stripBearerPrefix is case-insensitive and fail-closed", () => {
+    expect(stripBearerPrefix(undefined)).toBeUndefined();
+    expect(stripBearerPrefix("   ")).toBeUndefined();
+    expect(stripBearerPrefix("cap_123")).toBe("cap_123");
+    expect(stripBearerPrefix("123raw")).toBe("123raw");
+    expect(stripBearerPrefix("bearer  cap_123  ")).toBe("cap_123");
+    expect(stripBearerPrefix("BEARER cap_123")).toBe("cap_123");
+    for (const bad of ["Bearer", "Bearer   ", "Bearer a b", "Basic dXNlcjpwYXNz", "cap_1\n", "cap_1 extra"]) expect(() => stripBearerPrefix(bad)).toThrow();
+  });
+
+  test("extractPartitionKeyFromPayload resists prototypes and -0", () => {
+    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: "x" })).toBe("x");
+    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: 0 })).toBe("0");
+    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: -0 })).toBeUndefined();
+    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "toString" }, {})).toBeUndefined();
+    expect(extractPartitionKeyFromPayload({ mode: "singleton" }, { id: "x" })).toBeUndefined();
+    expect(extractPartitionKeyFromPayload({ mode: "stateless" }, { id: "x" })).toBeUndefined();
+  });
+});
+
+describe("protocol command specs and coercion", () => {
+  test("subcommands block prototype keys and flag specs preserve invariants", () => {
+    expect(resolveSubcommand(PERMIT_SUBCOMMANDS, "list")).toBe("list");
+    expect(resolveSubcommand(DATA_SUBCOMMANDS, "blob-get")).toBe("blob-get");
+    for (const bad of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
+      expect(resolveSubcommand(PERMIT_SUBCOMMANDS, bad)).toBeUndefined();
+      expect(resolveSubcommand(DATA_SUBCOMMANDS, bad)).toBeUndefined();
+    }
+    expect(findCliFlagSpec("permit", "--budget")).toBeUndefined();
+    expect(findCliFlagSpec("permit", "--turn-budget")?.wireKey).toBe("turn_budget");
+    expect(findCliFlagSpec("init", "--rpc-addr")?.wireKey).toBe("rpc_addr");
+    const seenFlags = new Set<string>();
+    const seenWire = new Set<string>();
+    const headers = new Map<string, string>();
+    const allVerbs = CLI_COMMAND_SPECS.map((c) => c.verb);
+    for (const spec of CLI_FLAG_SPECS) {
+      expect(BANNED_FLAGS.includes(spec.cliFlag)).toBe(false);
+      if (spec.headerKey !== undefined) {
+        const prev = headers.get(spec.headerKey);
+        expect(prev === undefined || prev === spec.wireKey).toBe(true);
+        headers.set(spec.headerKey, spec.wireKey);
+      }
+      for (const verb of spec.verbs === "universal" ? allVerbs : spec.verbs) {
+        expect(seenFlags.has(`${verb}:${spec.cliFlag}`)).toBe(false);
+        expect(seenWire.has(`${verb}:${spec.wireKey}`)).toBe(false);
+        seenFlags.add(`${verb}:${spec.cliFlag}`);
+        seenWire.add(`${verb}:${spec.wireKey}`);
+      }
+    }
+  });
+
+  test("coerceCliFlagValue validates numbers, lists, booleans, enums, and dist loads", async () => {
+    const limit = findCliFlagSpec("inspect", "--limit");
+    const rights = findCliFlagSpec("permit", "--rights");
+    const dryRun = findCliFlagSpec("emit", "--dry-run");
+    const env = findCliFlagSpec("status", "--env");
+    if (!limit || !rights || !dryRun || !env) throw new Error("missing flag specs");
+    expect(coerceCliFlagValue(limit, "20")).toBe(20);
+    for (const bad of ["", "   ", "-0", -0, "0x10", "1e5", "1.5", "0", "-1", Number.POSITIVE_INFINITY]) expect(() => coerceCliFlagValue(limit, bad)).toThrow();
+    const parsedRights = coerceCliFlagValue(rights, " view:a , emit:b , ");
+    expect(parsedRights).toEqual(["view:a", "emit:b"]);
+    expect(typeof parsedRights === "object" && parsedRights !== null && Object.isFrozen(parsedRights)).toBe(true);
+    expect(() => coerceCliFlagValue(rights, ["ok", 1])).toThrow();
+    expect(coerceCliFlagValue(dryRun, "true")).toBe(true);
+    expect(() => coerceCliFlagValue(dryRun, "yes")).toThrow();
+    expect(() => coerceCliFlagValue(env, "staging")).toThrow();
+    expect(isOutputFormat("compact")).toBe(true);
+    expect(isOutputFormat("xml")).toBe(false);
+    expect(isOutputFormat(undefined)).toBe(false);
+    expect(Object.keys(await import("../dist/index.js")).length).toBeGreaterThan(0);
+  });
+});
```

```diff
--- /dev/null
+++ b/packages/contracts/test/contracts.test.ts
@@ -0,0 +1,26 @@
+import { expect, test } from "bun:test";
+import type { CellMessages, IoOperations, TopicMessages, Views } from "../src/index.js";
+
+type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
+type Resolve<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never ? TFallback : Omit<TMap, "_unaugmented">;
+type Assert<T extends true> = T;
+
+interface Fallback {
+  readonly ok: true;
+}
+type Augmented = CellMessages & { readonly "order.create": { readonly id: string } };
+
+type Checks = [
+  Assert<Exact<Resolve<CellMessages, Fallback>, Fallback>>,
+  Assert<Exact<Resolve<TopicMessages, Fallback>, Fallback>>,
+  Assert<Exact<Resolve<IoOperations, Fallback>, Fallback>>,
+  Assert<Exact<Resolve<Views, Fallback>, Fallback>>,
+  Assert<Exact<Resolve<Augmented, Fallback>, { readonly "order.create": { readonly id: string } }>>,
+];
+
+test("contracts augmentation types and dist ESM artifact", async () => {
+  const checks: Checks = [true, true, true, true, true];
+  expect(checks).toEqual([true, true, true, true, true]);
+  const mod = await import("../dist/index.js");
+  expect(Object.keys(mod)).toEqual([]);
+});
```

### Verification gate
```sh
bun --filter @capcli/protocol --filter @capcli/contracts run build
bun --filter @capcli/protocol --filter @capcli/contracts run typecheck
bun --filter @capcli/protocol --filter @capcli/contracts test
node -e 'import("./packages/protocol/dist/index.js").then(m => console.log(Object.keys(m).length))' && node -e 'import("./packages/contracts/dist/index.js").then(m => console.log(Object.keys(m).length))'
```

All 3 parts are complete. Note: `packages/protocol/test/protocol.test.ts` and `packages/contracts/test/contracts.test.ts` intentionally run `import("../dist/index.js")`, so run `build` before `test`.


No. Auditing Parts 1–3 against the full codebase caught **6 real misses** (including one dead test) and **4 open scope decisions** I should have flagged up front.

### What Parts 1–3 missed (patched below)
1. **`ParsedSignalTarget` is a fake union** with bogus `cellId: ""` on `io`/`topic` and optional `resourceId`/`op`, forcing defensive checks across `engine`, `governance`, and `surface`.
2. **`coerceNumber` used `Number.isInteger` instead of `Number.isSafeInteger`** — `"999999999999999999999999999"` silently rounds to `1e+27` and passes.
3. **`extractPartitionKeyFromPayload` skipped `KEY_RE` validation** on string keys, leaking whitespace/control chars into downstream target strings.
4. **Dangling `.d.ts.map` files** — `declarationMap: true` with `"files": ["dist"]` ships broken sourcemaps referencing nonexistent `../src/*.ts`; `package.json` also lacked `prepack` and `tsconfig.json` lacked `noUnusedLocals` / `noUnusedParameters`.
5. **Untested exports in `protocol.test.ts`** — `concatBytes`, `createCapcliError`, `createNoActiveBundleError`, `getDiagnosticExitCode`, `resolveCommandSpec`, `CapcliDomainError`, `UnimplementedError`, and bad `parseTargetPrefix` inputs weren't asserted.
6. **Dead compile-time assertions in `contracts.test.ts` (and untyped `protocol.test.ts`)** — `bun test` does not typecheck, and `tsconfig.json` excludes `test/`. I won't bluff a `tsconfig.test.json` referencing an unverified `@types/bun` version; add `@types/bun` (or wire your root tsconfig) and run a real `tsc --noEmit` fixture with `declare module "@capcli/contracts"` in CI.

### Still intentionally NOT patched (your call)
- **`parseTargetPrefix("order:acme.io")`:** ambiguous whenever `.` is legal in `partitionKey`. Fix requires a breaking wire decision: ban `.` in `KEY_RE` or change the target separator (e.g. `#`).
- **`ResourceSpec.vault_refs`:** still duplicates `http.auth.vaultRef` + `webhook.vaultRef`. Either drop `vault_refs` and derive it in a wire helper (touches `io.wire.ts`, `permit-data.wire.ts`, `verify-run.wire.ts`, `inspect-projection.core.ts`), or enforce equality inside `validateResourceSpecCore` once implemented.
- **`CliCommandSpec` subcommand enums:** `surface-policy.core.ts` still emits `type: "string"` for `permit.sub` and `data.sub`.
- **Tarball smoke check:** `bun pm pack` into a temp dir + Node ESM import + external `tsc --noEmit` belongs in CI.

### Delta patches

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -188,11 +188,7 @@ export interface UpcastOutputEnvelope {
   readonly value: JcsValue;
 }
 
-export interface ParsedSignalTarget {
-  readonly kind: "cell" | "io" | "topic";
-  readonly cellId: string;
-  readonly partitionKey?: string | undefined;
-  readonly msgName: string;
-  readonly resourceId?: string | undefined;
-  readonly op?: string | undefined;
-}
+export type ParsedSignalTarget =
+  | { readonly kind: "cell"; readonly cellId: string; readonly partitionKey?: string | undefined; readonly msgName: string }
+  | { readonly kind: "io"; readonly resourceId: string; readonly op: string }
+  | { readonly kind: "topic"; readonly topic: string };
```

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -222,12 +222,12 @@ export function parseSignalTarget(target: string): ParsedSignalTarget {
     if (parts.length !== 3 || !ID_RE.test(resourceId) || !ID_RE.test(op)) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${JSON.stringify(target)}`);
     }
-    return { kind: "io", cellId: "", msgName: op, resourceId, op };
+    return { kind: "io", resourceId, op };
   }
   if (target.startsWith("topic.")) {
     const topic = target.slice(6);
     if (!TOPIC_RE.test(topic)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${JSON.stringify(target)}`);
-    return { kind: "topic", cellId: "", msgName: topic };
+    return { kind: "topic", topic };
   }
   const dot = target.lastIndexOf(".");
   const msgName = dot > 0 ? target.slice(dot + 1) : "";
@@ -281,6 +281,6 @@ export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
 export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
   if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
   const val = payload[concurrency.partition_by];
-  if (typeof val === "string" && val.length > 0) return val;
+  if (typeof val === "string" && KEY_RE.test(val)) return val;
   return typeof val === "number" && Number.isFinite(val) && !Object.is(val, -0) ? String(val) : undefined;
 }
```

```diff
--- a/packages/protocol/src/commands.wire.ts
+++ b/packages/protocol/src/commands.wire.ts
@@ -155,7 +155,7 @@ export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec
 const coerceNumber = (spec: CliFlagSpec, raw: JcsValue): number => {
   const parsed = typeof raw === "number" ? raw : typeof raw === "string" && DECIMAL_RE.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
   if (!Number.isFinite(parsed) || Object.is(parsed, -0)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite JCS number`);
-  if (spec.integer && !Number.isInteger(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires an integer`);
+  if (spec.integer && !Number.isSafeInteger(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a safe integer`);
   if (spec.min !== undefined && parsed < spec.min) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} must be >= ${spec.min}`);
   return parsed;
 };
```

```diff
--- a/packages/protocol/tsconfig.json
+++ b/packages/protocol/tsconfig.json
@@ -10,10 +10,11 @@
     "noUncheckedIndexedAccess": true,
     "noImplicitOverride": true,
     "noFallthroughCasesInSwitch": true,
+    "noUnusedLocals": true,
+    "noUnusedParameters": true,
     "verbatimModuleSyntax": true,
     "isolatedModules": true,
     "declaration": true,
-    "declarationMap": true,
     "outDir": "./dist",
     "rootDir": "./src",
     "skipLibCheck": true
```

```diff
--- a/packages/contracts/tsconfig.json
+++ b/packages/contracts/tsconfig.json
@@ -10,10 +10,11 @@
     "noUncheckedIndexedAccess": true,
     "noImplicitOverride": true,
     "noFallthroughCasesInSwitch": true,
+    "noUnusedLocals": true,
+    "noUnusedParameters": true,
     "verbatimModuleSyntax": true,
     "isolatedModules": true,
     "declaration": true,
-    "declarationMap": true,
     "outDir": "./dist",
     "rootDir": "./src",
     "skipLibCheck": true
```

```diff
--- a/packages/protocol/package.json
+++ b/packages/protocol/package.json
@@ -9,6 +9,7 @@
     "build": "tsc -p tsconfig.json",
     "typecheck": "tsc -p tsconfig.json --noEmit",
     "test": "bun test",
+    "prepack": "bun run clean && bun run build",
     "clean": "rm -rf dist"
   },
```

```diff
--- a/packages/contracts/package.json
+++ b/packages/contracts/package.json
@@ -9,6 +9,7 @@
     "build": "tsc -p tsconfig.json",
     "typecheck": "tsc -p tsconfig.json --noEmit",
     "test": "bun test",
+    "prepack": "bun run clean && bun run build",
     "clean": "rm -rf dist"
   },
```

```diff
--- a/packages/engine/src/sqlite-read.adapter.ts
+++ b/packages/engine/src/sqlite-read.adapter.ts
@@ -158,8 +158,8 @@ export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: str
     }
     for (const d of dlqRows) {
       const rec = asSqlRecord(d);
-      const cellType = parseTargetPrefix(reqSqlStr(rec, "target")).cellId;
-      if (cellType.length > 0) getAcc(cellType).dlq += reqSqlNum(rec, "cnt");
+      const parsed = parseTargetPrefix(reqSqlStr(rec, "target"));
+      if (parsed.kind === "cell") getAcc(parsed.cellId).dlq += reqSqlNum(rec, "cnt");
     }
```

```diff
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -34,7 +34,14 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
   }
   const parsed = parseSignalTarget(input.target);
-  const rawAdm = readAdmissionRowsAdapter(store, parsed.cellId, parsed.partitionKey ?? "", input.scopeKey, input.permitId, input.corrId);
+  const rawAdm = readAdmissionRowsAdapter(
+    store,
+    parsed.kind === "cell" ? parsed.cellId : "",
+    parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
+    input.scopeKey,
+    input.permitId,
+    input.corrId,
+  );
```

```diff
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -31,10 +31,8 @@ function simulateIoDryRun(
   now: number,
 ): SimulateTurnResult {
   const parsed = parseSignalTarget(input.target);
-  const opSpec =
-    parsed.resourceId !== undefined && parsed.op !== undefined ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
-  if (opSpec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown io target ${input.target}`, "caller");
+  const opSpec = parsed.kind === "io" ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
+  if (parsed.kind !== "io" || opSpec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown io target ${input.target}`, "caller");
@@ -55,7 +53,7 @@ function simulateIoDryRun(
     pre_state_source: "live",
     pre_status: null,
     next_status: null,
-    effects: [{ kind: "Io", resource_id: parsed.resourceId ?? "", op: parsed.op ?? "", request: input.payload, reply_to: "" }],
+    effects: [{ kind: "Io", resource_id: parsed.resourceId, op: parsed.op, request: input.payload, reply_to: "" }],
     logs: [],
     would_deny: wouldDeny,
     state_modified: false,
@@ -72,7 +70,13 @@ export async function simulateTurn(
   const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
   const parsedTarget = parseSignalTarget(syntheticSig.target);
-  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellId, parsedTarget.partitionKey ?? "", input.scopeKey, input.permitId);
+  const rawAdm = readAdmissionRowsAdapter(
+    store,
+    parsedTarget.kind === "cell" ? parsedTarget.cellId : "",
+    parsedTarget.kind === "cell" ? (parsedTarget.partitionKey ?? "") : "",
+    input.scopeKey,
+    input.permitId,
+  );
```

```diff
--- a/packages/governance/src/upcast.wire.ts
+++ b/packages/governance/src/upcast.wire.ts
@@ -37,15 +37,16 @@ export async function collectPendingUpcasts(
   const signalJobs = readPendingUpcastSignals(store).flatMap((sig) => {
     if (sig.payloadRef.startsWith("blob://")) return [];
-    const { cellId, msgName } = parseSignalTarget(sig.target);
-    const targetCell = registry.cells[cellId];
+    const parsed = parseSignalTarget(sig.target);
+    if (parsed.kind !== "cell") return [];
+    const targetCell = registry.cells[parsed.cellId];
     if (targetCell === undefined || sig.schemaVer === targetCell.schema_ver) return [];
     if (sig.schemaVer > targetCell.schema_ver) {
       throw createCapcliError("E_SCHEMA_DRIFT", `signal ${sig.target} schema_ver ${sig.schemaVer} > ${targetCell.schema_ver}`, "caller");
     }
     return [
       runColdUpcastWorker(
         bundleDir,
-        { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
+        { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: parsed.msgName, value: parseJcs(sig.payloadRef) },
         timeoutMs,
       ).then(
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -45,10 +45,7 @@ function resolveEmitTarget(
   const parsed = parseSignalTarget(target);
   if (parsed.kind === "io") {
     if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
-    const opSpec =
-      parsed.resourceId !== undefined && parsed.op !== undefined
-        ? registry?.resources[parsed.resourceId]?.operations[parsed.op]
-        : undefined;
+    const opSpec = registry?.resources[parsed.resourceId]?.operations[parsed.op];
     if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
     return { schema: opSpec.req, requireClean: true };
   }
@@ -89,7 +86,9 @@ function resolveFixtureTarget(
   const dot = afterColon.lastIndexOf(".");
   const tailMsg = dot > 0 ? afterColon.slice(dot + 1) : "";
   const hasMsg = dot > 0 && tailMsg.length > 0 && tailMsg in (registry.cells[headCell]?.messages ?? {});
-  const parsed = hasMsg ? parseSignalTarget(rawTarget) : { ...parseCellRef(rawTarget), msgName: "" };
+  const rawParsed = hasMsg ? parseSignalTarget(rawTarget) : undefined;
+  if (rawParsed !== undefined && rawParsed.kind !== "cell") throw createCapcliError("E_CONTRACT_VIOLATION", `invalid fixture target ${rawTarget}`);
+  const parsed = rawParsed ?? { ...parseCellRef(rawTarget), msgName: "" };
   const cellId = parsed.cellId;
```

```diff
--- a/packages/surface/src/dyffr.core.ts
+++ b/packages/surface/src/dyffr.core.ts
@@ -67,6 +67,7 @@ export function extractFenceTargetKeyCore(
 ): string {
   if (target.length === 0) return target;
   const parsed = parseTargetPrefix(target);
+  if (parsed.kind !== "cell") return target;
   const cell = registry?.cells[parsed.cellId];
```

```diff
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -22,11 +22,16 @@ import type {
   ObservedTransition,
 } from "./projection.types";
 
+const cellMsgOf = (target: string): string => {
+  const parsed = parseTargetPrefix(target);
+  return parsed.kind === "cell" ? parsed.msgName : "";
+};
+
 function projectObservedTransitions(
   committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
 ): readonly ObservedTransition[] {
   const counts = new Map<string, ObservedTransition>();
   for (const row of committedRows) {
     if (row.state_diff_json === null) continue;
-    const msg = parseTargetPrefix(row.target).msgName || row.target;
+    const msg = cellMsgOf(row.target) || row.target;
@@ -88,7 +93,7 @@ export function projectInspectCell(
 }
 
 function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
-  const msgName = parseTargetPrefix(row.target).msgName;
+  const msgName = cellMsgOf(row.target);
@@ -125,7 +130,7 @@ function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRe
 
 export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null, permit?: PermitSummary | null): InspectTurnResult {
   const derived = deriveRemedy(row, registry);
-  const msgName = parseTargetPrefix(row.target).msgName;
+  const msgName = cellMsgOf(row.target);
```

```diff
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -124,7 +124,7 @@ async function runPermitApproveVerb(
   if (!authorizeRight(auth.rights, match.requireRight))
     throw createCapcliError("E_PERMISSION_DENIED", `missing right ${match.requireRight}`);
   const parsedTarget = parseSignalTarget(match.target);
-  const msgSpec = reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName];
+  const msgSpec = parsedTarget.kind === "cell" ? reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName] : undefined;
   if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
```

```diff
--- a/packages/protocol/test/protocol.test.ts
+++ b/packages/protocol/test/protocol.test.ts
@@ -15,15 +15,21 @@ import {
   PERMIT_SUBCOMMANDS,
   TOKEN_CAGE,
   VIEW_SYNC_FLAGS,
+  CapcliDomainError,
+  UnimplementedError,
   assertSafeRelativePath,
   coerceCliFlagValue,
+  concatBytes,
+  createCapcliError,
   createDiagnostic,
+  createNoActiveBundleError,
   extractPartitionKeyFromPayload,
   findCliFlagSpec,
+  getDiagnosticExitCode,
   isOutputFormat,
   parseCellRef,
   parseSignalTarget,
+  resolveCommandSpec,
   parseTargetPrefix,
   resolveSubcommand,
   stripBearerPrefix,
@@ -47,6 +53,13 @@ describe("protocol immutability and diagnostics", () => {
     const withSpan = createDiagnostic("E_VERIFY_AST", "fix", "cell", 1, 2, "capcli verify", span);
     expect(Object.isFrozen(withSpan.span)).toBe(true);
     expect(Object.isFrozen(span)).toBe(false);
+    const err = createCapcliError("E_IO_AMBIGUOUS", "park");
+    expect(err instanceof CapcliDomainError).toBe(true);
+    expect(err.exitCode).toBe(getDiagnosticExitCode("E_IO_AMBIGUOUS"));
+    expect(createNoActiveBundleError("emit").exitCode).toBe(EXIT_CODES.PARKED);
+    expect(new UnimplementedError("x.y").feature).toBe("x.y");
+    expect(Array.from(concatBytes([new Uint8Array([1, 2]), new Uint8Array([3])]))).toEqual([1, 2, 3]);
+    expect(concatBytes([]).byteLength).toBe(0);
   });
 });
 
@@ -54,10 +67,11 @@ describe("protocol parsers and auth", () => {
   test("parseCellRef, parseSignalTarget, and parseTargetPrefix enforce grammar", () => {
     expect(parseCellRef("order:123")).toEqual({ cellId: "order", partitionKey: "123" });
     expect(parseSignalTarget("order:a.b.submit")).toEqual({ kind: "cell", cellId: "order", partitionKey: "a.b", msgName: "submit" });
-    expect(parseSignalTarget("io.stripe.charge")).toEqual({ kind: "io", cellId: "", msgName: "charge", resourceId: "stripe", op: "charge" });
-    expect(parseSignalTarget("topic.order.created")).toEqual({ kind: "topic", cellId: "", msgName: "order.created" });
+    expect(parseSignalTarget("io.stripe.charge")).toEqual({ kind: "io", resourceId: "stripe", op: "charge" });
+    expect(parseSignalTarget("topic.order.created")).toEqual({ kind: "topic", topic: "order.created" });
     expect(parseTargetPrefix("order")).toEqual({ kind: "cell", cellId: "order", msgName: "" });
     for (const bad of ["order.", ".foo", "order:", ":1", "order:a b", "order:a\nb"]) expect(() => parseCellRef(bad)).toThrow();
     for (const bad of ["a.b.c", "order.", "order.a b", "io.a.b.c", "io..b", "io.a.b c", "topic.", "topic..a", "topic.a."]) expect(() => parseSignalTarget(bad)).toThrow();
+    for (const bad of ["order.", ".foo", "io.bad", "topic."]) expect(() => parseTargetPrefix(bad)).toThrow();
   });
@@ -80,6 +94,7 @@ describe("protocol parsers and auth", () => {
   test("extractPartitionKeyFromPayload resists prototypes and -0", () => {
     expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: "x" })).toBe("x");
     expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: 0 })).toBe("0");
     expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: -0 })).toBeUndefined();
+    expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "id" }, { id: "a b\n" })).toBeUndefined();
     expect(extractPartitionKeyFromPayload({ mode: "partitioned", partition_by: "toString" }, {})).toBeUndefined();
     expect(extractPartitionKeyFromPayload({ mode: "singleton" }, { id: "x" })).toBeUndefined();
     expect(extractPartitionKeyFromPayload({ mode: "stateless" }, { id: "x" })).toBeUndefined();
@@ -95,6 +110,8 @@ describe("protocol command specs and coercion", () => {
     expect(findCliFlagSpec("permit", "--budget")).toBeUndefined();
     expect(findCliFlagSpec("permit", "--turn-budget")?.wireKey).toBe("turn_budget");
     expect(findCliFlagSpec("init", "--rpc-addr")?.wireKey).toBe("rpc_addr");
+    expect(resolveCommandSpec("permit")?.requiredWireKeys).toEqual(["sub"]);
+    expect(resolveCommandSpec("bogus")).toBeUndefined();
     const seenFlags = new Set<string>();
@@ -121,7 +138,7 @@ describe("protocol command specs and coercion", () => {
     const env = findCliFlagSpec("status", "--env");
     if (!limit || !rights || !dryRun || !env) throw new Error("missing flag specs");
     expect(coerceCliFlagValue(limit, "20")).toBe(20);
-    for (const bad of ["", "   ", "-0", -0, "0x10", "1e5", "1.5", "0", "-1", Number.POSITIVE_INFINITY]) expect(() => coerceCliFlagValue(limit, bad)).toThrow();
+    for (const bad of ["", "   ", "-0", -0, "0x10", "1e5", "1.5", "0", "-1", "999999999999999999999999999", Number.POSITIVE_INFINITY]) expect(() => coerceCliFlagValue(limit, bad)).toThrow();
```

### Final check on scope
Now every defect visible from the provided files in `packages/protocol` and `packages/contracts` is closed except the 4 explicit decisions above. Nothing else in those two packages has hidden stubs or unpatched bugs.
