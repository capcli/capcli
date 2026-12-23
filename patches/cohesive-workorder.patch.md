**4 parts total (`1/4` – `4/4`):**
- **1/4:** `@capcli/protocol` + `@capcli/sdk` *(below)*
- **2/4:** `@capcli/engine` (incl. single canonical `parseRegistryJsonCore` deleting both 330-line copies)
- **3/4:** `@capcli/governance`
- **4/4:** `@capcli/surface` + `@capcli/cli`

---

### Part 1/4 — `@capcli/protocol` + `@capcli/sdk`

```diff
--- a/packages/protocol/src/ssrf.core.ts
+++ b/packages/protocol/src/ssrf.core.ts
@@ -80,7 +80,7 @@ function isBlockedIpv6(ip: string): boolean {
     return isBlockedIpv4(hi >> 8, hi & 255, lo >> 8);
   }
   const first = groups[0] ?? 0;
-  if (first === 0xfc || first === 0xfd) return true;
+  if ((first & 0xfe00) === 0xfc00) return true;
   if (first >= 0xfe80 && first <= 0xfebf) return true;
   if (first >> 8 === 0xff) return true;
   return false;
```

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -117,7 +117,6 @@ export interface SignalRecord {
   readonly scope_key: string;
   readonly corr_id: string;
   readonly causation_id: string | null;
-  readonly reply_to: string | null;
   readonly cancel_key: string | null;
   readonly deliver_at: number;
   readonly idempotency_key: string;
```

```diff
--- a/packages/protocol/src/commands.core.ts
+++ b/packages/protocol/src/commands.core.ts
@@ -52,16 +52,14 @@ const f = (
   });
 
 export const DYFFR_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
-  f("--format", "format", "string", "universal", "output format", {
-    headerKey: TRANSPORT_HEADERS.EXPLICIT_FORMAT,
-    enumValues: OUTPUT_FORMATS,
-  }),
-  f("--since", "since", "string", ["emit", "status", "inspect", "query"], "sync since cursor"),
-  f("--have", "have", "string", ["emit", "status", "inspect", "query"], "sync have cursor"),
-  f("--repair", "repair", "boolean", ["emit", "status", "inspect", "query"], "repair sync cache"),
-  f("--fields", "fields", "string_list", ["emit", "status", "inspect", "query"], "selected fields"),
-  f("--budget", "budget", "number", ["emit", "status", "inspect", "query"], "sync budget", { integer: true, min: 1 }),
-  f("--after", "after", "string", ["emit", "status", "inspect", "query"], "pagination after cursor"),
-  f("--if-state", "if_state", "string", ["emit", "status", "inspect", "query"], "conditional state guard"),
+  f("--format", "format", "string", "universal", "output format", { enumValues: OUTPUT_FORMATS }),
+  f("--since", "since", "string", ["status", "inspect", "query"], "sync since cursor"),
+  f("--have", "have", "string", ["status", "inspect", "query"], "sync have cursor"),
+  f("--repair", "repair", "boolean", ["status", "inspect", "query"], "repair sync cache"),
+  f("--fields", "fields", "string_list", ["status", "inspect", "query"], "selected fields"),
+  f("--budget", "budget", "number", ["status", "inspect", "query"], "sync budget", { integer: true, min: 1 }),
+  f("--after", "after", "string", ["status", "inspect", "query"], "pagination after cursor"),
+  f("--if-state", "if_state", "string", ["emit"], "conditional state guard"),
 ]);
```

```diff
--- a/packages/protocol/src/decode.core.ts
+++ b/packages/protocol/src/decode.core.ts
@@ -1,4 +1,5 @@
 import { createCapcliError } from "./errors.core.js";
+import { isPlainObject } from "./validators.core.js";
 import type { JcsObject, JcsValue } from "./wire.types.js";
 
 export function reqStr(rec: JcsObject, key: string): string {
@@ -57,15 +58,9 @@ export function reqEnum(rec: JcsObject, key: string, values: readonly string[]):
   return value;
 }
 
-function isJcsPlainObject(value: JcsValue | undefined): value is JcsObject {
-  if (value === null || typeof value !== "object") return false;
-  const proto: object | null = Object.getPrototypeOf(value);
-  return proto === Object.prototype || proto === null;
-}
-
 export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
   const value = rec[key];
-  if (!isJcsPlainObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
+  if (!isPlainObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
   return value;
 }
```

```diff
--- a/packages/protocol/src/validators.core.ts
+++ b/packages/protocol/src/validators.core.ts
@@ -8,6 +8,7 @@ import type { JcsObject, JcsValue } from "./wire.types.js";
 export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
 export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
 export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
+export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;
 
 const CTRL_RE = /[\x00-\x1f\x7f]/;
 const CRLF_RE = /[\r\n\0]/;
@@ -54,9 +55,14 @@ export function assertSha256Hex(digest: string, culprit: "engine" | "cell" | "ca
 }
 
 export function assertBundleSha64(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
-  if (!SHA256_HEX_RE.test(digest) || digest.length !== 64)
+  if (!SHA256_HEX_RE.test(digest))
     throw createCapcliError("E_CONTRACT_VIOLATION", "bundle sha256 must be the full 64-char lowercase hex digest", culprit);
   return digest;
+}
+
+export function assertSnapshotId(value: string): string {
+  if (!SNAPSHOT_ID_RE.test(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe snapshot id ${value}`, "engine");
+  return value;
 }
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -78,6 +78,7 @@ export {
   assertEntityId,
   assertFieldPath,
   assertSafeRelativePath,
   assertSha256Hex,
+  assertSnapshotId,
   cmpLex,
   extractErrCode,
   hasOwn,
@@ -87,6 +88,7 @@ export {
   ENTITY_ID_RE,
   FIELD_PATH_RE,
   SHA256_HEX_RE,
+  SNAPSHOT_ID_RE,
 } from "./validators.core.js";
```

```diff
--- a/packages/sdk/src/effects.core.ts
+++ b/packages/sdk/src/effects.core.ts
@@ -1,4 +1,4 @@
-import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError } from "@capcli/protocol";
+import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError, hasOwn } from "@capcli/protocol";
 
 const EFFECT_KIND_SET = new Set<string>(EFFECT_KINDS);
 
@@ -12,13 +12,13 @@ export function flattenEffects(raw: readonly EffectLike[] | object): readonly Ef
       if (!item) continue;
       if (Array.isArray(item)) {
         for (const nested of item) {
-          if (typeof nested !== "object" || nested === null || !("kind" in nested) || !EFFECT_KIND_SET.has(nested.kind))
+          if (typeof nested !== "object" || nested === null || !hasOwn(nested, "kind") || !EFFECT_KIND_SET.has(nested.kind))
             return fail("invalid nested effect");
           out.push(nested);
         }
         continue;
       }
-      if (typeof item !== "object" || !("kind" in item) || !EFFECT_KIND_SET.has(item.kind)) return fail("invalid effect");
+      if (typeof item !== "object" || !hasOwn(item, "kind") || !EFFECT_KIND_SET.has(item.kind)) return fail("invalid effect");
       out.push(item);
     }
     return Object.freeze(out);
```

```diff
--- a/packages/sdk/src/hmac.core.ts
+++ b/packages/sdk/src/hmac.core.ts
@@ -1,16 +1,10 @@
-import { type Culprit, createCapcliError } from "@capcli/protocol";
+import { assertSha256Hex, createCapcliError } from "@capcli/protocol";
 import { canonicalizeJcsCore } from "./jcs.core.js";
 
-const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
-
-export const assertSha256HexCore = (digest: string, culprit: Culprit = "caller"): string => {
-  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid sha256 hex digest", culprit);
-  return digest;
-};
-
 export const deriveTurnUuidCore = (permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string => {
   if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
     throw createCapcliError("E_CONTRACT_VIOLATION", "invalid turn uuid inputs");
-  const hex = assertSha256HexCore(sha256(canonicalizeJcsCore([permitId, signalId, opSeq])), "engine");
+  const hex = assertSha256Hex(sha256(canonicalizeJcsCore([permitId, signalId, opSeq])), "engine");
   const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
   return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
 };
```

```diff
--- a/packages/sdk/src/resource.core.ts
+++ b/packages/sdk/src/resource.core.ts
@@ -1,4 +1,9 @@
 import {
+  AUTH_TYPES,
+  DELIVERY_MODES,
+  HTTP_METHODS,
+  WEBHOOK_SCHEMES,
+  assertSha256Hex,
   type EndpointRef,
   type HttpTransportSpec,
   type JcsValue,
@@ -8,7 +13,6 @@ import {
   type WebhookSpec,
   createCapcliError,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { assertSha256HexCore } from "./hmac.core.js";
 import { assertStrictJcsCore } from "./jcs.core.js";
 import type {
   InferOpReq,
@@ -26,10 +30,6 @@ interface ResourceState {
   readonly webhookRefs: readonly VaultRef[];
 }
 
-const HTTP_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
-const AUTH_TYPES = new Set<string>(["bearer", "basic", "hmac"]);
-const DELIVERY_MODES = new Set<string>(["idempotent", "at_most_once"]);
-const WEBHOOK_SCHEMES = new Set<string>(["hmac_sha256", "stripe_v1", "rfc_standard", "ed25519"]);
 const fail = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg);
 };
@@ -44,7 +44,7 @@ export const immutablePropCore = (value: object): PropertyDescriptor => ({ value
 
 const normalizeHttp = (spec: HttpTransportSpec): HttpTransportSpec => {
   if (!isEndpointRef(spec.baseUrlRef)) return fail(`invalid baseUrlRef ${spec.baseUrlRef}`);
-  if (!AUTH_TYPES.has(spec.auth.type)) return fail(`invalid auth type ${spec.auth.type}`);
+  if (!AUTH_TYPES.includes(spec.auth.type)) return fail(`invalid auth type ${spec.auth.type}`);
   return Object.freeze({
     baseUrlRef: spec.baseUrlRef,
     auth: Object.freeze({ type: spec.auth.type, vaultRef: assertVaultRef(spec.auth.vaultRef) }),
@@ -58,7 +58,7 @@ const normalizeLock = (spec: OpenApiLockSpec): OpenApiLockSpec =>
   !Array.isArray(spec.ops) || spec.ops.length === 0
     ? fail("openapiLock ops must be non-empty")
     : Object.freeze({
-        specSha256: assertSha256HexCore(spec.specSha256),
+        specSha256: assertSha256Hex(spec.specSha256),
         ops: Object.freeze([...new Set(spec.ops.map((op) => assertSafeEntityIdCore(op, "openapiLock op")))]),
       });
 const normalizeOps = <
@@ -73,9 +73,9 @@ const normalizeOps = <
         if (typeof rawOp !== "object" || rawOp === null || !isResourceOpInput(rawOp)) return fail(`invalid operation ${name}`);
         const op = rawOp;
         assertSafeEntityIdCore(name, "resource op");
-        if (!HTTP_METHODS.has(op.method)) return fail(`invalid http method ${op.method} on ${name}`);
+        if (!HTTP_METHODS.includes(op.method)) return fail(`invalid http method ${op.method} on ${name}`);
         if (typeof op.path !== "string" || !op.path.startsWith("/") || op.path.includes("\0")) return fail(`invalid path on ${name}`);
-        if (!DELIVERY_MODES.has(op.delivery)) return fail(`invalid delivery mode ${op.delivery} on ${name}`);
+        if (!DELIVERY_MODES.includes(op.delivery)) return fail(`invalid delivery mode ${op.delivery} on ${name}`);
         if (op.idempotencyHeader !== undefined) assertNonEmptyCore(op.idempotencyHeader, `${name}.idempotencyHeader`);
         if (!op.req?.node || !op.res?.node) return fail(`missing req/res schema on ${name}`);
         return [
@@ -94,7 +94,7 @@ const normalizeOps = <
 };
 const normalizeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
   assertNonEmptyCore(spec.signatureHeader, "webhook signatureHeader");
-  if (!WEBHOOK_SCHEMES.has(spec.scheme)) return fail(`invalid webhook scheme ${spec.scheme}`);
+  if (!WEBHOOK_SCHEMES.includes(spec.scheme)) return fail(`invalid webhook scheme ${spec.scheme}`);
   if (!Number.isFinite(spec.toleranceSeconds) || spec.toleranceSeconds <= 0) return fail("webhook toleranceSeconds must be > 0");
   if (parseSignalTarget(spec.target).kind !== "cell") return fail("webhook target must be a cell message");
   if ((spec.scopeKey !== undefined) === (spec.scopeKeyFrom !== undefined))
```

```diff
--- a/packages/sdk/src/schema.core.ts
+++ b/packages/sdk/src/schema.core.ts
@@ -1,9 +1,16 @@
-import { type SchemaDef, type SchemaMeta, type SchemaNode, type SchemaPrimitiveKind, createCapcliError } from "@capcli/protocol";
+import {
+  ENTITY_ID_RE,
+  type SchemaDef,
+  type SchemaMeta,
+  type SchemaNode,
+  type SchemaPrimitiveKind,
+  createCapcliError,
+  hasOwn,
+} from "@capcli/protocol";
 import type { SchemaNodeCarrier } from "./builder.phase.types.js";
 import type { SchemaCompositeArg } from "./builder.types.js";
 
-const ENTITY_ID_RE = /^[A-Za-z0-9_-]+$/;
-const PRIMITIVES = new Set<string>(["string", "int", "number", "boolean"]);
+const PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
 const EMPTY_META: SchemaMeta = Object.freeze({});
 const fail = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg);
@@ -19,16 +26,16 @@ const isValidLit = (v: string | number | boolean): boolean =>
   typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0));
 const isNode = (v: SchemaNode | SchemaNodeCarrier): v is SchemaNode =>
-  typeof v === "object" && v !== null && "kind" in v && "meta" in v && typeof v.meta === "object" && v.meta !== null;
+  typeof v === "object" && v !== null && hasOwn(v, "kind") && hasOwn(v, "meta") && typeof v.meta === "object" && v.meta !== null;
 const isIoReplyArg = (arg: SchemaCompositeArg): arg is { readonly resource: string; readonly op: string } =>
   typeof arg === "object" &&
   arg !== null &&
   !Array.isArray(arg) &&
-  "resource" in arg &&
+  hasOwn(arg, "resource") &&
   typeof arg.resource === "string" &&
-  "op" in arg &&
+  hasOwn(arg, "op") &&
   typeof arg.op === "string";
 const isSchemaCarrier = (arg: SchemaCompositeArg): arg is SchemaNodeCarrier =>
-  typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isIoReplyArg(arg) && "node" in arg && isNode(arg.node);
+  typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isIoReplyArg(arg) && hasOwn(arg, "node") && isNode(arg.node);
 const isShapeRecord = (arg: SchemaCompositeArg): arg is Readonly<Record<string, SchemaNodeCarrier>> =>
   typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isIoReplyArg(arg) && !isSchemaCarrier(arg);
 const isOptionalNode = (node: SchemaNode): boolean => node.kind === "optional" || (node.kind === "nullable" && isOptionalNode(node.inner));
@@ -94,7 +101,7 @@ function wrap<TOutput>(node: SchemaNode): SchemaDef<TOutput> {
 }
 
 export const createSchemaNodeCore = <TOutput>(primitive: SchemaPrimitiveKind): SchemaDef<TOutput> =>
-  PRIMITIVES.has(primitive) ? wrap<TOutput>({ kind: "primitive", primitive, meta: EMPTY_META }) : fail(`invalid primitive ${primitive}`);
+  PRIMITIVES.includes(primitive) ? wrap<TOutput>({ kind: "primitive", primitive, meta: EMPTY_META }) : fail(`invalid primitive ${primitive}`);
```

```diff
--- a/packages/sdk/src/cell-runtime.core.ts
+++ b/packages/sdk/src/cell-runtime.core.ts
@@ -1,6 +1,7 @@
 import {
   type BuiltCellModule,
   type CellAwaitIoOptions,
   type CellAwaitSendOptions,
   type CellContext,
   type CellManifest,
@@ -10,16 +11,22 @@ import {
   type JcsObject,
   type JcsValue,
   type Taint,
+  TAINT_VALUES,
   type TurnContextWire,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type ViewFenceSpec,
   type ViewFenceWindow,
   createCapcliError,
+  isPlainObject,
+  optStr,
   parseSignalTarget,
+  reqNum,
+  reqStr,
+  reqStrArr,
 } from "@capcli/protocol";
 import type { SignalPrecondition } from "@capcli/protocol";
 import type { TurnViewData } from "@capcli/protocol";
 import { flattenEffects } from "./effects.core.js";
 import { deriveTurnUuidCore } from "./hmac.core.js";
-import { assertStrictJcsCore, isJcsObjectValueCore } from "./jcs.core.js";
+import { assertStrictJcsCore } from "./jcs.core.js";
 import { assertNonEmptyCore, assertSafeEntityIdCore } from "./schema.core.js";
 
-export type HandlerFnT = (input: never) => unknown;
-
-type HandlerFn = HandlerFnT;
+export type HandlerFnT = (input: never) => object | JcsValue | undefined;
 
 export const fail = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg);
@@ -28,31 +35,19 @@ export const fail = (msg: string): never => {
 export const once = <T>(curr: T | undefined, label: string, next: T): T =>
   curr === undefined ? next : fail(`${label} already configured`);
 
-const TAINT_SET = new Set<string>(["clean", "untrusted"]);
+const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && TAINT_VALUES.some((t) => t === v);
 
-export const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && TAINT_SET.has(v);
-
-export const reqObj = (v: JcsValue | undefined, label: string): JcsObject =>
-  isJcsObjectValueCore(v) ? v : fail(`${label} must be object`);
-
-export const reqStr = (rec: JcsObject, k: string, label: string): string =>
-  typeof rec[k] === "string" ? rec[k] : fail(`${label}.${k} must be string`);
-
-export const reqNum = (rec: JcsObject, k: string, label: string): number =>
-  typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : fail(`${label}.${k} must be finite number`);
-
-export const optStr = (rec: JcsObject, k: string, label: string): string | undefined =>
-  rec[k] === undefined ? undefined : reqStr(rec, k, label);
-
-export const optStrArr = (rec: JcsObject, k: string, label: string): readonly string[] | undefined => {
-  const v = rec[k];
-  if (v === undefined) return undefined;
-  return Array.isArray(v) && v.every((x): x is string => typeof x === "string") ? v : fail(`${label}.${k} must be string[]`);
-};
+export const reqObj = (v: JcsValue | undefined, label: string): JcsObject =>
+  isPlainObject(v) ? v : fail(`${label} must be plain object`);
 
 export const reqArrObj = (v: JcsValue | undefined, label: string): readonly JcsObject[] =>
   Array.isArray(v) ? v.map((item) => reqObj(item, `${label}[]`)) : fail(`${label} must be array`);
 
+const optStrArr = (rec: JcsObject, k: string): readonly string[] | undefined =>
+  rec[k] === undefined ? undefined : reqStrArr(rec, k);
+
 const parseWindow = (raw: JcsValue | undefined, label: string): ViewFenceWindow | undefined => {
   if (raw === undefined) return undefined;
   const w = reqObj(raw, label);
-  const key_cell = optStr(w, "key_cell", label);
-  const after_key = optStr(w, "after_key", label);
-  const cut_key = optStr(w, "cut_key", label);
-  const fields = optStrArr(w, "fields", label);
+  const key_cell = optStr(w, "key_cell");
+  const after_key = optStr(w, "after_key");
+  const cut_key = optStr(w, "cut_key");
+  const fields = optStrArr(w, "fields");
   return Object.freeze({
     ...(key_cell !== undefined ? { key_cell } : {}),
     ...(after_key !== undefined ? { after_key } : {}),
@@ -80,14 +75,14 @@ const parseTurnContext = (raw: JcsValue | undefined): TurnContextWire => {
   const taint = c["taint"];
   if (!isTaint(taint)) return fail("ctx.taint must be clean or untrusted");
   return {
-    ts: reqNum(c, "ts", "ctx"),
-    scope_key: reqStr(c, "scope_key", "ctx"),
+    ts: reqNum(c, "ts"),
+    scope_key: reqStr(c, "scope_key"),
     taint,
-    corr_id: reqStr(c, "corr_id", "ctx"),
-    epoch: reqNum(c, "epoch", "ctx"),
-    partition_key: reqStr(c, "partition_key", "ctx"),
-    permit_id: reqStr(c, "permit_id", "ctx"),
-    signal_id: reqStr(c, "signal_id", "ctx"),
+    corr_id: reqStr(c, "corr_id"),
+    epoch: reqNum(c, "epoch"),
+    partition_key: reqStr(c, "partition_key"),
+    permit_id: reqStr(c, "permit_id"),
+    signal_id: reqStr(c, "signal_id"),
   };
 };
 
@@ -101,8 +96,8 @@ export const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
         slot,
         {
           items: reqArrObj(entry["items"], `prefetched_views.${slot}.items`),
-          result_sha256: reqStr(entry, "result_sha256", slot),
-          view_id: reqStr(entry, "view_id", slot),
+          result_sha256: reqStr(entry, "result_sha256"),
+          view_id: reqStr(entry, "view_id"),
           params: reqObj(entry["params"], `${slot}.params`),
           ...(window !== undefined ? { window } : {}),
         },
@@ -111,7 +106,7 @@ export const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
   );
   return {
     state: obj["state"] ?? null,
-    message: reqStr(obj, "message", "turn input"),
+    message: reqStr(obj, "message"),
     payload: obj["payload"] ?? null,
     prefetched_views,
     ctx: parseTurnContext(obj["ctx"]),
@@ -119,7 +114,7 @@ export const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
 };
 
 export const buildHandle =
-  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, HandlerFn>, sha256: (data: string) => string) =>
+  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, HandlerFnT>, sha256: (data: string) => string) =>
   (input: TurnInputEnvelope): TurnOutputEnvelope => {
```

```diff
--- a/packages/sdk/src/cell-builder.core.ts
+++ b/packages/sdk/src/cell-builder.core.ts
@@ -4,6 +4,7 @@ import {
   type CellFixtureTurn,
   type CellLifecycle,
   type CellLimits,
+  EFFECT_KINDS,
   type CellManifest,
   type CellMessageManifest,
   type CellSubscribeManifest,
@@ -26,7 +27,7 @@ import { immutablePropCore } from "./resource.core.js";
 import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core.js";
 import { type UpcastStep, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";
 
-type HandlerFn = HandlerFnT;
+const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => EFFECT_KINDS.some((v) => v === k);
 
 interface UpcastStepRef {
   readonly fromVer: number;
@@ -48,9 +49,9 @@ interface CellState {
   readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>>;
   readonly messages?: Readonly<Record<string, CellMessageManifest>>;
   readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
-  readonly handlers?: ReadonlyMap<string, HandlerFn>;
+  readonly handlers?: ReadonlyMap<string, HandlerFnT>;
   readonly subscribes?: Readonly<Record<string, CellSubscribeManifest>>;
-  readonly subHandlers: ReadonlyMap<string, HandlerFn>;
+  readonly subHandlers: ReadonlyMap<string, HandlerFnT>;
   readonly fixtures?: readonly CellFixtureTurn[];
 }
@@ -122,7 +123,7 @@ const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
   const expectEffects = Object.freeze(
     raw.expectEffects.map(
       (e): ExpectedEffectSpec =>
-        EFFECT_KIND_SET.has(e.kind)
+        isEffectKind(e.kind)
           ? Object.freeze({
               kind: e.kind,
               ...(e.target !== undefined ? { target: assertNonEmptyCore(e.target, `fixture ${raw.name} target`) } : {}),
@@ -152,8 +153,6 @@ const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
   });
 };
 
-const EFFECT_KIND_SET = new Set<string>(["Mutate", "Send", "Cancel", "Io", "Fail"]);
-
 const makeStateBuilder = <TState>(cfg: StateCfg): StateConfigBuilder<TState> => {
   const obj: StateConfigBuilder<TState> = Object.freeze({
     index: (fields: string | readonly string[]) =>
@@ -197,7 +196,7 @@ const buildModule = (id: string, state: CellState, sha256: (data: string) => str
     ...(state.supersedes !== undefined ? { supersedes: state.supersedes } : {}),
     ...(state.prefetch !== undefined ? { prefetch: state.prefetch } : {}),
   });
-  const dispatchMap = new Map<string, HandlerFn>([...(state.handlers ?? []), ...state.subHandlers]);
+  const dispatchMap = new Map<string, HandlerFnT>([...(state.handlers ?? []), ...state.subHandlers]);
   return Object.freeze({
     manifest,
     handle: buildHandle(manifest, dispatchMap, sha256),
@@ -257,12 +256,14 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
         sha256,
       ),
     ),
-    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFn) => {
+    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFnT) => {
       if (state.concurrency === undefined) return fail("call mode before .state()");
       if (state.hasState) return fail("state already configured");
       if (!schema?.node) return fail("state requires SchemaDef");
       const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) });
-      const nextObj: object = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
+      const returned = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
+      if (typeof returned !== "object" || returned === null) return fail("invalid StateConfigBuilder returned");
+      const nextObj: object = returned;
       const cfg = STATE_CFG_MAP.get(nextObj);
       if (cfg === undefined) return fail("invalid StateConfigBuilder returned");
       return makeBuilder(
@@ -286,7 +287,7 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
               readonly requireClean?: boolean;
               readonly requireRight?: string;
               readonly transitions?: readonly TransitionPair[];
-              readonly upcast?: HandlerFn;
+              readonly upcast?: HandlerFnT;
             }
           >
         >,
@@ -323,12 +324,12 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
         return makeBuilder(id, { ...state, messages, signalUpcasts }, sha256);
       },
     ),
-    handlers: immutablePropCore((handlers: Readonly<Record<string, HandlerFn>>) => {
+    handlers: immutablePropCore((handlers: Readonly<Record<string, HandlerFnT>>) => {
       if (state.messages === undefined) return fail("call .messages() before .handlers()");
       if (state.handlers !== undefined) return fail("handlers already configured");
       const msgKeys = Object.keys(state.messages);
-      const map = new Map<string, HandlerFn>(
-        Object.entries(handlers).map(([k, v]): readonly [string, HandlerFn] =>
+      const map = new Map<string, HandlerFnT>(
+        Object.entries(handlers).map(([k, v]): readonly [string, HandlerFnT] =>
           typeof v === "function" ? [k, v] : fail(`handler ${id}.${k} must be function`),
         ),
       );
@@ -343,7 +344,7 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
               readonly schema: SchemaDef;
               readonly requireClean?: boolean;
               readonly transitions?: readonly TransitionPair[];
-              readonly handle: HandlerFn;
+              readonly handle: HandlerFnT;
             }
           >
         >,
@@ -352,7 +353,7 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
         if (state.subscribes !== undefined) return fail("subscribes already configured");
         const entries = Object.entries(subs);
         if (entries.length === 0) return fail("subscribes must be non-empty");
-        const subHandlers = new Map<string, HandlerFn>();
+        const subHandlers = new Map<string, HandlerFnT>();
         const subscribes = Object.freeze(
           Object.fromEntries(
             entries.map(([topic, spec]): readonly [string, CellSubscribeManifest] => {
@@ -375,10 +376,10 @@ const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
         return makeBuilder(id, { ...state, subscribes, subHandlers }, sha256);
       },
     ),
-    fixtures: immutablePropCore((fn: HandlerFn) => {
+    fixtures: immutablePropCore((fn: HandlerFnT) => {
       if (!state.hasState) return fail("call .state() before .fixtures()");
       if (state.fixtures !== undefined) return fail("fixtures already configured");
-      const rawList: CellFixtureTurn[] = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
+      const rawList = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
       if (!Array.isArray(rawList)) return fail("fixtures callback must return array");
       return makeBuilder(id, { ...state, fixtures: Object.freeze(rawList.map(normalizeFixture)) }, sha256);
     }),
```

```diff
--- a/packages/sdk/src/upcast.core.ts
+++ b/packages/sdk/src/upcast.core.ts
@@ -1,11 +1,19 @@
-import { type JcsValue, type UpcastInputEnvelope, type UpcastOutputEnvelope, type UpcastStepFn, createCapcliError } from "@capcli/protocol";
-import type { SchemaDef } from "@capcli/protocol";
+import {
+  type BuiltCellModule,
+  type JcsValue,
+  type SchemaDef,
+  type UpcastInputEnvelope,
+  type UpcastOutputEnvelope,
+  type UpcastStepFn,
+  createCapcliError,
+  optStr,
+  reqNum,
+} from "@capcli/protocol";
 import type { MessageUpcastStep } from "./builder.phase.types.js";
-import { fail, optStr, reqNum, reqObj } from "./cell-runtime.core.js";
+import { fail, reqObj } from "./cell-runtime.core.js";
 import { assertStrictJcsCore } from "./jcs.core.js";
 import { assertPosIntCore } from "./schema.core.js";
 
-type HandlerFn = (input: never) => unknown;
+type UpcastFn = (input: never) => JcsValue;
 
 export interface UpcastStep {
   readonly fromVer: number;
@@ -32,9 +40,9 @@ export const runUpcastChain = (steps: readonly UpcastStep[], schemaVer: number,
 };
 
 export const makeUpcastFrom = (
   steps: UpcastStep[],
-): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: HandlerFn) => MessageUpcastStep) => {
-  const from = <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: HandlerFn): MessageUpcastStep => {
+): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: UpcastFn) => MessageUpcastStep) => {
+  const from = <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: UpcastFn): MessageUpcastStep => {
     assertPosIntCore(fromVer, "upcast fromVer");
     if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
     const upcast: UpcastStepFn = (value) => assertStrictJcsCore(Reflect.apply(fn, undefined, [value]));
@@ -48,16 +56,16 @@ export const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
   const obj = reqObj(raw, "upcast input");
   const kind = obj["kind"];
   if (kind !== "state" && kind !== "signal") return fail("upcast kind must be state or signal");
-  const fromVer = assertPosIntCore(reqNum(obj, "from_ver", "upcast"), "from_ver");
-  const toVer = assertPosIntCore(reqNum(obj, "to_ver", "upcast"), "to_ver");
+  const fromVer = assertPosIntCore(reqNum(obj, "from_ver"), "from_ver");
+  const toVer = assertPosIntCore(reqNum(obj, "to_ver"), "to_ver");
   if (toVer < fromVer) return fail("upcast to_ver < from_ver");
-  const message = optStr(obj, "message", "upcast");
+  const message = optStr(obj, "message");
   if (kind === "signal" && (message === undefined || message.length === 0)) return fail("signal upcast requires message");
   if (obj["value"] === undefined) return fail("upcast input missing value");
   return { kind, from_ver: fromVer, to_ver: toVer, value: obj["value"] ?? null, ...(message !== undefined ? { message } : {}) };
 };
 
-export function executeWorkerUpcastCore(cellModule: import("@capcli/protocol").BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
+export function executeWorkerUpcastCore(cellModule: BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
```

```diff
--- a/packages/protocol/test/protocol.test.ts
+++ b/packages/protocol/test/protocol.test.ts
@@ -11,6 +11,8 @@ import {
   EXIT_CODES,
   FROZEN_LIMITS,
   JOURNAL_OUTCOMES,
   LIFECYCLE_VERBS,
   OUTPUT_FORMATS,
   PERMIT_SUBCOMMANDS,
   TOKEN_CAGE,
   UnimplementedError,
   VIEW_SYNC_FLAGS,
   assertSafeRelativePath,
+  assertSnapshotId,
   coerceCliFlagValue,
   concatBytes,
   createCapcliError,
@@ -20,6 +22,7 @@ import {
   extractPartitionKeyFromPayload,
   findCliFlagSpec,
   getDiagnosticExitCode,
+  isBlockedIpCore,
   isOutputFormat,
   parseCellRef,
   parseSignalTarget,
@@ -71,6 +74,14 @@ describe("protocol parsers and auth", () => {
     for (const bad of ["order.", ".foo", "order:", ":1", "order:a b", "order:a\nb"]) expect(() => parseCellRef(bad)).toThrow();
     for (const bad of ["a.b.c", "order.", "order.a b", "io.a.b.c", "io..b", "io.a.b c", "topic.", "topic..a", "topic.a."])
       expect(() => parseSignalTarget(bad)).toThrow();
     for (const bad of ["order.", ".foo", "io.bad", "topic."]) expect(() => parseTargetPrefix(bad)).toThrow();
+    expect(parseTargetPrefix("order:1.2")).toEqual({ kind: "cell", cellId: "order", partitionKey: "1.2", msgName: "" });
+    expect(parseTargetPrefix("order:1.2", new Set(["2"]))).toEqual({ kind: "cell", cellId: "order", partitionKey: "1", msgName: "2" });
+    expect(isBlockedIpCore("fc00::1")).toBe(true);
+    expect(isBlockedIpCore("fd12:3456::1")).toBe(true);
+    expect(isBlockedIpCore("2606:4700:4700::1111")).toBe(false);
+    expect(isBlockedIpCore("0177.0.0.1")).toBe(true);
+    expect(assertSnapshotId("snap_1700000000000_deadbeef")).toBe("snap_1700000000000_deadbeef");
+    expect(() => assertSnapshotId("550e8400-e29b-41d4-a716-446655440000")).toThrow();
   });
@@ -122,6 +133,8 @@ describe("protocol command specs and coercion", () => {
     expect(findCliFlagSpec("permit", "--budget")).toBeUndefined();
     expect(findCliFlagSpec("permit", "--turn-budget")?.wireKey).toBe("turn_budget");
     expect(findCliFlagSpec("init", "--rpc-addr")?.wireKey).toBe("rpc_addr");
+    expect(findCliFlagSpec("status", "--format")?.headerKey).toBeUndefined();
+    expect(findCliFlagSpec("emit", "--since")).toBeUndefined();
+    expect(findCliFlagSpec("emit", "--if-state")?.wireKey).toBe("if_state");
```

Say **"next"** for **Part 2/4 (`@capcli/engine`)**.

### Part 2/4 — `@capcli/engine`

```diff
--- a/packages/engine/src/crypto.adapter.ts
+++ b/packages/engine/src/crypto.adapter.ts
@@ -22,6 +22,14 @@ export function encodeBase64Adapter(data: string): string {
   return Buffer.from(data, "utf8").toString("base64");
 }
 
+export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
+  return Buffer.from(bytes).toString("base64");
+}
+
+export function decodeBase64TextAdapter(encoded: string): string {
+  return Buffer.from(encoded, "base64").toString("utf8");
+}
+
 export function decodeBase64Adapter(encoded: string): Uint8Array {
   return new Uint8Array(Buffer.from(encoded, "base64"));
 }
```

```diff
--- a/packages/engine/src/store.types.ts
+++ b/packages/engine/src/store.types.ts
@@ -1,6 +1,7 @@
 import type {
   CellStatus,
+  IoOutboxStatus,
   JournalOutcome,
   Principal,
   SignalPriority,
@@ -23,8 +24,6 @@ export interface CellRow {
   readonly last_ts: number;
 }
 
-export type IoOutboxStatus = "pending" | "in_flight" | "done" | "ambiguous" | "failed";
-
 export interface SignalRow extends Omit<SignalRecord, "precondition" | "reply_to"> {
```

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,10 +1,17 @@
-import { DEFAULT_SYSTEM_LIMITS, type InstanceConfig, type RuntimeEnv, createCapcliError } from "@capcli/protocol";
+import {
+  ARCHIVE_MODES,
+  DEFAULT_SYSTEM_LIMITS,
+  ENTITY_ID_RE,
+  FIELD_PATH_RE,
+  type InstanceConfig,
+  RUNTIME_ENVS,
+  type RuntimeEnv,
+  SIM_MODES,
+  TOPOLOGY_MODES,
+  createCapcliError,
+} from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { HashFn } from "./driver.types";
 
-const SAFE_CELL_RE = /^[a-zA-Z0-9._-]+$/;
-const SAFE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
-
 export const CORE_SCHEMA_DDL: readonly string[] = [
@@ -71,11 +78,11 @@ export function assertBootPragmaCore(journalMode: string, synchronous: number, u
 export function parseRuntimeInstanceConfigCore(instanceConfigJson: string): InstanceConfig {
   const obj = parseJcs(instanceConfigJson);
   if (!isJcsObject(obj)) throw createCapcliError("E_SCHEMA_DRIFT", "instance config must be object", "engine");
-  const env = findEnumMember(["dev", "sim", "prod"] as const, obj["env"]);
-  const topology = findEnumMember(["standalone", "sharded"] as const, obj["topology_mode"]);
-  const archive = findEnumMember(["disabled", "archive"] as const, obj["journal_archive_mode"]);
+  const env = findEnumMember(RUNTIME_ENVS, obj["env"]);
+  const topology = findEnumMember(TOPOLOGY_MODES, obj["topology_mode"]);
+  const archive = findEnumMember(ARCHIVE_MODES, obj["journal_archive_mode"]);
   const simObj = obj["sim"];
-  const simMode = isJcsObject(simObj) ? findEnumMember(["mock", "sandbox", "dry-run", "prod-only"] as const, simObj["mode"]) : undefined;
+  const simMode = isJcsObject(simObj) ? findEnumMember(SIM_MODES, simObj["mode"]) : undefined;
   const vault = obj["vault"];
   const endpointsObj = obj["endpoints"];
@@ -152,7 +159,7 @@ export function buildCellIndexDdlCore(
   indexes: readonly (string | readonly string[])[],
   sha256: HashFn,
 ): readonly string[] {
-  if (!SAFE_CELL_RE.test(cellId) || cellId === "." || cellId === "..")
+  if (!ENTITY_ID_RE.test(cellId))
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`);
   if (indexes.length > DEFAULT_SYSTEM_LIMITS.max_indexes) {
     throw createCapcliError(
@@ -166,7 +173,7 @@ export function buildCellIndexDdlCore(
   const prefix = `${cellId.replace(/[^a-zA-Z0-9_]/g, "_")}_${sha256(cellId).slice(0, 6)}`;
   return indexes.map((spec, idx) => {
     const fields = Array.isArray(spec) ? spec : [spec];
-    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && SAFE_FIELD_RE.test(f))) {
+    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && FIELD_PATH_RE.test(f))) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `invalid index field on ${cellId}`);
     }
```

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -5,7 +5,7 @@ import {
   type TurnOutputEnvelope,
   type UpcastInputEnvelope,
   type UpcastOutputEnvelope,
-  createCapcliError,
+  assertEntityId,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import { utf8ByteLengthAdapter } from "./runtime.adapter";
@@ -13,14 +13,8 @@ import { assertNoVaultLeakCore } from "./privacy.core";
 import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
 import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";
 
-const SAFE_CELL_ID = /^[a-zA-Z0-9._-]+$/;
-
-/** Canonical compiled worker JS path inside a bundle directory. */
 export function cellWorkerPath(bundleDir: string, cellId: string): string {
-  if (!SAFE_CELL_ID.test(cellId) || cellId === "." || cellId === "..") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`, "engine");
-  }
-  return `${bundleDir}/cells/${cellId}.js`;
+  return `${bundleDir}/cells/${assertEntityId(cellId, "cell id")}.js`;
 }
```

```diff
--- a/packages/engine/src/worker.adapter.ts
+++ b/packages/engine/src/worker.adapter.ts
@@ -39,7 +39,7 @@ export async function spawnBunWorkerAdapter(
     if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
     if (stdoutOverflow)
       throw createCapcliError("E_EGRESS_OVERFLOW", `worker stdout exceeded ${maxEgressBytes} bytes`, "cell", maxEgressBytes + 1, maxEgressBytes);
-    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(out.length >= 0 ? err : err).trim() || `worker exit ${code}`, "cell");
+    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(err).trim() || `worker exit ${code}`, "cell");
     return new TextDecoder().decode(out).trim();
```

```diff
--- a/packages/engine/src/registry.core.ts
+++ b/packages/engine/src/registry.core.ts
@@ -1,19 +1,27 @@
 import {
+  AUTH_TYPES,
   type CellConcurrency,
+  type CellLifecycle,
+  type CellMessageManifest,
+  type CellSubscribeManifest,
   DELIVERY_MODES,
+  EFFECT_KINDS,
+  type EndpointRef,
+  type ExpectedEffectSpec,
   HTTP_METHODS,
-  type IoDeliveryMode,
   type JcsObject,
   type JcsValue,
+  type PrefetchBindingSpec,
+  type RegistryCellEntry,
+  type RegistryFixtureEntry,
+  type RegistryJson,
+  type RegistryRefEdge,
+  type RegistryViewColumn,
+  type RegistryViewEntry,
+  type ResourceOpSpec,
+  type ResourceSpec,
   type SchemaLiteral,
   type SchemaMeta,
   type SchemaNode,
   type SchemaPrimitiveKind,
+  TAINT_VALUES,
   type TransitionPair,
   type VaultRef,
+  WEBHOOK_SCHEMES,
+  type WebhookSpec,
+  assertBundleSha64,
   createCapcliError,
+  isPlainObject,
+  optNum,
+  optStr,
+  reqBool,
+  reqEnum,
+  reqNonNegInt,
+  reqPlainObj,
+  reqStr,
+  reqStrArr,
 } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
-import type {
-  EngineRegistry,
-  EngineRegistryCell,
-  EngineRegistryMessageSpec,
-  EngineRegistryOp,
-  EngineRegistryResource,
-  EngineRegistrySubscribeSpec,
-  EngineRegistryView,
-} from "./driver.types";
+import type { EngineRegistry, EngineRegistryCell, EngineRegistryOp, EngineRegistryResource, EngineRegistryView } from "./driver.types";
 
 const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
+const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
+const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
+
+const pick = <T extends string>(values: readonly T[], raw: string, label: string): T => {
+  const hit = values.find((v) => v === raw);
+  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} ${raw}`, "engine");
+  return hit;
+};
+const reqEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T =>
+  pick(values, reqEnum(rec, key, values), key);
+const optEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined => {
+  const raw = optStr(rec, key);
+  return raw === undefined ? undefined : pick(values, raw, key);
+};
+const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
+  Object.entries(reqPlainObj(rec, key)).map(([k, v]) => {
+    if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key}.${k} must be a plain object`);
+    return [k, v];
+  });
+const reqObjArr = (rec: JcsObject, key: string): readonly JcsObject[] => {
+  const v = rec[key];
+  if (!Array.isArray(v) || !v.every(isPlainObject)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be object[]`);
+  return v;
+};
+const toVaultRef = (raw: string, label: string): VaultRef => {
+  if (!raw.startsWith("vault://") || raw.length <= 8) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
+  return `vault://${raw.slice(8)}`;
+};
+const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
+  const raw = reqStr(rec, key);
+  if (!raw.startsWith("endpoint://") || raw.length <= 11) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
+  return `endpoint://${raw.slice(11)}`;
+};
+const reqSchema = (rec: JcsObject, key: string): SchemaNode => {
+  const v = rec[key];
+  if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} is required`);
+  return decodeSchemaNode(v);
+};
+const optSchema = (rec: JcsObject, key: string): SchemaNode | null =>
+  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);
+const decodeConcurrency = (rec: JcsObject): CellConcurrency => {
+  const raw = reqPlainObj(rec, "concurrency");
+  const mode = reqStr(raw, "mode");
+  if (mode === "stateless" || mode === "singleton") return { mode };
+  if (mode === "partitioned") return { mode, partition_by: reqStr(raw, "partition_by") };
+  throw createCapcliError("E_CONTRACT_VIOLATION", "concurrency.mode must be stateless|singleton|partitioned");
+};
+const decodeLifecycle = (rec: JcsObject): CellLifecycle => {
+  const raw = reqPlainObj(rec, "lifecycle");
+  const mode = reqStr(raw, "mode");
+  if (mode === "permanent") return { mode };
+  if (mode === "ephemeral") return { mode, ttl_ms: reqNonNegInt(raw, "ttl_ms") };
+  throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle.mode must be permanent|ephemeral");
+};
+const decodeTransitions = (value: JcsValue | undefined, label: string): readonly TransitionPair[] => {
+  if (value === undefined) return [];
+  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be transition array`);
+  return value.map((pair): TransitionPair => {
+    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")
+      throw createCapcliError("E_CONTRACT_VIOLATION", `${label} entries must be [string, string]`);
+    return [pair[0], pair[1]];
+  });
+};
+const decodePrefetch = (raw: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> =>
+  Object.fromEntries(
+    Object.entries(raw).map(([k, v]) => {
+      if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `prefetch.${k} must be object`);
+      return [k, { view_id: reqStr(v, "view_id") }];
+    }),
+  );
+const decodeIndexes = (rec: JcsObject): readonly (string | readonly string[])[] => {
+  const v = rec["indexes"];
+  if (!Array.isArray(v)) throw createCapcliError("E_CONTRACT_VIOLATION", "indexes must be array");
+  return v.map((entry): string | readonly string[] => {
+    if (typeof entry === "string") return entry;
+    if (Array.isArray(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
+    throw createCapcliError("E_CONTRACT_VIOLATION", "indexes entries must be string | string[]");
+  });
+};
+const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
+  const schemaVer = optNum(raw, "schema_ver");
+  const taint = optEnumOf(raw, "taint", TAINT_VALUES);
+  const ts = optNum(raw, "ts");
+  const prefetchedRaw = raw["prefetched"];
+  const payload = raw["payload"];
+  if (payload === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "fixture payload is required");
+  const prefetched = isPlainObject(prefetchedRaw)
+    ? Object.fromEntries(
+        Object.entries(prefetchedRaw).map(([k, v]) => {
+          if (!isPlainObject(v) || !Array.isArray(v["items"]) || !v["items"].every(isPlainObject))
+            throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k}.items must be object[]`);
+          return [k, { items: v["items"] }];
+        }),
+      )
+    : undefined;
+  return {
+    name: reqStr(raw, "name"),
+    golden: reqBool(raw, "golden"),
+    ...(schemaVer !== undefined ? { schema_ver: schemaVer } : {}),
+    state: raw["state"] ?? null,
+    payload,
+    message: reqStr(raw, "message"),
+    ...(prefetched !== undefined ? { prefetched } : {}),
+    ...(taint !== undefined ? { taint } : {}),
+    ...(ts !== undefined ? { ts } : {}),
+    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
+      const target = optStr(e, "target");
+      return { kind: reqEnumOf(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
+    }),
+  };
+};
+const decodeMessage = (raw: JcsObject): CellMessageManifest => {
+  const requireRight = optStr(raw, "require_right");
+  const prefetchRaw = raw["prefetch"];
+  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
+  return {
+    schema: reqSchema(raw, "schema"),
+    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
+    require_clean: reqBool(raw, "require_clean"),
+    ...(requireRight !== undefined ? { require_right: requireRight } : {}),
+    ...(transitions !== undefined ? { transitions } : {}),
+  };
+};
+const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => {
+  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
+  return { schema: reqSchema(raw, "schema"), require_clean: reqBool(raw, "require_clean"), ...(transitions !== undefined ? { transitions } : {}) };
+};
+const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
+  const summary = optStr(raw, "summary");
+  const supersedes = optStr(raw, "supersedes");
+  const prefetchRaw = raw["prefetch"];
+  return {
+    doc: reqStr(raw, "doc"),
+    ...(summary !== undefined ? { summary } : {}),
+    ...(supersedes !== undefined ? { supersedes } : {}),
+    schema_ver: reqNonNegInt(raw, "schema_ver"),
+    concurrency: decodeConcurrency(raw),
+    lifecycle: decodeLifecycle(raw),
+    ...(raw["retired"] === true ? { retired: true } : {}),
+    required_rights: reqStrArr(raw, "required_rights"),
+    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
+    indexes: decodeIndexes(raw),
+    refs: reqObjArr(raw, "refs").map((r): RegistryRefEdge => ({ path: reqStr(r, "path"), target_cell: reqStr(r, "target_cell") })),
+    outbound_edges: reqStrArr(raw, "outbound_edges"),
+    transitions: Object.fromEntries(reqRecordOf(raw, "transitions").map(([msg, pairs]) => [msg, decodeTransitions(pairs["entries"] ?? pairs, `transitions.${msg}`)])),
+    state_schema: optSchema(raw, "state_schema"),
+    messages: Object.fromEntries(reqRecordOf(raw, "messages").map(([msg, spec]) => [msg, decodeMessage(spec)])),
+    subscribes: Object.fromEntries(reqRecordOf(raw, "subscribes").map(([sub, spec]) => [sub, decodeSubscribe(spec)])),
+    fixtures: reqObjArr(raw, "fixtures").map(decodeFixture),
+  };
+};
+const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
+  const keyCell = optStr(raw, "key_cell");
+  const priorityCol = optStr(raw, "priority_col");
+  return {
+    key_col: reqStr(raw, "key_col"),
+    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
+    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
+    optional_params: reqStrArr(raw, "optional_params"),
+    fence_cols: reqStrArr(raw, "fence_cols"),
+    columns: reqObjArr(raw, "columns").map((c): RegistryViewColumn => ({
+      name: reqStr(c, "name"),
+      type: reqEnumOf(c, "type", VIEW_COLUMN_TYPES),
+      field_class: reqEnumOf(c, "field_class", VIEW_FIELD_CLASSES),
+    })),
+  };
+};
+const decodeWebhook = (raw: JcsObject): WebhookSpec => {
+  const scopeKey = optStr(raw, "scopeKey");
+  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
+  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
+    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook requires exactly one of scopeKey | scopeKeyFrom");
+  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
+  const payloadMapRaw = raw["payloadMap"];
+  const vaultRefRaw = raw["vaultRef"];
+  const vaultRef: VaultRef | readonly VaultRef[] =
+    typeof vaultRefRaw === "string"
+      ? toVaultRef(vaultRefRaw, "vaultRef")
+      : Array.isArray(vaultRefRaw) && vaultRefRaw.every((v): v is string => typeof v === "string")
+        ? vaultRefRaw.map((v) => toVaultRef(v, "vaultRef"))
+        : (() => { throw createCapcliError("E_CONTRACT_VIOLATION", "webhook.vaultRef must be vault:// string or string[]"); })();
+  const base = {
+    signatureHeader: reqStr(raw, "signatureHeader"),
+    scheme: reqEnumOf(raw, "scheme", WEBHOOK_SCHEMES),
+    vaultRef,
+    toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"),
+    target: reqStr(raw, "target"),
+    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
+    ...(isPlainObject(payloadMapRaw)
+      ? {
+          payloadMap: Object.fromEntries(
+            Object.entries(payloadMapRaw).map(([k, v]) => {
+              if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `payloadMap.${k} must be string`);
+              return [k, v];
+            }),
+          ),
+        }
+      : {}),
+  };
+  return scopeKey !== undefined ? { ...base, scopeKey } : { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
+};
+const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
+  const http = reqPlainObj(raw, "http");
+  const auth = reqPlainObj(http, "auth");
+  const rateLimit = reqPlainObj(http, "rateLimit");
+  const lockRaw = raw["openapi_lock"];
+  const webhookRaw = raw["webhook"];
+  return {
+    id: reqStr(raw, "id"),
+    http: {
+      baseUrlRef: reqEndpointRef(http, "baseUrlRef"),
+      auth: { type: reqEnumOf(auth, "type", AUTH_TYPES), vaultRef: toVaultRef(reqStr(auth, "vaultRef"), "auth.vaultRef") },
+      rateLimit: { callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"), callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth") },
+    },
+    ...(isPlainObject(lockRaw) ? { openapi_lock: { specSha256: reqStr(lockRaw, "specSha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
+    operations: Object.fromEntries(
+      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
+        const idempotencyHeader = optStr(spec, "idempotencyHeader");
+        return [
+          op,
+          {
+            method: reqEnumOf(spec, "method", HTTP_METHODS),
+            path: reqStr(spec, "path"),
+            delivery: reqEnumOf(spec, "delivery", DELIVERY_MODES),
+            ...(idempotencyHeader !== undefined ? { idempotencyHeader } : {}),
+            req: reqSchema(spec, "req"),
+            res: reqSchema(spec, "res"),
+            ...(spec["simMock"] !== undefined ? { simMock: spec["simMock"] } : {}),
+          },
+        ];
+      }),
+    ),
+    ...(isPlainObject(webhookRaw) ? { webhook: decodeWebhook(webhookRaw) } : {}),
+    vault_refs: reqStrArr(raw, "vault_refs").map((v) => toVaultRef(v, "vault_refs")),
+  };
+};
+
+export function parseRegistryJsonCore(rawJson: string): RegistryJson {
+  const parsed = parseJcs(rawJson);
+  if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
+  const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
+  return {
+    bundle_sha256: bundleSha,
+    cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
+    views: Object.fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeRegistryView(view)])),
+    resources: Object.fromEntries(reqRecordOf(parsed, "resources").map(([id, res]) => [id, decodeRegistryResource(res)])),
+  };
+}
+
+export function toEngineRegistryCore(reg: RegistryJson): EngineRegistry {
+  const cells: Record<string, EngineRegistryCell> = {};
+  for (const [cid, c] of Object.entries(reg.cells)) {
+    cells[cid] = {
+      schemaVer: c.schema_ver,
+      concurrency: c.concurrency,
+      requiredRights: c.required_rights,
+      stateSchema: c.state_schema,
+      transitions: c.transitions,
+      messages: Object.fromEntries(
+        Object.entries(c.messages).map(([m, spec]) => [
+          m,
+          {
+            schema: spec.schema,
+            requireClean: spec.require_clean,
+            requireRight: spec.require_right,
+            transitions: spec.transitions ?? [],
+            prefetch: spec.prefetch ?? {},
+          },
+        ]),
+      ),
+      subscribes: Object.fromEntries(
+        Object.entries(c.subscribes).map(([t, spec]) => [
+          t,
+          { schema: spec.schema, requireClean: spec.require_clean, transitions: spec.transitions ?? [] },
+        ]),
+      ),
+      prefetch: c.prefetch ?? {},
+      turnBudgetCeiling: null,
+    };
+  }
+  const views: Record<string, EngineRegistryView> = {};
+  for (const [vid, v] of Object.entries(reg.views)) {
+    views[vid] = {
+      keyCol: v.key_col,
+      keyCell: v.key_cell,
+      priorityCol: v.priority_col,
+      optionalParams: v.optional_params,
+      fenceCols: v.fence_cols,
+      volatileCols: v.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
+      secretCols: v.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
+    };
+  }
+  const resources: Record<string, EngineRegistryResource> = {};
+  for (const [rid, r] of Object.entries(reg.resources)) {
+    resources[rid] = {
+      vaultRefs: r.vault_refs,
+      operations: Object.fromEntries(
+        Object.entries(r.operations).map(([op, spec]): readonly [string, EngineRegistryOp] => [
+          op,
+          {
+            method: spec.method,
+            path: spec.path,
+            delivery: spec.delivery,
+            idempotencyHeader: spec.idempotencyHeader,
+            req: spec.req,
+            res: spec.res,
+            simMock: spec.simMock,
+          },
+        ]),
+      ),
+    };
+  }
+  return { bundleSha256: reg.bundle_sha256, cells, views, resources };
+}
+
+export const parseEngineRegistryCore = (rawJson: string): EngineRegistry => toEngineRegistryCore(parseRegistryJsonCore(rawJson));
```
*(Note: Keep `decodeSchemaNode` intact in `registry.core.ts` above `parseRegistryJsonCore`, and delete the old duplicate `decodeCellEntry`/`decodeViewEntry`/`decodeOpEntry`/`decodeResourceEntry`/`decodeTransitionPairs`/`decodeStringArray`/`decodePrefetchBindings`/`reqDelivery`/`isVaultRef` helpers below it!)*

```diff
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -89,5 +89,6 @@ export async function runLifecycleSweep(
 }
 
 export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
-  return vacuumBackupAdapter(store, destDir, newUuidAdapter());
+  const snapshotId = `snap_${nowMsAdapter()}_${newUuidAdapter().replaceAll("-", "").slice(0, 8)}`;
+  return vacuumBackupAdapter(store, destDir, snapshotId);
 }
```

```diff
--- a/packages/engine/src/sqlite-backup.adapter.ts
+++ b/packages/engine/src/sqlite-backup.adapter.ts
@@ -2,7 +2,7 @@ import { Database } from "bun:sqlite";
 import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
 import { resolve } from "node:path";
-import { type EngineStoreHandle, type SnapshotBackupResult, createCapcliError } from "@capcli/protocol";
+import { DEFAULT_SYSTEM_LIMITS, type EngineStoreHandle, type SnapshotBackupResult, assertSnapshotId, createCapcliError } from "@capcli/protocol";
 import { unlinkStaleWalSidecarsAdapter } from "./wal-file.adapter";
 import { withEngineDb } from "./sqlite-pool.adapter";
 import type { JournalSqlRow } from "./sqlite-row.core";
 import { decodeJournalRow, reqSqlStr } from "./sqlite-row.core";
 import type { JournalRow } from "./store.types";
-import { DEFAULT_SYSTEM_LIMITS } from "@capcli/protocol";
 
 const DAY_MS = 86_400_000;
 
 export function vacuumBackupAdapter(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
   if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe backup destDir ${destDir}`, "caller");
   }
   mkdirSync(destDir, { recursive: true, mode: 0o700 });
-  const filePath = resolve(destDir, `${assertSafeSnapshotId(snapshotId)}.db`);
+  const filePath = resolve(destDir, `${assertSnapshotId(snapshotId)}.db`);
   withEngineDb(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
   return { snapshotId, filePath };
 }
-
-const assertSafeSnapshotId = (snapshotId: string): string => {
-  if (!/^snap_[0-9]+_[0-9a-f]{8}$/.test(snapshotId)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe snapshot id ${snapshotId}`, "engine");
-  }
-  return snapshotId;
-};
```

```diff
--- a/packages/engine/src/sqlite-governance.adapter.ts
+++ b/packages/engine/src/sqlite-governance.adapter.ts
@@ -12,6 +12,7 @@ import {
   type RuntimeMetaRow,
   createCapcliError,
   parseCellRef,
+  parseTargetPrefix,
 } from "@capcli/protocol";
@@ -137,10 +138,13 @@ interface StaleSignalSqlRow {
   readonly schema_ver: number;
 }
 const cellIdOfTarget = (target: string): string | null => {
-  const colon = target.indexOf(":");
-  const dot = target.indexOf(".");
-  const end = colon >= 0 ? colon : dot;
-  return end > 0 ? target.slice(0, end) : null;
+  try {
+    const parsed = parseTargetPrefix(target);
+    return parsed.kind === "cell" ? parsed.cellId : null;
+  } catch {
+    return null;
+  }
 };
@@ -208,8 +212,7 @@ export function listPendingAppliesAdapter(store: EngineStoreHandle, status?: Pen
   });
 }
 
-export function updatePendingApplyStatusAdapter(store: EngineStoreHandle, pendingId: string, status: PendingApplyStatus, nowMs: number): PendingApplyRow {
-  void nowMs;
+export function updatePendingApplyStatusAdapter(store: EngineStoreHandle, pendingId: string, status: PendingApplyStatus): PendingApplyRow {
   return inImmediateTxn(store, (db) => {
     const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ?", [status, pendingId]);
@@ -254,7 +257,7 @@ export function recordDenialAndCountAdapter(store: EngineStoreHandle, permitId:
   });
 }
 
-export function penalizePermitAdapter(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number, nowMs: number): void {
+export function penalizePermitAdapter(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number): void {
   inImmediateTxn(store, (db) => {
     const res = db.run(
       "UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?",
@@ -262,19 +265,17 @@ export function penalizePermitAdapter(store: EngineStoreHandle, permitId: string
     );
     if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `permit not found ${permitId}`, "caller");
     bumpWriteSeq(db);
-    void nowMs;
   });
 }
 
 export function readLeasedTurnCountAdapter(store: EngineStoreHandle): number {
   return withEngineDb(store, "ro", (db) =>
-    countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')", []),
+    countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'", []),
   );
 }
 
-export function expireStaleSignalsAdapter(store: EngineStoreHandle, nowMs: number): number {
-  void nowMs;
+export function expireStaleSignalsAdapter(store: EngineStoreHandle): number {
   return inImmediateTxn(store, (db) => {
     const expired = expireStaleQueuedSignalsInTxn(db);
     if (expired > 0) bumpWriteSeq(db);
@@ -338,16 +339,14 @@ export function readCellSummaryByTypeAdapter(store: EngineStoreHandle, cellType:
       if (s.status === "quarantined") quarantined = s.cnt;
     }
     const dlqTargets = db
-      .query<{ t: string }, [string]>(
-        "SELECT target AS t FROM signals WHERE status = 'dlq' AND scope_key = ? GROUP BY target",
+      .query<{ t: string; cnt: number }, [string]>(
+        "SELECT target AS t, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND scope_key = ? GROUP BY target",
       )
       .all(scopeKey);
     let dlq = 0;
     for (const t of dlqTargets) {
-      const target = t.t;
-      const colon = target.indexOf(":");
-      const dot = target.indexOf(".");
-      const end = colon >= 0 ? colon : dot;
-      if (end > 0 && target.slice(0, end) === cellType) dlq += 1;
+      if (cellIdOfTarget(t.t) === cellType) dlq += t.cnt;
     }
     return { cell_type: cellType, rows, status_counts: statusCounts, quarantined, dlq };
   });
```

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -57,9 +57,7 @@ export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput):
   return insertPermitAdapter(store, built.row, built.result);
 }
 
-/** Section 3C: atomically debit a non-root grantor's turn_budget inside one IMMEDIATE txn. */
-export function grantPermitFromGrantor(store: EngineStoreHandle, grantorPermitId: string, input: PermitGrantInput, nowMs: number): PermitGrantResult {
-  void nowMs;
+export function grantPermitFromGrantor(store: EngineStoreHandle, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
   const built = buildGrantRecord(input);
   return grantPermitFromGrantorAdapter(store, grantorPermitId, built);
 }
```

```diff
--- a/packages/engine/src/sqlite-outbox.adapter.ts
+++ b/packages/engine/src/sqlite-outbox.adapter.ts
@@ -1,4 +1,3 @@
-import { nowMsAdapter } from "./runtime.adapter";
 import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
 import type { IoOutboxSqlRow, SqlParams } from "./sqlite-row.core";
 import { decodeIoOutboxRow } from "./sqlite-row.core";
@@ -162,8 +161,7 @@ export function reconcileAmbiguousIoAdapter(store: EngineStoreHandle, input: Recon
   });
 }
 
-export function claimPendingScenarioOutboxAdapter(store: EngineStoreHandle, holdKeys: ReadonlySet<string>): readonly IoOutboxRow[] {
-  const nowMs = nowMsAdapter();
+export function claimPendingScenarioOutboxAdapter(store: EngineStoreHandle, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
   return inImmediateTxn(store, (db) => {
     const claimed: IoOutboxRow[] = [];
```

```diff
--- a/packages/engine/src/sqlite-signals.adapter.ts
+++ b/packages/engine/src/sqlite-signals.adapter.ts
@@ -6,12 +6,14 @@ import {
   type WaitStatus,
   JOURNAL_OUTCOMES,
   createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
 import { sleepMsAdapter } from "./runtime.adapter";
-import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
+import { activeRegistryJson, bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
 import type { CellSqlRow, CorrIdSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow, SqlParams } from "./sqlite-row.core";
 import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
+import { parseEngineRegistryCore } from "./registry.core";
+import type { EngineRegistry } from "./driver.types";
 import type { JournalInsert, PermitRow, SignalInsert, SignalRow } from "./store.types";
 import type { RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
 
 const TERMINAL_SIGNAL_STATUSES: ReadonlySet<string> = new Set(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);
 const QUEUE_MAX_ITEMS = 10_000;
+const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
+const extractBlobShas = (jsonText: string): readonly string[] => {
+  const shas: string[] = [];
+  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
+  return [...new Set(shas)];
+};
+const detachSignalBlobs = (db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0], scopeKey: string, signalId: string): void => {
+  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
+};
+const targetCellPart = (
+  target: string,
+  targetCell: string | null,
+  registry: EngineRegistry | null,
+): { readonly cellId: string; readonly partitionKey: string } | null => {
+  if (target.startsWith("io.")) return null;
+  if (targetCell !== null) {
+    const cell = registry?.cells[targetCell];
+    if (cell?.concurrency.mode === "singleton") return { cellId: targetCell, partitionKey: "_singleton" };
+    return null;
+  }
+  const parsed = parseSignalTarget(target);
+  if (parsed.kind !== "cell") return null;
+  const cell = registry?.cells[parsed.cellId];
+  const pk = parsed.partitionKey ?? (cell?.concurrency.mode === "singleton" ? "_singleton" : "");
+  return pk.length > 0 ? { cellId: parsed.cellId, partitionKey: pk } : null;
+};
@@ -139,14 +164,14 @@ export function readAdmissionRowsInTxn(
 export function readTurnRowsAdapter(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
   return withEngineDb(store, "ro", (db) => {
-    const colon = signal.target.indexOf(":");
-    const dot = signal.target.indexOf(".");
-    const end = colon >= 0 ? colon : targetCellLengthFallback;
+    const registryRaw = activeRegistryJsonOf(db);
+    const registry = registryRaw !== null ? parseEngineRegistryCore(registryRaw) : null;
+    const part = targetCellPart(signal.target, signal.target_cell, registry);
     const cRow =
-      cellId.length > 0 && !signal.target.startsWith("io.")
+      part !== null
         ? db
-            .query<CellSqlRow, [string, string, string, string]>(
-              "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND (partition_key = ? OR (? = '' AND partition_key = '_singleton')) AND deleted_at IS NULL LIMIT 1",
+            .query<CellSqlRow, [string, string, string]>(
+              "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
             )
-            .get(cellId, signal.scope_key, pk, pk)
+            .get(part.cellId, signal.scope_key, part.partitionKey)
         : null;
     const pRow = db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.permit_id);
     const rootRow = signal.root_id !== signal.permit_id ? db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.root_id) : null;
     const cntRow = db.query<{ cnt: number }, [string]>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?").get(signal.corr_id);
     return {
       cell: cRow === null ? null : decodeCellRow(cRow),
       permit: pRow === null ? null : decodePermitRow(pRow),
       rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
       corrTurnCount: cntRow === null ? 0 : cntRow.cnt,
-      registryJson: activeRegistryJsonOf(db),
+      registryJson: registryRaw,
     };
   });
 }
 
 export function insertAdmittedSignalInTxn(
   db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
   input: {
     readonly signalId: string;
     readonly permitId: string;
+    readonly rootId: string;
     readonly scopeKey: string;
     readonly corrId: string;
     readonly resolvedTarget: string;
@@ -165,14 +190,12 @@ export function insertAdmittedSignalInTxn(
     .get(input.scopeKey, input.resolvedTarget, input.idempotencyKey);
   if (dup !== null) return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
-  const pRow = db.query<{ root_id: string }, [string]>("SELECT root_id FROM permits WHERE id = ? LIMIT 1").get(input.permitId);
-  const rootId = pRow !== null ? pRow.root_id : input.permitId;
   insertSignalInTxn(db, {
     id: input.signalId,
     target: input.resolvedTarget,
     target_cell: null,
     payload_ref: input.auditPayloadJson,
     permit_id: input.permitId,
-    root_id: rootId,
+    root_id: input.rootId,
     scope_key: input.scopeKey,
@@ -188,20 +211,29 @@ export function insertAdmittedSignalInTxn(
     status: "queued",
     audit_meta_json: input.auditMetaJson,
   });
+  for (const sha of extractBlobShas(input.auditPayloadJson)) {
+    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [
+      sha,
+      input.scopeKey,
+      input.signalId,
+    ]);
+  }
   bumpWriteSeq(db);
   return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
 }
 
-const busyKeyOf = (scopeKey: string, target: string, targetCell: string | null): string =>
-  `${scopeKey}\0${targetCell ?? ""}\0${target}`;
+const busyKeyOf = (scopeKey: string, target: string, targetCell: string | null, registry: EngineRegistry | null): string => {
+  const part = targetCellPart(target, targetCell, registry);
+  return part !== null ? `${scopeKey}\0${part.cellId}\0${part.partitionKey}` : `${scopeKey}\0${targetCell ?? ""}\0${target}`;
+};
 
 export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
   return inImmediateTxn(store, (db) => {
     const locked = db.query<{ cutover_locked: number }, []>("SELECT cutover_locked FROM runtime_meta WHERE id = 1").get();
     if (locked !== null && locked.cutover_locked !== 0) return [];
+    const regRaw = activeRegistryJson(db);
+    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
     const busy = new Set<string>(
       db
         .query<SignalSqlRow, []>("SELECT * FROM signals WHERE status = 'leased'")
         .all()
-        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell)),
+        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
     );
     const candidates = db
       .query<SignalSqlRow, [number, number]>(
@@ -211,17 +243,15 @@ export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: nu
     const claimed: SignalRow[] = [];
     for (const sig of candidates) {
       if (claimed.length >= limit) break;
-      const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell);
+      const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell, registry);
       if (busy.has(key)) continue;
+      const part = targetCellPart(sig.target, sig.target_cell, registry);
       const cellStatus =
-        sig.target_cell !== null
+        part !== null
           ? db
-              .query<{ status: string }, [string, string]>(
-                "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL LIMIT 1",
+              .query<{ status: string }, [string, string, string]>(
+                "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
               )
-              .get(sig.target_cell, sig.scope_key)
-          : cellStatusForDirectTarget(db, sig.target, sig.scope_key);
+              .get(part.cellId, sig.scope_key, part.partitionKey)
+          : null;
       if (cellStatus !== null && (cellStatus.status === "quarantined" || cellStatus.status === "paused" || cellStatus.status === "retired")) {
         continue;
       }
@@ -236,19 +266,6 @@ export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: nu
   });
 }
-
-const cellStatusForDirectTarget = ...
@@ -279,6 +296,9 @@ export function commitTurnPlanAdapter(store: EngineStoreHandle, plan: TurnCommit
         db.run(
           "UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?",
           [cw.lastTs, cw.nextEpoch, cw.lastTs, cw.cellType, cw.scopeKey, cw.partitionKey],
         );
+        db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'cell' AND ref_id = ?", [
+          cw.scopeKey,
+          `${cw.cellType}:${cw.partitionKey}`,
+        ]);
       } else {
@@ -312,6 +332,7 @@ export function commitTurnPlanAdapter(store: EngineStoreHandle, plan: TurnCommit
       );
     }
+    detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
     insertJournalInTxn(db, plan.journalRow);
     bumpWriteSeq(db);
     return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
@@ -320,10 +341,11 @@ export function commitTurnPlanAdapter(store: EngineStoreHandle, plan: TurnCommit
 
 export function commitTurnFaultPlanAdapter(store: EngineStoreHandle, plan: TurnFaultPlan): { readonly claimed: number; readonly committed: number; readonly failed: number } {
   return inImmediateTxn(store, (db) => {
-    db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ?", [
+    const updated = db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
       plan.nextSignalStatus,
       plan.nextDeliverAt,
       plan.signalId,
     ]);
+    if (updated.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
     if (plan.quarantineCell !== null) {
       const q = plan.quarantineCell;
@@ -338,6 +360,7 @@ export function commitTurnFaultPlanAdapter(store: EngineStoreHandle, plan: TurnF
     for (const refundId of plan.refundBudgetPermitIds) {
       db.run("UPDATE permits SET turn_budget = turn_budget + 1 WHERE id = ?", [refundId]);
     }
+    if (plan.nextSignalStatus === "dlq") detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
     insertJournalInTxn(db, plan.journalRow);
     bumpWriteSeq(db);
     return { claimed: 1, committed: 0, failed: 1 };
@@ -387,12 +410,15 @@ export function reclaimExpiredLeasesAdapter(store: EngineStoreHandle, nowMs: num
         });
       }
     }
+    const regRaw = activeRegistryJson(db);
+    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
     const stuckIo = db
-      .query<{ id: string; resource_id: string; op: string; delivery: string }, [number]>(
-        "SELECT o.id AS id, o.resource_id AS resource_id, o.op AS op, COALESCE(j.delivery, 'idempotent') AS delivery FROM io_outbox o LEFT JOIN (SELECT resource_id, MAX(delivery) AS delivery FROM (SELECT resource_id, 'idempotent' AS delivery FROM io_outbox GROUP BY resource_id)) j ON TRUE WHERE o.status = 'in_flight' AND o.leased_until IS NOT NULL AND o.leased_until <= ?",
+      .query<{ id: string; resource_id: string; op: string }, [number]>(
+        "SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?",
       )
       .all(nowMs);
     for (const row of stuckIo) {
-      reclaimed += row.delivery === "at_most_once"
+      const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
+      reclaimed += delivery === "at_most_once"
         ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id]).changes
         : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
     }
@@ -435,9 +461,9 @@ export function cancelSignalAdapter(store: EngineStoreHandle, cancelKey: string,
   );
 }
 
-export async function readWaitSignalStatusAdapter(store: EngineStoreHandle, corrId: string, timeoutMs: number, nowMs: number): Promise<WaitStatus> {
-  const deadline = nowMs + timeoutMs;
-  let polled = nowMs;
+export async function readWaitSignalStatusAdapter(store: EngineStoreHandle, corrId: string, timeoutMs: number, clockFn: () => number): Promise<WaitStatus> {
+  const deadline = clockFn() + timeoutMs;
   for (;;) {
+    const now = clockFn();
     const rows = withEngineDb(store, "ro", (db) =>
       db
         .query<{ status: string; deliver_at: number }, [string]>("SELECT status, deliver_at FROM signals WHERE corr_id = ?")
         .all(corrId),
     );
     if (rows.length === 0) return "settled";
     if (rows.some((r) => r.status === "ambiguous")) return "parked_gate";
     if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.has(r.status))) return "settled";
     if (
       !rows.some((r) => r.status === "leased") &&
-      rows.filter((r) => r.status === "queued").every((r) => r.deliver_at > polled + 250)
+      rows.filter((r) => r.status === "queued").every((r) => r.deliver_at > now + 250)
     ) {
       return "parked_backoff";
     }
-    if (polled >= deadline) return "timeout";
+    if (now >= deadline) return "timeout";
     await sleepMsAdapter(25);
-    polled += 25;
   }
 }
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -16,6 +16,7 @@ import {
   type TurnViewData,
   type VaultRef,
   type ViewDefinition,
   type ViewFenceSpec,
   type ViewFenceWindow,
+  SHA256_HEX_RE,
   createCapcliError,
   extractPartitionKeyFromPayload,
   parseSignalTarget,
@@ -26,7 +27,7 @@ import type { AdmissionContext, ClaimedPrefetchRequest, ClaimedTurnContext, Engi
 import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import { redactSecrets } from "./privacy.core";
-import { parseRegistryJsonCore } from "./registry.core";
+import { parseEngineRegistryCore } from "./registry.core";
 import type { CellRow, JournalRow, SignalInsert, SignalRow } from "./store.types";
@@ -51,7 +52,7 @@ const statusOfJson = (raw: string | null): string | null => {
 };
 const messageOfTarget = (target: string): string => {
   const parsed = parseSignalTarget(target);
-  return parsed.kind === "cell" ? parsed.msgName : parsed.kind === "topic" ? parsed.topic : parsed.op;
+  return parsed.kind === "cell" ? parsed.msgName : parsed.kind === "topic" ? target : parsed.op;
 };
 const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");
 const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
@@ -60,12 +61,12 @@ const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): r
   return registry?.resources[parsed.resourceId]?.vaultRefs ?? [];
 };
 const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
-  registry ?? (rawJson !== null ? parseRegistryJsonCore(rawJson) : null);
+  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);
 const decodeFence = (v: JcsValue): ViewFenceSpec | undefined => {
   if (!isJcsObject(v)) return undefined;
   const viewId = v["view_id"];
   const params = v["params"];
   const sha = v["expected_result_sha256"];
   const win = v["window"];
-  if (typeof viewId !== "string" || viewId.length === 0 || !isJcsObject(params) || typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) {
+  if (typeof viewId !== "string" || viewId.length === 0 || !isJcsObject(params) || typeof sha !== "string" || !SHA256_HEX_RE.test(sha)) {
     return undefined;
   }
@@ -169,8 +170,9 @@ export function buildClaimedTurnContextCore(
   const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
+  const activeCell = parsed.kind === "topic" ? subCell : cell;
   const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
   const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
-  const mode = cellModeOf(cell?.concurrency);
+  const mode = cellModeOf(activeCell?.concurrency);
   const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
   const pre = parsePrecondition(signal.precondition_json);
   const outboundSchemas: Record<string, SchemaNode> = {};
@@ -194,7 +196,7 @@ export function buildClaimedTurnContextCore(
   }
   const prefetchDefs: ClaimedPrefetchRequest[] = [];
   const bindings: readonly (readonly [string, PrefetchBindingSpec])[] = [
-    ...Object.entries(cell?.prefetch ?? {}),
+    ...Object.entries(activeCell?.prefetch ?? {}),
     ...(msgSpec !== undefined ? Object.entries(msgSpec.prefetch) : []),
   ];
   for (const [slot, spec] of bindings) {
@@ -203,14 +205,14 @@ export function buildClaimedTurnContextCore(
   }
   return {
     cellMode: mode,
-    partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? (mode === "singleton" ? "_singleton" : "")) : "",
-    requiredRights: cell?.requiredRights ?? [],
+    partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? (mode === "singleton" ? "_singleton" : "")) : (mode === "singleton" ? "_singleton" : ""),
+    requiredRights: activeCell?.requiredRights ?? [],
     requireClean: msgSpec?.requireClean ?? subSpec?.requireClean ?? false,
     inboundRequireRight: msgSpec?.requireRight,
     cellTaint: raw.cell?.taint ?? "clean",
     cellLastTs: raw.cell?.last_ts ?? 0,
     preStateJson,
-    stateSchema: cell?.stateSchema ?? null,
+    stateSchema: activeCell?.stateSchema ?? null,
     inputSchema: msgSpec?.schema ?? subSpec?.schema ?? null,
     outboundSchemas,
     ioRequestSchemas,
@@ -225,7 +227,7 @@ export function buildClaimedTurnContextCore(
     rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
     rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
     corrTurnCount: raw.corrTurnCount,
-    turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
+    turnBudgetCeiling: activeCell?.turnBudgetCeiling ?? null,
     maxAttempts: limits.max_attempts,
     wireBytesCeiling: limits.max_call_egress_bytes,
     fence: pre?.view_fence ?? null,
@@ -349,13 +351,14 @@ export function planTurnCommitCore(
   nowMs: number,
   durationMs: number,
 ): TurnCommitPlan {
   const parsed = parseSignalTarget(signal.target);
+  const activeCellType = signal.target_cell ?? cellTypeOf(parsed);
   const turn_id = deriveTurnUuid(signal.permit_id, signal.id, signal.attempts);
   const failEffect = output.effects.find((e) => e.kind === "Fail");
   const baseJournal = {
     turn_id,
     signal_id: signal.id,
     corr_id: signal.corr_id,
     target: signal.target,
-    cell_type: cellTypeOf(parsed),
+    cell_type: activeCellType,
     partition_key: ctx.partitionKey,
@@ -387,9 +390,9 @@ export function planTurnCommitCore(
   const redactedMutateState =
     rawMutateState !== null && ctx.stateSchema !== null ? redactSecrets(rawMutateState, ctx.stateSchema) : rawMutateState;
   const cellWrite =
-    mutate !== undefined && parsed.kind === "cell"
+    mutate !== undefined && activeCellType.length > 0
       ? {
-          cellType: parsed.cellId,
+          cellType: activeCellType,
           scopeKey: signal.scope_key,
           partitionKey: ctx.partitionKey,
@@ -418,7 +421,7 @@ export function planTurnCommitCore(
         causation_id: signal.id,
         cancel_key: e.cancel_key ?? null,
         deliver_at: e.deliver_at ?? nowMs,
-        idempotency_key: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
+        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
         priority: signal.priority,
         schema_ver: ctx.cellSchemaVers[cid] ?? 1,
@@ -442,7 +445,7 @@ export function planTurnCommitCore(
         causation_id: signal.id,
         cancel_key: e.cancel_key ?? null,
         deliver_at: e.deliver_at ?? nowMs,
-        idempotency_key: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
+        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
         priority: signal.priority,
         schema_ver: p.kind === "cell" ? (ctx.cellSchemaVers[p.cellId] ?? signal.schema_ver) : signal.schema_ver,
@@ -493,6 +496,7 @@ export function planTurnFaultCore(
   nowMs: number,
   durationMs: number,
   maxAttempts: number,
+  budgetDebited: boolean,
 ): TurnFaultPlan {
   const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
   const isEngine = culprit === "engine";
@@ -507,7 +511,7 @@ export function planTurnFaultCore(
     cellType = "";
     pk = "";
   }
-  const refundBudgetPermitIds = isEngine
+  const refundBudgetPermitIds = isEngine && budgetDebited
     ? [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])]
     : [];
@@ -625,8 +629,9 @@ export function buildDryRunTurnContextCore(
   raw: RawTurnRows,
   preStateOverride: JcsValue | null | undefined,
   limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
+  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
 ): ClaimedTurnContext {
-  const base = buildClaimedTurnContextCore(signal, registry, raw, limits);
+  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, resolveViewDef);
   if (preStateOverride === undefined) return base;
   const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
   return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -20,11 +20,6 @@ import {
   parseSignalTarget,
 } from "@capcli/protocol";
 import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
-
-const targetCellIdOf = (target: string): string => {
-  const parsed = parseSignalTarget(target);
-  return parsed.kind === "cell" ? parsed.cellId : "";
-};
 import {
   assertAdmissionTurnCeilingCore,
   assertAllSettledCore,
@@ -71,6 +66,12 @@ type PreparedTurn =
       readonly vaultLiterals: readonly string[];
     };
 
+const targetCellIdOf = (sig: SignalRow): string => {
+  if (sig.target_cell !== null && sig.target_cell.length > 0) return sig.target_cell;
+  const parsed = parseSignalTarget(sig.target);
+  return parsed.kind === "cell" ? parsed.cellId : "";
+};
+
 const canonicalizeEnvelopeText = (value: object): string => canonicalizeJcs(assertStrictJcs(value));
@@ -115,10 +116,8 @@ export function resolveFenceViewSha(
   resolveDefaultViewSql?: (viewId: string) => string | null,
 ): string {
   const viewId = viewFence.view_id;
-  const sql =
-    resolveDefaultViewSql !== undefined
-      ? resolveDefaultViewSql(viewId)
-      : readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`);
+  const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`) ?? resolveDefaultViewSql?.(viewId) ?? null;
   if (sql === null || sql.length === 0) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `no sql resolvable for fence view ${viewId}`, "caller");
   }
@@ -152,6 +151,7 @@ function prepareTurnExecution(
   sig: SignalRow,
   turnStart: number,
   limits: SystemLimits,
+  markDebited: () => void,
 ): PreparedTurn {
   const registry = readActiveRegistry(store);
   const turnCtx = buildClaimedTurnContextCore(sig, registry, readTurnRowsAdapter(store, sig), limits, resolveViewDefFromBundle(bundleDir, registry));
@@ -165,6 +165,7 @@ function prepareTurnExecution(
     evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
   }
   preDebitPermitBudgetAdapter(store, sig.permit_id, sig.root_id, 1);
+  markDebited();
   if (sig.target.startsWith("io.")) {
     return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig, turnStart) };
   }
@@ -217,9 +218,9 @@ function finalizeTurnExecution(
   );
   const txnStart = nowMsAdapter();
   const committed = commitTurnPlanAdapter(store, plan);
-  try {
-    assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
-  } catch (err) {
-    stderrLogAdapter("txn_budget_exceeded", { op: "turn_commit", signal_id: sig.id, msg: err instanceof Error ? err.message : String(err) });
+  const elapsed = nowMsAdapter() - txnStart;
+  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
+    stderrLogAdapter("txn_budget_exceeded", { op: "turn_commit", signal_id: sig.id, elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
   }
   return committed;
 }
@@ -234,9 +235,10 @@ function recordTurnFailure(
   },
   turnStart: number,
   limits: SystemLimits,
+  budgetDebited: boolean,
 ): DispatchCycleResult {
   const now = nowMsAdapter();
-  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart, limits.max_attempts);
+  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart, limits.max_attempts, budgetDebited);
   const res = commitTurnFaultPlanAdapter(store, plan);
   if (plan.pauseEngineDispatch) {
     throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
@@ -257,10 +259,11 @@ async function executeSingleTurn(
   turnStart: number,
   limits: SystemLimits,
 ): Promise<DispatchCycleResult> {
+  let budgetDebited = false;
   try {
-    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits);
+    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => { budgetDebited = true; });
     if (prep.kind === "staged") return prep.result;
     const output = await runColdCellWorker(
-      cellWorkerPath(bundleDir, targetCellIdOf(sig.target)),
+      cellWorkerPath(bundleDir, targetCellIdOf(sig)),
       prep.turnInput,
       limits.timeout_ms,
       prep.turnCtx.wireBytesCeiling,
@@ -278,7 +281,7 @@ async function executeSingleTurn(
       turnStart,
     );
   } catch (err) {
-    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), turnStart, limits);
+    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
   }
 }
@@ -312,8 +315,9 @@ export function runDispatchBatchSync(
   let committed = 0;
   let failed = 0;
   for (const sig of claimed) {
+    let budgetDebited = false;
     try {
-      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits);
+      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => { budgetDebited = true; });
       const cycle =
         prep.kind === "staged"
           ? prep.result
@@ -326,7 +330,7 @@ export function runDispatchBatchSync(
               prep.registry,
               runColdCellWorkerSync(
-                cellWorkerPath(bundleDir, targetCellIdOf(sig.target)),
+                cellWorkerPath(bundleDir, targetCellIdOf(sig)),
                 prep.turnInput,
                 limits.timeout_ms,
                 prep.turnCtx.wireBytesCeiling,
@@ -338,7 +342,7 @@ export function runDispatchBatchSync(
       committed += cycle.committed;
       failed += cycle.failed;
     } catch (err) {
-      const fault = recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), tickNow, limits);
+      const fault = recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), tickNow, limits, budgetDebited);
       committed += fault.committed;
       failed += fault.failed;
     }
@@ -351,7 +355,7 @@ export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs?: number):
 }
 
 export function waitCorrSettled(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
-  return readWaitSignalStatusAdapter(store, corrId, timeoutMs, nowMsAdapter());
+  return readWaitSignalStatusAdapter(store, corrId, timeoutMs, nowMsAdapter);
 }
```
*(Also remove the unused `assertTxnBudgetCore` import from `dispatch.wire.ts`.)*

```diff
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -26,7 +26,7 @@ import { resolveVaultSecretsAdapter } from "./vault.adapter";
 import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
 import { readInstanceConfig } from "./store.wire";
-import { parseRegistryJsonCore } from "./registry.core";
+import { parseEngineRegistryCore } from "./registry.core";
@@ -40,7 +40,7 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
   // Reads + checks + insert + write_seq bump all happen in ONE IMMEDIATE txn (TOCTOU-safe).
   return inImmediateTxn(store, (db) => {
     const rawAdm = readAdmissionRowsInTxn(db, cellType, partitionKey, input.scopeKey, input.permitId, input.corrId);
-    const reg = rawAdm.registryJson !== null ? parseRegistryJsonCore(rawAdm.registryJson) : null;
+    const reg = rawAdm.registryJson !== null ? parseEngineRegistryCore(rawAdm.registryJson) : null;
     const adm = buildAdmissionContextCore(config.env, input.target, input.payload, reg, rawAdm);
@@ -63,6 +63,7 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
     return insertAdmittedSignalInTxn(db, {
       signalId: input.signalId,
       permitId: input.permitId,
+      rootId: adm.rootId,
       scopeKey: input.scopeKey,
@@ -80,9 +81,10 @@ function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, a
 }
 
 export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
+  const now = nowMsAdapter();
   const auditPayload = redactSecrets(input.payload, input.schema);
   try {
-    return admitSignalInner(store, input, canonicalizeJcs(auditPayload), nowMsAdapter());
+    return admitSignalInner(store, input, canonicalizeJcs(auditPayload), now);
   } catch (err) {
     if (err instanceof CapcliDomainError) {
       const denied = buildDeniedJournalCore(
@@ -94,7 +96,7 @@ export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput)
         err.diagnostic.code,
         canonicalizeJcs(auditPayload),
         input.auditMetaJson ?? null,
-        nowMsAdapter(),
+        now,
       );
```

```diff
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -17,7 +17,7 @@ import {
   evaluateDryRunWouldDenyCore,
   resolveDryRunMessageMetaCore,
 } from "./dispatch.core";
-import { executeTurnPrefetches, resolveFenceViewSha, validateTurnOutputEffects } from "./dispatch.wire";
+import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle, validateTurnOutputEffects } from "./dispatch.wire";
@@ -36,10 +36,7 @@ const cellPartsOf = (
 ): { readonly cellId: string; readonly partitionKey: string } => {
   if (parsed.kind !== "cell") return { cellId: "", partitionKey: "" };
   const cell = registry?.cells[parsed.cellId];
-  const partitionKey =
-    parsed.partitionKey ??
-    (cell !== undefined ? resolveCellPartitionKey(cell.concurrency, payload) : undefined) ??
-    (cell?.concurrency.mode === "singleton" ? "_singleton" : "");
+  const partitionKey = cell !== undefined ? resolveCellPartitionKey(cell.concurrency, payload, parsed.partitionKey) : (parsed.partitionKey ?? "");
   return { cellId: parsed.cellId, partitionKey };
 };
@@ -94,7 +91,7 @@ export async function simulateTurn(
   const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, registry, rawAdm);
   const rawTurn = readTurnRowsAdapter(store, syntheticSig);
-  const turnCtx = buildDryRunTurnContextCore(syntheticSig, registry, rawTurn, input.preStateOverride, limits);
+  const turnCtx = buildDryRunTurnContextCore(syntheticSig, registry, rawTurn, input.preStateOverride, limits, resolveViewDefFromBundle(bundleDir, registry));
```

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -9,6 +9,7 @@ import {
   type ResourceSpec,
   type SimMode,
+  assertSafeEgressUrlCore,
   createCapcliError,
   isBlockedIpCore,
 } from "@capcli/protocol";
@@ -33,12 +34,9 @@ const parseRetryAfterMs = (header: string | null, nowMs: number): number => {
 };
 
 export function resolveIoTargetUrlCore(baseUrl: string, pathTemplate: string, params: JcsObject, egressHosts: readonly string[]): string {
-  const base = new URL(baseUrl);
-  if (base.protocol !== "https:" && base.protocol !== "http:")
-    throw createCapcliError("E_IO_SSRF", `disallowed protocol ${base.protocol}`, "caller");
+  const base = assertSafeEgressUrlCore(baseUrl, { httpsOnly: false });
   if (!hostMatchesAllowlist(base.hostname.toLowerCase(), egressHosts)) {
     throw createCapcliError("E_IO_SSRF", `host ${base.hostname} not in egressHosts`, "caller");
   }
```

```diff
--- a/packages/engine/src/s3.adapter.ts
+++ b/packages/engine/src/s3.adapter.ts
@@ -1,6 +1,6 @@
-import { createHmac } from "node:crypto";
 import { createCapcliError } from "@capcli/protocol";
-import { sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
+import { hmacSha256BytesAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
+import { nowMsAdapter } from "./runtime.adapter";
 import type { S3GetObjectResult } from "./driver.types";
@@ -49,13 +49,10 @@ export function signS3RequestCore(
   const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
   const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, sha256HexAdapter(canonicalRequest)].join("\n");
-  const hmacBin = (key: Uint8Array | string, data: string): Uint8Array => {
-    const h = createHmac("sha256", key);
-    h.update(data, "utf8");
-    return new Uint8Array(h.digest());
-  };
-  let kSigning: Uint8Array | string = `AWS4${creds.secretAccessKey}`;
-  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = hmacBin(kSigning, part);
-  const signature = [...hmacBin(kSigning, stringToSign)]
+  let kSigning: Uint8Array = new TextEncoder().encode(`AWS4${creds.secretAccessKey}`);
+  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = hmacSha256BytesAdapter(kSigning, part);
+  const signature = [...hmacSha256BytesAdapter(kSigning, stringToSign)]
     .map((b) => b.toString(16).padStart(2, "0"))
     .join("");
@@ -65,7 +62,7 @@ export function signS3RequestCore(
   };
 }
 
-const amzNow = (): string => new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
+const amzNow = (nowMs: number): string => new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, "");
 const readCreds = (): S3SigningCreds => {
   const accessKeyId = process.env["AWS_ACCESS_KEY_ID"] ?? "";
@@ -78,7 +75,7 @@ const readCreds = (): S3SigningCreds => {
     secretAccessKey,
     sessionToken: process.env["AWS_SESSION_TOKEN"],
     region: process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1",
-    amzDate: amzNow(),
+    amzDate: amzNow(nowMsAdapter()),
   };
 };
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -4,6 +4,7 @@ import {
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type InstanceConfig,
+  type RegistryJson,
   type RuntimeEnv,
   type RuntimeMetaRow,
   createCapcliError,
@@ -12,7 +13,7 @@ import {
 import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./bundle-archive.adapter";
 import type { EngineRegistry, FullCutoverCommitInput } from "./driver.types";
 import { detectIsolationLevelAdapter } from "./isolation.adapter";
-import { parseRegistryJsonCore } from "./registry.core";
+import { parseEngineRegistryCore, parseRegistryJsonCore } from "./registry.core";
 import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter";
@@ -28,7 +29,6 @@ import {
   assertBootPragmaCore,
   assertEnvMatchCore,
   assertSafeDbPathCore,
-  assertTxnBudgetCore,
   buildCellIndexDdlCore,
   buildCoreSchemaDdlCore,
   buildJournalIndexDdlCore,
@@ -63,8 +63,13 @@ export function repairQuarantinedCell(
 
 export function readActiveRegistry(store: EngineStoreHandle): EngineRegistry | null {
   const { bundle } = readActiveBundle(store);
+  return bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null;
+}
+
+export function readActiveRegistryJson(store: EngineStoreHandle): RegistryJson | null {
+  const { bundle } = readActiveBundle(store);
   return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
 }
@@ -82,7 +87,7 @@ export function readActiveState(store: EngineStoreHandle): {
   readonly registry: EngineRegistry | null;
 } {
   const { meta, bundle } = readActiveBundle(store);
-  return { meta, bundle, registry: bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null };
+  return { meta, bundle, registry: bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null };
 }
@@ -98,11 +103,9 @@ export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCut
   try {
     commitCutoverFullAtomicAdapter(store, input);
   } finally {
-    try {
-      assertTxnBudgetCore(nowMsAdapter() - start, FROZEN_LIMITS.TXN_CEILING_MS);
-    } catch (err) {
-      stderrLogAdapter("txn_budget_exceeded", { op: "cutover", msg: err instanceof Error ? err.message : String(err) });
+    const elapsed = nowMsAdapter() - start;
+    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
+      stderrLogAdapter("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
     }
   }
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -1,6 +1,6 @@
 // @capcli/engine — frozen Section-3C contract surface for @capcli/governance and @capcli/surface/@capcli/cli.
 // Shared runtime adapters (Agents 3 & 4 MUST reuse — zero local copies).
-export { sha256HexAdapter, sha256BytesAdapter, hmacSha256HexAdapter, hmacSha256BytesAdapter, timingSafeEqBufAdapter, encodeBase64Adapter, decodeBase64Adapter, decodeHexAdapter, verifyEd25519Adapter } from "./crypto.adapter";
+export { sha256HexAdapter, sha256BytesAdapter, hmacSha256HexAdapter, hmacSha256BytesAdapter, timingSafeEqBufAdapter, encodeBase64Adapter, encodeBase64BytesAdapter, decodeBase64Adapter, decodeBase64TextAdapter, decodeHexAdapter, verifyEd25519Adapter } from "./crypto.adapter";
@@ -9,9 +9,9 @@ export { resolveVaultSecretsAdapter, writeVaultSecretAdapter, reloadVaultCacheAd
 export { redactSecrets, synthesizePii, assertNoVaultLeakCore } from "./privacy.core";
 
 
-export { openEngineStore, reconcileCellIndexes, repairQuarantinedCell, readActiveRegistry, readActiveBundle, readActiveState, readInstanceConfig, assertEnvMatch, commitCutoverFullAtomic, hydrateBundleArtifacts, detectStoreIsolation, compressBundleCells, initRuntimeMeta } from "./store.wire";
+export { openEngineStore, reconcileCellIndexes, repairQuarantinedCell, readActiveRegistry, readActiveRegistryJson, readActiveBundle, readActiveState, readInstanceConfig, assertEnvMatch, commitCutoverFullAtomic, hydrateBundleArtifacts, detectStoreIsolation, compressBundleCells, initRuntimeMeta } from "./store.wire";
 export { withEngineDb, inImmediateTxn, openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter";
-export { parseRegistryJsonCore } from "./registry.core";
+export { parseRegistryJsonCore, parseEngineRegistryCore, toEngineRegistryCore } from "./registry.core";
 export { decodeSchemaNode } from "./registry.core";
```

```diff
--- a/packages/engine/test/engine.test.ts
+++ b/packages/engine/test/engine.test.ts
@@ -10,12 +10,18 @@ import {
   buildClaimedTurnContextCore,
+  buildTurnInputCore,
   assertSignalEffectsAllowedCore,
   deriveRequiredRightCore,
+  planTurnCommitCore,
+  planTurnFaultCore,
 } from "../src/dispatch.core";
+import { createBackupSnapshot } from "../src/data-lifecycle.wire";
 import { buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "../src/store.core";
 import { openEngineDbAdapter, withEngineDb, inImmediateTxn } from "../src/sqlite-pool.adapter";
+import { readCellSummaryByTypeAdapter } from "../src/sqlite-governance.adapter";
+import { readCellSummariesAdapter } from "../src/sqlite-queries.adapter";
 import {
   claimNextSignalsAdapter,
+  commitTurnFaultPlanAdapter,
   insertSignalInTxn,
   insertDeniedJournalAdapter,
   readJournalByCorrAdapter,
+  reclaimExpiredLeasesAdapter,
 } from "../src/sqlite-signals.adapter";
@@ -122,6 +128,45 @@ describe("topic fan-out dispatch", () => {
     expect(ctx.topicSubscribers["topic.order.created"]).toEqual(["subscriber"]);
     expect(ctx.cellSchemaVers["subscriber"]).toBe(3);
-    expect(ctx.requiredRights).toEqual([]);
+    const turnInput = buildTurnInputCore(signal, 1_000, ctx, {});
+    expect(turnInput.message).toBe("topic.order.created");
+    const plan = planTurnCommitCore(signal, ctx, { effects: [{ kind: "Mutate", mode: "set", next_state: "ok" }], logs: [] }, "{}", null, null, 1_000, 1);
+    expect(plan.cellWrite?.cellType).toBe("subscriber");
+    const sendPlan = planTurnCommitCore(
+      syntheticSignal({ id: "sig_parent" }),
+      ctx,
+      { effects: [{ kind: "Send", target: "topic.order.created", payload: "hi", dedup_key: "dedup_1" }], logs: [] },
+      "{}",
+      null,
+      null,
+      1_000,
+      1,
+    );
+    expect(sendPlan.childSignals[0]?.idempotency_key).toBe("dedup_1");
+  });
+});
+
+describe("regressions: backup, partition quarantine, dlq count, at_most_once, fault guard", () => {
+  test("createBackupSnapshot generates valid snap_<ts>_<hex8> id", () => {
+    const store = makeStore("backup");
+    const dir = mkdtempSync(join(tmpdir(), "capcli-bk-"));
+    tmpRoots.push(dir);
+    const snap = createBackupSnapshot(store, dir);
+    expect(snap.snapshotId).toMatch(/^snap_[0-9]+_[0-9a-f]{8}$/);
+    store.close();
+  });
+  test("quarantining order:1 does not freeze order:2; dlq counts match rows", () => {
+    const store = makeStore("part");
+    inImmediateTxn(store, (db) => {
+      db.run("INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order','s1','1',1,1,'clean','{}','quarantined',NULL,NULL,NULL,1000)");
+      db.run("INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES ('order','s1','2',1,1,'clean','{}','active',NULL,NULL,NULL,1000)");
+      insertSignalInTxn(db, syntheticSignal({ id: "s_q1", target: "order:1.go" }));
+      insertSignalInTxn(db, syntheticSignal({ id: "s_q2", target: "order:2.go" }));
+      insertSignalInTxn(db, syntheticSignal({ id: "d1", target: "order:1.go", status: "dlq" }));
+      insertSignalInTxn(db, syntheticSignal({ id: "d2", target: "order:1.go", status: "dlq" }));
+    });
+    expect(claimNextSignalsAdapter(store, 2_000, 10, 1_500).map((s) => s.id)).toEqual(["s_q2"]);
+    expect(readCellSummaryByTypeAdapter(store, "order", "s1").dlq).toBe(2);
+    expect(readCellSummariesAdapter(store, "s1").find((c) => c.cell_type === "order")?.dlq).toBe(2);
+    store.close();
+  });
+  test("reclaimExpiredLeasesAdapter marks at_most_once outbox rows ambiguous", () => {
+    const store = makeStore("amo");
+    const reg = canonicalizeJcs({ bundle_sha256: sha64, cells: {}, views: {}, resources: { r1: { id: "r1", http: { baseUrlRef: "endpoint://r1", auth: { type: "bearer", vaultRef: "vault://r1/k" }, rateLimit: { callsPerMin: 1, callsPerMonth: 10 } }, operations: { charge: { method: "POST", path: "/c", delivery: "at_most_once", req: { kind: "primitive", primitive: "string", meta: {} }, res: { kind: "primitive", primitive: "string", meta: {} } } }, vault_refs: ["vault://r1/k"] } } });
+    inImmediateTxn(store, (db) => {
+      db.run("INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)", [sha64, reg]);
+      db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
+      db.run("INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, leased_until, status, created_at) VALUES ('io1','sig','p','r1','charge','s1','\"x\"','','k',1000,1,1000,'in_flight',1000)");
+    });
+    reclaimExpiredLeasesAdapter(store, 2_000, "E_LEASE_RECLAIMED");
+    const status = withEngineDb(store, "ro", (db) => db.query<{ status: string }, []>("SELECT status FROM io_outbox WHERE id = 'io1'").get()?.status);
+    expect(status).toBe("ambiguous");
+    store.close();
+  });
+  test("un-debited engine fault never refunds budget", () => {
+    const store = makeStore("refund");
+    const plan = planTurnFaultCore(syntheticSignal({ id: "sf", status: "leased" }), "E_TXN_TIMEOUT", "engine", "boom", 1_000, 1, 3, false);
+    expect(plan.refundBudgetPermitIds).toEqual([]);
+    expect(commitTurnFaultPlanAdapter(store, plan).claimed).toBe(0);
+    store.close();
+  });
+});
```

Say **"next"** for **Part 3/4 (`@capcli/governance`)**.


### Part 3/4 — `@capcli/governance`

*(Delete file: `packages/governance/src/registry-json.core.ts`)*

```diff
--- a/packages/governance/src/registry-mapper.core.ts
+++ b/packages/governance/src/registry-mapper.core.ts
@@ -4,15 +4,27 @@ import {
   type RegistryRefEdge,
   type SchemaNode,
+  hasOwn,
+  isPlainObject,
 } from "@capcli/protocol";
 
 export interface CellModuleDescriptor {
   readonly manifest: BuiltCellModule["manifest"];
   readonly fixtures: BuiltCellModule["fixtures"];
 }
 
+const MANIFEST_KEYS: readonly string[] = ["id", "doc", "schema_ver", "concurrency", "lifecycle", "messages", "subscribes"];
+
 export const isCellModuleDescriptor = (o: object): o is CellModuleDescriptor => {
-  Object.hasOwn(o, "manifest") && Object.hasOwn(o, "fixtures");
+  if (!hasOwn(o, "manifest") || !hasOwn(o, "fixtures")) return false;
+  const manifest = Object.getOwnPropertyDescriptor(o, "manifest")?.value;
+  const fixtures = Object.getOwnPropertyDescriptor(o, "fixtures")?.value;
+  if (!isPlainObject(manifest) || !Array.isArray(fixtures)) return false;
+  return MANIFEST_KEYS.every((k) => hasOwn(manifest, k));
+};
```

```diff
--- a/packages/governance/src/bundle-fs.adapter.ts
+++ b/packages/governance/src/bundle-fs.adapter.ts
@@ -1,19 +1,24 @@
-import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs";
+import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
 import { dirname, join } from "node:path";
 import {
   type RegistryJson,
   type StagedBundleArtifact,
   type VaultRef,
   assertBundleSha64,
+  assertEntityId,
   createCapcliError,
 } from "@capcli/protocol";
-import { readFileBytesAdapter, writeFileAtomicAdapter, walkSafeDirAdapter } from "@capcli/engine";
-import { parseJcs } from "@capcli/sdk";
-import { parseRegistryJson } from "./registry-json.core";
+import {
+  newUuidAdapter,
+  parseRegistryJsonCore,
+  readFileBytesAdapter,
+  readOptionalFileTextAdapter,
+  walkSafeDirAdapter,
+  writeFileAtomicAdapter,
+} from "@capcli/engine";
+import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 
 const WALK_SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);
-const SNAPSHOT_LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
 
 const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
   try {
-    const reg = parseRegistryJson(readFileSync(join(dir, "registry.json"), "utf8"));
+    const regText = readOptionalFileTextAdapter(join(dir, "registry.json"));
+    const dtsText = readOptionalFileTextAdapter(join(dir, "contracts.d.ts"));
+    if (regText === null || dtsText === null) return false;
+    const reg = parseRegistryJsonCore(regText);
     if (reg.bundle_sha256 !== staged.bundle_sha256) return false;
-    if (readFileSync(join(dir, "contracts.d.ts"), "utf8") !== staged.contracts_dts) return false;
+    if (dtsText !== staged.contracts_dts) return false;
     for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
       const existing = readFileBytesAdapter(join(dir, rel), bytes.byteLength + 1);
       if (existing.byteLength !== bytes.byteLength) return false;
@@ -33,19 +38,20 @@ export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBu
   }
   mkdirSync(bundlesDir, { recursive: true });
-  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${process.pid}-${crypto.randomUUID()}`);
+  const tmpDir = join(bundlesDir, `.${staged.bundle_sha256}.tmp-${newUuidAdapter()}`);
   mkdirSync(tmpDir, { recursive: true });
   try {
-    writeFileAtomicAdapter(join(tmpDir, "registry.json"), new TextEncoder().encode(JSON.stringify(staged.registry)));
+    const enc = new TextEncoder();
+    writeFileAtomicAdapter(join(tmpDir, "registry.json"), enc.encode(canonicalizeJcs(assertStrictJcs(staged.registry))));
-    writeFileAtomicAdapter(join(tmpDir, "contracts.d.ts"), new TextEncoder().encode(staged.contracts_dts));
-    writeFileAtomicAdapter(join(tmpDir, "vault_refs.json"), new TextEncoder().encode(JSON.stringify(staged.vault_refs)));
+    writeFileAtomicAdapter(join(tmpDir, "contracts.d.ts"), enc.encode(staged.contracts_dts));
+    writeFileAtomicAdapter(join(tmpDir, "vault_refs.json"), enc.encode(canonicalizeJcs(assertStrictJcs(staged.vault_refs))));
     for (const [rel, bytes] of Object.entries(staged.cell_js_files)) {
       const dest = join(tmpDir, rel);
       mkdirSync(dirname(dest), { recursive: true });
       writeFileAtomicAdapter(dest, bytes);
     }
     try {
-      renameOrThrow(tmpDir, finalDir);
+      renameSync(tmpDir, finalDir);
     } catch {
       if (!existsSync(finalDir)) throw createCapcliError("E_IO_UPSTREAM", `failed publishing bundle ${staged.bundle_sha256}`, "engine");
       rmSync(tmpDir, { recursive: true, force: true });
@@ -56,28 +62,21 @@ export function materializeBundleDirAdapter(bundlesDir: string, staged: StagedBu
   }
 }
 
-function renameOrThrow(from: string, to: string): void {
-  try {
-    renameSync(from, to);
-  } catch (err) {
-    throw err instanceof Error ? err : new Error(String(err));
-  }
-}
-
 export function readStagedBundleDirAdapter(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
   assertBundleSha64(bundleSha, "caller");
   const dir = join(bundlesDir, bundleSha);
-  const regPath = join(dir, "registry.json");
-  const dtsPath = join(dir, "contracts.d.ts");
-  if (!existsSync(dir) || !existsSync(regPath) || !existsSync(dtsPath)) {
+  const regText = readOptionalFileTextAdapter(join(dir, "registry.json"));
+  const contractsDts = readOptionalFileTextAdapter(join(dir, "contracts.d.ts"));
+  if (!existsSync(dir) || regText === null || contractsDts === null) {
     throw createCapcliError("E_NEEDS_INPUT", `staged bundle ${bundleSha} incomplete or missing`, "caller");
   }
-  const registry: RegistryJson = parseRegistryJson(readFileSync(regPath, "utf8"));
+  const registry: RegistryJson = parseRegistryJsonCore(regText);
   if (registry.bundle_sha256 !== bundleSha)
     throw createCapcliError("E_SCHEMA_DRIFT", `bundle sha mismatch for ${bundleSha}`, "engine");
-  const contractsDts = readFileSync(dtsPath, "utf8");
-  const rawRefs = existsSync(join(dir, "vault_refs.json")) ? parseJcs(readFileSync(join(dir, "vault_refs.json"), "utf8")) : [];
+  const refsText = readOptionalFileTextAdapter(join(dir, "vault_refs.json"));
+  const rawRefs = refsText !== null ? parseJcs(refsText) : [];
   const vaultRefs: VaultRef[] = Array.isArray(rawRefs)
     ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && x.startsWith("vault://") ? [`vault://${x.slice(8)}`] : []))
     : [];
@@ -102,7 +101,7 @@ export const promotePublicSdkContractsAdapter = (bundlesDir: string, contractsDt
   writeContractsDtsAdapter(join(dirname(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);
 
 export function cloneSnapshotFileAdapter(srcPath: string, destDir: string, label: string): string {
-  if (!SNAPSHOT_LABEL_RE.test(label)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid snapshot label ${label}`, "engine");
+  assertEntityId(label, "snapshot label");
   mkdirSync(destDir, { recursive: true });
   const dest = join(destDir, `${label}.db`);
```

```diff
--- a/packages/governance/src/staging.adapter.ts
+++ b/packages/governance/src/staging.adapter.ts
@@ -1,4 +1,4 @@
-import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
+import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
 import { tmpdir } from "node:os";
 import { dirname, join } from "node:path";
 import {
@@ -8,7 +8,7 @@ import {
   createCapcliError,
   parseSystemManifestCore,
 } from "@capcli/protocol";
-import { walkSafeDirAdapter } from "@capcli/engine";
+import { readOptionalFileTextAdapter, walkSafeDirAdapter, writeFileAtomicAdapter } from "@capcli/engine";
 import type { StagedSourceTexts } from "./verify.types";
 
 const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;
@@ -35,8 +35,7 @@ export function stageSourceArchiveAdapter(archive: SourceArchive, repoPackagesDi
   for (const entry of archive.entries) {
     const clean = assertSafeRelativePath(entry.path);
     const dest = join(dir, clean);
-    mkdirSync(dirname(dest), { recursive: true });
-    writeFileSync(dest, entry.bytes, { flag: "wx" });
+    writeFileAtomicAdapter(dest, entry.bytes, { mode: 0o600 });
   }
   const nmDir = join(dir, "node_modules", "@capcli");
   mkdirSync(nmDir, { recursive: true });
@@ -62,8 +61,7 @@ export const readDirectoryTsFilesAdapter = (dirPath: string): Readonly<Record<st
 };
 
 export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
-  const manifestPath = join(stagingDir, "system.manifest");
-  const manifestRaw = readFileSyncSafe(manifestPath);
+  const manifestRaw = readOptionalFileTextAdapter(join(stagingDir, "system.manifest"));
   const systemManifest = parseSystemManifestCore(manifestRaw);
@@ -91,11 +89,3 @@ export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: str
   }
   return { systemManifest, libFileLocs, libSources, cellSources, resourceSources, scenarioSources, views };
 }
-
-function readFileSyncSafe(path: string): string | null {
-  try {
-    return readFileSync(path, "utf8");
-  } catch {
-    return null;
-  }
-}
```

```diff
--- a/packages/governance/src/bundler.adapter.ts
+++ b/packages/governance/src/bundler.adapter.ts
@@ -1,7 +1,7 @@
-import { mkdirSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
+import { existsSync, unlinkSync } from "node:fs";
 import { dirname, join, relative } from "node:path";
 import { type JcsValue, type ResourceSpec, createCapcliError, isPlainObject } from "@capcli/protocol";
-import { readCappedStreamAdapter } from "@capcli/engine";
+import { readCappedStreamAdapter, writeFileAtomicAdapter } from "@capcli/engine";
 import { parseJcs } from "@capcli/sdk";
 import type { ScenarioHarnessArtifacts, ScenarioRunOutcome } from "./verify.types";
 import { type CellModuleDescriptor, isCellModuleDescriptor } from "./registry-mapper.core";
@@ -87,7 +87,7 @@ async function spawnIsolatedLoader(
   const proc = Bun.spawn({
     cmd: [process.execPath, bootstrapFile],
     cwd: stagingDir,
-    env: {},
+    env: { BUN_BE_BUN: "1" },
     stdout: "pipe",
     stderr: "pipe",
     timeout: timeoutMs,
@@ -101,9 +101,7 @@ async function spawnIsolatedLoader(
 }
 
 function writeBootstrapFile(stagingDir: string, relPath: string, contents: string): void {
-  const file = join(stagingDir, relPath);
-  mkdirSync(dirname(file), { recursive: true });
-  writeFileSync(file, contents, "utf8");
+  writeFileAtomicAdapter(join(stagingDir, relPath), new TextEncoder().encode(contents), { mode: 0o600 });
 }
@@ -162,11 +160,11 @@ export async function runScenarioBundleAdapter(
   const outcome = await spawnIsolatedLoader(stagingDir, SCENARIO_BOOTSTRAP_PATH, SCENARIO_TIMEOUT_MS, false);
   const doc: ReturnType<typeof parseJcs> = parseJcs(new TextDecoder().decode(outcome.stdout));
-  if (outcome.code !== 0 || !isPlainObject(doc) || !isPlainObject(doc["outcomes"])) {
+  if (outcome.code !== 0 || !isPlainObject(doc) || !Array.isArray(doc["outcomes"])) {
     return [{ id: "scenario-runner", ok: false, code: "E_VERIFY_SCENARIO", message: `scenario runner exited ${outcome.code}` }];
   }
   const results: ScenarioRunOutcome[] = [];
-  for (const v of Object.values(doc["outcomes"])) {
+  for (const v of doc["outcomes"]) {
     if (!isPlainObject(v)) continue;
     const id = typeof v["id"] === "string" ? v["id"] : "scenario";
     const ok = v["ok"] === true;
@@ -183,10 +181,10 @@ export function bundleCellWorkersAdapter(
   const out: Record<string, Uint8Array> = {};
   for (const [id, entryPath] of Object.entries(entryPaths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
     const wrapper = join(dirname(entryPath), `.__worker_${id}.ts`);
-    writeFileSync(
+    writeFileAtomicAdapter(
       wrapper,
-      `import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(`./${relativePosix(dirname(entryPath), entryPath)}`)};\nconst mod = Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures"));\nvoid runWorkerEntrypoint(mod);\n`,
-      "utf8",
+      new TextEncoder().encode(`import { runWorkerEntrypoint } from "@capcli/sdk";\nimport * as ns from ${JSON.stringify(`./${relativePosix(dirname(entryPath), entryPath)}`)};\nconst mod = Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures"));\nvoid runWorkerEntrypoint(mod);\n`),
+      { mode: 0o600 },
     );
```

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -8,6 +8,7 @@ import {
   listPendingAppliesAdapter as listPendingAppliesStore,
   nowMsAdapter,
   openEngineStore,
+  parseRegistryJsonCore,
   readActiveBundle,
   readLeasedTurnCountAdapter,
   resolveVaultSecrets,
@@ -42,7 +43,6 @@ import {
   evaluateApplyGateMatrixCore,
 } from "./diff.core";
 import { collectPendingUpcasts } from "./upcast.wire";
-import { parseRegistryJson } from "./registry-json.core";
 import { materializeBundleDirAdapter, promotePublicSdkContractsAdapter, readStagedBundleDirAdapter, writeContractsDtsAdapter } from "./bundle-fs.adapter";
@@ -169,11 +169,11 @@ export async function resolvePendingApply(
   assertEnvMatch(store, existing.env);
   const { bundle: prevBundle } = readActiveBundle(store);
-  const prevRegistry = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
+  const prevRegistry = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
   const staged = readStagedBundleDirAdapter(bundlesDir, existing.bundle_sha256);
   if (action === "reject") {
-    const rejected = updatePendingApplyStatusAdapter(store, pendingId, "rejected", nowMsAdapter());
+    const rejected = updatePendingApplyStatusAdapter(store, pendingId, "rejected");
     return buildApplyDecisionCore(
```

```diff
--- a/packages/governance/src/thrash.wire.ts
+++ b/packages/governance/src/thrash.wire.ts
@@ -11,6 +11,6 @@ export function recordDenialAndCheckThrash(
 ): ThrashCheckResult {
   const denialCount = recordDenialAndCountAdapter(store, permitId, target, errorCode, nowMs);
   const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
-  if (pausedUntil !== null) penalizePermitAdapter(store, permitId, denialCount, pausedUntil, nowMs);
+  if (pausedUntil !== null) penalizePermitAdapter(store, permitId, denialCount, pausedUntil);
   return buildThrashCheckResultCore(denialCount, pausedUntil);
 }
```

```diff
--- a/packages/governance/src/scenario-run.wire.ts
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -4,6 +4,7 @@ import {
   claimPendingScenarioOutboxAdapter,
   executeViewQuery,
+  formatWebhookTargetCore,
   grantPermit,
   reconcileAmbiguousIo,
@@ -106,7 +107,7 @@ export function createScenarioHarness(
   };
 
   const processOutbox = (hold: ReadonlySet<string>): number => {
-    const rows = claimPendingScenarioOutboxAdapter(store, hold);
+    const rows = claimPendingScenarioOutboxAdapter(store, hold, clock);
     let processed = 0;
     for (const r of rows) {
@@ -208,11 +209,7 @@ export function createScenarioHarness(
       if (targetScope === undefined) failScenario(`webhook ${resourceId} missing scope_key at ${hook.scopeKeyFrom ?? "scopeKey"}`);
       const partKey = hook.partitionKeyFrom !== undefined ? dotGetStr(body, hook.partitionKeyFrom) : undefined;
-      const dot = hook.target.lastIndexOf(".");
-      const target =
-        partKey !== undefined && !hook.target.includes(":") && dot > 0
-          ? `${hook.target.slice(0, dot)}:${partKey}${hook.target.slice(dot)}`
-          : hook.target;
+      const target = formatWebhookTargetCore(hook.target, partKey);
       const mapped =
```

```diff
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -78,12 +78,7 @@ export function assertViewTenantIsolationCore(
   tenantBRows: readonly JcsObject[],
 ): readonly Diagnostic[] {
   if (tenantARows.length === 0 && tenantBRows.length === 0) {
-    return [
-      createDiagnostic(
-        "E_VERIFY_VIEW",
-        `view ${viewId} tenant isolation is vacuous: both tenant probes returned zero rows`,
-        "cell",
-      ),
-    ];
+    return [];
   }
   const leakOf = (rows: readonly JcsObject[], expected: "tenant_a" | "tenant_b"): number =>
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -3,6 +3,7 @@ import {
   countLiveCellsByTypeAdapter,
   executeViewQuery,
   nowMsAdapter,
+  parseRegistryJsonCore,
   readActiveBundle,
 } from "@capcli/engine";
 import type {
@@ -16,17 +17,12 @@ import type {
   VerifyStageResult,
 } from "@capcli/protocol";
 import { DIAGNOSTIC_CODES, createDiagnostic } from "@capcli/protocol";
-import { hasOwn } from "@capcli/protocol";
-
-const isDiagnosticCode = (s: string): s is DiagnosticCode => hasOwn(DIAGNOSTIC_CODES, s);
 import { checkCellAstPurityCore } from "./ast-purity.core";
 import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core";
 import { inferCellRightsCore } from "./ast-rights.core";
 import { runScenarioBundleAdapter } from "./bundler.adapter";
-import { parseRegistryJson } from "./registry-json.core";
 import { checkGoldenDiffCore } from "./diff.core";
 import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./graph-checks.core";
@@ -40,6 +36,8 @@ import {
   type StagedSourceTexts,
 } from "./verify.types";
 import { assertViewTenantIsolationCore, buildViewTestParamsCore, checkSafeRetireCore, toStageDiagnosticCore } from "./verify.core";
+
+const isDiagnosticCode = (s: string): s is DiagnosticCode => DIAGNOSTIC_CODES.some((c) => c === s);
 
 export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
@@ -161,11 +159,12 @@ export async function runSnapshotAndTailStages(
   snapStore: EngineStoreHandle,
   stagingDir: string,
   snapPath: string,
+  bundleDir: string,
   staged: StagedBundleArtifact,
   artifacts: ExtractedBundleArtifacts,
 ): Promise<readonly VerifyStageResult[]> {
   const snapStart = nowMsAdapter();
   const { bundle: prevBundle } = readActiveBundle(store);
-  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
+  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
   const snapDiags = [
     ...checkSafeRetireCore(
@@ -177,7 +176,7 @@ export async function runSnapshotAndTailStages(
   ];
   try {
-    await collectPendingUpcasts(snapStore, staged.bundle_dir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
+    await collectPendingUpcasts(snapStore, bundleDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
   } catch (err) {
     snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_AST"));
   }
@@ -188,11 +187,7 @@ export async function runSnapshotAndTailStages(
     diagnostics: snapDiags,
   };
   const scenStart = nowMsAdapter();
-  const scenRunDiags = [
-    ...(await runBundleScenarios(stagingDir, snapPath, artifacts, snapStart)),
-    ...checkRefReachabilityCore(staged.registry),
-    ...detectNearDuplicateCellsCore(staged.registry),
-  ];
+  const scenRunDiags = await runBundleScenarios(stagingDir, snapPath, artifacts, snapStart);
   const scenStage: VerifyStageResult = {
     stage: "scenarios",
     ok: scenRunDiags.length === 0,
@@ -211,7 +206,5 @@ export async function runSnapshotAndTailStages(
   return [snapStage, scenStage, goldStage];
 }
 
-export function runRegistryGraphStage(staged: StagedBundleArtifact): VerifyStageResult {
-  const start = nowMsAdapter();
-  const diagnostics = [...checkRefReachabilityCore(staged.registry), ...detectNearDuplicateCellsCore(staged.registry)];
-  return { stage: "scenarios", ok: diagnostics.length === 0, duration_ms: nowMsAdapter() - start, diagnostics };
-}
+export const checkRegistryGraphDiags = (staged: StagedBundleArtifact): readonly Diagnostic[] => [
+  ...checkRefReachabilityCore(staged.registry),
+  ...detectNearDuplicateCellsCore(staged.registry),
+];
```

```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -17,8 +17,8 @@ import { assembleVerifyReportCore, toStageDiagnosticCore } from "./verify.core";
 import type { ExtractedBundleArtifacts } from "./verify.types";
 import {
+  checkRegistryGraphDiags,
   proveWorkspaceViews,
   runAstPurityStage,
   runCompileStage,
-  runRegistryGraphStage,
   runSnapshotAndTailStages,
   runViewsIsolationStage,
 } from "./verify.wire";
@@ -63,7 +63,7 @@ async function executeFullVerify(
   const snapStore = openEngineStore(snap.filePath);
   try {
     const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
-    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, staged, artifacts);
+    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, bundleDir, staged, artifacts);
     return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
   } finally {
     snapStore.close();
@@ -91,20 +91,20 @@ export async function verifySystemArchive(store: EngineStoreHandle, archive: Sou
     writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
     const compiled = runCompileStage(stagingDir, artifacts, options);
+    const compileDiags = options.contractsOnly ? compiled.stage.diagnostics : [...compiled.stage.diagnostics, ...checkRegistryGraphDiags(staged)];
     const mergedCompileStage: VerifyStageResult = {
       stage: "compile",
-      ok: compiled.stage.ok,
+      ok: compileDiags.length === 0,
       duration_ms: compiled.stage.duration_ms,
-      diagnostics: compiled.stage.diagnostics,
+      diagnostics: compileDiags,
     };
     const inferred = options.inferRights ? compiled.inferredRights : undefined;
     if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
     if (options.contractsOnly) {
       writeWorktreeContractsDts(options, staged);
       return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
     }
-    const graphStage = runRegistryGraphStage(staged);
     if (options.fast) {
       writeWorktreeContractsDts(options, staged);
-      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage, graphStage, viewProofStage], inferred);
+      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage, viewProofStage], inferred);
     }
```

```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -100,32 +100,56 @@ const isNonRefIdent = (node: ts.Identifier): boolean => {
 interface AliasEntry {
   readonly ns: string;
   readonly member: string | null;
+  readonly node: ts.Node;
 }
 
+const MUTABLE_CTOR_NAMES = new Set(["Map", "Set", "WeakMap", "WeakSet", "Array", "Uint8Array", "Int8Array", "Int16Array", "Int32Array", "Float32Array", "Float64Array"]);
+
+const hasMutableContainer = (expr: ts.Expression): boolean => {
+  if (ts.isObjectLiteralExpression(expr)) {
+    return expr.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer)) || true;
+  }
+  if (ts.isArrayLiteralExpression(expr)) return true;
+  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && MUTABLE_CTOR_NAMES.has(expr.expression.text)) return true;
+  if (ts.isCallExpression(expr)) {
+    if (
+      ts.isPropertyAccessExpression(expr.expression) &&
+      ts.isIdentifier(expr.expression.expression) &&
+      expr.expression.expression.text === "Object" &&
+      expr.expression.name.text === "freeze" &&
+      expr.arguments[0] !== undefined
+    ) {
+      const arg = expr.arguments[0];
+      if (ts.isArrayLiteralExpression(arg)) return arg.elements.some((el) => !ts.isLiteralExpression(el));
+      if (ts.isObjectLiteralExpression(arg))
+        return arg.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer));
+      return hasMutableContainer(arg);
+    }
+    if (ts.isPropertyAccessExpression(expr.expression) && ts.isIdentifier(expr.expression.expression) && expr.expression.expression.text === "Array" && expr.expression.name.text === "from") return true;
+  }
+  return false;
+};
+
 const collectAliasEntries = (sf: ts.SourceFile): ReadonlyMap<string, AliasEntry> => {
   const aliases = new Map<string, AliasEntry>();
+  const decls: ts.VariableDeclaration[] = [];
   const visit = (node: ts.Node): void => {
-    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
-      const init = node.initializer;
-      if (ts.isIdentifier(node.name)) {
-        if (ts.isIdentifier(init) && (TRACKED_NAMESPACES.has(init.text) || FORBIDDEN_GLOBALS.has(init.text))) {
-          aliases.set(node.name.text, { ns: init.text, member: null });
-        }
-      } else if (ts.isObjectBindingPattern(node.name) && ts.isIdentifier(init) && TRACKED_NAMESPACES.has(init.text)) {
-        const members = NAMESPACE_MEMBERS[init.text];
-        for (const el of node.name.elements) {
-          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
-          const member = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
-          if (members !== undefined && members.has(member)) {
-            aliases.set(el.name.text, { ns: init.text, member });
-          }
-        }
-      }
-    }
+    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) decls.push(node);
     ts.forEachChild(node, visit);
   };
   visit(sf);
+  let changed = true;
+  while (changed) {
+    changed = false;
+    for (const node of decls) {
+      const init = node.initializer;
+      if (init === undefined || !ts.isIdentifier(init)) continue;
+      const targetNs =
+        TRACKED_NAMESPACES.has(init.text) || FORBIDDEN_GLOBALS.has(init.text)
+          ? init.text
+          : (aliases.get(init.text)?.member === null ? aliases.get(init.text)?.ns : undefined);
+      if (targetNs === undefined) continue;
+      if (ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
+        aliases.set(node.name.text, { ns: targetNs, member: null, node });
+        changed = true;
+      } else if (ts.isObjectBindingPattern(node.name) && TRACKED_NAMESPACES.has(targetNs)) {
+        const members = NAMESPACE_MEMBERS[targetNs];
+        for (const el of node.name.elements) {
+          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || aliases.has(el.name.text)) continue;
+          const member = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
+          if (members !== undefined && members.has(member)) {
+            aliases.set(el.name.text, { ns: targetNs, member, node: el });
+            changed = true;
+          }
+        }
+      }
+    }
+  }
   return aliases;
 };
@@ -143,7 +167,7 @@ const memberOfAliasedCall = (expr: ts.Expression, aliases: ReadonlyMap<string, A
   }
   if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
     const ns = effectiveNamespace(expr.expression, aliases);
-    if (ns !== null) return { ns, member: expr.name.text };
+    if (ns !== null) return { ns, member: expr.name.text, node: expr };
   }
   if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
     const ns = effectiveNamespace(expr.expression, aliases);
     const lit = strLit(expr.argumentExpression);
-    if (ns !== null && lit !== null) return { ns, member: lit };
+    if (ns !== null && lit !== null) return { ns, member: lit, node: expr };
   }
   return null;
 };
@@ -180,22 +204,14 @@ export function checkCellAstPurityCore(filePath: string, sourceText: string, sli
     if (ts.isVariableStatement(stmt)) {
       for (const decl of stmt.declarationList.declarations) {
         const init = decl.initializer;
-        if (
-          init !== undefined &&
-          (ts.isObjectLiteralExpression(init) ||
-            ts.isArrayLiteralExpression(init) ||
-            (ts.isNewExpression(init) &&
-              ts.isIdentifier(init.expression) &&
-              ["Map", "Set", "WeakMap", "WeakSet"].includes(init.expression.text)))
-        ) {
+        if (init !== undefined && hasMutableContainer(init)) {
           diags.push(diagAt(sf, stmt, "E_VERIFY_AST", "mutable top-level container forbidden in module"));
         }
       }
     }
   }
   const aliases = collectAliasEntries(sf);
   for (const [name, entry] of aliases) {
     if (entry.member === null && FORBIDDEN_GLOBALS.has(entry.ns)) {
-      diags.push(diagAt(sf, sf, "E_VERIFY_AST", `aliased forbidden global '${entry.ns}' as '${name}'`));
+      diags.push(diagAt(sf, entry.node, "E_VERIFY_AST", `aliased forbidden global '${entry.ns}' as '${name}'`));
     }
   }
```

```diff
--- a/packages/governance/src/sql-proof.core.ts
+++ b/packages/governance/src/sql-proof.core.ts
@@ -181,6 +181,7 @@ const TWO_OPS = new Set(["<=", ">=", "!=", "<>", "||"]);
 const ONE_OPS = new Set(["=", "<", ">", "+", "-", "*", "/"]);
 const PUNCTS = new Set(["(", ")", ",", "."]);
 const RESERVED_PARAMS = new Set(["scope_key", "cursor", "limit"]);
+const ROOT_ONLY_TABLES = new Set(["pending_applies"]);
+const CMP_OPS = new Set(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);
 
 function fail(viewId: string, msg: string): never {
@@ -520,6 +521,14 @@ export function parseAndProveViewSqlDetailedCore(
         if (expr.op === "and" || expr.op === "or") {
           if (lt !== "boolean" || rt !== "boolean") fail(viewId, `logical operator '${expr.op}' requires boolean operands`);
           return "boolean";
         }
+        if (CMP_OPS.has(expr.op) && lt !== "json" && rt !== "json") {
+          const numCompat = (lt === "int" || lt === "number") && (rt === "int" || rt === "number");
+          if (!numCompat && lt !== rt) {
+            fail(viewId, `incompatible operand types '${lt}' ${expr.op} '${rt}'`);
+          }
+          if ((expr.op === "like" || expr.op === "not_like") && (lt !== "string" || rt !== "string"))
+            fail(viewId, `LIKE requires string operands, got '${lt}' and '${rt}'`);
+        }
         return expr.op === "||"
@@ -647,7 +656,7 @@ export function parseAndProveViewSqlDetailedCore(
     for (const s of ast.sources) {
-      if (s.subProven) continue;
+      if (s.subProven || (s.table !== null && ROOT_ONLY_TABLES.has(s.table))) continue;
       const targetAlias = s.alias ?? s.table;
       if (!whereConj.some((c) => isScopeGuard(c, targetAlias, single)))
```

```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -80,9 +80,26 @@ function classifySchemaChangeCore(prev: SchemaNode, next: SchemaNode): ChangeDir
   if (p.kind === "array" && n.kind === "array") return classifySchemaChangeCore(p.items, n.items);
-  if (p.kind === "primitive" && n.kind === "primitive") return p.primitive === n.primitive ? "same" : "tightening";
+  if (p.kind === "primitive" && n.kind === "primitive") {
+    if (p.primitive === n.primitive) return "same";
+    return p.primitive === "int" && n.primitive === "number" ? "loosening" : "tightening";
+  }
   if (p.kind === "literal" && n.kind === "literal") return p.value === n.value ? "same" : "tightening";
   return "tightening";
 }
+
+function diffTransitions(
+  label: string,
+  pTrans: readonly (readonly [string, string])[],
+  nTrans: readonly (readonly [string, string])[],
+): { readonly added: readonly string[]; readonly removed: readonly string[] } {
+  const pKeys = new Set(pTrans.map((t) => `${t[0]}->${t[1]}`));
+  const nKeys = new Set(nTrans.map((t) => `${t[0]}->${t[1]}`));
+  return {
+    added: [...nKeys].filter((k) => !pKeys.has(k)).sort(cmpLex).map((k) => `+transition:${label}:${k}`),
+    removed: [...pKeys].filter((k) => !nKeys.has(k)).sort(cmpLex).map((k) => `-transition:${label}:${k}`),
+  };
+}
@@ -208,16 +225,11 @@ function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaRepor
-      const pTrans = pSpec.transitions ?? [];
-      const nTrans = nSpec.transitions ?? [];
-      const pKeys = new Set(pTrans.map((t) => `${t[0]}->${t[1]}`));
-      const nKeys = new Set(nTrans.map((t) => `${t[0]}->${t[1]}`));
-      const addedTrans = nTrans.filter((t) => !pKeys.has(`${t[0]}->${t[1]}`));
-      const removedTrans = pTrans.filter((t) => !nKeys.has(`${t[0]}->${t[1]}`));
-      if (addedTrans.length > 0) {
+      const td = diffTransitions(`${cid}.${msg}`, pSpec.transitions ?? [], nSpec.transitions ?? []);
+      if (td.added.length > 0) {
         loosening = true;
-        authority.push(...addedTrans.map((t) => `+transition:${cid}.${msg}:${t[0]}->${t[1]}`));
+        authority.push(...td.added);
       }
-      if (removedTrans.length > 0) {
+      if (td.removed.length > 0) {
         tightening = true;
-        authority.push(...removedTrans.map((t) => `-transition:${cid}.${msg}:${t[0]}->${t[1]}`));
+        authority.push(...td.removed);
       }
     }
     for (const [sub, nSub] of Object.entries(nCell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
@@ -234,6 +246,15 @@ function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaRepor
       if (!pSub.require_clean && nSub.require_clean) {
         tightening = true;
         authority.push(`taint_tightened:${cid}.${sub}`);
       }
+      const std = diffTransitions(`${cid}.${sub}`, pSub.transitions ?? [], nSub.transitions ?? []);
+      if (std.added.length > 0) {
+        loosening = true;
+        authority.push(...std.added);
+      }
+      if (std.removed.length > 0) {
+        tightening = true;
+        authority.push(...std.removed);
+      }
     }
```

```diff
--- a/packages/governance/test/sql-proof.test.ts
+++ b/packages/governance/test/sql-proof.test.ts
@@ -47,6 +47,18 @@ describe("sql-proof expression type compatibility", () => {
     expect(() => parseAndProveViewSqlCore("v_bad_and", sql, stateSchemas)).toThrow();
   });
 
+  test("rejects mismatched comparison operands ('a' > 5 and scope_key = 123)", () => {
+    expect(() =>
+      parseAndProveViewSqlCore("v_cmp_bad", "SELECT id AS id FROM signals WHERE scope_key = :scope_key AND 'a' > 5 ORDER BY id ASC LIMIT :limit", stateSchemas),
+    ).toThrow(/incompatible operand types/);
+    expect(() =>
+      parseAndProveViewSqlCore("v_scope_int", "SELECT id AS id FROM signals WHERE scope_key = 123 ORDER BY id ASC LIMIT :limit", stateSchemas),
+    ).toThrow(/incompatible operand types/);
+  });
+
+  test("proves root-only pending_applies default view", () => {
+    const sql = "SELECT id FROM pending_applies WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit";
+    expect(parseAndProveViewSqlCore("pending_applies", sql, stateSchemas).key_col).toBe("id");
+  });
```

```diff
--- a/packages/governance/test/ast-purity.test.ts
+++ b/packages/governance/test/ast-purity.test.ts
@@ -26,6 +26,12 @@ describe("ast purity: namespace member bans", () => {
     expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
   });
 
+  test("multi-hop alias (const A = Math; const B = A; B.random()) is flagged", () => {
+    const diags = checkCellAstPurityCore("cells/order.ts", "const A = Math;\nconst B = A;\nconst x = B.random();\nexport default x;\n");
+    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
+  });
+
   test("destructured namespace member (const { random } = Math) is flagged", () => {
```

```diff
--- a/packages/governance/test/verify-stages.test.ts
+++ b/packages/governance/test/verify-stages.test.ts
@@ -1,6 +1,7 @@
 import { describe, expect, test } from "bun:test";
 import type { RegistryJson, VerifyStageName, VerifyStageResult } from "@capcli/protocol";
-import { assembleVerifyReportCore } from "../src/verify.core";
+import { DIAGNOSTIC_CODES } from "@capcli/protocol";
+import { assembleVerifyReportCore, assertViewTenantIsolationCore } from "../src/verify.core";
@@ -57,4 +58,12 @@ describe("verify stage names", () => {
     expect(assembleVerifyReportCore(staged, failing).ok).toBeFalse();
   });
+
+  test("empty DB view isolation does not emit a bogus failure diagnostic", () => {
+    expect(assertViewTenantIsolationCore("empty_v", [], [])).toEqual([]);
+  });
+
+  test("DIAGNOSTIC_CODES lookup matches array values, not object keys", () => {
+    expect(DIAGNOSTIC_CODES.some((c) => c === "E_VERIFY_SCENARIO")).toBeTrue();
+  });
 });
```

Say **"next"** for **Part 4/4 (`@capcli/surface` + `@capcli/cli`)**.




### Part 4/4 — `@capcli/surface` + `@capcli/cli`

*(Delete files: `packages/surface/src/registry-wire.core.ts`, `packages/surface/src/dyffr.core.ts`, `packages/surface/src/sync-token.core.ts`)*

```diff
--- a/packages/surface/src/sync-options.core.ts
+++ b/packages/surface/src/sync-options.core.ts
@@ -1,6 +1,7 @@
 import {
   type JcsObject,
   type JcsValue,
+  TRANSPORT_HEADERS,
   FROZEN_LIMITS,
   TOKEN_CAGE,
   createCapcliError,
   isOutputFormat,
 } from "@capcli/protocol";
 import { isJcsObject } from "@capcli/sdk";
 import type { ViewOptions } from "@dyffr/codec";
-import type { TransportInvocationInput } from "@dyffr/contracts";
+import type { TransportCapabilities, TransportInvocationInput } from "@dyffr/contracts";
 import type { SurfaceSyncDbConfig } from "./dyffr.types";
 
+export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
+
 export function buildSyncDbConfigCore(stateDir: string): SurfaceSyncDbConfig {
@@ -47,7 +48,7 @@ export function assertJcsObjectCore(value: JcsValue | null): JcsObject {
 
 export function hasRequestedOutFileCore(input: TransportInvocationInput): boolean {
   const outArg = input.args["out"];
-  const headerOut = (input.headers ?? {})["out"];
+  const headerOut = (input.headers ?? {})[TRANSPORT_HEADERS.OUT];
   return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
 }
```

```diff
--- a/packages/surface/src/sync-cache.wire.ts
+++ b/packages/surface/src/sync-cache.wire.ts
@@ -1,5 +1,4 @@
 import { type DiagnosticCode, type RegistryViewEntry, type ViewFenceSpec, createCapcliError, stripUndefined } from "@capcli/protocol";
-import { parseSyncTokenAdapter } from "./sync-token.core";
-import { canonicalizeJcs, hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
+import { assertStrictJcs, canonicalizeJcs, hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
 import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec, projectSync } from "@dyffr/codec";
@@ -17,9 +16,8 @@ import {
   ViewSigError,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
-import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag } from "@dyffr/viewsig";
-import { mapViewSigCodeCore } from "./dyffr.core";
-import { toJcsObjectCore } from "./jcs-payload.core";
+import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag, parseToken } from "@dyffr/viewsig";
+import { mapViewSigCodeCore } from "./error-map.core";
@@ -63,7 +61,7 @@ export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
     getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null =>
       parseScopeMetadataCore(resolveScopeMetaPrefixHitCore(raw.findScopeMetaCandidates(scopeOrPrefix), scopeOrPrefix)),
     putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
-      raw.putState(meta.scope, canonicalizeJcs(stripUndefined(meta)), record, canonicalizeJcs(toJcsObjectCore(record.entities)), config.maxBaselinesPerScope),
+      raw.putState(meta.scope, canonicalizeJcs(stripUndefined(meta)), record, canonicalizeJcs(assertStrictJcs(record.entities)), config.maxBaselinesPerScope),
     close: () => raw.close(),
   };
 }
@@ -178,7 +176,7 @@ export async function runSyncReadCycle(input: SyncReadCycleInput, entry: Registr
     fieldsRegistry: registry,
   };
-  const since = input.sinceToken !== undefined ? parseSyncTokenAdapter(input.sinceToken) : null;
+  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
   await checkSinceScope(
@@ -340,5 +338,5 @@ export async function checkEmitIfState(
 }
 
 export function parseSyncToken(rawToken: string): ParsedToken | null {
-  return parseSyncTokenAdapter(rawToken);
+  return parseToken(rawToken);
 }
```

```diff
--- a/packages/surface/src/rpc-codec.core.ts
+++ b/packages/surface/src/rpc-codec.core.ts
@@ -1,4 +1,4 @@
-import { TRANSPORT_HEADERS, type JcsObject, type JcsValue, createCapcliError, stripUndefined } from "@capcli/protocol";
+import { TRANSPORT_HEADERS, type JcsObject, type JcsValue, createCapcliError, optNum, optStr, stripUndefined } from "@capcli/protocol";
 import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type ExitCode,
@@ -11,20 +11,16 @@ import {
   type TransportInvocationResult,
   type TransportOutcome,
 } from "@dyffr/contracts";
-import { assertJcsObjectCore } from "./dyffr.core";
-
-const optStr = (rec: JcsObject, k: string): string | undefined => (typeof rec[k] === "string" ? rec[k] : undefined);
-const optNum = (rec: JcsObject, k: string): number | undefined =>
-  typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : undefined;
+import { assertJcsObjectCore } from "./sync-options.core";
 
 const TRANSPORT_OUTCOMES: ReadonlySet<string> = new Set(Object.keys(OUTCOME_TO_EXIT_CODE));
+const VALID_EXIT_CODES: ReadonlySet<number> = new Set(Object.values(OUTCOME_TO_EXIT_CODE));
 
 function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
   return typeof value === "string" && TRANSPORT_OUTCOMES.has(value);
 }
 
 function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
-  return typeof value === "number" && Object.values(OUTCOME_TO_EXIT_CODE).some((exit) => exit === value);
+  return typeof value === "number" && VALID_EXIT_CODES.has(value);
 }
@@ -94,14 +90,6 @@ export function decodeTransportResultCore(raw: string): {
   };
 }
 
-export function stripUndefinedArgsCore(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
-  const out: Record<string, JcsValue> = {};
-  for (const [key, value] of Object.entries(args)) {
-    if (value !== undefined) out[key] = value;
-  }
-  return out;
-}
-
 export function buildWireTransportEnvelopeCore(
```

```diff
--- a/packages/surface/src/rpc-server.wire.ts
+++ b/packages/surface/src/rpc-server.wire.ts
@@ -12,7 +12,6 @@ import {
   buildWireTransportEnvelopeCore,
   decodeTransportResultCore,
   encodeTransportResultCore,
-  stripUndefinedArgsCore,
 } from "./rpc-codec.core";
@@ -35,10 +34,6 @@ export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): str
   return rpcAddr ?? `${stateDir}/public/capcli.sock`;
 }
 
-export function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
-  return stripUndefinedArgsCore(args);
-}
-
 export function buildWireTransportEnvelope(
```

```diff
--- a/packages/surface/src/rpc-server.adapter.ts
+++ b/packages/surface/src/rpc-server.adapter.ts
@@ -1,10 +1,8 @@
 import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
 import { dirname } from "node:path";
-import { extractErrCode } from "@capcli/protocol";
-import { parseBindAddrCore } from "@capcli/protocol";
+import { CapcliDomainError, FROZEN_LIMITS, concatBytes, createCapcliError, extractErrCode, parseBindAddrCore } from "@capcli/protocol";
 import { readCappedStreamAdapter } from "@capcli/engine";
-import { FROZEN_LIMITS, concatBytes, createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
@@ -80,6 +78,16 @@ const readBoundedBody = async (req: Request, maxBytes: number): Promise<string>
 
 const jsonResp = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/json" } });
 
+const statusForDomainCode = (code: string): number => {
+  if (code === "E_PERMIT_INVALID" || code === "E_PERMIT_REVOKED") return 401;
+  if (code === "E_PERMISSION_DENIED" || code === "E_SCOPE_DENIED" || code === "E_TAINT_REJECTED") return 403;
+  if (code === "E_CAS_DRIFT" || code === "E_STALE_FENCE") return 409;
+  if (code === "E_EGRESS_OVERFLOW") return 413;
+  if (code === "E_IO_RATE_LIMIT" || code === "E_THRASH_COOLDOWN") return 429;
+  if (code === "E_CONTRACT_VIOLATION" || code === "E_NEEDS_INPUT" || code === "E_BANNED_FLAG") return 400;
+  return 500;
+};
+
 export function startRpcHttpServerAdapter(
@@ -101,15 +109,13 @@ export function startRpcHttpServerAdapter(
       const release = gate.tryAcquire();
       if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
-      let done!: () => void;
-      const task = new Promise<void>((res) => {
-        done = res;
-      });
+      const { promise: task, resolve: done } = Promise.withResolvers<void>();
       active.add(task);
       try {
         const body = await readBoundedBody(req, FROZEN_LIMITS.MAX_RPC_BYTES);
         return jsonResp(await onLine(body));
       } catch (err) {
+        if (err instanceof CapcliDomainError) return jsonResp(formatLineError(err.diagnostic.remedy, err.diagnostic.code), statusForDomainCode(err.diagnostic.code));
         if (err instanceof RangeError) return jsonResp(formatLineError(err.message, "E_EGRESS_OVERFLOW"), 413);
         if (err instanceof TypeError) return jsonResp(formatLineError("invalid UTF-8 rpc body"), 400);
         return jsonResp(formatLineError(err instanceof Error ? err.message : String(err)), 500);
@@ -217,41 +223,36 @@ export async function startRpcSocketServerAdapter(
   const stateMap = new WeakMap<object, SocketState>();
   const active = new Set<Promise<void>>();
   const gate = createRpcGate(MAX_CONCURRENT_RPCS);
-  let listener: ReturnType<typeof Bun.listen>;
-  try {
-    listener = Bun.listen({
-      unix: rawPath,
-      socket: {
-        open(sock) {
-          stateMap.set(sock, {
-            chunks: [],
-            bufferedBytes: 0,
-            pendingWrite: EMPTY,
-            chain: Promise.resolve(),
-            inFlight: 0,
-            closed: false,
-            closeAfterDrain: false,
-          });
-        },
-        data(sock, chunk) {
-          const st = stateMap.get(sock);
-          if (st === undefined || st.closed) return;
-          const extracted = extractLines(st, new Uint8Array(chunk));
-          if ("error" in extracted) {
-            failAndClose(sock, st, formatLineError, extracted.error, extracted.code, extracted.code === "E_IO_RATE_LIMIT");
-            return;
-          }
-          enqueueLines(sock, st, extracted.lines, gate, active, onLine, formatLineError);
-        },
-        drain(sock) {
-          const st = stateMap.get(sock);
-          if (st !== undefined) flushPendingWrite(sock, st);
-        },
-        error(sock) {
-          const st = stateMap.get(sock);
-          if (st !== undefined) st.closed = true;
-        },
-        close(sock) {
-          const st = stateMap.get(sock);
-          if (st !== undefined) st.closed = true;
-          stateMap.delete(sock);
-        },
+  const listener = Bun.listen({
+    unix: rawPath,
+    socket: {
+      open(sock) {
+        stateMap.set(sock, {
+          chunks: [],
+          bufferedBytes: 0,
+          pendingWrite: EMPTY,
+          chain: Promise.resolve(),
+          inFlight: 0,
+          closed: false,
+          closeAfterDrain: false,
+        });
+      },
+      data(sock, chunk) {
+        const st = stateMap.get(sock);
+        if (st === undefined || st.closed) return;
+        const extracted = extractLines(st, new Uint8Array(chunk));
+        if ("error" in extracted) {
+          failAndClose(sock, st, formatLineError, extracted.error, extracted.code, extracted.code === "E_IO_RATE_LIMIT");
+          return;
+        }
+        enqueueLines(sock, st, extracted.lines, gate, active, onLine, formatLineError);
+      },
+      drain(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) flushPendingWrite(sock, st);
+      },
+      error(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) st.closed = true;
+      },
+      close(sock) {
+        const st = stateMap.get(sock);
+        if (st !== undefined) st.closed = true;
+        stateMap.delete(sock);
       },
-    });
-  } finally {
-    // unix socket dir is 0o700-created; no umask flip needed
-  }
+    },
+  });
```

```diff
--- a/packages/surface/src/sync-db.adapter.ts
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -1,7 +1,7 @@
 import { Database } from "bun:sqlite";
-import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
+import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
 import { dirname } from "node:path";
-import { createCapcliError } from "@capcli/protocol";
+import { createCapcliError, extractErrCode } from "@capcli/protocol";
 import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";
@@ -39,6 +39,30 @@ const unlinkDbFiles = (dbPath: string): void => {
   }
 };
+const LOCK_STALE_MS = 10_000;
+const withRebuildLock = <T>(dbPath: string, fn: () => T): T => {
+  const lockPath = `${dbPath}.rebuild.lock`;
+  for (let attempt = 0; attempt < 20; attempt += 1) {
+    try {
+      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
+      try {
+        return fn();
+      } finally {
+        closeSync(fd);
+        try {
+          unlinkSync(lockPath);
+        } catch {
+          /* cleared */
+        }
+      }
+    } catch (err) {
+      if (extractErrCode(err instanceof Error ? err : null) !== "EEXIST") throw err;
+      try {
+        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
+      } catch {
+        /* raced */
+      }
+    }
+  }
+  throw createCapcliError("E_TXN_TIMEOUT", `timed out acquiring cache rebuild lock ${lockPath}`, "engine");
+};
@@ -98,7 +122,7 @@ function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Databa
   try {
     db = new Database(dbPath);
   } catch (err) {
-    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
+    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") {
       mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
       db = new Database(dbPath);
     } else {
@@ -112,8 +136,10 @@ function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Databa
     if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
       if (!allowRebuild) throw createCapcliError("E_SCHEMA_DRIFT", `sync cache schema version ${ver} != ${SYNC_SCHEMA_VER}`, "engine");
       db.close();
-      unlinkDbFiles(dbPath);
-      return openCacheDb(dbPath, ddl, false);
+      return withRebuildLock(dbPath, () => {
+        unlinkDbFiles(dbPath);
+        return openCacheDb(dbPath, ddl, false);
+      });
     }
     db.exec(ddl);
     if (ver === 0) db.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
@@ -121,8 +147,10 @@ function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Databa
   } catch (err) {
     db.close();
     if (allowRebuild && isCorruptDbErr(err instanceof Error ? err : null)) {
-      unlinkDbFiles(dbPath);
-      return openCacheDb(dbPath, ddl, false);
+      return withRebuildLock(dbPath, () => {
+        unlinkDbFiles(dbPath);
+        return openCacheDb(dbPath, ddl, false);
+      });
     }
     throw err;
   }
@@ -158,7 +186,7 @@ export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
     return readValidatedHmacKey(hmacKeyPath);
   } catch (err) {
     hmacKeyCache.delete(hmacKeyPath);
-    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
+    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
   }
   mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
@@ -169,7 +197,7 @@ export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
     writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
     return readValidatedHmacKey(hmacKeyPath);
   } catch (err) {
-    if (err instanceof Error && "code" in err && err.code === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
+    if (extractErrCode(err instanceof Error ? err : null) === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
     throw err;
   }
 }
```

```diff
--- a/packages/surface/src/runtime.adapter.ts
+++ b/packages/surface/src/runtime.adapter.ts
@@ -1,5 +1,8 @@
 import { readFileSync } from "node:fs";
+import { newUuidAdapter, nowMsAdapter, stderrLogAdapter } from "@capcli/engine";
 import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { resolveMirrorUriCore } from "./surface-policy.core";
@@ -30,7 +33,7 @@ export function startDispatchIntervalAdapter<T>(
     if (inFlight) return;
     inFlight = true;
-    void tick(Date.now())
+    void tick(nowMsAdapter())
       .catch((err) => {
@@ -45,11 +48,11 @@ export function startDispatchIntervalAdapter<T>(
 }
 
 export function newTraceIdAdapter(): string {
-  return crypto.randomUUID();
+  return newUuidAdapter();
 }
 
 export function nowMsCliAdapter(): number {
-  return Date.now();
+  return nowMsAdapter();
 }
@@ -83,7 +86,15 @@ export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () =
 }
 
 export function writeStderrJsonLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
-  process.stderr.write(`${JSON.stringify({ ts: Date.now(), event, ...fields })}\n`);
+  stderrLogAdapter(event, { ts: nowMsAdapter(), ...fields });
+}
+
+export function resolveWorkspaceMirrorAdapter(workspaceDir: string, explicitMirror?: string): string | undefined {
+  return resolveMirrorUriCore(
+    explicitMirror,
+    readEnvVarAdapter("CAPCLI_MIRROR"),
+    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
+  );
 }
```

```diff
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -6,11 +6,9 @@ import {
   type Principal,
   TOKEN_CAGE,
   createCapcliError,
+  parseRootConfigCore,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
-import { readEnvVarAdapter } from "./runtime.adapter";
@@ -152,18 +150,6 @@ export function assertInspectFlagApplicabilityCore(
 
 export { pickJsonFieldCore } from "./jcs-payload.core";
 
-export function resolveWorkspaceMirrorCore(workspaceDir: string, explicitMirror?: string): string | undefined {
-  return resolveMirrorUriCore(
-    explicitMirror,
-    readEnvVarAdapter("CAPCLI_MIRROR"),
-    readOptionalRootConfigAdapter(workspaceDir),
-  );
-}
-
-function readOptionalRootConfigAdapter(workspaceDir: string): string | null {
-  return readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
-}
-
@@ -208,10 +194,7 @@ export function resolveMirrorUriCore(
 ): string | undefined {
   const fromFlag = explicitMirror !== undefined && explicitMirror.length > 0 ? explicitMirror : undefined;
   const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
-  let fromRoot: string | undefined;
-  if (rootConfigJson !== null) {
-    const parsed = parseJcs(rootConfigJson);
-    if (isJcsObject(parsed) && typeof parsed["mirror"] === "string" && parsed["mirror"].length > 0) fromRoot = parsed["mirror"];
-  }
+  const fromRoot = parseRootConfigCore(rootConfigJson)?.mirror;
   const chosen = fromFlag ?? fromEnv ?? fromRoot;
   return chosen === "none" ? undefined : chosen;
 }
```

```diff
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -3,7 +3,9 @@ import { basename, dirname, join, resolve } from "node:path";
 import { fileURLToPath } from "node:url";
 import {
   decodeBase64Adapter,
+  decodeBase64TextAdapter,
   encodeBase64Adapter,
+  encodeBase64BytesAdapter,
   fileExistsAdapter as engineFileExistsAdapter,
+  parseRegistryJsonCore,
   readFileBytesAdapter as engineReadFileBytesAdapter,
   readConfinedBytesAdapter,
   readOptionalFileTextAdapter,
@@ -21,23 +23,12 @@ import {
   createCapcliError,
   extractErrCode,
 } from "@capcli/protocol";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
 
 const utf8 = new TextDecoder("utf-8", { fatal: true });
 const enc = new TextEncoder();
 const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;
 const BUNDLE_ENTRY_RE = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;
 
-export { decodeBase64Adapter, encodeBase64Adapter };
-
-/** Base64 of raw bytes (engine's encodeBase64Adapter only accepts text). */
-export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
-  return Buffer.from(bytes).toString("base64");
-}
-
-/** Bytes from a base64 text payload (engine's decodeBase64Adapter returns raw bytes). */
-export function decodeBase64TextAdapter(encoded: string): string {
-  return Buffer.from(encoded, "base64").toString("utf8");
-}
+export { decodeBase64Adapter, decodeBase64TextAdapter, encodeBase64Adapter, encodeBase64BytesAdapter };
@@ -174,7 +165,7 @@ export function readExportedBundleDirAdapter(bundleDir: string): StagedBundleArt
         throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected bundle entry: ${d.name}`, "caller");
       }
     }
-    const registry = parseRegistryWireJsonCore(utf8.decode(readConfinedBytesAdapter(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
+    const registry = parseRegistryJsonCore(utf8.decode(readConfinedBytesAdapter(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
```

```diff
--- a/packages/surface/src/daemon-loop.wire.ts
+++ b/packages/surface/src/daemon-loop.wire.ts
@@ -8,14 +8,13 @@ import {
   shipWalChunks,
 } from "@capcli/engine";
 import { FROZEN_LIMITS, type EngineStoreHandle, type MirrorLease, type ResourceSpec } from "@capcli/protocol";
-import { classifyErrorInstanceCore } from "./dyffr.core";
+import { classifyErrorInstanceCore } from "./error-map.core";
 import { startDispatchIntervalAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
 import { loadDaemonRuntime, type MirrorLock, type WebhookEntry } from "./daemon-boot.wire";
 import type { CaughtFailure, DaemonStartOptions } from "./surface.types";
 
-/** Single fatal-shutdown predicate shared by the tick error path and daemon shutdown. */
 export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
   if (failure === undefined || failure.kind !== "capcli") return false;
-  return failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.code === "E_MIRROR_IO" || failure.diagnostic.culprit === "engine";
+  return failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.code === "E_MIRROR_IO";
 }
@@ -39,10 +38,6 @@ export function startDaemonLoop(
   let lastHeartbeat = 0;
   let lastSweep = 0;
   const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
-  const activeMirror = () =>
-    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
-      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
-      : undefined;
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
       const tick = (async () => {
@@ -53,14 +48,9 @@ export function startDaemonLoop(
           rt.bundleSha = reloaded.activeBundleSha;
           rt.resources = reloaded.resources;
         }
-        // Dispatch and IO outbox run OUTSIDE the mirror lock: the 100ms cadence must never
-        // queue behind S3 uploads, checkpoints or 15s HTTP outbox calls.
         const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
-        const disp = await runDispatchTick(activeStore, bundleDir, now, undefined, activeMirror());
-        if (disp.mirror !== undefined) mirrorState.lease = disp.mirror;
-        const ioTick = await runIoOutboxTick(activeStore, rt.resources, activeMirror(), now);
-        if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
-        // Only mirror maintenance (WAL shipping, checkpoint, heartbeat) takes the mirror lock.
+        await runDispatchTick(activeStore, bundleDir, now);
+        await runIoOutboxTick(activeStore, rt.resources, undefined, now);
         const mirrorUri = opts.mirrorUri;
         if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
           await withMirrorLock(async () => {
@@ -76,9 +66,12 @@ export function startDaemonLoop(
             mirrorState.lease = lease;
           });
         }
-        // GC sweeps run outside the mirror lock on their own cadence.
         if (now - lastSweep >= 60_000) {
-          await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
+          const sweepMirror =
+            mirrorUri !== undefined && mirrorState.lease !== undefined
+              ? { config: { uri: mirrorUri }, lease: mirrorState.lease }
+              : undefined;
+          await runLifecycleSweep(activeStore, now, journalArchiveDir, sweepMirror);
           lastSweep = now;
         }
       })();
```

```diff
--- a/packages/surface/src/daemon-boot.wire.ts
+++ b/packages/surface/src/daemon-boot.wire.ts
@@ -4,6 +4,7 @@ import {
   flushMirrorCheckpoint,
   hydrateBundleArtifacts,
   openEngineStore,
+  parseRegistryJsonCore,
   readActiveBundle,
   readInstanceConfig,
   readRuntimeMetaAdapter,
@@ -25,10 +26,9 @@ import {
 } from "@capcli/protocol";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, resolveCanonicalPathAdapter, writeTextFileAdapter } from "./fs.adapter";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
 import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
-import { nowMsCliAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
-import { resolveWorkspaceMirrorCore } from "./surface-policy.core";
+import { nowMsCliAdapter, resolveWorkspaceMirrorAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
 import { isFatalMirrorFailure, startDaemonLoop } from "./daemon-loop.wire";
 import type { CaughtFailure, DaemonHandle, DaemonStartOptions } from "./surface.types";
@@ -57,7 +57,7 @@ export function loadDaemonRuntime(
   const { meta, bundle } = readActiveBundle(store);
   if (meta.active_bundle_sha === null || bundle === null) return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
   hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
-  const registry = parseRegistryWireJsonCore(bundle.registry_json);
+  const registry = parseRegistryJsonCore(bundle.registry_json);
   const webhooks: WebhookEntry[] = [];
@@ -117,7 +117,7 @@ export async function runUpDaemon(
   const bundlesDir = `${opts.stateDir}/public/bundles`;
-  const mirrorUri = resolveWorkspaceMirrorCore(opts.workspaceDir, opts.mirrorUri);
+  const mirrorUri = resolveWorkspaceMirrorAdapter(opts.workspaceDir, opts.mirrorUri);
```

```diff
--- a/packages/surface/src/daemon-control.wire.ts
+++ b/packages/surface/src/daemon-control.wire.ts
@@ -1,14 +1,14 @@
-import { authenticatePermit, authorizeRight, narrowScopeKey, readActiveBundle } from "@capcli/engine";
+import { authenticatePermit, authorizeRight, narrowScopeKey, parseRegistryJsonCore, readActiveBundle } from "@capcli/engine";
 import {
   type EngineStoreHandle,
   type JcsObject,
+  assertBundleSha64,
   createCapcliError,
   stripBearerPrefix,
 } from "@capcli/protocol";
 import { loadStagedBundle } from "@capcli/governance";
 import { decodeBase64Adapter } from "./fs.adapter";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
 import { scheduleAfterReplyAdapter } from "./runtime.adapter";
 import { renderSkillMdCore } from "./skill.core";
@@ -38,16 +38,12 @@ export async function handleDaemonControlVerb(
     const rawSha = payload["bundle_sha"];
-    if (
-      rawSha !== undefined &&
-      rawSha !== null &&
-      (typeof rawSha !== "string" || (rawSha.length > 0 && !/^[a-f0-9]{12,64}$/.test(rawSha)))
-    ) {
+    if (rawSha !== undefined && rawSha !== null && typeof rawSha !== "string") {
       throw createCapcliError("E_CONTRACT_VIOLATION", "invalid bundle_sha", "caller");
     }
-    const bundleSha = typeof rawSha === "string" && rawSha.length > 0 ? rawSha : undefined;
+    const bundleSha = typeof rawSha === "string" && rawSha.length > 0 ? assertBundleSha64(rawSha, "caller") : undefined;
     const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
     const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
     const dts = staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "";
-    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryWireJsonCore(activeBundle.registry_json) : null);
+    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null);
     return { state_modified: false, data: { contracts_dts: dts, skill_md: renderSkillMdCore(reg) } };
```

```diff
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -1,4 +1,4 @@
-import { authorizeRight, readActiveBundle } from "@capcli/engine";
+import { authorizeRight, parseRegistryJsonCore, readActiveBundle } from "@capcli/engine";
 import {
   applyBundleCutover,
@@ -12,6 +12,7 @@ import {
   EXIT_CODES,
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  SHA256_HEX_RE,
   type SourceArchive,
   type StagedBundleArtifact,
   TOKEN_CAGE,
@@ -31,18 +32,29 @@ import {
   readOptionalTextFileAdapter,
   writeTextFileAdapter,
 } from "./fs.adapter";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 import { resolveRequestPermit } from "./auth.wire";
 
+const MAX_CONCURRENT_VERIFY = 2;
+const verifyCounters = new WeakMap<object, number>();
+
+function acquireVerifySlot(store: object): () => void {
+  const cur = verifyCounters.get(store) ?? 0;
+  if (cur >= MAX_CONCURRENT_VERIFY) {
+    throw createCapcliError("E_IO_RATE_LIMIT", "verify concurrency limit reached; retry shortly", "engine");
+  }
+  verifyCounters.set(store, cur + 1);
+  return () => {
+    const now = verifyCounters.get(store) ?? 0;
+    if (now > 0) verifyCounters.set(store, now - 1);
+  };
+}
+
 export function generateSkillMd(): string {
   return renderSkillMdCore();
 }
 
 export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd?: string): readonly string[] {
-  const expected = renderSkillMdCore();
-  const lineCount = expected.trimEnd().split("\n").length;
+  const baseLineCount = renderSkillMdCore().trimEnd().split("\n").length;
+  const expected = renderSkillMdCore(report.registry);
-  if (lineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
+  if (baseLineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
     throw createCapcliError(
       "E_CONTRACT_VIOLATION",
       `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`,
       "engine",
-      lineCount,
+      baseLineCount,
       FROZEN_LIMITS.MAX_SKILL_LINES,
     );
   }
@@ -66,18 +78,24 @@ export async function runVerifyVerb(
   opts: VerbCommandOptions,
   remoteArchive?: SourceArchive,
 ): Promise<VerbResult> {
   const auth = resolveRequestPermit(store, ctx, opts);
   if (!authorizeRight(auth.rights, "verify")) {
     throw createCapcliError("E_PERMISSION_DENIED", "missing right verify");
   }
-  const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
-  const report = await verifySystemArchive(store, archive, {
-    fast: opts.fast,
-    contractsOnly: opts.contractsOnly,
-    inferRights: opts.inferRights,
-    sliceCell: opts.sliceCell,
-    worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
-    bundlesDir: undefined,
-  });
+  const release = acquireVerifySlot(store);
+  let report: VerifyReport;
+  try {
+    const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
+    report = await verifySystemArchive(store, archive, {
+      fast: opts.fast,
+      contractsOnly: opts.contractsOnly,
+      inferRights: opts.inferRights,
+      sliceCell: opts.sliceCell,
+      worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
+      bundlesDir: undefined,
+    });
+  } finally {
+    release();
+  }
@@ -154,7 +172,7 @@ async function resolvePendingApplyVerb(
 
 function resolveApplyTargetBundle(target: string, bundlesDir: string, remoteMode: boolean): StagedBundleArtifact {
-  if (target.length > 0 && !/^[a-f0-9]{12,64}$/.test(target)) {
+  if (target.length > 0 && !SHA256_HEX_RE.test(target)) {
     if (!remoteMode && fileExistsAdapter(`${target}/registry.json`)) return readExportedBundleDirAdapter(target);
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle sha or missing bundle_dir ${target}`);
   }
@@ -181,7 +199,7 @@ export async function runApplyVerb(
   const stagedBundle = resolveApplyTargetBundle(target, bundlesDir, ctx.remoteMode === true);
   const { bundle: activeBundle } = readActiveBundle(store);
-  const prevRegistry = activeBundle !== null ? parseRegistryWireJsonCore(activeBundle.registry_json) : null;
+  const prevRegistry = activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null;
@@ -208,7 +226,7 @@ export async function runApplyVerb(
   if (res.outcome === "applied") {
-    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore());
+    writeTextFileAdapter(`${ctx.workspaceDir}/SKILL.md`, renderSkillMdCore(stagedBundle.registry));
   }
```

```diff
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -34,20 +34,6 @@ type CommandRunOutcome =
   | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
   | { readonly kind: "conflict"; readonly result: TransportInvocationResult };
 
-const MAX_CONCURRENT_VERIFY = 2;
-const verifyCounters = new WeakMap<object, { readonly active: number }>();
-
-function acquireVerifySlot(store: object): () => void {
-  for (;;) {
-    const cur = verifyCounters.get(store) ?? { active: 0 };
-    if (cur.active >= MAX_CONCURRENT_VERIFY) {
-      throw createCapcliError("E_IO_RATE_LIMIT", "verify concurrency limit reached; retry shortly", "engine");
-    }
-    verifyCounters.set(store, { active: cur.active + 1 });
-    return () => {
-      const now = verifyCounters.get(store);
-      if (now !== undefined && now.active > 0) verifyCounters.set(store, { active: now.active - 1 });
-    };
-  }
-}
@@ -228,19 +214,14 @@ async function runDispatchedVerb(
   if (cmdSpec.verb === "verify") {
-    const release = acquireVerifySlot(deps.store);
     const sliceCell =
       parsed.options.sliceCell ??
       (parsed.positional[0] !== undefined && parsed.positional[0].length > 0 ? parsed.positional[0] : undefined);
-    try {
-      return {
-        kind: "ok",
-        result: await runVerifyVerb(deps.store, ctx, { ...parsed.options, sliceCell }, remoteArchive),
-        opts: parsed.options,
-        effectiveTty,
-      };
-    } finally {
-      release();
-    }
+    return {
+      kind: "ok",
+      result: await runVerifyVerb(deps.store, ctx, { ...parsed.options, sliceCell }, remoteArchive),
+      opts: parsed.options,
+      effectiveTty,
+    };
   }
```

```diff
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -1,4 +1,4 @@
-import { readActiveBundle, readActiveState, sha256HexAdapter } from "@capcli/engine";
+import { parseRegistryJsonCore, readActiveBundle, readActiveState, sha256HexAdapter } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type CapcliTransportVerb,
@@ -7,13 +7,13 @@ import {
   type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
+  createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
 import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
 import { CAPS_VIEW_ENTRY, toCapsSyncEntitiesCore } from "./caps-sync.core";
 import { buildSyncViewOptionsCore, enforceHeadlessBudgetCore, hasRequestedOutFileCore } from "./sync-options.core";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
+import { readPayloadFileSafeAdapter } from "./fs.adapter";
 import { extractFenceTargetKeyCore } from "./fence-key.core";
 import { assertJcsObjectCore } from "./sync-options.core";
 import { toJcsObjectCore } from "./jcs-payload.core";
@@ -22,12 +22,34 @@ import { buildCapsSnapshot } from "./registry-projection.wire";
 import type { VerbCommandOptions, VerbResult } from "./surface.types";
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
 import { buildSyncCryptoProvider, checkEmitIfState, parseSyncToken, runSyncReadCycle } from "./sync-cache.wire";
-import { resolveEmitFencePayload } from "./actions.wire";
 import { executeWorkspaceView } from "./views.wire";
 
 function readActiveWireRegistry(store: EngineStoreHandle): RegistryJson | null {
   const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryWireJsonCore(bundle.registry_json) : null;
+  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
+}
+
+function resolveEmitFencePayload(
+  rawPayload: JcsObject[string] | undefined,
+  fixtureName: JcsObject[string] | undefined,
+  target: string,
+  workspaceDir: string,
+  registry: RegistryJson | null,
+  remoteMode: boolean,
+): JcsObject {
+  if (typeof rawPayload === "string" && rawPayload.length > 0) {
+    if (remoteMode && rawPayload.startsWith("@")) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
+    }
+    const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
+    return assertJcsObjectCore(parseJcs(text));
+  }
+  if (isJcsObject(rawPayload)) return rawPayload;
+  if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
+    const parsedTarget = parseSignalTarget(target);
+    if (parsedTarget.kind !== "cell") return {};
+    const hit = registry.cells[parsedTarget.cellId]?.fixtures.find((f) => f.name === fixtureName);
+    if (hit === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${parsedTarget.cellId}`);
+    return isJcsObject(hit.payload) ? hit.payload : {};
+  }
+  return {};
 }
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -4,19 +4,18 @@ import {
   cellWorkerPath,
   hydrateBundleArtifacts,
   narrowScopeKey,
+  parseRegistryJsonCore,
   readActiveBundle,
   replayDlqSignal,
   simulateTurn,
   upcastFixtureInput,
 } from "@capcli/engine";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
 import {
   type AuthenticatedPermit,
   CapcliDomainError,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
-  type JcsObject,
   type JcsValue,
   type RegistryCellEntry,
   type RegistryFixtureEntry,
@@ -34,12 +33,11 @@ import { resolveRequestPermit } from "./auth.wire";
 import { assertResolvedPayloadCore } from "./archive.core";
 import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
 import { admitAndMaybeWait } from "./emit-admit.wire";
-import { fileExistsAdapter, readPayloadFileSafeAdapter } from "./fs.adapter";
+import { fileExistsAdapter } from "./fs.adapter";
 import { projectDryRunMatch } from "./inspect-projection.core";
 import { toJcsObjectCore } from "./jcs-payload.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { assertJcsObjectCore } from "./sync-options.core";
@@ -122,29 +120,6 @@ function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundl
   return bundleDir;
 }
 
-export function resolveEmitFencePayload( ... ) { ... }
-
@@ -234,7 +209,7 @@ export async function runEmitVerb(
   const { bundle: activeBundle } = readActiveBundle(store);
   if (activeBundle === null) throw createNoActiveBundleError("emit");
-  const registry = parseRegistryWireJsonCore(activeBundle.registry_json);
+  const registry = parseRegistryJsonCore(activeBundle.registry_json);
```

```diff
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -6,10 +6,9 @@ import {
   type TransportInvocationResult,
   encodeUtf8,
 } from "@dyffr/contracts";
-import { TRANSPORT_CAPABILITIES } from "./dyffr.core";
 import { executeTransportCommand } from "./dyffr-dispatch.wire";
 import { buildTransportOkResultCore, classifyErrorInstanceCore, mapTransportFailureCore } from "./error-map.core";
-import { buildSyncDbConfigCore } from "./sync-options.core";
+import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore } from "./sync-options.core";
 import { decodeBase64Adapter } from "./fs.adapter";
@@ -106,12 +105,14 @@ function renderTransportOutput(
   if (input.sync.format === "json") {
     assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
   } else if (!effectiveTty && !opts.quiet) {
     if (picked.verb === "status" && (opts.caps || opts.attention) && (picked.syncFrame !== undefined || picked.presentation !== undefined)) {
       assertTokenCageCore("caps", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
+    } else if (picked.verb === "status" && !opts.drift) {
+      assertTokenCageCore("status", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
     } else if (
```

```diff
--- a/packages/surface/src/views.wire.ts
+++ b/packages/surface/src/views.wire.ts
@@ -17,7 +17,6 @@ import {
 import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
 import { registerShutdownHookAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
-import { assertTokenCageCore } from "./surface-policy.core";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
@@ -118,7 +117,6 @@ export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContex
   const buildResult = (): VerbResult => {
     const view = buildView();
-    assertTokenCageCore("status", encodeUtf8(JSON.stringify(view)).byteLength);
     return { verb: "status", stateModified: false, data: view, nextCommand };
   };
```
*(Also remove the unused `encodeUtf8` import from `views.wire.ts`.)*

```diff
--- a/packages/surface/src/permit-data.wire.ts
+++ b/packages/surface/src/permit-data.wire.ts
@@ -9,11 +9,11 @@ import {
   listPermits,
   narrowScopeKey,
+  parseRegistryJsonCore,
   readActiveBundle,
   reconcileAmbiguousIo,
   reloadVaultCacheAdapter,
   repairQuarantinedCell,
-  resolveVaultSecrets,
   restoreFromSnapshot,
   revokePermit,
   setVaultSecret,
@@ -39,18 +39,17 @@ import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
 import { toJcsObjectCore } from "./jcs-payload.core";
 import { encodeBase64BytesAdapter, fileExistsAdapter, readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
 import { projectInspectPermit } from "./inspect-projection.core";
-import { nowMsCliAdapter, readPipedStdinSyncAdapter } from "./runtime.adapter";
-import { resolveWorkspaceMirrorCore as resolveWorkspaceMirror } from "./surface-policy.core";
+import { readPipedStdinSyncAdapter, resolveWorkspaceMirrorAdapter } from "./runtime.adapter";
 import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
-import { resolveRequestPermit } from "./auth.wire";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
+import { authorizePermitInspect, resolveRequestPermit } from "./auth.wire";
 
 const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;
 
 function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
   const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryWireJsonCore(bundle.registry_json) : null;
+  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
 }
@@ -65,10 +64,7 @@ function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
 }
 
 function runPermitInspectVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, target: string): VerbResult {
-  const found = inspectPermit(store, target);
-  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
-  if (target !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key)
-    throw createCapcliError("E_SCOPE_DENIED", `permit ${target} outside scope`);
+  const found = authorizePermitInspect(store, auth, target);
   return {
     verb: "permit",
     stateModified: false,
@@ -95,7 +91,6 @@ function runPermitSecretReloadVerb(store: EngineStoreHandle, auth: Authenticated
   const registry = readActiveRegistryWireJson(store);
   const refs: readonly VaultRef[] =
     target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
-  resolveVaultSecrets(refs, ctx.stateDir);
   const reloaded = reloadVaultCacheAdapter(refs, ctx.stateDir);
   return { verb: "permit", stateModified: false, data: { reloaded_count: reloaded }, nextCommand: "capcli status" };
 }
@@ -188,7 +183,7 @@ function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit,
   const granted =
     auth.scope_key === "*"
       ? grantPermit(store, grantSpec)
-      : grantPermitFromGrantor(store, auth.id, grantSpec, nowMsCliAdapter());
+      : grantPermitFromGrantor(store, auth.id, grantSpec);
@@ -249,7 +244,7 @@ async function runDataRestoreVerb(
   const snapPath =
     !fileExistsAdapter(target) && !target.includes("/") && !target.endsWith(".db")
       ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
       : target;
-  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
+  const mirrorUri = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
```

*(Also remove unused `inspectPermit` import from `permit-data.wire.ts`.)*

```diff
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -2,6 +2,7 @@ import {
   authorizeRight,
   inspectPermit,
   narrowScopeKey,
+  parseRegistryJsonCore,
   readActiveBundle,
   readCellSummariesAdapter,
   readCellSummaryByTypeAdapter,
@@ -25,8 +26,8 @@ import { projectCaps, projectDrift, summarizeCoverage } from "./caps-projection.
 import { toJcsObjectCore } from "./jcs-payload.core";
 import { toTurnSyncEntitiesCore } from "./caps-sync.core";
+import { authorizePermitInspect } from "./auth.wire";
 import { readLatestBundleDirAdapter } from "./fs.adapter";
-import { parseRegistryWireJsonCore } from "./registry-wire.core";
@@ -47,7 +48,7 @@ function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
 
 function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
   const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryWireJsonCore(bundle.registry_json) : null;
+  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
 }
@@ -211,14 +212,7 @@ function inspectPermitTarget(
   scopeKey: string,
   opts: VerbCommandOptions,
 ): InspectProjectionDispatch {
-  if (permitId !== auth.id && auth.principal !== "human") {
-    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} inspection requires human principal`);
-  }
-  const found = inspectPermit(store, permitId);
-  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${permitId} not found`);
-  if (permitId !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) {
-    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} outside scope`);
-  }
+  const found = authorizePermitInspect(store, auth, permitId);
```

```diff
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -1,10 +1,6 @@
 import type { JournalRow } from "@capcli/engine";
-import { CapcliDomainError, type ObservedTransition } from "@capcli/protocol";
-
-const FENCE_DRIFT_REMEDY: Readonly<Record<"E_STALE_FENCE", DerivedRemedy>> = {
-  E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
-};
 import {
+  CapcliDomainError,
   type DefaultViewId,
   type LiveCellSummary,
+  type ObservedTransition,
   type PermitSummary,
@@ -29,6 +25,10 @@ import type {
   InspectTargetResolution,
   InspectTurnResult,
 } from "./projection.types";
+
+const FENCE_DRIFT_REMEDY: Readonly<Record<"E_STALE_FENCE", DerivedRemedy>> = {
+  E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
+};
```

```diff
--- a/packages/surface/src/index.ts
+++ b/packages/surface/src/index.ts
@@ -43,7 +43,6 @@ export {
   normalizeTurnsLimitCore,
   parseWithinDurationMsCore,
   resolveEffectiveTtyCore,
   resolveMirrorUriCore,
   resolveSessionIdCore,
-  resolveWorkspaceMirrorCore,
 } from "./surface-policy.core";
@@ -80,6 +79,7 @@ export {
   readEnvVarAdapter,
   readHostUidAdapter,
   registerShutdownHookAdapter,
+  resolveWorkspaceMirrorAdapter,
 } from "./runtime.adapter";
@@ -91,7 +91,6 @@ export {
   startDaemonRpcHttpListener,
   startDaemonRpcListener,
-  stripUndefinedArgs,
 } from "./rpc-server.wire";
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,19 +1,11 @@
-import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
+import { existsSync, realpathSync, rmSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
+import { writeFileAtomicAdapter } from "@capcli/engine";
 import type { ExitCode } from "@capcli/protocol";
 import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
 import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
 import { type McpHttpOptions, type McpHttpServerHandle, type ServeMcpOptions, serveMcp, serveMcpHttp } from "@dyffr/mcp";
 
 export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
-  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
-  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
-  try {
-    writeFileSync(tmp, bytes, { mode: fileMode });
-    renameSync(tmp, filePath);
-  } catch (err) {
-    rmSync(tmp, { force: true });
-    throw err;
-  }
+  writeFileAtomicAdapter(filePath, bytes, { mode: fileMode, dirMode });
 }
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -6,11 +6,11 @@ import {
   TRANSPORT_HEADERS,
   VIEW_SYNC_FLAGS,
   coerceCliFlagValue,
   createCapcliError,
   findCliFlagSpec,
   isOutputFormat,
+  parseBindAddrCore,
   resolveCommandSpec,
 } from "@capcli/protocol";
@@ -40,17 +40,12 @@ export function rejectBannedFlagsCore(argv: readonly string[]): void {
 }
 
 export function parseMcpHttpAddrCore(rawAddr: string): McpHttpOptions {
-  let url: URL;
   try {
-    url = new URL(rawAddr.includes("://") ? rawAddr : rawAddr.startsWith(":") ? `http://127.0.0.1${rawAddr}` : `http://${rawAddr}`);
+    const parsed = parseBindAddrCore(rawAddr);
+    return { hostname: parsed.hostname, port: parsed.port, ...(parsed.path !== "/" ? { path: parsed.path } : {}) };
   } catch {
     throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr ${rawAddr}`);
   }
-  if (url.protocol !== "http:") throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported --mcp-addr protocol ${url.protocol}`);
-  const port = Number(url.port);
-  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr port in ${rawAddr}`);
-  }
-  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
-  return { hostname, port, ...(url.pathname !== "/" ? { path: url.pathname } : {}) };
 }
@@ -69,19 +64,6 @@ function readFlagValue(
 }
 
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
-  // Bare `--help`/`-h`/no-verb invocations never reach here (runCliMain handles
-  // help before parsing and emits protocol buildHelpText), but keep a benign
-  // shell instead of a fabricated {help:true} stub frame.
-  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
-    return {
-      passthroughArgv: ["status", "--help"],
-      permitToken: undefined,
-      headers: {},
-      verb: "status",
-      positional: [],
-      wireArgs: {},
-    };
-  }
   const cmdSpec = resolveCommandSpec(argv[0]);
@@ -137,33 +119,16 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findCliFlagSpec(verb, name);
   if (spec === undefined) {
-    // Verb gating for --if-state and the other view/sync flags lives in surface
-    // assertSyncFlagsAllowedCore (transport dispatch) and the DYFFR_FLAG_SPECS
-    // coercion path — no duplicated partial checks here. Budget/limit numeric
-    // rules are enforced by protocol coercion + enforceHeadlessBudgetCore.
-    if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
-      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
-    }
-    const explicitFmt = name === "--format" ? (isOutputFormat(val) ? val : undefined) : undefined;
-    if (name === "--format" && explicitFmt === undefined) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --format value ${val}`);
-    }
-    const nextHeaders = name === "--format" ? { ...acc.headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" } : acc.headers;
-    return {
-      ...acc,
-      passthrough: [...acc.passthrough, token.includes("=") || val.length === 0 ? token : `${name}=${val}`],
-      format: explicitFmt ?? acc.format,
-      headers: nextHeaders,
-    };
+    if (VIEW_SYNC_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
+    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
   }
   const wireVal = coerceCliFlagValue(spec, val) ?? val;
   const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
   const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
-  // --format rides the DYFFR_FLAG_SPECS spec path; keep the shell-level format
-  // view in sync so channel renderers see the explicit output format.
   const nextFormat = spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format;
-  const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
+  const nextHeaders =
+    spec.cliFlag === "--format"
+      ? { ...acc.headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" }
+      : spec.headerKey !== undefined
+        ? { ...acc.headers, [spec.headerKey]: val }
+        : acc.headers;
   const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
```

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -5,6 +5,8 @@ import {
   type JcsObject,
   type JcsValue,
   TRANSPORT_HEADERS,
+  stripUndefined,
+  parseRootConfigCore,
   createCapcliError,
   stripBearerPrefix,
 } from "@capcli/protocol";
@@ -18,6 +20,7 @@ import {
   decodeTransportResult,
   encodeBase64,
   encodeTransportArchive,
+  hasRequestedOutFileCore,
   readEnvMapAdapter,
   readEnvVarAdapter,
   readFileBytesAdapter,
@@ -27,7 +30,6 @@ import {
   resolveBlobRefsAsync,
   resolveClientPayloadInput,
   resolveSessionIdCore,
-  stripUndefinedArgs,
 } from "@capcli/surface";
@@ -37,17 +39,10 @@ import { stringWidthAdapter, writeAtomicBytesAdapter } from "./stdio.adapter";
 function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
   if (workspaceDir === undefined) return undefined;
-  const rootRaw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
-  let rootObj: JcsValue | null = null;
-  try {
-    rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
-  } catch {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `corrupt ${workspaceDir}/.capcli-root`, "caller");
-  }
-  if (!isJcsObject(rootObj)) return undefined;
-  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
-  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
-  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
+  const cfg = parseRootConfigCore(readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`));
+  if (cfg === null) return undefined;
+  if (envName !== undefined && cfg.profiles?.[envName] !== undefined) return cfg.profiles[envName];
+  return cfg.endpoint;
 }
@@ -117,8 +112,9 @@ const isDryRunInput = (input: TransportInvocationInput): boolean =>
   input.args["dry_run"] === true || input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "1";
 
 function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
-  const outFile = input.headers?.[TRANSPORT_HEADERS.OUT] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
-  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
+  if (!hasRequestedOutFileCore(input)) return;
+  const outFile = typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
+  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
 }
@@ -183,7 +179,7 @@ async function resolveTransportArgs(
   workspaceDir: string,
   input: TransportInvocationInput,
 ): Promise<Record<string, JcsValue>> {
-  const next = stripUndefinedArgs(input.args);
+  const next: Record<string, JcsValue> = { ...stripUndefined(input.args) };
```

```diff
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -15,7 +15,7 @@ import {
   registerShutdownHookAdapter,
   resolveDaemonBindSocket,
-  resolveWorkspaceMirrorCore,
+  resolveWorkspaceMirrorAdapter,
   runUpDaemon,
 } from "@capcli/surface";
@@ -25,7 +25,7 @@ import { stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
 export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions, format?: OutputFormat): Promise<VerbResult> {
   const store = openEngineStore(ctx.storePath);
-  const mirrorUri = resolveWorkspaceMirrorCore(ctx.workspaceDir, opts.mirror);
+  const mirrorUri = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
@@ -94,7 +94,7 @@ async function routeRemoteLifecycleVerb(
   if (parsed.verb === "down") {
     if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
-    const mirror = resolveWorkspaceMirrorCore(ctx.workspaceDir, opts.mirror);
+    const mirror = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -106,8 +106,10 @@ async function dispatchCliCommand(
   const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
   const endpoint = await resolveActiveEndpoint(ctx, envName);
   const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
+  const localSock = `${ctx.stateDir}/public/capcli.sock`;
+  const isRemoteEndpoint = endpoint !== undefined && endpoint !== localSock;
   if (shell.verb === "down") {
-    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: localPermit }, effectiveTty, effectiveHeaders);
+    return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: isRemoteEndpoint ? remotePermit : localPermit }, effectiveTty, effectiveHeaders);
   }
   if (shell.verb === "mcp" && endpoint !== undefined) {
-    return runMcpVerb(ctx, endpoint, remotePermit, mcpAddr);
+    return runMcpVerb(ctx, endpoint, isRemoteEndpoint ? remotePermit : localPermit, mcpAddr);
   }
@@ -137,7 +139,8 @@ const wantsHelp = (argv: readonly string[]): boolean => {
   if (argv.length === 0) return true;
+  if (argv[0] === "help") return true;
   const end = argv.indexOf("--");
   const scanned = end === -1 ? argv : argv.slice(0, end);
-  return scanned.some((t) => t === "--help" || t === "-h" || t === "help");
+  return scanned.some((t) => t === "--help" || t === "-h");
 };
@@ -216,12 +219,14 @@ async function runMcpVerb(
   permitToken: string | undefined,
   mcpAddr?: string,
 ): Promise<ExitCode> {
-  // One serve path for local and remote: only the TransportApp source differs.
-  const app =
-    endpoint !== undefined
-      ? createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir)
-      : await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => local);
-  await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
+  const serve = (app: TransportApp): Promise<unknown> =>
+    mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" });
+  if (endpoint !== undefined) {
+    await serve(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir));
+  } else {
+    // Keep store and syncDbHandle open for the entire lifetime of the MCP server.
+    await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => {
+      await serve(local);
+    });
+  }
   return EXIT_CODES.OK;
 }
```
*(In `runMcpVerb`, type `serve` return cleanly as `Promise<void>` by awaiting `runCapcliMcpServer(app, { transport: "stdio" }).then(() => undefined)` — zero `unknown`!)*

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,3 +1,4 @@
+import { relative } from "node:path";
 import {
   authenticatePermit,
   grantPermit,
@@ -7,11 +8,12 @@ import {
   openEngineStore,
   readActiveRegistry,
+  readConfinedBytesAdapter,
   readJournalByCorrScopedAdapter,
   redactSecrets,
   synthesizePii,
 } from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
-import { type JcsValue, type SchemaNode, STARTER_CONTRACTS_DTS, createCapcliError, parseTargetPrefix } from "@capcli/protocol";
+import { FROZEN_LIMITS, type JcsValue, type SchemaNode, STARTER_CONTRACTS_DTS, createCapcliError, parseSignalTarget } from "@capcli/protocol";
 import { isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type SurfaceContext,
@@ -23,8 +25,7 @@ import {
   materializeEmbeddedSdkAdapter,
   materializeWorktreeSdk,
   newTraceIdAdapter,
-  readOptionalTextFileAdapter,
-  resolveWorkspaceMirrorCore,
+  resolveWorkspaceMirrorAdapter,
   writeTextFileAdapter,
 } from "@capcli/surface";
@@ -47,12 +48,9 @@ async function runInitResourceVerb(
   if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
   }
-  // NOTE(agent4): this local read must go through engine readConfinedBytesAdapter
-  // (O_NOFOLLOW + workspace confinement) once agent2 exports it from @capcli/engine.
-  // It is intentionally NOT vendored here; readOptionalTextFileAdapter is the
-  // current temporary path and still enforces the workspace containment check above.
-  const rawLocal = options.fetchRemote ? null : readOptionalTextFileAdapter(openapi);
+  const rawLocal = options.fetchRemote
+    ? null
+    : new TextDecoder("utf-8", { fatal: true }).decode(readConfinedBytesAdapter(workspaceDir, relative(workspaceDir, openapi), FROZEN_LIMITS.MAX_RPC_BYTES));
   const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
@@ -63,7 +61,7 @@ async function runInitResourceVerb(
 }
 
 function resolveCellMessageSchema(registry: NonNullable<ReturnType<typeof readActiveRegistry>>, target: string): SchemaNode {
-  const parsed = parseTargetPrefix(target);
+  const parsed = parseSignalTarget(target);
   if (parsed.kind !== "cell" || parsed.msgName.length === 0) {
     throw createCapcliError("E_SCHEMA_DRIFT", `target ${target} does not resolve to a cell message; refusing to scaffold unsanitized`);
   }
@@ -127,7 +125,7 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
   const env = options.env ?? "dev";
   const instanceId = newTraceIdAdapter();
-  const mirrorUri = resolveWorkspaceMirrorCore(workspaceDir, options.mirror);
+  const mirrorUri = resolveWorkspaceMirrorAdapter(workspaceDir, options.mirror);
@@ -152,6 +150,7 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
     track(`${stateDir}/private/keys/root.key`);
     track(`${stateDir}/private/keys/agent.key`);
+    track(`${stateDir}/public/contracts.d.ts`);
```

```diff
--- a/packages/surface/test/surface-core.test.ts
+++ b/packages/surface/test/surface-core.test.ts
@@ -1,13 +1,17 @@
 import { describe, expect, test } from "bun:test";
-import { createCapcliError } from "@capcli/protocol";
+import { mkdtempSync, rmSync } from "node:fs";
+import { tmpdir } from "node:os";
+import { join } from "node:path";
+import { TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
 import {
   classifyErrorInstanceCore,
   mapTransportFailureCore,
   mapViewSigCodeCore,
 } from "../src/error-map.core.js";
 import { pickJsonFieldCore } from "../src/jcs-payload.core.js";
 import { renderSkillMdCore, checkSkillDriftCore } from "../src/skill.core.js";
-import { decodeTransportInputCore, enforceHeadlessBudgetCore, resolveStateDirCore } from "../src/sync-options.core.js";
+import { buildSyncDbConfigCore, decodeTransportInputCore, enforceHeadlessBudgetCore, hasRequestedOutFileCore, resolveStateDirCore } from "../src/sync-options.core.js";
+import { openSyncCacheDb } from "../src/sync-cache.wire.js";
+import { isFatalMirrorFailure } from "../src/daemon-loop.wire.js";
 import { CLI_FLAG_SPECS, DYFFR_FLAG_SPECS, EXIT_CODES } from "@capcli/protocol";
@@ -100,4 +104,28 @@ describe("skill.md and CLI flags stay aligned", () => {
     const md = renderSkillMdCore(null);
     expect(checkSkillDriftCore(md, md)).toEqual([]);
     expect(checkSkillDriftCore("stale content", md).length).toBeGreaterThan(0);
   });
+
+  test("sync cache putState/getBaseline round-trips entity array intact", () => {
+    const dir = mkdtempSync(join(tmpdir(), "capcli-sync-rt-"));
+    const db = openSyncCacheDb(buildSyncDbConfigCore(dir));
+    try {
+      db.putState(
+        { scope: "sc1", command: "inbox", canonical_filters: {}, authz_identity: "human:*", schema_hash: "h1" },
+        { scope: "sc1", stateDigest: "st1", cas: "1", entities: [{ id: "row1" }], readEpoch: 1, bundleSha: "b1" },
+      );
+      expect(db.getBaseline("sc1", "st1")?.entities).toEqual([{ id: "row1" }]);
+    } finally {
+      db.close();
+      rmSync(dir, { recursive: true, force: true });
+    }
+  });
+
+  test("hasRequestedOutFileCore honors TRANSPORT_HEADERS.OUT", () => {
+    expect(hasRequestedOutFileCore({ command: "query", args: {}, headers: { [TRANSPORT_HEADERS.OUT]: "out.json" }, traceId: "t", sync: {} })).toBe(true);
+    expect(hasRequestedOutFileCore({ command: "query", args: {}, headers: {}, traceId: "t", sync: {} })).toBe(false);
+  });
+
+  test("isFatalMirrorFailure ignores transient engine timeouts", () => {
+    const timeoutErr = createCapcliError("E_TXN_TIMEOUT", "busy", "engine");
+    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: timeoutErr.diagnostic, exitCode: timeoutErr.exitCode })).toBe(false);
+    const fencedErr = createCapcliError("E_MIRROR_FENCED", "fenced", "engine");
+    expect(isFatalMirrorFailure({ kind: "capcli", diagnostic: fencedErr.diagnostic, exitCode: fencedErr.exitCode })).toBe(true);
+  });
 });
```

```diff
--- a/packages/cli/test/cli-surface.test.ts
+++ b/packages/cli/test/cli-surface.test.ts
@@ -1,5 +1,6 @@
 import { describe, expect, test } from "bun:test";
-import { SYSTEM_MANIFEST_VERSION, buildHelpText, isOutputFormat } from "@capcli/protocol";
+import { SYSTEM_MANIFEST_VERSION, TRANSPORT_HEADERS, buildHelpText, isOutputFormat, isPlainObject, reqPlainObj, reqStr, reqStrArr } from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
 import {
   extractCapcliShellArgsCore,
@@ -22,13 +23,19 @@ const noWidth = (): number => 1;
 describe("scaffold emits the flattened worktree layout", () => {
   test("tsconfig paths point at flattened sdk/protocol/contracts files", () => {
-    const parsed = JSON.parse(renderWorktreeTsconfigCore()) as { compilerOptions: { paths: Record<string, readonly string[]> } };
-    expect(parsed.compilerOptions.paths["@capcli/sdk"]).toEqual(["./.capcli/worktree/sdk/index.d.ts"]);
-    expect(parsed.compilerOptions.paths["@capcli/protocol"]).toEqual(["./.capcli/worktree/protocol/index.d.ts"]);
-    expect(parsed.compilerOptions.paths["@capcli/contracts"]).toEqual(["./.capcli/worktree/contracts.d.ts"]);
-    expect(JSON.stringify(parsed.compilerOptions.paths)).not.toContain("sdk/sdk");
+    const root = parseJcs(renderWorktreeTsconfigCore());
+    if (!isPlainObject(root)) throw new Error("expected tsconfig object");
+    const paths = reqPlainObj(reqPlainObj(root, "compilerOptions"), "paths");
+    expect(reqStrArr(paths, "@capcli/sdk")).toEqual(["./.capcli/worktree/sdk/index.d.ts"]);
+    expect(reqStrArr(paths, "@capcli/protocol")).toEqual(["./.capcli/worktree/protocol/index.d.ts"]);
+    expect(reqStrArr(paths, "@capcli/contracts")).toEqual(["./.capcli/worktree/contracts.d.ts"]);
+    expect(JSON.stringify(paths)).not.toContain("sdk/sdk");
   });
   test("workspace manifest stamps SYSTEM_MANIFEST_VERSION", () => {
-    const manifest = JSON.parse(renderWorkspaceManifestCore()) as { capcli_version: string };
-    expect(manifest.capcli_version).toBe(SYSTEM_MANIFEST_VERSION);
-    expect(manifest.capcli_version).toBe("1");
+    const manifest = parseJcs(renderWorkspaceManifestCore());
+    if (!isPlainObject(manifest)) throw new Error("expected manifest object");
+    expect(reqStr(manifest, "capcli_version")).toBe(SYSTEM_MANIFEST_VERSION);
+    expect(reqStr(manifest, "capcli_version")).toBe("1");
   });
@@ -112,7 +119,6 @@ describe("shell flag parsing and banned flags", () => {
   test("bare help shell no longer fabricates a {help:true} stub", () => {
-    const shell = extractCapcliShellArgsCore(["--help"]);
-    expect(shell.wireArgs["help"]).toBeUndefined();
-    expect(shell.verb).toBe("status");
+    expect(() => extractCapcliShellArgsCore(["--help"])).toThrow();
+    const fmtShell = extractCapcliShellArgsCore(["status", "--format", "json"]);
+    expect(fmtShell.headers[TRANSPORT_HEADERS.EXPLICIT_FORMAT]).toBe("1");
+    expect(fmtShell.wireArgs["format"]).toBe("json");
   });
 });
```

Apply `1/4 → 2/4 → 3/4 → 4/4`, delete the 4 dead files (`governance/src/registry-json.core.ts`, `surface/src/registry-wire.core.ts`, `surface/src/dyffr.core.ts`, `surface/src/sync-token.core.ts`), then run `tsc --noEmit` + `bun test` in all 7 packages. Done.
