### Part 1/6 tail — `@capcli/protocol`

```diff
--- /dev/null
+++ b/packages/protocol/src/protocol-core.wire.ts (tail from line 60)
@@ -60,0 +60,55 @@
+export const ON_MAX_ATTEMPTS_MODES: typeof enumsCore.ON_MAX_ATTEMPTS_MODES = enumsCore.ON_MAX_ATTEMPTS_MODES;
+export const OUTPUT_FORMATS: typeof enumsCore.OUTPUT_FORMATS = enumsCore.OUTPUT_FORMATS;
+export const PENDING_APPLY_STATUSES: typeof enumsCore.PENDING_APPLY_STATUSES = enumsCore.PENDING_APPLY_STATUSES;
+export const PRINCIPALS: typeof enumsCore.PRINCIPALS = enumsCore.PRINCIPALS;
+export const RUNTIME_ENVS: typeof enumsCore.RUNTIME_ENVS = enumsCore.RUNTIME_ENVS;
+export const SIM_MODES: typeof enumsCore.SIM_MODES = enumsCore.SIM_MODES;
+export const SIGNAL_STATUSES: typeof enumsCore.SIGNAL_STATUSES = enumsCore.SIGNAL_STATUSES;
+export const TAINT_VALUES: typeof enumsCore.TAINT_VALUES = enumsCore.TAINT_VALUES;
+export const TOPOLOGY_MODES: typeof enumsCore.TOPOLOGY_MODES = enumsCore.TOPOLOGY_MODES;
+export const TRANSPORT_HEADERS: typeof enumsCore.TRANSPORT_HEADERS = enumsCore.TRANSPORT_HEADERS;
+export const WEBHOOK_SCHEMES: typeof enumsCore.WEBHOOK_SCHEMES = enumsCore.WEBHOOK_SCHEMES;
+
+export const optEnum: typeof decodeCore.optEnum = decodeCore.optEnum;
+export const optNum: typeof decodeCore.optNum = decodeCore.optNum;
+export const optPlainObj: typeof decodeCore.optPlainObj = decodeCore.optPlainObj;
+export const optStr: typeof decodeCore.optStr = decodeCore.optStr;
+export const reqBool: typeof decodeCore.reqBool = decodeCore.reqBool;
+export const reqEnum: typeof decodeCore.reqEnum = decodeCore.reqEnum;
+export const reqNonEmptyStr: typeof decodeCore.reqNonEmptyStr = decodeCore.reqNonEmptyStr;
+export const reqNonNegInt: typeof decodeCore.reqNonNegInt = decodeCore.reqNonNegInt;
+export const reqNum: typeof decodeCore.reqNum = decodeCore.reqNum;
+export const reqPlainObj: typeof decodeCore.reqPlainObj = decodeCore.reqPlainObj;
+export const reqPosInt: typeof decodeCore.reqPosInt = decodeCore.reqPosInt;
+export const reqStr: typeof decodeCore.reqStr = decodeCore.reqStr;
+export const reqStrArr: typeof decodeCore.reqStrArr = decodeCore.reqStrArr;
+
+export const CRLF_RE: typeof validatorsCore.CRLF_RE = validatorsCore.CRLF_RE;
+export const ENTITY_ID_RE: typeof validatorsCore.ENTITY_ID_RE = validatorsCore.ENTITY_ID_RE;
+export const FIELD_PATH_RE: typeof validatorsCore.FIELD_PATH_RE = validatorsCore.FIELD_PATH_RE;
+export const SHA256_HEX_RE: typeof validatorsCore.SHA256_HEX_RE = validatorsCore.SHA256_HEX_RE;
+export const SNAPSHOT_ID_RE: typeof validatorsCore.SNAPSHOT_ID_RE = validatorsCore.SNAPSHOT_ID_RE;
+export const assertBundleSha64: typeof validatorsCore.assertBundleSha64 = validatorsCore.assertBundleSha64;
+export const assertEntityId: typeof validatorsCore.assertEntityId = validatorsCore.assertEntityId;
+export const assertFieldPath: typeof validatorsCore.assertFieldPath = validatorsCore.assertFieldPath;
+export const assertSafeRelativePath: typeof validatorsCore.assertSafeRelativePath = validatorsCore.assertSafeRelativePath;
+export const assertSha256Hex: typeof validatorsCore.assertSha256Hex = validatorsCore.assertSha256Hex;
+export const assertSnapshotId: typeof validatorsCore.assertSnapshotId = validatorsCore.assertSnapshotId;
+export const cmpLex: typeof validatorsCore.cmpLex = validatorsCore.cmpLex;
+export const extractErrCode: typeof validatorsCore.extractErrCode = validatorsCore.extractErrCode;
+export const hasCtrlChar: typeof validatorsCore.hasCtrlChar = validatorsCore.hasCtrlChar;
+export const hasOwn: typeof validatorsCore.hasOwn = validatorsCore.hasOwn;
+export const isEndpointRef: typeof validatorsCore.isEndpointRef = validatorsCore.isEndpointRef;
+export const isPlainObject: typeof validatorsCore.isPlainObject = validatorsCore.isPlainObject;
+export const isVaultRef: typeof validatorsCore.isVaultRef = validatorsCore.isVaultRef;
+export const pickOneOf: typeof validatorsCore.pickOneOf = validatorsCore.pickOneOf;
+
+export const assertStrictJcs: typeof jcsCore.assertStrictJcs = jcsCore.assertStrictJcs;
+export const canonicalizeJcs: typeof jcsCore.canonicalizeJcs = jcsCore.canonicalizeJcs;
+export const deriveTurnUuidCore: typeof jcsCore.deriveTurnUuidCore = jcsCore.deriveTurnUuidCore;
+export const isJcsObject: typeof jcsCore.isJcsObject = jcsCore.isJcsObject;
+export const isValidJcsValue: typeof jcsCore.isValidJcsValue = jcsCore.isValidJcsValue;
+export const parseJcs: typeof jcsCore.parseJcs = jcsCore.parseJcs;
+export const stripUndefined: typeof jcsCore.stripUndefined = jcsCore.stripUndefined;
```

```diff
--- /dev/null
+++ b/packages/protocol/src/protocol-net.wire.ts
@@ -0,0 +1,36 @@
+import * as archiveCore from "./archive.core.js";
+import * as authHeaderCore from "./auth-header.core.js";
+import * as bytesCore from "./bytes.core.js";
+import * as starterCore from "./contracts-starter.core.js";
+import * as dotPathCore from "./dot-path.core.js";
+import * as grammarCore from "./grammar.core.js";
+import * as manifestCore from "./manifest.core.js";
+import * as resourceCore from "./resource.core.js";
+import * as ssrfCore from "./ssrf.core.js";
+import * as urlCore from "./url.core.js";
+import * as wireDecodeCore from "./wire-decode.core.js";
+
+export const decodePreconditionCore: typeof wireDecodeCore.decodePreconditionCore = wireDecodeCore.decodePreconditionCore;
+export const decodeViewFenceCore: typeof wireDecodeCore.decodeViewFenceCore = wireDecodeCore.decodeViewFenceCore;
+export const decodeViewFenceWindowCore: typeof wireDecodeCore.decodeViewFenceWindowCore = wireDecodeCore.decodeViewFenceWindowCore;
+export const getDotPath: typeof dotPathCore.getDotPath = dotPathCore.getDotPath;
+export const assertSafeEgressUrlCore: typeof ssrfCore.assertSafeEgressUrlCore = ssrfCore.assertSafeEgressUrlCore;
+export const isBlockedIpCore: typeof ssrfCore.isBlockedIpCore = ssrfCore.isBlockedIpCore;
+export const parseBindAddrCore: typeof urlCore.parseBindAddrCore = urlCore.parseBindAddrCore;
+export const extractPartitionKeyFromPayload: typeof grammarCore.extractPartitionKeyFromPayload = grammarCore.extractPartitionKeyFromPayload;
+export const parseCellRef: typeof grammarCore.parseCellRef = grammarCore.parseCellRef;
+export const parseSignalTarget: typeof grammarCore.parseSignalTarget = grammarCore.parseSignalTarget;
+export const parseTargetPrefix: typeof grammarCore.parseTargetPrefix = grammarCore.parseTargetPrefix;
+export const resolveCellPartitionKey: typeof grammarCore.resolveCellPartitionKey = grammarCore.resolveCellPartitionKey;
+export const toPrefetchedViewsMap: typeof grammarCore.toPrefetchedViewsMap = grammarCore.toPrefetchedViewsMap;
+export const stripBearerPrefix: typeof authHeaderCore.stripBearerPrefix = authHeaderCore.stripBearerPrefix;
+export const parseRootConfigCore: typeof manifestCore.parseRootConfigCore = manifestCore.parseRootConfigCore;
+export const parseSystemManifestCore: typeof manifestCore.parseSystemManifestCore = manifestCore.parseSystemManifestCore;
+export const normalizeArchiveEntriesCore: typeof archiveCore.normalizeArchiveEntriesCore = archiveCore.normalizeArchiveEntriesCore;
+export const concatBytes: typeof bytesCore.concatBytes = bytesCore.concatBytes;
+export const encodeBase64PureCore: typeof bytesCore.encodeBase64PureCore = bytesCore.encodeBase64PureCore;
+export const validateResourceSpecCore: typeof resourceCore.validateResourceSpecCore = resourceCore.validateResourceSpecCore;
+export const STARTER_CONTRACTS_DTS: typeof starterCore.STARTER_CONTRACTS_DTS = starterCore.STARTER_CONTRACTS_DTS;
```

```typescript
// Replace packages/protocol/src/index.ts wholesale (143 lines, zero *.core imports)
export type {
  BuiltCellModule, CellAwaitIoOptions, CellAwaitSendOptions, CellConcurrency, CellContext, CellFixtureTurn,
  CellIoOperationShape, CellLifecycle, CellLimits, CellManifest, CellMessageManifest, CellMode, CellNoTimeoutSpec,
  CellSendOptions, CellStatus, CellSubscribeManifest, CellTimeoutSpec, CellTurnHandlerArgs, CellViewSlot, EffectLike,
  ExpectedEffectSpec, OnMaxAttempts, PrefetchBindingSpec, TransitionPair, UpcastStepFn,
} from "./cell.types.js";
export {
  ALL_DYFFR_FLAGS, ARCHIVE_LIMITS, ARCHIVE_MODES, AUTH_TYPES, AWAITING_APPROVAL_STATUS, BANNED_FLAGS, CELL_STATUSES,
  CHANGE_CLASSES, CLI_COMMAND_SPECS, CLI_FLAG_SPECS, CRLF_RE, CapcliDomainError, DATA_SUBCOMMANDS, DAY_MS,
  DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, DELIVERY_MODES, DIAGNOSTIC_CODES, DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_SECRET_LEAK, DIAGNOSTIC_CODE_VERIFY_AST, DIAGNOSTIC_META, DYFFR_FLAG_SPECS, EFFECT_KINDS,
  ENTITY_ID_RE, EXIT_CODES, FIELD_PATH_RE, FROZEN_LIMITS, HTTP_METHODS, IO_OUTBOX_STATUSES, JOURNAL_OUTCOMES,
  LIFECYCLE_VERBS, ON_MAX_ATTEMPTS_MODES, OUTPUT_FORMATS, PENDING_APPLY_STATUSES, PERMIT_SUBCOMMANDS, PRINCIPALS,
  RUNTIME_ENVS, SHA256_HEX_RE, SIGNAL_STATUSES, SIM_MODES, SNAPSHOT_ID_RE, SYSTEM_MANIFEST_VERSION, TAINT_VALUES,
  TOKEN_CAGE, TOPOLOGY_MODES, TRANSPORT_HEADERS, UnimplementedError, VIEW_SYNC_FLAGS, WEBHOOK_SCHEMES,
  assertBundleSha64, assertEntityId, assertFieldPath, assertSafeRelativePath, assertSha256Hex, assertSnapshotId,
  assertStrictJcs, buildHelpText, canonicalizeJcs, cmpLex, coerceCliFlagValue, createCapcliError, createDiagnostic,
  createNoActiveBundleError, deriveTurnUuidCore, extractErrCode, findCliFlagSpec, findDiagnosticCode,
  getDiagnosticExitCode, hasCtrlChar, hasOwn, isDiagnosticCode, isEndpointRef, isJcsObject, isOutputFormat,
  isPlainObject, isValidJcsValue, isVaultRef, optEnum, optNum, optPlainObj, optStr, parseJcs, pickOneOf, reqBool,
  reqEnum, reqNonEmptyStr, reqNonNegInt, reqNum, reqPlainObj, reqPosInt, reqStr, reqStrArr, resolveCommandSpec,
  stripUndefined,
} from "./protocol-core.wire.js";
export {
  STARTER_CONTRACTS_DTS, assertSafeEgressUrlCore, concatBytes, decodePreconditionCore, decodeViewFenceCore,
  decodeViewFenceWindowCore, encodeBase64PureCore, extractPartitionKeyFromPayload, getDotPath, isBlockedIpCore,
  normalizeArchiveEntriesCore, parseBindAddrCore, parseCellRef, parseRootConfigCore, parseSignalTarget,
  parseSystemManifestCore, parseTargetPrefix, resolveCellPartitionKey, stripBearerPrefix, toPrefetchedViewsMap,
  validateResourceSpecCore,
} from "./protocol-net.wire.js";
export type {
  ApplyDecisionOutcome, ApplyOptions, ApplyResult, AuthenticatedPermit, CapcliLifecycleVerb, CapcliTransportVerb,
  CapcliVerb, CliCommandSpec, CliFlagSpec, CliFlagValueKind, DataSubcommand, DefaultViewId, OpenApiOpLock,
  OpenApiSyncInput, OpenApiSyncResult, PendingApplyRow, PendingApplyStatus, PermitAuthContext, PermitGrantInput,
  PermitGrantResult, PermitSubcommand, PermitSummary, ScaffoldTargetKind, SourceArchive, SourceArchiveEntry,
  StagedBundleArtifact, VerifyOptions, VerifyReport, VerifyStageName, VerifyStageResult,
} from "./protocol.types.js";
export type {
  AdmissionEmitInput, AdmissionEmitResult, BlobRefInput, BlobRow, BundleRow, DispatchCycleResult, EngineStoreHandle,
  IoExecutionResult, IoOutboxStatus, ReconcileIoInput, RuntimeMetaRow, ViewDefinition, ViewEnvelope, ViewPagination,
  ViewQueryInput, WebhookIngressInput, WebhookIngressResult, WebhookServerHandle,
} from "./engine.types.js";
export type {
  AppliedBundleInput, AttentionSnapshot, CellRepairResult, CellStateUpgrade, FullCutoverCommitInput,
  JournalTurnsFilter, LifecycleSweepResult, LiveCellSummary, MirrorConfig, MirrorHead, MirrorLease,
  ObservedTransition, PrometheusSnapshot, SafeRetireMetrics, SignalPayloadUpgrade, SimulateTurnInput,
  SimulateTurnResult, SnapshotBackupResult,
} from "./engine-ops.types.js";
export type {
  EndpointRef, HttpAuthSpec, HttpAuthType, HttpMethod, HttpTransportSpec, IoDeliveryMode, IoReply, OpenApiLockSpec,
  RateLimitSpec, ResourceOpSpec, ResourceSpec, VaultRef, WebhookScheme, WebhookScopeSelector, WebhookSpec,
  WebhookSpecBase,
} from "./resource.types.js";
export type {
  ScenarioDrainOptions, ScenarioHarness, ScenarioIoFault, ScenarioIoSequenceStep, ScenarioQueryResult,
  ScenarioScopeView, ScenarioSpec,
} from "./scenario.types.js";
export type { InferSchema, SchemaDef, SchemaLiteral, SchemaMeta, SchemaNode, SchemaPrimitiveKind } from "./schema.types.js";
export type {
  CapcliRootConfig, ChangeClass, EndpointBinding, InstanceConfig, IsolationLevel, JournalArchiveMode, OutputFormat,
  RegistryCellEntry, RegistryFixtureEntry, RegistryJson, RegistryRefEdge, RegistryViewColumn, RegistryViewEntry,
  RiskCard, RuntimeEnv, SimMode, SystemBlobConfig, SystemLimits, SystemManifest, TopologyMode, WaitStatus,
} from "./system.types.js";
export type {
  ClockFn, Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, Effect, ExitCode, HashFn, HmacFn, JcsObject,
  JcsPrimitive, JcsValue, JournalOutcome, LogFn, LookupResult, ParsedSignalTarget, PreconditionDecodeOpts, Principal,
  SignalPrecondition, SignalPriority, SignalRecord, SignalStatus, SourceSpan, SqlScalar, Taint, TurnContextWire,
  TurnInputEnvelope, TurnOutputEnvelope, TurnViewData, UpcastInputEnvelope, UpcastOutputEnvelope, UuidFn,
  ViewFenceSpec, ViewFenceWindow,
} from "./wire.types.js";
```

---

### Part 2/6 — `@capcli/sdk`

```diff
--- a/packages/sdk/tsconfig.json
+++ b/packages/sdk/tsconfig.json
@@ -20,3 +20,3 @@
   },
-  "include": ["src/**/*.ts", "../protocol/src/url-shim.d.ts"]
+  "include": ["src/**/*.ts"]
 }
```

```diff
--- a/packages/sdk/src/crypto.adapter.ts
+++ b/packages/sdk/src/crypto.adapter.ts
@@ -1,3 +1 @@
-import { createHash } from "node:crypto";
-
-export const sha256HexAdapter = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
+export const sha256HexAdapter = (data: string): string => new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");
```

```diff
--- a/packages/sdk/src/effects.core.ts
+++ b/packages/sdk/src/effects.core.ts
@@ -1,30 +1,22 @@
-import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError, hasOwn } from "@capcli/protocol";
-
-const EFFECT_KIND_SET = new Set<string>(EFFECT_KINDS);
+import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError, hasOwn, pickOneOf } from "@capcli/protocol";
 
 const fail = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg);
 };
 
+const isValidEffectObj = (item: Effect | false | null | undefined): item is Effect =>
+  typeof item === "object" && item !== null && hasOwn(item, "kind") && pickOneOf(EFFECT_KINDS, item.kind) !== undefined;
+
+const expandEffect = (item: EffectLike): readonly Effect[] => {
+  if (!item) return [];
+  if (Array.isArray(item)) {
+    return item.map((nested) => (isValidEffectObj(nested) ? nested : fail("invalid nested effect")));
+  }
+  return isValidEffectObj(item) ? [item] : fail("invalid effect");
+};
+
 export function flattenEffects(raw: readonly EffectLike[] | object): readonly Effect[] {
-  if (Array.isArray(raw)) {
-    const out: Effect[] = [];
-    for (const item of raw) {
-      if (!item) continue;
-      if (Array.isArray(item)) {
-        for (const nested of item) {
-          if (typeof nested !== "object" || nested === null || !hasOwn(nested, "kind") || !EFFECT_KIND_SET.has(nested.kind))
-            return fail("invalid nested effect");
-          out.push(nested);
-        }
-        continue;
-      }
-      if (typeof item !== "object" || !hasOwn(item, "kind") || !EFFECT_KIND_SET.has(item.kind)) return fail("invalid effect");
-      out.push(item);
-    }
-    return Object.freeze(out);
-  }
+  if (Array.isArray(raw)) return Object.freeze(raw.flatMap(expandEffect));
   if (typeof raw === "object" && raw !== null && "then" in raw && typeof raw.then === "function") {
     return fail("cell handlers must be synchronous and pure");
   }
```

```diff
--- a/packages/sdk/src/schema.core.ts
+++ b/packages/sdk/src/schema.core.ts
@@ -28,23 +28,22 @@
 const isValidLit = (v: string | number | boolean): boolean =>
   typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0));
-const isNode = (v: SchemaNode | SchemaNodeCarrier): v is SchemaNode => {
+type PropVal = object | string | number | boolean | bigint | symbol | null | undefined;
+const propVal = (o: object, k: string): PropVal => Object.getOwnPropertyDescriptor(o, k)?.value;
+const isNode = (v: PropVal): boolean => {
   if (typeof v !== "object" || v === null || !hasOwn(v, "kind") || !hasOwn(v, "meta")) return false;
-  const meta: unknown = (v as Record<string, unknown>)["meta"];
+  const meta = propVal(v, "meta");
   return typeof meta === "object" && meta !== null;
 };
 const isIoReplyArg = (arg: SchemaCompositeArg): arg is { readonly resource: string; readonly op: string } => {
   if (typeof arg !== "object" || arg === null || Array.isArray(arg) || !hasOwn(arg, "resource") || !hasOwn(arg, "op")) return false;
-  const rec = arg as Record<string, unknown>;
-  return typeof rec["resource"] === "string" && typeof rec["op"] === "string";
+  return typeof propVal(arg, "resource") === "string" && typeof propVal(arg, "op") === "string";
 };
 const isSchemaCarrier = (arg: SchemaCompositeArg): arg is SchemaNodeCarrier => {
   if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isIoReplyArg(arg) || !hasOwn(arg, "node")) return false;
-  return isNode((arg as Record<string, unknown>)["node"] as SchemaNode | SchemaNodeCarrier);
+  return isNode(propVal(arg, "node"));
 };
@@ -55,58 +54,50 @@
-const COMPOSITES = new Map<string, (arg: SchemaCompositeArg) => SchemaNode>([
-  [
-    "enum",
-    (arg): SchemaNode => {
-      if (!Array.isArray(arg) || arg.length === 0 || !arg.every(isValidLit) || new Set(arg).size !== arg.length) {
-        return fail("enum requires non-empty unique primitives");
-      }
-      const [first, ...rest] = arg;
-      return { kind: "enum", values: Object.freeze([first, ...rest]), meta: EMPTY_META };
-    },
-  ],
-  [
-    "literal",
-    (arg) =>
-      (typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean") && isValidLit(arg)
-        ? { kind: "literal", value: arg, meta: EMPTY_META }
-        : fail("invalid literal value"),
-  ],
-  ["array", (arg) => ({ kind: "array", items: requireCarrier(arg, "array").node, meta: EMPTY_META })],
-  [
-    "object",
-    (arg) => {
-      if (!isShapeRecord(arg)) return fail("object requires schema shape record");
-      const entries = Object.entries(arg).map(([k, v]): readonly [string, SchemaNode] => {
-        assertNonEmptyCore(k, "object property");
-        return isSchemaCarrier(v) ? [k, v.node] : fail(`invalid schema for property ${k}`);
-      });
-      const required = Object.freeze(entries.filter(([, n]) => !isOptionalNode(n)).map(([k]) => k));
-      return {
-        kind: "object",
-        properties: Object.freeze(Object.fromEntries(entries)),
-        required,
-        additionalProperties: false,
-        meta: EMPTY_META,
-      };
-    },
-  ],
-  [
-    "ref",
-    (arg) =>
-      typeof arg === "string"
-        ? { kind: "primitive", primitive: "string", meta: Object.freeze({ refCell: assertSafeEntityIdCore(arg, "ref cellId") }) }
-        : fail("ref requires cellId string"),
-  ],
-  [
-    "io_reply",
-    (arg) =>
-      isIoReplyArg(arg)
-        ? {
-            kind: "io_reply",
-            resource: assertSafeEntityIdCore(arg.resource, "ioReply resource"),
-            op: assertSafeEntityIdCore(arg.op, "ioReply op"),
-            meta: EMPTY_META,
-          }
-        : fail("ioReply requires { resource, op }"),
-  ],
-  ["optional", (arg) => wrapInner("optional", arg)],
-  ["nullable", (arg) => wrapInner("nullable", arg)],
-]);
+const COMPOSITES: Readonly<Record<string, (arg: SchemaCompositeArg) => SchemaNode>> = {
+  enum: (arg): SchemaNode => {
+    if (!Array.isArray(arg) || arg.length === 0 || !arg.every(isValidLit) || new Set(arg).size !== arg.length) {
+      return fail("enum requires non-empty unique primitives");
+    }
+    const [first, ...rest] = arg;
+    return { kind: "enum", values: Object.freeze([first, ...rest]), meta: EMPTY_META };
+  },
+  literal: (arg) =>
+    (typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean") && isValidLit(arg)
+      ? { kind: "literal", value: arg, meta: EMPTY_META }
+      : fail("invalid literal value"),
+  array: (arg) => ({ kind: "array", items: requireCarrier(arg, "array").node, meta: EMPTY_META }),
+  object: (arg) => {
+    if (!isShapeRecord(arg)) return fail("object requires schema shape record");
+    const entries = Object.entries(arg).map(([k, v]): readonly [string, SchemaNode] => {
+      assertNonEmptyCore(k, "object property");
+      return isSchemaCarrier(v) ? [k, v.node] : fail(`invalid schema for property ${k}`);
+    });
+    const required = Object.freeze(entries.filter(([, n]) => !isOptionalNode(n)).map(([k]) => k));
+    return {
+      kind: "object",
+      properties: Object.freeze(Object.fromEntries(entries)),
+      required,
+      additionalProperties: false,
+      meta: EMPTY_META,
+    };
+  },
+  ref: (arg) =>
+    typeof arg === "string"
+      ? { kind: "primitive", primitive: "string", meta: Object.freeze({ refCell: assertSafeEntityIdCore(arg, "ref cellId") }) }
+      : fail("ref requires cellId string"),
+  io_reply: (arg) =>
+    isIoReplyArg(arg)
+      ? {
+          kind: "io_reply",
+          resource: assertSafeEntityIdCore(arg.resource, "ioReply resource"),
+          op: assertSafeEntityIdCore(arg.op, "ioReply op"),
+          meta: EMPTY_META,
+        }
+      : fail("ioReply requires { resource, op }"),
+  optional: (arg) => wrapInner("optional", arg),
+  nullable: (arg) => wrapInner("nullable", arg),
+};
@@ -129,4 +120,5 @@
 export function createSchemaCompositeCore<TOutput>(kind: string, arg: SchemaCompositeArg): SchemaDef<TOutput> {
-  const build = COMPOSITES.get(kind);
+  if (!hasOwn(COMPOSITES, kind)) return fail(`unknown schema kind ${kind}`);
+  const build = COMPOSITES[kind];
   return build !== undefined ? wrap<TOutput>(build(arg)) : fail(`unknown schema kind ${kind}`);
 }
```

```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -42,4 +42,5 @@
 export interface MessageUpcastStep<TPayload = JcsValue> {
   readonly fromVer: number;
   readonly schema: SchemaNodeCarrier;
   readonly upcast: UpcastStepFn;
+  readonly steps?: readonly { readonly fromVer: number; readonly upcast: UpcastStepFn }[] | undefined;
   readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
```

```diff
--- a/packages/sdk/src/upcast.core.ts
+++ b/packages/sdk/src/upcast.core.ts
@@ -44,14 +44,13 @@
 export const makeUpcastFrom = (
-  steps: UpcastStep[],
+  prevSteps: readonly UpcastStep[] = [],
 ): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: UpcastFn) => MessageUpcastStep) =>
-  const from = <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: UpcastFn): MessageUpcastStep => {
+  <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: UpcastFn): MessageUpcastStep => {
     assertPosIntCore(fromVer, "upcast fromVer");
     if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
     const upcast: UpcastStepFn = (value) => assertStrictJcs(Reflect.apply(fn, undefined, [value]));
-    steps.push({ fromVer, upcast });
-    return Object.freeze({ fromVer, schema: { node: schema.node }, upcast, from });
+    const steps = Object.freeze([...prevSteps, { fromVer, upcast }]);
+    return Object.freeze({ fromVer, schema: { node: schema.node }, upcast, steps, from: makeUpcastFrom(steps) });
   };
-  return from;
-};
```

```diff
--- a/packages/sdk/src/cell-runtime.core.ts
+++ b/packages/sdk/src/cell-runtime.core.ts
@@ -29,3 +29,11 @@
 export type HandlerFnT = (input: never) => object | JcsValue | undefined;
 
+export interface TurnRuntimeSink {
+  readonly nextSeq: () => number;
+  readonly log: (message: string) => void;
+  readonly readLogs: () => readonly string[];
+}
+
 const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;
@@ -78,9 +86,12 @@
 export const buildHandle =
-  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, HandlerFnT>, sha256: (data: string) => string) =>
+  (
+    manifest: CellManifest,
+    dispatchMap: ReadonlyMap<string, HandlerFnT>,
+    sha256: (data: string) => string,
+    createSink: () => TurnRuntimeSink,
+  ) =>
   (input: TurnInputEnvelope): TurnOutputEnvelope => {
     const fn = dispatchMap.get(input.message);
     if (fn === undefined) return fail(`unknown message ${input.message} on ${manifest.id}`);
-    const logs: string[] = [];
-    let seq = 0;
+    const sink = createSink();
@@ -128,6 +139,4 @@
-      uuid: () => deriveTurnUuidCore(input.ctx.permit_id, input.ctx.signal_id, seq++, sha256),
-      log: (message: string) => {
-        logs.push(String(message));
-      },
+      uuid: () => deriveTurnUuidCore(input.ctx.permit_id, input.ctx.signal_id, sink.nextSeq(), sha256),
+      log: (message: string) => sink.log(String(message)),
@@ -188,3 +197,3 @@
-    return Object.freeze({ effects, logs: Object.freeze(logs) });
+    return Object.freeze({ effects, logs: sink.readLogs() });
   };
```

```diff
--- /dev/null
+++ b/packages/sdk/src/cell-normalize.core.ts
@@ -0,0 +1,161 @@
+import {
+  type BuiltCellModule,
+  type CellConcurrency,
+  type CellFixtureTurn,
+  type CellLifecycle,
+  type CellLimits,
+  type CellManifest,
+  type CellMessageManifest,
+  type CellSubscribeManifest,
+  EFFECT_KINDS,
+  type ExpectedEffectSpec,
+  type JcsObject,
+  type JcsValue,
+  ON_MAX_ATTEMPTS_MODES,
+  type PrefetchBindingSpec,
+  type SchemaDef,
+  TAINT_VALUES,
+  type TransitionPair,
+  assertStrictJcs,
+  pickOneOf,
+} from "@capcli/protocol";
+import type { CellLimitsInput, CellModeOptions } from "./builder.types.js";
+import { type HandlerFnT, type TurnRuntimeSink, buildHandle, reqArrObj } from "./cell-runtime.core.js";
+import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail } from "./schema.core.js";
+import { type UpcastStep, finalizeSteps, runUpcastChain } from "./upcast.core.js";
+
+export interface StateCfg {
+  readonly indexes: readonly (string | readonly string[])[];
+  readonly upcasts: readonly { readonly fromVer: number; readonly upcast: (value: JcsValue) => JcsValue }[];
+}
+
+export interface StateCfgStore {
+  readonly get: (obj: object) => StateCfg | undefined;
+  readonly set: (obj: object, cfg: StateCfg) => void;
+}
+
+export interface CellState {
+  readonly doc?: string;
+  readonly summary?: string;
+  readonly supersedes?: string;
+  readonly retired: boolean;
+  readonly limits: CellLimits;
+  readonly rights: readonly string[];
+  readonly concurrency?: CellConcurrency;
+  readonly lifecycle: CellLifecycle;
+  readonly hasState: boolean;
+  readonly stateSchema: SchemaDef["node"] | null;
+  readonly indexes: readonly (string | readonly string[])[];
+  readonly stateUpcasts: readonly UpcastStep[];
+  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>>;
+  readonly messages?: Readonly<Record<string, CellMessageManifest>>;
+  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
+  readonly handlers?: ReadonlyMap<string, HandlerFnT>;
+  readonly subscribes?: Readonly<Record<string, CellSubscribeManifest>>;
+  readonly subHandlers: ReadonlyMap<string, HandlerFnT>;
+  readonly fixtures?: readonly CellFixtureTurn[];
+}
+
+const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => pickOneOf(EFFECT_KINDS, k) !== undefined;
+const isTaintValue = (v: JcsValue | undefined): v is "clean" | "untrusted" =>
+  typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;
+
+export const normalizeLifecycle = (opts?: CellModeOptions): CellLifecycle => {
+  if (opts?.lifecycle !== "ephemeral") return Object.freeze({ mode: "permanent" });
+  if (!Number.isFinite(opts.ttlMs) || opts.ttlMs <= 0) return fail("ephemeral ttlMs must be > 0");
+  return Object.freeze({ mode: "ephemeral", ttl_ms: opts.ttlMs });
+};
+
+export const normalizeLimits = (input: CellLimitsInput): CellLimits => {
+  if (input.onMaxAttempts !== undefined && !ON_MAX_ATTEMPTS_MODES.includes(input.onMaxAttempts))
+    return fail(`invalid onMaxAttempts ${input.onMaxAttempts}`);
+  return Object.freeze({
+    ...(input.turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(input.turnBudget, "turnBudget") } : {}),
+    ...(input.wireBytes !== undefined ? { wire_bytes_ceiling: assertPosIntCore(input.wireBytes, "wireBytes") } : {}),
+    ...(input.onMaxAttempts !== undefined ? { on_max_attempts: input.onMaxAttempts } : {}),
+  });
+};
+
+export const normalizeTransitions = (pairs: readonly TransitionPair[] | undefined, label: string): readonly TransitionPair[] | undefined => {
+  if (pairs === undefined) return undefined;
+  if (!Array.isArray(pairs)) return fail(`${label} transitions must be array`);
+  return Object.freeze(
+    pairs.map(([from, to]): TransitionPair => [assertNonEmptyCore(from, `${label} transition from`), assertNonEmptyCore(to, `${label} transition to`)]),
+  );
+};
+
+export const normalizePrefetch = (views: object, label: string): Readonly<Record<string, PrefetchBindingSpec>> =>
+  Object.freeze(
+    Object.fromEntries(
+      Object.entries(views).map(([slot, entry]): readonly [string, PrefetchBindingSpec] => {
+        assertNonEmptyCore(slot, `${label} prefetch slot`);
+        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "function")
+          return fail(`invalid prefetch binding ${label}.${slot}`);
+        return [slot, Object.freeze({ view_id: assertSafeEntityIdCore(entry[0], `${label}.${slot} view_id`) })];
+      }),
+    ),
+  );
+
+export const normalizeIndex = (fields: string | readonly string[]): string | readonly string[] => {
+  if (typeof fields === "string") return assertNonEmptyCore(fields, "index field");
+  if (!Array.isArray(fields) || fields.length === 0) return fail("compound index must be non-empty");
+  return Object.freeze(fields.map((field) => assertNonEmptyCore(field, "index field")));
+};
+
+const normalizeExpectEffects = (name: string, list: readonly ExpectedEffectSpec[]): readonly ExpectedEffectSpec[] =>
+  Object.freeze(
+    list.map((e): ExpectedEffectSpec => {
+      if (!isEffectKind(e.kind)) return fail(`fixture ${name} invalid effect kind`);
+      return Object.freeze({
+        kind: e.kind,
+        ...(e.target !== undefined ? { target: assertNonEmptyCore(e.target, `fixture ${name} target`) } : {}),
+      });
+    }),
+  );
+
+const normalizeFixturePrefetch = (
+  name: string,
+  raw: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
+): Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined =>
+  raw === undefined
+    ? undefined
+    : Object.freeze(
+        Object.fromEntries(
+          Object.entries(raw).map(([slot, v]): readonly [string, { readonly items: readonly JcsObject[] }] => [
+            assertNonEmptyCore(slot, `fixture ${name} slot`),
+            Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcs(v.items), `fixture.${name}.${slot}.items`)) }),
+          ]),
+        ),
+      );
+
+export const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
+  assertNonEmptyCore(raw.name, "fixture name");
+  if (typeof raw.golden !== "boolean") return fail(`fixture ${raw.name} golden must be boolean`);
+  if (!Array.isArray(raw.expectEffects)) return fail(`fixture ${raw.name} expectEffects must be array`);
+  if (raw.taint !== undefined && !isTaintValue(raw.taint)) return fail(`fixture ${raw.name} invalid taint`);
+  if (raw.ts !== undefined && !Number.isFinite(raw.ts)) return fail(`fixture ${raw.name} ts must be finite`);
+  const prefetched = normalizeFixturePrefetch(raw.name, raw.prefetched);
+  return Object.freeze({
+    name: raw.name,
+    golden: raw.golden,
+    message: assertNonEmptyCore(raw.message, `fixture ${raw.name} message`),
+    state: raw.state === null ? null : assertStrictJcs(raw.state),
+    payload: assertStrictJcs(raw.payload),
+    expectEffects: normalizeExpectEffects(raw.name, raw.expectEffects),
+    ...(raw.schemaVer !== undefined ? { schemaVer: assertPosIntCore(raw.schemaVer, `fixture ${raw.name} schemaVer`) } : {}),
+    ...(prefetched !== undefined ? { prefetched } : {}),
+    ...(raw.taint !== undefined ? { taint: raw.taint } : {}),
+    ...(raw.ts !== undefined ? { ts: raw.ts } : {}),
+  });
+};
+
+const assertReady = (id: string, state: CellState): readonly CellFixtureTurn[] => {
+  if (state.doc === undefined) return fail(`cell ${id} missing .doc()`);
+  if (state.concurrency === undefined) return fail(`cell ${id} missing mode`);
+  if (!state.hasState) return fail(`cell ${id} missing .state()`);
+  if (state.fixtures === undefined) return fail(`cell ${id} missing .fixtures()`);
+  if (state.messages === undefined && state.subscribes === undefined) return fail(`cell ${id} requires .messages() or .subscribes()`);
+  if (state.messages !== undefined && state.handlers === undefined) return fail(`cell ${id} missing .handlers()`);
+  return state.fixtures;
+};
+
+export const buildCellModule = (
+  id: string,
+  state: CellState,
+  sha256: (data: string) => string,
+  createSink: () => TurnRuntimeSink,
+): BuiltCellModule => {
+  const fixtures = assertReady(id, state);
+  const knownMsgs = new Set([...Object.keys(state.messages ?? {}), ...Object.keys(state.subscribes ?? {})]);
+  const badFix = fixtures.find((fixture) => !knownMsgs.has(fixture.message));
+  if (badFix !== undefined) return fail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
+  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
+  const allFromVers = [...stateUpcasts.map((s) => s.fromVer), ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.fromVer))];
+  const schemaVer = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
+  const staleFixture = fixtures.find((fixture) => fixture.schemaVer !== undefined && fixture.schemaVer > schemaVer);
+  if (staleFixture !== undefined) return fail(`fixture ${id}.${staleFixture.name} schemaVer ${staleFixture.schemaVer} exceeds cell schema_ver ${schemaVer}`);
+  const manifest: CellManifest = Object.freeze({
+    id, doc: state.doc ?? "", schema_ver: schemaVer, concurrency: state.concurrency ?? Object.freeze({ mode: "stateless" }),
+    lifecycle: state.lifecycle, retired: state.retired, indexes: state.indexes, state_schema: state.stateSchema,
+    required_rights: state.rights, limits: state.limits, messages: state.messages ?? Object.freeze({}), subscribes: state.subscribes ?? Object.freeze({}),
+    ...(state.summary !== undefined ? { summary: state.summary } : {}),
+    ...(state.supersedes !== undefined ? { supersedes: state.supersedes } : {}),
+    ...(state.prefetch !== undefined ? { prefetch: state.prefetch } : {}),
+  });
+  const dispatchMap = new Map<string, HandlerFnT>([...(state.handlers ?? []), ...state.subHandlers]);
+  return Object.freeze({
+    manifest,
+    handle: buildHandle(manifest, dispatchMap, sha256, createSink),
+    fixtures,
+    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schemaVer, fromVer, value),
+    upcastSignal: (message: string, fromVer: number, value: JcsValue) => runUpcastChain(state.signalUpcasts.get(message) ?? [], schemaVer, fromVer, value),
+  });
+};
```

```typescript
// Replace packages/sdk/src/cell-builder.core.ts wholesale (195 lines, zero WeakMap module state, zero non-local mutation)
import {
  type CellMessageManifest,
  type CellSubscribeManifest,
  FROZEN_LIMITS,
  type SchemaDef,
  type TransitionPair,
  assertStrictJcs,
} from "@capcli/protocol";
import type { CellBuildPhase, EmptyViews, InitialCellPhase, MessageUpcastStep } from "./builder.phase.types.js";
import type { CellBuilder, CellLimitsInput, CellModeOptions, StateConfigBuilder } from "./builder.types.js";
import {
  type CellState,
  type StateCfg,
  type StateCfgStore,
  buildCellModule,
  normalizeFixture,
  normalizeIndex,
  normalizeLifecycle,
  normalizeLimits,
  normalizePrefetch,
  normalizeTransitions,
} from "./cell-normalize.core.js";
import { type HandlerFnT, type TurnRuntimeSink } from "./cell-runtime.core.js";
import { flattenEffects } from "./effects.core.js";
import { immutablePropCore } from "./resource.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail, once } from "./schema.core.js";
import { type UpcastStep, finalizeSteps, makeUpcastFrom } from "./upcast.core.js";

const EMPTY_CELL: CellState = {
  retired: false,
  limits: Object.freeze({}),
  rights: Object.freeze([]),
  lifecycle: Object.freeze({ mode: "permanent" }),
  hasState: false,
  stateSchema: null,
  indexes: Object.freeze([]),
  stateUpcasts: Object.freeze([]),
  signalUpcasts: new Map(),
  subHandlers: new Map(),
};

const makeStateBuilder = <TState>(cfg: StateCfg, cfgStore: StateCfgStore): StateConfigBuilder<TState> => {
  const obj: StateConfigBuilder<TState> = Object.freeze({
    index: (fields: string | readonly string[]) =>
      makeStateBuilder<TState>({ ...cfg, indexes: Object.freeze([...cfg.indexes, normalizeIndex(fields)]) }, cfgStore),
    upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
      assertPosIntCore(fromVer, "state upcast fromVer");
      if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
      return makeStateBuilder<TState>(
        { ...cfg, upcasts: Object.freeze([...cfg.upcasts, { fromVer, upcast: (v) => assertStrictJcs(Reflect.apply(fn, undefined, [v])) }]) },
        cfgStore,
      );
    },
  });
  cfgStore.set(obj, cfg);
  return obj;
};

interface MessageInput {
  readonly schema: SchemaDef;
  readonly prefetch?: object;
  readonly requireClean?: boolean;
  readonly requireRight?: string;
  readonly transitions?: readonly TransitionPair[];
  readonly upcast?: HandlerFnT;
}

const collectSignalUpcasts = (label: string, upcast: HandlerFnT): readonly UpcastStep[] => {
  const finalStep: MessageUpcastStep = Reflect.apply(upcast, undefined, [Object.freeze({ from: makeUpcastFrom([]) })]);
  return finalizeSteps(finalStep.steps ?? [{ fromVer: finalStep.fromVer, upcast: finalStep.upcast }], label);
};

const buildMessages = (id: string, msgs: Readonly<Record<string, MessageInput>>) => {
  const entries = Object.entries(msgs);
  if (entries.length === 0) return fail("messages must be non-empty");
  const signalUpcasts = new Map<string, readonly UpcastStep[]>();
  const msgEntries: (readonly [string, CellMessageManifest])[] = [];
  for (const [name, spec] of entries) {
    assertSafeEntityIdCore(name, "message name");
    if (!spec?.schema?.node) return fail(`message ${id}.${name} missing schema`);
    if (spec.upcast !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, spec.upcast));
    const transitions = normalizeTransitions(spec.transitions, `${id}.${name}`);
    msgEntries.push([
      name,
      Object.freeze({
        schema: spec.schema.node,
        require_clean: spec.requireClean === true,
        ...(spec.prefetch !== undefined ? { prefetch: normalizePrefetch(spec.prefetch, `${id}.${name}`) } : {}),
        ...(spec.requireRight !== undefined ? { require_right: assertNonEmptyCore(spec.requireRight, `${id}.${name}.requireRight`) } : {}),
        ...(transitions !== undefined ? { transitions } : {}),
      }),
    ]);
  }
  return { messages: Object.freeze(Object.fromEntries(msgEntries)), signalUpcasts };
};

interface SubscribeInput {
  readonly schema: SchemaDef;
  readonly requireClean?: boolean;
  readonly transitions?: readonly TransitionPair[];
  readonly handle: HandlerFnT;
}

const buildSubscribes = (subs: Readonly<Record<string, SubscribeInput>>) => {
  const entries = Object.entries(subs);
  if (entries.length === 0) return fail("subscribes must be non-empty");
  const subHandlers = new Map<string, HandlerFnT>();
  const subEntries: (readonly [string, CellSubscribeManifest])[] = [];
  for (const [topic, spec] of entries) {
    if (!topic.startsWith("topic.") || topic.length <= 6) return fail(`invalid topic ${topic}`);
    if (!spec?.schema?.node || typeof spec.handle !== "function") return fail(`invalid subscribe spec ${topic}`);
    subHandlers.set(topic, spec.handle);
    const transitions = normalizeTransitions(spec.transitions, topic);
    subEntries.push([
      topic,
      Object.freeze({ schema: spec.schema.node, require_clean: spec.requireClean === true, ...(transitions !== undefined ? { transitions } : {}) }),
    ]);
  }
  return { subscribes: Object.freeze(Object.fromEntries(subEntries)), subHandlers };
};

const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
  id: string,
  state: CellState,
  sha256: (data: string) => string,
  cfgStore: StateCfgStore,
  createSink: () => TurnRuntimeSink,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, TPhase> => {
  const next = (patch: Partial<CellState>) => makeBuilder(id, { ...state, ...patch }, sha256, cfgStore, createSink);
  return Object.create(null, {
    doc: immutablePropCore((text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, "cell doc")) })),
    summary: immutablePropCore((text: string) => {
      const clean = assertNonEmptyCore(text, "cell summary");
      return clean.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS
        ? next({ summary: clean })
        : fail(`cell summary exceeds ${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
    }),
    supersedes: immutablePropCore((cellId: string) => next({ supersedes: assertSafeEntityIdCore(cellId, "supersedes cellId") })),
    retired: immutablePropCore(() => next({ retired: true })),
    limits: immutablePropCore((limits: CellLimitsInput) => next({ limits: normalizeLimits(limits) })),
    rights: immutablePropCore((rights: readonly string[]) =>
      next({ rights: Object.freeze([...new Set(rights.map((r) => assertNonEmptyCore(r, "right")))]) }),
    ),
    partitioned: immutablePropCore((partitionBy: string, opts?: CellModeOptions) =>
      next({
        concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "partitioned", partition_by: assertSafeEntityIdCore(partitionBy, "partitionBy") })),
        lifecycle: normalizeLifecycle(opts),
      }),
    ),
    stateless: immutablePropCore(() =>
      next({
        concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "stateless" })),
        lifecycle: Object.freeze({ mode: "permanent" }),
        hasState: true,
        stateSchema: null,
      }),
    ),
    singleton: immutablePropCore((opts?: CellModeOptions) =>
      next({ concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "singleton" })), lifecycle: normalizeLifecycle(opts) }),
    ),
    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFnT) => {
      if (state.concurrency === undefined) return fail("call mode before .state()");
      if (state.hasState) return fail("state already configured");
      if (!schema?.node) return fail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) }, cfgStore);
      const returned = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
      if (typeof returned !== "object" || returned === null) return fail("invalid StateConfigBuilder returned");
      const cfg = cfgStore.get(returned);
      if (cfg === undefined) return fail("invalid StateConfigBuilder returned");
      return next({ hasState: true, stateSchema: schema.node, indexes: cfg.indexes, stateUpcasts: cfg.upcasts });
    }),
    prefetch: immutablePropCore((views: object) =>
      state.hasState ? next({ prefetch: normalizePrefetch(views, id) }) : fail("call .state() before .prefetch()"),
    ),
    messages: immutablePropCore((msgs: Readonly<Record<string, MessageInput>>) => {
      if (!state.hasState) return fail("call .state() before .messages()");
      if (state.messages !== undefined) return fail("messages already configured");
      return next(buildMessages(id, msgs));
    }),
    handlers: immutablePropCore((handlers: Readonly<Record<string, HandlerFnT>>) => {
      if (state.messages === undefined) return fail("call .messages() before .handlers()");
      if (state.handlers !== undefined) return fail("handlers already configured");
      const msgKeys = Object.keys(state.messages);
      const map = new Map<string, HandlerFnT>(
        Object.entries(handlers).map(([k, v]): readonly [string, HandlerFnT] =>
          typeof v === "function" ? [k, v] : fail(`handler ${id}.${k} must be function`),
        ),
      );
      if (map.size !== msgKeys.length || msgKeys.some((k) => !map.has(k))) return fail(`handlers on ${id} must match messages exactly`);
      return next({ handlers: map });
    }),
    subscribes: immutablePropCore((subs: Readonly<Record<string, SubscribeInput>>) => {
      if (!state.hasState) return fail("call .state() before .subscribes()");
      if (state.subscribes !== undefined) return fail("subscribes already configured");
      return next(buildSubscribes(subs));
    }),
    fixtures: immutablePropCore((fn: HandlerFnT) => {
      if (!state.hasState) return fail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return fail("fixtures already configured");
      const rawList = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
      if (!Array.isArray(rawList)) return fail("fixtures callback must return array");
      return next({ fixtures: Object.freeze(rawList.map(normalizeFixture)) });
    }),
    build: immutablePropCore(() => buildCellModule(id, state, sha256, createSink)),
  });
};

export const createCellBuilderCore = <const TId extends string>(
  id: TId,
  sha256: (data: string) => string,
  cfgStore: StateCfgStore,
  createSink: () => TurnRuntimeSink,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> =>
  makeBuilder<TId, InitialCellPhase>(assertSafeEntityIdCore(id, "cell id"), EMPTY_CELL, sha256, cfgStore, createSink);

export { flattenEffects };
```

```diff
--- a/packages/sdk/src/resource.core.ts
+++ b/packages/sdk/src/resource.core.ts
@@ -76,28 +76,30 @@
+const extractWebhookRefs = (vaultRef: WebhookSpec["vaultRef"]): readonly VaultRef[] => {
+  if (typeof vaultRef === "string") return [assertVaultRef(vaultRef)];
+  if (Array.isArray(vaultRef) && vaultRef.length > 0) return Object.freeze(vaultRef.map(assertVaultRef));
+  return fail("webhook vaultRef must be vault:// string or non-empty array");
+};
+
+const withWebhookScope = (base: Omit<WebhookSpec, "scopeKey" | "scopeKeyFrom">, spec: WebhookSpec): WebhookSpec => {
+  if (spec.scopeKey !== undefined) return { ...base, scopeKey: spec.scopeKey };
+  if (spec.scopeKeyFrom !== undefined) return { ...base, scopeKeyFrom: spec.scopeKeyFrom };
+  return fail("webhook requires scopeKey or scopeKeyFrom");
+};
+
 const freezeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
   const single = typeof spec.vaultRef === "string" ? assertVaultRef(spec.vaultRef) : undefined;
-  const refs =
-    single !== undefined
-      ? [single]
-      : Array.isArray(spec.vaultRef) && spec.vaultRef.length > 0
-        ? Object.freeze(spec.vaultRef.map(assertVaultRef))
-        : fail("webhook vaultRef must be vault:// string or non-empty array");
+  const refs = extractWebhookRefs(spec.vaultRef);
   const payloadMap = spec.payloadMap !== undefined ? Object.freeze({ ...spec.payloadMap }) : undefined;
   const base = {
     signatureHeader: spec.signatureHeader,
     scheme: spec.scheme,
     vaultRef: single ?? refs,
     toleranceSeconds: spec.toleranceSeconds,
     target: spec.target,
     ...(spec.partitionKeyFrom !== undefined ? { partitionKeyFrom: spec.partitionKeyFrom } : {}),
     ...(payloadMap !== undefined ? { payloadMap } : {}),
   };
-  const webhook: WebhookSpec =
-    spec.scopeKey !== undefined
-      ? { ...base, scopeKey: spec.scopeKey }
-      : spec.scopeKeyFrom !== undefined
-        ? { ...base, scopeKeyFrom: spec.scopeKeyFrom }
-        : fail("webhook requires scopeKey or scopeKeyFrom");
-  return { webhook: Object.freeze(webhook), refs };
+  return { webhook: Object.freeze(withWebhookScope(base, spec)), refs };
 };
```

```diff
--- a/packages/sdk/src/dsl.wire.ts
+++ b/packages/sdk/src/dsl.wire.ts
@@ -2,4 +2,5 @@
 import type { CellBuilder, SchemaDsl } from "./builder.types.js";
 import { createCellBuilderCore } from "./cell-builder.core.js";
+import type { StateCfg, StateCfgStore } from "./cell-normalize.core.js";
+import type { TurnRuntimeSink } from "./cell-runtime.core.js";
 import { sha256HexAdapter } from "./crypto.adapter.js";
@@ -24,6 +25,21 @@
+const createStateCfgStore = (): StateCfgStore => {
+  const map = new WeakMap<object, StateCfg>();
+  return { get: (obj) => map.get(obj), set: (obj, cfg) => void map.set(obj, cfg) };
+};
+
+const createTurnSink = (): TurnRuntimeSink => {
+  const logs: string[] = [];
+  let seq = 0;
+  return {
+    nextSeq: () => seq++,
+    log: (message) => void logs.push(message),
+    readLogs: () => Object.freeze([...logs]),
+  };
+};
+
 export function cell<const TId extends string>(
   id: TId,
 ): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
-  return createCellBuilderCore(id, sha256HexAdapter);
+  return createCellBuilderCore(id, sha256HexAdapter, createStateCfgStore(), createTurnSink);
 }
```

Note: fix one typo in `packages/protocol/src/protocol-core.wire.ts` — ensure `createCellBuilderCore` passes `CellModeOptions` properly and drop unused `import { flattenEffects }`? Keep `flattenEffects` export in `cell-builder.core.ts` only if referenced (not referenced outside `cell-runtime.core.ts` — drop line 195 `export { flattenEffects };` if `lint:dead` flags it). Ready for **Part 3/6 (`@capcli/engine` core + leaf adapters)**.



Updated **x = 7 parts** (keeps every split complete with zero truncation):
- **3/7**: `@capcli/engine` types + leaf adapters + small cores (this message)
- **4/7**: `@capcli/engine` `registry*.core.ts` + `dispatch*.core.ts` splits
- **5/7**: `@capcli/engine` wire layer (`sqlite-*.adapter.ts` → `*.wire.ts`) + `index.ts` + `engine.test.ts`
- **6/7**: `@capcli/governance`
- **7/7**: `@capcli/surface` + `@capcli/cli`

---

### Part 3/7 — `@capcli/engine` types + leaf adapters + small cores

```diff
--- /dev/null
+++ b/packages/engine/src/engine-registry.types.ts
@@ -0,0 +1,111 @@
+import type { CapcliDomainError, ClockFn, Culprit, DiagnosticCode, JcsValue, VaultRef, SchemaNode, CellConcurrency, TransitionPair, PrefetchBindingSpec } from "@capcli/protocol";
+
+export interface HttpTransportResponse {
+  readonly status: number;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly body: string;
+}
+
+export interface S3GetObjectResult {
+  readonly bytes: Uint8Array;
+  readonly etag: string | null;
+}
+
+export interface EngineRegistryMessageSpec {
+  readonly schema: SchemaNode;
+  readonly requireClean: boolean;
+  readonly requireRight?: string | undefined;
+  readonly transitions: readonly TransitionPair[];
+  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
+}
+
+export interface EngineRegistrySubscribeSpec {
+  readonly schema: SchemaNode;
+  readonly requireClean: boolean;
+  readonly transitions: readonly TransitionPair[];
+}
+
+export interface EngineRegistryCell {
+  readonly schemaVer: number;
+  readonly concurrency: CellConcurrency;
+  readonly requiredRights: readonly string[];
+  readonly stateSchema: SchemaNode | null;
+  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
+  readonly messages: Readonly<Record<string, EngineRegistryMessageSpec>>;
+  readonly subscribes: Readonly<Record<string, EngineRegistrySubscribeSpec>>;
+  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
+  readonly turnBudgetCeiling: number | null;
+}
+
+export interface EngineRegistryView {
+  readonly keyCol: string;
+  readonly keyCell?: string | undefined;
+  readonly priorityCol?: string | undefined;
+  readonly optionalParams: readonly string[];
+  readonly fenceCols: readonly string[];
+  readonly volatileCols: readonly string[];
+  readonly secretCols: readonly string[];
+}
+
+export interface EngineRegistryOp {
+  readonly method: string;
+  readonly path: string;
+  readonly delivery: "idempotent" | "at_most_once";
+  readonly idempotencyHeader?: string | undefined;
+  readonly req: SchemaNode;
+  readonly res: SchemaNode;
+  readonly simMock?: JcsValue | undefined;
+}
+
+export interface EngineRegistryResource {
+  readonly vaultRefs: readonly VaultRef[];
+  readonly operations: Readonly<Record<string, EngineRegistryOp>>;
+}
+
+export interface EngineRegistry {
+  readonly bundleSha256: string;
+  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
+  readonly views: Readonly<Record<string, EngineRegistryView>>;
+  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
+}
+
+export interface EgressFetchRequest {
+  readonly url: string;
+  readonly method: string;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly body?: string | undefined;
+  readonly httpsOnly: boolean;
+  readonly egressHosts?: readonly string[] | undefined;
+  readonly maxBytes: number;
+  readonly timeoutMs: number;
+  readonly maxRedirects?: number | undefined;
+}
+
+export type IoSettleStatus = "done" | "failed" | "ambiguous";
+
+export interface FaultInfo {
+  readonly code: DiagnosticCode;
+  readonly culprit: Culprit;
+  readonly reason: string;
+  readonly domainError: CapcliDomainError | null;
+}
+
+export interface S3SigningCreds {
+  readonly accessKeyId: string;
+  readonly secretAccessKey: string;
+  readonly sessionToken?: string | undefined;
+  readonly region: string;
+  readonly amzDate: string;
+}
+
+export type ReadCappedStreamFn = (
+  stream: ReadableStream<Uint8Array> | null,
+  maxBytes: number,
+  label: string,
+  onOverflow?: () => void,
+) => Promise<Uint8Array>;
+
+export interface HttpTransportDeps {
+  readonly assertSafeIp: (rawIp: string) => void;
+  readonly readCappedStream: ReadCappedStreamFn;
+}
+
+export interface WebhookServerDeps {
+  readonly readCappedStream: ReadCappedStreamFn;
+  readonly nowMs: ClockFn;
+}
+
+export interface S3AdapterDeps {
+  readonly signRequest: (
+    method: string,
+    urlStr: string,
+    headers: Readonly<Record<string, string>>,
+    payloadSha256: string,
+    creds: S3SigningCreds,
+  ) => Readonly<Record<string, string>>;
+  readonly sha256Bytes: (bytes: Uint8Array) => string;
+  readonly nowMs: ClockFn;
+}
```

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -1,4 +1,4 @@
 import type {
-  CapcliDomainError,
-  CellConcurrency,
   CellMode,
   CellStateUpgrade,
   ClockFn,
-  Culprit,
-  DiagnosticCode,
   FullCutoverCommitInput,
   HashFn,
   HmacFn,
   IoOutboxStatus,
   JcsObject,
   JcsValue,
   LogFn,
   ObservedTransition,
-  PrefetchBindingSpec,
   RuntimeEnv,
   SafeRetireMetrics,
   SchemaNode,
   SignalPayloadUpgrade,
   Taint,
   TransitionPair,
   UuidFn,
   VaultRef,
   ViewDefinition,
   ViewFenceSpec,
 } from "@capcli/protocol";
+export type {
+  EgressFetchRequest, EngineRegistry, EngineRegistryCell, EngineRegistryMessageSpec, EngineRegistryOp,
+  EngineRegistryResource, EngineRegistrySubscribeSpec, EngineRegistryView, FaultInfo, HttpTransportDeps,
+  HttpTransportResponse, IoSettleStatus, ReadCappedStreamFn, S3AdapterDeps, S3GetObjectResult, S3SigningCreds,
+  WebhookServerDeps,
+} from "./engine-registry.types";
```
(Delete lines 74-78 `HttpTransportResponse` and lines 199-297 from `driver.types.ts` so it is ~195 lines <= 250. Note: `driver.types.ts` re-exports from `./engine-registry.types` — wait: check `no-reexport`! Don't re-export in `driver.types.ts`; instead delete those types from `driver.types.ts` and import directly from `./engine-registry.types`!)

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -1,8 +1,5 @@
 import type {
-  CapcliDomainError,
-  CellConcurrency,
   CellMode,
   CellStateUpgrade,
   ClockFn,
-  Culprit,
-  DiagnosticCode,
   FullCutoverCommitInput,
@@ -13,3 +10,2 @@
   ObservedTransition,
-  PrefetchBindingSpec,
   RuntimeEnv,
@@ -72,8 +68,2 @@
-export interface HttpTransportResponse {
-  readonly status: number;
-  readonly headers: Readonly<Record<string, string>>;
-  readonly body: string;
-}
-
 export interface ClaimedPrefetchRequest {
@@ -198,99 +188 @@
-export interface S3GetObjectResult {
-... (delete lines 198-297; moved to engine-registry.types.ts)
-}
```
(Also remove the `export type { ... }` block of protocol types if `no-reexport` applies to `*.types.ts`; keep only local interfaces in `driver.types.ts`.)

```diff
--- /dev/null
+++ b/packages/engine/src/sqlite-row.types.ts
@@ -0,0 +1,164 @@
+export type SqlScalar = string | number | bigint | Uint8Array | null;
+export type SqlParams = SqlScalar;
+
+export interface DbSession {
+  readonly run: (sql: string, params?: readonly SqlParams[]) => { readonly changes: number };
+  readonly exec: (sql: string) => void;
+  readonly get: <T>(sql: string, params?: readonly SqlParams[]) => T | null;
+  readonly all: <T>(sql: string, params?: readonly SqlParams[]) => readonly T[];
+}
+
+export interface CountSqlRow {
+  readonly cnt: number;
+}
+
+export interface CorrIdSqlRow {
+  readonly id: string;
+  readonly corr_id: string;
+}
+
+export type IdSqlRow = { readonly id: string };
+
+export interface PermitSqlRow {
+  readonly id: string;
+  readonly root_id: string;
+  readonly token_hash: string;
+  readonly principal: string;
+  readonly taint: string;
+  readonly scope_key: string;
+  readonly rights_json: string;
+  readonly webhook_resource: string | null;
+  readonly turn_budget: number;
+  readonly paused_until: number | null;
+  readonly expires_at: number | null;
+  readonly revoked_at: number | null;
+}
+
+export interface CellSqlRow {
+  readonly cell_type: string;
+  readonly scope_key: string;
+  readonly partition_key: string;
+  readonly schema_ver: number;
+  readonly state_epoch: number;
+  readonly taint: string;
+  readonly json_state: string;
+  readonly status: string;
+  readonly paused_until: number | null;
+  readonly retired_at: number | null;
+  readonly deleted_at: number | null;
+  readonly last_ts: number;
+}
+
+export interface SignalSqlRow {
+  readonly id: string;
+  readonly target: string;
+  readonly target_cell: string | null;
+  readonly payload_ref: string;
+  readonly permit_id: string;
+  readonly root_id: string;
+  readonly scope_key: string;
+  readonly corr_id: string;
+  readonly causation_id: string | null;
+  readonly cancel_key: string | null;
+  readonly deliver_at: number;
+  readonly idempotency_key: string;
+  readonly priority: string;
+  readonly schema_ver: number;
+  readonly precondition_json: string | null;
+  readonly taint: string;
+  readonly attempts: number;
+  readonly leased_until: number | null;
+  readonly status: string;
+  readonly audit_meta_json: string | null;
+}
+
+export interface JournalSqlRow {
+  readonly seq: number;
+  readonly turn_id: string;
+  readonly signal_id: string;
+  readonly corr_id: string;
+  readonly target: string;
+  readonly cell_type: string;
+  readonly partition_key: string;
+  readonly scope_key: string;
+  readonly permit_id: string;
+  readonly audit_meta_json: string | null;
+  readonly input_json: string;
+  readonly pre_state_json: string | null;
+  readonly prefetched_json: string | null;
+  readonly ctx_ts: number;
+  readonly outcome: string;
+  readonly duration_ms: number;
+  readonly attempts: number;
+  readonly budget_spent: number;
+  readonly error_code: string | null;
+  readonly state_diff_json: string | null;
+  readonly effects_json: string;
+  readonly logs_json: string;
+  readonly ingest_ts: number;
+}
+
+export interface IoOutboxSqlRow {
+  readonly id: string;
+  readonly signal_id: string;
+  readonly permit_id: string;
+  readonly resource_id: string;
+  readonly op: string;
+  readonly scope_key: string;
+  readonly req_json: string;
+  readonly reply_to: string;
+  readonly idempotency_key: string;
+  readonly deliver_at: number;
+  readonly attempts: number;
+  readonly leased_until: number | null;
+  readonly http_status: number | null;
+  readonly error_code: string | null;
+  readonly created_at: number;
+  readonly status: string;
+}
+
+export interface BlobSqlRow {
+  readonly sha256: string;
+  readonly bytes: Uint8Array;
+  readonly mime: string;
+  readonly created_at: number;
+}
+
+export interface BlobScopeSqlRow {
+  readonly scope_key: string;
+}
+
+export interface PendingApplySqlRow {
+  readonly id: string;
+  readonly root_id: string;
+  readonly bundle_sha256: string;
+  readonly base_bundle_sha: string | null;
+  readonly env: string;
+  readonly change_class: string;
+  readonly proposed_by: string;
+  readonly created_at: number;
+  readonly status: string;
+}
+
+export interface RuntimeMetaSqlRow {
+  readonly id: number;
+  readonly instance_id: string;
+  readonly write_seq: number;
+  readonly active_bundle_sha: string | null;
+  readonly instance_config_json: string;
+  readonly mirror_epoch: number;
+  readonly mirror_gen: number;
+  readonly heartbeat_ts: number;
+}
+
+export interface BundleSqlRow {
+  readonly bundle_sha256: string;
+  readonly registry_json: string;
+  readonly contracts_dts: string;
+  readonly artifacts_zst: Uint8Array;
+  readonly created_at: number;
+}
+
+export interface SignalIdTargetSqlRow {
+  readonly id: string;
+  readonly target: string;
+  readonly schema_ver: number;
+  readonly payload_ref: string;
+}
+
+export interface StaleSignalSqlRow {
+  readonly id: string;
+  readonly target: string;
+  readonly schema_ver: number;
+}
+
+export interface TransitionGroupSqlRow {
+  readonly target: string;
+  readonly from_status: string | null;
+  readonly to_status: string | null;
+  readonly cnt: number;
+}
+
+export interface TargetCountSqlRow {
+  readonly target: string;
+  readonly cnt: number;
+}
```

```diff
--- a/packages/engine/src/sqlite-row.core.ts
+++ b/packages/engine/src/sqlite-row.core.ts
@@ -24,142 +24,12 @@
+import type { CellSqlRow, IoOutboxSqlRow, JournalSqlRow, PendingApplySqlRow, PermitSqlRow, SignalSqlRow, SqlScalar } from "./sqlite-row.types";
 import type { CellRow, IoOutboxRow, JournalRow, PermitRow, SignalRow } from "./store.types";
 import { SIGNAL_PRIORITIES } from "./store.types";
-
-export type SqlScalar = string | number | bigint | Uint8Array | null;
-export type SqlParams = SqlScalar;
-
-/** Single-row COUNT(*) result shape shared by all count queries. */
-... (delete lines 27-166: all *SqlRow interfaces + comments moved to sqlite-row.types.ts)
-export interface PendingApplySqlRow {
-  ...
-}
```

```typescript
// Replace packages/engine/src/crypto.adapter.ts wholesale (zero node:crypto, zero Buffer, zero aliases, zero comments)
import { encodeBase64PureCore } from "@capcli/protocol";

const PEM_EDGE_RE = /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g;
const HEX_RE = /^[0-9a-fA-F]*$/;

export function sha256HexAdapter(data: string): string {
  return new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");
}

export function sha256BytesAdapter(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function hmacSha256HexAdapter(key: string, message: string): string {
  return new Bun.CryptoHasher("sha256", key).update(message, "utf8").digest("hex");
}

export function hmacSha256BytesAdapter(keyBytes: Uint8Array, message: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher("sha256", keyBytes).update(message, "utf8").digest());
}

export function timingSafeEqBufAdapter(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function encodeBase64Adapter(data: string): string {
  return encodeBase64PureCore(new TextEncoder().encode(data));
}

export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
  return encodeBase64PureCore(bytes);
}

export function decodeBase64Adapter(encoded: string): Uint8Array {
  const bin = atob(encoded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeBase64TextAdapter(encoded: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Adapter(encoded));
}

export function decodeHexAdapter(encoded: string): Uint8Array {
  if (encoded.length % 2 !== 0 || !HEX_RE.test(encoded)) return new Uint8Array();
  const out = new Uint8Array(encoded.length / 2);
  for (let i = 0; i < encoded.length; i += 2) out[i / 2] = Number.parseInt(encoded.slice(i, i + 2), 16);
  return out;
}

export async function verifyEd25519Adapter(publicKey: string, signedPayload: string, signature: Uint8Array): Promise<boolean> {
  try {
    const spki = decodeBase64Adapter(publicKey.replace(PEM_EDGE_RE, ""));
    const key = await crypto.subtle.importKey("spki", new Uint8Array(spki), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, new Uint8Array(signature), new TextEncoder().encode(signedPayload));
  } catch {
    return false;
  }
}
```

```diff
--- a/packages/engine/src/runtime.adapter.ts
+++ b/packages/engine/src/runtime.adapter.ts
@@ -1,4 +1,8 @@
 export function nowMsAdapter(): number {
   return Date.now();
 }
+
+export function parseDateMsAdapter(raw: string): number {
+  return Date.parse(raw);
+}
```

```diff
--- a/packages/engine/src/fs-safe.adapter.ts
+++ b/packages/engine/src/fs-safe.adapter.ts
@@ -1,7 +1,7 @@
 import {
   type Stats,
   closeSync,
-  constants as fsConstants,
+  constants,
   fstatSync,
@@ -16,9 +16,8 @@
 import { ARCHIVE_LIMITS, type SourceArchiveEntry, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";
-import { newUuidAdapter } from "./runtime.adapter";
 
-const O_NOFOLLOW_RDONLY = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
-const O_ATOMIC_CREATE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
-const O_DIR_RDONLY = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;
+const O_NOFOLLOW_RDONLY = constants.O_RDONLY | constants.O_NOFOLLOW;
+const O_ATOMIC_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
+const O_DIR_RDONLY = constants.O_RDONLY | constants.O_DIRECTORY;
@@ -63,3 +62,3 @@
-  const tmp = `${target}.${newUuidAdapter()}.tmp`;
+  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
@@ -80,8 +79,9 @@
   } catch (err) {
     try {
       unlinkSync(tmp);
-    } catch {
-      // temp cleanup is best-effort; the original failure propagates
+    } catch (cleanupErr) {
+      if (!isEnoent(cleanupErr instanceof Error ? cleanupErr : null)) {
+        process.stderr.write(`${JSON.stringify({ event: "tmp_unlink_error", path: tmp })}\n`);
+      }
     }
     throw err;
   }
```

```diff
--- a/packages/engine/src/wal-file.adapter.ts
+++ b/packages/engine/src/wal-file.adapter.ts
@@ -1,4 +1,3 @@
-import { appendFileSync, closeSync, existsSync, constants as fsConstants, openSync, readSync, statSync } from "node:fs";
+import { appendFileSync, closeSync, constants, existsSync, openSync, readSync, statSync } from "node:fs";
 import { createCapcliError } from "@capcli/protocol";
-import { unlinkFileAdapter } from "./fs-safe.adapter";
@@ -12,3 +11,3 @@
-  const fd = openSync(walPath, fsConstants.O_RDONLY);
+  const fd = openSync(walPath, constants.O_RDONLY);
@@ -32,7 +31,2 @@
   appendFileSync(`${dbPath}-wal`, chunkBytes, { mode: 0o600 });
 }
-
-export function unlinkStaleWalSidecarsAdapter(dbPath: string): void {
-  for (const suffix of ["-wal", "-shm"]) {
-    unlinkFileAdapter(`${dbPath}${suffix}`);
-  }
-}
```

```diff
--- a/packages/engine/src/bundle-archive.adapter.ts
+++ b/packages/engine/src/bundle-archive.adapter.ts
@@ -1,4 +1,3 @@
 import { resolve } from "node:path";
 import { assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";
-import { writeFileAtomicAdapter } from "./fs-safe.adapter";
@@ -26,3 +25,7 @@
-export function extractBundleZstAdapter(artifactsZst: Uint8Array, destDir: string): string {
+export function unpackBundleZstAdapter(
+  artifactsZst: Uint8Array,
+  destDir: string,
+): { readonly root: string; readonly files: readonly { readonly filePath: string; readonly bytes: Uint8Array }[] } {
   const raw = new Uint8Array(Bun.zstdDecompressSync(artifactsZst));
   const dec = new TextDecoder("utf-8", { fatal: true });
   const root = resolve(destDir);
+  const files: { readonly filePath: string; readonly bytes: Uint8Array }[] = [];
@@ -40,5 +43,5 @@
-    writeFileAtomicAdapter(`${root}/${safeName}`, raw.subarray(off, off + bodyLen), { mode: 0o600 });
+    files.push({ filePath: `${root}/${safeName}`, bytes: raw.subarray(off, off + bodyLen) });
     off += bodyLen;
   }
-  return root;
+  return { root, files };
 }
@@ -52,6 +55 @@
   return new Uint8Array(Bun.zstdDecompressSync(zstBytes));
 }
-
-export function writeCompressedArchiveFileAdapter(archiveDir: string, filename: string, payloadJson: string): Uint8Array {
-  const compressed = compressBytesZstAdapter(new TextEncoder().encode(payloadJson));
-  writeFileAtomicAdapter(`${archiveDir}/${assertSafeRelativePath(filename)}`, compressed, { mode: 0o600 });
-  return compressed;
-}
```

```diff
--- a/packages/engine/src/worker.adapter.ts
+++ b/packages/engine/src/worker.adapter.ts
@@ -1,4 +1,4 @@
 import { existsSync } from "node:fs";
 import { createCapcliError } from "@capcli/protocol";
-import { readCappedStreamAdapter } from "./stream.adapter";
+import type { ReadCappedStreamFn } from "./engine-registry.types";
@@ -13,7 +13,8 @@
 export async function spawnBunWorkerAdapter(
   workerFile: string,
   mode: "turn" | "upcast",
   stdinJson: string,
   timeoutMs: number,
   maxEgressBytes: number,
+  readCappedStream: ReadCappedStreamFn,
 ): Promise<string> {
@@ -31,6 +32,6 @@
     const [out, err, code] = await Promise.all([
-      readCappedStreamAdapter(proc.stdout, maxEgressBytes, "worker stdout", () => {
+      readCappedStream(proc.stdout, maxEgressBytes, "worker stdout", () => {
         stdoutOverflow = true;
         proc.kill(9);
       }),
-      readCappedStreamAdapter(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
+      readCappedStream(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
       proc.exited,
     ]);
```

```diff
--- a/packages/engine/src/http.adapter.ts
+++ b/packages/engine/src/http.adapter.ts
@@ -10,6 +10,3 @@
 } from "@capcli/protocol";
-import type { EgressFetchRequest, HttpTransportResponse } from "./driver.types";
-import { assertSafeIpLiteralCore } from "./io.core";
-import { nowMsAdapter } from "./runtime.adapter";
-import { readCappedStreamAdapter } from "./stream.adapter";
+import type { EgressFetchRequest, HttpTransportDeps, HttpTransportResponse, ReadCappedStreamFn, WebhookServerDeps } from "./engine-registry.types";
@@ -19,7 +16,12 @@
-const verifyResolvedHost = async (urlStr: string, httpsOnly: boolean, egressHosts?: readonly string[]): Promise<URL> => {
+const verifyResolvedHost = async (
+  urlStr: string,
+  httpsOnly: boolean,
+  assertSafeIp: HttpTransportDeps["assertSafeIp"],
+  egressHosts?: readonly string[],
+): Promise<URL> => {
   const parsed = assertSafeEgressUrlCore(urlStr, { httpsOnly, ...(egressHosts !== undefined ? { egressHosts } : {}) });
   const addrs = await lookup(parsed.hostname, { all: true, verbatim: true });
   if (addrs.length === 0) throw createCapcliError("E_IO_UPSTREAM", `dns empty for ${parsed.hostname}`, "engine");
-  for (const a of addrs) assertSafeIpLiteralCore(a.address);
+  for (const a of addrs) assertSafeIp(a.address);
   return parsed;
 };
@@ -30,17 +32,18 @@
   url: string,
   init: RequestInit,
   maxBytes: number,
+  readCappedStream: ReadCappedStreamFn,
 ): Promise<{ readonly status: number; readonly headers: Record<string, string>; readonly body: string }> => {
   const res = await fetch(url, { ...init, redirect: "manual" });
   const resHeaders: Record<string, string> = {};
   res.headers.forEach((v, k) => {
     resHeaders[k.toLowerCase()] = v;
   });
-  const bytes = await readCappedStreamAdapter(res.body, maxBytes, `response from ${url}`);
+  const bytes = await readCappedStream(res.body, maxBytes, `response from ${url}`);
   return { status: res.status, headers: resHeaders, body: decodeUtf8(bytes) };
 };
 
-export async function fetchWithHardenedRedirectsAdapter(req: EgressFetchRequest): Promise<HttpTransportResponse> {
+export async function fetchWithHardenedRedirectsAdapter(req: EgressFetchRequest, deps: HttpTransportDeps): Promise<HttpTransportResponse> {
   let currUrl = req.url;
   let currMethod = req.method.toUpperCase();
   let currHeaders: Record<string, string> = { ...req.headers };
   let currBody = req.body;
   const maxRedirects = req.maxRedirects ?? MAX_REDIRECTS;
   for (let hop = 0; hop <= maxRedirects; hop += 1) {
-    const parsed = await verifyResolvedHost(currUrl, req.httpsOnly, req.egressHosts);
+    const parsed = await verifyResolvedHost(currUrl, req.httpsOnly, deps.assertSafeIp, req.egressHosts);
     const init: RequestInit = {
       method: currMethod,
       headers: currHeaders,
       signal: AbortSignal.timeout(Math.min(req.timeoutMs, FETCH_TIMEOUT_MS)),
     };
     if (currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD") init.body = currBody;
-    const res = await fetchOnce(parsed.toString(), init, req.maxBytes);
+    const res = await fetchOnce(parsed.toString(), init, req.maxBytes, deps.readCappedStream);
@@ -80,5 +83,6 @@
 export function startBunWebhookServerAdapter(
   addr: string,
-  onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
+  onWebhook: (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>,
   onMetrics: () => string,
+  deps: WebhookServerDeps,
 ): Promise<WebhookServerHandle> {
@@ -94,9 +98,9 @@
         const resourceId = pathname.slice("/webhooks/".length);
         if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
-        const bytes = await readCappedStreamAdapter(req.body, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes, "webhook payload");
+        const bytes = await deps.readCappedStream(req.body, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes, "webhook payload");
         const headers: Record<string, string> = {};
         req.headers.forEach((v, k) => {
           headers[k.toLowerCase()] = v;
         });
-        const input: WebhookIngressInput = { headers, rawBody: decodeUtf8(bytes), nowMs: nowMsAdapter() };
-        const out = onWebhook(resourceId, input);
+        const input: WebhookIngressInput = { headers, rawBody: decodeUtf8(bytes), nowMs: deps.nowMs() };
+        const out = await onWebhook(resourceId, input);
         return Response.json(out.signalId !== undefined ? { signal_id: out.signalId } : { status: out.httpStatus }, {
           status: out.httpStatus,
         });
```

```typescript
// Replace packages/engine/src/vault.adapter.ts wholesale (zero intra-package imports)
import { statSync } from "node:fs";

const VAULT_TTL_MS = 30_000;

interface CachedSecret {
  readonly value: string;
  readonly mtimeMs: number;
  readonly cachedAtMs: number;
}

const CACHE = new Map<string, CachedSecret>();

export function clearVaultCacheAdapter(): void {
  CACHE.clear();
}

export function deleteVaultCacheAdapter(cacheKey: string): void {
  CACHE.delete(cacheKey);
}

export function readVaultEnvAdapter(envKey: string): string | undefined {
  const val = process.env[envKey];
  return val !== undefined && val.length > 0 ? val : undefined;
}

export function readVaultCacheAdapter(
  cacheKey: string,
  filePath: string,
  nowMs: number,
): { readonly hit: true; readonly value: string } | { readonly hit: false; readonly mtimeMs: number } {
  const hit = CACHE.get(cacheKey);
  if (hit !== undefined && nowMs - hit.cachedAtMs < VAULT_TTL_MS) return { hit: true, value: hit.value };
  const mtimeMs = statSync(filePath).mtimeMs;
  if (hit !== undefined && hit.mtimeMs === mtimeMs) {
    CACHE.set(cacheKey, { ...hit, cachedAtMs: nowMs });
    return { hit: true, value: hit.value };
  }
  return { hit: false, mtimeMs };
}

export function writeVaultCacheAdapter(cacheKey: string, value: string, mtimeMs: number, nowMs: number): void {
  CACHE.set(cacheKey, { value, mtimeMs, cachedAtMs: nowMs });
}
```

```diff
--- a/packages/engine/src/s3.adapter.ts
+++ b/packages/engine/src/s3.adapter.ts
@@ -1,19 +1,14 @@
 import { createCapcliError } from "@capcli/protocol";
-import { hmacSha256BytesAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
-import type { S3GetObjectResult, S3SigningCreds } from "./driver.types";
-import { nowMsAdapter } from "./runtime.adapter";
-import { signS3RequestCore } from "./s3-sigv4.core";
+import type { S3AdapterDeps, S3GetObjectResult, S3SigningCreds } from "./engine-registry.types";
 
 const S3_TIMEOUT_MS = 30_000;
 const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
 const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");
 
-const S3_CRYPTO = { sha256Hex: sha256HexAdapter, hmacSha256Bytes: hmacSha256BytesAdapter };
-
 const amzNow = (nowMs: number): string => new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, "");
-const readCreds = (): S3SigningCreds => {
+const readCreds = (nowMs: number): S3SigningCreds => {
   const accessKeyId = process.env["AWS_ACCESS_KEY_ID"] ?? "";
   const secretAccessKey = process.env["AWS_SECRET_ACCESS_KEY"] ?? "";
   if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
     throw createCapcliError("E_MISSING_SECRET", "missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY", "caller");
   }
   return {
     accessKeyId,
     secretAccessKey,
     sessionToken: process.env["AWS_SESSION_TOKEN"],
     region: process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1",
-    amzDate: amzNow(nowMsAdapter()),
+    amzDate: amzNow(nowMs),
   };
 };
@@ -47,57 +42,58 @@
 const signedFetch = (
   method: string,
   httpUrl: string,
   headers: Readonly<Record<string, string>>,
   creds: S3SigningCreds,
+  deps: S3AdapterDeps,
   body?: Uint8Array,
 ): Promise<Response> => {
-  const payloadHash = body !== undefined && body.byteLength > 0 ? sha256BytesAdapter(body) : "";
-  const signed = signS3RequestCore(method, httpUrl, headers, payloadHash, creds, S3_CRYPTO);
+  const payloadHash = body !== undefined && body.byteLength > 0 ? deps.sha256Bytes(body) : "";
+  const signed = deps.signRequest(method, httpUrl, headers, payloadHash, creds);
   const init: RequestInit = { method, headers: signed, signal: AbortSignal.timeout(S3_TIMEOUT_MS) };
   if (body !== undefined && method !== "GET" && method !== "HEAD") init.body = new Uint8Array(body);
   return fetch(httpUrl, init);
 };
 
-export async function s3PutObjectAdapter(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<string | null> {
-  const creds = readCreds();
+export async function s3PutObjectAdapter(
+  url: string,
+  headers: Readonly<Record<string, string>>,
+  body: Uint8Array,
+  deps: S3AdapterDeps,
+): Promise<string | null> {
+  const creds = readCreds(deps.nowMs());
   const { httpUrl } = resolveS3Url(url, creds.region);
-  const res = await signedFetch("PUT", httpUrl, headers, creds, body);
+  const res = await signedFetch("PUT", httpUrl, headers, creds, deps, body);
   await res.body?.cancel().catch(() => undefined);
   assertS3Ok(res.status, "PUT");
   return res.headers.get("etag");
 }
 
-export async function s3GetObjectAdapter(url: string, headers: Readonly<Record<string, string>> = {}): Promise<S3GetObjectResult | null> {
-  const creds = readCreds();
+export async function s3GetObjectAdapter(
+  url: string,
+  headers: Readonly<Record<string, string>>,
+  deps: S3AdapterDeps,
+): Promise<S3GetObjectResult | null> {
+  const creds = readCreds(deps.nowMs());
   const { httpUrl } = resolveS3Url(url, creds.region);
-  const res = await signedFetch("GET", httpUrl, headers, creds);
+  const res = await signedFetch("GET", httpUrl, headers, creds, deps);
   if (res.status === 404) {
     await res.body?.cancel().catch(() => undefined);
     return null;
   }
   assertS3Ok(res.status, "GET");
   return { bytes: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") };
 }
 
-export async function s3DeleteObjectAdapter(url: string): Promise<void> {
-  const creds = readCreds();
+export async function s3DeleteObjectAdapter(url: string, deps: S3AdapterDeps): Promise<void> {
+  const creds = readCreds(deps.nowMs());
   const { httpUrl } = resolveS3Url(url, creds.region);
-  const res = await signedFetch("DELETE", httpUrl, {}, creds);
+  const res = await signedFetch("DELETE", httpUrl, {}, creds, deps);
   await res.body?.cancel().catch(() => undefined);
   if (res.status !== 404) assertS3Ok(res.status, "DELETE");
 }
 
-export async function s3ListKeysAdapter(prefixUrl: string): Promise<readonly string[]> {
-  const creds = readCreds();
+export async function s3ListKeysAdapter(prefixUrl: string, deps: S3AdapterDeps): Promise<readonly string[]> {
+  const creds = readCreds(deps.nowMs());
   const { httpUrl, schemePrefix, key: prefix } = resolveS3Url(prefixUrl, creds.region);
   const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
   const keys: string[] = [];
   let token: string | undefined;
   for (;;) {
     const listUrl = new URL(baseUrl);
     listUrl.searchParams.set("list-type", "2");
     listUrl.searchParams.set("prefix", prefix);
     if (token !== undefined) listUrl.searchParams.set("continuation-token", token);
-    const res = await signedFetch("GET", listUrl.toString(), {}, creds);
+    const res = await signedFetch("GET", listUrl.toString(), {}, creds, deps);
     assertS3Ok(res.status, "LIST");
     const xml = await res.text();
     for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(`${schemePrefix}${unescXml(m[1])}`);
     const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
     token = truncated
       ? (() => {
           const raw = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
           return raw === undefined ? undefined : unescXml(raw);
         })()
       : undefined;
     if (!truncated || token === undefined) break;
   }
   return keys.sort();
 }
```

```typescript
// Replace packages/engine/src/sqlite-pool.adapter.ts wholesale (seals bun:sqlite inside this adapter; zero *.core imports)
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
import type { BootPragmaSnapshot } from "./driver.types";
import type { DbSession, SqlParams, SqlScalar } from "./sqlite-row.types";

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();

const getPair = (store: EngineStoreHandle): DbPair => {
  const pair = POOLS.get(store);
  if (pair === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
  return pair;
};

const toDbSession = (db: Database): DbSession => ({
  run: (sql, params = []) => ({ changes: db.run(sql, [...params]).changes }),
  exec: (sql) => db.exec(sql),
  get: <T>(sql: string, params: readonly SqlParams[] = []): T | null => db.query<T, SqlParams[]>(sql).get(...params),
  all: <T>(sql: string, params: readonly SqlParams[] = []): readonly T[] => db.query<T, SqlParams[]>(sql).all(...params),
});

export function withEngineDb<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(toDbSession(pair.ro));
  if (mode === "rw") return fn(toDbSession(pair.rw));
  return pair.rw.transaction(() => fn(toDbSession(pair.rw))).immediate();
}

export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: DbSession) => T): T {
  return withEngineDb(store, "immediate", fn);
}

export function countRows(db: DbSession, sql: string, params: readonly SqlParams[] = []): number {
  const row = db.get<{ cnt: number }>(sql, params);
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `count query returned no row: ${sql}`, "engine");
  return row.cnt;
}

export function bumpWriteSeq(db: DbSession): void {
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
}

export function activeRegistryJson(db: DbSession): string | null {
  const row = db.get<{ registry_json: string | null }>(
    "SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row === null ? null : row.registry_json;
}

export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
  return withEngineDb(store, "rw", (db) => {
    const jm = db.get<{ journal_mode: SqlScalar }>("PRAGMA journal_mode")?.journal_mode ?? null;
    const sync = db.get<{ synchronous: SqlScalar }>("PRAGMA synchronous")?.synchronous ?? null;
    const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version ?? null;
    if (typeof jm !== "string" || typeof sync !== "number" || typeof ver !== "number") {
      throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite boot pragmas", "engine");
    }
    return { journalMode: jm, synchronous: sync, userVersion: ver };
  });
}

export function openEngineDbAdapter(dbPath: string): EngineStoreHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const rw = new Database(dbPath, { create: true });
  rw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const ver = rw.query<{ user_version: SqlScalar }, []>("PRAGMA user_version").get();
  if (ver !== null && ver.user_version === 0) rw.exec(`PRAGMA user_version = ${FROZEN_LIMITS.DB_SCHEMA_VERSION};`);
  const ro = new Database(dbPath, { readonly: true });
  ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
  const handle: EngineStoreHandle = {
    dbPath,
    close: () => {
      const pair = POOLS.get(handle);
      if (pair === undefined) return;
      POOLS.delete(handle);
      pair.ro.close();
      pair.rw.close();
    },
  };
  POOLS.set(handle, { rw, ro });
  return handle;
}

export function vacuumIntoFileAdapter(store: EngineStoreHandle, destDir: string, filePath: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  withEngineDb(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
}

export function stageVerifiedSnapshotCopyAdapter(snapshotPath: string, tmpPath: string): void {
  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
  const check = new Database(snapshotPath, { readonly: true });
  try {
    const row = check.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row === null || row.integrity_check !== "ok")
      throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  copyFileSync(snapshotPath, tmpPath);
}

export function renameSnapshotFileAdapter(tmpPath: string, dbPath: string): void {
  renameSync(tmpPath, dbPath);
}

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

export function readDbInstanceIdAdapter(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ instance_id: string }, []>("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing runtime_meta", "engine");
    return row.instance_id;
  } finally {
    db.close();
  }
}
```

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -32,7 +32,7 @@
-const parseRetryAfterMs = (header: string | null, nowMs: number): number => {
+const parseRetryAfterMs = (header: string | null, nowMs: number, parseHttpDate: (raw: string) => number): number => {
   if (header === null || header.trim().length === 0) return 5_000;
   const secs = Number(header);
-  const raw = Number.isFinite(secs) ? secs * 1_000 : Date.parse(header) - nowMs;
+  const raw = Number.isFinite(secs) ? secs * 1_000 : parseHttpDate(header) - nowMs;
   return Number.isFinite(raw) ? Math.max(1_000, Math.min(300_000, Math.round(raw))) : 5_000;
 };
@@ -103,18 +103,19 @@
 export function classifyIoResponseCore(
   status: number,
   delivery: IoDeliveryMode,
   nowMs: number,
   retryAfterHeader: string | null,
+  parseHttpDate: (raw: string) => number = () => Number.NaN,
 ): IoExecutionResult {
   if (status >= 200 && status < 300) return { status: "done", http_status: status };
   if (status === 429)
     return {
       status: "retry",
       http_status: status,
       error_code: "E_IO_RATE_LIMIT",
-      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs),
+      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
     };
   if (status >= 500) {
     if (delivery === "at_most_once") return { status: "ambiguous", http_status: status, error_code: "E_IO_AMBIGUOUS" };
     return {
       status: "retry",
       http_status: status,
       error_code: "E_IO_UPSTREAM",
-      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs),
+      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
     };
   }
```

```diff
--- a/packages/engine/src/privacy.core.ts
+++ b/packages/engine/src/privacy.core.ts
@@ -43,12 +43,14 @@
+const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
+  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
+  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
+  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
+  return value;
+};
+
 const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string, hmac: HmacFn): JcsValue => {
   if (schema === null || value === null) return value;
-  if (schema.meta.pii) {
-    const h = hmac(seed, `${path}\0${canonicalizeJcs(value)}`);
-    if (typeof value === "string") return `pii_${h.slice(0, 12)}`;
-    if (typeof value === "number") return Number.parseInt(h.slice(0, 8), 16) % 1_000_000;
-    if (typeof value === "boolean") return (Number.parseInt(h.slice(0, 2), 16) & 1) === 1;
-    return value;
-  }
+  if (schema.meta.pii) return synthPiiScalar(value, hmac(seed, `${path}\0${canonicalizeJcs(value)}`));
   if (schema.kind === "optional" || schema.kind === "nullable") return synthAt(value, schema.inner, seed, path, hmac);
```

```typescript
// Replace packages/engine/src/json-schema.core.ts wholesale (zero new Set, dispatch map, <= 12 branches/fn)
import { type JcsValue, type SchemaNode, type SchemaPrimitiveKind, isPlainObject } from "@capcli/protocol";

const IO_REPLY_KEYS: readonly string[] = Object.freeze(["ok", "data", "error_code", "http_status", "io_id"]);
const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: JcsValue) => boolean>> = {
  string: (v) => typeof v === "string",
  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
  boolean: (v) => typeof v === "boolean",
};

const validateObject = (node: Extract<SchemaNode, { readonly kind: "object" }>, value: JcsValue, path: string): readonly string[] => {
  if (!isPlainObject(value)) return [`${path}: expected object`];
  if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
  const errs: string[] = [];
  for (const k of node.required) if (!Object.hasOwn(value, k)) errs.push(`${path}.${k}: missing required field`);
  for (const k of Object.keys(value)) {
    if (!Object.hasOwn(node.properties, k)) {
      errs.push(`${path}.${k}: unexpected field`);
      continue;
    }
    const prop = node.properties[k];
    if (prop !== undefined) errs.push(...validateAt(prop, value[k] ?? null, `${path}.${k}`));
  }
  return errs;
};

const validateIoReply = (value: JcsValue, path: string): readonly string[] => {
  if (!isPlainObject(value)) return [`${path}: expected io_reply object`];
  if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
  const errs: string[] = typeof value["ok"] === "boolean" ? [] : [`${path}.ok: expected boolean`];
  if (value["error_code"] !== undefined && typeof value["error_code"] !== "string") errs.push(`${path}.error_code: expected string`);
  if (value["io_id"] !== undefined && typeof value["io_id"] !== "string") errs.push(`${path}.io_id: expected string`);
  if (value["http_status"] !== undefined && (typeof value["http_status"] !== "number" || !Number.isFinite(value["http_status"]))) {
    errs.push(`${path}.http_status: expected number`);
  }
  for (const k of Object.keys(value)) if (!IO_REPLY_KEYS.includes(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
  return errs;
};

const VALIDATORS: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, value: JcsValue, path: string) => readonly string[]>> = {
  primitive: (n, v, p) => (n.kind === "primitive" && PRIMITIVE_CHECKS[n.primitive](v) ? [] : [`${p}: expected primitive`]),
  enum: (n, v, p) => (n.kind === "enum" && !Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
  literal: (n, v, p) => (n.kind === "literal" && !Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal`]),
  optional: (n, v, p) => (n.kind !== "optional" || v === undefined ? [] : validateAt(n.inner, v, p)),
  nullable: (n, v, p) => (n.kind !== "nullable" || v === null ? [] : validateAt(n.inner, v, p)),
  array: (n, v, p) =>
    n.kind === "array" && Array.isArray(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`)) : [`${p}: expected array`],
  object: (n, v, p) => (n.kind === "object" ? validateObject(n, v, p) : []),
  io_reply: (_n, v, p) => validateIoReply(v, p),
};

const validateAt = (node: SchemaNode, value: JcsValue, path: string): readonly string[] => VALIDATORS[node.kind](node, value, path);

export const validateSchemaNodeCore = (node: SchemaNode, value: JcsValue): readonly string[] => validateAt(node, value, "$");
```

```diff
--- a/packages/engine/src/s3-sigv4.core.ts
+++ b/packages/engine/src/s3-sigv4.core.ts
@@ -5,3 +5,2 @@
 const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");
 
-/** Pure SigV4 signing core (injected hash/HMAC adapters; zero env/HTTP I/O). */
 export function signS3RequestCore(
```

```diff
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -43,10 +43,16 @@
+const formatCursor = (raw: JcsObject[string] | undefined): string | null => {
+  if (typeof raw === "string") return raw;
+  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
+  return null;
+};
+
 export function buildViewPaginationCore(
   rows: readonly JcsObject[],
   limit: number,
   keyCol: string,
 ): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
   if (!Number.isInteger(limit) || limit <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "view limit must be positive int", "caller");
   const hasMore = rows.length > limit;
   const items = hasMore ? rows.slice(0, limit) : rows;
   const raw = hasMore ? items[items.length - 1]?.[keyCol] : undefined;
-  const nextCursor = typeof raw === "string" ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : null;
-  return { items, pagination: { has_more: hasMore, next_cursor: nextCursor } };
+  return { items, pagination: { has_more: hasMore, next_cursor: formatCursor(raw) } };
 }
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,4 +1,5 @@
 import {
   AWAITING_APPROVAL_STATUS,
+  DIAGNOSTIC_CODE_PERMIT_INVALID,
   type AuthenticatedPermit,
@@ -65,20 +66,20 @@
 export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
-  if (!ctx.bearerToken) throw createCapcliError("E_PERMIT_INVALID", "missing permit token", "caller");
+  if (!ctx.bearerToken) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing permit token", "caller");
   ...
 }
 export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
-  if (row === null) throw createCapcliError("E_PERMIT_INVALID", `missing ${label}`, "caller");
+  if (row === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `missing ${label}`, "caller");
   if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", `${label} revoked`, "caller");
-  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError("E_PERMIT_INVALID", `${label} expired`, "caller");
+  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `${label} expired`, "caller");
@@ -126,38 +127,36 @@
+const isApprovalGateMatch = (cell: CellRow, state: JcsObject, gateId: string): boolean =>
+  gateId === `${cell.cell_type}:${cell.partition_key}` || gateId === cell.partition_key || state["gate_id"] === gateId;
+
+const buildGateCandidate = (cell: CellRow, registry: RegistryJson, gateId: string, note?: string) => {
+  const entry = registry.cells[cell.cell_type];
+  if (entry === undefined) return null;
+  const msgHit = Object.entries(entry.messages).find(
+    ([name, spec]) =>
+      name === "approve" ||
+      (entry.transitions[name] ?? spec.transitions ?? []).some(([from, to]) => from === AWAITING_APPROVAL_STATUS && to === "approved"),
+  );
+  if (msgHit === undefined) return null;
+  const [msgName, msgSpec] = msgHit;
+  const partBy = entry.concurrency.mode === "partitioned" ? entry.concurrency.partition_by : null;
+  const candidates: Record<string, JcsValue> = {
+    gate_id: gateId,
+    ...(partBy !== null ? { [partBy]: cell.partition_key } : {}),
+    ...(note !== undefined ? { note } : {}),
+  };
+  const schema = msgSpec.schema;
+  const payload =
+    schema.kind === "object"
+      ? Object.fromEntries(Object.entries(candidates).filter(([k]) => Object.hasOwn(schema.properties, k)))
+      : candidates;
+  return {
+    target: `${cell.cell_type}:${cell.partition_key}.${msgName}`,
+    payload,
+    expectedEpoch: cell.state_epoch,
+    scopeKey: cell.scope_key,
+    requireRight: msgSpec.require_right ?? `emit:${cell.cell_type}.${msgName}`,
+  };
+};
+
 export function findMatchingApprovalGateCore(
   cells: readonly CellRow[],
   gateId: string,
   registry: RegistryJson | null,
   note?: string,
-): ... {
+): ReturnType<typeof buildGateCandidate> {
   if (registry === null) return null;
   for (const cell of cells) {
     if (cell.deleted_at !== null || cell.status !== "active") continue;
     const state = parseJcs(cell.json_state);
-    if (!isJcsObject(state) || state["status"] !== AWAITING_APPROVAL_STATUS) continue;
-    if (gateId !== `${cell.cell_type}:${cell.partition_key}` && gateId !== cell.partition_key && state["gate_id"] !== gateId) continue;
-    ...
+    if (!isJcsObject(state) || state["status"] !== AWAITING_APPROVAL_STATUS || !isApprovalGateMatch(cell, state, gateId)) continue;
+    const hit = buildGateCandidate(cell, registry, gateId, note);
+    if (hit !== null) return hit;
   }
   return null;
 }
```

```typescript
// Replace packages/engine/src/webhook.core.ts wholesale (DIAGNOSTIC_CODE_PERMIT_INVALID, async Ed25519, dispatch map, <= 10 branches/fn)
import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type JcsObject,
  type JcsValue,
  type WebhookScheme,
  createCapcliError,
  getDotPath,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";

const hdr = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};

export interface WebhookCryptoDeps {
  readonly hmacSha256Hex: (key: string, message: string) => string;
  readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array;
  readonly timingSafeEqBuf: (a: Uint8Array, b: Uint8Array) => boolean;
  readonly decodeBase64: (encoded: string) => Uint8Array;
  readonly decodeHex: (encoded: string) => Uint8Array;
  readonly verifyEd25519: (publicKey: string, signedPayload: string, signature: Uint8Array) => Promise<boolean>;
}

const utf8Bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const assertTs = (rawTs: string, toleranceSeconds: number, nowMs: number): void => {
  const ts = Number(rawTs);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1_000 - ts) > toleranceSeconds) {
    throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "webhook timestamp outside tolerance", "caller");
  }
};

const stripeParts = (sigHdr: string): { readonly ts: string; readonly v1s: readonly string[] } => {
  let ts = "";
  const v1s: string[] = [];
  for (const part of sigHdr.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") ts = v;
    else if (k === "v1" && v.length > 0) v1s.push(v);
  }
  return { ts, v1s };
};

const getPath = (obj: JcsObject, pathExpr: string): JcsValue | undefined => {
  const hit = getDotPath(obj, pathExpr.replace(/^\$\./, ""));
  return hit.found ? hit.value : undefined;
};

const coerceKey = (val: JcsValue | undefined): string | undefined => {
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return undefined;
};

export function buildWebhookSignaturePayloadCore(scheme: WebhookScheme, headers: Readonly<Record<string, string>>, rawBody: string): string {
  if (scheme === "hmac_sha256") return rawBody;
  if (scheme === "stripe_v1") {
    const { ts } = stripeParts(hdr(headers, "stripe-signature"));
    if (ts.length === 0) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing stripe timestamp", "caller");
    return `${ts}.${rawBody}`;
  }
  if (scheme === "rfc_standard") {
    const id = hdr(headers, "webhook-id");
    const ts = hdr(headers, "webhook-timestamp");
    if (id.length === 0 || ts.length === 0) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing standard webhook headers", "caller");
    return `${id}.${ts}.${rawBody}`;
  }
  const ts = hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp");
  if (ts.length === 0) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing ed25519 timestamp", "caller");
  return `${ts}.${rawBody}`;
}

export function extractWebhookFieldsCore(
  rawBody: string,
  scopeKey?: string,
  scopeKeyFrom?: string,
  partitionKeyFrom?: string,
  payloadMap?: Readonly<Record<string, string>>,
): { readonly scopeKey: string; readonly partitionKey?: string | undefined; readonly payload: JcsObject } {
  const parsed = parseJcs(rawBody);
  if (!isJcsObject(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "webhook body must be JSON object", "caller");
  const fromScope = scopeKeyFrom !== undefined ? coerceKey(getPath(parsed, scopeKeyFrom)) : undefined;
  const partitionKey = partitionKeyFrom !== undefined ? coerceKey(getPath(parsed, partitionKeyFrom)) : undefined;
  const payload: JcsObject =
    payloadMap !== undefined
      ? Object.fromEntries(Object.entries(payloadMap).map(([outK, srcPath]) => [outK, getPath(parsed, srcPath) ?? null]))
      : parsed;
  return { scopeKey: scopeKey ?? fromScope ?? "", ...(partitionKey !== undefined ? { partitionKey } : {}), payload };
}

type SchemeVerifier = (
  headers: Readonly<Record<string, string>>,
  signedPayload: string,
  secrets: readonly string[],
  toleranceSeconds: number,
  nowMs: number,
  deps: WebhookCryptoDeps,
) => Promise<boolean> | boolean;

const SCHEME_VERIFIERS: Readonly<Record<WebhookScheme, SchemeVerifier>> = {
  hmac_sha256: (headers, signedPayload, secrets, _tol, _now, deps) => {
    const given = (hdr(headers, "x-hub-signature-256") || hdr(headers, "x-signature") || hdr(headers, "webhook-signature"))
      .replace(/^sha256=/i, "")
      .toLowerCase();
    if (given.length === 0) return false;
    const givenBytes = deps.decodeHex(given);
    return secrets.some((s) => deps.timingSafeEqBuf(deps.hmacSha256Bytes(utf8Bytes(s), signedPayload), givenBytes));
  },
  stripe_v1: (headers, signedPayload, secrets, tol, now, deps) => {
    const { ts, v1s } = stripeParts(hdr(headers, "stripe-signature"));
    assertTs(ts, tol, now);
    return secrets.some((s) => {
      const exp = utf8Bytes(deps.hmacSha256Hex(s, signedPayload));
      return v1s.some((v) => deps.timingSafeEqBuf(exp, utf8Bytes(v.toLowerCase())));
    });
  },
  rfc_standard: (headers, signedPayload, secrets, tol, now, deps) => {
    assertTs(hdr(headers, "webhook-timestamp"), tol, now);
    const sigs = hdr(headers, "webhook-signature").split(/\s+/).filter((p) => p.startsWith("v1,")).map((p) => p.slice(3));
    if (sigs.length === 0) return false;
    return secrets.some((s) => {
      const exp = deps.hmacSha256Bytes(deps.decodeBase64(s.replace(/^whsec_/, "")), signedPayload);
      return sigs.some((sig) => deps.timingSafeEqBuf(exp, deps.decodeBase64(sig)));
    });
  },
  ed25519: async (headers, signedPayload, secrets, tol, now, deps) => {
    assertTs(hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp"), tol, now);
    const rawSig = hdr(headers, "x-signature-ed25519") || hdr(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBytes = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? deps.decodeHex(rawSig) : deps.decodeBase64(rawSig);
    for (const pub of secrets) if (await deps.verifyEd25519(pub, signedPayload, sigBytes)) return true;
    return false;
  },
};

export async function assertWebhookSignatureCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  signedPayload: string,
  secrets: readonly string[],
  toleranceSeconds: number,
  nowMs: number,
  deps: WebhookCryptoDeps,
): Promise<void> {
  if (secrets.length === 0) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing webhook secret", "caller");
  const ok = await SCHEME_VERIFIERS[scheme](headers, signedPayload, secrets, toleranceSeconds, nowMs, deps);
  if (!ok) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "invalid webhook signature", "caller");
}

export function formatWebhookTargetCore(baseTarget: string, partitionKey?: string): string {
  if (partitionKey === undefined || partitionKey.length === 0) return baseTarget;
  const p = parseSignalTarget(baseTarget);
  return p.kind === "cell" && p.partitionKey === undefined ? `${p.cellId}:${partitionKey}.${p.msgName}` : baseTarget;
}
```

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -79,48 +79,43 @@
+const isValidMaxWorkers = (value: JcsValue | undefined): value is number =>
+  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 64;
+
+const parseEndpoints = (raw: JcsValue | undefined): Readonly<Record<string, { readonly baseUrl: string; readonly egressHosts: readonly string[] }>> => {
+  if (!isJcsObject(raw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
+  const endpoints: Record<string, { readonly baseUrl: string; readonly egressHosts: readonly string[] }> = {};
+  for (const [k, v] of Object.entries(raw)) {
+    if (!isJcsObject(v) || typeof v["baseUrl"] !== "string" || !Array.isArray(v["egressHosts"])) {
+      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
+    }
+    if (!v["egressHosts"].every((h): h is string => typeof h === "string")) {
+      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
+    }
+    endpoints[k] = { baseUrl: v["baseUrl"], egressHosts: v["egressHosts"] };
+  }
+  return endpoints;
+};
+
 export function parseRuntimeInstanceConfigCore(instanceConfigJson: string): InstanceConfig {
   const obj = parseJcs(instanceConfigJson);
   if (!isJcsObject(obj)) throw createCapcliError("E_SCHEMA_DRIFT", "instance config must be object", "engine");
   const env = typeof obj["env"] === "string" ? pickOneOf(RUNTIME_ENVS, obj["env"]) : undefined;
   const topology = typeof obj["topology_mode"] === "string" ? pickOneOf(TOPOLOGY_MODES, obj["topology_mode"]) : undefined;
   const archive = typeof obj["journal_archive_mode"] === "string" ? pickOneOf(ARCHIVE_MODES, obj["journal_archive_mode"]) : undefined;
   const simObj = obj["sim"];
   const simMode = isJcsObject(simObj) && typeof simObj["mode"] === "string" ? pickOneOf(SIM_MODES, simObj["mode"]) : undefined;
   const vault = obj["vault"];
-  const endpointsObj = obj["endpoints"];
   const maxWorkers = obj["max_workers"];
-  if (
-    env === undefined ||
-    topology === undefined ||
-    archive === undefined ||
-    simMode === undefined ||
-    typeof obj["mirror_sync"] !== "boolean" ||
-    !isJcsObject(vault) ||
-    typeof vault["backend"] !== "string" ||
-    !isJcsObject(endpointsObj) ||
-    typeof maxWorkers !== "number" ||
-    !Number.isInteger(maxWorkers) ||
-    maxWorkers < 1 ||
-    maxWorkers > 64
-  ) {
+  if (env === undefined || topology === undefined || archive === undefined || simMode === undefined || typeof obj["mirror_sync"] !== "boolean") {
     throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
   }
-  const endpoints: Record<string, { readonly baseUrl: string; readonly egressHosts: readonly string[] }> = {};
-  ...
+  if (!isJcsObject(vault) || typeof vault["backend"] !== "string" || !isValidMaxWorkers(maxWorkers)) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
+  }
   return {
     env,
     mirror_sync: obj["mirror_sync"],
     topology_mode: topology,
     journal_archive_mode: archive,
     sim: { mode: simMode },
-    endpoints,
+    endpoints: parseEndpoints(obj["endpoints"]),
     vault: { backend: vault["backend"] },
     max_workers: maxWorkers,
   };
 }
```
(Add `type JcsValue` to imports in `packages/engine/src/store.core.ts`.)

Ready for **Part 4/7** (`@capcli/engine`: `registry*.core.ts` + `dispatch*.core.ts`).


### Part 4/7 — `@capcli/engine` `registry*.core.ts` + `dispatch*.core.ts`

```typescript
// NEW: packages/engine/src/registry-schema.core.ts
import {
  type EndpointRef,
  type JcsObject,
  type JcsValue,
  type SchemaLiteral,
  type SchemaMeta,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type VaultRef,
  createCapcliError,
  isEndpointRef,
  isJcsObject,
  isPlainObject,
  isVaultRef,
  pickOneOf,
  reqPlainObj,
  reqStr,
} from "@capcli/protocol";

const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const META_BOOL_KEYS: readonly ("pii" | "secret" | "volatile" | "noise" | "indexed")[] = ["pii", "secret", "volatile", "noise", "indexed"];
const META_STR_KEYS: readonly ("refCell" | "doc")[] = ["refCell", "doc"];

export const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
  Object.entries(reqPlainObj(rec, key)).map(([k, v]) => {
    if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key}.${k} must be a plain object`);
    return [k, v];
  });

export const reqObjArr = (rec: JcsObject, key: string): readonly JcsObject[] => {
  const v = rec[key];
  if (!Array.isArray(v) || !v.every(isPlainObject)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be object[]`);
  return v;
};

export const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!isVaultRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
  return raw;
};

export const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
  const raw = reqStr(rec, key);
  if (!isEndpointRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
  return raw;
};

const reqPrimitive = (v: string): SchemaPrimitiveKind => {
  const hit = pickOneOf(SCHEMA_PRIMITIVES, v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${v}`, "engine");
  return hit;
};

const isSchemaLit = (item: JcsValue): item is SchemaLiteral =>
  typeof item === "string" || typeof item === "number" || typeof item === "boolean";

const decodeMeta = (v: JcsValue | undefined): SchemaMeta => {
  if (!isJcsObject(v)) return {};
  const out: { pii?: boolean; secret?: boolean; volatile?: boolean; noise?: boolean; indexed?: boolean; refCell?: string; doc?: string } = {};
  for (const k of META_BOOL_KEYS) if (typeof v[k] === "boolean") out[k] = v[k];
  for (const k of META_STR_KEYS) if (typeof v[k] === "string") out[k] = v[k];
  return out;
};

const reqInnerNode = (v: JcsObject, key: string, label: string): SchemaNode => {
  const inner = v[key];
  if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema ${label}`, "engine");
  return decodeSchemaNode(inner);
};

const decodeEnumNode = (v: JcsObject): SchemaNode => {
  const rawValues = v["values"];
  if (!Array.isArray(rawValues) || rawValues.length === 0 || !rawValues.every(isSchemaLit)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
  }
  const [head, ...tail] = rawValues;
  if (head === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
  return { kind: "enum", values: [head, ...tail], meta: decodeMeta(v["meta"]) };
};

const decodeObjectNode = (v: JcsObject): SchemaNode => {
  const propsRaw = v["properties"];
  const requiredRaw = v["required"];
  if (!isJcsObject(propsRaw) || !Array.isArray(requiredRaw) || !requiredRaw.every((r): r is string => typeof r === "string")) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object", "engine");
  }
  const properties: Record<string, SchemaNode> = {};
  for (const [k, prop] of Object.entries(propsRaw)) {
    if (prop === undefined || prop === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object property", "engine");
    properties[k] = decodeSchemaNode(prop);
  }
  return { kind: "object", properties, required: requiredRaw, additionalProperties: false, meta: decodeMeta(v["meta"]) };
};

const SCHEMA_DECODERS: Readonly<Record<string, (v: JcsObject) => SchemaNode>> = {
  primitive: (v) => {
    const raw = v["primitive"];
    if (typeof raw !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${String(raw)}`, "engine");
    return { kind: "primitive", primitive: reqPrimitive(raw), meta: decodeMeta(v["meta"]) };
  },
  enum: decodeEnumNode,
  literal: (v) => {
    const value = v["value"];
    if (value === undefined || value === null || !isSchemaLit(value)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema literal", "engine");
    return { kind: "literal", value, meta: decodeMeta(v["meta"]) };
  },
  array: (v) => ({ kind: "array", items: reqInnerNode(v, "items", "array"), meta: decodeMeta(v["meta"]) }),
  object: decodeObjectNode,
  optional: (v) => ({ kind: "optional", inner: reqInnerNode(v, "inner", "optional"), meta: decodeMeta(v["meta"]) }),
  nullable: (v) => ({ kind: "nullable", inner: reqInnerNode(v, "inner", "nullable"), meta: decodeMeta(v["meta"]) }),
  io_reply: (v) => {
    const resource = v["resource"];
    const op = v["op"];
    if (typeof resource !== "string" || typeof op !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt io_reply schema", "engine");
    return { kind: "io_reply", resource, op, meta: decodeMeta(v["meta"]) };
  },
};

export function decodeSchemaNode(v: JcsValue): SchemaNode {
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "schema node must be object", "engine");
  const kind = v["kind"];
  const decoder = typeof kind === "string" && Object.hasOwn(SCHEMA_DECODERS, kind) ? SCHEMA_DECODERS[kind] : undefined;
  if (decoder === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema kind ${String(kind)}`, "engine");
  return decoder(v);
}

export const reqSchema = (rec: JcsObject, key: string): SchemaNode => {
  const v = rec[key];
  if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} is required`);
  return decodeSchemaNode(v);
};

export const optSchema = (rec: JcsObject, key: string): SchemaNode | null =>
  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);
```

```typescript
// NEW: packages/engine/src/registry-decode.core.ts
import {
  AUTH_TYPES,
  type CellConcurrency,
  type CellLifecycle,
  type CellMessageManifest,
  type CellSubscribeManifest,
  DELIVERY_MODES,
  EFFECT_KINDS,
  type ExpectedEffectSpec,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryRefEdge,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type ResourceOpSpec,
  type ResourceSpec,
  TAINT_VALUES,
  type TransitionPair,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  createCapcliError,
  isPlainObject,
  optEnum,
  optNum,
  optStr,
  reqBool,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { optSchema, reqEndpointRef, reqObjArr, reqRecordOf, reqSchema, toVaultRef } from "./registry-schema.core";

const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const decodeConcurrency = (rec: JcsObject): CellConcurrency => {
  const raw = reqPlainObj(rec, "concurrency");
  const mode = reqStr(raw, "mode");
  if (mode === "stateless" || mode === "singleton") return { mode };
  if (mode === "partitioned") return { mode, partition_by: reqStr(raw, "partition_by") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "concurrency.mode must be stateless|singleton|partitioned");
};

const decodeLifecycle = (rec: JcsObject): CellLifecycle => {
  const raw = rec["lifecycle"];
  if (raw === undefined || raw === null) return { mode: "permanent" };
  if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle must be a plain object");
  const mode = reqStr(raw, "mode");
  if (mode === "permanent") return { mode };
  if (mode === "ephemeral") return { mode, ttl_ms: reqNonNegInt(raw, "ttl_ms") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle.mode must be permanent|ephemeral");
};

const decodeTransitions = (value: JcsValue | undefined, label: string): readonly TransitionPair[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be transition array`);
  return value.map((pair): TransitionPair => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")
      throw createCapcliError("E_CONTRACT_VIOLATION", `${label} entries must be [string, string]`);
    return [pair[0], pair[1]];
  });
};

const decodePrefetch = (raw: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> =>
  Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `prefetch.${k} must be object`);
      return [k, { view_id: reqStr(v, "view_id") }];
    }),
  );

const decodeIndexes = (rec: JcsObject): readonly (string | readonly string[])[] => {
  const v = rec["indexes"];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw createCapcliError("E_CONTRACT_VIOLATION", "indexes must be array");
  return v.map((entry): string | readonly string[] => {
    if (typeof entry === "string") return entry;
    if (Array.isArray(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
    throw createCapcliError("E_CONTRACT_VIOLATION", "indexes entries must be string | string[]");
  });
};

const decodeFixturePrefetch = (raw: JcsValue | undefined): RegistryFixtureEntry["prefetched"] => {
  if (!isPlainObject(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v) || !Array.isArray(v["items"]) || !v["items"].every(isPlainObject))
        throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k}.items must be object[]`);
      return [k, { items: v["items"] }];
    }),
  );
};

const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
  const schemaVer = optNum(raw, "schema_ver");
  const taint = optEnum(raw, "taint", TAINT_VALUES);
  const ts = optNum(raw, "ts");
  const payload = raw["payload"];
  if (payload === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "fixture payload is required");
  const prefetched = decodeFixturePrefetch(raw["prefetched"]);
  return {
    name: reqStr(raw, "name"), golden: reqBool(raw, "golden"), state: raw["state"] ?? null, payload, message: reqStr(raw, "message"),
    ...(schemaVer !== undefined ? { schema_ver: schemaVer } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(taint !== undefined ? { taint } : {}),
    ...(ts !== undefined ? { ts } : {}),
    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
      const target = optStr(e, "target");
      return { kind: reqEnum(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
    }),
  };
};

const decodeMessage = (raw: JcsObject): CellMessageManifest => {
  const requireRight = optStr(raw, "require_right");
  const prefetchRaw = raw["prefetch"];
  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
  return {
    schema: reqSchema(raw, "schema"), require_clean: reqBool(raw, "require_clean"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    ...(requireRight !== undefined ? { require_right: requireRight } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => ({
  schema: reqSchema(raw, "schema"),
  require_clean: reqBool(raw, "require_clean"),
  ...(raw["transitions"] !== undefined ? { transitions: decodeTransitions(raw["transitions"], "transitions") } : {}),
});

export const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
  const summary = optStr(raw, "summary");
  const supersedes = optStr(raw, "supersedes");
  const prefetchRaw = raw["prefetch"];
  return {
    doc: optStr(raw, "doc") ?? "", schema_ver: reqNonNegInt(raw, "schema_ver"),
    concurrency: decodeConcurrency(raw), lifecycle: decodeLifecycle(raw),
    ...(summary !== undefined ? { summary } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(raw["retired"] === true ? { retired: true } : {}),
    required_rights: reqStrArr(raw, "required_rights"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    indexes: decodeIndexes(raw),
    refs: raw["refs"] === undefined ? [] : reqObjArr(raw, "refs").map((r): RegistryRefEdge => ({ path: reqStr(r, "path"), target_cell: reqStr(r, "target_cell") })),
    outbound_edges: raw["outbound_edges"] === undefined ? [] : reqStrArr(raw, "outbound_edges"),
    transitions: Object.fromEntries(reqRecordOf(raw, "transitions").map(([msg, pairs]) => [msg, decodeTransitions(pairs["entries"] ?? pairs, `transitions.${msg}`)])),
    state_schema: optSchema(raw, "state_schema"),
    messages: Object.fromEntries(reqRecordOf(raw, "messages").map(([msg, spec]) => [msg, decodeMessage(spec)])),
    subscribes: Object.fromEntries(reqRecordOf(raw, "subscribes").map(([sub, spec]) => [sub, decodeSubscribe(spec)])),
    fixtures: raw["fixtures"] === undefined ? [] : reqObjArr(raw, "fixtures").map(decodeFixture),
  };
};

export const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
  const keyCell = optStr(raw, "key_cell");
  const priorityCol = optStr(raw, "priority_col");
  return {
    key_col: reqStr(raw, "key_col"),
    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
    optional_params: reqStrArr(raw, "optional_params"),
    fence_cols: reqStrArr(raw, "fence_cols"),
    columns: reqObjArr(raw, "columns").map((c): RegistryViewColumn => ({
      name: reqStr(c, "name"), type: reqEnum(c, "type", VIEW_COLUMN_TYPES), field_class: reqEnum(c, "field_class", VIEW_FIELD_CLASSES),
    })),
  };
};

const decodeWebhookVaultRef = (raw: JcsValue | undefined): VaultRef | readonly VaultRef[] => {
  if (typeof raw === "string") return toVaultRef(raw, "vaultRef");
  if (Array.isArray(raw) && raw.every((v): v is string => typeof v === "string")) return raw.map((v) => toVaultRef(v, "vaultRef"));
  throw createCapcliError("E_CONTRACT_VIOLATION", "webhook.vaultRef must be vault:// string or string[]");
};

const decodePayloadMap = (raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined => {
  if (!isPlainObject(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `payloadMap.${k} must be string`);
      return [k, v];
    }),
  );
};

const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scopeKey = optStr(raw, "scopeKey");
  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook requires exactly one of scopeKey | scopeKeyFrom");
  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
  const payloadMap = decodePayloadMap(raw["payloadMap"]);
  const base = {
    signatureHeader: reqStr(raw, "signatureHeader"), scheme: reqEnum(raw, "scheme", WEBHOOK_SCHEMES),
    vaultRef: decodeWebhookVaultRef(raw["vaultRef"]), toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"), target: reqStr(raw, "target"),
    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
    ...(payloadMap !== undefined ? { payloadMap } : {}),
  };
  return scopeKey !== undefined ? { ...base, scopeKey } : { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
};

export const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
  const http = reqPlainObj(raw, "http");
  const auth = reqPlainObj(http, "auth");
  const rateLimit = reqPlainObj(http, "rateLimit");
  const lockRaw = raw["openapi_lock"];
  const webhookRaw = raw["webhook"];
  return {
    id: reqStr(raw, "id"),
    http: {
      baseUrlRef: reqEndpointRef(http, "baseUrlRef"),
      auth: { type: reqEnum(auth, "type", AUTH_TYPES), vaultRef: toVaultRef(reqStr(auth, "vaultRef"), "auth.vaultRef") },
      rateLimit: { callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"), callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth") },
    },
    ...(isPlainObject(lockRaw) ? { openapi_lock: { specSha256: reqStr(lockRaw, "specSha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
    operations: Object.fromEntries(
      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
        const idempotencyHeader = optStr(spec, "idempotencyHeader");
        return [op, {
          method: reqEnum(spec, "method", HTTP_METHODS), path: reqStr(spec, "path"), delivery: reqEnum(spec, "delivery", DELIVERY_MODES),
          ...(idempotencyHeader !== undefined ? { idempotencyHeader } : {}),
          req: reqSchema(spec, "req"), res: reqSchema(spec, "res"),
          ...(spec["simMock"] !== undefined ? { simMock: spec["simMock"] } : {}),
        }];
      }),
    ),
    ...(isPlainObject(webhookRaw) ? { webhook: decodeWebhook(webhookRaw) } : {}),
    vault_refs: reqStrArr(raw, "vault_refs").map((v) => toVaultRef(v, "vault_refs")),
  };
};
```

```typescript
// REPLACE: packages/engine/src/registry.core.ts
import { type RegistryJson, assertBundleSha64, createCapcliError, isPlainObject, parseJcs, reqStr } from "@capcli/protocol";
import type { EngineRegistry, EngineRegistryCell, EngineRegistryOp, EngineRegistryResource, EngineRegistryView } from "./engine-registry.types";
import { decodeRegistryCell, decodeRegistryResource, decodeRegistryView } from "./registry-decode.core";
import { reqRecordOf } from "./registry-schema.core";

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
  const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
  return {
    bundle_sha256: bundleSha,
    cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
    views: Object.fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeRegistryView(view)])),
    resources: Object.fromEntries(reqRecordOf(parsed, "resources").map(([id, res]) => [id, decodeRegistryResource(res)])),
  };
}

export function toEngineRegistryCore(reg: RegistryJson): EngineRegistry {
  const cells: Record<string, EngineRegistryCell> = {};
  for (const [cid, c] of Object.entries(reg.cells)) {
    cells[cid] = {
      schemaVer: c.schema_ver, concurrency: c.concurrency, requiredRights: c.required_rights,
      stateSchema: c.state_schema, transitions: c.transitions, prefetch: c.prefetch ?? {}, turnBudgetCeiling: null,
      messages: Object.fromEntries(Object.entries(c.messages).map(([m, spec]) => [m, {
        schema: spec.schema, requireClean: spec.require_clean, requireRight: spec.require_right,
        transitions: spec.transitions ?? [], prefetch: spec.prefetch ?? {},
      }])),
      subscribes: Object.fromEntries(Object.entries(c.subscribes).map(([t, spec]) => [t, {
        schema: spec.schema, requireClean: spec.require_clean, transitions: spec.transitions ?? [],
      }])),
    };
  }
  const views: Record<string, EngineRegistryView> = {};
  for (const [vid, v] of Object.entries(reg.views)) {
    views[vid] = {
      keyCol: v.key_col, keyCell: v.key_cell, priorityCol: v.priority_col,
      optionalParams: v.optional_params, fenceCols: v.fence_cols,
      volatileCols: v.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
      secretCols: v.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
    };
  }
  const resources: Record<string, EngineRegistryResource> = {};
  for (const [rid, r] of Object.entries(reg.resources)) {
    resources[rid] = {
      vaultRefs: r.vault_refs,
      operations: Object.fromEntries(Object.entries(r.operations).map(([op, spec]): readonly [string, EngineRegistryOp] => [op, {
        method: spec.method, path: spec.path, delivery: spec.delivery, idempotencyHeader: spec.idempotencyHeader,
        req: spec.req, res: spec.res, simMock: spec.simMock,
      }])),
    };
  }
  return { bundleSha256: reg.bundle_sha256, cells, views, resources };
}

export const parseEngineRegistryCore = (rawJson: string): EngineRegistry => toEngineRegistryCore(parseRegistryJsonCore(rawJson));
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ /dev/null
```

```typescript
// NEW: packages/engine/src/dispatch-admission.core.ts
import {
  CapcliDomainError,
  type CellConcurrency,
  type CellMode,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type DiagnosticCode,
  type HashFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RuntimeEnv,
  type SignalPrecondition,
  type VaultRef,
  type ViewDefinition,
  createCapcliError,
  decodePreconditionCore,
  deriveTurnUuidCore,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  parseTargetPrefix,
} from "@capcli/protocol";
import type { AdmissionContext, RawAdmissionRows } from "./driver.types";
import type { EngineRegistry, FaultInfo } from "./engine-registry.types";
import { parseRightsJsonCore } from "./permit.core";
import { parseEngineRegistryCore } from "./registry.core";
import type { JournalRow } from "./store.types";

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return { code: "E_WORKER_CRASH", culprit: "cell", reason: err instanceof Error ? err.message : String(err), domainError: null };
}

export function safeParseTargetCellPartsCore(
  target: string,
  targetCell: string | null = null,
): { readonly cellType: string; readonly partitionKey: string } {
  try {
    const parsed = parseTargetPrefix(target);
    return {
      cellType: targetCell ?? (parsed.kind === "cell" ? parsed.cellId : ""),
      partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
    };
  } catch {
    return { cellType: targetCell ?? "", partitionKey: "" };
  }
}

export const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;

export const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};

export const messageOfTarget = (target: string): string => {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "cell") return parsed.msgName;
  if (parsed.kind === "topic") return target;
  return parsed.op;
};

export const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");

export const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resourceId]?.vaultRefs ?? []);
};

export const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);

export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePreconditionCore(parseJcs(raw), "precondition_json", { code: "E_SCHEMA_DRIFT", culprit: "engine" });

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid lease expiry inputs", "engine");
  }
  return nowMs + leaseTtlMs;
}

export function assertCellTurnBudgetCore(attempts: number, maxAttempts: number): void {
  if (attempts > maxAttempts)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `attempts ${attempts} > ${maxAttempts}`, "cell", attempts, maxAttempts);
}

export function deriveRequiredRightCore(target: string): string {
  const p = parseSignalTarget(target);
  if (p.kind === "io") return `io:${p.resourceId}.${p.op}`;
  return p.kind === "topic" ? `emit:${target}` : `emit:${p.cellId}.${p.msgName}`;
}

export function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
  if (queueFull) throw createCapcliError("E_QUEUE_FULL", "signal queue full", "engine");
}

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
    throw createCapcliError("E_BUDGET_EXHAUSTED", `corr turn ceiling ${turnBudgetCeiling} reached`, "cell", corrTurnCount, turnBudgetCeiling);
  }
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));

const resolvePartitionKey = (parsed: ParsedSignalTarget, concurrency: CellConcurrency | undefined, payload: JcsValue): string => {
  if (parsed.kind !== "cell") return "";
  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (concurrency?.mode === "singleton") return "_singleton";
  if (concurrency !== undefined && isJcsObject(payload)) return extractPartitionKeyFromPayload(concurrency, payload) ?? "";
  return "";
};

const collectCellFenceCols = (reg: EngineRegistry | null, parsed: ParsedSignalTarget): readonly string[] => {
  if (parsed.kind !== "cell") return [];
  return [...new Set(Object.values(reg?.views ?? {}).filter((v) => v.keyCell === parsed.cellId).flatMap((v) => v.fenceCols))];
};

const resolveAdmittedTarget = (parsed: ParsedSignalTarget, target: string, partitionKey: string): string =>
  parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
    ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
    : target;

export function buildAdmissionContextCore(
  instanceEnv: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: EngineRegistry | null,
  raw: RawAdmissionRows,
): AdmissionContext {
  if (raw.permit === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing permit", "caller");
  if (raw.permit.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (raw.permit.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const partitionKey = resolvePartitionKey(parsed, cell?.concurrency, payload);
  if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partitionKey.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing partition key ${cell.concurrency.partition_by} for ${parsed.cellId}`, "caller");
  }
  const resolvedTarget = resolveAdmittedTarget(parsed, target, partitionKey);
  return {
    instanceEnv, resolvedTarget, cellType: cellTypeOf(parsed), partitionKey, liveEpoch: raw.liveEpoch,
    fenceCols: collectCellFenceCols(reg, parsed), targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: raw.permit.scope_key, permitRights: parseRightsJsonCore(raw.permit.rights_json),
    rootId: raw.permit.root_id, corrTurnCount: raw.corrTurnCount, turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
    queueFull: raw.queueFull, vaultRefs: resourceVaultRefsOf(reg, target),
  };
}

export function buildDeniedJournalCore(
  target: string, scopeKey: string, permitId: string, corrId: string, signalId: string,
  errorCode: DiagnosticCode, inputJson: string, auditMetaJson: string | null, nowMs: number, sha256: HashFn,
): Omit<JournalRow, "seq"> {
  const { cellType, partitionKey } = safeParseTargetCellPartsCore(target);
  return {
    turn_id: deriveTurnUuidCore(permitId, signalId, 0, sha256), signal_id: signalId, corr_id: corrId, target,
    cell_type: cellType, partition_key: partitionKey, scope_key: scopeKey, permit_id: permitId,
    audit_meta_json: auditMetaJson, input_json: inputJson, pre_state_json: null, prefetched_json: null,
    ctx_ts: nowMs, outcome: "denied", duration_ms: 0, attempts: 0, budget_spent: 0, error_code: errorCode,
    state_diff_json: null, effects_json: "[]", logs_json: "[]", ingest_ts: nowMs,
  };
}

export function buildFenceViewDefCore(viewId: string, sql: string, registry: EngineRegistry | null): ViewDefinition {
  const entry = registry?.views[viewId];
  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown fence view ${viewId}`, "caller");
  return {
    id: viewId, sql, keyCol: entry.keyCol, keyCell: entry.keyCell, priorityCol: entry.priorityCol,
    optionalParams: entry.optionalParams, fenceCols: entry.fenceCols, volatileCols: entry.volatileCols,
  };
}

export function assertAllSettledCore<T>(settled: readonly PromiseSettledResult<T>[], label: string): void {
  const reasons = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}
```

```typescript
// NEW: packages/engine/src/dispatch-turn.core.ts
import {
  type CellMode,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type Effect,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type SchemaNode,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnViewData,
  type ViewDefinition,
  createCapcliError,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import {
  cellModeOf,
  deriveRequiredRightCore,
  messageOfTarget,
  parsePrecondition,
  resourceVaultRefsOf,
  resolveRegistry,
  statusOfJson,
} from "./dispatch-admission.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext, RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { redactSecrets } from "./privacy.core";
import type { SignalRow } from "./store.types";

const parsePayloadRef = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

const collectTopologyMaps = (reg: EngineRegistry | null) => {
  const outboundSchemas: Record<string, SchemaNode> = {};
  const ioRequestSchemas: Record<string, SchemaNode> = {};
  const topicSubscribers: Record<string, string[]> = {};
  const partitionedByCell: Record<string, string> = {};
  const cellSchemaVers: Record<string, number> = {};
  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
    cellSchemaVers[cid] = entry.schemaVer;
    if (entry.concurrency.mode === "partitioned") partitionedByCell[cid] = entry.concurrency.partition_by;
    for (const [m, spec] of Object.entries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
    for (const topic of Object.keys(entry.subscribes)) {
      topicSubscribers[topic] = [...(topicSubscribers[topic] ?? []), cid];
    }
  }
  for (const [rid, res] of Object.entries(reg?.resources ?? {})) {
    for (const [op, spec] of Object.entries(res.operations)) ioRequestSchemas[`${rid}.${op}`] = spec.req;
  }
  return { outboundSchemas, ioRequestSchemas, topicSubscribers, partitionedByCell, cellSchemaVers };
};

const collectPrefetchDefs = (
  bindings: readonly (readonly [string, PrefetchBindingSpec])[],
  resolveViewDef: (viewId: string) => ViewDefinition | null,
): readonly ClaimedPrefetchRequest[] => {
  const out: ClaimedPrefetchRequest[] = [];
  for (const [slot, spec] of bindings) {
    const def = resolveViewDef(spec.view_id);
    if (def !== null) out.push({ slot, def, params: {} });
  }
  return out;
};

const resolveTurnPartitionKey = (parsed: ParsedSignalTarget, mode: CellMode): string => {
  if (parsed.kind === "cell" && parsed.partitionKey !== undefined) return parsed.partitionKey;
  return mode === "singleton" ? "_singleton" : "";
};

const resolveTurnSpecs = (signal: SignalRow, parsed: ParsedSignalTarget, reg: EngineRegistry | null) => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(signal.target);
  const { cell, activeCell, msgSpec, subSpec } = resolveTurnSpecs(signal, parsed, reg);
  const mode = cellModeOf(cell?.concurrency);
  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  const pre = parsePrecondition(signal.precondition_json);
  const maps = collectTopologyMaps(reg);
  const bindings = [...Object.entries(activeCell?.prefetch ?? {}), ...(msgSpec !== undefined ? Object.entries(msgSpec.prefetch) : [])];
  const cellTrans = parsed.kind === "cell" ? cell?.transitions[parsed.msgName] : undefined;
  return {
    cellMode: mode, partitionKey: resolveTurnPartitionKey(parsed, mode), requiredRights: activeCell?.requiredRights ?? [],
    requireClean: msgSpec?.requireClean ?? subSpec?.requireClean ?? false, inboundRequireRight: msgSpec?.requireRight,
    cellTaint: raw.cell?.taint ?? "clean", cellLastTs: raw.cell?.last_ts ?? 0, preStateJson,
    stateSchema: activeCell?.stateSchema ?? null, inputSchema: msgSpec?.schema ?? subSpec?.schema ?? null,
    ...maps, signalTaint: signal.taint, signalScopeKey: signal.scope_key, permitScopeKey: raw.permit?.scope_key ?? "",
    permitRevoked: raw.permit === null || raw.permit.revoked_at !== null, permitPausedUntil: raw.permit?.paused_until ?? null,
    permitBudget: raw.permit?.turn_budget ?? 0, permitExpiresAt: raw.permit?.expires_at ?? null,
    rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
    rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
    corrTurnCount: raw.corrTurnCount, turnBudgetCeiling: activeCell?.turnBudgetCeiling ?? null,
    maxAttempts: limits.max_attempts, wireBytesCeiling: limits.max_call_egress_bytes,
    fence: pre?.view_fence ?? null, liveEpoch: raw.cell?.state_epoch ?? 0, expectedEpoch: pre?.expected_epoch,
    preStateStatus: statusOfJson(preStateJson),
    allowedTransitions: cellTrans ?? msgSpec?.transitions ?? subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(bindings, resolveViewDef),
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
  };
}

export function buildTurnInputCore(
  signal: SignalRow, nowMs: number, ctx: ClaimedTurnContext, prefetchedViews: Readonly<Record<string, TurnViewData>>,
): TurnInputEnvelope {
  return {
    state: ctx.preStateJson !== null ? parseJcs(ctx.preStateJson) : null,
    message: messageOfTarget(signal.target),
    payload: parsePayloadRef(signal.payload_ref),
    prefetched_views: prefetchedViews,
    ctx: {
      ts: nowMs, scope_key: signal.scope_key, taint: ctx.signalTaint, corr_id: signal.corr_id,
      epoch: ctx.liveEpoch, partition_key: ctx.partitionKey, permit_id: signal.permit_id, signal_id: signal.id,
    },
  };
}

export function validateDeclaredTransitionsCore(
  preStatus: string | null, nextStatus: string | null, allowed: readonly TransitionPair[],
): void {
  if (nextStatus === null || allowed.length === 0 || preStatus === nextStatus) return;
  const ok = allowed.some(
    ([from, to]) =>
      to === nextStatus && (from === "*" || from === preStatus || (preStatus === null && (from === "init" || from === "none" || from === ""))),
  );
  if (!ok) throw createCapcliError("E_CONTRACT_VIOLATION", `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`, "cell");
}

export function extractMutatedStatusCore(effects: readonly Effect[]): string | null {
  for (let i = effects.length - 1; i >= 0; i -= 1) {
    const e = effects[i];
    if (e?.kind === "Mutate" && e.mode === "set" && isJcsObject(e.next_state) && typeof e.next_state["status"] === "string") {
      return e.next_state["status"];
    }
  }
  return null;
}

const assertRightForEffect = (e: Effect, requiredRights: readonly string[]): void => {
  const req = e.kind === "Send" ? deriveRequiredRightCore(e.target) : e.kind === "Io" ? `io:${e.resource_id}.${e.op}` : null;
  if (req !== null && !matchPermitRightCore(requiredRights, req)) {
    throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
  }
};

export function assertSignalEffectsAllowedCore(effects: readonly Effect[], cellMode: CellMode, requiredRights: readonly string[]): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
      continue;
    }
    assertRightForEffect(e, requiredRights);
  }
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  if (ctx.permitRevoked || ctx.rootRevoked) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (ctx.permitExpiresAt !== null && ctx.permitExpiresAt <= nowMs)
    throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "permit expired", "caller");
  if (ctx.permitPausedUntil !== null && ctx.permitPausedUntil > nowMs) throw createCapcliError("E_THRASH_COOLDOWN", "permit paused", "caller");
  if (ctx.permitBudget <= 0 || ctx.rootBudget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
  if (!canSatisfyTaintCore(ctx.signalTaint, ctx.requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${signal.target}`, "caller");
  }
}

export function extractEffectOutputChecksCore(
  effects: readonly Effect[], stateSchema: SchemaNode | null, outboundSchemas: Readonly<Record<string, SchemaNode>>,
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  return effects.flatMap((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && stateSchema !== null) return [{ schema: stateSchema, value: e.next_state, label: "mutate.state" }];
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = outboundSchemas[e.target] ?? (p.kind === "cell" ? outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    return [];
  });
}

const redactEffect = (e: Effect, ctx: ClaimedTurnContext): Effect => {
  if (e.kind === "Mutate" && e.mode === "set" && ctx.stateSchema !== null) {
    return { kind: "Mutate", mode: "set", next_state: redactSecrets(e.next_state, ctx.stateSchema) };
  }
  if (e.kind === "Send") {
    const p = parseSignalTarget(e.target);
    const schema = ctx.outboundSchemas[e.target] ?? (p.kind === "cell" ? ctx.outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
    return schema !== undefined ? { ...e, payload: redactSecrets(e.payload, schema) } : e;
  }
  if (e.kind === "Io") {
    const schema = ctx.ioRequestSchemas[`${e.resource_id}.${e.op}`];
    return schema !== undefined ? { ...e, request: redactSecrets(e.request, schema) } : e;
  }
  return e;
};

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => redactEffect(e, ctx));
}
```

```typescript
// NEW: packages/engine/src/dispatch-plan.core.ts
import {
  type Culprit,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type DiagnosticCode,
  type Effect,
  type HashFn,
  type Taint,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  deriveTurnUuidCore,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { cellTypeOf, safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import { redactTurnEffectsCore } from "./dispatch-turn.core";
import type { ClaimedTurnContext, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { redactSecrets } from "./privacy.core";
import type { SignalInsert, SignalRow } from "./store.types";

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([
  "E_CONTRACT_VIOLATION",
  "E_PERMISSION_DENIED",
  "E_TAINT_REJECTED",
  "E_SCOPE_DENIED",
  DIAGNOSTIC_CODE_SECRET_LEAK,
]);

const makeChildSignal = (
  signal: SignalRow, e: Extract<Effect, { readonly kind: "Send" }>, id: string,
  targetCell: string | null, schemaVer: number, nextTaint: Taint, nowMs: number,
): SignalInsert => ({
  id, target: e.target, target_cell: targetCell, payload_ref: canonicalizeJcs(e.payload),
  permit_id: signal.permit_id, root_id: signal.root_id, scope_key: signal.scope_key, corr_id: signal.corr_id,
  causation_id: signal.id, cancel_key: e.cancel_key ?? null, deliver_at: e.deliver_at ?? nowMs,
  idempotency_key: e.dedup_key ?? id, priority: signal.priority, schema_ver: schemaVer,
  precondition_json: e.precondition !== undefined ? canonicalizeJcs(e.precondition) : null,
  taint: nextTaint, status: "queued" as const, audit_meta_json: signal.audit_meta_json ?? null,
});

const buildChildSignals = (
  effects: readonly Effect[], signal: SignalRow, ctx: ClaimedTurnContext, nextTaint: Taint, nowMs: number, sha256: HashFn,
): readonly SignalInsert[] =>
  effects.flatMap((e, idx): readonly SignalInsert[] => {
    if (e.kind !== "Send") return [];
    if (e.target.startsWith("topic.")) {
      return (ctx.topicSubscribers[e.target] ?? []).map((cid, sIdx) =>
        makeChildSignal(signal, e, deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, sha256), cid, ctx.cellSchemaVers[cid] ?? 1, nextTaint, nowMs),
      );
    }
    const p = parseSignalTarget(e.target);
    const schemaVer = p.kind === "cell" ? (ctx.cellSchemaVers[p.cellId] ?? signal.schema_ver) : signal.schema_ver;
    return [makeChildSignal(signal, e, deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:0`, 0, sha256), null, schemaVer, nextTaint, nowMs)];
  });

const buildIoOutboxItems = (effects: readonly Effect[], signal: SignalRow, nowMs: number, sha256: HashFn) =>
  effects.flatMap((e, idx) => {
    if (e.kind !== "Io") return [];
    const id = deriveTurnUuidCore(signal.permit_id, `${signal.id}:io:${idx}`, 0, sha256);
    return [{
      id, signal_id: signal.id, permit_id: signal.permit_id, resource_id: e.resource_id, op: e.op,
      scope_key: signal.scope_key, req_json: canonicalizeJcs(e.request), reply_to: e.reply_to,
      idempotency_key: id, deliver_at: nowMs, attempts: 0, status: "pending" as const, created_at: nowMs,
    }];
  });

const buildCellWritePlan = (
  effects: readonly Effect[], activeCellType: string, signal: SignalRow, ctx: ClaimedTurnContext, nextTaint: Taint, nowMs: number,
): { readonly cellWrite: TurnCellWritePlan | null; readonly redactedMutateState: ReturnType<typeof parseJcs> | null } => {
  const mutate = effects.find((e) => e.kind === "Mutate");
  if (mutate === undefined || activeCellType.length === 0) return { cellWrite: null, redactedMutateState: null };
  const rawState = mutate.mode === "set" ? mutate.next_state : null;
  const redactedMutateState = rawState !== null && ctx.stateSchema !== null ? redactSecrets(rawState, ctx.stateSchema) : rawState;
  return {
    cellWrite: {
      cellType: activeCellType, scopeKey: signal.scope_key, partitionKey: ctx.partitionKey, mode: mutate.mode,
      nextJsonState: mutate.mode === "set" ? canonicalizeJcs(mutate.next_state) : null, nextTaint,
      nextEpoch: ctx.liveEpoch + 1, schemaVer: signal.schema_ver, lastTs: nowMs,
    },
    redactedMutateState,
  };
};

export function planTurnCommitCore(
  signal: SignalRow, ctx: ClaimedTurnContext, output: TurnOutputEnvelope,
  redactedInputJson: string, redactedPrefetchedJson: string | null, redactedPreStateJson: string | null,
  nowMs: number, durationMs: number, sha256: HashFn,
): TurnCommitPlan {
  const activeCellType = signal.target_cell ?? cellTypeOf(parseSignalTarget(signal.target));
  const baseJournal = {
    turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256),
    signal_id: signal.id, corr_id: signal.corr_id, target: signal.target, cell_type: activeCellType,
    partition_key: ctx.partitionKey, scope_key: signal.scope_key, permit_id: signal.permit_id,
    audit_meta_json: signal.audit_meta_json ?? null, input_json: redactedInputJson,
    pre_state_json: redactedPreStateJson, prefetched_json: redactedPrefetchedJson,
    ctx_ts: nowMs, duration_ms: durationMs, attempts: signal.attempts, budget_spent: 1,
    effects_json: canonicalizeJcs(redactTurnEffectsCore(output.effects, ctx)), logs_json: canonicalizeJcs(output.logs), ingest_ts: nowMs,
  };
  if (output.effects.some((e) => e.kind === "Fail")) {
    return {
      signalId: signal.id, terminalStatus: "dlq", cellWrite: null, cancelMatches: [], childSignals: [], ioOutboxItems: [],
      journalRow: { ...baseJournal, outcome: "dlq", error_code: "E_CONTRACT_VIOLATION", state_diff_json: null },
    };
  }
  const nextTaint: Taint = ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";
  const { cellWrite, redactedMutateState } = buildCellWritePlan(output.effects, activeCellType, signal, ctx, nextTaint, nowMs);
  const cancelMatches = output.effects.flatMap((e) => (e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : []));
  const state_diff_json =
    cellWrite !== null
      ? canonicalizeJcs({ before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null, after: redactedMutateState })
      : null;
  return {
    signalId: signal.id, terminalStatus: "committed", cellWrite, cancelMatches,
    childSignals: buildChildSignals(output.effects, signal, ctx, nextTaint, nowMs, sha256),
    ioOutboxItems: buildIoOutboxItems(output.effects, signal, nowMs, sha256),
    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
  };
}

const faultOutcomeOf = (isEngine: boolean, terminal: boolean): "engine_fault" | "dlq" | "cell_fault" => {
  if (isEngine) return "engine_fault";
  return terminal ? "dlq" : "cell_fault";
};

export function planTurnFaultCore(
  signal: SignalRow, errorCode: DiagnosticCode, culprit: Culprit, reason: string,
  nowMs: number, durationMs: number, maxAttempts: number, budgetDebited: boolean, sha256: HashFn,
): TurnFaultPlan {
  const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
  const isEngine = culprit === "engine";
  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.includes(errorCode) || signal.attempts >= maxAttempts;
  const { cellType, partitionKey: pk } = safeParseTargetCellPartsCore(signal.target, signal.target_cell);
  const refundIds =
    isEngine && budgetDebited ? [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])] : [];
  return {
    signalId: signal.id, nextSignalStatus: terminal ? "dlq" : "queued",
    nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
    quarantineCell: !isEngine && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
    revokePermitId: isLeak ? signal.permit_id : null, refundBudgetPermitIds: refundIds, pauseEngineDispatch: isEngine || isLeak,
    journalRow: {
      turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256),
      signal_id: signal.id, corr_id: signal.corr_id, target: signal.target, cell_type: cellType, partition_key: pk,
      scope_key: signal.scope_key, permit_id: signal.permit_id, audit_meta_json: signal.audit_meta_json ?? null,
      input_json: signal.payload_ref, pre_state_json: null, prefetched_json: null, ctx_ts: nowMs,
      outcome: faultOutcomeOf(isEngine, terminal), duration_ms: durationMs, attempts: signal.attempts,
      budget_spent: isEngine ? 0 : 1, error_code: errorCode, state_diff_json: null,
      effects_json: "[]", logs_json: canonicalizeJcs([reason]), ingest_ts: nowMs,
    },
  };
}
```

```typescript
// NEW: packages/engine/src/dispatch-dryrun.core.ts
import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type DiagnosticCode,
  type JcsValue,
  type SchemaNode,
  type SimulateTurnInput,
  type ViewDefinition,
  canonicalizeJcs,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { deriveRequiredRightCore, statusOfJson } from "./dispatch-admission.core";
import { buildClaimedTurnContextCore } from "./dispatch-turn.core";
import type { AdmissionContext, ClaimedTurnContext, RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
import type { CellRow, SignalRow } from "./store.types";

export function resolveDryRunMessageMetaCore(
  registry: EngineRegistry | null, target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell") throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
  return { schema: msg.schema, cellSchemaVer: cell.schemaVer, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
  const pre =
    input.expectedEpoch !== undefined || input.viewFence !== undefined
      ? canonicalizeJcs({
          ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
          ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
        })
      : null;
  return {
    id: "dry_run", target: input.target, target_cell: null, payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permitId, root_id: input.permitId, scope_key: input.scopeKey, corr_id: "dry_run",
    causation_id: null, cancel_key: null, deliver_at: nowMs, idempotency_key: "dry_run", priority: "WORK",
    schema_ver: cellSchemaVer, precondition_json: pre, taint: input.taint, attempts: 1, leased_until: null,
    status: "leased", audit_meta_json: null,
  };
}

export function buildDryRunTurnContextCore(
  signal: SignalRow, registry: EngineRegistry | null, raw: RawTurnRows, preStateOverride: JcsValue | null | undefined,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, resolveViewDef);
  if (preStateOverride === undefined) return base;
  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
}

const collectPermitDenials = (turnCtx: ClaimedTurnContext, nowMs: number): readonly DiagnosticCode[] => {
  const out: DiagnosticCode[] = [];
  if (turnCtx.permitRevoked || turnCtx.rootRevoked) out.push("E_PERMIT_REVOKED");
  if (turnCtx.permitExpiresAt !== null && turnCtx.permitExpiresAt <= nowMs) out.push(DIAGNOSTIC_CODE_PERMIT_INVALID);
  if (turnCtx.permitPausedUntil !== null && turnCtx.permitPausedUntil > nowMs) out.push("E_THRASH_COOLDOWN");
  if (turnCtx.permitBudget <= 0 || turnCtx.rootBudget <= 0) out.push("E_BUDGET_EXHAUSTED");
  return out;
};

const collectContextDenials = (
  input: SimulateTurnInput, adm: AdmissionContext, turnCtx: ClaimedTurnContext, rawCell: CellRow | null, fenceMatch: boolean,
): readonly DiagnosticCode[] => {
  const out: DiagnosticCode[] = [];
  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) out.push("E_SCOPE_DENIED");
  if (!canSatisfyTaintCore(input.taint, turnCtx.requireClean)) out.push("E_TAINT_REJECTED");
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) out.push("E_PERMISSION_DENIED");
  if (rawCell?.status === "quarantined") out.push("E_CONTRACT_VIOLATION");
  if (input.expectedEpoch !== undefined && input.expectedEpoch !== turnCtx.liveEpoch) out.push("E_STALE_FENCE");
  if (!fenceMatch) out.push("E_CAS_DRIFT");
  return out;
};

export const evaluateDryRunWouldDenyCore = (
  input: SimulateTurnInput, adm: AdmissionContext, turnCtx: ClaimedTurnContext, rawCell: CellRow | null, fenceMatch: boolean, nowMs: number,
): readonly DiagnosticCode[] => [...new Set([...collectPermitDenials(turnCtx, nowMs), ...collectContextDenials(input, adm, turnCtx, rawCell, fenceMatch)])];
```

Check one detail: in `packages/engine/src/dispatch-turn.core.ts`, `assertRightForEffect` has a nested ternary (`e.kind === "Send" ? ... : e.kind === "Io" ? ... : null`)! Patch immediately before Part 5:
```ts
const assertRightForEffect = (e: Effect, requiredRights: readonly string[]): void => {
  let req: string | null = null;
  if (e.kind === "Send") req = deriveRequiredRightCore(e.target);
  else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(requiredRights, req)) {
    throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
  }
};
```
Also in `packages/engine/src/registry-schema.core.ts`, verify `decodeObjectNode` / `decodeMeta` line 61: `for (const k of META_BOOL_KEYS)` — under `exactOptionalPropertyTypes: true`, `out[k] = v[k]` works because `typeof v[k] === "boolean"` narrows `v[k]` to `boolean` (not `undefined`)! Same for `META_STR_KEYS`.

Ready for **Part 5/7** (`@capcli/engine` wire layer + `index.ts` + `engine.test.ts`).


Updated **x = 8 parts** (zero truncation):
- **5/8**: `@capcli/engine` new `sqlite-*.wire.ts` + `vault.wire.ts` + `s3.wire.ts` + `engine-platform.wire.ts` (this message)
- **6/8**: `@capcli/engine` existing `*.wire.ts` updates + `index.ts` + `engine.test.ts`
- **7/8**: `@capcli/governance`
- **8/8**: `@capcli/surface` + `@capcli/cli`

---

### Part 5/8 — `@capcli/engine` new wire modules

Delete: `sqlite-governance.adapter.ts`, `sqlite-queries.adapter.ts`, `sqlite-signals.adapter.ts`, `sqlite-outbox.adapter.ts`, `sqlite-blobs.adapter.ts`, `sqlite-backup.adapter.ts`.

```typescript
// NEW: packages/engine/src/sqlite-meta.wire.ts
import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type JcsObject,
  type RuntimeMetaRow,
  createCapcliError,
  isJcsObject,
  parseCellRef,
  parseJcs,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import type { CellStateUpgrade, FullCutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeCellRow } from "./sqlite-row.core";
import type { BundleSqlRow, CellSqlRow, DbSession, IdSqlRow, RuntimeMetaSqlRow, SignalIdTargetSqlRow, StaleSignalSqlRow } from "./sqlite-row.types";
import { buildCellIndexDdlCore } from "./store.core";
import type { CellRow } from "./store.types";

export function readRuntimeMeta(store: EngineStoreHandle): RuntimeMetaRow {
  const row = withEngineDb(store, "ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "runtime_meta uninitialized", "engine");
  return {
    id: 1, instance_id: row.instance_id, write_seq: row.write_seq, active_bundle_sha: row.active_bundle_sha,
    instance_config_json: row.instance_config_json, mirror_epoch: row.mirror_epoch, mirror_gen: row.mirror_gen, heartbeat_ts: row.heartbeat_ts,
  };
}

export function seedRuntimeMeta(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, nowMs],
    );
  });
}

export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  const row = withEngineDb(store, "ro", (db) => db.get<BundleSqlRow>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?", [bundleSha]));
  return row === null ? null : {
    bundle_sha256: row.bundle_sha256, registry_json: row.registry_json, contracts_dts: row.contracts_dts,
    artifacts_zst: row.artifacts_zst, created_at: row.created_at,
  };
}

export function readPendingUpcastCells(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL").map((row) => {
      const d = decodeCellRow(row);
      return { cellType: d.cell_type, scopeKey: d.scope_key, partitionKey: d.partition_key, stateEpoch: d.state_epoch, schemaVer: d.schema_ver, jsonState: d.json_state };
    }),
  );
}

export function readPendingUpcastSignals(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<SignalIdTargetSqlRow>("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')").map((r) => ({
      signalId: r.id, target: r.target, schemaVer: r.schema_ver, payloadRef: r.payload_ref,
    })),
  );
}

function upcastCellsInTxn(db: DbSession, upgrades: readonly CellStateUpgrade[]): void {
  for (const u of upgrades) {
    const res = db.run(
      "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
      [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`, "caller");
  }
}

function upcastSignalsInTxn(db: DbSession, upgrades: readonly { readonly signalId: string; readonly toSchemaVer: number; readonly nextPayloadRef: string }[]): void {
  for (const s of upgrades) {
    const res = db.run(
      "UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND schema_ver < ? AND status IN ('queued','leased')",
      [s.toSchemaVer, s.nextPayloadRef, s.signalId, s.toSchemaVer],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `signal upcast drift ${s.signalId}`, "caller");
  }
}

function expireStaleQueuedSignalsInTxn(db: DbSession): number {
  const queued = db.all<StaleSignalSqlRow>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'");
  const cellVer = new Map<string, number>(
    db.all<{ cell_type: string; schema_ver: number }>("SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type").map((r) => [r.cell_type, r.schema_ver]),
  );
  let expired = 0;
  for (const sig of queued) {
    const { cellType: cellId } = safeParseTargetCellPartsCore(sig.target);
    const liveVer = cellId.length > 0 ? cellVer.get(cellId) : undefined;
    if (liveVer !== undefined && sig.schema_ver < liveVer) {
      expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
    }
  }
  return expired;
}

function reconcileIndexesInTxn(db: DbSession, cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>): void {
  for (const cellId of Object.keys(cellIndexes).sort()) {
    const specs = cellIndexes[cellId];
    if (specs === undefined) continue;
    for (const sql of buildCellIndexDdlCore(cellId, specs, sha256HexAdapter)) db.exec(sql);
  }
}

export function commitCutoverFullAtomicRaw(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  inImmediateTxn(store, (db) => {
    const base = db.get<{ active_bundle_sha: string | null }>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1")?.active_bundle_sha ?? null;
    if (base !== input.expectedBaseSha) throw createCapcliError("E_CAS_DRIFT", `cutover base ${base ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
    db.run(
      "INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
      [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, input.nowMs],
    );
    upcastCellsInTxn(db, input.cellUpgrades);
    upcastSignalsInTxn(db, input.signalUpgrades);
    reconcileIndexesInTxn(db, input.cellIndexes);
    expireStaleQueuedSignalsInTxn(db);
    if (input.approvePendingId !== undefined) {
      const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approvePendingId]);
      if (res.changes !== 1) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not pending ${input.approvePendingId}`, "caller");
    }
    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + 1 WHERE id = 1", [input.bundle.bundle_sha256]);
  });
}

export function setCutoverLocked(store: EngineStoreHandle, locked: boolean, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ?, write_seq = write_seq + 1 WHERE id = 1", [locked ? 1 : 0, nowMs]);
  });
}

export function expireStaleSignals(store: EngineStoreHandle): number {
  return inImmediateTxn(store, (db) => {
    const expired = expireStaleQueuedSignalsInTxn(db);
    if (expired > 0) bumpWriteSeq(db);
    return expired;
  });
}

export function repairQuarantinedCellDb(
  store: EngineStoreHandle, scopeKey: string, cellTarget: string, dropPoison: boolean,
  registryCellModeOf: (cellId: string) => "stateless" | "singleton" | "partitioned" | undefined,
): CellRepairResult {
  const parsed = parseCellRef(cellTarget);
  const partitionKey = parsed.partitionKey ?? (registryCellModeOf(parsed.cellId) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
  return inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cellId, scopeKey, partitionKey],
    );
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${parsed.cellId}:${partitionKey}`, "caller");
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target >= ? AND target < ?", [scopeKey, prefix, `${prefix}\u{10FFFF}`]);
    }
    return { cell_type: parsed.cellId, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}

export function readCellJsonState(store: EngineStoreHandle, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.get<Pick<CellSqlRow, "json_state">>("SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1", [cellType, scopeKey, partitionKey]),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}

export function readActiveCells(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scopeKey])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}

export function readCellIdRows(store: EngineStoreHandle, scopeKey: string): readonly IdSqlRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<IdSqlRow>("SELECT DISTINCT cell_type AS id FROM cells WHERE deleted_at IS NULL AND scope_key = ? ORDER BY cell_type ASC", [scopeKey]),
  );
}

export function assertRuntimeMetaSeeded(store: EngineStoreHandle): void {
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1"));
}

export function execSqliteDdl(store: EngineStoreHandle, statements: readonly string[]): void {
  withEngineDb(store, "rw", (db) => {
    for (const sql of statements) db.exec(sql);
  });
}
```

```typescript
// NEW: packages/engine/src/sqlite-permits.wire.ts
import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  type PermitGrantResult,
  type PermitSummary,
  createCapcliError,
} from "@capcli/protocol";
import { parseRightsJsonCore } from "./permit.core";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodePendingApplyRow, decodePermitRow } from "./sqlite-row.core";
import type { DbSession, PendingApplySqlRow, PermitSqlRow } from "./sqlite-row.types";
import type { PermitRow } from "./store.types";

export function countPendingAppliesForRoot(store: EngineStoreHandle, rootId: string): number {
  return withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]));
}

export function insertPendingApply(store: EngineStoreHandle, row: PendingApplyRow, nowMs: number): PendingApplyRow {
  return inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, nowMs, row.status],
    );
    bumpWriteSeq(db);
    return { ...row, created_at: nowMs };
  });
}

export function listPendingAppliesRows(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      status === undefined
        ? db.all<PendingApplySqlRow>("SELECT * FROM pending_applies ORDER BY created_at DESC, id ASC")
        : db.all<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC", [status]);
    return rows.map(decodePendingApplyRow);
  });
}

export function updatePendingApplyStatus(store: EngineStoreHandle, pendingId: string, status: PendingApplyStatus): PendingApplyRow {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ?", [status, pendingId]);
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not found ${pendingId}`, "caller");
    bumpWriteSeq(db);
    const row = db.get<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE id = ?", [pendingId]);
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `pending apply vanished ${pendingId}`, "engine");
    return decodePendingApplyRow(row);
  });
}

export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withEngineDb(store, "ro", (db) =>
    countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`, cellIds),
  );
}

export function countLiveCellsByType(store: EngineStoreHandle, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withEngineDb(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return Object.fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}

export function recordDenialAndCount(store: EngineStoreHandle, permitId: string, target: string, errorCode: string, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [permitId, target, errorCode, nowMs]);
    bumpWriteSeq(db);
    return countRows(db, "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND created_at > ?", [permitId, nowMs - 60_000]);
  });
}

export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?", [penaltyUnits, pausedUntil, permitId]);
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `permit not found ${permitId}`, "caller");
    bumpWriteSeq(db);
  });
}

export const readLeasedTurnCount = (store: EngineStoreHandle): number =>
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

const insertPermitRowInTxn = (db: DbSession, row: PermitRow): void => {
  db.run(
    "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [row.id, row.root_id, row.token_hash, row.principal, row.taint, row.scope_key, row.rights_json, row.webhook_resource, row.turn_budget, row.paused_until, row.expires_at, row.revoked_at],
  );
};

export function insertPermit(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
  inImmediateTxn(store, (db) => {
    insertPermitRowInTxn(db, row);
    bumpWriteSeq(db);
  });
  return result;
}

export function grantPermitFromGrantorRow(
  store: EngineStoreHandle, grantorPermitId: string, insert: { readonly row: PermitRow; readonly result: PermitGrantResult },
): PermitGrantResult {
  return inImmediateTxn(store, (db) => {
    const grantor = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ?", [grantorPermitId]);
    if (grantor === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `grantor permit missing ${grantorPermitId}`, "caller");
    const grantorRow = decodePermitRow(grantor);
    if (grantorRow.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "grantor permit revoked", "caller");
    const units = Math.max(0, insert.row.turn_budget);
    if (grantorRow.root_id !== grantorRow.id) {
      const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, grantorRow.id, units]);
      if (res.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `grantor ${grantorRow.id} budget exhausted`, "caller");
    }
    insertPermitRowInTxn(db, insert.row);
    bumpWriteSeq(db);
    return insert.result;
  });
}

export function revokePermitRow(store: EngineStoreHandle, permitId: string, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permitId]);
    if (res.changes === 0) return false;
    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [permitId]);
    bumpWriteSeq(db);
    return true;
  });
}

const toPermitSummary = (row: PermitRow): PermitSummary => ({
  id: row.id, root_id: row.root_id, principal: row.principal, taint: row.taint, scope_key: row.scope_key,
  rights: parseRightsJsonCore(row.rights_json), webhook_resource: row.webhook_resource, turn_budget: row.turn_budget,
  paused_until: row.paused_until, expires_at: row.expires_at, revoked_at: row.revoked_at,
});

export function listPermitsRows(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== undefined && scopeKey !== "*"
        ? db.all<PermitSqlRow>("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC", [scopeKey])
        : db.all<PermitSqlRow>("SELECT * FROM permits ORDER BY id ASC");
    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
  });
}

export function inspectPermitRow(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  const row = withEngineDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permitId]));
  return row === null ? null : toPermitSummary(decodePermitRow(row));
}

export function readPermitByHash(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE token_hash = ? LIMIT 1", [tokenHash]));
  return row === null ? null : decodePermitRow(row);
}

export function readWebhookPermit(store: EngineStoreHandle, resourceId: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.get<PermitSqlRow>("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1", [resourceId]),
  );
  return row === null ? null : decodePermitRow(row);
}
```

```typescript
// NEW: packages/engine/src/sqlite-journal.wire.ts
import { AWAITING_APPROVAL_STATUS, type AttentionSnapshot, type EngineStoreHandle, type JournalTurnsFilter, parseSignalTarget } from "@capcli/protocol";
import type { ObservedTransition } from "./engine-registry.types";
import { countRows, withEngineDb } from "./sqlite-pool.adapter";
import { decodeJournalRow } from "./sqlite-row.core";
import type { JournalSqlRow, SqlParams, TransitionGroupSqlRow } from "./sqlite-row.types";
import type { JournalRow } from "./store.types";

export const pushScopeClause = (clauses: string[], params: SqlParams[], scopeKey: string): void => {
  if (scopeKey !== "*") {
    clauses.push("scope_key = ?");
    params.push(scopeKey);
  }
};

export const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

const queryJournalRows = (store: EngineStoreHandle, clauses: readonly string[], tailSql: string, params: readonly SqlParams[]): readonly JournalRow[] =>
  withEngineDb(store, "ro", (db) => db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow));

export function readCommittedCellJournalRows(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["cell_type = ?", "outcome = 'committed'"];
  const params: SqlParams[] = [cellType];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readJournalTurns(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
  const clauses: string[] = [];
  const params: SqlParams[] = [];
  pushScopeClause(clauses, params, filter.scopeKey);
  const optionalClauses: readonly [string, string | number | undefined][] = [
    ["cell_type = ?", filter.cellType],
    ["permit_id = ?", filter.permitId],
    ["ingest_ts >= ?", filter.sinceTs],
    ["outcome = ?", filter.outcome],
    ["json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
  ];
  for (const [clause, value] of optionalClauses) {
    if (value !== undefined) {
      clauses.push(clause);
      params.push(value);
    }
  }
  params.push(filter.limit);
  return queryJournalRows(store, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
}

export function readJournalTurnById(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const clauses = ["turn_id = ?"];
  const params: SqlParams[] = [turnId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "LIMIT 1", params)[0] ?? null;
}

export function readJournalByCorrScoped(store: EngineStoreHandle, corrId: string, scopeKey: string, sessionId?: string): readonly JournalRow[] {
  const clauses = ["corr_id = ?"];
  const params: SqlParams[] = [corrId];
  pushScopeClause(clauses, params, scopeKey);
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readSessionJournalRows(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
  const params: SqlParams[] = [sessionId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readLastJournalRow(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const clauses: string[] = [];
  const params: SqlParams[] = [];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
}

const msgNameOfTarget = (target: string): string => {
  try {
    const parsed = parseSignalTarget(target);
    return parsed.kind === "cell" ? parsed.msgName : target;
  } catch {
    return target;
  }
};

export function readCommittedTransitionCounts(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly ObservedTransition[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed'${scoped ? " AND scope_key = ?" : ""} AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status`;
  return withEngineDb(store, "ro", (db) =>
    db
      .all<TransitionGroupSqlRow>(sql, scoped ? [cellType, scopeKey] : [cellType])
      .filter((r): r is TransitionGroupSqlRow & { readonly to_status: string } => r.to_status !== null)
      .map((r) => ({ msg: msgNameOfTarget(r.target), from_status: r.from_status, to_status: r.to_status, count: r.cnt })),
  );
}

export const readPrometheusDbCounts = (store: EngineStoreHandle) =>
  withEngineDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readAttentionSnapshot(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withEngineDb(store, "ro", (db) => ({
    quarantined: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlq: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    awaitingApproval: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = '${AWAITING_APPROVAL_STATUS}'${sc}`,
      p,
    ),
  }));
}
```

```typescript
// NEW: packages/engine/src/sqlite-views.wire.ts
import { type EngineStoreHandle, type JcsObject, type LiveCellSummary, encodeBase64PureCore } from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import type { ReadonlyViewRows } from "./driver.types";
import { pushScopeClause, whereSqlOf } from "./sqlite-journal.wire";
import { withEngineDb } from "./sqlite-pool.adapter";
import type { SqlParams, SqlScalar } from "./sqlite-row.types";

function aggregateCellSummaries(store: EngineStoreHandle, scopeKey: string, cellType?: string): readonly LiveCellSummary[] {
  return withEngineDb(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: SqlParams[] = [];
    if (cellType !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cellType);
    }
    pushScopeClause(cellClauses, cellParams, scopeKey);
    const dlqClauses = ["status = 'dlq'"];
    const dlqParams: SqlParams[] = [];
    pushScopeClause(dlqClauses, dlqParams, scopeKey);
    const cellRows = db.all<{ cell_type: string; status: string; cnt: number }>(`SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellClauses)} GROUP BY cell_type, status`, cellParams);
    const dlqRows = db.all<{ target: string; cnt: number }>(`SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqClauses)} GROUP BY target`, dlqParams);
    const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (ct: string) => {
      let acc = map.get(ct);
      if (acc === undefined) {
        acc = { rows: 0, statuses: {}, quarantined: 0, dlq: 0 };
        map.set(ct, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const { cellType: cellId } = safeParseTargetCellPartsCore(d.target);
      if (cellId.length > 0 && (cellType === undefined || cellId === cellType)) getAcc(cellId).dlq += d.cnt;
    }
    return [...map.entries()].map(([cell_type, v]) => ({ cell_type, rows: v.rows, status_counts: v.statuses, quarantined: v.quarantined, dlq: v.dlq }));
  });
}

export const readCellSummaries = (store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] => aggregateCellSummaries(store, scopeKey);

export const readCellSummaryByType = (store: EngineStoreHandle, cellType: string, scopeKey: string): LiveCellSummary =>
  aggregateCellSummaries(store, scopeKey, cellType)[0] ?? { cell_type: cellType, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 };

export function readResourceAmbiguousCount(store: EngineStoreHandle, resourceId: string | null, scopeKey: string): Readonly<Record<string, number>> {
  const clauses = ["status = 'ambiguous'"];
  const params: SqlParams[] = [];
  if (resourceId !== null) {
    clauses.push("resource_id = ?");
    params.push(resourceId);
  }
  pushScopeClause(clauses, params, scopeKey);
  return withEngineDb(store, "ro", (db) => {
    const rows = db.all<{ resource_id: string; cnt: number }>(`SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`, params);
    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

const sanitizeRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64PureCore(v);
    else if (typeof v === "bigint") out[k] = v.toString();
    else out[k] = null;
  }
  return out;
};

const bindSqlParamValue = (name: string, params: JcsObject, limit: number, afterKey?: string, cutKey?: string): SqlParams => {
  if (name === "cursor") return afterKey ?? null;
  if (name === "limit") return limit + 1;
  if (name === "cut_key") return cutKey ?? null;
  const v = params[name];
  return v === undefined || typeof v === "object" ? null : v;
};

export function executeReadonlyViewQuery(
  store: EngineStoreHandle, sql: string, params: JcsObject, limit: number, afterKey?: string, cutKey?: string,
): ReadonlyViewRows {
  return withEngineDb(store, "ro", (db) => {
    const readEpoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const binds: SqlParams[] = [];
    const positionalSql = sql.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, name: string) => {
      binds.push(bindSqlParamValue(name, params, limit, afterKey, cutKey));
      return "?";
    });
    const items = db.all<Record<string, SqlScalar>>(positionalSql, binds).map(sanitizeRow);
    return { items, readEpoch, staleSnapshot: false };
  });
}
```
(Wait: nice catch on `executeReadonlyViewQuery`! Converting `:name` placeholders to positional `?` binds eliminates the named-param object cast inside `DbSession` so `DbSession.all` stays 100% uniform with `readonly SqlParams[]` — AND preserves repeated `:scope_key` occurrences identically!)

```typescript
// NEW: packages/engine/src/sqlite-signals-write.wire.ts
import { type AdmissionEmitResult, type EngineStoreHandle, type IoReply, canonicalizeJcs } from "@capcli/protocol";
import type { TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter";
import { reqSignalPriority } from "./sqlite-row.core";
import type { CorrIdSqlRow, DbSession } from "./sqlite-row.types";
import type { JournalInsert, SignalInsert } from "./store.types";

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

export const detachSignalBlobs = (db: DbSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

export function insertSignalInTxn(db: DbSession, s: SignalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id, s.target, s.target_cell, s.payload_ref, s.permit_id, s.root_id, s.scope_key, s.corr_id, s.causation_id, s.cancel_key,
      s.deliver_at, s.idempotency_key, s.priority, s.schema_ver, s.precondition_json, s.taint, s.attempts ?? 0, s.leased_until ?? null,
      s.status, s.audit_meta_json ?? null,
    ],
  );
}

export function insertJournalInTxn(db: DbSession, row: JournalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      row.turn_id, row.signal_id, row.corr_id, row.target, row.cell_type, row.partition_key, row.scope_key, row.permit_id,
      row.audit_meta_json, row.input_json, row.pre_state_json, row.prefetched_json, row.ctx_ts, row.outcome, row.duration_ms,
      row.attempts, row.budget_spent, row.error_code, row.state_diff_json, row.effects_json, row.logs_json, row.ingest_ts,
    ],
  );
}

export function enqueueReplyInTxn(
  db: DbSession, outboxId: string, scopeKey: string, replyTo: string, signalId: string, reply: IoReply, dedupPrefix: string, nowMs: number,
): void {
  const src = db.get<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number }>(
    "SELECT permit_id, root_id, corr_id, priority, schema_ver FROM signals WHERE id = ? LIMIT 1",
    [signalId],
  );
  insertSignalInTxn(db, {
    id: `${dedupPrefix}_${outboxId}`, target: replyTo, target_cell: null, payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "", root_id: src?.root_id ?? "", scope_key: scopeKey, corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId, cancel_key: null, deliver_at: nowMs, idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: src !== null ? reqSignalPriority(src.priority) : "WORK", schema_ver: src?.schema_ver ?? 1,
    precondition_json: null, taint: "untrusted", status: "queued", audit_meta_json: null,
  });
}

export function insertAdmittedSignalInTxn(
  db: DbSession,
  input: {
    readonly signalId: string; readonly permitId: string; readonly rootId: string; readonly scopeKey: string;
    readonly corrId: string; readonly resolvedTarget: string; readonly auditPayloadJson: string;
    readonly idempotencyKey: string; readonly priority: SignalInsert["priority"]; readonly schemaVer: number;
    readonly preconditionJson: string | null; readonly taint: "clean" | "untrusted"; readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup = db.get<CorrIdSqlRow>("SELECT id, corr_id FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1", [input.scopeKey, input.resolvedTarget, input.idempotencyKey]);
  if (dup !== null) return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
  insertSignalInTxn(db, {
    id: input.signalId, target: input.resolvedTarget, target_cell: null, payload_ref: input.auditPayloadJson,
    permit_id: input.permitId, root_id: input.rootId, scope_key: input.scopeKey, corr_id: input.corrId,
    causation_id: null, cancel_key: null, deliver_at: nowMs, idempotency_key: input.idempotencyKey,
    priority: input.priority, schema_ver: input.schemaVer, precondition_json: input.preconditionJson,
    taint: input.taint, status: "queued", audit_meta_json: input.auditMetaJson,
  });
  for (const sha of extractBlobShas(input.auditPayloadJson)) {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [sha, input.scopeKey, input.signalId]);
  }
  bumpWriteSeq(db);
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function commitTurnPlan(store: EngineStoreHandle, plan: TurnCommitPlan): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [plan.terminalStatus, plan.signalId]);
    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.cellWrite !== null) {
      const cw = plan.cellWrite;
      if (cw.mode === "delete") {
        db.run("UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [cw.lastTs, cw.nextEpoch, cw.lastTs, cw.cellType, cw.scopeKey, cw.partitionKey]);
        db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'cell' AND ref_id = ?", [cw.scopeKey, `${cw.cellType}:${cw.partitionKey}`]);
      } else {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
          [cw.cellType, cw.scopeKey, cw.partitionKey, cw.schemaVer, cw.nextEpoch, cw.nextTaint, cw.nextJsonState ?? "null", cw.lastTs],
        );
      }
    }
    for (const c of plan.cancelMatches) {
      db.run(`UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.matchKind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued'`, [plan.journalRow.scope_key, c.matchValue]);
    }
    for (const child of plan.childSignals) insertSignalInTxn(db, child);
    for (const item of plan.ioOutboxItems) {
      db.run(
        "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
        [item.id, item.signal_id, plan.journalRow.permit_id, item.resource_id, item.op, item.scope_key, item.req_json, item.reply_to, item.idempotency_key, item.deliver_at, item.created_at],
      );
    }
    detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlan(store: EngineStoreHandle, plan: TurnFaultPlan): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const updated = db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [plan.nextSignalStatus, plan.nextDeliverAt, plan.signalId]);
    if (updated.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.quarantineCell !== null) {
      db.run("UPDATE cells SET status = 'quarantined', paused_until = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [plan.journalRow.ingest_ts, plan.quarantineCell.cellType, plan.quarantineCell.scopeKey, plan.quarantineCell.partitionKey]);
    }
    if (plan.revokePermitId !== null) {
      db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journalRow.ingest_ts, plan.revokePermitId]);
      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [plan.revokePermitId]);
    }
    for (const refundId of plan.refundBudgetPermitIds) db.run("UPDATE permits SET turn_budget = turn_budget + 1 WHERE id = ?", [refundId]);
    if (plan.nextSignalStatus === "dlq") detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: 0, failed: 1 };
  });
}

export function insertDeniedJournal(store: EngineStoreHandle, row: JournalInsert): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    bumpWriteSeq(db);
  });
}
```

```typescript
// NEW: packages/engine/src/sqlite-signals-claim.wire.ts
import { type EngineStoreHandle, createCapcliError, parseSignalTarget } from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import type { RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { parseEngineRegistryCore } from "./registry.core";
import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
import type { CellSqlRow, DbSession, JournalSqlRow, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types";
import type { PermitRow, SignalRow } from "./store.types";

const QUEUE_MAX_ITEMS = 10_000;

export interface AdmissionRowsInTxn {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

const targetCellPart = (target: string, targetCell: string | null, registry: EngineRegistry | null): { readonly cellId: string; readonly partitionKey: string } | null => {
  if (target.startsWith("io.")) return null;
  if (targetCell !== null) {
    return registry?.cells[targetCell]?.concurrency.mode === "singleton" ? { cellId: targetCell, partitionKey: "_singleton" } : null;
  }
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell") return null;
  const pk = parsed.partitionKey ?? (registry?.cells[parsed.cellId]?.concurrency.mode === "singleton" ? "_singleton" : "");
  return pk.length > 0 ? { cellId: parsed.cellId, partitionKey: pk } : null;
};

export function readAdmissionRowsInTxn(db: DbSession, cellType: string, partitionKey: string, scopeKey: string, permitId: string, corrId?: string): AdmissionRowsInTxn {
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permitId]);
  const cRow =
    cellType.length > 0
      ? db.get<CellSqlRow>("SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1", [cellType, scopeKey, partitionKey])
      : null;
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: cRow === null ? 0 : decodeCellRow(cRow).state_epoch,
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= QUEUE_MAX_ITEMS,
    registryJson: activeRegistryJson(db),
  };
}

export function readTurnRows(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
  return withEngineDb(store, "ro", (db) => {
    const registryRaw = activeRegistryJson(db);
    const registry = registryRaw !== null ? parseEngineRegistryCore(registryRaw) : null;
    const part = targetCellPart(signal.target, signal.target_cell, registry);
    const cRow =
      part !== null
        ? db.get<CellSqlRow>("SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1", [part.cellId, signal.scope_key, part.partitionKey])
        : null;
    const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.permit_id]);
    const rootRow = signal.root_id !== signal.permit_id ? db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.root_id]) : null;
    const corrTurnCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount,
      registryJson: registryRaw,
    };
  });
}

const busyKeyOf = (scopeKey: string, target: string, targetCell: string | null, registry: EngineRegistry | null): string => {
  const part = targetCellPart(target, targetCell, registry);
  return part !== null ? `${scopeKey}\0${part.cellId}\0${part.partitionKey}` : `${scopeKey}\0${targetCell ?? ""}\0${target}`;
};

const isCellStatusBlocked = (db: DbSession, sig: SignalRow, registry: EngineRegistry | null): boolean => {
  const part = targetCellPart(sig.target, sig.target_cell, registry);
  const row =
    part !== null
      ? db.get<{ status: string }>("SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1", [part.cellId, sig.scope_key, part.partitionKey])
      : (() => {
          const { cellType } = safeParseTargetCellPartsCore(sig.target);
          return cellType.length === 0 ? null : db.get<{ status: string }>("SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL ORDER BY state_epoch DESC LIMIT 1", [cellType, sig.scope_key]);
        })();
  return row !== null && (row.status === "quarantined" || row.status === "paused" || row.status === "retired");
};

export function claimNextSignals(store: EngineStoreHandle, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0) return [];
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const busy = new Set<string>(db.all<SignalSqlRow>("SELECT * FROM signals WHERE status = 'leased'").map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)));
    const candidates = db.all<SignalSqlRow>("SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?", [nowMs, Math.max(limit * 4, 16)]).map(decodeSignalRow);
    const claimed: SignalRow[] = [];
    for (const sig of candidates) {
      if (claimed.length >= limit) break;
      const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell, registry);
      if (busy.has(key) || isCellStatusBlocked(db, sig, registry)) continue;
      if (db.run("UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'", [leaseUntil, sig.id]).changes === 1) {
        busy.add(key);
        claimed.push({ ...sig, status: "leased", leased_until: leaseUntil, attempts: sig.attempts + 1 });
      }
    }
    return claimed;
  });
}

export function preDebitPermitBudget(store: EngineStoreHandle, permitId: string, rootId: string, units: number): void {
  inImmediateTxn(store, (db) => {
    if (db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]).changes === 0) {
      throw createCapcliError("E_BUDGET_EXHAUSTED", `permit ${permitId} budget exhausted`, "caller");
    }
    if (rootId !== permitId && db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, rootId, units]).changes === 0) {
      throw createCapcliError("E_BUDGET_EXHAUSTED", `root permit ${rootId} budget exhausted`, "caller");
    }
    bumpWriteSeq(db);
  });
}

export const readJournalByCorrRows = (store: EngineStoreHandle, corrId: string) =>
  withEngineDb(store, "ro", (db) => db.all<JournalSqlRow>("SELECT * FROM journal WHERE corr_id = ? ORDER BY seq ASC", [corrId]).map(decodeJournalRow));
```

```typescript
// NEW: packages/engine/src/sqlite-signals-lease.wire.ts
import { type AdmissionEmitResult, type EngineStoreHandle, JOURNAL_OUTCOMES, type WaitStatus, canonicalizeJcs, createCapcliError, deriveTurnUuidCore } from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import { parseEngineRegistryCore } from "./registry.core";
import { sleepMsAdapter } from "./runtime.adapter";
import { activeRegistryJson, bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeSignalRow } from "./sqlite-row.core";
import type { CorrIdSqlRow, DbSession, SignalSqlRow } from "./sqlite-row.types";
import { insertJournalInTxn } from "./sqlite-signals-write.wire";
import type { JournalInsert } from "./store.types";

const TERMINAL_SIGNAL_STATUSES: readonly string[] = Object.freeze(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);

const reclaimSignalsInTxn = (db: DbSession, nowMs: number, leaseReclaimCode: string): number => {
  let reclaimed = 0;
  for (const raw of db.all<SignalSqlRow>("SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?", [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]).changes !== 1) continue;
    reclaimed += 1;
    const { cellType, partitionKey } = safeParseTargetCellPartsCore(sig.target, sig.target_cell);
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuidCore(sig.permit_id, sig.id, sig.attempts, sha256HexAdapter), signal_id: sig.id, corr_id: sig.corr_id,
      target: sig.target, cell_type: cellType, partition_key: partitionKey, scope_key: sig.scope_key, permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json, input_json: sig.payload_ref, pre_state_json: null, prefetched_json: null, ctx_ts: nowMs,
      outcome: "cell_fault", duration_ms: 0, attempts: sig.attempts, budget_spent: 1, error_code: leaseReclaimCode,
      state_diff_json: null, effects_json: "[]", logs_json: canonicalizeJcs([`lease expired and reclaimed for ${sig.target}`]), ingest_ts: nowMs,
    });
  }
  return reclaimed;
};

const reclaimStuckIoInTxn = (db: DbSession, nowMs: number): number => {
  const regRaw = activeRegistryJson(db);
  const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
  let reclaimed = 0;
  for (const row of db.all<{ id: string; resource_id: string; op: string }>("SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?", [nowMs])) {
    const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
    reclaimed +=
      delivery === "at_most_once"
        ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id]).changes
        : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
  }
  return reclaimed;
};

export function reclaimExpiredLeasesDb(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
  return inImmediateTxn(store, (db) => {
    const reclaimed = reclaimSignalsInTxn(db, nowMs, leaseReclaimCode) + reclaimStuckIoInTxn(db, nowMs);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function replayDlqSignalDb(store: EngineStoreHandle, signalId: string, dryRun: boolean, nowMs: number): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db.get<CorrIdSqlRow>("SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1", [signalId, signalId]);
    if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `dlq signal not found ${signalId}`, "caller");
    if (!dryRun) {
      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [nowMs, row.id]);
      bumpWriteSeq(db);
    }
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: !dryRun, deduplicated: false };
  });
}

export const cancelSignalDb = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  inImmediateTxn(store, (db) => db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [cancelKey, scopeKey, scopeKey]).changes);

export async function readWaitSignalStatus(store: EngineStoreHandle, corrId: string, timeoutMs: number, clockFn: () => number): Promise<WaitStatus> {
  const deadline = clockFn() + timeoutMs;
  for (;;) {
    const now = clockFn();
    const rows = withEngineDb(store, "ro", (db) => db.all<{ status: string; deliver_at: number }>("SELECT status, deliver_at FROM signals WHERE corr_id = ?", [corrId]));
    if (rows.length === 0) return "settled";
    if (rows.some((r) => r.status === "ambiguous")) return "parked_gate";
    if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.includes(r.status))) return "settled";
    if (!rows.some((r) => r.status === "leased") && rows.filter((r) => r.status === "queued").every((r) => r.deliver_at > now + 250)) return "parked_backoff";
    if (now >= deadline) return "timeout";
    await sleepMsAdapter(25);
  }
}

export function assertStagedJournalOutcome(row: JournalInsert): JournalInsert {
  if (!JOURNAL_OUTCOMES.includes(row.outcome)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return row;
}
```

```typescript
// NEW: packages/engine/src/sqlite-outbox.wire.ts
import { DAY_MS, type EngineStoreHandle, type IoExecutionResult, type IoReply, type ReconcileIoInput, canonicalizeJcs, createCapcliError, deriveTurnUuidCore, parseJcs, parseSignalTarget } from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import type { IoOutboxQuotaRecord } from "./driver.types";
import type { IoSettleStatus } from "./engine-registry.types";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeIoOutboxRow } from "./sqlite-row.core";
import type { IoOutboxSqlRow } from "./sqlite-row.types";
import { enqueueReplyInTxn, insertJournalInTxn } from "./sqlite-signals-write.wire";
import type { IoOutboxRow, SignalRow } from "./store.types";

const IO_LEASE_MS = 60_000;
const createOutboxError = (msg: string): Error => createCapcliError("E_CONTRACT_VIOLATION", msg, "caller");

export function stageIoProbeOutbox(store: EngineStoreHandle, signal: SignalRow, nowMs: number): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const parsed = parseSignalTarget(signal.target);
    if (parsed.kind !== "io") throw createOutboxError(`invalid io probe target ${signal.target}`);
    db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = ?", [signal.id]);
    db.run(
      "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
      [`io_${signal.id}`, signal.id, signal.permit_id, parsed.resourceId, parsed.op, signal.scope_key, signal.payload_ref, "", signal.idempotency_key, nowMs, nowMs],
    );
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256HexAdapter), signal_id: signal.id,
      corr_id: signal.corr_id, target: signal.target, cell_type: "", partition_key: "", scope_key: signal.scope_key,
      permit_id: signal.permit_id, audit_meta_json: signal.audit_meta_json, input_json: signal.payload_ref,
      pre_state_json: null, prefetched_json: null, ctx_ts: nowMs, outcome: "committed", duration_ms: 0,
      attempts: signal.attempts, budget_spent: 1, error_code: null, state_diff_json: null, effects_json: "[]", logs_json: "[]", ingest_ts: nowMs,
    });
    bumpWriteSeq(db);
    return { claimed: 1, committed: 1, failed: 0 };
  });
}

export function claimPendingIoOutboxIds(store: EngineStoreHandle, nowMs: number, limit: number): readonly string[] {
  return inImmediateTxn(store, (db) => {
    const ids = db.all<{ id: string }>("SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?", [nowMs, limit]).map((r) => r.id);
    const claimed: string[] = [];
    for (const id of ids) {
      if (db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [nowMs + IO_LEASE_MS, id]).changes === 1) claimed.push(id);
    }
    return claimed;
  });
}

export function readIoOutboxItem(store: EngineStoreHandle, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
  return withEngineDb(store, "ro", (db) => {
    const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    const row = decodeIoOutboxRow(raw);
    const permitId = row.permit_id.length > 0 ? row.permit_id : (db.get<{ permit_id: string }>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1", [row.signal_id])?.permit_id ?? "");
    return {
      row, permitId,
      minCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [row.resource_id, outboxId, nowMs - 60_000]),
      monthCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [row.resource_id, outboxId, nowMs - 30 * DAY_MS]),
    };
  });
}

export function markIoOutboxResult(store: EngineStoreHandle, outboxId: string, result: IoExecutionResult, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) return;
    db.run("UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?", [result.status === "retry" ? "pending" : result.status, result.next_deliver_at ?? null, result.http_status ?? null, result.error_code ?? null, outboxId]);
    if (result.status !== "retry" && raw.reply_to.length > 0) {
      enqueueReplyInTxn(db, outboxId, raw.scope_key, raw.reply_to, raw.signal_id, result.reply_payload ?? { ok: result.status === "done" }, "ioreply", nowMs);
    }
    bumpWriteSeq(db);
  });
}

export function reconcileAmbiguousIoRow(store: EngineStoreHandle, input: ReconcileIoInput, normalizedReply: IoReply, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? AND status = 'ambiguous' LIMIT 1", [input.ioId]);
    if (raw === null) return false;
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [input.resolution === "ok" ? "done" : "failed", input.ioId]);
    if (raw.reply_to.length > 0) enqueueReplyInTxn(db, input.ioId, raw.scope_key, raw.reply_to, raw.signal_id, normalizedReply, "reconcile", nowMs);
    bumpWriteSeq(db);
    return true;
  });
}

export function claimPendingScenarioOutbox(store: EngineStoreHandle, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
  return inImmediateTxn(store, (db) => {
    const claimed: IoOutboxRow[] = [];
    for (const id of [...holdKeys].sort()) {
      if (db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [nowMs + IO_LEASE_MS, id]).changes !== 1) continue;
      const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [id]);
      if (raw !== null) claimed.push(decodeIoOutboxRow(raw));
    }
    if (claimed.length > 0) bumpWriteSeq(db);
    return claimed;
  });
}

export function settleScenarioOutboxItem(store: EngineStoreHandle, outboxId: string, status: IoSettleStatus, reply: IoReply | null, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL, http_status = NULL, error_code = NULL WHERE id = ?", [status, outboxId]);
    if (reply !== null && raw.reply_to.length > 0) enqueueReplyInTxn(db, outboxId, raw.scope_key, raw.reply_to, raw.signal_id, reply, "settle", nowMs);
    bumpWriteSeq(db);
  });
}

export const readOutboxSignalPayload = (payloadRef: string): string => {
  const parsed = parseJcs(payloadRef);
  return typeof parsed === "string" ? parsed : canonicalizeJcs(parsed);
};
```

```typescript
// NEW: packages/engine/src/sqlite-blobs.wire.ts
import { type BlobRefInput, type EngineStoreHandle, FROZEN_LIMITS } from "@capcli/protocol";
import { sha256BytesAdapter } from "./crypto.adapter";
import type { ScopedBlobRecord } from "./driver.types";
import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { reqSqlBlob } from "./sqlite-row.core";
import type { BlobScopeSqlRow, BlobSqlRow } from "./sqlite-row.types";

export function putBlobRow(store: EngineStoreHandle, bytes: Uint8Array, mime: string, ref: BlobRefInput, nowMs: number): string {
  const sha = sha256BytesAdapter(bytes);
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [sha, ref.scopeKey, ref.refKind, ref.refId]);
    bumpWriteSeq(db);
  });
  return sha;
}

export function getBlobRow(store: EngineStoreHandle, sha256: string): ScopedBlobRecord | null {
  return withEngineDb(store, "ro", (db) => {
    const row = db.get<BlobSqlRow>("SELECT * FROM blobs WHERE sha256 = ?", [sha256]);
    if (row === null) return null;
    const scopes = db.all<BlobScopeSqlRow>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?", [sha256]).map((s) => s.scope_key);
    return { blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at }, scopes };
  });
}

export function attachBlobRefRow(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [sha256, ref.scopeKey, ref.refKind, ref.refId]);
    bumpWriteSeq(db);
  });
}

export function detachBlobRefsRow(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return inImmediateTxn(store, (db) => {
    const changes = db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes;
    if (changes > 0) bumpWriteSeq(db);
    return changes;
  });
}

export function sweepLifecycleRows(store: EngineStoreHandle, nowMs: number): { readonly tombstonesDeleted: number; readonly blobsDeleted: number } {
  return inImmediateTxn(store, (db) => {
    const tombstonesDeleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS]).changes;
    const blobsDeleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS]).changes;
    if (tombstonesDeleted + blobsDeleted > 0) bumpWriteSeq(db);
    return { tombstonesDeleted, blobsDeleted };
  });
}
```

```typescript
// NEW: packages/engine/src/sqlite-backup.wire.ts
import { DAY_MS, DEFAULT_SYSTEM_LIMITS, type EngineStoreHandle, type SnapshotBackupResult, assertSnapshotId, createCapcliError } from "@capcli/protocol";
import { unlinkFileAdapter } from "./fs-safe.adapter";
import {
  checkpointSqliteTruncateAdapter,
  readDbInstanceIdAdapter,
  renameSnapshotFileAdapter,
  stageVerifiedSnapshotCopyAdapter,
  vacuumIntoFileAdapter,
  withEngineDb,
} from "./sqlite-pool.adapter";
import { decodeJournalRow } from "./sqlite-row.core";
import type { JournalSqlRow } from "./sqlite-row.types";
import type { JournalRow } from "./store.types";

export function unlinkStaleWalSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) unlinkFileAdapter(`${dbPath}${suffix}`);
}

export function vacuumBackup(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe backup destDir ${destDir}`, "caller");
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  vacuumIntoFileAdapter(store, destDir, filePath);
  return { snapshotId, filePath };
}

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopyAdapter(snapshotPath, tmp);
  unlinkStaleWalSidecars(dbPath);
  renameSnapshotFileAdapter(tmp, dbPath);
}

export const checkpointSqliteTruncate = (dbPath: string): void => checkpointSqliteTruncateAdapter(dbPath);
export const readDbInstanceId = (dbPath: string): string => readDbInstanceIdAdapter(dbPath);

export function readColdJournalRows(store: EngineStoreHandle, cutoffTs: number, maxJournalHotDays: number = DEFAULT_SYSTEM_LIMITS.max_journal_hot_days): readonly JournalRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS]).map(decodeJournalRow),
  );
}

export function deleteArchivedJournalRows(store: EngineStoreHandle, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0;
  return withEngineDb(store, "immediate", (db) =>
    db.run(`DELETE FROM journal WHERE seq IN (${seqs.map(() => "?").join(", ")})`, seqs).changes,
  );
}
```

```typescript
// NEW: packages/engine/src/vault.wire.ts
import { type VaultRef, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { readConfinedBytesAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter";
import { nowMsAdapter } from "./runtime.adapter";
import { clearVaultCacheAdapter, deleteVaultCacheAdapter, readVaultCacheAdapter, readVaultEnvAdapter, writeVaultCacheAdapter } from "./vault.adapter";

const MAX_SECRET_BYTES = 65_536;
const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
const vaultEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
const vaultRoot = (stateDir: string): string => `${stateDir}/private/vault`;

const resolveOneSecret = (stateDir: string, ref: VaultRef, nowMs: number): string => {
  const rel = vaultRelPath(ref);
  const envVal = readVaultEnvAdapter(vaultEnvKey(rel));
  if (envVal !== undefined) return envVal;
  const cacheKey = `${stateDir}\0${ref}`;
  const cached = readVaultCacheAdapter(cacheKey, `${vaultRoot(stateDir)}/${rel}`, nowMs);
  if (cached.hit) return cached.value;
  const bytes = readConfinedBytesAdapter(vaultRoot(stateDir), rel, MAX_SECRET_BYTES);
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  writeVaultCacheAdapter(cacheKey, value, cached.mtimeMs, nowMs);
  return value;
};

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string, nowMs: number = nowMsAdapter()): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ref of vaultRefs) out[ref] = resolveOneSecret(stateDir, ref, nowMs);
  return out;
}

export function writeVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  const rel = vaultRelPath(vaultRef);
  writeFileAtomicAdapter(`${vaultRoot(stateDir)}/${rel}`, new TextEncoder().encode(secretValue), { mode: 0o600 });
  deleteVaultCacheAdapter(`${stateDir}\0${vaultRef}`);
}

export function reloadVaultCache(vaultRefs: readonly VaultRef[], stateDir: string): number {
  clearVaultCacheAdapter();
  const nowMs = nowMsAdapter();
  for (const ref of vaultRefs) resolveOneSecret(stateDir, ref, nowMs);
  return vaultRefs.length;
}
```

```typescript
// NEW: packages/engine/src/s3.wire.ts
import { hmacSha256BytesAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
import type { S3AdapterDeps, S3GetObjectResult } from "./engine-registry.types";
import { nowMsAdapter } from "./runtime.adapter";
import { s3DeleteObjectAdapter, s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter";
import { signS3RequestCore } from "./s3-sigv4.core";

const S3_CRYPTO = { sha256Hex: sha256HexAdapter, hmacSha256Bytes: hmacSha256BytesAdapter };
const S3_DEPS: S3AdapterDeps = {
  signRequest: (method, urlStr, headers, payloadSha256, creds) => signS3RequestCore(method, urlStr, headers, payloadSha256, creds, S3_CRYPTO),
  sha256Bytes: sha256BytesAdapter,
  nowMs: nowMsAdapter,
};

export const s3PutObject = (url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<string | null> =>
  s3PutObjectAdapter(url, headers, body, S3_DEPS);
export const s3GetObject = (url: string, headers: Readonly<Record<string, string>> = {}): Promise<S3GetObjectResult | null> =>
  s3GetObjectAdapter(url, headers, S3_DEPS);
export const s3DeleteObject = (url: string): Promise<void> => s3DeleteObjectAdapter(url, S3_DEPS);
export const s3ListKeys = (prefixUrl: string): Promise<readonly string[]> => s3ListKeysAdapter(prefixUrl, S3_DEPS);
```

```typescript
// NEW: packages/engine/src/engine-platform.wire.ts
import type { EngineStoreHandle, RegistryJson, SourceArchiveEntry } from "@capcli/protocol";
import { decodeBase64Adapter, decodeBase64TextAdapter, encodeBase64Adapter, encodeBase64BytesAdapter, hmacSha256HexAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
import type { EgressFetchRequest, HttpTransportResponse, ReadCappedStreamFn } from "./engine-registry.types";
import { fileExistsAdapter, readConfinedBytesAdapter, readFileBytesAdapter, readOptionalFileTextAdapter, unlinkFileAdapter, walkSafeDirAdapter, writeConfinedFileAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter";
import { fetchWithHardenedRedirectsAdapter } from "./http.adapter";
import { assertSafeIpLiteralCore } from "./io.core";
import { parseRegistryJsonCore } from "./registry.core";
import { newUuidAdapter, nowMsAdapter, sleepMsAdapter, stderrLogAdapter } from "./runtime.adapter";
import { withEngineDb as withEngineDbAdapter } from "./sqlite-pool.adapter";
import type { DbSession } from "./sqlite-row.types";
import { readCappedStreamAdapter } from "./stream.adapter";
import { formatWebhookTargetCore } from "./webhook.core";

export const sha256Hex = (data: string): string => sha256HexAdapter(data);
export const sha256Bytes = (bytes: Uint8Array): string => sha256BytesAdapter(bytes);
export const hmacSha256Hex = (key: string, message: string): string => hmacSha256HexAdapter(key, message);
export const encodeBase64 = (data: string): string => encodeBase64Adapter(data);
export const encodeBase64Bytes = (bytes: Uint8Array): string => encodeBase64BytesAdapter(bytes);
export const decodeBase64 = (encoded: string): Uint8Array => decodeBase64Adapter(encoded);
export const decodeBase64Text = (encoded: string): string => decodeBase64TextAdapter(encoded);
export const nowMs = (): number => nowMsAdapter();
export const newUuid = (): string => newUuidAdapter();
export const sleepMs = (ms: number): Promise<void> => sleepMsAdapter(ms);
export const stderrLog = (event: string, fields: Readonly<Record<string, string | number | boolean>>): void => stderrLogAdapter(event, fields);
export const readCappedStream: ReadCappedStreamFn = (stream, maxBytes, label, onOverflow) => readCappedStreamAdapter(stream, maxBytes, label, onOverflow);
export const fetchWithHardenedRedirects = (req: EgressFetchRequest): Promise<HttpTransportResponse> =>
  fetchWithHardenedRedirectsAdapter(req, { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter });
export const writeFileAtomic = (filePath: string, bytes: Uint8Array, opts?: { readonly mode?: number; readonly dirMode?: number }): void => writeFileAtomicAdapter(filePath, bytes, opts);
export const writeConfinedFile = (rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: { readonly mode?: number }): void => writeConfinedFileAdapter(rootDir, rawRelPath, bytes, opts);
export const readConfinedBytes = (rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array => readConfinedBytesAdapter(rootDir, rawRelPath, maxBytes);
export const walkSafeDir = (rootDir: string, opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number }): readonly SourceArchiveEntry[] => walkSafeDirAdapter(rootDir, opts);
export const readOptionalFileText = (filePath: string): string | null => readOptionalFileTextAdapter(filePath);
export const readFileBytes = (filePath: string, maxBytes?: number): Uint8Array => readFileBytesAdapter(filePath, maxBytes);
export const fileExists = (filePath: string): boolean => fileExistsAdapter(filePath);
export const unlinkFile = (filePath: string): void => unlinkFileAdapter(filePath);
export const parseRegistryJson = (rawJson: string): RegistryJson => parseRegistryJsonCore(rawJson);
export const formatWebhookTarget = (baseTarget: string, partitionKey?: string): string => formatWebhookTargetCore(baseTarget, partitionKey);
export const withEngineDb = <T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T => withEngineDbAdapter(store, mode, fn);
```

Ready for **Part 6/8** (`@capcli/engine` existing `*.wire.ts` updates + `index.ts` + `engine.test.ts`).


### Part 6/8 — `@capcli/engine` wire updates + `index.ts` + `engine.test.ts`

```typescript
// REPLACE: packages/engine/src/admission.wire.ts
import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuidCore,
  parseSignalTarget,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
  deriveRequiredRightCore,
} from "./dispatch-admission.core";
import type { AdmissionContext } from "./driver.types";
import { evaluateAdmissionFenceCore } from "./fence.core";
import { readFreeDiskPctAdapter } from "./fs-safe.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { assertNoVaultLeakCore, redactSecrets } from "./privacy.core";
import { parseEngineRegistryCore } from "./registry.core";
import { nowMsAdapter } from "./runtime.adapter";
import { inImmediateTxn } from "./sqlite-pool.adapter";
import type { DbSession } from "./sqlite-row.types";
import { readAdmissionRowsInTxn } from "./sqlite-signals-claim.wire";
import { insertAdmittedSignalInTxn, insertDeniedJournal } from "./sqlite-signals-write.wire";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { resolveVaultSecrets } from "./vault.wire";

function validateAdmissionChecks(
  input: AdmissionEmitInput,
  adm: AdmissionContext,
  auditPayloadJson: string,
  preVaultSet: ReadonlySet<string>,
  preVaultLiterals: readonly string[],
): void {
  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
  }
  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
    throw createCapcliError("E_PERMISSION_DENIED", `missing right for target ${adm.resolvedTarget}`, "caller");
  }
  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  if (adm.vaultRefs.length > 0) {
    if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
      throw createCapcliError("E_CAS_DRIFT", "active bundle vault refs changed during admission; retry", "engine");
    }
    assertNoVaultLeakCore(auditPayloadJson, preVaultLiterals);
  }
}

function admitInTxn(
  db: DbSession,
  env: ReturnType<typeof readInstanceConfig>["env"],
  input: AdmissionEmitInput,
  auditPayloadJson: string,
  cellType: string,
  partitionKey: string,
  preVaultSet: ReadonlySet<string>,
  preVaultLiterals: readonly string[],
  now: number,
): AdmissionEmitResult {
  const rawAdm = readAdmissionRowsInTxn(db, cellType, partitionKey, input.scopeKey, input.permitId, input.corrId);
  const reg = rawAdm.registryJson !== null ? parseEngineRegistryCore(rawAdm.registryJson) : null;
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm);
  validateAdmissionChecks(input, adm, auditPayloadJson, preVaultSet, preVaultLiterals);
  return insertAdmittedSignalInTxn(
    db,
    {
      signalId: input.signalId, permitId: input.permitId, rootId: adm.rootId, scopeKey: input.scopeKey,
      corrId: input.corrId ?? input.signalId, resolvedTarget: adm.resolvedTarget, auditPayloadJson,
      idempotencyKey: input.dedupKey ?? deriveTurnUuidCore(input.permitId, input.signalId, 0, sha256HexAdapter),
      priority: input.priority ?? "WORK", schemaVer: cellType.length > 0 ? (reg?.cells[cellType]?.schemaVer ?? 1) : 1,
      preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint, auditMetaJson: input.auditMetaJson ?? null,
    },
    now,
  );
}

function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayloadJson: string, now: number): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const config = readInstanceConfig(store);
  if (config.topology_mode === "sharded" && input.scopeKey === "*") {
    throw createCapcliError("E_SCOPE_DENIED", "wildcard scope_key disabled in sharded mode", "caller");
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cellId : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (readActiveRegistry(store)?.resources[parsed.resourceId]?.vaultRefs ?? []) : [];
  const preVaultLiterals =
    preVaultRefs.length > 0 ? Object.values(resolveVaultSecrets(preVaultRefs, deriveStateDirFromDbPathCore(store.dbPath))) : [];
  return inImmediateTxn(store, (db) =>
    admitInTxn(db, config.env, input, auditPayloadJson, cellType, partitionKey, new Set(preVaultRefs), preVaultLiterals, now),
  );
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const now = nowMsAdapter();
  const auditPayload = redactSecrets(input.payload, input.schema);
  try {
    return admitSignalInner(store, input, canonicalizeJcs(auditPayload), now);
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const denied = buildDeniedJournalCore(
        input.target, input.scopeKey, input.permitId, input.corrId ?? input.signalId, input.signalId,
        err.diagnostic.code, canonicalizeJcs(auditPayload), input.auditMetaJson ?? null, now, sha256HexAdapter,
      );
      insertDeniedJournal(store, denied);
      throw new CapcliDomainError(err.name, err.exitCode, { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` }, err.message);
    }
    throw err;
  }
}
```

```typescript
// NEW: packages/engine/src/dispatch-exec.wire.ts
import {
  type CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewDefinition,
  type ViewFenceSpec,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  buildFenceViewDefCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
} from "./dispatch-admission.core";
import { planTurnCommitCore, planTurnFaultCore } from "./dispatch-plan.core";
import {
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildClaimedTurnContextCore,
  buildTurnInputCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch-turn.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { evaluatePreTurnFenceCore } from "./fence.core";
import { readFreeDiskPctAdapter, readOptionalFileTextAdapter } from "./fs-safe.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { assertNoVaultLeakCore, redactSecrets } from "./privacy.core";
import { nowMsAdapter, stderrLogAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
import { stageIoProbeOutbox } from "./sqlite-outbox.wire";
import { claimNextSignals, preDebitPermitBudget, readTurnRows } from "./sqlite-signals-claim.wire";
import { reclaimExpiredLeasesDb } from "./sqlite-signals-lease.wire";
import { commitTurnFaultPlan, commitTurnPlan } from "./sqlite-signals-write.wire";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
import type { SignalRow } from "./store.types";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { resolveVaultSecrets } from "./vault.wire";
import { computeViewResultHashCore } from "./view.core";
import { executeViewQuery } from "./view.wire";

export type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly prefetched: Readonly<Record<string, TurnViewData>>;
      readonly registry: EngineRegistry | null;
      readonly vaultLiterals: readonly string[];
    };

export function executeTurnPrefetches(
  store: EngineStoreHandle, scopeKey: string, prefetchDefs: readonly ClaimedPrefetchRequest[], maxPrefetchBytes: number,
): Readonly<Record<string, TurnViewData>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = executeViewQuery(store, req.def, { scopeKey, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(entry));
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
    }
    out[req.slot] = entry;
  }
  return out;
}

const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: EngineRegistry | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(Object.entries(registry?.views ?? {}).map(([id, v]) => [id, v.secretCols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of Object.entries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = { ...view, items: view.items.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !secretCols.has(k)))) };
  }
  return canonicalizeJcs(redacted);
};

export function resolveFenceViewSha(
  store: EngineStoreHandle, bundleDir: string, viewFence: ViewFenceSpec, scopeKey: string,
  registry: EngineRegistry | null, resolveDefaultViewSql?: (viewId: string) => string | null,
): string {
  const viewId = viewFence.view_id;
  const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`) ?? resolveDefaultViewSql?.(viewId) ?? null;
  if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `no sql resolvable for fence view ${viewId}`, "caller");
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = executeViewQuery(store, def, { scopeKey, params: viewFence.params, afterKey: win?.after_key, cutKey: win?.cut_key });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of Object.entries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols, sha256HexAdapter);
}

export const resolveViewDefFromBundle = (bundleDir: string, registry: EngineRegistry | null): ((viewId: string) => ViewDefinition | null) =>
  (viewId: string) => {
    const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };

export function prepareTurnExecution(
  store: EngineStoreHandle, bundleDir: string, sig: SignalRow, turnStart: number, limits: SystemLimits, markDebited: () => void,
): PreparedTurn {
  const registry = readActiveRegistry(store);
  const turnCtx = buildClaimedTurnContextCore(sig, registry, readTurnRows(store, sig), limits, resolveViewDefFromBundle(bundleDir, registry));
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecrets(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), prefetched, registry, vaultLiterals };
}

export function validateTurnOutputEffects(turnCtx: ClaimedTurnContext, output: TurnOutputEnvelope, vaultLiterals: readonly string[]): string | null {
  assertNoVaultLeakCore(canonicalizeJcs(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
    const errors = validateSchemaNodeCore(check.schema, check.value);
    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

export function finalizeTurnExecution(
  store: EngineStoreHandle, sig: SignalRow, turnCtx: ClaimedTurnContext, turnInput: TurnInputEnvelope,
  prefetched: Readonly<Record<string, TurnViewData>>, registry: EngineRegistry | null,
  output: TurnOutputEnvelope, vaultLiterals: readonly string[], turnStart: number,
): DispatchCycleResult {
  validateTurnOutputEffects(turnCtx, output, vaultLiterals);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput, state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const now = nowMsAdapter();
  const plan = planTurnCommitCore(
    sig, turnCtx, output, redactedInput, redactPrefetchedViews(prefetched, registry),
    redactedState !== null ? canonicalizeJcs(redactedState) : null, now, now - turnStart, sha256HexAdapter,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlan(store, plan);
  const elapsed = nowMsAdapter() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    stderrLogAdapter("txn_budget_exceeded", { op: "turn_commit", signal_id: sig.id, elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
  }
  return committed;
}

export function recordTurnFailure(
  store: EngineStoreHandle, sig: SignalRow,
  fault: { readonly code: DiagnosticCode; readonly culprit: Culprit; readonly reason: string; readonly domainError: CapcliDomainError | null },
  turnStart: number, limits: SystemLimits, budgetDebited: boolean,
): DispatchCycleResult {
  const now = nowMsAdapter();
  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart, limits.max_attempts, budgetDebited, sha256HexAdapter);
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pauseEngineDispatch) throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
  return res;
}

export function claimDispatchBatch(store: EngineStoreHandle, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeasesDb(store, tickNow, "E_LEASE_RECLAIMED");
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}
```

```typescript
// REPLACE: packages/engine/src/dispatch.wire.ts
import {
  type AdmissionEmitResult,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type MirrorConfig,
  type MirrorLease,
  type SystemLimits,
  type WaitStatus,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertAllSettledCore, extractFaultInfoCore } from "./dispatch-admission.core";
import { claimDispatchBatch, finalizeTurnExecution, prepareTurnExecution, recordTurnFailure } from "./dispatch-exec.wire";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { nowMsAdapter } from "./runtime.adapter";
import { readJournalByCorrRows } from "./sqlite-signals-claim.wire";
import { cancelSignalDb, readWaitSignalStatus, reclaimExpiredLeasesDb, replayDlqSignalDb } from "./sqlite-signals-lease.wire";
import type { JournalRow, SignalRow } from "./store.types";
import { readInstanceConfig } from "./store.wire";
import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";

const targetCellIdOf = (sig: SignalRow): string => {
  if (sig.target_cell !== null && sig.target_cell.length > 0) return sig.target_cell;
  const parsed = parseSignalTarget(sig.target);
  return parsed.kind === "cell" ? parsed.cellId : "";
};

async function executeSingleTurn(
  store: EngineStoreHandle, bundleDir: string, sig: SignalRow, turnStart: number, limits: SystemLimits,
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => { budgetDebited = true; });
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(cellWorkerPath(bundleDir, targetCellIdOf(sig)), prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
    return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, prep.prefetched, prep.registry, output, prep.vaultLiterals, turnStart);
  } catch (err) {
    return recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
  }
}

export async function runDispatchTick(
  store: EngineStoreHandle, bundleDir: string, nowMs?: number, limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
  const summary = settled.reduce(
    (acc, r) => (r.status === "fulfilled" ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed } : acc),
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
    const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
    const refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, mirror: refreshed };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}

export function runDispatchBatchSync(
  store: EngineStoreHandle, bundleDir: string, nowMs?: number, limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): DispatchCycleResult {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits, 1);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    let budgetDebited = false;
    try {
      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => { budgetDebited = true; });
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store, sig, prep.turnCtx, prep.turnInput, prep.prefetched, prep.registry,
              runColdCellWorkerSync(cellWorkerPath(bundleDir, targetCellIdOf(sig)), prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
              prep.vaultLiterals, tickNow,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), tickNow, limits, budgetDebited);
      committed += fault.committed;
      failed += fault.failed;
    }
  }
  return { claimed: claimed.length, committed, failed };
}

export const reclaimExpiredLeases = (store: EngineStoreHandle, nowMs?: number): number => reclaimExpiredLeasesDb(store, nowMs ?? nowMsAdapter(), "E_LEASE_RECLAIMED");
export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> => readWaitSignalStatus(store, corrId, timeoutMs, nowMsAdapter);
export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult => replayDlqSignalDb(store, signalId, dryRun, nowMsAdapter());
export const cancelSignal = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number => cancelSignalDb(store, cancelKey, scopeKey);
export const readJournalByCorr = (store: EngineStoreHandle, corrId: string): readonly JournalRow[] => readJournalByCorrRows(store, corrId);
```

```typescript
// NEW: packages/engine/src/io-exec.wire.ts
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type EndpointBinding,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { hmacSha256HexAdapter } from "./crypto.adapter";
import type { IoOutboxQuotaRecord } from "./driver.types";
import type { HttpTransportResponse } from "./engine-registry.types";
import { fetchWithHardenedRedirectsAdapter } from "./http.adapter";
import {
  assertIoRateQuotaCore,
  assertSafeIpLiteralCore,
  buildIoRequestHeadersCore,
  classifyIoResponseCore,
  classifyIoTransportFaultCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
} from "./io.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { assertNoVaultLeakCore } from "./privacy.core";
import { parseDateMsAdapter } from "./runtime.adapter";
import { markIoOutboxResult } from "./sqlite-outbox.wire";
import { revokePermitRow } from "./sqlite-permits.wire";
import { deriveStateDirFromDbPathCore } from "./store.core";
import { readInstanceConfig } from "./store.wire";
import { readCappedStreamAdapter } from "./stream.adapter";
import { resolveVaultSecrets } from "./vault.wire";

const HTTP_DEPS = { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter };

function failOutbox(store: EngineStoreHandle, outboxId: string, errorCode: CapcliDomainError["diagnostic"]["code"], nowMs: number, httpStatus?: number): IoExecutionResult {
  const result: IoExecutionResult = {
    status: "failed", error_code: errorCode,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    reply_payload: normalizeIoReplyCore(false, undefined, errorCode, httpStatus, outboxId),
  };
  markIoOutboxResult(store, outboxId, result, nowMs);
  return result;
}

function checkUpstreamEchoLeak(store: EngineStoreHandle, outboxId: string, permitId: string, body: string, secretValues: readonly string[], nowMs: number): IoExecutionResult | null {
  try {
    assertNoVaultLeakCore(body, secretValues);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DIAGNOSTIC_CODE_SECRET_LEAK) throw err;
    revokePermitRow(store, permitId, nowMs);
    return failOutbox(store, outboxId, DIAGNOSTIC_CODE_SECRET_LEAK, nowMs);
  }
}

function checkRateQuota(store: EngineStoreHandle, outboxId: string, spec: ResourceSpec, minCount: number, monthCount: number, nowMs: number): IoExecutionResult | null {
  try {
    assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== "E_IO_RATE_LIMIT") throw err;
    const limited: IoExecutionResult = {
      status: "retry", error_code: "E_IO_RATE_LIMIT", next_deliver_at: nowMs + 60_000,
      reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_RATE_LIMIT", 429, outboxId),
    };
    markIoOutboxResult(store, outboxId, limited, nowMs);
    return limited;
  }
}

function finalizeIoResponse(
  store: EngineStoreHandle, outboxId: string, opSpec: ResourceOpSpec, response: HttpTransportResponse, nowMs: number,
): IoExecutionResult {
  const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null, parseDateMsAdapter);
  let parsedBody: ReturnType<typeof parseJcs> | undefined;
  if (baseResult.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failOutbox(store, outboxId, "E_CONTRACT_VIOLATION", nowMs, response.status);
    }
  }
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
  }
  const result: IoExecutionResult = {
    ...baseResult,
    reply_payload: normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId),
  };
  markIoOutboxResult(store, outboxId, result, nowMs);
  return result;
}

async function advanceAtMostOnceLease(
  store: EngineStoreHandle, delivery: ResourceOpSpec["delivery"], nowMs: number, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<MirrorLease | undefined> {
  if (delivery !== "at_most_once" || mirror === undefined) return mirror?.lease;
  const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs);
  return refreshMirrorHeartbeat(mirror.config, shipped, nowMs);
}

async function executeIoRealCall(
  store: EngineStoreHandle, binding: EndpointBinding, spec: ResourceSpec, opSpec: ResourceOpSpec,
  record: IoOutboxQuotaRecord, nowMs: number, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const outboxId = record.row.id;
  try {
    const limited = checkRateQuota(store, outboxId, spec, record.minCount, record.monthCount, nowMs);
    if (limited !== null) return { result: limited, mirror: mirror?.lease };
    const secrets = resolveVaultSecrets(spec.vault_refs, deriveStateDirFromDbPathCore(store.dbPath));
    const secretValues = Object.values(secrets);
    const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(record.row.req_json), binding.egressHosts);
    assertNoVaultLeakCore(record.row.req_json, secretValues);
    const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, record.row.idempotency_key, hmacSha256HexAdapter);
    const nextLease = await advanceAtMostOnceLease(store, opSpec.delivery, nowMs, mirror);
    const body = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : record.row.req_json;
    let response: HttpTransportResponse;
    try {
      response = await fetchWithHardenedRedirectsAdapter(
        { url: targetUrl, method: opSpec.method, headers, body, httpsOnly: false, egressHosts: binding.egressHosts, maxBytes: DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes, timeoutMs: DEFAULT_SYSTEM_LIMITS.timeout_ms },
        HTTP_DEPS,
      );
    } catch (err) {
      const fault = classifyIoTransportFaultCore(opSpec.delivery, record.row.attempts, DEFAULT_SYSTEM_LIMITS.max_attempts, nowMs, outboxId, err instanceof Error ? err.message : String(err));
      markIoOutboxResult(store, outboxId, fault, nowMs);
      return { result: fault, mirror: nextLease };
    }
    const leaked = checkUpstreamEchoLeak(store, outboxId, record.permitId, response.body, secretValues, nowMs);
    return { result: leaked ?? finalizeIoResponse(store, outboxId, opSpec, response, nowMs), mirror: nextLease };
  } catch (err) {
    failOutbox(store, outboxId, err instanceof CapcliDomainError ? err.diagnostic.code : "E_IO_UPSTREAM", nowMs);
    throw err;
  }
}

export function executeIoOutboxRecord(
  store: EngineStoreHandle, record: IoOutboxQuotaRecord, binding: EndpointBinding, spec: ResourceSpec,
  simMode: SimMode, nowMs: number, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const opSpec = spec.operations[record.row.op];
  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${record.row.op}`, "engine");
  if (simMode === "dry-run" || simMode === "mock") {
    if (simMode === "mock" && opSpec.simMock === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
    const mockData = simMode === "mock" ? opSpec.simMock : undefined;
    if (simMode === "mock") {
      const errs = validateSchemaNodeCore(opSpec.res, mockData ?? null);
      if (errs.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", errs[0] ?? "simMock schema mismatch", "cell");
    }
    const dryRes: IoExecutionResult = { status: "done", http_status: 200, reply_payload: normalizeIoReplyCore(true, mockData, undefined, 200, record.row.id) };
    markIoOutboxResult(store, record.row.id, dryRes, nowMs);
    return Promise.resolve({ result: dryRes, mirror: mirror?.lease });
  }
  if (simMode === "prod-only" && readInstanceConfig(store).env !== "prod") {
    throw createCapcliError("E_ENV_MISMATCH", `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`, "caller");
  }
  return executeIoRealCall(store, binding, spec, opSpec, record, nowMs, mirror);
}
```

```typescript
// REPLACE: packages/engine/src/io.wire.ts
import {
  type EndpointBinding,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ReconcileIoInput,
  type ResourceSpec,
  type SimMode,
  assertStrictJcs,
} from "@capcli/protocol";
import { assertAllSettledCore, computeWorkerBatchSizeCore } from "./dispatch-admission.core";
import { executeIoOutboxRecord } from "./io-exec.wire";
import { normalizeIoReplyCore, resolveOutboxEndpointCore } from "./io.core";
import { nowMsAdapter } from "./runtime.adapter";
import { claimPendingIoOutboxIds, readIoOutboxItem, reconcileAmbiguousIoRow } from "./sqlite-outbox.wire";
import { readInstanceConfig } from "./store.wire";

export async function executeIoOutboxItem(
  store: EngineStoreHandle, outboxId: string, binding: EndpointBinding, spec: ResourceSpec,
  simMode: SimMode, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease }, nowMs: number = nowMsAdapter(),
): Promise<IoExecutionResult> {
  return (await executeIoOutboxRecord(store, readIoOutboxItem(store, outboxId, nowMs), binding, spec, simMode, nowMs, mirror)).result;
}

const resolveOutboxTarget = (
  store: EngineStoreHandle, outboxId: string, resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>, simMode: SimMode, nowMs: number,
) => {
  const record = readIoOutboxItem(store, outboxId, nowMs);
  return { record, ...resolveOutboxEndpointCore(record, resources, endpoints, simMode) };
};

export async function runIoOutboxTick(
  store: EngineStoreHandle, resources: Readonly<Record<string, ResourceSpec>>,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease }, nowMs: number = nowMsAdapter(),
): Promise<{ readonly processed: number; readonly mirror?: MirrorLease | undefined }> {
  const config = readInstanceConfig(store);
  const ids = claimPendingIoOutboxIds(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
  if (mirror === undefined) {
    const settled = await Promise.allSettled(
      ids.map(async (id) => {
        const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
        return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
      }),
    );
    assertAllSettledCore(settled, "io outbox");
    return { processed: ids.length };
  }
  let lease = mirror.lease;
  for (const id of ids) {
    const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
    const res = await executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs, { config: mirror.config, lease });
    if (res.mirror !== undefined) lease = res.mirror;
  }
  return { processed: ids.length, mirror: lease };
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedReply = normalizeIoReplyCore(input.resolution === "ok", assertStrictJcs(input.payload ?? null), undefined, undefined, input.ioId);
  return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMsAdapter());
}
```

```diff
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -16,20 +16,16 @@
-import {
-  buildAdmissionContextCore,
-  buildDryRunTurnContextCore,
-  buildSyntheticDryRunSignalCore,
-  buildTurnInputCore,
-  deriveRequiredRightCore,
-  evaluateDryRunWouldDenyCore,
-  resolveDryRunMessageMetaCore,
-} from "./dispatch.core";
-import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle, validateTurnOutputEffects } from "./dispatch.wire";
-import type { EngineRegistry } from "./driver.types";
+import { buildAdmissionContextCore, deriveRequiredRightCore } from "./dispatch-admission.core";
+import { buildDryRunTurnContextCore, buildSyntheticDryRunSignalCore, evaluateDryRunWouldDenyCore, resolveDryRunMessageMetaCore } from "./dispatch-dryrun.core";
+import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle, validateTurnOutputEffects } from "./dispatch-exec.wire";
+import { buildTurnInputCore } from "./dispatch-turn.core";
+import type { EngineRegistry } from "./engine-registry.types";
 import { validateSchemaNodeCore } from "./json-schema.core";
 import { assertPermitRowActiveCore, canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
 import { nowMsAdapter } from "./runtime.adapter";
 import { withEngineDb } from "./sqlite-pool.adapter";
-import { readAdmissionRowsInTxn, readTurnRowsAdapter } from "./sqlite-signals.adapter";
+import { readAdmissionRowsInTxn, readTurnRows } from "./sqlite-signals-claim.wire";
 import { deriveStateDirFromDbPathCore } from "./store.core";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
-import { resolveVaultSecretsAdapter } from "./vault.adapter";
+import { resolveVaultSecrets } from "./vault.wire";
 import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire";
@@ -56,14 +52,18 @@
   const wouldDeny: DiagnosticCode[] = [];
   if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
   if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) wouldDeny.push("E_SCOPE_DENIED");
   if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
   if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_PERMISSION_DENIED");
   if (validateSchemaNodeCore(opSpec.req, input.payload).length > 0) wouldDeny.push("E_CONTRACT_VIOLATION");
   try {
     assertPermitRowActiveCore(rawAdm.permit, "permit", now);
   } catch (err) {
     if (err instanceof CapcliDomainError) wouldDeny.push(err.diagnostic.code);
     else throw err;
   }
   return { ... };
 }
+
+const mergeSchemaViolation = (base: readonly DiagnosticCode[], invalid: boolean): readonly DiagnosticCode[] =>
+  invalid && !base.includes("E_CONTRACT_VIOLATION") ? [...base, "E_CONTRACT_VIOLATION"] : base;
@@ -94,3 +94,3 @@
-  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
+  const rawTurn = readTurnRows(store, syntheticSig);
@@ -122,4 +122,3 @@
-  const wouldDenyBase = evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceOk, now);
-  const wouldDeny =
-    schemaInvalid && !wouldDenyBase.includes("E_CONTRACT_VIOLATION") ? [...wouldDenyBase, "E_CONTRACT_VIOLATION" as const] : wouldDenyBase;
-  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
+  const wouldDeny = mergeSchemaViolation(evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceOk, now), schemaInvalid);
+  const vaultLiterals = Object.values(resolveVaultSecrets(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
```
(Also ensure `simulateIoDryRun` passes `now` properly and `simulateTurn` extracts `const checkFenceOk = (...)` if gate counts 13 branches: `input.viewFence === undefined || ...` + `??` + `?:` -> extracting `checkFenceOk` + `mergeSchemaViolation` brings `simulateTurn` down to 7 branches!)

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -1,4 +1,3 @@
 import type {
   AuthenticatedPermit,
   EngineStoreHandle,
   JcsObject,
@@ -12,7 +11,6 @@
   RegistryJson,
   RuntimeEnv,
-  VaultRef,
 } from "@capcli/protocol";
-import { sha256HexAdapter as sha256Hex } from "./crypto.adapter";
+import { sha256HexAdapter } from "./crypto.adapter";
 import { refreshMirrorHeartbeat } from "./mirror.wire";
@@ -26,18 +24,18 @@
 import { newUuidAdapter, nowMsAdapter } from "./runtime.adapter";
+import { readActiveCells } from "./sqlite-meta.wire";
 import {
-  grantPermitFromGrantorAdapter,
-  insertPermitAdapter,
-  inspectPermitAdapter,
-  listPermitsAdapter,
-  readActiveCellsAdapter,
-  readPermitByHashAdapter,
-  revokePermitAdapter,
-} from "./sqlite-governance.adapter";
-import { resolveVaultSecretsAdapter, writeVaultSecretAdapter } from "./vault.adapter";
+  grantPermitFromGrantorRow,
+  insertPermit,
+  inspectPermitRow,
+  listPermitsRows,
+  readPermitByHash,
+  revokePermitRow,
+} from "./sqlite-permits.wire";
 
 export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
-  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
-  const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
+  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256HexAdapter(ctx.bearerToken) : "";
+  const row = hash.length > 0 ? readPermitByHash(store, hash) : null;
   return assertActivePermitCore(row, ctx, nowMs);
 }
@@ -49,9 +47,9 @@
 function buildGrantRecord(input: PermitGrantInput): {
-  readonly row: Parameters<typeof insertPermitAdapter>[1];
+  readonly row: Parameters<typeof insertPermit>[1];
   readonly result: PermitGrantResult;
 } {
   const scopedKey = narrowScopeKeyCore(input.scope_key);
   const permitId = `perm_${newUuidAdapter().replaceAll("-", "").slice(0, 12)}`;
   const rawToken = `cap_${newUuidAdapter().replaceAll("-", "")}`;
-  return buildNewPermitRecordCore(input, scopedKey, permitId, rawToken, sha256Hex(rawToken));
+  return buildNewPermitRecordCore(input, scopedKey, permitId, rawToken, sha256HexAdapter(rawToken));
 }
 
 export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
   const built = buildGrantRecord(input);
-  return insertPermitAdapter(store, built.row, built.result);
+  return insertPermit(store, built.row, built.result);
 }
 
 export function grantPermitFromGrantor(store: EngineStoreHandle, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
   const built = buildGrantRecord(input);
-  return grantPermitFromGrantorAdapter(store, grantorPermitId, built);
+  return grantPermitFromGrantorRow(store, grantorPermitId, built);
 }
 
 export async function revokePermit(
   store: EngineStoreHandle, permitId: string, mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
 ): Promise<boolean> {
-  const revoked = revokePermitAdapter(store, permitId, nowMsAdapter());
+  const revoked = revokePermitRow(store, permitId, nowMsAdapter());
   if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease);
   return revoked;
 }
 
-export function listPermits(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
-  return listPermitsAdapter(store, scopeKey);
-}
+export const listPermits = (store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] => listPermitsRows(store, scopeKey);
-export function inspectPermit(store: EngineStoreHandle, permitId: string): PermitSummary | null {
-  return inspectPermitAdapter(store, permitId);
-}
+export const inspectPermit = (store: EngineStoreHandle, permitId: string): PermitSummary | null => inspectPermitRow(store, permitId);
@@ -87,12 +85,2 @@
-export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
-  return resolveVaultSecretsAdapter(vaultRefs, stateDir);
-}
-
-export function setVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
-  writeVaultSecretAdapter(stateDir, vaultRef, secretValue);
-}
-
 export function findApprovalGate(
   ...
 ): ... {
-  return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, registry, note);
+  return findMatchingApprovalGateCore(readActiveCells(store, scopeKey), gateId, registry, note);
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -1,4 +1,5 @@
 import {
   CapcliDomainError,
+  DIAGNOSTIC_CODE_PERMIT_INVALID,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
@@ -22,7 +23,9 @@
 import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core";
-import { newUuidAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
-import { readWebhookPermitAdapter } from "./sqlite-governance.adapter";
-import { readPrometheusDbCountsAdapter } from "./sqlite-queries.adapter";
+import { newUuidAdapter, nowMsAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
+import { readPrometheusDbCounts } from "./sqlite-journal.wire";
+import { readWebhookPermit } from "./sqlite-permits.wire";
 import { deriveStateDirFromDbPathCore } from "./store.core";
-import { resolveVaultSecretsAdapter } from "./vault.adapter";
+import { readCappedStreamAdapter } from "./stream.adapter";
+import { resolveVaultSecrets } from "./vault.wire";
@@ -47,12 +50,12 @@
 function mapWebhookErrorStatus(err: Error | null): 400 | 401 | 429 {
   if (!(err instanceof CapcliDomainError)) return 400;
   const code = err.diagnostic.code;
-  if (code === "E_PERMIT_INVALID" || code === "E_PERMIT_REVOKED") return 401;
+  if (code === DIAGNOSTIC_CODE_PERMIT_INVALID || code === "E_PERMIT_REVOKED") return 401;
   if (code === "E_QUEUE_FULL" || code === "E_THRASH_COOLDOWN" || code === "E_BUDGET_EXHAUSTED") return 429;
   return 400;
 }
 
-export function handleWebhookIngress(
+export async function handleWebhookIngress(
   store: EngineStoreHandle, resource: ResourceSpec, input: WebhookIngressInput,
   secrets: readonly string[], targetSchema: SchemaNode, requireClean: boolean,
   maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
-): WebhookIngressResult {
+): Promise<WebhookIngressResult> {
   if (resource.webhook === undefined) return { httpStatus: 400 };
   if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
   try {
-    const permit = assertPermitRowActiveCore(readWebhookPermitAdapter(store, resource.id), "webhook permit", input.nowMs);
+    const permit = assertPermitRowActiveCore(readWebhookPermit(store, resource.id), "webhook permit", input.nowMs);
     const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
-    assertWebhookSignatureCore(
+    await assertWebhookSignatureCore(
       resource.webhook.scheme, input.headers, signedPayload, secrets,
       resource.webhook.toleranceSeconds, input.nowMs, WEBHOOK_CRYPTO,
     );
@@ -98,3 +101,3 @@
 export function renderPrometheusMetrics(store: EngineStoreHandle): string {
-  const counts = readPrometheusDbCountsAdapter(store);
+  const counts = readPrometheusDbCounts(store);
   return formatMetricsPrometheusCore({
@@ -111,17 +114,17 @@
   const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
-  // vault.adapter resolveVaultSecretsAdapter keeps an mtime/TTL cache — no disk stat per POST.
   return startBunWebhookServerAdapter(
     addr,
-    (resourceId, input) => {
+    async (resourceId, input) => {
       const found = byId.get(resourceId);
       if (found?.resource.webhook === undefined) return { httpStatus: 400 };
       try {
         const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
-        const secrets = Object.values(resolveVaultSecretsAdapter(refs, deriveStateDirFromDbPathCore(store.dbPath)));
-        return handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, maxWebhookBytes);
+        const secrets = Object.values(resolveVaultSecrets(refs, deriveStateDirFromDbPathCore(store.dbPath)));
+        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, maxWebhookBytes);
       } catch (err) {
         return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
       }
     },
     () => renderPrometheusMetrics(store),
+    { readCappedStream: readCappedStreamAdapter, nowMs: nowMsAdapter },
   );
 }
```

```diff
--- a/packages/engine/src/data-lifecycle.wire.ts
+++ b/packages/engine/src/data-lifecycle.wire.ts
@@ -8,7 +8,9 @@
   type SnapshotBackupResult,
+  assertSafeRelativePath,
   canonicalizeJcs,
+  createCapcliError,
 } from "@capcli/protocol";
-import { writeCompressedArchiveFileAdapter } from "./bundle-archive.adapter";
+import { compressBytesZstAdapter } from "./bundle-archive.adapter";
 import { hmacSha256HexAdapter } from "./crypto.adapter";
+import { writeFileAtomicAdapter } from "./fs-safe.adapter";
 import { buildMirrorArchiveKeyCore } from "./mirror.core";
 import { pushRestoredMirrorSnapshot } from "./mirror.wire";
 import {
@@ -22,29 +24,13 @@
 import { newUuidAdapter, nowMsAdapter } from "./runtime.adapter";
-import { s3PutObjectAdapter } from "./s3.adapter";
-import {
-  deleteArchivedJournalRowsAdapter,
-  readColdJournalRowsAdapter,
-  readDbInstanceIdAdapter,
-  restoreSnapshotFileAdapter,
-  vacuumBackupAdapter,
-} from "./sqlite-backup.adapter";
-import {
-  attachBlobRefAdapter,
-  detachBlobRefsAdapter,
-  getBlobAdapter,
-  putBlobAdapter,
-  sweepLifecycleRowsAdapter,
-} from "./sqlite-blobs.adapter";
+import { s3PutObject } from "./s3.wire";
+import { deleteArchivedJournalRows, readColdJournalRows, readDbInstanceId, restoreSnapshotFile, vacuumBackup } from "./sqlite-backup.wire";
+import { attachBlobRefRow, detachBlobRefsRow, getBlobRow, putBlobRow, sweepLifecycleRows } from "./sqlite-blobs.wire";
 import { buildJournalArchiveFilenameCore } from "./store.core";
@@ -47,16 +33,16 @@
   assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
-  return putBlobAdapter(store, bytes, mime, ref, nowMs);
+  return putBlobRow(store, bytes, mime, ref, nowMs);
 }
 export function getBlob(...) {
-  const found = getBlobAdapter(store, sha256);
+  const found = getBlobRow(store, sha256);
   ...
 }
-export function attachBlobRef(...) { attachBlobRefAdapter(...); }
+export function attachBlobRef(...) { attachBlobRefRow(...); }
-export function detachBlobRefs(...) { return detachBlobRefsAdapter(...); }
+export function detachBlobRefs(...) { return detachBlobRefsRow(...); }
@@ -87,17 +73,17 @@
-    const coldRows = readColdJournalRowsAdapter(store, nowMs, maxJournalHotDays);
+    const coldRows = readColdJournalRows(store, nowMs, maxJournalHotDays);
     if (coldRows.length > 0) {
       const seqs = coldRows.map((r) => r.seq);
       const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
-      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(coldRows));
+      const archiveBytes = compressBytesZstAdapter(new TextEncoder().encode(canonicalizeJcs(coldRows)));
+      writeFileAtomicAdapter(`${journalArchiveDir}/${assertSafeRelativePath(archiveName)}`, archiveBytes, { mode: 0o600 });
       if (mirror !== undefined) {
         const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
-        const etag = await s3PutObjectAdapter(url, {}, archiveBytes);
-        if (etag === null || etag.length === 0) throw new Error(`mirror archive PUT missing etag ${archiveName}`);
+        const etag = await s3PutObject(url, {}, archiveBytes);
+        if (etag === null || etag.length === 0) throw createCapcliError("E_MIRROR_IO", `mirror archive PUT missing etag ${archiveName}`, "engine");
       }
-      // Delete EXACTLY the archived seq IDs — never a `seq <=` range (hot-row hazard).
-      archivedJournalRows = deleteArchivedJournalRowsAdapter(store, seqs);
+      archivedJournalRows = deleteArchivedJournalRows(store, seqs);
     }
   }
-  const swept = sweepLifecycleRowsAdapter(store, nowMs);
+  const swept = sweepLifecycleRows(store, nowMs);
   return { ...swept, archivedJournalRows };
 }
 export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
   const snapshotId = `snap_${nowMsAdapter()}_${newUuidAdapter().replaceAll("-", "").slice(0, 8)}`;
-  return vacuumBackupAdapter(store, destDir, snapshotId);
+  return vacuumBackup(store, destDir, snapshotId);
 }
 export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
-  restoreSnapshotFileAdapter(dbPath, snapshotPath);
+  restoreSnapshotFile(dbPath, snapshotPath);
   if (mirrorConfig !== undefined) {
-    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceIdAdapter(dbPath));
+    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceId(dbPath));
   }
 }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -12,6 +12,8 @@
-import { compressBytesMapZstAdapter, extractBundleZstAdapter } from "./bundle-archive.adapter";
+import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "./bundle-archive.adapter";
 import { sha256HexAdapter } from "./crypto.adapter";
 import type { EngineRegistry, FullCutoverCommitInput } from "./driver.types";
+import { writeFileAtomicAdapter } from "./fs-safe.adapter";
 import { detectIsolationLevelAdapter } from "./isolation.adapter";
 import { parseEngineRegistryCore, parseRegistryJsonCore } from "./registry.core";
 import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter";
-import {
-  commitCutoverFullAtomicAdapter,
-  execSqliteDdlAdapter,
-  readAppliedBundleAdapter,
-  readRuntimeMetaAdapter,
-  repairQuarantinedCellAdapter,
-  seedRuntimeMetaAdapter,
-} from "./sqlite-governance.adapter";
+import {
+  commitCutoverFullAtomicRaw,
+  execSqliteDdl,
+  readAppliedBundle,
+  readRuntimeMeta,
+  repairQuarantinedCellDb,
+  seedRuntimeMeta,
+} from "./sqlite-meta.wire";
```
(Update calls in `store.wire.ts`: `execSqliteDdl`, `repairQuarantinedCellDb`, `seedRuntimeMeta`, `readRuntimeMeta`, `readAppliedBundle`, `commitCutoverFullAtomicRaw`, and `hydrateBundleArtifacts` calls `unpackBundleZstAdapter` then `for (const file of unpacked.files) writeFileAtomicAdapter(file.filePath, file.bytes, { mode: 0o600 }); return unpacked.root;`.)

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -12,2 +12,3 @@
 import { assertNoVaultLeakCore } from "./privacy.core";
 import { utf8ByteLengthAdapter } from "./runtime.adapter";
+import { readCappedStreamAdapter } from "./stream.adapter";
 import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
@@ -35,3 +36,3 @@
-  const rawOut = await spawnBunWorkerAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes);
+  const rawOut = await spawnBunWorkerAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes, readCappedStreamAdapter);
@@ -56,3 +57,3 @@
-  const rawOut = await spawnBunWorkerAdapter(workerFile, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
+  const rawOut = await spawnBunWorkerAdapter(workerFile, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES, readCappedStreamAdapter);
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -16,5 +16,5 @@
 import { nowMsAdapter } from "./runtime.adapter";
-import { s3DeleteObjectAdapter, s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter";
-import { checkpointSqliteTruncateAdapter, readDbInstanceIdAdapter } from "./sqlite-backup.adapter";
-import { applyWalChunkAdapter, readWalDeltaAdapter, unlinkStaleWalSidecarsAdapter } from "./wal-file.adapter";
+import { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire";
+import { checkpointSqliteTruncate, readDbInstanceId, unlinkStaleWalSidecars } from "./sqlite-backup.wire";
+import { applyWalChunkAdapter, readWalDeltaAdapter } from "./wal-file.adapter";
```
(Replace `s3PutObjectAdapter`/`s3GetObjectAdapter`/`s3DeleteObjectAdapter`/`s3ListKeysAdapter`, `checkpointSqliteTruncateAdapter`, `readDbInstanceIdAdapter`, `unlinkStaleWalSidecarsAdapter` call names in `mirror.wire.ts` with their wire names.)

```diff
--- a/packages/engine/src/view.wire.ts
+++ b/packages/engine/src/view.wire.ts
@@ -9,3 +9,3 @@
 import { sha256HexAdapter } from "./crypto.adapter";
-import { executeReadonlyViewQueryAdapter } from "./sqlite-queries.adapter";
+import { executeReadonlyViewQuery } from "./sqlite-views.wire";
@@ -26,3 +26,3 @@
-  const queried = executeReadonlyViewQueryAdapter(store, def.sql, bound, limit, input.afterKey, input.cutKey);
+  const queried = executeReadonlyViewQuery(store, def.sql, bound, limit, input.afterKey, input.cutKey);
```

```typescript
// REPLACE: packages/engine/src/index.ts (108 lines, ZERO comments, ZERO *.core/*.adapter imports)
export {
  decodeBase64, decodeBase64Text, encodeBase64, encodeBase64Bytes, fetchWithHardenedRedirects, fileExists,
  formatWebhookTarget, hmacSha256Hex, newUuid, nowMs, parseRegistryJson, readCappedStream, readConfinedBytes,
  readFileBytes, readOptionalFileText, sha256Bytes, sha256Hex, sleepMs, stderrLog, unlinkFile, walkSafeDir,
  withEngineDb, writeConfinedFile, writeFileAtomic,
} from "./engine-platform.wire";
export {
  assertEnvMatch, commitCutoverFullAtomic, compressBundleCells, detectStoreIsolation, hydrateBundleArtifacts,
  initRuntimeMeta, openEngineStore, readActiveBundle, readActiveRegistry, readActiveRegistryJson,
  readActiveState, readInstanceConfig, reconcileCellIndexes, repairQuarantinedCell,
} from "./store.wire";
export {
  assertRuntimeMetaSeeded, execSqliteDdl, expireStaleSignals, readActiveCells, readAppliedBundle,
  readCellJsonState, readPendingUpcastCells, readPendingUpcastSignals, readRuntimeMeta, setCutoverLocked,
} from "./sqlite-meta.wire";
export {
  countAffectedCells, countLiveCellsByType, countPendingAppliesForRoot, insertPendingApply,
  listPendingAppliesRows, penalizePermit, readLeasedTurnCount, recordDenialAndCount, updatePendingApplyStatus,
} from "./sqlite-permits.wire";
export {
  readAttentionSnapshot, readCommittedCellJournalRows, readCommittedTransitionCounts, readJournalByCorrScoped,
  readJournalTurnById, readJournalTurns, readLastJournalRow, readPrometheusDbCounts, readSessionJournalRows,
} from "./sqlite-journal.wire";
export {
  executeReadonlyViewQuery, readCellSummaries, readCellSummaryByType, readResourceAmbiguousCount,
} from "./sqlite-views.wire";
export { claimPendingScenarioOutbox, settleScenarioOutboxItem } from "./sqlite-outbox.wire";
export {
  checkpointSqliteTruncate, deleteArchivedJournalRows, readColdJournalRows, readDbInstanceId,
  restoreSnapshotFile, vacuumBackup,
} from "./sqlite-backup.wire";
export { admitSignal } from "./admission.wire";
export {
  cancelSignal, readJournalByCorr, reclaimExpiredLeases, replayDlqSignal, runDispatchBatchSync,
  runDispatchTick, waitCorrSettled,
} from "./dispatch.wire";
export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick } from "./io.wire";
export { simulateTurn } from "./dry-run.wire";
export {
  assertAgentIntent, authenticatePermit, authorizeRight, findApprovalGate, grantPermit,
  grantPermitFromGrantor, inspectPermit, listPermits, narrowScopeKey, revokePermit,
} from "./permit.wire";
export { reloadVaultCache, resolveVaultSecrets, writeVaultSecret } from "./vault.wire";
export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire";
export {
  claimMirrorOnBoot, flushMirrorCheckpoint, initMirrorSeed, pushRestoredMirrorSnapshot,
  refreshMirrorHeartbeat, shipWalChunks,
} from "./mirror.wire";
export { s3DeleteObject, s3GetObject, s3ListKeys, s3PutObject } from "./s3.wire";
export {
  assertNoVaultLeak, attachBlobRef, createBackupSnapshot, detachBlobRefs, getBlob, putBlob,
  redactSecrets, restoreFromSnapshot, runLifecycleSweep, synthesizePii,
} from "./data-lifecycle.wire";
export { buildViewDefinition, executeViewQuery } from "./view.wire";
export {
  cellWorkerPath, runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker, upcastFixtureInput,
} from "./worker.wire";
export type {
  BootPragmaSnapshot, ClaimedPrefetchRequest, ClaimedTurnContext, FullCutoverCommitInput,
  IoOutboxQuotaRecord, PendingCellUpcastRow, PendingSignalUpcastRow, RawAdmissionRows, RawTurnRows,
  ScopedBlobRecord, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan,
} from "./driver.types";
export type {
  EgressFetchRequest, EngineRegistry, FaultInfo, HttpTransportResponse, S3GetObjectResult,
} from "./engine-registry.types";
export type { DbSession, SqlParams, SqlScalar } from "./sqlite-row.types";
export type {
  BlobRefRow, CellRow, IoOutboxInsert, IoOutboxRow, JournalInsert, JournalRow, PermitRow, SignalInsert, SignalRow,
} from "./store.types";
```

```diff
--- a/packages/engine/test/engine.test.ts
+++ b/packages/engine/test/engine.test.ts
@@ -8,29 +8,17 @@
 import { createBackupSnapshot } from "../src/data-lifecycle.wire";
-import {
-  assertSignalEffectsAllowedCore,
-  buildClaimedTurnContextCore,
-  buildTurnInputCore,
-  deriveRequiredRightCore,
-  planTurnCommitCore,
-  planTurnFaultCore,
-} from "../src/dispatch.core";
+import { deriveRequiredRightCore } from "../src/dispatch-admission.core";
+import { planTurnCommitCore, planTurnFaultCore } from "../src/dispatch-plan.core";
+import { assertSignalEffectsAllowedCore, buildClaimedTurnContextCore, buildTurnInputCore } from "../src/dispatch-turn.core";
 import { writeFileAtomicAdapter } from "../src/fs-safe.adapter";
 import { redactSecrets } from "../src/privacy.core";
-import { readIoOutboxItemAdapter } from "../src/sqlite-outbox.adapter";
+import { readIoOutboxItem } from "../src/sqlite-outbox.wire";
 import { inImmediateTxn, openEngineDbAdapter, withEngineDb } from "../src/sqlite-pool.adapter";
-import { readCellSummariesAdapter, readCellSummaryByTypeAdapter } from "../src/sqlite-queries.adapter";
-import type { SqlScalar } from "../src/sqlite-row.core";
-import {
-  claimNextSignalsAdapter,
-  commitTurnFaultPlanAdapter,
-  insertDeniedJournalAdapter,
-  insertSignalInTxn,
-  readJournalByCorrAdapter,
-  reclaimExpiredLeasesAdapter,
-} from "../src/sqlite-signals.adapter";
+import { claimNextSignals, readJournalByCorrRows } from "../src/sqlite-signals-claim.wire";
+import { reclaimExpiredLeasesDb } from "../src/sqlite-signals-lease.wire";
+import { commitTurnFaultPlan, insertDeniedJournal, insertSignalInTxn } from "../src/sqlite-signals-write.wire";
+import { readCellSummaries, readCellSummaryByType } from "../src/sqlite-views.wire";
 import { buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "../src/store.core";
 import type { JournalInsert, SignalRow } from "../src/store.types";
@@ -162,4 +150,4 @@
-    expect(claimNextSignalsAdapter(store, 2_000, 10, 1_500).map((s) => s.id)).toEqual(["s_q2"]);
-    expect(readCellSummaryByTypeAdapter(store, "order", "s1").dlq).toBe(2);
-    expect(readCellSummariesAdapter(store, "s1").find((c) => c.cell_type === "order")?.dlq).toBe(2);
+    expect(claimNextSignals(store, 2_000, 10, 1_500).map((s) => s.id)).toEqual(["s_q2"]);
+    expect(readCellSummaryByType(store, "order", "s1").dlq).toBe(2);
+    expect(readCellSummaries(store, "s1").find((c) => c.cell_type === "order")?.dlq).toBe(2);
@@ -202,6 +190,6 @@
-    reclaimExpiredLeasesAdapter(store, 2_000, "E_LEASE_RECLAIMED");
+    reclaimExpiredLeasesDb(store, 2_000, "E_LEASE_RECLAIMED");
     const status = withEngineDb(
       store,
       "ro",
-      (db) => db.query<{ status: string }, []>("SELECT status FROM io_outbox WHERE id = 'io1'").get()?.status,
+      (db) => db.get<{ status: string }>("SELECT status FROM io_outbox WHERE id = 'io1'")?.status,
     );
@@ -217,3 +205,3 @@
-    expect(commitTurnFaultPlanAdapter(store, plan).claimed).toBe(0);
+    expect(commitTurnFaultPlan(store, plan).claimed).toBe(0);
@@ -236,3 +224,3 @@
-    const claimed = claimNextSignalsAdapter(store, 2_000, 10, 1_500);
+    const claimed = claimNextSignals(store, 2_000, 10, 1_500);
@@ -246,12 +234,11 @@
-      const insert = db.query<Record<string, SqlScalar>, [string, string, string, string, number, number]>(
-        "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, 'perm_1', ?, 'get', 's1', '{}', 'reply', ?, ?, 0, 'pending', ?)",
-      );
-      insert.run("io_a", "sig_a", "r1", `idem_a_${1}`, 1_000, 1_000);
-      insert.run("io_b", "sig_b", "r1", "idem_b", 1_000, 1_000);
-      insert.run("io_c", "sig_c", "r1", "idem_c", 1_000, 1_000 - 120_000);
-      insert.run("io_d", "sig_d", "r2", "idem_d", 1_000, 1_000);
+      const sql = "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, 'perm_1', ?, 'get', 's1', '{}', 'reply', ?, ?, 0, 'pending', ?)";
+      db.run(sql, ["io_a", "sig_a", "r1", "idem_a_1", 1_000, 1_000]);
+      db.run(sql, ["io_b", "sig_b", "r1", "idem_b", 1_000, 1_000]);
+      db.run(sql, ["io_c", "sig_c", "r1", "idem_c", 1_000, 1_000 - 120_000]);
+      db.run(sql, ["io_d", "sig_d", "r2", "idem_d", 1_000, 1_000]);
     });
-    const rec = readIoOutboxItemAdapter(store, "io_a", 1_000);
+    const rec = readIoOutboxItem(store, "io_a", 1_000);
@@ -267,10 +254,10 @@
-    insertDeniedJournalAdapter(store, journalInsert({ turn_id: "turn_deny_1", corr_id: "corr_deny" }));
-    const rows = readJournalByCorrAdapter(store, "corr_deny");
+    insertDeniedJournal(store, journalInsert({ turn_id: "turn_deny_1", corr_id: "corr_deny" }));
+    const rows = readJournalByCorrRows(store, "corr_deny");
     expect(rows.length).toBe(1);
     expect(rows[0]?.outcome).toBe("denied");
     expect(rows[0]?.error_code).toBe("E_PERMISSION_DENIED");
     const seq = withEngineDb(store, "ro", (db) =>
-      db.query<{ write_seq: number }, []>("SELECT write_seq FROM runtime_meta WHERE id = 1").get(),
+      db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1"),
     );
```
(Also ensure `dispatch.core` export `claimDispatchBatch` / `io-exec` `executeIoOutboxRecord` are properly imported and `engine.test.ts` doesn't leave any unused import.)

Ready for **Part 7/8** (`@capcli/governance`).

Updated **x = 9 parts** (zero truncation):
- **7/9**: `@capcli/governance` `sql-*` + `diff` + `ast-*` splits (this message)
- **8/9**: `@capcli/governance` remaining cores/adapters/wires/`index.ts`/tests
- **9/9**: `@capcli/surface` + `@capcli/cli`

---

### Part 7/9 — `@capcli/governance` `sql-*` + `diff` + `ast-*`

```typescript
// NEW: packages/governance/src/sql-ast.types.ts
import type { RegistryViewColumn } from "@capcli/protocol";

export type ColType = RegistryViewColumn["type"];
export type FieldClass = RegistryViewColumn["field_class"];
export type TokKind = "ident" | "param" | "str" | "num" | "op" | "punct";

export interface Tok {
  readonly kind: TokKind;
  readonly raw: string;
  readonly norm: string;
}

export type Expr =
  | { readonly k: "col"; readonly tbl: string | null; readonly name: string }
  | { readonly k: "param"; readonly name: string }
  | { readonly k: "str"; readonly val: string }
  | { readonly k: "num"; readonly val: number }
  | { readonly k: "null" }
  | { readonly k: "star" }
  | { readonly k: "paren"; readonly expr: Expr }
  | { readonly k: "not"; readonly expr: Expr }
  | { readonly k: "neg"; readonly expr: Expr }
  | { readonly k: "bin"; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly k: "is_null"; readonly expr: Expr; readonly negated: boolean }
  | { readonly k: "in"; readonly expr: Expr; readonly items: readonly Expr[]; readonly negated: boolean }
  | { readonly k: "call"; readonly name: string; readonly args: readonly Expr[] };

export interface Proj {
  readonly expr: Expr;
  readonly alias: string;
}

export interface TableSrc {
  readonly alias: string | null;
  readonly table: string | null;
  readonly cols: Readonly<Record<string, ColType>>;
  readonly subProven: boolean;
}

export interface OrderItem {
  readonly expr: Expr;
  readonly dir: "asc" | "desc";
}

export interface SelectAst {
  readonly distinct: boolean;
  readonly projs: readonly Proj[];
  readonly sources: readonly TableSrc[];
  readonly onExprs: readonly Expr[];
  readonly where: Expr | null;
  readonly groupBy: readonly Expr[];
  readonly having: Expr | null;
  readonly orderBy: readonly OrderItem[];
  readonly limit: Expr | null;
}

export interface ParseStep<T> {
  readonly value: T;
  readonly pos: number;
}

export interface ProvenSelect {
  readonly cols: readonly RegistryViewColumn[];
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly distinct: boolean;
}
```

```typescript
// NEW: packages/governance/src/sql-lex.core.ts
import { createCapcliError } from "@capcli/protocol";
import type { ColType, Tok } from "./sql-ast.types";

export const SQL_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = {
  cells: {
    cell_type: "string", scope_key: "string", partition_key: "string", schema_ver: "int", state_epoch: "int",
    taint: "string", json_state: "json", status: "string", paused_until: "int", retired_at: "int", deleted_at: "int", last_ts: "int",
  },
  journal: {
    seq: "int", turn_id: "string", signal_id: "string", corr_id: "string", target: "string", cell_type: "string",
    partition_key: "string", scope_key: "string", permit_id: "string", audit_meta_json: "json", input_json: "json",
    pre_state_json: "json", prefetched_json: "json", ctx_ts: "int", outcome: "string", duration_ms: "int",
    attempts: "int", budget_spent: "int", error_code: "string", state_diff_json: "json", effects_json: "json", logs_json: "json", ingest_ts: "int",
  },
  signals: {
    id: "string", target: "string", target_cell: "string", payload_ref: "json", permit_id: "string", root_id: "string",
    scope_key: "string", corr_id: "string", causation_id: "string", cancel_key: "string", deliver_at: "int",
    idempotency_key: "string", priority: "string", schema_ver: "int", precondition_json: "json", taint: "string",
    attempts: "int", leased_until: "int", status: "string", audit_meta_json: "json",
  },
  io_outbox: {
    id: "string", signal_id: "string", resource_id: "string", op: "string", scope_key: "string", permit_id: "string",
    req_json: "json", reply_to: "string", idempotency_key: "string", deliver_at: "int", leased_until: "int",
    attempts: "int", http_status: "int", error_code: "string", status: "string", created_at: "int",
  },
  pending_applies: {
    id: "string", root_id: "string", bundle_sha256: "string", base_bundle_sha: "string", env: "string",
    change_class: "string", proposed_by: "string", created_at: "int", status: "string",
  },
};

export const ALLOWED_FUNCS: Readonly<Record<string, ColType | "arg0">> = {
  count: "int", sum: "number", avg: "number", min: "arg0", max: "arg0", coalesce: "arg0",
  lower: "string", upper: "string", length: "int", trim: "string", substr: "string",
  group_concat: "string", json_extract: "json", abs: "number",
};

export const FUNC_ARITY: Readonly<Record<string, readonly [number, number]>> = {
  count: [1, 1], sum: [1, 1], avg: [1, 1], min: [1, 1], max: [1, 1], coalesce: [2, 16],
  lower: [1, 1], upper: [1, 1], length: [1, 1], trim: [1, 1], substr: [2, 3],
  group_concat: [1, 2], json_extract: [2, 2], abs: [1, 1],
};

export const IDENTITY_COLS: readonly string[] = Object.freeze(["scope_key", "corr_id", "signal_id", "permit_id", "cell_type", "partition_key", "root_id", "causation_id"]);
export const VOLATILE_COLS: readonly string[] = Object.freeze(["last_ts", "state_epoch", "deliver_at", "paused_until", "leased_until", "retired_at", "deleted_at", "duration_ms"]);
export const CLAUSE_KWS: readonly string[] = Object.freeze(["from", "where", "group", "having", "order", "limit", "inner", "join", "on", "union", "intersect", "except"]);
export const RESERVED_PARAMS: readonly string[] = Object.freeze(["scope_key", "cursor", "limit"]);
export const ROOT_ONLY_TABLES: readonly string[] = Object.freeze(["pending_applies"]);
export const CMP_OPS: readonly string[] = Object.freeze(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);

const TWO_OPS: readonly string[] = Object.freeze(["<=", ">=", "!=", "<>", "||"]);
const ONE_OPS: readonly string[] = Object.freeze(["=", "<", ">", "+", "-", "*", "/"]);
const PUNCTS: readonly string[] = Object.freeze(["(", ")", ",", "."]);
const FORBIDDEN_CHARS: readonly string[] = Object.freeze([";", "\0", "`", "[", '"', "?", "@", "$"]);

export function sqlFail(viewId: string, msg: string): never {
  throw createCapcliError("E_VERIFY_VIEW", `view ${viewId}: ${msg}`, "cell");
}

const isIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
const isIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

function readStringTok(viewId: string, sql: string, start: number): { readonly tok: Tok; readonly next: number } {
  let j = start + 1;
  let val = "";
  while (j < sql.length) {
    const c = sql[j] ?? "";
    if (c === "'") {
      if (sql[j + 1] === "'") {
        val += "'";
        j += 2;
        continue;
      }
      return { tok: { kind: "str", raw: val, norm: val }, next: j + 1 };
    }
    val += c;
    j += 1;
  }
  return sqlFail(viewId, "unterminated string literal");
}

function readWordTok(sql: string, start: number, kind: "param" | "ident"): { readonly tok: Tok; readonly next: number } {
  let j = kind === "param" ? start + 1 : start;
  while (j < sql.length && isIdentPart(sql[j] ?? "")) j += 1;
  const raw = kind === "param" ? sql.slice(start + 1, j) : sql.slice(start, j);
  return { tok: { kind, raw, norm: raw.toLowerCase() }, next: j };
}

function readNumberTok(viewId: string, sql: string, start: number): { readonly tok: Tok; readonly next: number } {
  let j = start;
  while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
  if (sql[j] === ".") {
    j += 1;
    while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
  }
  if (isIdentStart(sql[j] ?? "")) sqlFail(viewId, "invalid numeric literal");
  const raw = sql.slice(start, j);
  return { tok: { kind: "num", raw, norm: raw }, next: j };
}

function readNextToken(viewId: string, sql: string, i: number): { readonly tok: Tok; readonly next: number } {
  const ch = sql[i] ?? "";
  const two = sql.slice(i, i + 2);
  if (two === "--" || two === "/*" || two === "*/") sqlFail(viewId, "SQL comments forbidden");
  if (FORBIDDEN_CHARS.includes(ch)) sqlFail(viewId, `forbidden token '${ch}'`);
  if (TWO_OPS.includes(two)) return { tok: { kind: "op", raw: two, norm: two }, next: i + 2 };
  if (ONE_OPS.includes(ch)) return { tok: { kind: "op", raw: ch, norm: ch }, next: i + 1 };
  if (PUNCTS.includes(ch)) return { tok: { kind: "punct", raw: ch, norm: ch }, next: i + 1 };
  if (ch === "'") return readStringTok(viewId, sql, i);
  if (ch === ":") {
    if (!isIdentStart(sql[i + 1] ?? "")) sqlFail(viewId, "invalid named parameter");
    return readWordTok(sql, i, "param");
  }
  if (/[0-9]/.test(ch)) return readNumberTok(viewId, sql, i);
  if (isIdentStart(ch)) return readWordTok(sql, i, "ident");
  return sqlFail(viewId, `unexpected character '${ch}'`);
}

export function tokenizeSql(viewId: string, sql: string): readonly Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i] ?? "")) {
      i += 1;
      continue;
    }
    const { tok, next } = readNextToken(viewId, sql, i);
    toks.push(tok);
    i = next;
  }
  return toks;
}
```

```typescript
// NEW: packages/governance/src/sql-parse.core.ts
import { hasOwn } from "@capcli/protocol";
import type { Expr, OrderItem, ParseStep, Proj, ProvenSelect, SelectAst, TableSrc, Tok, TokKind } from "./sql-ast.types";
import { ALLOWED_FUNCS, CLAUSE_KWS, SQL_TABLES, sqlFail } from "./sql-lex.core";

interface Cursor {
  readonly viewId: string;
  readonly toks: readonly Tok[];
  readonly pos: number;
}

const at = (c: Cursor): Tok | undefined => c.toks[c.pos];
const isKw = (c: Cursor, kw: string): boolean => at(c)?.kind === "ident" && at(c)?.norm === kw;
const isTok = (c: Cursor, kind: TokKind, norm: string): boolean => at(c)?.kind === kind && at(c)?.norm === norm;
const adv = (c: Cursor, n = 1): Cursor => ({ ...c, pos: c.pos + n });
const eat = (c: Cursor): ParseStep<Tok> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "unexpected end of SQL");
  return { value: t, pos: c.pos + 1 };
};
const expectKw = (c: Cursor, kw: string): Cursor => {
  if (!isKw(c, kw)) sqlFail(c.viewId, `expected ${kw.toUpperCase()}`);
  return adv(c);
};
const expectPunct = (c: Cursor, p: string): Cursor => {
  if (!isTok(c, "punct", p)) sqlFail(c.viewId, `expected '${p}'`);
  return adv(c);
};
const optKw = (c: Cursor, kw: string): ParseStep<boolean> => (isKw(c, kw) ? { value: true, pos: c.pos + 1 } : { value: false, pos: c.pos });

const parseCallArgs = (c: Cursor, fn: string): ParseStep<readonly Expr[]> => {
  let cur = adv(c);
  const args: Expr[] = [];
  if (!isTok(cur, "punct", ")")) {
    if (fn === "count" && isTok(cur, "op", "*")) {
      args.push({ k: "star" });
      cur = adv(cur);
    } else {
      const first = parseOr(cur);
      args.push(first.value);
      cur = { ...cur, pos: first.pos };
    }
    while (isTok(cur, "punct", ",")) {
      const next = parseOr(adv(cur));
      args.push(next.value);
      cur = { ...cur, pos: next.pos };
    }
  }
  return { value: args, pos: expectPunct(cur, ")").pos };
};

const parseIdentExpr = (c: Cursor, tok: Tok): ParseStep<Expr> => {
  const after = adv(c);
  if (isTok(after, "punct", "(")) {
    if (!hasOwn(ALLOWED_FUNCS, tok.norm)) sqlFail(c.viewId, `forbidden function ${tok.raw}`);
    const args = parseCallArgs(after, tok.norm);
    return { value: { k: "call", name: tok.norm, args: args.value }, pos: args.pos };
  }
  if (isTok(after, "punct", ".")) {
    const col = eat(adv(after));
    if (col.value.kind !== "ident") sqlFail(c.viewId, "expected column name after '.'");
    return { value: { k: "col", tbl: tok.norm, name: col.value.norm }, pos: col.pos };
  }
  return { value: { k: "col", tbl: null, name: tok.norm }, pos: after.pos };
};

const parsePrimary = (c: Cursor): ParseStep<Expr> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "expected expression");
  if (t.kind === "punct" && t.norm === "(") {
    const inner = adv(c);
    if (isKw(inner, "select")) sqlFail(c.viewId, "scalar/expression subqueries forbidden");
    const expr = parseOr(inner);
    return { value: { k: "paren", expr: expr.value }, pos: expectPunct({ ...c, pos: expr.pos }, ")").pos };
  }
  if (t.kind === "op" && t.norm === "-") {
    const sub = parsePrimary(adv(c));
    return { value: { k: "neg", expr: sub.value }, pos: sub.pos };
  }
  if (t.kind === "param") return { value: { k: "param", name: t.norm }, pos: c.pos + 1 };
  if (t.kind === "str") return { value: { k: "str", val: t.raw }, pos: c.pos + 1 };
  if (t.kind === "num") return { value: { k: "num", val: Number(t.raw) }, pos: c.pos + 1 };
  if (t.kind === "ident" && t.norm === "null") return { value: { k: "null" }, pos: c.pos + 1 };
  if (t.kind === "ident") return parseIdentExpr(c, t);
  return sqlFail(c.viewId, `unexpected token '${t.raw}'`);
};

const parseLeftAssoc = (c: Cursor, ops: readonly string[], nextFn: (cur: Cursor) => ParseStep<Expr>): ParseStep<Expr> => {
  let step = nextFn(c);
  let cur: Cursor = { ...c, pos: step.pos };
  let left = step.value;
  for (;;) {
    const t = at(cur);
    if (t === undefined || !ops.includes(t.norm) || (t.kind !== "op" && t.kind !== "ident")) break;
    step = nextFn(adv(cur));
    left = { k: "bin", op: t.norm, left, right: step.value };
    cur = { ...cur, pos: step.pos };
  }
  return { value: left, pos: cur.pos };
};

const parseMul = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["*", "/"], parsePrimary);
const parseAdd = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["+", "-"], parseMul);
const parseConcat = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["||"], parseAdd);
const CMP_TOK_OPS: readonly string[] = Object.freeze(["=", "!=", "<>", "<", "<=", ">", ">="]);

const parseInItems = (c: Cursor, left: Expr, negated: boolean): ParseStep<Expr> => {
  let cur = expectPunct(c, "(");
  if (isKw(cur, "select")) sqlFail(c.viewId, "IN subquery forbidden");
  const items: Expr[] = [];
  const first = parseOr(cur);
  items.push(first.value);
  cur = { ...cur, pos: first.pos };
  while (isTok(cur, "punct", ",")) {
    const next = parseOr(adv(cur));
    items.push(next.value);
    cur = { ...cur, pos: next.pos };
  }
  return { value: { k: "in", expr: left, items, negated }, pos: expectPunct(cur, ")").pos };
};

const parseCmp = (c: Cursor): ParseStep<Expr> => {
  const lhs = parseConcat(c);
  let cur: Cursor = { ...c, pos: lhs.pos };
  if (isKw(cur, "is")) {
    const neg = optKw(adv(cur), "not");
    return { value: { k: "is_null", expr: lhs.value, negated: neg.value }, pos: expectKw({ ...cur, pos: neg.pos }, "null").pos };
  }
  const neg = optKw(cur, "not");
  cur = { ...cur, pos: neg.pos };
  if (isKw(cur, "in")) return parseInItems(adv(cur), lhs.value, neg.value);
  if (isKw(cur, "like")) {
    const rhs = parseConcat(adv(cur));
    return { value: { k: "bin", op: neg.value ? "not_like" : "like", left: lhs.value, right: rhs.value }, pos: rhs.pos };
  }
  if (neg.value) sqlFail(c.viewId, "unexpected NOT");
  const opTok = at(cur);
  if (opTok !== undefined && opTok.kind === "op" && CMP_TOK_OPS.includes(opTok.norm)) {
    const rhs = parseConcat(adv(cur));
    return { value: { k: "bin", op: opTok.norm === "<>" ? "!=" : opTok.norm, left: lhs.value, right: rhs.value }, pos: rhs.pos };
  }
  return lhs;
};

const parseNot = (c: Cursor): ParseStep<Expr> => {
  if (!isKw(c, "not")) return parseCmp(c);
  const inner = parseNot(adv(c));
  return { value: { k: "not", expr: inner.value }, pos: inner.pos };
};

const parseAnd = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["and"], parseNot);
const parseOr = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["or"], parseAnd);

const parseAlias = (c: Cursor): ParseStep<string | null> => {
  if (isKw(c, "as")) {
    const id = eat(adv(c));
    if (id.value.kind !== "ident") sqlFail(c.viewId, "expected alias identifier");
    return { value: id.value.norm, pos: id.pos };
  }
  const t = at(c);
  if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.includes(t.norm)) return { value: t.norm, pos: c.pos + 1 };
  return { value: null, pos: c.pos };
};

const defaultAlias = (viewId: string, expr: Expr, idx: number): string => {
  const u = expr.k === "paren" ? expr.expr : expr;
  if (u.k === "col") return u.name;
  return sqlFail(viewId, `projection #${idx + 1} requires explicit AS alias`);
};

const parseList = <T>(c: Cursor, readOne: (cur: Cursor, idx: number) => ParseStep<T>): ParseStep<readonly T[]> => {
  const out: T[] = [];
  let cur = c;
  for (;;) {
    const item = readOne(cur, out.length);
    out.push(item.value);
    cur = { ...cur, pos: item.pos };
    if (!isTok(cur, "punct", ",")) break;
    cur = adv(cur);
  }
  return { value: out, pos: cur.pos };
};

const parseProjection = (c: Cursor, idx: number): ParseStep<Proj> => {
  const expr = parseOr(c);
  const cur: Cursor = { ...c, pos: expr.pos };
  if (isKw(cur, "as")) {
    const id = eat(adv(cur));
    if (id.value.kind !== "ident") sqlFail(c.viewId, "expected column alias");
    return { value: { expr: expr.value, alias: id.value.norm }, pos: id.pos };
  }
  return { value: { expr: expr.value, alias: defaultAlias(c.viewId, expr.value, idx) }, pos: cur.pos };
};

const parseOrderItem = (c: Cursor): ParseStep<OrderItem> => {
  const expr = parseOr(c);
  const cur: Cursor = { ...c, pos: expr.pos };
  if (isKw(cur, "desc")) return { value: { expr: expr.value, dir: "desc" }, pos: cur.pos + 1 };
  const asc = optKw(cur, "asc");
  return { value: { expr: expr.value, dir: "asc" }, pos: asc.pos };
};

const FORBIDDEN_JOINS: readonly string[] = Object.freeze(["left", "right", "full", "cross", "natural"]);
const SET_OPS: readonly string[] = Object.freeze(["union", "intersect", "except"]);

export function parseSelectAst(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  proveSubquery: (pos: number) => ParseStep<ProvenSelect>,
): ParseStep<SelectAst> {
  const parseSource = (c: Cursor): ParseStep<TableSrc> => {
    if (isTok(c, "punct", "(")) {
      const sub = proveSubquery(adv(c).pos);
      const alias = parseAlias(expectPunct({ ...c, pos: sub.pos }, ")"));
      return { value: { alias: alias.value, table: null, cols: Object.fromEntries(sub.value.cols.map((col) => [col.name, col.type])), subProven: true }, pos: alias.pos };
    }
    const tbl = eat(c);
    if (tbl.value.kind !== "ident") sqlFail(viewId, "expected table name");
    const cols = SQL_TABLES[tbl.value.norm];
    if (cols === undefined) sqlFail(viewId, `forbidden or unknown table ${tbl.value.raw}`);
    const alias = parseAlias({ ...c, pos: tbl.pos });
    return { value: { alias: alias.value, table: tbl.value.norm, cols, subProven: false }, pos: alias.pos };
  };
  let cur = expectKw({ viewId, toks, pos: startPos }, "select");
  const distinct = optKw(cur, "distinct");
  const projs = parseList({ ...cur, pos: distinct.pos }, parseProjection);
  cur = expectKw({ ...cur, pos: projs.pos }, "from");
  const src0 = parseSource(cur);
  const sources: TableSrc[] = [src0.value];
  const onExprs: Expr[] = [];
  cur = { ...cur, pos: src0.pos };
  while (isKw(cur, "inner") || isKw(cur, "join")) {
    const nextSrc = parseSource(expectKw({ ...cur, pos: optKw(cur, "inner").pos }, "join"));
    sources.push(nextSrc.value);
    const on = parseOr(expectKw({ ...cur, pos: nextSrc.pos }, "on"));
    onExprs.push(on.value);
    cur = { ...cur, pos: on.pos };
  }
  if (FORBIDDEN_JOINS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "only INNER JOIN permitted");
  const where = isKw(cur, "where") ? parseOr(adv(cur)) : null;
  cur = where !== null ? { ...cur, pos: where.pos } : cur;
  const groupBy = isKw(cur, "group") ? parseList(expectKw(adv(cur), "by"), parseOr) : { value: [] as readonly Expr[], pos: cur.pos };
  cur = { ...cur, pos: groupBy.pos };
  const having = isKw(cur, "having") ? parseOr(adv(cur)) : null;
  cur = having !== null ? { ...cur, pos: having.pos } : cur;
  const orderBy = isKw(cur, "order") ? parseList(expectKw(adv(cur), "by"), parseOrderItem) : { value: [] as readonly OrderItem[], pos: cur.pos };
  cur = { ...cur, pos: orderBy.pos };
  const limit = isKw(cur, "limit") ? parsePrimary(adv(cur)) : null;
  cur = limit !== null ? { ...cur, pos: limit.pos } : cur;
  if (SET_OPS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "set operations forbidden");
  return {
    value: {
      distinct: distinct.value, projs: projs.value, sources, onExprs,
      where: where?.value ?? null, groupBy: groupBy.value, having: having?.value ?? null,
      orderBy: orderBy.value, limit: limit?.value ?? null,
    },
    pos: cur.pos,
  };
}
```

```typescript
// NEW: packages/governance/src/sql-check.core.ts
import { hasOwn } from "@capcli/protocol";
import type { ColType, Expr } from "./sql-ast.types";
import { ALLOWED_FUNCS, CMP_OPS, FUNC_ARITY, sqlFail } from "./sql-lex.core";

export interface CheckEnv {
  readonly viewId: string;
  readonly srcMap: ReadonlyMap<string | null, Readonly<Record<string, ColType>>>;
  readonly allCols: Readonly<Record<string, ColType>>;
  readonly single: boolean;
  readonly aliases?: Readonly<Record<string, ColType>> | undefined;
}

const ARITH_OPS: readonly string[] = Object.freeze(["+", "-", "*", "/"]);
const BOOL_OPS: readonly string[] = Object.freeze(["and", "or"]);
const NUM_TYPES: readonly ColType[] = Object.freeze(["int", "number"]);

const isNumType = (t: ColType): boolean => NUM_TYPES.includes(t);

const checkBinaryType = (viewId: string, op: string, lt: ColType, rt: ColType): ColType => {
  if (ARITH_OPS.includes(op)) {
    if (!isNumType(lt) || !isNumType(rt)) sqlFail(viewId, `arithmetic operator '${op}' requires numeric operands`);
    return "number";
  }
  if (BOOL_OPS.includes(op)) {
    if (lt !== "boolean" || rt !== "boolean") sqlFail(viewId, `logical operator '${op}' requires boolean operands`);
    return "boolean";
  }
  if (CMP_OPS.includes(op) && lt !== "json" && rt !== "json") {
    const numCompat = isNumType(lt) && isNumType(rt);
    if (!numCompat && lt !== rt) sqlFail(viewId, `incompatible operand types '${lt}' ${op} '${rt}'`);
    if ((op === "like" || op === "not_like") && (lt !== "string" || rt !== "string")) sqlFail(viewId, `LIKE requires string operands, got '${lt}' and '${rt}'`);
  }
  if (op === "||") return "string";
  return CMP_OPS.includes(op) ? "boolean" : lt;
};

const checkColType = (expr: Extract<Expr, { readonly k: "col" }>, env: CheckEnv): ColType => {
  if (expr.tbl !== null) {
    const tableCols = env.srcMap.get(expr.tbl);
    if (tableCols === undefined) sqlFail(env.viewId, `unknown table alias ${expr.tbl}`);
    const t = tableCols[expr.name];
    return t ?? sqlFail(env.viewId, `unknown column ${expr.tbl}.${expr.name}`);
  }
  const aliasType = env.aliases?.[expr.name];
  if (aliasType !== undefined) return aliasType;
  if (!env.single && [...env.srcMap.values()].filter((cols) => hasOwn(cols, expr.name)).length > 1) {
    sqlFail(env.viewId, `ambiguous column ${expr.name}`);
  }
  const t = env.allCols[expr.name];
  return t ?? sqlFail(env.viewId, `unknown column ${expr.name}`);
};

const checkCallType = (expr: Extract<Expr, { readonly k: "call" }>, env: CheckEnv): ColType => {
  const ret = ALLOWED_FUNCS[expr.name];
  if (ret === undefined) sqlFail(env.viewId, `forbidden function ${expr.name}`);
  const arity = FUNC_ARITY[expr.name];
  if (arity !== undefined && (expr.args.length < arity[0] || expr.args.length > arity[1])) {
    sqlFail(env.viewId, `function ${expr.name} expects ${arity[0]}..${arity[1]} args`);
  }
  if (expr.name === "json_extract") {
    const pathArg = expr.args[1];
    if (pathArg === undefined || pathArg.k !== "str" || !pathArg.val.startsWith("$.")) {
      sqlFail(env.viewId, "json_extract path must be static '$.*' literal");
    }
  }
  const argTypes = expr.args.map((a) => checkExprType(a, env));
  return ret === "arg0" ? (argTypes[0] ?? "json") : ret;
};

export function checkExprType(expr: Expr, env: CheckEnv): ColType {
  if (expr.k === "null" || expr.k === "param") return "json";
  if (expr.k === "star") return "int";
  if (expr.k === "str") return "string";
  if (expr.k === "num") return Number.isInteger(expr.val) ? "int" : "number";
  if (expr.k === "paren") return checkExprType(expr.expr, env);
  if (expr.k === "neg") {
    if (!isNumType(checkExprType(expr.expr, env))) sqlFail(env.viewId, "unary '-' requires a numeric operand");
    return "number";
  }
  if (expr.k === "not" || expr.k === "is_null") {
    checkExprType(expr.expr, env);
    return "boolean";
  }
  if (expr.k === "in") {
    checkExprType(expr.expr, env);
    for (const item of expr.items) checkExprType(item, env);
    return "boolean";
  }
  if (expr.k === "bin") return checkBinaryType(env.viewId, expr.op, checkExprType(expr.left, env), checkExprType(expr.right, env));
  if (expr.k === "col") return checkColType(expr, env);
  return checkCallType(expr, env);
}
```

```typescript
// REPLACE: packages/governance/src/sql-proof.core.ts
import { type RegistryViewColumn, type RegistryViewEntry, type SchemaMeta, type SchemaNode, assertEntityId, cmpLex, hasOwn } from "@capcli/protocol";
import type { ColType, Expr, FieldClass, ParseStep, Proj, ProvenSelect, SelectAst, Tok } from "./sql-ast.types";
import { type CheckEnv, checkExprType } from "./sql-check.core";
import { IDENTITY_COLS, RESERVED_PARAMS, ROOT_ONLY_TABLES, SQL_TABLES, VOLATILE_COLS, sqlFail, tokenizeSql } from "./sql-lex.core";
import { parseSelectAst } from "./sql-parse.core";

const unwrap = (e: Expr): Expr => (e.k === "paren" ? unwrap(e.expr) : e);
const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const exprSig = (e: Expr): string => {
  const u = unwrap(e);
  if (u.k === "col") return `c:${u.tbl ?? ""}.${u.name}`;
  if (u.k === "param") return `p:${u.name}`;
  if (u.k === "str") return `s:${JSON.stringify(u.val)}`;
  if (u.k === "num") return `n:${u.val}`;
  if (u.k === "null") return "null";
  if (u.k === "star") return "*";
  if (u.k === "not") return `!(${exprSig(u.expr)})`;
  if (u.k === "neg") return `-(${exprSig(u.expr)})`;
  if (u.k === "bin") return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
  if (u.k === "is_null") return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
  if (u.k === "in") return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
  return u.k === "call" ? `${u.name}(${u.args.map(exprSig).join(",")})` : exprSig(u.expr);
};

const isParam = (e: Expr, name: string): boolean => unwrap(e).k === "param" && (unwrap(e) as { readonly name: string }).name === name;
const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const isWildcardEq = (e: Expr): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  const l = unwrap(u.left);
  const r = unwrap(u.right);
  return (isParam(l, "scope_key") && r.k === "str" && r.val === "*") || (isParam(r, "scope_key") && l.k === "str" && l.val === "*");
};
const isScopeEq = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  return (isScopeCol(u.left, alias, single) && isParam(u.right, "scope_key")) || (isScopeCol(u.right, alias, single) && isParam(u.left, "scope_key"));
};
const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (isScopeEq(u, alias, single)) return true;
  return u.k === "bin" && u.op === "or" && ((isWildcardEq(u.left) && isScopeEq(u.right, alias, single)) || (isWildcardEq(u.right) && isScopeEq(u.left, alias, single)));
};

const pickNullParamSide = (l: Expr, r: Expr): { readonly nullSide: Extract<Expr, { readonly k: "is_null" }>; readonly other: Expr } | null => {
  if (l.k === "is_null" && !l.negated && l.expr.k === "param") return { nullSide: l, other: r };
  if (r.k === "is_null" && !r.negated && r.expr.k === "param") return { nullSide: r, other: l };
  return null;
};

const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const picked = pickNullParamSide(unwrap(u.left), unwrap(u.right));
  if (picked === null || picked.other.k !== "bin" || ["and", "or", "||", "like", "not_like"].includes(picked.other.op)) return null;
  const paramName = picked.nullSide.expr.k === "param" ? picked.nullSide.expr.name : null;
  if (paramName === null) return null;
  const lu = unwrap(picked.other.left);
  const ru = unwrap(picked.other.right);
  return ((lu.k === "param" && lu.name === paramName) || (ru.k === "param" && ru.name === paramName)) && (lu.k === "col" || ru.k === "col") ? paramName : null;
};

const schemaNodeAt = (root: SchemaNode, path: string): SchemaNode | null => {
  let cur: SchemaNode = root;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
    if (cur.kind !== "object") return null;
    const next = cur.properties[seg];
    if (next === undefined) return null;
    cur = next;
  }
  while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
  return cur;
};

const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
  if (meta.secret) return "secret";
  if (meta.noise) return "noise";
  if (meta.volatile) return "volatile";
  return meta.indexed || meta.refCell !== undefined ? "identity" : null;
};

const litColType = (v: string | number | boolean): ColType => {
  if (typeof v === "boolean") return "boolean";
  return typeof v === "number" ? "number" : "string";
};

const colTypeOfSchema = (node: SchemaNode): ColType => {
  if (node.kind === "primitive") return node.primitive;
  if (node.kind === "literal") return litColType(node.value);
  if (node.kind === "enum" && node.values[0] !== undefined) return litColType(node.values[0]);
  return "json";
};

const buildSourceEnv = (viewId: string, ast: SelectAst) => {
  const single = ast.sources.length === 1;
  const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
  const allCols: Record<string, ColType> = {};
  for (const s of ast.sources) {
    const srcKey = s.alias ?? s.table;
    if (!single && (srcKey === null || srcMap.has(srcKey))) sqlFail(viewId, `duplicate or missing table alias ${srcKey ?? "<subquery>"}`);
    srcMap.set(srcKey, s.cols);
    if (single) srcMap.set(null, s.cols);
    for (const [k, v] of Object.entries(s.cols)) allCols[k] = v;
  }
  return { single, srcMap, allCols };
};

const assertOuterCursor = (viewId: string, ast: SelectAst, projEntries: readonly { readonly proj: Proj; readonly type: ColType }[], whereConj: readonly Expr[]): string => {
  const firstOrd = ast.orderBy[0];
  if (firstOrd === undefined || firstOrd.dir !== "asc" || unwrap(firstOrd.expr).k !== "col") sqlFail(viewId, "outer view requires ORDER BY <key_col> ASC");
  const ordCol = unwrap(firstOrd.expr);
  const keyCol = ordCol.k === "col" ? ordCol.name : "";
  const keyProj = projEntries.find((e) => e.proj.alias === keyCol);
  if (keyProj === undefined) sqlFail(viewId, `ORDER BY key column ${keyCol} must be projected`);
  if (ast.limit === null || !isParam(ast.limit, "limit")) sqlFail(viewId, "outer view requires LIMIT :limit");
  const keyExprSig = exprSig(keyProj.proj.expr);
  const hasCursor = whereConj.some((c) => {
    if (c.k !== "bin" || c.op !== "or") return false;
    const pair = [unwrap(c.left), unwrap(c.right)];
    const gt = pair.find((p) => p.k === "bin" && p.op === ">" && isParam(p.right, "cursor"));
    if (!pair.some((p) => p.k === "is_null" && !p.negated && isParam(p.expr, "cursor")) || gt?.k !== "bin") return false;
    const lhs = unwrap(gt.left);
    return (lhs.k === "col" && lhs.name === keyCol) || exprSig(lhs) === keyExprSig;
  });
  if (!hasCursor) sqlFail(viewId, `outer view requires (:cursor IS NULL OR ${keyCol} > :cursor)`);
  return keyCol;
};

const inferFieldClass = (alias: string, keyCol: string, jsonNode: SchemaNode | null): FieldClass => {
  if (alias === keyCol) return "key";
  if (jsonNode !== null) return metaFieldClass(jsonNode.meta) ?? "semantic";
  if (IDENTITY_COLS.includes(alias)) return "identity";
  return VOLATILE_COLS.includes(alias) ? "volatile" : "semantic";
};

function proveSelectAt(viewId: string, toks: readonly Tok[], startPos: number, isOuter: boolean, stateSchemas: Readonly<Record<string, SchemaNode>>): ParseStep<ProvenSelect> {
  const parsed = parseSelectAst(viewId, toks, startPos, (pos) => proveSelectAt(viewId, toks, pos, false, stateSchemas));
  const ast = parsed.value;
  const env: CheckEnv = { viewId, ...buildSourceEnv(viewId, ast) };
  const projEntries: { readonly proj: Proj; readonly type: ColType }[] = [];
  const aliasPairs: (readonly [string, ColType])[] = [];
  for (const p of ast.projs) {
    if (aliasPairs.some(([k]) => k === p.alias)) sqlFail(viewId, `duplicate projection alias ${p.alias}`);
    const t = checkExprType(p.expr, env);
    aliasPairs.push([p.alias, t]);
    projEntries.push({ proj: p, type: t });
  }
  const aliasEnv: CheckEnv = { ...env, aliases: Object.fromEntries(aliasPairs) };
  for (const on of ast.onExprs) checkExprType(on, env);
  const whereConj = ast.where === null ? [] : conjuncts(ast.where);
  if (ast.where !== null) checkExprType(ast.where, env);
  for (const s of ast.sources) {
    if (!s.subProven && (s.table === null || !ROOT_ONLY_TABLES.includes(s.table)) && !whereConj.some((c) => isScopeGuard(c, s.alias ?? s.table, env.single))) {
      sqlFail(viewId, `missing mandatory tenant scope guard for ${s.alias ?? s.table ?? "table"}`);
    }
  }
  for (const g of ast.groupBy) checkExprType(g, aliasEnv);
  if (ast.having !== null) checkExprType(ast.having, aliasEnv);
  for (const o of ast.orderBy) checkExprType(o.expr, aliasEnv);
  if (ast.limit !== null) checkExprType(ast.limit, env);
  const cellTypeVal = whereConj.reduce<string | undefined>((hit, c) => {
    if (hit !== undefined || c.k !== "bin" || c.op !== "=") return hit;
    return unwrap(c.left).k === "col" && (unwrap(c.left) as { readonly name: string }).name === "cell_type" && unwrap(c.right).k === "str"
      ? (unwrap(c.right) as { readonly val: string }).val
      : undefined;
  }, undefined);
  const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
  const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
  const optionalParams = [...new Set(whereConj.flatMap((c) => { const p = isOptNullParam(c); return p !== null && !RESERVED_PARAMS.includes(p) ? [p] : []; }))].sort(cmpLex);
  const keyCol = isOuter ? assertOuterCursor(viewId, ast, projEntries, whereConj) : (projEntries[0]?.proj.alias ?? "");
  const cols: RegistryViewColumn[] = projEntries.map(({ proj, type }) => {
    const u = unwrap(proj.expr);
    const jsonNode = cellSchema !== undefined && u.k === "call" && u.name === "json_extract" && u.args[1]?.k === "str" ? schemaNodeAt(cellSchema, u.args[1].val) : null;
    return { name: proj.alias, type: jsonNode !== null ? colTypeOfSchema(jsonNode) : type, field_class: inferFieldClass(proj.alias, keyCol, jsonNode) };
  });
  return { value: { cols, keyCol, keyCell, optionalParams, distinct: ast.distinct }, pos: parsed.pos };
}

export function parseAndProveViewSqlDetailedCore(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): { readonly entry: RegistryViewEntry; readonly distinct: boolean } {
  assertEntityId(viewId, "view id");
  const toks = tokenizeSql(viewId, sqlText);
  if (toks.length === 0) sqlFail(viewId, "empty SQL");
  const proven = proveSelectAt(viewId, toks, 0, true, stateSchemas);
  if (proven.pos !== toks.length) sqlFail(viewId, `unexpected trailing token '${toks[proven.pos]?.raw ?? ""}'`);
  const fenceCols = proven.value.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  return {
    entry: {
      key_col: proven.value.keyCol,
      ...(proven.value.keyCell !== undefined ? { key_cell: proven.value.keyCell } : {}),
      ...(proven.value.cols.some((c) => c.name === "priority") ? { priority_col: "priority" } : {}),
      optional_params: proven.value.optionalParams,
      fence_cols: fenceCols.length > 0 ? fenceCols : [proven.value.keyCol],
      columns: proven.value.cols,
    },
    distinct: proven.value.distinct,
  };
}

export const parseAndProveViewSqlCore = (viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry =>
  parseAndProveViewSqlDetailedCore(viewId, sqlText, stateSchemas).entry;

export const SQL_PROOF_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = SQL_TABLES;
```
(Wait: catch `as` casts in `sql-proof.core.ts` lines 29 & 164-166! Replace those 3 `as` casts immediately with type-narrowed local vars:
- `isParam`: `const u = unwrap(e); return u.k === "param" && u.name === name;`
- `cellTypeVal`: `const l = unwrap(c.left); const r = unwrap(c.right); return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;`
Zero `as` casts!)

```typescript
// NEW: packages/governance/src/schema-diff.core.ts
import { type RegistryViewColumn, type SchemaNode, cmpLex, hasOwn } from "@capcli/protocol";

export type ChangeDirection = "tightening" | "loosening" | "same";

export const setDelta = (prev: readonly string[], next: readonly string[]): { readonly added: readonly string[]; readonly removed: readonly string[] } => {
  const p = new Set(prev);
  const n = new Set(next);
  return { added: [...n].filter((x) => !p.has(x)).sort(cmpLex), removed: [...p].filter((x) => !n.has(x)).sort(cmpLex) };
};

const unwrapSchema = (node: SchemaNode): SchemaNode => (node.kind === "optional" || node.kind === "nullable" ? unwrapSchema(node.inner) : node);
const isNullableSchema = (node: SchemaNode): boolean => node.kind === "nullable" || (node.kind === "optional" && isNullableSchema(node.inner));

const classifyEnumChange = (p: Extract<SchemaNode, { readonly kind: "enum" }>, n: Extract<SchemaNode, { readonly kind: "enum" }>): ChangeDirection => {
  const oldVals = new Set(p.values);
  const newVals = new Set(n.values);
  return n.values.some((v) => !oldVals.has(v)) && p.values.every((v) => newVals.has(v)) ? "loosening" : "tightening";
};

const classifyObjectChange = (p: Extract<SchemaNode, { readonly kind: "object" }>, n: Extract<SchemaNode, { readonly kind: "object" }>): ChangeDirection => {
  const pKeys = Object.keys(p.properties);
  const nKeys = Object.keys(n.properties);
  if (pKeys.some((k) => !hasOwn(n.properties, k))) return "tightening";
  const prevReq = new Set(p.required.filter((k) => hasOwn(p.properties, k)));
  const nextReq = new Set(n.required.filter((k) => hasOwn(n.properties, k)));
  let verdict: ChangeDirection = nKeys.some((k) => !hasOwn(p.properties, k)) || [...prevReq].some((k) => !nextReq.has(k)) ? "loosening" : "same";
  if ([...nextReq].some((k) => { const pk = p.properties[k]; return !prevReq.has(k) && pk !== undefined && unwrapSchema(pk).kind !== "optional"; })) verdict = "tightening";
  for (const k of nKeys) {
    const pk = p.properties[k];
    const nk = n.properties[k];
    if (pk === undefined || nk === undefined) continue;
    const sub = classifySchemaChangeCore(pk, nk);
    if (sub === "tightening") return "tightening";
    if (sub === "loosening") verdict = "loosening";
  }
  return verdict;
};

export function classifySchemaChangeCore(prev: SchemaNode, next: SchemaNode): ChangeDirection {
  if (!isNullableSchema(prev) && isNullableSchema(next)) return "loosening";
  if (isNullableSchema(prev) && !isNullableSchema(next)) return "tightening";
  const p = unwrapSchema(prev);
  const n = unwrapSchema(next);
  if (p.kind === "enum" && n.kind === "enum") return classifyEnumChange(p, n);
  if (p.kind === "object" && n.kind === "object") return classifyObjectChange(p, n);
  if (p.kind === "array" && n.kind === "array") return classifySchemaChangeCore(p.items, n.items);
  if (p.kind === "primitive" && n.kind === "primitive") {
    if (p.primitive === n.primitive) return "same";
    return p.primitive === "int" && n.primitive === "number" ? "loosening" : "tightening";
  }
  return p.kind === "literal" && n.kind === "literal" && p.value === n.value ? "same" : "tightening";
}

export function diffTransitions(
  label: string, pTrans: readonly (readonly [string, string])[], nTrans: readonly (readonly [string, string])[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const delta = setDelta(pTrans.map((t) => `${t[0]}->${t[1]}`), nTrans.map((t) => `${t[0]}->${t[1]}`));
  return { added: delta.added.map((k) => `+transition:${label}:${k}`), removed: delta.removed.map((k) => `-transition:${label}:${k}`) };
}

export const classifyViewChangeCore = (prevCols: readonly RegistryViewColumn[], nextCols: readonly RegistryViewColumn[]): ChangeDirection => {
  const pNames = new Set(prevCols.map((c) => c.name));
  const nNames = new Set(nextCols.map((c) => c.name));
  if ([...pNames].some((k) => !nNames.has(k))) return "tightening";
  if ([...nNames].some((k) => !pNames.has(k))) return "loosening";
  const pMap = new Map(prevCols.map((c) => [c.name, c]));
  return nextCols.some((col) => { const p = pMap.get(col.name); return p !== undefined && (p.type !== col.type || p.field_class !== col.field_class); })
    ? "tightening"
    : "same";
};
```

```typescript
// REPLACE: packages/governance/src/diff.core.ts
import {
  type ApplyResult, type ChangeClass, type Diagnostic, type Principal,
  type RegistryCellEntry, type RegistryJson, type ResourceSpec, type RiskCard,
  type RuntimeEnv, type SchemaNode, cmpLex, createCapcliError, createDiagnostic, hasOwn,
} from "@capcli/protocol";
import { jcsStr } from "./contracts-dts.core";
import { goldenFixtureMapCore } from "./graph-checks.core";
import { classifySchemaChangeCore, classifyViewChangeCore, diffTransitions, setDelta } from "./schema-diff.core";

interface DeltaAcc {
  readonly authority: readonly string[];
  readonly egress: readonly string[];
  readonly loosening: boolean;
  readonly tightening: boolean;
  readonly additiveSurface: boolean;
}

const EMPTY_DELTA: DeltaAcc = { authority: [], egress: [], loosening: false, tightening: false, additiveSurface: false };
const EMPTY_OBJ_SCHEMA: SchemaNode = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} };
const mergeDelta = (a: DeltaAcc, b: Partial<DeltaAcc>): DeltaAcc => ({
  authority: b.authority ? [...a.authority, ...b.authority] : a.authority,
  egress: b.egress ? [...a.egress, ...b.egress] : a.egress,
  loosening: a.loosening || b.loosening === true,
  tightening: a.tightening || b.tightening === true,
  additiveSurface: a.additiveSurface || b.additiveSurface === true,
});

const diffViews = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
  if (prev === null) {
    return {
      authority: Object.entries(next.cells).flatMap(([cid, c]) => c.required_rights.map((r) => `+right:${cid}:${r}`)),
      egress: Object.keys(next.resources).map((rid) => `+resource:${rid}`),
      loosening: false, tightening: false,
      additiveSurface: Object.keys(next.cells).length > 0 || Object.keys(next.resources).length > 0,
    };
  }
  let acc: DeltaAcc = { ...EMPTY_DELTA, additiveSurface: Object.keys(next.views).some((vid) => !hasOwn(prev.views, vid)) };
  for (const vid of Object.keys(prev.views)) {
    const nv = next.views[vid];
    if (nv === undefined) { acc = mergeDelta(acc, { tightening: true, authority: [`-view:${vid}`] }); continue; }
    const vc = classifyViewChangeCore(prev.views[vid]?.columns ?? [], nv.columns);
    if (vc === "tightening") acc = mergeDelta(acc, { tightening: true, authority: [`view_tightened:${vid}`] });
    else if (vc === "loosening") acc = mergeDelta(acc, { additiveSurface: true, authority: [`view_added_cols:${vid}`] });
  }
  return acc;
};

const diffHandlerSpec = (label: string, pSpec: { readonly schema: SchemaNode; readonly require_clean: boolean; readonly transitions?: readonly (readonly [string, string])[] | undefined; readonly require_right?: string | undefined }, nSpec: typeof pSpec): DeltaAcc => {
  let acc = EMPTY_DELTA;
  if (jcsStr(pSpec.schema) !== jcsStr(nSpec.schema)) {
    const sc = classifySchemaChangeCore(pSpec.schema, nSpec.schema);
    acc = mergeDelta(acc, { tightening: sc === "tightening", loosening: sc === "loosening" });
  }
  if (pSpec.require_clean && !nSpec.require_clean) acc = mergeDelta(acc, { loosening: true, authority: [`taint_relaxed:${label}`] });
  if (!pSpec.require_clean && nSpec.require_clean) acc = mergeDelta(acc, { tightening: true, authority: [`taint_tightened:${label}`] });
  if (pSpec.require_right !== nSpec.require_right) {
    acc = mergeDelta(acc, { loosening: pSpec.require_right === undefined, tightening: pSpec.require_right !== undefined, authority: [`msg_right:${label}:${pSpec.require_right ?? "none"}->${nSpec.require_right ?? "none"}`] });
  }
  const td = diffTransitions(label, pSpec.transitions ?? [], nSpec.transitions ?? []);
  return mergeDelta(acc, { loosening: td.added.length > 0, tightening: td.removed.length > 0, authority: [...td.added, ...td.removed] });
};

const diffCell = (cid: string, pCell: RegistryCellEntry | undefined, nCell: RegistryCellEntry): DeltaAcc => {
  if (pCell === undefined) return { ...EMPTY_DELTA, additiveSurface: true, authority: nCell.required_rights.map((r) => `+right:${cid}:${r}`) };
  let acc: DeltaAcc = { ...EMPTY_DELTA, additiveSurface: nCell.schema_ver > pCell.schema_ver };
  if (nCell.schema_ver < pCell.schema_ver) acc = mergeDelta(acc, { tightening: true, authority: [`schema_ver_down:${cid}:${pCell.schema_ver}->${nCell.schema_ver}`] });
  if (jcsStr(pCell.concurrency) !== jcsStr(nCell.concurrency)) acc = mergeDelta(acc, { tightening: true, authority: [`concurrency_changed:${cid}`] });
  if (jcsStr(pCell.lifecycle) !== jcsStr(nCell.lifecycle)) acc = mergeDelta(acc, { tightening: true, authority: [`lifecycle_changed:${cid}`] });
  if (jcsStr(pCell.state_schema ?? null) !== jcsStr(nCell.state_schema ?? null)) {
    if (nCell.schema_ver === pCell.schema_ver) acc = mergeDelta(acc, { loosening: true, authority: [`state_schema_unbumped:${cid}`] });
    else { const sc = classifySchemaChangeCore(pCell.state_schema ?? EMPTY_OBJ_SCHEMA, nCell.state_schema ?? EMPTY_OBJ_SCHEMA); acc = mergeDelta(acc, { tightening: sc === "tightening", loosening: sc === "loosening" }); }
  }
  const md = setDelta(Object.keys(pCell.messages), Object.keys(nCell.messages));
  const sd = setDelta(Object.keys(pCell.subscribes), Object.keys(nCell.subscribes));
  const rd = setDelta(pCell.required_rights, nCell.required_rights);
  acc = mergeDelta(acc, {
    tightening: md.removed.length > 0 || sd.removed.length > 0 || rd.removed.length > 0,
    loosening: rd.added.length > 0,
    additiveSurface: md.added.length > 0 || sd.added.length > 0,
    authority: [...md.removed.map((m) => `-msg:${cid}.${m}`), ...sd.removed.map((s) => `-sub:${cid}.${s}`), ...rd.added.map((r) => `+right:${cid}:${r}`), ...rd.removed.map((r) => `-right:${cid}:${r}`)],
  });
  for (const [msg, nSpec] of Object.entries(nCell.messages).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.messages[msg] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${msg}`, pCell.messages[msg], nSpec));
  }
  for (const [sub, nSub] of Object.entries(nCell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.subscribes[sub] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${sub}`, pCell.subscribes[sub], nSub));
  }
  return acc;
};

const diffResource = (rid: string, p: ResourceSpec | undefined, n: ResourceSpec | undefined): DeltaAcc => {
  if (p === undefined && n !== undefined) return { ...EMPTY_DELTA, additiveSurface: true, egress: [`+resource:${rid}`, ...n.vault_refs.map((v) => `+vault:${v}`)] };
  if (p !== undefined && n === undefined) return { ...EMPTY_DELTA, tightening: true, egress: [`-resource:${rid}`, ...p.vault_refs.map((v) => `-vault:${v}`)] };
  if (p === undefined || n === undefined) return EMPTY_DELTA;
  let acc = EMPTY_DELTA;
  if (p.http.baseUrlRef !== n.http.baseUrlRef) acc = mergeDelta(acc, { tightening: true, egress: [`endpoint:${rid}:${p.http.baseUrlRef}->${n.http.baseUrlRef}`] });
  const od = setDelta(Object.keys(p.operations), Object.keys(n.operations));
  const vd = setDelta(p.vault_refs, n.vault_refs);
  acc = mergeDelta(acc, {
    additiveSurface: od.added.length > 0, tightening: od.removed.length > 0 || vd.removed.length > 0, loosening: vd.added.length > 0,
    egress: [...od.added.map((op) => `+op:${rid}.${op}`), ...od.removed.map((op) => `-op:${rid}.${op}`), ...vd.added.map((v) => `+vault:${v}`), ...vd.removed.map((v) => `-vault:${v}`)],
  });
  if (jcsStr(p.webhook ?? null) !== jcsStr(n.webhook ?? null)) {
    if (n.webhook === undefined) return mergeDelta(acc, { tightening: true, egress: [`-webhook:${rid}`] });
    return p.webhook === undefined ? mergeDelta(acc, { loosening: true, egress: [`+webhook:${rid}`] }) : mergeDelta(acc, { tightening: true, egress: [`webhook_changed:${rid}`] });
  }
  return acc;
};

function analyzeDelta(prev: RegistryJson | null, next: RegistryJson): DeltaAcc {
  let acc = diffViews(prev, next);
  for (const [cid, nCell] of Object.entries(next.cells).sort(([a], [b]) => cmpLex(a, b))) {
    acc = mergeDelta(acc, diffCell(cid, prev?.cells[cid], nCell));
  }
  for (const rid of [...new Set([...Object.keys(prev?.resources ?? {}), ...Object.keys(next.resources)])].sort(cmpLex)) {
    acc = mergeDelta(acc, diffResource(rid, prev?.resources[rid], next.resources[rid]));
  }
  return { ...acc, authority: [...acc.authority].sort(cmpLex), egress: [...acc.egress].sort(cmpLex) };
}

const diffGoldenNames = (prev: RegistryJson | null, next: RegistryJson): readonly string[] => {
  if (prev === null) return [];
  const nextMap = goldenFixtureMapCore(next);
  return [...goldenFixtureMapCore(prev).entries()].filter(([k, p]) => { const n = nextMap.get(k); return n === undefined || jcsStr(p) !== jcsStr(n); }).map(([k]) => k).sort(cmpLex);
};

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNames(prevRegistry, nextRegistry).map((name) => createDiagnostic("E_APPROVAL_REQUIRED", `golden fixture ${name} modified or removed`, "caller", undefined, undefined, "capcli apply"));

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (Object.entries(prevRegistry.cells).some(([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true))) return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDelta(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  return delta.tightening ? "tightening" : delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || jcsStr(p) !== jcsStr(n);
  });
};

export function assertBaseBundleCasCore(actualBaseSha: string | null, expectedBaseSha: string | null | undefined): void {
  if (expectedBaseSha !== undefined && actualBaseSha !== expectedBaseSha) {
    throw createCapcliError("E_CAS_DRIFT", `active bundle ${actualBaseSha ?? "none"} drifted from expected ${expectedBaseSha ?? "none"}`, "caller");
  }
}

export function evaluateApplyGateMatrixCore(changeClass: ChangeClass, env: RuntimeEnv, principal: Principal, hasAuthorityOrEgressDelta: boolean): "auto" | "confirm" {
  if (changeClass === "loosening" && hasAuthorityOrEgressDelta) return "confirm";
  if (hasAuthorityOrEgressDelta && !(env === "dev" && principal === "human")) return "confirm";
  if (changeClass === "additive_test" || changeClass === "tightening") return "auto";
  if (changeClass === "additive_surface") return env === "prod" ? "confirm" : "auto";
  return env === "dev" && principal === "human" ? "auto" : "confirm";
}

export const buildSemanticRiskCardCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson, affectedCells: number): RiskCard => {
  const delta = analyzeDelta(prevRegistry, nextRegistry);
  return { authority_delta: delta.authority, egress_delta: delta.egress, golden_changed: [...diffGoldenNames(prevRegistry, nextRegistry)], affected_cells: affectedCells };
};

export const buildApplyDecisionCore = (
  bundleSha: string, changeClass: ChangeClass, outcome: ApplyResult["outcome"], riskCard: RiskCard, pendingId?: string | undefined, snapshotId?: string | undefined,
): ApplyResult => ({
  outcome, bundle_sha256: bundleSha, change_class: changeClass, risk_card: riskCard,
  ...(pendingId !== undefined ? { pending_id: pendingId } : {}),
  ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}),
});

export function assertPendingApplyQuotaCore(pendingForRoot: number, maxPending: number): void {
  if (pendingForRoot >= maxPending) {
    throw createCapcliError("E_QUEUE_FULL", `pending applies ${pendingForRoot} reached cap ${maxPending}`, "caller", pendingForRoot, maxPending);
  }
}
```
(Watch line 139 of `diff.core.ts` — nested ternary `delta.tightening ? "tightening" : delta.additiveSurface ? "additive_surface" : "additive_test"`; replace with: `if (delta.tightening) return "tightening"; return delta.additiveSurface ? "additive_surface" : "additive_test";`!)

```typescript
// REPLACE: packages/governance/src/ast-metrics.core.ts
import {
  type CellFixtureTurn, type CellManifest, DIAGNOSTIC_CODE_VERIFY_AST,
  type Diagnostic, FROZEN_LIMITS, createDiagnostic,
} from "@capcli/protocol";
import ts from "typescript";
import { isFuncLike, parseTsSource } from "./ast-util.core";

const BRANCH_KINDS: readonly ts.SyntaxKind[] = Object.freeze([
  ts.SyntaxKind.IfStatement, ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.CatchClause,
]);
const BRANCH_OPS: readonly ts.SyntaxKind[] = Object.freeze([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
]);

const countBranches = (sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration, node: ts.Node): number => {
  if (node !== fn && isFuncLike(node)) return 0;
  const self =
    (BRANCH_KINDS.includes(node.kind) ? 1 : 0) +
    (ts.isBinaryExpression(node) && BRANCH_OPS.includes(node.operatorToken.kind) ? 1 : 0);
  return node.getChildren(sf).reduce((sum, child) => sum + countBranches(sf, fn, child), self);
};

const collectComplexities = (sf: ts.SourceFile, node: ts.Node): readonly number[] => {
  const self = isFuncLike(node) && node.body !== undefined ? [1 + countBranches(sf, node, node)] : [];
  return [...self, ...node.getChildren(sf).flatMap((child) => collectComplexities(sf, child))];
};

export function computeModuleComplexitiesCore(sourceText: string): readonly number[] {
  const sf = parseTsSource("module.ts", sourceText);
  return collectComplexities(sf, sf);
}

const ceilingDiag = (cellId: string, measured: number, ceiling: number, label: string): readonly Diagnostic[] =>
  measured > ceiling
    ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `cell ${cellId} ${label} ${measured} exceeds ${ceiling}`, "cell", measured, ceiling)]
    : [];

const duplicateFixtureDiags = (cellId: string, fixtures: readonly CellFixtureTurn[]): readonly Diagnostic[] => {
  const seen = new Set<string>();
  const diags: Diagnostic[] = [];
  for (const f of fixtures) {
    if (seen.has(f.name)) diags.push(createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `cell ${cellId} duplicate fixture ${f.name}`, "cell"));
    seen.add(f.name);
  }
  return diags;
};

export function enforceVerifyCeilingsCore(
  manifest: CellManifest, fixtures: readonly CellFixtureTurn[], complexities: readonly number[],
  workerBundleBytes: number, maxIndexes: number,
): readonly Diagnostic[] {
  const summaryBad = manifest.summary !== undefined && (manifest.summary.length === 0 || manifest.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS);
  return [
    ...ceilingDiag(manifest.id, Object.keys(manifest.messages).length, FROZEN_LIMITS.MAX_CELL_MESSAGES, "messages"),
    ...ceilingDiag(manifest.id, manifest.required_rights.length, FROZEN_LIMITS.MAX_CELL_RIGHTS, "rights"),
    ...ceilingDiag(manifest.id, manifest.indexes.length, maxIndexes, "indexes"),
    ...ceilingDiag(manifest.id, workerBundleBytes, FROZEN_LIMITS.MAX_WORKER_BUNDLE_BYTES, "worker bytes"),
    ...complexities.flatMap((c, i) => ceilingDiag(manifest.id, c, FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY, `fn[${i}] complexity`)),
    ...(manifest.doc.trim().length === 0 ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `cell ${manifest.id} missing doc()`, "cell")] : []),
    ...(summaryBad ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `cell ${manifest.id} summary length invalid`, "cell", manifest.summary?.length, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)] : []),
    ...(fixtures.length === 0 ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `cell ${manifest.id} requires at least one fixture`, "cell", 0, 1)] : []),
    ...duplicateFixtureDiags(manifest.id, fixtures),
  ];
}

export function enforceLibCeilingsCore(libFileLocs: readonly number[]): readonly Diagnostic[] {
  const total = libFileLocs.reduce((sum, n) => sum + n, 0);
  return [
    ...libFileLocs.flatMap((loc, i) =>
      loc > FROZEN_LIMITS.MAX_LIB_FILE_LOC
        ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `lib file[${i}] ${loc} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_FILE_LOC}`, "cell", loc, FROZEN_LIMITS.MAX_LIB_FILE_LOC)]
        : [],
    ),
    ...(total > FROZEN_LIMITS.MAX_LIB_TOTAL_LOC
      ? [createDiagnostic(DIAGNOSTIC_CODE_VERIFY_AST, `lib total ${total} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_TOTAL_LOC}`, "cell", total, FROZEN_LIMITS.MAX_LIB_TOTAL_LOC)]
      : []),
  ];
}
```

```typescript
// NEW: packages/governance/src/ast-alias.core.ts
import { DIAGNOSTIC_CODE_VERIFY_AST, type Diagnostic, type DiagnosticCode, type SourceSpan, createDiagnostic } from "@capcli/protocol";
import ts from "typescript";
import { strLit } from "./ast-util.core";

export const ALLOWED_IMPORTS: readonly string[] = Object.freeze(["@capcli/sdk", "@capcli/protocol", "@capcli/contracts"]);
export const FORBIDDEN_GLOBALS: readonly string[] = Object.freeze([
  "eval", "Function", "globalThis", "global", "window", "self", "process", "Bun", "Deno", "Node", "fetch",
  "Request", "Response", "WebSocket", "XMLHttpRequest", "EventSource", "Reflect", "Proxy", "SharedArrayBuffer",
  "Atomics", "WebAssembly", "Buffer", "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval",
  "queueMicrotask", "Date", "performance", "crypto", "require", "module", "exports", "__dirname", "__filename", "Intl",
]);
export const FORBIDDEN_PROPS: readonly string[] = Object.freeze(["constructor", "__proto__", "prototype"]);
export const FORBIDDEN_OBJ_METHODS: readonly string[] = Object.freeze(["setPrototypeOf", "getPrototypeOf", "defineProperty", "defineProperties"]);
export const TRACKED_NAMESPACES: readonly string[] = Object.freeze(["Math", "Object", "Reflect"]);
export const NAMESPACE_MEMBERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Math: Object.freeze(["random"]),
  Object: FORBIDDEN_OBJ_METHODS,
  Reflect: FORBIDDEN_OBJ_METHODS,
});
const MUTABLE_CTOR_NAMES: readonly string[] = Object.freeze([
  "Map", "Set", "WeakMap", "WeakSet", "Array", "Uint8Array", "Int8Array", "Int16Array", "Int32Array", "Float32Array", "Float64Array",
]);

export interface AliasEntry {
  readonly ns: string;
  readonly member: string | null;
  readonly node: ts.Node;
}

export const spanOf = (sf: ts.SourceFile, node: ts.Node): SourceSpan => {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { file: sf.fileName, line: pos.line + 1, col: pos.character + 1 };
};

export const diagAt = (sf: ts.SourceFile, node: ts.Node, code: DiagnosticCode, remedy: string): Diagnostic =>
  createDiagnostic(code, remedy, "cell", undefined, undefined, undefined, spanOf(sf, node));

export const astDiagAt = (sf: ts.SourceFile, node: ts.Node, remedy: string): Diagnostic =>
  diagAt(sf, node, DIAGNOSTIC_CODE_VERIFY_AST, remedy);

export const hasAsyncMod = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false);

const isInTypePos = (node: ts.Node): boolean => {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
};

export const isNonRefIdent = (node: ts.Identifier): boolean => {
  const p = node.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node) ||
    (ts.isBindingElement(p) && p.propertyName === node) || (ts.isMethodDeclaration(p) && p.name === node) ||
    (ts.isPropertySignature(p) && p.name === node) || (ts.isImportSpecifier(p) && p.propertyName === node) ||
    (ts.isExportSpecifier(p) && p.propertyName === node) || isInTypePos(node)
  );
};

const isFreezeCallMutable = (expr: ts.CallExpression): boolean => {
  const arg = expr.arguments[0];
  if (arg === undefined) return false;
  if (ts.isArrayLiteralExpression(arg)) return arg.elements.some((el) => !ts.isLiteralExpression(el));
  if (ts.isObjectLiteralExpression(arg)) return arg.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer));
  return hasMutableContainer(arg);
};

export const hasMutableContainer = (expr: ts.Expression): boolean => {
  if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return true;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && MUTABLE_CTOR_NAMES.includes(expr.expression.text)) return true;
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression) || !ts.isIdentifier(expr.expression.expression)) return false;
  const ns = expr.expression.expression.text;
  const name = expr.expression.name.text;
  if (ns === "Object" && name === "freeze") return isFreezeCallMutable(expr);
  return ns === "Array" && name === "from";
};

const collectVarDecls = (sf: ts.SourceFile, node: ts.Node): readonly ts.VariableDeclaration[] => {
  const self = ts.isVariableDeclaration(node) && node.initializer !== undefined ? [node] : [];
  return [...self, ...node.getChildren(sf).flatMap((child) => collectVarDecls(sf, child))];
};

const resolveTargetNs = (initText: string, aliases: ReadonlyMap<string, AliasEntry>): string | undefined => {
  if (TRACKED_NAMESPACES.includes(initText) || FORBIDDEN_GLOBALS.includes(initText)) return initText;
  const existing = aliases.get(initText);
  return existing?.member === null ? existing.ns : undefined;
};

export const collectAliasEntries = (sf: ts.SourceFile): ReadonlyMap<string, AliasEntry> => {
  const decls = collectVarDecls(sf, sf);
  const aliases = new Map<string, AliasEntry>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of decls) {
      if (node.initializer === undefined || !ts.isIdentifier(node.initializer)) continue;
      const targetNs = resolveTargetNs(node.initializer.text, aliases);
      if (targetNs === undefined) continue;
      if (ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
        aliases.set(node.name.text, { ns: targetNs, member: null, node });
        changed = true;
      } else if (ts.isObjectBindingPattern(node.name) && TRACKED_NAMESPACES.includes(targetNs)) {
        const members = NAMESPACE_MEMBERS[targetNs] ?? [];
        for (const el of node.name.elements) {
          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || aliases.has(el.name.text)) continue;
          const member = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (members.includes(member)) { aliases.set(el.name.text, { ns: targetNs, member, node: el }); changed = true; }
        }
      }
    }
  }
  return aliases;
};

export const memberBlocked = (entry: AliasEntry): boolean =>
  entry.member !== null && (NAMESPACE_MEMBERS[entry.ns]?.includes(entry.member) ?? false);

const effectiveNamespace = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): string | null => {
  if (!ts.isIdentifier(expr)) return null;
  if (TRACKED_NAMESPACES.includes(expr.text)) return expr.text;
  const hit = aliases.get(expr.text);
  return hit?.member === null ? hit.ns : null;
};

export const memberOfAliasedCall = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): AliasEntry | null => {
  if (ts.isIdentifier(expr)) { const hit = aliases.get(expr.text); return hit !== undefined && hit.member !== null ? hit : null; }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    return ns !== null ? { ns, member: expr.name.text, node: expr } : null;
  }
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    const lit = strLit(expr.argumentExpression);
    return ns !== null && lit !== null ? { ns, member: lit, node: expr } : null;
  }
  return null;
};
```

```typescript
// REPLACE: packages/governance/src/ast-purity.core.ts
import type { Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  ALLOWED_IMPORTS, type AliasEntry, FORBIDDEN_GLOBALS, FORBIDDEN_OBJ_METHODS, FORBIDDEN_PROPS,
  astDiagAt, collectAliasEntries, diagAt, hasAsyncMod, hasMutableContainer, isNonRefIdent, memberBlocked, memberOfAliasedCall,
} from "./ast-alias.core";
import { dirOfPath, isFuncLike, joinPosix, normPath, parseTsSource, strLit } from "./ast-util.core";

const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;

interface PurityCtx {
  readonly sf: ts.SourceFile;
  readonly normFile: string;
  readonly isCell: boolean;
  readonly cellName: string | undefined;
  readonly sliceCell: string | undefined;
  readonly aliases: ReadonlyMap<string, AliasEntry>;
}

const checkModuleSpec = (ctx: PurityCtx, node: ts.Node, spec: string): readonly Diagnostic[] => {
  if (ALLOWED_IMPORTS.includes(spec)) return [];
  if (!spec.startsWith("./") && !spec.startsWith("../")) return [astDiagAt(ctx.sf, node, `forbidden import '${spec}'`)];
  const resolved = joinPosix(dirOfPath(ctx.normFile), spec).replace(/\.ts$/, "");
  const targetCell = CELL_PATH_RE.exec(`${resolved}.ts`)?.[1];
  const out: Diagnostic[] = [];
  if (ctx.sliceCell !== undefined && ctx.sliceCell.length > 0 && targetCell !== undefined && targetCell !== ctx.sliceCell) {
    out.push(diagAt(ctx.sf, node, "E_VERIFY_SCOPE", `slice ${ctx.sliceCell} cannot import cell ${targetCell}`));
  }
  if (ctx.isCell && /(?:^|\/)(?:cells|resources|scenarios)\//.test(resolved) && targetCell !== ctx.cellName) {
    out.push(astDiagAt(ctx.sf, node, `cell cannot import ${spec}`));
  }
  return out;
};

const checkTopLevel = (ctx: PurityCtx): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out: Diagnostic[] = [];
  for (const stmt of ctx.sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) { out.push(astDiagAt(ctx.sf, stmt, "mutable top-level binding forbidden in module")); continue; }
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer !== undefined && hasMutableContainer(decl.initializer)) out.push(astDiagAt(ctx.sf, stmt, "mutable top-level container forbidden in module"));
    }
  }
  return out;
};

const checkCallNode = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(astDiagAt(ctx.sf, node, "dynamic import() forbidden"));
  if (ts.isIdentifier(node.expression) && (node.expression.text === "require" || node.expression.text === "eval" || node.expression.text === "Function")) {
    out.push(astDiagAt(ctx.sf, node, `forbidden call ${node.expression.text}()`));
  }
  if (!ctx.isCell) return out;
  const aliased = memberOfAliasedCall(node.expression, ctx.aliases);
  if (aliased !== null && aliased.member !== null && memberBlocked(aliased)) {
    out.push(astDiagAt(ctx.sf, node, `${aliased.ns}.${aliased.member} forbidden in module`));
  } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
    const ns = node.expression.expression.text;
    if (ns === "Math" && node.expression.name.text === "random") out.push(astDiagAt(ctx.sf, node, "Math.random() forbidden in cell"));
    if ((ns === "Object" || ns === "Reflect") && FORBIDDEN_OBJ_METHODS.includes(node.expression.name.text)) out.push(astDiagAt(ctx.sf, node, "Object prototype/descriptor mutation forbidden in cell"));
  } else if (ts.isElementAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
    const ns = node.expression.expression.text;
    const lit = strLit(node.expression.argumentExpression);
    if (ns === "Math" && lit === "random") out.push(astDiagAt(ctx.sf, node, 'Math["random"] forbidden in cell'));
    if ((ns === "Object" || ns === "Reflect") && lit !== null && FORBIDDEN_OBJ_METHODS.includes(lit)) out.push(astDiagAt(ctx.sf, node, `Object["${lit}"] prototype/descriptor mutation forbidden in cell`));
  }
  return out;
};

const checkProtoKey = (sf: ts.SourceFile, node: ts.ObjectLiteralExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (name === "__proto__") out.push(astDiagAt(sf, prop, "__proto__ key forbidden in object literal"));
    if (ts.isComputedPropertyName(prop.name) && (ts.isStringLiteral(prop.name.expression) || ts.isNoSubstitutionTemplateLiteral(prop.name.expression)) && prop.name.expression.text === "__proto__") {
      out.push(astDiagAt(sf, prop, '["__proto__"] key forbidden in object literal'));
    }
  }
  return out;
};

const checkCellSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out: Diagnostic[] = [];
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) === 0 && (node.flags & ts.NodeFlags.Let) === 0) out.push(astDiagAt(ctx.sf, node, "var forbidden in cell"));
  if (ts.isWithStatement(node)) out.push(astDiagAt(ctx.sf, node, "with statement forbidden"));
  if (ts.isDebuggerStatement(node)) out.push(astDiagAt(ctx.sf, node, "debugger forbidden"));
  if (ts.isDeleteExpression(node)) out.push(astDiagAt(ctx.sf, node, "delete forbidden in cell"));
  if (node.kind === ts.SyntaxKind.ThisKeyword) out.push(astDiagAt(ctx.sf, node, "this forbidden in cell"));
  if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) out.push(astDiagAt(ctx.sf, node, "async/generator forbidden in cell"));
  if (isFuncLike(node) && (hasAsyncMod(node) || node.asteriskToken !== undefined)) out.push(astDiagAt(ctx.sf, node, "async/generator function forbidden in cell"));
  if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.includes(node.text) && !isNonRefIdent(node)) out.push(astDiagAt(ctx.sf, node, `forbidden global '${node.text}' in cell`));
  return out;
};

const checkNode = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) out.push(...checkModuleSpec(ctx, node, node.moduleSpecifier.text));
  if (ts.isExportDeclaration(node)) {
    if (node.exportClause === undefined && node.moduleSpecifier !== undefined) out.push(astDiagAt(ctx.sf, node, "wildcard export forbidden"));
    if (node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) out.push(...checkModuleSpec(ctx, node, node.moduleSpecifier.text));
  }
  if (ts.isCallExpression(node)) out.push(...checkCallNode(ctx, node));
  if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROPS.includes(node.name.text)) out.push(astDiagAt(ctx.sf, node, `forbidden property .${node.name.text}`));
  if (ts.isElementAccessExpression(node)) {
    const lit = strLit(node.argumentExpression);
    if (lit !== null && FORBIDDEN_PROPS.includes(lit)) out.push(astDiagAt(ctx.sf, node, `forbidden property ['${lit}']`));
  }
  if (ts.isObjectLiteralExpression(node)) out.push(...checkProtoKey(ctx.sf, node));
  out.push(...checkCellSyntax(ctx, node));
  return [...out, ...node.getChildren(ctx.sf).flatMap((child) => checkNode(ctx, child))];
};

export function checkCellAstPurityCore(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
  const sf = parseTsSource(filePath, sourceText);
  const normFile = normPath(filePath);
  const cellHit = CELL_PATH_RE.exec(normFile);
  const ctx: PurityCtx = { sf, normFile, isCell: !NON_CELL_RE.test(normFile), cellName: cellHit?.[1], sliceCell, aliases: collectAliasEntries(sf) };
  const sliceDiags = sliceCell !== undefined && sliceCell.length > 0 && cellHit !== null && cellHit[1] !== sliceCell
    ? [diagAt(sf, sf, "E_VERIFY_SCOPE", `slice ${sliceCell} excludes ${filePath}`)]
    : [];
  const aliasDiags = [...ctx.aliases.entries()]
    .filter(([, entry]) => entry.member === null && FORBIDDEN_GLOBALS.includes(entry.ns))
    .map(([name, entry]) => astDiagAt(sf, entry.node, `aliased forbidden global '${entry.ns}' as '${name}'`));
  return [...sliceDiags, ...checkTopLevel(ctx), ...aliasDiags, ...checkNode(ctx, sf)];
}
```
(Quick branch check: in `checkCellSyntax`, split the 8 `if`s into `checkForbiddenStmt(ctx, node)` + `checkForbiddenExpr(ctx, node)` if gate counts `&&`/`||` inside it — `checkCellSyntax` right now has 11 branches -> split `ts.isVariableDeclarationList`..`delete` vs `this`..`global` so each <= 7 branches!)

```typescript
// REPLACE: packages/governance/src/ast-rights.core.ts
import { cmpLex } from "@capcli/protocol";
import ts from "typescript";
import { parseTsSource, strLit } from "./ast-util.core";

const propNameText = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;

const extractPrefetchViewSlots = (obj: ts.ObjectLiteralExpression): readonly string[] => {
  const out: string[] = [];
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isArrayLiteralExpression(prop.initializer)) continue;
    const slot = strLit(prop.initializer.elements[0]);
    if (slot !== null) out.push(`view:${slot}`);
  }
  return out;
};

const extractCallRights = (node: ts.CallExpression): readonly string[] => {
  if (!ts.isPropertyAccessExpression(node.expression)) return [];
  const obj = node.expression.expression;
  const method = node.expression.name.text;
  if (ts.isIdentifier(obj) && obj.text === "ctx" && (method === "send" || method === "awaitSend")) {
    const tgt = strLit(node.arguments[0]);
    return tgt !== null ? [`emit:${tgt}`] : [];
  }
  if (ts.isIdentifier(obj) && obj.text === "ctx" && (method === "io" || method === "awaitIo")) {
    const res = strLit(node.arguments[0]);
    const op = strLit(node.arguments[1]);
    return res !== null && op !== null ? [`io:${res}.${op}`] : [];
  }
  const arg0 = node.arguments[0];
  return method === "prefetch" && arg0 !== undefined && ts.isObjectLiteralExpression(arg0) ? extractPrefetchViewSlots(arg0) : [];
};

const collectRights = (sf: ts.SourceFile, node: ts.Node): readonly string[] => {
  const self: readonly string[] = ts.isCallExpression(node)
    ? extractCallRights(node)
    : ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch" && ts.isObjectLiteralExpression(node.initializer)
      ? extractPrefetchViewSlots(node.initializer)
      : [];
  return [...self, ...node.getChildren(sf).flatMap((child) => collectRights(sf, child))];
};

export function inferCellRightsCore(sourceText: string): readonly string[] {
  const sf = parseTsSource("module.ts", sourceText);
  return [...new Set(collectRights(sf, sf))].sort(cmpLex);
}
```

Ready for **Part 8/9** (`@capcli/governance` remaining files + `index.ts` + tests).user
next part


### Part 8/9 — `@capcli/governance` remaining files + `index.ts` + tests

(Quick Part 7 polish — removes 3 `as` casts and 3 nested ternaries:)
```diff
--- a/packages/governance/src/sql-proof.core.ts
+++ b/packages/governance/src/sql-proof.core.ts
@@ -28,2 +28,5 @@
-const isParam = (e: Expr, name: string): boolean => unwrap(e).k === "param" && (unwrap(e) as { readonly name: string }).name === name;
+const isParam = (e: Expr, name: string): boolean => {
+  const u = unwrap(e);
+  return u.k === "param" && u.name === name;
+};
@@ -162,5 +165,6 @@
   const cellTypeVal = whereConj.reduce<string | undefined>((hit, c) => {
     if (hit !== undefined || c.k !== "bin" || c.op !== "=") return hit;
-    return unwrap(c.left).k === "col" && (unwrap(c.left) as { readonly name: string }).name === "cell_type" && unwrap(c.right).k === "str"
-      ? (unwrap(c.right) as { readonly val: string }).val
-      : undefined;
+    const l = unwrap(c.left);
+    const r = unwrap(c.right);
+    return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;
   }, undefined);
```

```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -137,2 +137,3 @@
   if (delta.loosening) return "loosening";
-  return delta.tightening ? "tightening" : delta.additiveSurface ? "additive_surface" : "additive_test";
+  if (delta.tightening) return "tightening";
+  return delta.additiveSurface ? "additive_surface" : "additive_test";
```

```diff
--- a/packages/governance/src/ast-rights.core.ts
+++ b/packages/governance/src/ast-rights.core.ts
@@ -33,7 +33,9 @@
+const selfRights = (node: ts.Node): readonly string[] => {
+  if (ts.isCallExpression(node)) return extractCallRights(node);
+  if (ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch" && ts.isObjectLiteralExpression(node.initializer)) {
+    return extractPrefetchViewSlots(node.initializer);
+  }
+  return [];
+};
+
 const collectRights = (sf: ts.SourceFile, node: ts.Node): readonly string[] => {
-  const self: readonly string[] = ts.isCallExpression(node)
-    ? extractCallRights(node)
-    : ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch" && ts.isObjectLiteralExpression(node.initializer)
-      ? extractPrefetchViewSlots(node.initializer)
-      : [];
-  return [...self, ...node.getChildren(sf).flatMap((child) => collectRights(sf, child))];
+  return [...selfRights(node), ...node.getChildren(sf).flatMap((child) => collectRights(sf, child))];
 };
```

```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -78,13 +78,19 @@
-const checkCellSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
+const checkCellStmtSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
   if (!ctx.isCell) return [];
   const out: Diagnostic[] = [];
   if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) === 0 && (node.flags & ts.NodeFlags.Let) === 0) out.push(astDiagAt(ctx.sf, node, "var forbidden in cell"));
   if (ts.isWithStatement(node)) out.push(astDiagAt(ctx.sf, node, "with statement forbidden"));
   if (ts.isDebuggerStatement(node)) out.push(astDiagAt(ctx.sf, node, "debugger forbidden"));
   if (ts.isDeleteExpression(node)) out.push(astDiagAt(ctx.sf, node, "delete forbidden in cell"));
+  return out;
+};
+
+const checkCellSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
+  if (!ctx.isCell) return [];
+  const out = [...checkCellStmtSyntax(ctx, node)];
   if (node.kind === ts.SyntaxKind.ThisKeyword) out.push(astDiagAt(ctx.sf, node, "this forbidden in cell"));
   if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) out.push(astDiagAt(ctx.sf, node, "async/generator forbidden in cell"));
   if (isFuncLike(node) && (hasAsyncMod(node) || node.asteriskToken !== undefined)) out.push(astDiagAt(ctx.sf, node, "async/generator function forbidden in cell"));
   if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.includes(node.text) && !isNonRefIdent(node)) out.push(astDiagAt(ctx.sf, node, `forbidden global '${node.text}' in cell`));
   return out;
 };
```

Now remaining `@capcli/governance` files:

```diff
--- a/packages/governance/src/verify.types.ts
+++ b/packages/governance/src/verify.types.ts
@@ -1,4 +1,8 @@
 import type { BuiltCellModule, CellManifest, Diagnostic, RegistryCellEntry, ResourceSpec, SystemManifest } from "@capcli/protocol";
-import type { CellModuleDescriptor } from "./registry-mapper.core";
+
+export interface CellModuleDescriptor {
+  readonly manifest: BuiltCellModule["manifest"];
+  readonly fixtures: BuiltCellModule["fixtures"];
+}
```

```diff
--- a/packages/governance/src/registry-mapper.core.ts
+++ b/packages/governance/src/registry-mapper.core.ts
@@ -1,14 +1,10 @@
 import {
-  type BuiltCellModule,
   type RegistryCellEntry,
   type RegistryRefEdge,
   type SchemaNode,
   hasOwn,
   isPlainObject,
 } from "@capcli/protocol";
-
-export interface CellModuleDescriptor {
-  readonly manifest: BuiltCellModule["manifest"];
-  readonly fixtures: BuiltCellModule["fixtures"];
-}
+import type { CellModuleDescriptor } from "./verify.types";
```

```diff
--- a/packages/governance/src/graph-checks.core.ts
+++ b/packages/governance/src/graph-checks.core.ts
@@ -14,27 +14,19 @@
-export const schemaShape = (node: SchemaNode): JcsValue => {
-  switch (node.kind) {
-    case "primitive":
-      return ["p", node.primitive];
-    case "enum":
-      return ["e", [...node.values].sort((a, b) => cmpLex(String(a), String(b)))];
-    case "literal":
-      return ["l", node.value];
-    case "array":
-      return ["a", schemaShape(node.items)];
-    case "object":
-      return [
-        "o",
-        Object.entries(node.properties)
-          .sort(([a], [b]) => cmpLex(a, b))
-          .map(([k, v]) => [k, schemaShape(v)]),
-        [...node.required].sort(cmpLex),
-      ];
-    case "optional":
-      return ["?", schemaShape(node.inner)];
-    case "nullable":
-      return ["n", schemaShape(node.inner)];
-    case "io_reply":
-      return ["io", node.resource, node.op];
-  }
+const SCHEMA_SHAPE_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode) => JcsValue>> = {
+  primitive: (n) => (n.kind === "primitive" ? ["p", n.primitive] : null),
+  enum: (n) => (n.kind === "enum" ? ["e", [...n.values].sort((a, b) => cmpLex(String(a), String(b)))] : null),
+  literal: (n) => (n.kind === "literal" ? ["l", n.value] : null),
+  array: (n) => (n.kind === "array" ? ["a", schemaShape(n.items)] : null),
+  object: (n) =>
+    n.kind === "object"
+      ? ["o", Object.entries(n.properties).sort(([a], [b]) => cmpLex(a, b)).map(([k, v]) => [k, schemaShape(v)]), [...n.required].sort(cmpLex)]
+      : null,
+  optional: (n) => (n.kind === "optional" ? ["?", schemaShape(n.inner)] : null),
+  nullable: (n) => (n.kind === "nullable" ? ["n", schemaShape(n.inner)] : null),
+  io_reply: (n) => (n.kind === "io_reply" ? ["io", n.resource, n.op] : null),
 };
+
+export const schemaShape = (node: SchemaNode): JcsValue => SCHEMA_SHAPE_MAP[node.kind](node);
@@ -57,21 +49,18 @@
 export function detectNearDuplicateCellsCore(registry: RegistryJson): readonly Diagnostic[] {
   const seen = new Map<string, readonly [string, RegistryCellEntry]>();
-  return Object.entries(registry.cells)
+  const diags: Diagnostic[] = [];
+  const active = Object.entries(registry.cells)
     .filter(([, cell]) => !cell.retired && Object.keys(cell.messages).length > 0)
-    .sort(([a], [b]) => cmpLex(a, b))
-    .flatMap(([id, cell]) => {
-      const fp = jcsStr({
-        msgs: Object.keys(cell.messages).sort(cmpLex),
-        state: cell.state_schema === null ? null : schemaShape(cell.state_schema),
-      });
-      const prev = seen.get(fp);
-      if (prev !== undefined && prev[1].supersedes !== id && cell.supersedes !== prev[0]) {
-        return [createDiagnostic("E_VERIFY_SCENARIO", `cell ${id} duplicates ${prev[0]} without supersedes`, "cell")];
-      }
-      seen.set(fp, [id, cell]);
-      return [];
-    });
+    .sort(([a], [b]) => cmpLex(a, b));
+  for (const [id, cell] of active) {
+    const fp = jcsStr({ msgs: Object.keys(cell.messages).sort(cmpLex), state: cell.state_schema === null ? null : schemaShape(cell.state_schema) });
+    const prev = seen.get(fp);
+    if (prev !== undefined && prev[1].supersedes !== id && cell.supersedes !== prev[0]) {
+      diags.push(createDiagnostic("E_VERIFY_SCENARIO", `cell ${id} duplicates ${prev[0]} without supersedes`, "cell"));
+      continue;
+    }
+    seen.set(fp, [id, cell]);
+  }
+  return diags;
 }
```

```diff
--- a/packages/governance/src/resource-codegen.core.ts
+++ b/packages/governance/src/resource-codegen.core.ts
@@ -3,29 +3,21 @@
-const renderSchemaDsl = (node: OpenApiOpLock["req"]): string => {
-  switch (node.kind) {
-    case "primitive":
-      return `s.${node.primitive}()`;
-    case "enum":
-      return `s.enum(${JSON.stringify(node.values)})`;
-    case "literal":
-      return `s.literal(${JSON.stringify(node.value)})`;
-    case "array":
-      return `s.array(${renderSchemaDsl(node.items)})`;
-    case "optional":
-      return `s.optional(${renderSchemaDsl(node.inner)})`;
-    case "nullable":
-      return `s.nullable(${renderSchemaDsl(node.inner)})`;
-    case "io_reply":
-      return `s.ioReply(${JSON.stringify(node.resource)}, ${JSON.stringify(node.op)})`;
-    case "object": {
-      const req = new Set(node.required);
-      const fields = Object.entries(node.properties)
-        .sort(([a], [b]) => cmpLex(a, b))
-        .map(
-          ([k, v]) =>
-            `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`,
-        );
-      return `s.object({ ${fields.join(", ")} })`;
-    }
-  }
+const SCHEMA_DSL_MAP: Readonly<Record<OpenApiOpLock["req"]["kind"], (node: OpenApiOpLock["req"]) => string>> = {
+  primitive: (n) => (n.kind === "primitive" ? `s.${n.primitive}()` : ""),
+  enum: (n) => (n.kind === "enum" ? `s.enum(${JSON.stringify(n.values)})` : ""),
+  literal: (n) => (n.kind === "literal" ? `s.literal(${JSON.stringify(n.value)})` : ""),
+  array: (n) => (n.kind === "array" ? `s.array(${renderSchemaDsl(n.items)})` : ""),
+  optional: (n) => (n.kind === "optional" ? `s.optional(${renderSchemaDsl(n.inner)})` : ""),
+  nullable: (n) => (n.kind === "nullable" ? `s.nullable(${renderSchemaDsl(n.inner)})` : ""),
+  io_reply: (n) => (n.kind === "io_reply" ? `s.ioReply(${JSON.stringify(n.resource)}, ${JSON.stringify(n.op)})` : ""),
+  object: (n) => {
+    if (n.kind !== "object") return "";
+    const req = new Set(n.required);
+    const fields = Object.entries(n.properties)
+      .sort(([a], [b]) => cmpLex(a, b))
+      .map(([k, v]) => `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`);
+    return `s.object({ ${fields.join(", ")} })`;
+  },
 };
+
+const renderSchemaDsl = (node: OpenApiOpLock["req"]): string => SCHEMA_DSL_MAP[node.kind](node);
```

```diff
--- a/packages/governance/src/contracts-dts.core.ts
+++ b/packages/governance/src/contracts-dts.core.ts
@@ -26,32 +26,29 @@
-const schemaTs = (node: SchemaNode, reg: RegistryJson): string => {
-  switch (node.kind) {
-    case "primitive":
-      return PRIM_TS[node.primitive];
-    case "enum":
-      return node.values.length === 0 ? "never" : node.values.map((v) => JSON.stringify(v)).join(" | ");
-    case "literal":
-      return JSON.stringify(node.value);
-    case "array":
-      return `readonly (${schemaTs(node.items, reg)})[]`;
-    case "optional":
-      return `(${schemaTs(node.inner, reg)}) | undefined`;
-    case "nullable":
-      return `(${schemaTs(node.inner, reg)}) | null`;
-    case "io_reply": {
-      const res = reg.resources[node.resource]?.operations[node.op]?.res;
-      return `IoReply<${res === undefined ? "JcsValue" : schemaTs(res, reg)}>`;
-    }
-    case "object": {
-      const req = new Set(node.required);
-      const fields = Object.entries(node.properties)
-        .sort(([a], [b]) => cmpLex(a, b))
-        .map(([k, v]) => {
-          const opt = !req.has(k) || v.kind === "optional";
-          const inner = v.kind === "optional" ? v.inner : v;
-          return `readonly ${JSON.stringify(k)}${opt ? "?" : ""}: ${schemaTs(inner, reg)}${opt ? " | undefined" : ""}`;
-        });
-      return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
-    }
-  }
+const SCHEMA_TS_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, reg: RegistryJson) => string>> = {
+  primitive: (n) => (n.kind === "primitive" ? PRIM_TS[n.primitive] : "never"),
+  enum: (n) => (n.kind === "enum" && n.values.length > 0 ? n.values.map((v) => JSON.stringify(v)).join(" | ") : "never"),
+  literal: (n) => (n.kind === "literal" ? JSON.stringify(n.value) : "never"),
+  array: (n, reg) => (n.kind === "array" ? `readonly (${schemaTs(n.items, reg)})[]` : "never"),
+  optional: (n, reg) => (n.kind === "optional" ? `(${schemaTs(n.inner, reg)}) | undefined` : "never"),
+  nullable: (n, reg) => (n.kind === "nullable" ? `(${schemaTs(n.inner, reg)}) | null` : "never"),
+  io_reply: (n, reg) => {
+    if (n.kind !== "io_reply") return "never";
+    const res = reg.resources[n.resource]?.operations[n.op]?.res;
+    return `IoReply<${res === undefined ? "JcsValue" : schemaTs(res, reg)}>`;
+  },
+  object: (n, reg) => {
+    if (n.kind !== "object") return "never";
+    const req = new Set(n.required);
+    const fields = Object.entries(n.properties)
+      .sort(([a], [b]) => cmpLex(a, b))
+      .map(([k, v]) => {
+        const opt = !req.has(k) || v.kind === "optional";
+        const inner = v.kind === "optional" ? v.inner : v;
+        return `readonly ${JSON.stringify(k)}${opt ? "?" : ""}: ${schemaTs(inner, reg)}${opt ? " | undefined" : ""}`;
+      });
+    return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
+  },
 };
+
+const schemaTs = (node: SchemaNode, reg: RegistryJson): string => SCHEMA_TS_MAP[node.kind](node, reg);
```

```diff
--- a/packages/governance/src/openapi-parse.core.ts
+++ b/packages/governance/src/openapi-parse.core.ts
@@ -48,29 +48,31 @@
+const expandServerCombos = (vars: JcsObject): readonly Readonly<Record<string, string>>[] => {
+  let combos: readonly Readonly<Record<string, string>>[] = [{}];
+  for (const name of Object.keys(vars).sort(cmpLex)) {
+    const candidates = serverVarCandidates(vars, name);
+    const expanded: Record<string, string>[] = [];
+    for (const combo of combos) for (const candidate of candidates) expanded.push({ ...combo, [name]: candidate });
+    if (expanded.length > MAX_SERVER_COMBOS) fail(`OpenAPI server variables exceed ${MAX_SERVER_COMBOS} bounded combinations`);
+    combos = expanded;
+  }
+  return combos;
+};
+
 export function assertOpenApiServersSafeCore(rawJson: string): void {
   const doc = parseJcs(rawJson);
   if (!isJcsObject(doc)) fail("OpenAPI document must be JSON object");
   const servers = doc["servers"];
   if (servers === undefined) return;
   if (!Array.isArray(servers)) fail("OpenAPI servers must be array");
   for (const srv of servers) {
     if (!isJcsObject(srv) || typeof srv["url"] !== "string") fail("OpenAPI server entry missing url");
     const vars = isJcsObject(srv["variables"]) ? srv["variables"] : {};
-    let combos: readonly Readonly<Record<string, string>>[] = [{}];
-    ...
+    for (const combo of expandServerCombos(vars)) {
       assertOpenApiSsrfSafeCore(
         srv["url"].replace(/\{([^}]+)\}/g, (_m, k: string) => {
           const val = combo[k];
           if (val === undefined && !hasOwn(vars, k)) fail(`OpenAPI server URL references unknown variable {${k}}`);
           return val ?? "";
         }),
       );
     }
   }
 }
@@ -103,31 +105,36 @@
+const toEnumNode = (rawEnum: readonly JcsValue[]): SchemaNode => {
+  const values = rawEnum.filter((v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean");
+  const [first, ...rest] = values;
+  if (first === undefined) fail("OpenAPI enum has no primitive values");
+  return { kind: "enum", values: [first, ...rest], meta: {} };
+};
+
+const toObjectNode = (root: JcsObject, obj: JcsObject, refSeen: ReadonlySet<string>): SchemaNode => {
+  const propsRaw = isJcsObject(obj["properties"]) ? obj["properties"] : {};
+  const required = Array.isArray(obj["required"]) ? obj["required"].filter((r): r is string => typeof r === "string") : [];
+  const properties = Object.fromEntries(Object.entries(propsRaw).sort(([a], [b]) => cmpLex(a, b)).map(([k, v]) => [k, toSchemaNode(root, v, refSeen)]));
+  return { kind: "object", properties, required, additionalProperties: false, meta: {} };
+};
+
 const toSchemaNode = (root: JcsObject, raw: JcsValue, seen: ReadonlySet<string> = new Set()): SchemaNode => {
   const { obj, seen: refSeen } = resolveRef(root, raw, seen);
   const wrapNullable = (node: SchemaNode): SchemaNode => (obj["nullable"] === true ? { kind: "nullable", inner: node, meta: {} } : node);
   for (const combinator of ["oneOf", "anyOf", "allOf", "not"]) if (hasOwn(obj, combinator)) fail(`OpenAPI ${combinator} schemas are not supported; use concrete types`);
-  if (Array.isArray(obj["enum"])) { ... }
+  if (Array.isArray(obj["enum"])) return wrapNullable(toEnumNode(obj["enum"]));
   const t = obj["type"];
   if (t === "string" || t === "boolean" || t === "number") return wrapNullable({ kind: "primitive", primitive: t, meta: {} });
   if (t === "integer") return wrapNullable({ kind: "primitive", primitive: "int", meta: {} });
   if (t === "array") {
     if (obj["items"] === undefined) fail("OpenAPI array schema missing items");
     return wrapNullable({ kind: "array", items: toSchemaNode(root, obj["items"], refSeen), meta: {} });
   }
   if (t === "object" || isJcsObject(obj["properties"])) {
     if (t !== "object" && t !== undefined) fail(`unsupported OpenAPI schema type ${String(t)}`);
-    ...
+    return wrapNullable(toObjectNode(root, obj, refSeen));
   }
   fail("OpenAPI schema is untyped (no type/enum/properties); refusing to collapse to empty object");
 };
@@ -161,28 +168,26 @@
+const collectOpsForPath = (root: JcsObject, path: string, item: JcsObject, found: Map<string, OpenApiOpLock>): void => {
+  for (const method of HTTP_METHODS) {
+    const opRaw = item[method.toLowerCase()];
+    if (!isJcsObject(opRaw) || typeof opRaw["operationId"] !== "string") continue;
+    const opId = opRaw["operationId"];
+    if (found.has(opId)) fail(`duplicate OpenAPI operationId ${opId}`);
+    const resMap = isJcsObject(opRaw["responses"]) ? opRaw["responses"] : {};
+    const okRes = resMap["200"] ?? resMap["201"] ?? resMap["202"] ?? resMap["default"];
+    const params = [...(Array.isArray(item["parameters"]) ? item["parameters"] : []), ...(Array.isArray(opRaw["parameters"]) ? opRaw["parameters"] : [])];
+    found.set(opId, { op_id: opId, method, path, req: mergeParams(root, pickJsonSchema(root, opRaw["requestBody"]), params), res: pickJsonSchema(root, okRes) });
+  }
+};
+
 export function parseOpenApiJsonCore(rawJson: string, selectedOps: readonly string[], specSha256: string): readonly OpenApiOpLock[] {
   assertSha256Hex(specSha256, "caller");
   if (selectedOps.length === 0 || selectedOps.length > FROZEN_LIMITS.MAX_OPENAPI_OPS) fail(`selectedOps count must be 1..${FROZEN_LIMITS.MAX_OPENAPI_OPS}`);
   const root = parseJcs(rawJson);
   if (!isJcsObject(root) || !isJcsObject(root["paths"])) fail("OpenAPI document missing paths object");
   const found = new Map<string, OpenApiOpLock>();
-  for (const [path, item] of Object.entries(root["paths"])) {
-    if (!isJcsObject(item)) continue;
-    ...
-  }
+  for (const [path, item] of Object.entries(root["paths"])) if (isJcsObject(item)) collectOpsForPath(root, path, item, found);
```

```diff
--- a/packages/governance/src/verify.core.ts
+++ b/packages/governance/src/verify.core.ts
@@ -17,9 +17,7 @@
-const effectTarget = (eff: Effect): string | undefined =>
-  eff.kind === "Send"
-    ? eff.target
-    : eff.kind === "Io"
-      ? `${eff.resource_id}.${eff.op}`
-      : eff.kind === "Cancel"
-        ? eff.match_value
-        : undefined;
+const effectTarget = (eff: Effect): string | undefined => {
+  if (eff.kind === "Send") return eff.target;
+  if (eff.kind === "Io") return `${eff.resource_id}.${eff.op}`;
+  return eff.kind === "Cancel" ? eff.match_value : undefined;
+};
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,7 +1,7 @@
 import {
   buildViewDefinition,
-  countLiveCellsByTypeAdapter,
+  countLiveCellsByType,
   executeViewQuery,
-  nowMsAdapter,
-  parseRegistryJsonCore,
+  nowMs,
+  parseRegistryJson,
   readActiveBundle,
 } from "@capcli/engine";
@@ -16,3 +16,3 @@
-import { createDiagnostic, findDiagnosticCode } from "@capcli/protocol";
+import { DIAGNOSTIC_CODE_VERIFY_AST, createDiagnostic, findDiagnosticCode } from "@capcli/protocol";
@@ -188,3 +188,3 @@
   } catch (err) {
-    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_AST"));
+    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DIAGNOSTIC_CODE_VERIFY_AST));
   }
```
(Replace `nowMsAdapter` → `nowMs`, `parseRegistryJsonCore` → `parseRegistryJson`, `countLiveCellsByTypeAdapter` → `countLiveCellsByType` throughout `verify.wire.ts`.)

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -1,19 +1,19 @@
 import {
   assertAgentIntent,
   assertEnvMatch,
   commitCutoverFullAtomic,
   compressBundleCells,
-  countAffectedCellsAdapter,
-  countPendingAppliesForRootAdapter,
+  countAffectedCells,
+  countPendingAppliesForRoot,
   createBackupSnapshot,
-  insertPendingApplyAdapter,
-  listPendingAppliesAdapter as listPendingAppliesStore,
-  nowMsAdapter,
+  insertPendingApply,
+  listPendingAppliesRows,
+  nowMs,
   openEngineStore,
-  parseRegistryJsonCore,
+  parseRegistryJson,
   readActiveBundle,
-  readLeasedTurnCountAdapter,
+  readLeasedTurnCount,
   resolveVaultSecrets,
-  setCutoverLockedAdapter,
-  sleepMsAdapter,
-  updatePendingApplyStatusAdapter,
+  setCutoverLocked,
+  sleepMs,
+  updatePendingApplyStatus,
 } from "@capcli/engine";
```
(Replace corresponding call sites inside `apply.wire.ts`: `listPendingAppliesStore` → `listPendingAppliesRows`, `*Adapter` → dropped suffix, `parseRegistryJsonCore` → `parseRegistryJson`.)

```diff
--- a/packages/governance/src/bundler.adapter.ts
+++ b/packages/governance/src/bundler.adapter.ts
@@ -1,6 +1,6 @@
 import { existsSync, unlinkSync } from "node:fs";
 import { dirname, join, relative } from "node:path";
-import { readCappedStreamAdapter, writeFileAtomicAdapter } from "@capcli/engine";
+import { readCappedStream, writeFileAtomic } from "@capcli/engine";
 import { type JcsValue, type ResourceSpec, cmpLex, createCapcliError, isPlainObject, parseJcs } from "@capcli/protocol";
-import { type CellModuleDescriptor, isCellModuleDescriptor } from "./registry-mapper.core";
 import type { ScenarioHarnessArtifacts, ScenarioRunOutcome } from "./verify.types";
@@ -63,11 +63,5 @@
-export interface StagedCellDescriptor {
-  readonly manifest: CellModuleDescriptor["manifest"];
-  readonly fixtures: CellModuleDescriptor["fixtures"];
-  readonly filePath: string;
-}
-
 export interface StagedLoadResult {
-  readonly cells: Readonly<Record<string, StagedCellDescriptor>>;
-  readonly cellFilePaths: Readonly<Record<string, string>>;
+  readonly rawCells: Readonly<Record<string, JcsValue>>;
   readonly resources: Readonly<Record<string, ResourceSpec>>;
   readonly errors: Readonly<Record<string, string>>;
 }
@@ -94,4 +88,4 @@
   const [outBytes, , code] = await Promise.all([
-    readCappedStreamAdapter(proc.stdout, MAX_DESCRIPTOR_BYTES, "staged descriptor stdout", killOnOverflow ? () => proc.kill() : undefined),
-    readCappedStreamAdapter(proc.stderr, 1_048_576, "staged descriptor stderr"),
+    readCappedStream(proc.stdout, MAX_DESCRIPTOR_BYTES, "staged descriptor stdout", killOnOverflow ? () => proc.kill() : undefined),
+    readCappedStream(proc.stderr, 1_048_576, "staged descriptor stderr"),
     proc.exited,
@@ -102,3 +96,3 @@
 function writeBootstrapFile(stagingDir: string, relPath: string, contents: string): void {
-  writeFileAtomicAdapter(join(stagingDir, relPath), new TextEncoder().encode(contents), { mode: 0o600 });
+  writeFileAtomic(join(stagingDir, relPath), new TextEncoder().encode(contents), { mode: 0o600 });
 }
@@ -116,32 +110,27 @@
-const readCellDescriptor = (v: JcsValue): CellModuleDescriptor | null => { ... };
+const parseRawResources = (raw: JcsValue | undefined, errors: Record<string, string>): Readonly<Record<string, ResourceSpec>> => {
+  const resources: Record<string, ResourceSpec> = {};
+  if (!isPlainObject(raw)) return resources;
+  for (const [id, v] of Object.entries(raw)) {
+    if (isPlainObject(v) && isResourceSpecValue(v)) resources[id] = v;
+    else errors[id] = "invalid resource descriptor";
+  }
+  return resources;
+};
+
+const parseRawErrors = (raw: JcsValue | undefined, errors: Record<string, string>): void => {
+  if (!isPlainObject(raw)) return;
+  for (const [path, v] of Object.entries(raw)) if (typeof v === "string") errors[path] = v;
+};
 
 function parseLoadResult(text: string): StagedLoadResult {
   const doc = parseJcs(text);
-  const cells: Record<string, StagedCellDescriptor> = {};
-  const cellFilePaths: Record<string, string> = {};
-  const resources: Record<string, ResourceSpec> = {};
   const errors: Record<string, string> = {};
   if (!isPlainObject(doc)) throw createCapcliError("E_VERIFY_COMPILE", "descriptor loader output not an object", "cell");
-  ...
-  return { cells, cellFilePaths, resources, errors };
+  const rawCells: Record<string, JcsValue> = isPlainObject(doc["cells"]) ? { ...doc["cells"] } : {};
+  const resources = parseRawResources(doc["resources"], errors);
+  parseRawErrors(doc["errors"], errors);
+  return { rawCells, resources, errors };
 }
```
(Also replace `writeFileAtomicAdapter` → `writeFileAtomic` inside `bundleCellWorkersAdapter`.)

```diff
--- a/packages/governance/src/staging.adapter.ts
+++ b/packages/governance/src/staging.adapter.ts
@@ -1,4 +1,4 @@
 import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
 import { tmpdir } from "node:os";
 import { join } from "node:path";
-import { readOptionalFileTextAdapter, walkSafeDirAdapter, writeFileAtomicAdapter } from "@capcli/engine";
+import { readOptionalFileText, walkSafeDir, writeFileAtomic } from "@capcli/engine";
@@ -15,2 +15,4 @@
 const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;
+
+export const resolveRepoPackagesDirAdapter = (): string => join(import.meta.dir, "../../..", "packages");
@@ -35,3 +37,3 @@
-    writeFileAtomicAdapter(dest, entry.bytes, { mode: 0o600 });
+    writeFileAtomic(dest, entry.bytes, { mode: 0o600 });
@@ -54,3 +56,3 @@
-  for (const entry of walkSafeDirAdapter(dirPath, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
+  for (const entry of walkSafeDir(dirPath, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
@@ -62,27 +64,34 @@
+interface StageAcc {
+  readonly stagingDir: string;
+  readonly sliceCell: string | undefined;
+  readonly cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
+  readonly resourceSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
+  readonly scenarioSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
+  readonly views: { readonly id: string; readonly sql: string }[];
+  readonly libFileLocs: number[];
+  readonly libSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
+}
+
+const STAGE_HANDLERS: readonly { readonly match: (rel: string) => boolean; readonly apply: (acc: StageAcc, rel: string, text: string) => void }[] = [
+  { match: (r) => r.startsWith("lib/") && r.endsWith(".ts"), apply: (a, r, t) => { a.libFileLocs.push(countCodeLoc(t)); a.libSources[r] = { filePath: join(a.stagingDir, r), sourceText: t }; } },
+  { match: (r) => r.startsWith("cells/") && r.endsWith(".ts"), apply: (a, r, t) => { const id = assertEntityId(r.slice(6, -3), "cell id"); if (a.sliceCell === undefined || a.sliceCell.length === 0 || id === a.sliceCell) a.cellSources[id] = { filePath: join(a.stagingDir, r), sourceText: t }; } },
+  { match: (r) => r.startsWith("resources/") && r.endsWith(".ts"), apply: (a, r, t) => { a.resourceSources[assertEntityId(r.slice(10, -3), "resource id")] = { filePath: join(a.stagingDir, r), sourceText: t }; } },
+  { match: (r) => r.startsWith("scenarios/") && r.endsWith(".ts"), apply: (a, r, t) => { a.scenarioSources[assertEntityId(r.slice(10, -3), "scenario id")] = { filePath: join(a.stagingDir, r), sourceText: t }; } },
+  { match: (r) => r.startsWith("views/") && r.endsWith(".sql"), apply: (a, r, t) => { a.views.push({ id: assertEntityId(r.slice(6, -4), "view id"), sql: t }); } },
+];
+
 export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
-  const manifestRaw = readOptionalFileTextAdapter(join(stagingDir, "system.manifest"));
+  const manifestRaw = readOptionalFileText(join(stagingDir, "system.manifest"));
   const systemManifest = parseSystemManifestCore(manifestRaw);
-  const files = walkSafeDirAdapter(stagingDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS });
-  ...
+  const acc: StageAcc = { stagingDir, sliceCell, cellSources: {}, resourceSources: {}, scenarioSources: {}, views: [], libFileLocs: [], libSources: {} };
+  for (const entry of walkSafeDir(stagingDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
+    const handler = STAGE_HANDLERS.find((h) => h.match(entry.path));
+    if (handler !== undefined) handler.apply(acc, entry.path, new TextDecoder().decode(entry.bytes));
+  }
+  return { systemManifest, libFileLocs: acc.libFileLocs, libSources: acc.libSources, cellSources: acc.cellSources, resourceSources: acc.resourceSources, scenarioSources: acc.scenarioSources, views: acc.views };
 }
```

```diff
--- a/packages/governance/src/bundle.wire.ts
+++ b/packages/governance/src/bundle.wire.ts
@@ -1,4 +1,3 @@
-import { join } from "node:path";
-import { sha256BytesAdapter, sha256HexAdapter } from "@capcli/engine";
+import { sha256Bytes, sha256Hex } from "@capcli/engine";
 import {
   CapcliDomainError,
   EXIT_CODES,
   type RegistryCellEntry,
   type RegistryViewEntry,
   type ResourceSpec,
   type SourceArchive,
   type StagedBundleArtifact,
   type VaultRef,
   cmpLex,
   createCapcliError,
   createDiagnostic,
+  isPlainObject,
   normalizeArchiveEntriesCore,
 } from "@capcli/protocol";
 import { materializeBundleDirAdapter, readStagedBundleDirAdapter } from "./bundle-fs.adapter";
 import { buildManifestSeedJsonCore, emitRegistryJsonCore } from "./bundle-seed.core";
 import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter";
 import { assembleStagedBundleCore, emitContractsDtsCore } from "./contracts-dts.core";
 import { checkSliceBoundaryCore } from "./graph-checks.core";
-import { toRegistryCell } from "./registry-mapper.core";
-import { stageSourceArchiveAdapter } from "./staging.adapter";
+import { isCellModuleDescriptor, toRegistryCell } from "./registry-mapper.core";
+import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter";
 import type { ExtractedBundleArtifacts, StagedCellModuleEntry, StagedSourceTexts } from "./verify.types";
 
 export function stageArchiveToDir(archive: SourceArchive): string {
-  const repoPackagesDir = join(import.meta.dir, "../../..", "packages");
-  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), repoPackagesDir);
+  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), resolveRepoPackagesDirAdapter());
 }
@@ -57,17 +56,22 @@
   const loaded = await loadStagedExportsAdapter(stagingDir, cellFilePaths, resourceFilePaths);
-  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
+  const errors: Record<string, string> = { ...loaded.errors };
+  const entryPaths: Record<string, string> = {};
+  const validCells: Record<string, { readonly manifest: StagedCellModuleEntry["module"]["manifest"]; readonly fixtures: StagedCellModuleEntry["module"]["fixtures"]; readonly filePath: string }> = {};
+  for (const [id, v] of Object.entries(loaded.rawCells)) {
+    if (!isPlainObject(v) || !isCellModuleDescriptor(v)) { errors[id] = "invalid cell descriptor"; continue; }
+    const filePath = typeof v["filePath"] === "string" ? v["filePath"] : "";
+    validCells[id] = { manifest: v.manifest, fixtures: v.fixtures, filePath };
+    entryPaths[id] = filePath;
+  }
+  const firstError = Object.entries(errors).sort(([a], [b]) => cmpLex(a, b))[0];
   if (firstError !== undefined) throw createCapcliError("E_VERIFY_COMPILE", `${firstError[0]}: ${firstError[1]}`, "cell");
-  const entryPaths: Record<string, string> = {};
-  for (const [id, descriptor] of Object.entries(loaded.cells)) entryPaths[id] = descriptor.filePath;
   const bundled = bundleCellWorkersAdapter(stagingDir, entryPaths);
   const sourceTextByPath = new Map<string, string>(Object.values(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
   const cellModules: Record<string, StagedCellModuleEntry> = {};
   const registryCells: Record<string, RegistryCellEntry> = {};
-  for (const [id, descriptor] of Object.entries(loaded.cells)) {
+  for (const [id, descriptor] of Object.entries(validCells)) {
     cellModules[id] = {
       filePath: descriptor.filePath, sourceText: sourceTextByPath.get(descriptor.filePath) ?? "",
       workerJsBytes: bundled[id] ?? new Uint8Array(), module: { manifest: descriptor.manifest, fixtures: descriptor.fixtures },
     };
     registryCells[id] = toRegistryCell(cellModules[id].module);
   }
@@ -89,3 +93,3 @@
-  const bundleSha = sha256HexAdapter(buildManifestSeedJsonCore(archive, cells, views, resources, sha256BytesAdapter));
+  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources, sha256Bytes));
```

```typescript
// NEW: packages/governance/src/scenario-outbox.wire.ts
import { type IoOutboxRow, claimPendingScenarioOutbox, settleScenarioOutboxItem } from "@capcli/engine";
import { type EngineStoreHandle, type JcsObject, type JcsValue, type ScenarioIoFault, type ScenarioIoSequenceStep, type Taint, createCapcliError } from "@capcli/protocol";
import type { ScenarioHarnessArtifacts } from "./verify.types";

const ioKey = (resourceId: string, op: string): string => `${resourceId}.${op}`;

export interface ScenarioMockState {
  readonly defaults: Map<string, JcsValue>;
  readonly queues: Map<string, ScenarioIoSequenceStep[]>;
  readonly faults: Map<string, ScenarioIoFault>;
}

const settleFaultRow = (
  store: EngineStoreHandle, row: IoOutboxRow, fault: ScenarioIoFault, clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
): void => {
  const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
  settleScenarioOutboxItem(store, row.id, ambiguous ? "ambiguous" : "failed", null, clock);
  if (!ambiguous && row.reply_to.length > 0) {
    const reply: JcsObject = { ok: false, error_code: "E_IO_UPSTREAM", ...(fault.status !== undefined ? { http_status: fault.status } : {}), io_id: row.id };
    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
  }
};

const settleMockRow = (
  store: EngineStoreHandle, row: IoOutboxRow, artifacts: ScenarioHarnessArtifacts, mocks: ScenarioMockState, clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
): void => {
  const key = ioKey(row.resource_id, row.op);
  const queue = mocks.queues.get(key);
  const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
  const defBody = mocks.defaults.has(key) ? mocks.defaults.get(key) : artifacts.resources[row.resource_id]?.operations[row.op]?.simMock;
  if (queued === undefined && defBody === undefined) {
    settleScenarioOutboxItem(store, row.id, "failed", null, clock);
    throw createCapcliError("E_VERIFY_SCENARIO", `missing mockIo for ${key}`, "cell");
  }
  const status = queued?.status ?? 200;
  const body = queued?.body ?? defBody;
  const ok = status >= 200 && status < 300;
  settleScenarioOutboxItem(store, row.id, ok ? "done" : "failed", null, clock);
  if (row.reply_to.length > 0) {
    const reply: JcsObject = { ok, ...(body !== undefined ? { data: body } : {}), ...(ok ? {} : { error_code: "E_IO_UPSTREAM" }), http_status: status, io_id: row.id };
    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
  }
};

export function processScenarioOutbox(
  store: EngineStoreHandle, hold: ReadonlySet<string>, artifacts: ScenarioHarnessArtifacts, mocks: ScenarioMockState, clock: number,
  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
): number {
  let processed = 0;
  for (const row of claimPendingScenarioOutbox(store, hold, clock)) {
    const key = ioKey(row.resource_id, row.op);
    if (hold.has(key)) continue;
    processed += 1;
    const fault = mocks.faults.get(key);
    if (fault !== undefined) settleFaultRow(store, row, fault, clock, emitTarget);
    else settleMockRow(store, row, artifacts, mocks, clock, emitTarget);
  }
  return processed;
}
```

```diff
--- a/packages/governance/src/scenario-run.wire.ts
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -1,14 +1,11 @@
 import {
   admitSignal,
   buildViewDefinition,
-  claimPendingScenarioOutboxAdapter,
   executeViewQuery,
-  formatWebhookTargetCore,
+  formatWebhookTarget,
   grantPermit,
-  readCellJsonStateAdapter,
+  readCellJsonState,
   reconcileAmbiguousIo,
   runDispatchBatchSync,
-  settleScenarioOutboxItemAdapter,
   withEngineDb,
 } from "@capcli/engine";
@@ -30,2 +27,3 @@
+import { type ScenarioMockState, processScenarioOutbox } from "./scenario-outbox.wire";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
@@ -42,4 +40,6 @@
 const dotGetStr = (obj: JcsValue, path: string): string | undefined => {
   const hit = getDotPath(obj, path);
   if (!hit.found) return undefined;
-  const v = hit.value;
-  return typeof v === "string" && v.length > 0 ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
+  if (typeof hit.value === "string" && hit.value.length > 0) return hit.value;
+  return typeof hit.value === "number" && Number.isFinite(hit.value) ? String(hit.value) : undefined;
 };
@@ -78,5 +78,5 @@
-  const mockDefaults = new Map<string, JcsValue>();
-  const mockQueues = new Map<string, ScenarioIoSequenceStep[]>();
-  const mockFaults = new Map<string, ScenarioIoFault>();
+  const mocks: ScenarioMockState = { defaults: new Map(), queues: new Map(), faults: new Map() };
@@ -115,52 +115,2 @@
-  const processOutbox = (hold: ReadonlySet<string>): number => { ... };
+  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock, emitTarget);
@@ -197,18 +147,12 @@
-    mockIo: ... => { mockFaults.delete(...); mockQueues.delete(...); mockDefaults.set(...); },
-    mockIoSequence: ... => { mockFaults.delete(...); mockQueues.set(...); },
-    mockIoFault: ... => { mockFaults.set(...); },
+    mockIo: (r, o, b) => { mocks.faults.delete(ioKey(r, o)); mocks.queues.delete(ioKey(r, o)); mocks.defaults.set(ioKey(r, o), b); },
+    mockIoSequence: (r, o, s) => { mocks.faults.delete(ioKey(r, o)); mocks.queues.set(ioKey(r, o), [...s]); },
+    mockIoFault: (r, o, f) => { mocks.faults.set(ioKey(r, o), f); },
     reconcileIo: (resourceId, op, resolution, payload) => {
       const ioId = withEngineDb(store, "ro", (db) => {
-        const row = db.query<{ readonly id: string }, [string, string]>(...).get(resourceId, op);
+        const row = db.get<{ readonly id: string }>("SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1", [resourceId, op]);
         return row === undefined || row === null ? null : row.id;
       });
       if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
       reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) });
     },
@@ -220,1 +164,1 @@
-      const target = formatWebhookTargetCore(hook.target, partKey);
+      const target = formatWebhookTarget(hook.target, partKey);
@@ -234,1 +178,1 @@
-      const state = readCellJsonStateAdapter(store, cellId, scopeKey, partitionKey);
+      const state = readCellJsonState(store, cellId, scopeKey, partitionKey);
```

Mechanical `@capcli/engine` import renames across remaining governance files:
- `openapi.adapter.ts`: `fetchWithHardenedRedirectsAdapter` → `fetchWithHardenedRedirects`.
- `safe-retire.adapter.ts`: `db.query<TargetCountSqlRow, []>(sql).all()` → `db.all<TargetCountSqlRow>(sql)`.
- `thrash.wire.ts`: `penalizePermitAdapter` → `penalizePermit`, `recordDenialAndCountAdapter` → `recordDenialAndCount`.
- `upcast.wire.ts`: `readPendingUpcastCellsAdapter` → `readPendingUpcastCells`, `readPendingUpcastSignalsAdapter` → `readPendingUpcastSignals`.
- `determinism.wire.ts`: `nowMsAdapter` → `nowMs`.
- `verify-run.wire.ts`: `nowMsAdapter` → `nowMs`.
- `bundle-fs.adapter.ts`: `newUuidAdapter` → `newUuid`, `parseRegistryJsonCore` → `parseRegistryJson`, `readFileBytesAdapter` → `readFileBytes`, `readOptionalFileTextAdapter` → `readOptionalFileText`, `walkSafeDirAdapter` → `walkSafeDir`, `writeFileAtomicAdapter` → `writeFileAtomic`.

```diff
--- a/packages/governance/src/index.ts
+++ b/packages/governance/src/index.ts
@@ -4,4 +4,3 @@
 export { recordDenialAndCheckThrash } from "./thrash.wire";
-export { enforceLibCeilingsCore } from "./ast-metrics.core";
-export { runTypecheckFilesCore } from "./ts-typecheck.core";
+export { createScenarioHarness } from "./scenario-run.wire";
 export type {
```

```diff
--- a/packages/governance/test/sql-proof.test.ts
+++ b/packages/governance/test/sql-proof.test.ts
@@ -19,3 +19,3 @@
     const cols = SQL_PROOF_TABLES["pending_applies"];
-    expect(cols).toBeDefined();
+    expect(Object.keys(cols ?? {}).length).toBe(9);
@@ -27,3 +27,3 @@
     const cols = SQL_PROOF_TABLES["io_outbox"];
-    expect(cols).toBeDefined();
+    expect(Object.keys(cols ?? {}).length).toBe(16);
```

```diff
--- a/packages/governance/test/verify-stages.test.ts
+++ b/packages/governance/test/verify-stages.test.ts
@@ -5,6 +5,3 @@
 
-// Type-level fact: this annotation only compiles when every canonical stage
-// name is a member of the VerifyStageName union. Renames or union drift break
-// the build instead of silently duplicating stages.
 const CANONICAL_STAGES: readonly VerifyStageName[] = [
```

Ready for **Part 9/9** (`@capcli/surface` + `@capcli/cli` + final summary).


Updated **x = 10 parts** (keeps `@capcli/surface` and `@capcli/cli` untruncated):
- **9/10**: `@capcli/surface` (this message)
- **10/10**: `@capcli/cli`

---

### Part 9/10 — `@capcli/surface`

```diff
--- a/packages/surface/src/jcs-payload.core.ts
+++ b/packages/surface/src/jcs-payload.core.ts
@@ -18,5 +18,3 @@
   const dot = getDotPath(data, pickPath);
-  // A missing key and a literal null value are distinct outcomes: a literal null
-  // resolves (found) and is returned; a path that does not resolve fails loudly.
   if (!dot.found) throw createCapcliError("E_CONTRACT_VIOLATION", `pick path not found: ${pickPath}`);
```

```diff
--- a/packages/surface/src/surface-policy.core.ts
+++ b/packages/surface/src/surface-policy.core.ts
@@ -152,4 +152,2 @@
 
-export { pickJsonFieldCore } from "./jcs-payload.core";
-
 function enforceCage(
```

```diff
--- a/packages/surface/src/surface.types.ts
+++ b/packages/surface/src/surface.types.ts
@@ -12,2 +12,4 @@
   Principal,
+  ResourceSpec,
   RuntimeEnv,
   ScaffoldTargetKind,
+  SchemaNode,
   SimulateTurnResult,
@@ -157,2 +159,6 @@
   readonly waitUntilStopped: () => Promise<void>;
 }
+
+export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
+export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;
```

```diff
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -4,17 +4,16 @@
 import {
-  decodeBase64Adapter,
-  decodeBase64TextAdapter,
-  encodeBase64Adapter,
-  encodeBase64BytesAdapter,
-  fileExistsAdapter as engineFileExistsAdapter,
-  readFileBytesAdapter as engineReadFileBytesAdapter,
-  parseRegistryJsonCore,
-  readConfinedBytesAdapter,
-  readOptionalFileTextAdapter,
-  walkSafeDirAdapter,
-  writeConfinedFileAdapter,
-  writeFileAtomicAdapter,
+  decodeBase64,
+  decodeBase64Text,
+  encodeBase64,
+  encodeBase64Bytes,
+  fileExists,
+  parseRegistryJson,
+  readConfinedBytes,
+  readFileBytes,
+  readOptionalFileText,
+  walkSafeDir,
+  writeConfinedFile,
+  writeFileAtomic,
 } from "@capcli/engine";
 import {
@@ -26,3 +25,2 @@
 } from "@capcli/protocol";
-import { BUNDLE_ENTRY_RE } from "./archive.core";
@@ -33,3 +31,3 @@
-export { decodeBase64Adapter, decodeBase64TextAdapter, encodeBase64Adapter, encodeBase64BytesAdapter };
+export { decodeBase64, decodeBase64Text, encodeBase64, encodeBase64Bytes };
@@ -51,4 +49,4 @@
-export function fileExistsAdapter(filePath: string): boolean {
-  return engineFileExistsAdapter(filePath);
+export function fileExistsAdapter(filePath: string): boolean {
+  return fileExists(filePath);
 }
@@ -56,3 +54,3 @@
-  return utf8.decode(readConfinedBytesAdapter(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
+  return utf8.decode(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
 }
@@ -62,3 +60,3 @@
-      writeConfinedFileAdapter(outDir, key, bytes, { mode: modeFor(`${outDir}/${key}`) });
+      writeConfinedFile(outDir, key, bytes, { mode: modeFor(`${outDir}/${key}`) });
@@ -69,3 +67,3 @@
-  writeFileAtomicAdapter(outPath, bytes, { mode: modeFor(outPath), dirMode: dirModeFor(outPath) });
+  writeFileAtomic(outPath, bytes, { mode: modeFor(outPath), dirMode: dirModeFor(outPath) });
 }
@@ -73,3 +71,3 @@
-  return readOptionalFileTextAdapter(filePath);
+  return readOptionalFileText(filePath);
 }
@@ -81,3 +79,3 @@
-  return engineReadFileBytesAdapter(filePath, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
+  return readFileBytes(filePath, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
 }
@@ -98,3 +96,3 @@
-    writeFileAtomicAdapter(dst, engineReadFileBytesAdapter(src), { mode: 0o644 });
+    writeFileAtomic(dst, readFileBytes(src), { mode: 0o644 });
   }
 };
@@ -102,3 +100,3 @@
-  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => engineFileExistsAdapter(dir));
+  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
@@ -117,5 +115,5 @@
-      if (engineFileExistsAdapter(pkgJson)) {
-        writeFileAtomicAdapter(join(worktreeDir, name, "package.json"), engineReadFileBytesAdapter(pkgJson), { mode: 0o644 });
+      if (fileExists(pkgJson)) {
+        writeFileAtomic(join(worktreeDir, name, "package.json"), readFileBytes(pkgJson), { mode: 0o644 });
       }
     }
     const contractsRoot = pkgRootFromEntry(contractsEntry);
     const contractsIndex = join(packageSrcDir(contractsRoot, "@capcli/contracts"), "index.d.ts");
-    writeFileAtomicAdapter(join(worktreeDir, "contracts.d.ts"), engineReadFileBytesAdapter(contractsIndex), { mode: 0o644 });
+    writeFileAtomic(join(worktreeDir, "contracts.d.ts"), readFileBytes(contractsIndex), { mode: 0o644 });
@@ -132,3 +130,3 @@
-  return readConfinedBytesAdapter(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES);
+  return readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES);
 }
@@ -148,18 +146,20 @@
+const readBundleMtime = (bundlesDir: string, dirName: string): { readonly sha: string; readonly mtime: bigint } | null => {
+  let sha: string;
+  try { sha = assertBundleSha64(dirName); } catch { return null; }
+  const regPath = join(bundlesDir, dirName, "registry.json");
+  try {
+    return lstatSync(regPath).isFile() ? { sha, mtime: statSync(regPath, { bigint: true }).mtimeNs } : null;
+  } catch (err) {
+    if (!isMissing(err instanceof Error ? err : null)) throw wrapFsErr(err instanceof Error ? err : null, regPath);
+    return null;
+  }
+};
+
 export function readLatestBundleDirAdapter(bundlesDir: string): string | null {
   let items: Dirent[];
   try { items = readdirSync(bundlesDir, { withFileTypes: true }); }
   catch (err) { if (isMissing(err instanceof Error ? err : null)) return null; throw wrapFsErr(err instanceof Error ? err : null, bundlesDir); }
   const candidates: { readonly sha: string; readonly mtime: bigint }[] = [];
   for (const d of items) {
-    if (!d.isDirectory()) continue;
-    ...
+    if (!d.isDirectory()) continue;
+    const hit = readBundleMtime(bundlesDir, d.name);
+    if (hit !== null) candidates.push(hit);
   }
   return candidates.sort((a, b) => (b.mtime !== a.mtime ? (b.mtime > a.mtime ? 1 : -1) : cmpLex(b.sha, a.sha)))[0]?.sha ?? null;
 }
@@ -168,3 +168,3 @@
-const collectSubdirBytes = (rootReal: string, sub: "cells" | "views", suffix: ".js" | ".sql", out: Record<string, Uint8Array>): void => {
+const collectSubdirBytes = (rootReal: string, sub: "cells" | "views", suffix: ".js" | ".sql", isValidEntry: (name: string) => boolean, out: Record<string, Uint8Array>): void => {
   ...
   for (const d of items) {
-    if (!d.isFile() || !BUNDLE_ENTRY_RE.test(d.name) || !d.name.endsWith(suffix)) {
+    if (!d.isFile() || !isValidEntry(d.name) || !d.name.endsWith(suffix)) {
       throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle entry ${sub}/${d.name}`, "caller");
     }
-    out[`${sub}/${d.name}`] = readConfinedBytesAdapter(rootReal, `${sub}/${d.name}`, ARCHIVE_LIMITS.MAX_BYTES);
+    out[`${sub}/${d.name}`] = readConfinedBytes(rootReal, `${sub}/${d.name}`, ARCHIVE_LIMITS.MAX_BYTES);
   }
 };
 
-export function readExportedBundleDirAdapter(bundleDir: string): StagedBundleArtifact {
+export function readExportedBundleDirAdapter(bundleDir: string, isValidEntry: (name: string) => boolean): StagedBundleArtifact {
   ...
-    const registry = parseRegistryJsonCore(utf8.decode(readConfinedBytesAdapter(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
+    const registry = parseRegistryJson(utf8.decode(readConfinedBytes(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
     const bundleSha = assertBundleSha64(registry.bundle_sha256);
-    const contractsDts = utf8.decode(readConfinedBytesAdapter(rootReal, "contracts.d.ts", ARCHIVE_LIMITS.MAX_BYTES));
+    const contractsDts = utf8.decode(readConfinedBytes(rootReal, "contracts.d.ts", ARCHIVE_LIMITS.MAX_BYTES));
     const files: Record<string, Uint8Array> = {};
-    collectSubdirBytes(rootReal, "cells", ".js", files);
-    collectSubdirBytes(rootReal, "views", ".sql", files);
+    collectSubdirBytes(rootReal, "cells", ".js", isValidEntry, files);
+    collectSubdirBytes(rootReal, "views", ".sql", isValidEntry, files);
     ...
 }
@@ -208,3 +208,3 @@
-  return walkSafeDirAdapter(worktreeDir, {
+  return walkSafeDir(worktreeDir, {
```

```diff
--- a/packages/surface/src/runtime.adapter.ts
+++ b/packages/surface/src/runtime.adapter.ts
@@ -1,6 +1,4 @@
 import { readFileSync } from "node:fs";
-import { newUuidAdapter, nowMsAdapter, stderrLogAdapter } from "@capcli/engine";
+import { newUuid, nowMs, stderrLog } from "@capcli/engine";
 import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
-import { resolveMirrorUriCore } from "./surface-policy.core";
@@ -42,3 +40,3 @@
-    void tick(nowMsAdapter())
+    void tick(nowMs())
@@ -54,7 +52,7 @@
 export function newTraceIdAdapter(): string {
-  return newUuidAdapter();
+  return newUuid();
 }
 
 export function nowMsCliAdapter(): number {
-  return nowMsAdapter();
+  return nowMs();
 }
@@ -94,20 +92,12 @@
 export function writeStderrJsonLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
-  stderrLogAdapter(event, { ts: nowMsAdapter(), ...fields });
+  stderrLog(event, { ts: nowMs(), ...fields });
 }
 
-export function resolveWorkspaceMirrorAdapter(workspaceDir: string, explicitMirror?: string): string | undefined {
-  return resolveMirrorUriCore(
-    explicitMirror,
-    readEnvVarAdapter("CAPCLI_MIRROR"),
-    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
-  );
-}
-
 export function scheduleAfterReplyAdapter(fn: () => Promise<void> | void): void {
   setImmediate(() => {
-    Promise.resolve()
+    void Promise.resolve()
       .then(fn)
```

```typescript
// NEW: packages/surface/src/runtime.wire.ts
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter, nowMsCliAdapter, readEnvMapAdapter, readEnvVarAdapter, readHostUidAdapter, registerShutdownHookAdapter } from "./runtime.adapter";
import { resolveMirrorUriCore } from "./surface-policy.core";

export const resolveWorkspaceMirror = (workspaceDir: string, explicitMirror?: string): string | undefined =>
  resolveMirrorUriCore(explicitMirror, readEnvVarAdapter("CAPCLI_MIRROR"), readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`));

export const newTraceId = (): string => newTraceIdAdapter();
export const nowMsCli = (): number => nowMsCliAdapter();
export const readEnvMap = (): Readonly<Record<string, string | undefined>> => readEnvMapAdapter();
export const readEnvVar = (name: string): string | undefined => readEnvVarAdapter(name);
export const readHostUid = (): number | undefined => readHostUidAdapter();
export const registerShutdownHook = (onSignal: () => Promise<void>): (() => void) => registerShutdownHookAdapter(onSignal);
```

```diff
--- a/packages/surface/src/rpc-codec.core.ts
+++ b/packages/surface/src/rpc-codec.core.ts
@@ -25,11 +25,8 @@
-const TRANSPORT_OUTCOMES: ReadonlySet<string> = new Set(Object.keys(OUTCOME_TO_EXIT_CODE));
-const VALID_EXIT_CODES: ReadonlySet<number> = new Set(Object.values(OUTCOME_TO_EXIT_CODE));
-
 function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
-  return typeof value === "string" && TRANSPORT_OUTCOMES.has(value);
+  return typeof value === "string" && Object.hasOwn(OUTCOME_TO_EXIT_CODE, value);
 }
 
 function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
-  return typeof value === "number" && VALID_EXIT_CODES.has(value);
+  return typeof value === "number" && Object.values(OUTCOME_TO_EXIT_CODE).some((code) => code === value);
 }
@@ -75,25 +72,22 @@
+const decodeClientFiles = (raw: JcsValue | undefined): Readonly<Record<string, string>> => {
+  if (raw === undefined || raw === null) return {};
+  if (!isJcsObject(raw)) throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport clientFiles");
+  const out: Record<string, string> = {};
+  for (const [k, v] of Object.entries(raw)) {
+    if (typeof v !== "string") throw createCapcliError("E_IO_UPSTREAM", `corrupt clientFiles entry ${k}`);
+    out[k] = v;
+  }
+  return out;
+};
+
 export function decodeTransportResultCore(raw: string): {
   readonly result: TransportInvocationResult;
   readonly clientFiles: Readonly<Record<string, string>>;
 } {
   const obj = assertJcsObjectCore(parseJcs(raw));
   if (!isTransportOutcome(obj["outcome"]) || !isTransportExitCode(obj["exitCode"])) {
     throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
   }
   const entitiesRaw = obj["renderEntities"];
   if (entitiesRaw !== undefined && (!Array.isArray(entitiesRaw) || !entitiesRaw.every(isJcsObject))) {
     throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport renderEntities");
   }
-  const renderEntities: readonly JsonObject[] | undefined = entitiesRaw;
-  const rawClientFiles = obj["clientFiles"];
-  if (rawClientFiles !== undefined && rawClientFiles !== null && !isJcsObject(rawClientFiles)) { ... }
-  ...
   return {
-    result: { outcome: obj["outcome"], exitCode: obj["exitCode"], error: toTransportError(obj["error"] ?? null), renderEntities, frame: toTransportFrame(obj["frame"] ?? null) },
-    clientFiles,
+    result: { outcome: obj["outcome"], exitCode: obj["exitCode"], error: toTransportError(obj["error"] ?? null), renderEntities: entitiesRaw, frame: toTransportFrame(obj["frame"] ?? null) },
+    clientFiles: decodeClientFiles(obj["clientFiles"]),
   };
 }
```

Delete `packages/surface/src/rpc-server.adapter.ts` → split into `rpc-http.adapter.ts` + `rpc-socket.adapter.ts`:

```typescript
// NEW: packages/surface/src/rpc-http.adapter.ts
import { readCappedStream } from "@capcli/engine";
import { CapcliDomainError, DIAGNOSTIC_CODE_PERMIT_INVALID, FROZEN_LIMITS, parseBindAddrCore } from "@capcli/protocol";
import type { RpcServerHandle } from "./surface.types";

export type LineErrorFormatter = (msg: string, code?: string, retryable?: boolean) => string;

const MAX_CONCURRENT_RPCS = 16;
const SHUTDOWN_DRAIN_MS = 5_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export const createRpcGate = (max: number) => {
  let active = 0;
  return {
    tryAcquire: (): (() => void) | null => {
      if (active >= max) return null;
      active += 1;
      let released = false;
      return () => { if (!released) { released = true; active -= 1; } };
    },
  };
};

export const drainActive = async (active: ReadonlySet<Promise<void>>): Promise<void> => {
  if (active.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.allSettled([...active]), new Promise<void>((res) => { timer = setTimeout(res, SHUTDOWN_DRAIN_MS); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const jsonResp = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/json" } });

const DOMAIN_HTTP_STATUS: Readonly<Record<string, number>> = {
  [DIAGNOSTIC_CODE_PERMIT_INVALID]: 401, E_PERMIT_REVOKED: 401,
  E_PERMISSION_DENIED: 403, E_SCOPE_DENIED: 403, E_TAINT_REJECTED: 403,
  E_CAS_DRIFT: 409, E_STALE_FENCE: 409, E_EGRESS_OVERFLOW: 413,
  E_IO_RATE_LIMIT: 429, E_THRASH_COOLDOWN: 429,
  E_CONTRACT_VIOLATION: 400, E_NEEDS_INPUT: 400, E_BANNED_FLAG: 400,
};

const validateHttpRpcReq = (req: Request, path: string, formatLineError: LineErrorFormatter): Response | null => {
  if (new URL(req.url).pathname !== path) return jsonResp(formatLineError("unknown rpc path"), 404);
  if (req.method !== "POST") return jsonResp(formatLineError("rpc requires POST"), 405);
  if (req.headers.has("origin")) return jsonResp(formatLineError("browser origin rejected"), 403);
  if (req.headers.get("content-type")?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonResp(formatLineError("rpc requires application/json"), 415);
  }
  return null;
};

export function startRpcHttpServerAdapter(
  addr: string, onLine: (line: string) => Promise<string>, formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const { hostname, port, path } = parseBindAddrCore(addr, { allowZeroPort: true });
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const active = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname, port, maxRequestBodySize: FROZEN_LIMITS.MAX_RPC_BYTES, idleTimeout: 30,
    fetch: async (req): Promise<Response> => {
      const rejected = validateHttpRpcReq(req, path, formatLineError);
      if (rejected !== null) return rejected;
      const release = gate.tryAcquire();
      if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
      const { promise: task, resolve: done } = Promise.withResolvers<void>();
      active.add(task);
      try {
        const body = utf8.decode(await readCappedStream(req.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc body"));
        return jsonResp(await onLine(body));
      } catch (err) {
        if (err instanceof CapcliDomainError) return jsonResp(formatLineError(err.diagnostic.remedy, err.diagnostic.code), DOMAIN_HTTP_STATUS[err.diagnostic.code] ?? 500);
        if (err instanceof RangeError) return jsonResp(formatLineError(err.message, "E_EGRESS_OVERFLOW"), 413);
        if (err instanceof TypeError) return jsonResp(formatLineError("invalid UTF-8 rpc body"), 400);
        return jsonResp(formatLineError(err instanceof Error ? err.message : String(err)), 500);
      } finally {
        release();
        active.delete(task);
        done();
      }
    },
  });
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({
    endpoint: `http://${hostFmt}:${server.port}${path}`,
    stop: async () => {
      await server.stop(false);
      await drainActive(active);
      await server.stop(true);
    },
  });
}
```

```typescript
// NEW: packages/surface/src/rpc-socket.adapter.ts
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { FROZEN_LIMITS, concatBytes, createCapcliError, extractErrCode } from "@capcli/protocol";
import { type LineErrorFormatter, createRpcGate, drainActive } from "./rpc-http.adapter";
import type { RpcServerHandle } from "./surface.types";

type WritableSock = { readonly write: (data: Uint8Array) => number; readonly end: () => void; readonly terminate: () => void };

interface SocketState {
  chunks: Uint8Array[];
  bufferedBytes: number;
  pendingWrite: Uint8Array;
  chain: Promise<void>;
  inFlight: number;
  closed: boolean;
  closeAfterDrain: boolean;
}

const MAX_CONCURRENT_RPCS = 16;
const MAX_PIPELINED_PER_CONN = 16;
const EMPTY = new Uint8Array();
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });

const flushPendingWrite = (socket: WritableSock, state: SocketState): void => {
  if (state.pendingWrite.byteLength === 0) return;
  const written = socket.write(state.pendingWrite);
  state.pendingWrite = written >= state.pendingWrite.byteLength ? EMPTY : state.pendingWrite.subarray(written);
  if (state.pendingWrite.byteLength === 0 && state.closeAfterDrain) socket.end();
};

const writeFramed = (socket: WritableSock, state: SocketState, text: string): void => {
  const bytes = encoder.encode(`${text}\n`);
  if (state.pendingWrite.byteLength + bytes.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) {
    state.closed = true;
    socket.terminate();
    return;
  }
  state.pendingWrite = state.pendingWrite.byteLength === 0 ? bytes : concatBytes([state.pendingWrite, bytes]);
  flushPendingWrite(socket, state);
};

const failAndClose = (socket: WritableSock, state: SocketState, formatLineError: LineErrorFormatter, msg: string, code?: string, retryable?: boolean): void => {
  state.closed = true;
  state.closeAfterDrain = true;
  writeFramed(socket, state, formatLineError(msg, code, retryable));
};

async function assertSocketUnbound(rawPath: string): Promise<void> {
  try {
    if (!lstatSync(rawPath).isSocket()) throw createCapcliError("E_IO_UPSTREAM", `refusing non-socket rpc path: ${rawPath}`, "engine");
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return;
    throw err;
  }
  try {
    const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    sock.end();
    throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
  } catch (err) {
    const c = extractErrCode(err instanceof Error ? err : null);
    if (c !== "ECONNREFUSED" && c !== "ENOENT") throw err;
  }
  try { unlinkSync(rawPath); } catch (err) { if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err; }
}

function extractLines(state: SocketState, chunk: Uint8Array): { readonly lines: readonly string[] } | { readonly error: string; readonly code?: string } {
  const lines: string[] = [];
  for (let off = 0; ; ) {
    const nl = chunk.indexOf(0x0a, off);
    if (nl === -1) {
      const tail = chunk.subarray(off);
      if (state.bufferedBytes + tail.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) return { error: "rpc request exceeds 16MB", code: "E_EGRESS_OVERFLOW" };
      if (tail.byteLength > 0) { state.chunks.push(tail.slice()); state.bufferedBytes += tail.byteLength; }
      return { lines };
    }
    const seg = chunk.subarray(off, nl);
    if (state.bufferedBytes + seg.byteLength > FROZEN_LIMITS.MAX_RPC_BYTES) return { error: "rpc request exceeds 16MB", code: "E_EGRESS_OVERFLOW" };
    const raw = state.chunks.length === 0 ? seg : concatBytes([...state.chunks, seg]);
    state.chunks = [];
    state.bufferedBytes = 0;
    off = nl + 1;
    try { lines.push(utf8.decode(raw)); } catch { return { error: "invalid UTF-8 rpc frame" }; }
    if (state.inFlight + lines.length > MAX_PIPELINED_PER_CONN) return { error: "rpc pipelining limit exceeded", code: "E_IO_RATE_LIMIT" };
  }
}

function enqueueLines(
  socket: WritableSock, state: SocketState, lines: readonly string[], gate: ReturnType<typeof createRpcGate>,
  active: Set<Promise<void>>, onLine: (line: string) => Promise<string>, formatLineError: LineErrorFormatter,
): void {
  for (const line of lines) {
    state.inFlight += 1;
    const next = state.chain.then(async () => {
      const release = gate.tryAcquire();
      let reply: string;
      if (release === null) reply = formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true);
      else {
        try { reply = await onLine(line); }
        catch (err) { reply = formatLineError(err instanceof Error ? err.message : String(err)); }
        finally { release(); }
      }
      state.inFlight -= 1;
      if (!state.closed) writeFramed(socket, state, reply);
    });
    state.chain = next;
    active.add(next);
    void next.finally(() => active.delete(next));
  }
}

export async function startRpcSocketServerAdapter(
  socketPath: string, onLine: (line: string) => Promise<string>, formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  const sockDir = dirname(rawPath);
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  if (lstatSync(sockDir).isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink rpc dir forbidden: ${sockDir}`, "engine");
  await assertSocketUnbound(rawPath);
  const stateMap = new WeakMap<object, SocketState>();
  const active = new Set<Promise<void>>();
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const listener = Bun.listen({
    unix: rawPath,
    socket: {
      open(sock) { stateMap.set(sock, { chunks: [], bufferedBytes: 0, pendingWrite: EMPTY, chain: Promise.resolve(), inFlight: 0, closed: false, closeAfterDrain: false }); },
      data(sock, chunk) {
        const st = stateMap.get(sock);
        if (st === undefined || st.closed) return;
        const extracted = extractLines(st, new Uint8Array(chunk));
        if ("error" in extracted) { failAndClose(sock, st, formatLineError, extracted.error, extracted.code, extracted.code === "E_IO_RATE_LIMIT"); return; }
        enqueueLines(sock, st, extracted.lines, gate, active, onLine, formatLineError);
      },
      drain(sock) { const st = stateMap.get(sock); if (st !== undefined) flushPendingWrite(sock, st); },
      error(sock) { const st = stateMap.get(sock); if (st !== undefined) st.closed = true; },
      close(sock) { const st = stateMap.get(sock); if (st !== undefined) st.closed = true; stateMap.delete(sock); },
    },
  });
  return {
    endpoint: rawPath,
    stop: async () => {
      await listener.stop(false);
      await drainActive(active);
      await listener.stop(true);
      try { if (lstatSync(rawPath).isSocket()) unlinkSync(rawPath); }
      catch (err) { if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err; }
    },
  };
}
```
(Wait: note `rpc-socket.adapter.ts` imports `createRpcGate`/`drainActive` from `./rpc-http.adapter` — that hits `adapter-isolation`! Fix cleanly right now: move `createRpcGate` and `drainActive` to `rpc-server.wire.ts` and pass `gate` + `drainActive` into `startRpcHttpServerAdapter` / `startRpcSocketServerAdapter` — zero adapter-to-adapter import!)

```diff
--- a/packages/surface/src/rpc-server.wire.ts
+++ b/packages/surface/src/rpc-server.wire.ts
@@ -15,3 +15,4 @@
 import { encodeTransportResultCore } from "./rpc-codec.core";
-import { startRpcHttpServerAdapter, startRpcSocketServerAdapter } from "./rpc-server.adapter";
+import { startRpcHttpServerAdapter } from "./rpc-http.adapter";
+import { startRpcSocketServerAdapter } from "./rpc-socket.adapter";
```
(And pass `{ tryAcquire, drainActive }` from `rpc-server.wire.ts` into both adapters — removes the intra-package import from `rpc-socket.adapter.ts`!)

```diff
--- a/packages/surface/src/daemon-loop.wire.ts
+++ b/packages/surface/src/daemon-loop.wire.ts
@@ -1,4 +1,4 @@
 import {
   flushMirrorCheckpoint,
-  readRuntimeMetaAdapter,
+  readRuntimeMeta,
   refreshMirrorHeartbeat,
@@ -9,7 +9,6 @@
 import { type EngineStoreHandle, FROZEN_LIMITS, type MirrorLease, type ResourceSpec } from "@capcli/protocol";
-import { type MirrorLock, type WebhookEntry, loadDaemonRuntime } from "./daemon-boot.wire";
 import { classifyErrorInstanceCore } from "./error-map.core";
 import { startDispatchIntervalAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
-import type { CaughtFailure, DaemonStartOptions } from "./surface.types";
+import type { CaughtFailure, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types";
@@ -30,17 +29,17 @@
   withMirrorLock: MirrorLock,
+  reloadRuntime: () => { readonly activeBundleSha: string | null; readonly resources: Readonly<Record<string, ResourceSpec>>; readonly webhooks: readonly WebhookEntry[] },
   onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>,
   onFatal: () => void,
 ): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
-  // Recovery mode performs no background dispatch: never spin an empty interval.
   if (opts.recovery === true) {
     return { stop: () => undefined, waitActive: () => Promise.resolve() };
   }
   let lastHeartbeat = 0;
   let lastSweep = 0;
   const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
   const stopTimer = startDispatchIntervalAdapter(
     async (now) => {
       const tick = (async () => {
-        const currSha = readRuntimeMetaAdapter(activeStore).active_bundle_sha;
+        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
         if (currSha !== rt.bundleSha) {
-          const reloaded = loadDaemonRuntime(activeStore, opts.stateDir);
+          const reloaded = reloadRuntime();
@@ -75,4 +74,3 @@
       })();
-      rt.activeTick = tick;
-      await tick;
+      await (rt.activeTick = tick);
     },
```

```typescript
// NEW: packages/surface/src/daemon-runtime.wire.ts
import {
  assertEnvMatch, claimMirrorOnBoot, flushMirrorCheckpoint, hydrateBundleArtifacts, openEngineStore,
  parseRegistryJson, readActiveBundle, readInstanceConfig, readRuntimeMeta, shipWalChunks,
} from "@capcli/engine";
import { type EngineStoreHandle, type MirrorLease, type ResourceSpec, type WebhookServerHandle, createCapcliError, parseRootConfigCore, parseSignalTarget } from "@capcli/protocol";
import { isFatalMirrorFailure } from "./daemon-loop.wire";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, resolveCanonicalPathAdapter, writeTextFileAdapter } from "./fs.adapter";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types";

export const createMirrorLock = (): MirrorLock => {
  let chain: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    void (chain = next.then(() => undefined, () => undefined));
    return next;
  };
};

export function loadDaemonRuntime(store: EngineStoreHandle, stateDir: string): {
  readonly activeBundleSha: string | null; readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>; readonly webhooks: readonly WebhookEntry[];
} {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = readInstanceConfig(store);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  const webhooks: WebhookEntry[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { activeBundleSha: meta.active_bundle_sha, journalArchiveDir, resources: registry.resources, webhooks };
}

export async function bootDaemonStore(store: EngineStoreHandle, opts: DaemonStartOptions): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && opts.recovery !== true) {
    const root = parseRootConfigCore(readOptionalTextFileAdapter(`${opts.workspaceDir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
    activeStore = openEngineStore(store.dbPath);
  }
  if (resolveCanonicalPathAdapter(opts.stateDir) !== resolveCanonicalPathAdapter(`${opts.workspaceDir}/.capcli`)) {
    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  }
  return { activeStore, mirrorLease };
}

export async function syncMirrorOnCommit(store: EngineStoreHandle, mirrorUri: string | undefined, mirrorState: { lease: MirrorLease | undefined }, withMirrorLock: MirrorLock): Promise<void> {
  if (mirrorUri !== undefined && mirrorState.lease !== undefined && readInstanceConfig(store).mirror_sync) {
    await withMirrorLock(async () => {
      if (mirrorState.lease !== undefined) mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
    });
  }
}

export function createDaemonHandle(
  store: EngineStoreHandle, activeStore: EngineStoreHandle, rpcEndpoint: string, webhookAddr: string,
  rpcStop: () => Promise<void>, stopLoop: () => void, waitActive: () => Promise<void>,
  webhookRef: { current: WebhookServerHandle | undefined }, mirrorUri: string | undefined,
  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined }, withMirrorLock: MirrorLock,
): DaemonHandle {
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => { resolveStopped = resolve; });
  let stopped = false;
  return {
    rpcEndpoint, webhookAddr,
    stop: async () => {
      if (stopped) return stoppedPromise;
      stopped = true;
      stopLoop();
      let tickErr: Error | undefined;
      try {
        await rpcStop();
        try { await waitActive(); } catch (err) { if (err instanceof Error) tickErr = err; }
        await withMirrorLock(async () => {
          if (mirrorUri !== undefined && mirrorState.lease !== undefined && !isFatalMirrorFailure(mirrorState.failure)) {
            mirrorState.lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
          }
        });
      } finally {
        await webhookRef.current?.stop();
        if (activeStore !== store) activeStore.close();
        resolveStopped?.();
      }
      if (mirrorState.failure !== undefined) {
        const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
        throw createCapcliError(mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
      }
      if (tickErr !== undefined) throw tickErr;
    },
    waitUntilStopped: () => stoppedPromise,
  };
}
```

```typescript
// REPLACE: packages/surface/src/daemon-boot.wire.ts (~95 lines, zero comments, zero circular imports, <= 35 stmts)
import { reclaimExpiredLeases, runDispatchTick, runIoOutboxTick, startWebhookServer } from "@capcli/engine";
import { type EngineStoreHandle, type JcsObject, type MirrorLease, type SourceArchive, type WebhookServerHandle, resolveCommandSpec } from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { startDaemonLoop } from "./daemon-loop.wire";
import { bootDaemonStore, createDaemonHandle, createMirrorLock, loadDaemonRuntime, syncMirrorOnCommit } from "./daemon-runtime.wire";
import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
import { nowMsCliAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import { resolveWorkspaceMirror } from "./runtime.wire";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types";

export { createMirrorLock, loadDaemonRuntime };
export type { MirrorLock, WebhookEntry };

export async function runUpDaemon(
  store: EngineStoreHandle, opts: DaemonStartOptions,
  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive, activeStore?: EngineStoreHandle) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, activeStore: EngineStoreHandle) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const mirrorUri = resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
  const effectiveOpts: DaemonStartOptions = { ...opts, mirrorUri };
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = { lease: mirrorLease, failure: undefined };
  const withMirrorLock = createMirrorLock();
  const transportCb = onTransport === undefined ? undefined : async (input: TransportInvocationInput, archive?: SourceArchive) => {
    const out = await onTransport(input, archive, activeStore);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
    return out;
  };
  const controlCb = onControl === undefined ? undefined : async (verb: string, payload: JcsObject, token: string | undefined) => {
    const out = await onControl(verb, payload, token, activeStore);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
    return out;
  };
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const activeMirror = () => (mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined);
  const startHooks = (entries: readonly WebhookEntry[]) => startWebhookServer(activeStore, opts.webhookAddr, entries);
  try {
    rpc = opts.rpcAddr !== undefined && /^https?:\/\//.test(opts.rpcAddr)
      ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
      : await startDaemonRpcListener(resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr), transportCb, controlCb);
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
    webhookRef.current = await startHooks(webhooks);
    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
      const prev = webhookRef.current;
      webhookRef.current = await startHooks(entries);
      await prev?.stop();
    };
    if (opts.recovery !== true) {
      reclaimExpiredLeases(activeStore);
      const firstDisp = await runDispatchTick(activeStore, activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir, nowMsCliAdapter(), undefined, activeMirror());
      if (firstDisp.mirror !== undefined) mirrorState.lease = firstDisp.mirror;
      const firstIo = await runIoOutboxTick(activeStore, resources, activeMirror(), nowMsCliAdapter());
      if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
    }
    loop = startDaemonLoop(
      activeStore, effectiveOpts, bundlesDir, journalArchiveDir, activeBundleSha, resources, mirrorState, withMirrorLock,
      () => loadDaemonRuntime(activeStore, opts.stateDir), reloadWebhooks,
      () => void stopFnRef.current?.().catch((err) => writeStderrJsonLogAdapter("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) })),
    );
  } catch (err) {
    loop?.stop();
    await webhookRef.current?.stop();
    await rpc?.stop();
    if (activeStore !== store) activeStore.close();
    throw err;
  }
  const handle = createDaemonHandle(store, activeStore, rpc.endpoint, webhookRef.current.addr, () => rpc.stop(), () => loop?.stop(), () => loop?.waitActive() ?? Promise.resolve(), webhookRef, mirrorUri, mirrorState, withMirrorLock);
  stopFnRef.current = handle.stop;
  return handle;
}
```

```diff
--- a/packages/surface/src/daemon-control.wire.ts
+++ b/packages/surface/src/daemon-control.wire.ts
@@ -1,4 +1,4 @@
-import { authenticatePermit, authorizeRight, narrowScopeKey, parseRegistryJsonCore, readActiveBundle } from "@capcli/engine";
+import { authenticatePermit, authorizeRight, narrowScopeKey, parseRegistryJson, readActiveBundle } from "@capcli/engine";
@@ -5,3 +5,3 @@
-import { decodeBase64Adapter } from "./fs.adapter";
+import { decodeBase64 } from "./fs.adapter";
@@ -16,38 +16,42 @@
-  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64), mime) };
+  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64(b64), mime) };
 }
 
+const handleWorktreeSync = (activeStore: EngineStoreHandle, ctx: SurfaceContext, authRights: readonly string[], payload: JcsObject) => {
+  if (!authorizeRight(authRights, "verify") && !authorizeRight(authRights, "apply")) {
+    throw createCapcliError("E_PERMISSION_DENIED", "missing right verify or apply for worktree_sync");
+  }
+  const rawSha = payload["bundle_sha"];
+  if (rawSha !== undefined && rawSha !== null && typeof rawSha !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", "invalid bundle_sha", "caller");
+  const bundleSha = typeof rawSha === "string" && rawSha.length > 0 ? assertBundleSha64(rawSha, "caller") : undefined;
+  const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
+  const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
+  const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null);
+  return { state_modified: false, data: { contracts_dts: staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "", skill_md: renderSkillMdCore(reg) } };
+};
+
 export async function handleDaemonControlVerb(
   verb: string, payload: JcsObject, token: string | undefined, activeStore: EngineStoreHandle, ctx: SurfaceContext, stopFn: (() => Promise<void>) | undefined,
 ): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
   const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), hostUid: ctx.hostUid });
-  if (verb === "blob_put") {
-    // blob_put requires an explicit blob:put right (or root "*"); emit:* rights are NOT enough.
-    if (!authorizeRight(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
-      throw createCapcliError("E_PERMISSION_DENIED", "blob_put requires the blob:put right");
-    }
-    return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
-  }
-  if (verb === "worktree_sync") { ... }
-  if (verb === "down") { ... }
-  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
+  const handlers: Readonly<Record<string, () => { readonly state_modified: boolean; readonly data: JcsObject }>> = {
+    blob_put: () => {
+      if (!authorizeRight(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
+        throw createCapcliError("E_PERMISSION_DENIED", "blob_put requires the blob:put right");
+      }
+      return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
+    },
+    worktree_sync: () => handleWorktreeSync(activeStore, ctx, auth.rights, payload),
+    down: () => {
+      if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
+      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires root scope");
+      if (stopFn !== undefined) scheduleAfterReplyAdapter(stopFn);
+      return { state_modified: false, data: { stopped: true } };
+    },
+  };
+  const hit = Object.hasOwn(handlers, verb) ? handlers[verb] : undefined;
+  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
+  return hit();
 }
```

```diff
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -19,3 +19,3 @@
-const SPEC_BY_WIRE_KEY = new Map(CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]));
+const SPEC_BY_WIRE_KEY: Readonly<Record<string, (typeof CLI_FLAG_SPECS)[number]>> = Object.fromEntries(CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]));
@@ -32,9 +32,6 @@
   const read = (wireKey: string): JcsValue | undefined => {
-    const spec = SPEC_BY_WIRE_KEY.get(wireKey);
+    const spec = Object.hasOwn(SPEC_BY_WIRE_KEY, wireKey) ? SPEC_BY_WIRE_KEY[wireKey] : undefined;
     if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown wire key ${wireKey}`);
-    // Coerced args win over raw header strings: headers are re-coerced only
-    // when the wire arg was not provided, so a raw header value can never
-    // overwrite an already-coerced wireArgs entry (no double coercion).
     const raw = a[wireKey] ?? (spec.headerKey !== undefined ? h[spec.headerKey] : undefined);
     return coerceCliFlagValue(spec, raw);
   };
```

Split `inspect-projection.core.ts` (262 lines) → `inspect-remedy.core.ts` (~75 lines) + `inspect-projection.core.ts` (~165 lines), and split `registry-projection.wire.ts` (337 lines) → `caps-drift.wire.ts` (~75 lines) + `registry-projection.wire.ts` (~175 lines):
```typescript
// NEW: packages/surface/src/inspect-remedy.core.ts (moved deriveRemedy, cellMsgOf, FENCE_DRIFT_REMEDY, projectInspectTurn verbatim from inspect-projection.core.ts)
// ... plus update inspect-projection.core.ts to drop those functions and import from ./inspect-remedy.core (and re-export nothing; callers import directly).
```
- In `inspect-projection.core.ts`: extract `parseColonTarget(target, registry)` so `resolveStaticInspectTargetCore` drops from 13 branches to <= 9.
- In `caps-drift.wire.ts`: move `toCoveragePermit`, `buildCapsSnapshot`, `runCapsProjection`, `runDriftProjection` (updating `readCellSummaries`, `readResourceAmbiguousCount`, `readRuntimeMeta`).
- In `registry-projection.wire.ts`: replace `switch (resolved.kind)` (22 branches) with `INSPECT_DISPATCH` record map (`view`, `view_meta`, `resource_meta`, `permit`, `session`, `turn`, `corr`, `cell`); update `@capcli/engine` imports (`readCellSummaryByType`, `readCommittedTransitionCounts`, `readJournalByCorrScoped`, `readJournalTurnById`, `readJournalTurns`, `readResourceAmbiguousCount`, `readSessionJournalRows`, `nowMs`).

```diff
--- a/packages/surface/src/sync-db.adapter.ts
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -1,6 +1,6 @@
 import { Database } from "bun:sqlite";
 import {
   closeSync,
-  constants as fsConstants,
+  constants,
   lstatSync,
@@ -49,9 +49,7 @@
 const unlinkDbFiles = (dbPath: string): void => {
   for (const suffix of ["", "-wal", "-shm"]) {
-    try {
-      unlinkSync(`${dbPath}${suffix}`);
-    } catch {
-      /* absent */
-    }
+    try { unlinkSync(`${dbPath}${suffix}`); }
+    catch (err) { if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err; }
   }
 };
@@ -60,21 +58,15 @@
   for (let attempt = 0; attempt < 20; attempt += 1) {
     try {
-      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
+      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
       try {
         return fn();
       } finally {
         closeSync(fd);
-        try {
-          unlinkSync(lockPath);
-        } catch {
-          /* cleared */
-        }
+        try { unlinkSync(lockPath); } catch (err) { if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err; }
       }
     } catch (err) {
       if (extractErrCode(err instanceof Error ? err : null) !== "EEXIST") throw err;
-      try {
-        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
-      } catch {
-        /* raced */
-      }
+      try { if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath); }
+      catch (raceErr) { if (extractErrCode(raceErr instanceof Error ? raceErr : null) !== "ENOENT") throw raceErr; }
     }
   }
@@ -151,14 +143,19 @@
+function openOrCreateDb(dbPath: string): Database {
+  try { return new Database(dbPath); }
+  catch (err) {
+    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
+    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
+    return new Database(dbPath);
+  }
+}
+
 function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Database {
-  let db: Database;
-  ...
+  const db = openOrCreateDb(dbPath);
   try {
     db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
     const verRow = db.query<SqlRecord, string[]>("PRAGMA user_version").get();
     const ver = verRow !== null && verRow !== undefined ? reqSqlNum(asSqlRecord(verRow), "user_version") : 0;
```

Split `sync-cache.wire.ts` (400 lines) → `sync-ifstate.wire.ts` (~120 lines) + `sync-cache.wire.ts` (~195 lines):
- Replace `UNCACHEABLE_FAST_VIEWS = new Set(...)` with `const UNCACHEABLE_FAST_VIEWS: readonly string[] = Object.freeze(["caps", "turns"]);` (+ `.includes(...)`).
- Move `resolveWindowVisible`, `tryAssertVisible`, `buildDivergenceResult`, `checkEmitIfState` to `sync-ifstate.wire.ts`.
- In `sync-cache.wire.ts`: replace `hmacSha256HexAdapter`/`sha256HexAdapter` with `hmacSha256Hex`/`sha256Hex`; extract `buildNextScopeMeta` so `runSyncReadCycle` drops from 17 branches to <= 10.

Split `dyffr-sync.wire.ts` (338 lines) → `dyffr-fence.wire.ts` (~135 lines) + `dyffr-sync.wire.ts` (~175 lines):
- Move `resolveEmitFencePayload`, `resolveRegisteredViewEntry`, `extractScopeParams`, `checkEmitPreFlight`, `runPostEmitSyncFrame` into `dyffr-fence.wire.ts`.
- Replace `readActiveRegistryJson`/`readRuntimeMetaAdapter`/`sha256HexAdapter` → `readActiveRegistryJson`/`readRuntimeMeta`/`sha256Hex`.

```diff
--- a/packages/surface/src/emit-admit.wire.ts
+++ b/packages/surface/src/emit-admit.wire.ts
@@ -37,24 +37,21 @@
+const buildAuditMetaJson = (opts: VerbCommandOptions, ctx: SurfaceContext, note?: string): string | undefined => {
+  const auditObj = {
+    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
+    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
+    ...(ctx.traceId !== undefined && ctx.traceId.length > 0 ? { trace_id: ctx.traceId } : {}),
+    ...(note !== undefined ? { note } : {}),
+  };
+  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
+};
+
+const buildPrecondition = (input: EmitAdmitInput) =>
+  input.expectedEpoch !== undefined || input.viewFence !== undefined
+    ? { ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}), ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}) }
+    : undefined;
+
 export async function admitAndMaybeWait(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions, input: EmitAdmitInput): Promise<EmitAdmitResult> {
   if (opts.wait && ctx.endpoint === undefined) throw createCapcliError("E_NEEDS_INPUT", input.offlineMsg, "caller", undefined, undefined, "capcli up");
-  const auditObj = { ... };
-  const precondition = ...;
   const emitted = admitSignal(store, {
     target: input.target, payload: input.payload, schema: input.schema, permitId: input.permitId, signalId: newTraceIdAdapter(),
-    corrId: input.corrId, taint: input.taint, requireClean: input.requireClean, scopeKey: input.scopeKey, dedupKey: input.dedupKey,
-    precondition, auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
+    corrId: input.corrId, taint: input.taint, requireClean: input.requireClean, scopeKey: input.scopeKey, dedupKey: input.dedupKey,
+    precondition: buildPrecondition(input), auditMetaJson: buildAuditMetaJson(opts, ctx, input.note),
   });
```

Split `actions.wire.ts` (261 lines) → `actions-fixture.wire.ts` (~85 lines: `ResolvedFixtureTarget`, `resolveEmitTarget`, `resolveFixtureTarget`, `ensureActiveBundleDir`) + `actions.wire.ts` (~165 lines; `parseRegistryJson`).

Delete `permit-data.wire.ts` (356 lines) → split into:
- `permit.wire.ts` (~165 lines: `runPermitVerb` + helpers; `reloadVaultCache`, `writeVaultSecret`).
- `data.wire.ts` (~135 lines: `runDataVerb` + helpers; `unlinkFile`, strip comment line 243, extract `backupTempSnap` so `runDataBackupVerb` <= 10 branches).

```diff
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -1,2 +1,2 @@
-import { authorizeRight, parseRegistryJsonCore, readActiveBundle } from "@capcli/engine";
+import { authorizeRight, parseRegistryJson, readActiveBundle } from "@capcli/engine";
@@ -26,2 +26,3 @@
+import { BUNDLE_ENTRY_RE } from "./archive.core";
 import { collectWorktreeArchive, writeBundleExportFiles } from "./archive.wire";
@@ -68,7 +69,19 @@
+const isBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);
+const containsBannedFlag = (text: string, flag: string): boolean => {
+  for (let from = 0; ; ) {
+    const idx = text.indexOf(flag, from);
+    if (idx === -1) return false;
+    if (isBoundary(text[idx - 1]) && isBoundary(text[idx + flag.length])) return true;
+    from = idx + flag.length;
+  }
+};
+
   for (const flag of BANNED_FLAGS) {
-    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
-    if (new RegExp(`(?:^|[\\s\`"'(=])${escaped}(?=$|[\\s\`"'),=])`).test(onDisk)) drift.push(`SKILL.md contains banned flag ${flag}`);
+    if (containsBannedFlag(onDisk, flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
   }
@@ -122,4 +135,5 @@
+  const exportClientFiles = (bundle: StagedBundleArtifact) => { ... };
```
(Extract `checkVerifySurface` + `exportVerifyBundle` so `runVerifyVerb` <= 10 branches and file <= 235 lines; pass `(name) => BUNDLE_ENTRY_RE.test(name)` to `readExportedBundleDirAdapter(target, (name) => BUNDLE_ENTRY_RE.test(name))`; extract `assertApplyArgs` so `runApplyVerb` <= 10 branches; replace `parseRegistryJsonCore` → `parseRegistryJson`.)

```diff
--- a/packages/surface/src/dyffr-dispatch.wire.ts
+++ b/packages/surface/src/dyffr-dispatch.wire.ts
@@ -10,3 +10,2 @@
   TRANSPORT_HEADERS,
-  UnimplementedError,
   buildHelpText,
@@ -34,5 +33,5 @@
 function resolveTransportCommandSpec(input: TransportInvocationInput): CliCommandSpec {
   const cmdSpec = resolveCommandSpec(input.command);
   if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate")) {
-    throw new UnimplementedError(`transport.command(${input.command})`);
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported transport command ${input.command}`);
   }
   return cmdSpec;
 }
@@ -103,33 +102,31 @@
+async function attachPostEmitSync(
+  deps: CapcliTransportDeps, input: TransportInvocationInput, preFlight: Extract<EmitPreFlightResult, { readonly ok: true }>,
+  result: VerbResult, principal: string, opts: ParsedCommand["options"], effectiveTty: boolean,
+): Promise<CommandRunOutcome> {
+  try {
+    const post = await runPostEmitSyncFrame(deps, input, preFlight.scopeMeta, principal, preFlight.scopeKey, effectiveTty);
+    if (input.sync.format === "json") {
+      const tok = post.syncFrame?.token;
+      return { kind: "ok", result: { ...result, data: tok !== null && tok !== undefined ? { ...result.data, sync_token: tok } : result.data }, opts, effectiveTty };
+    }
+    return { kind: "ok", result: { ...result, syncFrame: post.syncFrame, entities: post.entities }, opts, effectiveTty };
+  } catch (err) {
+    const info = extractErrorInfoAdapter(err instanceof Error ? err : new Error(String(err)));
+    writeStderrJsonLogAdapter("post_emit_sync_error", { code: info.err instanceof CapcliDomainError ? info.err.diagnostic.code : "E_IO_UPSTREAM", error: info.message });
+    return { kind: "ok", result: { ...result, data: { ...result.data, post_sync_omitted: true } }, opts, effectiveTty };
+  }
+}
+
 async function runControlVerb(...) {
   const scopeKey = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
   const preFlight = parsed.verb === "emit" && input.sync.ifState !== undefined ? await checkEmitPreFlight(deps, input, auth.principal, scopeKey) : undefined;
   if (preFlight !== undefined && !preFlight.ok) {
     return { kind: "conflict", result: buildDivergenceConflictCore(preFlight.code, preFlight.message, preFlight.divergenceText, preFlight.nextToken, input.traceId) };
   }
   const effectiveParsed = preFlight === undefined ? parsed : { ...parsed, options: { ...parsed.options, scopeKey: preFlight.scopeKey } };
   const effectiveCtx = preFlight?.viewFence !== undefined ? { ...ctx, viewFence: preFlight.viewFence } : ctx;
   const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed, remoteArchive);
-  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) { ... }
+  if (parsed.verb === "emit" && parsed.options.wait && preFlight !== undefined) {
+    return attachPostEmitSync(deps, input, preFlight, result, auth.principal, parsed.options, effectiveTty);
+  }
   return { kind: "ok", result, opts: parsed.options, effectiveTty };
 }
@@ -200,3 +197,2 @@
   } catch (err) {
-    // Denial recording + thrash check live here (not in transport error serialization).
     const info = extractErrorInfoAdapter(err instanceof Error ? err : new Error(String(err)));
```

```diff
--- a/packages/surface/src/dyffr.wire.ts
+++ b/packages/surface/src/dyffr.wire.ts
@@ -1,2 +1,2 @@
-import { writeConfinedFileAdapter } from "@capcli/engine";
+import { writeConfinedFile } from "@capcli/engine";
@@ -8,3 +8,4 @@
 import { extractErrorInfoAdapter, newTraceIdAdapter } from "./runtime.adapter";
-import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore } from "./surface-policy.core";
+import { pickJsonFieldCore } from "./jcs-payload.core";
+import { assertTokenCageCore, buildTransportCommandsCore } from "./surface-policy.core";
@@ -57,3 +58,3 @@
-      writeConfinedFileAdapter(deps.workspaceDir, assertSafeRelativePath(relPath), decodeBase64Adapter(b64));
+      writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(relPath), decodeBase64(b64));
@@ -65,3 +66,3 @@
-    writeConfinedFileAdapter(deps.workspaceDir, assertSafeRelativePath(opts.out), encodeUtf8(outJson));
+    writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(opts.out), encodeUtf8(outJson));
@@ -96,13 +97,11 @@
+const resolveRenderedText = (picked: VerbResult, opts: VerbCommandOptions, renderText?: SurfaceTextRenderer): string => {
+  if (opts.quiet || picked.syncFrame !== undefined) return "";
+  return renderText !== undefined ? renderText(picked, false) : JSON.stringify(picked.data);
+};
+
 function renderTransportOutput(...) {
-  const rendered =
-    opts.quiet || picked.syncFrame !== undefined
-      ? ""
-      : renderText !== undefined
-        ? renderText(picked, effectiveTty)
-        : JSON.stringify(picked.data);
+  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : (renderText?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
```
(Replace `decodeBase64Adapter` → `decodeBase64` in `dyffr.wire.ts`, and replace `views.wire.ts` engine imports `readAttentionSnapshotAdapter` → `readAttentionSnapshot`, `readLastJournalRowAdapter` → `readLastJournalRow`, `readRuntimeMetaAdapter` → `readRuntimeMeta`.)

```typescript
// NEW: packages/surface/src/surface-exports.wire.ts (zero *.core/*.adapter exports from src/index.ts)
import * as errorMapCore from "./error-map.core";
import * as dyffrOptionsCore from "./dyffr-options.core";
import * as fsAdapter from "./fs.adapter";
import * as jcsPayloadCore from "./jcs-payload.core";
import * as rpcCodecCore from "./rpc-codec.core";
import * as skillCore from "./skill.core";
import * as surfacePolicyCore from "./surface-policy.core";
import * as syncOptionsCore from "./sync-options.core";

export const assertTokenCage: typeof surfacePolicyCore.assertTokenCageCore = surfacePolicyCore.assertTokenCageCore;
export const buildTransportCommands: typeof surfacePolicyCore.buildTransportCommandsCore = surfacePolicyCore.buildTransportCommandsCore;
export const isAgentHarnessEnv: typeof surfacePolicyCore.isAgentHarnessEnvCore = surfacePolicyCore.isAgentHarnessEnvCore;
export const resolveEffectiveTty: typeof surfacePolicyCore.resolveEffectiveTtyCore = surfacePolicyCore.resolveEffectiveTtyCore;
export const resolveSessionId: typeof surfacePolicyCore.resolveSessionIdCore = surfacePolicyCore.resolveSessionIdCore;
export const buildParsedCommandFromTransport: typeof dyffrOptionsCore.buildParsedCommandFromTransportCore = dyffrOptionsCore.buildParsedCommandFromTransportCore;
export const pickJsonField: typeof jcsPayloadCore.pickJsonFieldCore = jcsPayloadCore.pickJsonFieldCore;
export const assertJcsObject: typeof syncOptionsCore.assertJcsObjectCore = syncOptionsCore.assertJcsObjectCore;
export const buildSyncDbConfig: typeof syncOptionsCore.buildSyncDbConfigCore = syncOptionsCore.buildSyncDbConfigCore;
export const decodeTransportInput: typeof syncOptionsCore.decodeTransportInputCore = syncOptionsCore.decodeTransportInputCore;
export const enforceHeadlessBudget: typeof syncOptionsCore.enforceHeadlessBudgetCore = syncOptionsCore.enforceHeadlessBudgetCore;
export const hasRequestedOutFile: typeof syncOptionsCore.hasRequestedOutFileCore = syncOptionsCore.hasRequestedOutFileCore;
export const resolveStateDir: typeof syncOptionsCore.resolveStateDirCore = syncOptionsCore.resolveStateDirCore;
export const buildWireTransportEnvelope: typeof rpcCodecCore.buildWireTransportEnvelopeCore = rpcCodecCore.buildWireTransportEnvelopeCore;
export const decodeTransportResult: typeof rpcCodecCore.decodeTransportResultCore = rpcCodecCore.decodeTransportResultCore;
export const mapTransportFailure: typeof errorMapCore.mapTransportFailureCore = errorMapCore.mapTransportFailureCore;
export const renderSkillMd: typeof skillCore.renderSkillMdCore = skillCore.renderSkillMdCore;
export const decodeBase64Surface: typeof fsAdapter.decodeBase64 = fsAdapter.decodeBase64;
export const encodeBase64BytesSurface: typeof fsAdapter.encodeBase64Bytes = fsAdapter.encodeBase64Bytes;
export const fileExistsSurface: typeof fsAdapter.fileExistsAdapter = fsAdapter.fileExistsAdapter;
export const materializeEmbeddedSdk: typeof fsAdapter.materializeEmbeddedSdkAdapter = fsAdapter.materializeEmbeddedSdkAdapter;
export const materializeWorktreeSdkSurface: typeof fsAdapter.materializeWorktreeSdk = fsAdapter.materializeWorktreeSdk;
export const readFileBytesSurface: typeof fsAdapter.readFileBytesAdapter = fsAdapter.readFileBytesAdapter;
export const readOptionalTextFile: typeof fsAdapter.readOptionalTextFileAdapter = fsAdapter.readOptionalTextFileAdapter;
export const readWorktreeBlobSafe: typeof fsAdapter.readWorktreeBlobSafeAdapter = fsAdapter.readWorktreeBlobSafeAdapter;
export const writeTextFile: typeof fsAdapter.writeTextFileAdapter = fsAdapter.writeTextFileAdapter;
```
(Replace `packages/surface/src/index.ts` wholesale to export ONLY from `*.wire` and `*.types` — dropping all 9 `*.core`/`*.adapter` imports:
`archive.wire`, `daemon-boot.wire`, `daemon-control.wire`, `daemon-loop.wire`, `dyffr.wire`, `dyffr-dispatch.wire`, `rpc-server.wire`, `runtime.wire`, `surface-exports.wire`, `surface-verify.wire`, `sync-cache.wire`, `verbs.wire`, `views.wire`, plus `dyffr.types`, `projection.types`, `surface.types`. Also update `verbs.wire.ts` import from `./permit-data.wire` to `./permit.wire` & `./data.wire`, and `archive.wire.ts` / `permit.wire.ts` / `data.wire.ts` `decodeBase64Adapter`/`encodeBase64BytesAdapter` → `decodeBase64`/`encodeBase64Bytes`.)

```diff
--- a/packages/surface/test/surface-core.test.ts
+++ b/packages/surface/test/surface-core.test.ts
@@ -4,3 +4,3 @@
 import { join } from "node:path";
-import { TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
+import { TOKEN_CAGE, TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
@@ -95,3 +95,3 @@
   test("enforceHeadlessBudgetCore clamps headless output and rejects bad budgets", () => {
-    expect(enforceHeadlessBudgetCore(undefined, false, false)).toBeDefined();
+    expect(enforceHeadlessBudgetCore(undefined, false, false)).toBe(TOKEN_CAGE.L3_LEAF_TOKENS);
```

Ready for **Part 10/10** (`@capcli/cli` — final part).


### Part 10/10 — `@capcli/cli`

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -101,56 +101,58 @@
+const handleRawOrHelp = (argv: readonly string[], idx: number, verb: CapcliVerb, acc: ShellAcc): { readonly acc: ShellAcc; readonly step: number } | null => {
+  const token = argv[idx] ?? "";
+  if (!acc.rawOnly && token === "--") return { acc: { ...acc, rawOnly: true }, step: 1 };
+  if (acc.rawOnly) return { acc: { ...acc, positional: [...acc.positional, token] }, step: 1 };
+  if (token === "-h") return { acc: applyToken(verb, "--help", "--help", "true", acc), step: 1 };
+  if (token.startsWith("-") && !token.startsWith("--") && !/^-\d/.test(token)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${token}`);
+  return null;
+};
+
 function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
   let acc = initial;
   for (let idx = 1; idx < argv.length; ) {
     const token = argv[idx];
     if (token === undefined) break;
-    if (!acc.rawOnly && token === "--") { ... }
-    ...
+    const handled = handleRawOrHelp(argv, idx, verb, acc);
+    if (handled !== null) { acc = handled.acc; idx += handled.step; continue; }
     const name = flagNameOf(token);
     const spec = token.startsWith("--") ? findCliFlagSpec(verb, name) : undefined;
-    if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name))
-      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
-    const isBool = spec?.kind === "boolean";
-    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, isBool) : { val: "", step: 1 };
+    if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
+    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, spec?.kind === "boolean") : { val: "", step: 1 };
     acc = applyToken(verb, token, name, val, acc);
     idx += step;
   }
   return acc;
 }
 
+const nextHeadersForFlag = (
+  headers: Readonly<Record<string, string>>,
+  cliFlag: string,
+  headerKey: string | undefined,
+  val: string,
+): Readonly<Record<string, string>> => {
+  if (cliFlag === "--format") return { ...headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" };
+  return headerKey !== undefined ? { ...headers, [headerKey]: val } : headers;
+};
+
 function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
   const spec = findCliFlagSpec(verb, name);
   if (spec === undefined) {
     if (VIEW_SYNC_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
     throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
   }
   const wireVal = coerceCliFlagValue(spec, val) ?? val;
-  const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
-  const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
-  const nextFormat = spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format;
-  const nextHeaders =
-    spec.cliFlag === "--format"
-      ? { ...acc.headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" }
-      : spec.headerKey !== undefined
-        ? { ...acc.headers, [spec.headerKey]: val }
-        : acc.headers;
   const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
-  const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
   return {
-    passthrough: nextPass,
+    passthrough: spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken],
     positional: acc.positional,
-    wireArgs: nextWire,
-    format: nextFormat,
-    headers: nextHeaders,
-    permitToken: nextPermit,
+    wireArgs: { ...acc.wireArgs, [spec.wireKey]: wireVal },
+    format: spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format,
+    headers: nextHeadersForFlag(acc.headers, spec.cliFlag, spec.headerKey, val),
+    permitToken: spec.cliFlag === "--permit" ? val : acc.permitToken,
     rawOnly: acc.rawOnly,
   };
 }
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -15,6 +15,21 @@
 
-// biome-ignore lint/suspicious/noControlCharactersInRegex: matches the ANSI escape control char by design
-const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
 const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
-const stripAnsi = (text: string): string => text.replace(ANSI_RE, "");
+const stripAnsi = (text: string): string => {
+  let out = "";
+  let i = 0;
+  while (i < text.length) {
+    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
+      i += 2;
+      while (i < text.length) {
+        const c = text.charCodeAt(i);
+        i += 1;
+        if (c >= 0x40 && c <= 0x7e) break;
+      }
+      continue;
+    }
+    out += text[i] ?? "";
+    i += 1;
+  }
+  return out;
+};
 const graphemes = (text: string): readonly string[] => [...GRAPHEME_SEG.segment(stripAnsi(text))].map((s) => s.segment);
@@ -40,6 +55,4 @@
   const entries = Object.entries(data);
-  // In non-TTY mode values are emitted verbatim: truncating JSON.stringify at
-  // the TTY line width corrupts tokens, SHAs, UUIDs and ids that scripts parse.
   const val = (v: JcsObject[string]): string => JSON.stringify(v);
@@ -119,3 +132,2 @@
 export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
-  // remedy and next_command render exactly once, on a single line.
   return [
@@ -205,3 +217,2 @@
   const presentation = result.presentation;
-  // Exhaustive switch on the presentation kind narrows `value` without casts.
   switch (presentation?.kind) {
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,4 +1,4 @@
 import { existsSync, realpathSync, rmSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
-import { writeFileAtomicAdapter } from "@capcli/engine";
+import { writeFileAtomic } from "@capcli/engine";
@@ -8,4 +8,6 @@
 export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
-  writeFileAtomicAdapter(filePath, bytes, { mode: fileMode, dirMode });
+  writeFileAtomic(filePath, bytes, { mode: fileMode, dirMode });
 }
+
+export const relativePathAdapter = (from: string, to: string): string => relative(from, to);
```

```diff
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -1,7 +1,6 @@
 import { lstatSync, realpathSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
-import { readCappedStreamAdapter } from "@capcli/engine";
+import { readCappedStream } from "@capcli/engine";
 import { FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";
-import { writeAtomicBytesAdapter } from "./stdio.adapter";
@@ -39,3 +38,8 @@
-export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array, baseDir: string = process.cwd()): void {
+export function writeConfinedClientFileAdapter(
+  rawPath: string,
+  bytes: Uint8Array,
+  baseDir: string,
+  writeFile: (filePath: string, data: Uint8Array) => void,
+): void {
@@ -66,3 +70,3 @@
-  writeAtomicBytesAdapter(target, bytes);
+  writeFile(target, bytes);
 }
@@ -81,3 +85,3 @@
   if (res.body === null) return (await res.text()).trim();
-  return new TextDecoder().decode(await readCappedStreamAdapter(res.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc response")).trim();
+  return new TextDecoder().decode(await readCappedStream(res.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc response")).trim();
 }
```

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -16,23 +16,23 @@
 import {
   type RpcRemoteResult,
   TRANSPORT_CAPABILITIES,
-  assertJcsObjectCore,
-  buildTransportCommandsCore,
-  buildWireTransportEnvelopeCore,
+  assertJcsObject,
+  buildTransportCommands,
+  buildWireTransportEnvelope,
   collectWorktreeArchive,
-  decodeBase64Adapter,
-  decodeTransportResultCore,
-  encodeBase64BytesAdapter,
+  decodeBase64Surface,
+  decodeTransportResult,
+  encodeBase64BytesSurface,
   encodeTransportArchive,
-  hasRequestedOutFileCore,
-  readEnvMapAdapter,
-  readEnvVarAdapter,
-  readFileBytesAdapter,
-  readOptionalTextFileAdapter,
-  readWorktreeBlobSafeAdapter,
+  hasRequestedOutFile,
+  readEnvMap,
+  readEnvVar,
+  readFileBytesSurface,
+  readOptionalTextFile,
+  readWorktreeBlobSafe,
   resolveBlobRefsAsync,
   resolveClientPayloadInput,
-  resolveSessionIdCore,
+  resolveSessionId,
 } from "@capcli/surface";
@@ -42,3 +42,3 @@
   if (workspaceDir === undefined) return undefined;
-  const cfg = parseRootConfigCore(readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`));
+  const cfg = parseRootConfigCore(readOptionalTextFile(`${workspaceDir}/.capcli-root`));
@@ -52,3 +52,3 @@
     nonEmpty(explicitEndpoint) ??
-    nonEmpty(readEnvVarAdapter("CAPCLI_ENDPOINT")) ??
+    nonEmpty(readEnvVar("CAPCLI_ENDPOINT")) ??
     readWorkspaceEndpoint(workspaceDir, envName) ??
@@ -62,3 +62,3 @@
   const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
-  const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
+  const record = assertJcsObject(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
@@ -89,3 +89,3 @@
       ...(mime !== undefined ? { mime } : {}),
-      b64: encodeBase64BytesAdapter(bytes),
+      b64: encodeBase64BytesSurface(bytes),
     },
@@ -109,5 +109,3 @@
   if (dts.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, enc.encode(dts));
-  // --contracts-only / --no-surface verify runs must not clobber a locally
-  // maintained SKILL.md with the daemon-generated default.
   const skillMd = refreshSkillMd && isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
@@ -119,44 +117,44 @@
 function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string, workspaceDir: string): void {
-  if (!hasRequestedOutFileCore(input)) return;
+  if (!hasRequestedOutFile(input)) return;
   const outFile =
     typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
   if (outFile !== undefined && outFile.length > 0) {
-    writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText), workspaceDir);
+    writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText), workspaceDir, writeAtomicBytesAdapter);
   }
 }
 
+async function handleRemoteBlobPut(endpoint: string, reqToken: string | undefined, workspaceDir: string, input: TransportInvocationInput, filePath: string): Promise<TransportInvocationResult> {
+  const scopeKey = input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
+  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
+  const sha = await uploadBlobB64(endpoint, reqToken, scopeKey, readFileBytesSurface(filePath), mime);
+  const json = JSON.stringify({ sha256: sha });
+  writeRequestedOutFile(input, json, workspaceDir);
+  const text = formatControlResultCore({ verb: "data", stateModified: true, data: { sha256: sha }, nextCommand: "capcli status" }, false, stringWidthAdapter);
+  return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
+}
+
+async function handleRemoteOkResult(endpoint: string, reqToken: string | undefined, workspaceDir: string, input: TransportInvocationInput, res: TransportInvocationResult, clientFiles: Readonly<Record<string, string>>): Promise<void> {
+  if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
+    const meta = parseJcs(res.frame.json);
+    const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
+    const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
+    await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha, !keepSkillMd);
+  }
+  for (const [path, b64] of Object.entries(clientFiles)) {
+    writeConfinedClientFileAdapter(path, decodeBase64Surface(b64), workspaceDir, writeAtomicBytesAdapter);
+  }
+  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir);
+}
+
 export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
   return {
-    name: "capcli", version: FROZEN_LIMITS.PROTOCOL_VERSION, capabilities: TRANSPORT_CAPABILITIES, commands: buildTransportCommandsCore(),
+    name: "capcli", version: FROZEN_LIMITS.PROTOCOL_VERSION, capabilities: TRANSPORT_CAPABILITIES, commands: buildTransportCommands(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
       const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
-      // ... 3 comments removed
-      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") { ... }
+      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
+        return handleRemoteBlobPut(endpoint, reqToken, workspaceDir, input, input.args["arg"]);
+      }
       const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
-      const { result: res, clientFiles } = decodeTransportResultCore(await invokeRpcSocketAdapter(endpoint, line));
-      if (res.outcome === "OK") { ... }
+      const { result: res, clientFiles } = decodeTransportResult(await invokeRpcSocketAdapter(endpoint, line));
+      if (res.outcome === "OK") await handleRemoteOkResult(endpoint, reqToken, workspaceDir, input, res, clientFiles);
       return res;
     },
   };
 }
@@ -178,3 +176,3 @@
   const resolved = await resolveBlobRefsAsync(parsed, (blobPath) =>
-    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafeAdapter(blobPath, workspaceDir)),
+    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafe(blobPath, workspaceDir)),
   );
@@ -194,4 +192,2 @@
   if (input.command !== "emit") return next;
-  // A --dry-run emit must not upload @blob: payloads: nothing persists, so the
-  // bytes would be written to the blob store and immediately orphaned.
   if (isDryRunInput(input)) return next;
@@ -216,4 +212,4 @@
   const hdrSession = input.headers?.[TRANSPORT_HEADERS.SESSION];
-  const session = hdrSession !== undefined ? hdrSession : resolveSessionIdCore(undefined, readEnvMapAdapter());
-  return canonicalizeJcs(buildWireTransportEnvelopeCore(input, args, permitToken, session, wireArchive));
+  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMap());
+  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
 }
```

```typescript
// NEW: packages/cli/src/init-workspace.wire.ts
import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import { STARTER_CONTRACTS_DTS, createCapcliError } from "@capcli/protocol";
import {
  type SurfaceContext, type VerbCommandOptions, type VerbResult,
  fileExistsSurface, materializeEmbeddedSdk, materializeWorktreeSdkSurface,
  newTraceId, renderSkillMd, resolveWorkspaceMirror, writeTextFile,
} from "@capcli/surface";
import { renderInstanceConfigCore, renderRootConfigCore, renderScaffoldTargetCore, renderWorkspaceManifestCore, renderWorktreeTsconfigCore } from "./scaffold.core";
import { removePathAdapter, writeSecretFileAdapter } from "./stdio.adapter";

const createTracker = () => {
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExistsSurface(path)) createdPaths.push(path);
    return path;
  };
  return { track, rollback: () => { for (const p of createdPaths.reverse()) removePathAdapter(p); } };
};

const writeInitFiles = (
  workspaceDir: string, stateDir: string, env: NonNullable<VerbCommandOptions["env"]>,
  instanceId: string, instanceConfigJson: string, rootToken: string, agentToken: string | null,
  mirrorUri: string | undefined, rpcAddr: string | undefined, seed: boolean, track: (p: string) => string,
): void => {
  writeSecretFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
  writeSecretFileAdapter(`${stateDir}/private/keys/root.key`, rootToken);
  if (agentToken !== null) writeSecretFileAdapter(`${stateDir}/private/keys/agent.key`, agentToken);
  materializeEmbeddedSdk(`${stateDir}/public`);
  writeTextFile(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  if (stateDir !== `${workspaceDir}/.capcli`) {
    track(`${workspaceDir}/.capcli/worktree`);
    materializeWorktreeSdkSurface(`${workspaceDir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
  }
  writeTextFile(track(`${workspaceDir}/system.manifest`), renderWorkspaceManifestCore());
  writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfigCore());
  writeTextFile(track(`${workspaceDir}/SKILL.md`), renderSkillMd());
  if (seed) {
    writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTargetCore("cell", "starter"));
    writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTargetCore("view", "starter"));
    writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTargetCore("scenario", "starter"));
  }
  writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, rpcAddr));
  void env;
};

export async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  if (fileExistsSurface(ctx.storePath) || fileExistsSurface(`${workspaceDir}/.capcli-root`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
  }
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
  const instanceConfigJson = renderInstanceConfigCore(env);
  const tracker = createTracker();
  for (const p of [stateDir, `${stateDir}/private`, `${stateDir}/private/keys`, `${stateDir}/public`, ctx.storePath, `${ctx.storePath}-wal`, `${ctx.storePath}-shm`, `${stateDir}/private/instance.json`, `${stateDir}/private/keys/root.key`, `${stateDir}/private/keys/agent.key`, `${stateDir}/public/contracts.d.ts`]) tracker.track(p);
  let store: ReturnType<typeof openEngineStore> | undefined;
  try {
    store = openEngineStore(ctx.storePath);
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
      const granted = grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "*", rights: ["*"], turn_budget: 1_000_000 });
      const agentGranted = env !== "prod" || options.scopeKey !== undefined
        ? grantPermit(store, { root_id: granted.permit_id, principal: "agent", taint: env === "prod" ? "untrusted" : "clean", scope_key: options.scopeKey ?? "*", rights: ["view:*"], turn_budget: 1_000 })
        : null;
      writeInitFiles(workspaceDir, stateDir, env, instanceId, instanceConfigJson, granted.token, agentGranted?.token ?? null, mirrorUri, options.rpcAddr, Boolean(options.seed), tracker.track);
      return { verb: "init", stateModified: true, data: { initialized: true, instance_id: instanceId, root_permit_id: granted.permit_id, root_key_path: `${stateDir}/private/keys/root.key` }, nextCommand: "capcli status" };
    } finally { store.close(); }
  } catch (err) {
    tracker.rollback();
    throw err;
  }
}
```
(Drop unused `env` parameter from `writeInitFiles`.)

```typescript
// REPLACE: packages/cli/src/init.wire.ts (~145 lines, zero node:path, zero comments, <= 12 branches/fn)
import { authenticatePermit, narrowScopeKey, openEngineStore, readActiveRegistry, readConfinedBytes, readJournalByCorrScoped, redactSecrets, synthesizePii } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { FROZEN_LIMITS, type JcsValue, STARTER_CONTRACTS_DTS, type SchemaNode, createCapcliError, isJcsObject, parseJcs, parseSignalTarget } from "@capcli/protocol";
import { type SurfaceContext, type VerbCommandOptions, type VerbResult, fileExistsSurface, materializeEmbeddedSdk, materializeWorktreeSdkSurface, renderSkillMd, writeTextFile } from "@capcli/surface";
import { assertSafeId } from "@dyffr/contracts";
import { runInitWorkspaceVerb } from "./init-workspace.wire";
import { invokeRpcControlVerb } from "./rpc-client.wire";
import { renderScaffoldFromCorrCore, renderScaffoldTargetCore, renderWorktreeTsconfigCore } from "./scaffold.core";
import { isPathInsideDirAdapter, relativePathAdapter } from "./stdio.adapter";

async function runInitResourceVerb(workspaceDir: string, resourceId: string, openapi: string, options: VerbCommandOptions): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
  if (!options.fetchRemote && !fileExistsSurface(openapi)) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
  const rawLocal = options.fetchRemote ? null : new TextDecoder("utf-8", { fatal: true }).decode(readConfinedBytes(workspaceDir, relativePathAdapter(workspaceDir, openapi), FROZEN_LIMITS.MAX_RPC_BYTES));
  const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
  writeTextFile(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
  return { verb: "init", stateModified: true, data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 }, nextCommand: `capcli inspect resource:${synced.resource_id}` };
}

function resolveCellMessageSchema(registry: NonNullable<ReturnType<typeof readActiveRegistry>>, target: string): SchemaNode {
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell" || parsed.msgName.length === 0) throw createCapcliError("E_SCHEMA_DRIFT", `target ${target} does not resolve to a cell message; refusing to scaffold unsanitized`);
  const cell = Object.hasOwn(registry.cells, parsed.cellId) ? registry.cells[parsed.cellId] : undefined;
  if (cell === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `cell ${parsed.cellId} not present in active registry`);
  const msg = Object.hasOwn(cell.messages, parsed.msgName) ? cell.messages[parsed.msgName] : undefined;
  if (msg === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `message ${parsed.msgName} not present in registry for cell ${parsed.cellId}`);
  return msg.schema;
}

const effectKindsOf = (effects: JcsValue): readonly string[] =>
  Array.isArray(effects) ? effects.map((e) => (isJcsObject(e) && typeof e["kind"] === "string" && e["kind"].length > 0 ? e["kind"] : "Unknown")) : [];

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: VerbCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
  const store = openEngineStore(ctx.storePath);
  try {
    const auth = authenticatePermit(store, { bearerToken: options.permit ?? ctx.permitToken, hostUid: ctx.hostUid });
    const registry = readActiveRegistry(store);
    if (registry === null) throw createCapcliError("E_SCHEMA_DRIFT", "no active bundle registry; cannot scrub --from-corr replay safely");
    const first = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scopeKey))[0];
    if (first === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
    const schema = resolveCellMessageSchema(registry, first.target);
    const effects = parseJcs(first.effects_json);
    const scrubbed = { target: first.target, input: synthesizePii(redactSecrets(parseJcs(first.input_json), schema), schema, fromCorr), effects };
    const kind = options.toKind ?? "fixture";
    return { verb: "init", stateModified: false, data: { corr_id: fromCorr, kind, code: renderScaffoldFromCorrCore(scrubbed, kind, fromCorr, effectKindsOf(effects)) }, nextCommand: "capcli verify --fast" };
  } finally { store.close(); }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Promise<VerbResult> {
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  materializeEmbeddedSdk(worktreeDir);
  if (ctx.endpoint !== undefined) {
    const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, dts);
  }
  return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
}

function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.toKind === "fixture" || opts.toKind === "mock") throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  materializeWorktreeSdkSurface(worktreeDir, STARTER_CONTRACTS_DTS);
  materializeEmbeddedSdk(`${ctx.stateDir}/public`);
  writeTextFile(`${ctx.stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  const tsconfig = renderWorktreeTsconfigCore();
  writeTextFile(`${ctx.workspaceDir}/tsconfig.json`, tsconfig);
  writeTextFile(`${ctx.workspaceDir}/SKILL.md`, renderSkillMd());
  return { verb: "init", stateModified: true, data: { tsconfig, worktree: worktreeDir, slice: null }, nextCommand: "capcli status" };
}

const runInitScaffoldVerb = (workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult => {
  const safeName = assertSafeId(name, "scaffold_name");
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFile(`${workspaceDir}/${relPath}`, renderScaffoldTargetCore(kind, safeName));
  return { verb: "init", stateModified: true, data: { file: relPath }, nextCommand: "capcli verify --fast" };
};

const isScaffoldKindPos = (value: string | undefined): boolean => value === "cell" || value === "view" || value === "scenario";

const routeScaffoldSubVerb = (workspaceDir: string, options: VerbCommandOptions, positional: readonly string[]): VerbResult | undefined => {
  if (positional[0] !== "scaffold" || options.fromCorr !== undefined) return undefined;
  const name = isScaffoldKindPos(positional[1]) ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
  return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
};

export async function runInitVerb(ctx: SurfaceContext, options: VerbCommandOptions, positional: readonly string[] = []): Promise<VerbResult> {
  const scaffold = routeScaffoldSubVerb(ctx.workspaceDir, options, positional);
  if (scaffold !== undefined) return scaffold;
  if (options.openapi !== undefined) return runInitResourceVerb(ctx.workspaceDir, positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api"), options.openapi, options);
  if (options.inferFromProbe !== undefined) throw createCapcliError("E_BANNED_FLAG", "--infer-from-probe is not supported", "caller");
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
  return options.refreshSurface ? runInitSurfaceRefreshVerb(ctx) : runInitWorkspaceVerb(ctx, options);
}
```

```diff
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -8,11 +8,11 @@
   type VerbResult,
-  buildSyncDbConfigCore,
+  buildSyncDbConfig,
   buildTransportDeps,
   dispatchControlVerb,
   handleDaemonControlVerb,
   invokeCapcliTransportWithFiles,
   openSyncCacheDb,
-  registerShutdownHookAdapter,
+  registerShutdownHook,
   resolveDaemonBindSocket,
-  resolveWorkspaceMirrorAdapter,
+  resolveWorkspaceMirror,
   runUpDaemon,
@@ -26,3 +26,3 @@
   const store = openEngineStore(ctx.storePath);
-  const mirrorUri = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
+  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
   let syncDbHandle: SyncDbHandle | undefined;
@@ -30,3 +30,3 @@
   try {
-    syncDbHandle = openSyncCacheDb(buildSyncDbConfigCore(ctx.stateDir));
+    syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
@@ -37,6 +37,2 @@
     const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
-    // Single ownership rule (mirrors bootDaemonStore): when a mirror lease is
-    // claimed, boot closes the caller's handle and the daemon fully owns the
-    // reopened activeStore; in every other case the caller's handle stays open
-    // and must be closed here.
     storeOwned = mirrorUri === undefined || opts.recovery === true;
@@ -63,3 +59,3 @@
-    const detach = registerShutdownHookAdapter(() => d.stop());
+    const detach = registerShutdownHook(() => d.stop());
@@ -94,3 +90,3 @@
     if (ctx.endpoint === undefined) throw createCapcliError("E_IO_UPSTREAM", "daemon is not running");
-    const mirror = resolveWorkspaceMirrorAdapter(ctx.workspaceDir, opts.mirror);
+    const mirror = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
@@ -107,5 +103,2 @@
 export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, existingStore?: EngineStoreHandle): Promise<VerbResult> {
-  // Session IDs are resolved exactly once at the pipeline entry (channel.wire
-  // runCliMain for the CLI shell, dyffr-dispatch.wire for the transport path),
-  // so the parsed options already carry the resolved value here.
   const permitToken = ctx.permitToken ?? parsed.options.permit;
```

```typescript
// NEW: packages/cli/src/mcp-channel.wire.ts
import { openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode } from "@capcli/protocol";
import {
  type SurfaceContext, type VerbResult, buildSyncDbConfig, buildTransportDeps,
  createCapcliTransportApp, openSyncCacheDb, registerShutdownHook,
} from "@capcli/surface";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import { parseMcpHttpAddrCore } from "./flags.core";
import { formatSurfaceResultCore } from "./format.core";
import { createRemoteTransportApp } from "./rpc-client.wire";
import { serveMcpAdapter, serveMcpHttpAdapter, stringWidthAdapter } from "./stdio.adapter";

const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);

export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpAdapter(app, options);
}

export async function withLocalTransportApp<T>(
  ctx: SurfaceContext, permitToken: string | undefined, headers: Readonly<Record<string, string>>, isTty: boolean,
  fn: (app: TransportApp) => Promise<T>,
): Promise<T> {
  const store = openEngineStore(ctx.storePath);
  try {
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await fn(createCapcliTransportApp(buildTransportDeps(store, syncDbHandle, { ...ctx, permitToken }, headers, isTty, false, renderCliText)));
    } finally { syncDbHandle.close(); }
  } finally { store.close(); }
}

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, parseMcpHttpAddrCore(mcpAddr));
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
  const detach = registerShutdownHook(async () => {
    try { await handle.stop(); } finally { resolveStopped(); }
  });
  try { await stopped; } finally { detach(); }
}

export async function runMcpVerb(ctx: SurfaceContext, endpoint: string | undefined, permitToken: string | undefined, mcpAddr?: string): Promise<ExitCode> {
  const serve = (app: TransportApp): Promise<McpHttpServerHandle | undefined | void> =>
    mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" });
  if (endpoint !== undefined) await serve(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir));
  else await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => { await serve(local); });
  return EXIT_CODES.OK;
}
```

```typescript
// REPLACE: packages/cli/src/channel.wire.ts (~130 lines, zero comments, zero unknown, <= 12 branches/fn)
import { detectStoreIsolation } from "@capcli/engine";
import { EXIT_CODES, type ExitCode, TRANSPORT_HEADERS, buildHelpText, createCapcliError, resolveCommandSpec } from "@capcli/protocol";
import {
  type SurfaceContext, type VerbResult, assertTokenCage, buildParsedCommandFromTransport, isAgentHarnessEnv,
  mapSurfaceFailure, newTraceId, pickJsonField, readEnvMap, readEnvVar, readHostUid, readOptionalTextFile,
  resolveEffectiveTty, resolveSessionId, resolveStateDir,
} from "@capcli/surface";
import { encodeUtf8 } from "@dyffr/contracts";
import type { ExtractedShellArgs } from "./cli.types";
import { extractCapcliShellArgsCore, rejectBannedFlagsCore } from "./flags.core";
import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
import { runCapcliMcpServer, runMcpVerb, withLocalTransportApp } from "./mcp-channel.wire";
import { probeUnixSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc-client.wire";
import {
  registerCliEntrypointAdapter, resolveWorkspaceDirAdapter, serveDyffrCliAdapter,
  stringWidthAdapter, writeAtomicBytesAdapter, writeStderrPayloadAdapter, writeStdoutFrameAdapter,
} from "./stdio.adapter";

export { runCapcliMcpServer };

const onCliWatchTick = (result: VerbResult): void => writeStdoutFrameAdapter(formatSurfaceResultCore(result, true, stringWidthAdapter));
const readOptionalRootKey = (stateDir: string): string | undefined => {
  const raw = readOptionalTextFile(`${stateDir}/private/keys/root.key`)?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
};

async function runLifecycleCli(shell: ExtractedShellArgs, ctx: SurfaceContext, effectiveTty: boolean, headers: Readonly<Record<string, string>>): Promise<ExitCode> {
  const parsed = buildParsedCommandFromTransport(shell.verb, { command: shell.verb, args: shell.wireArgs, headers, traceId: newTraceId(), sync: { format: shell.format } });
  const result = parsed.verb === "up" ? await runUpCommand({ ...ctx, isTty: effectiveTty }, parsed.options, shell.format) : await dispatchVerb(ctx, parsed);
  const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText), ctx.workspaceDir, writeAtomicBytesAdapter);
  if (!parsed.options.quiet && parsed.verb !== "up") {
    const isJson = shell.format === "json";
    if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
    writeStdoutFrameAdapter(isJson ? jsonText : formatControlResultCore({ ...result, data: picked }, effectiveTty && shell.format !== "compact" && parsed.options.noColor !== true, stringWidthAdapter));
  }
  return EXIT_CODES.OK;
}

async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
  if (ctx.endpoint !== undefined) return ctx.endpoint;
  const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
  if (configured.startsWith("http://") || configured.startsWith("https://")) return configured;
  return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
}

async function runOfflineCli(
  shell: ExtractedShellArgs, ctx: SurfaceContext, headers: Readonly<Record<string, string>>,
  effectiveTty: boolean, localPermit: string | undefined, mcpAddr: string | undefined,
): Promise<ExitCode> {
  if (detectStoreIsolation(ctx.storePath) === "host-confined" && shell.verb !== "verify") {
    throw createCapcliError("E_NEEDS_INPUT", "daemon offline in host-confined mode; connect via CAPCLI_ENDPOINT or start capcli up", "caller", undefined, undefined, "capcli up");
  }
  if (shell.verb === "mcp") return runMcpVerb(ctx, undefined, localPermit, mcpAddr);
  return withLocalTransportApp({ ...ctx, endpoint: undefined, permitToken: localPermit, onWatchTick: onCliWatchTick }, localPermit, headers, effectiveTty, (app) =>
    serveDyffrCliAdapter(app, { argv: shell.passthroughArgv, isTty: effectiveTty, authHeader: localPermit, headers }),
  );
}

async function dispatchCliCommand(
  shell: ExtractedShellArgs, ctx: SurfaceContext, headers: Readonly<Record<string, string>>,
  effectiveTty: boolean, explicitPermit: string | undefined, rootKeyPermit: string | undefined,
): Promise<ExitCode> {
  const localPermit = explicitPermit ?? rootKeyPermit;
  if (shell.verb === "init" || shell.verb === "up") return runLifecycleCli(shell, { ...ctx, permitToken: localPermit }, effectiveTty, headers);
  const envName = typeof shell.wireArgs["env"] === "string" ? shell.wireArgs["env"] : undefined;
  const endpoint = await resolveActiveEndpoint(ctx, envName);
  const mcpAddr = typeof shell.wireArgs["mcp_addr"] === "string" ? shell.wireArgs["mcp_addr"] : undefined;
  const permitForEndpoint = endpoint !== undefined && endpoint !== `${ctx.stateDir}/public/capcli.sock` ? explicitPermit : localPermit;
  if (shell.verb === "down") return runLifecycleCli(shell, { ...ctx, endpoint, permitToken: permitForEndpoint }, effectiveTty, headers);
  if (shell.verb === "mcp" && endpoint !== undefined) return runMcpVerb(ctx, endpoint, permitForEndpoint, mcpAddr);
  if (endpoint !== undefined) {
    return serveDyffrCliAdapter(createRemoteTransportApp(endpoint, explicitPermit, ctx.workspaceDir), { argv: shell.passthroughArgv, isTty: effectiveTty, authHeader: explicitPermit, headers });
  }
  return runOfflineCli(shell, ctx, headers, effectiveTty, localPermit, mcpAddr);
}

const wantsHelp = (argv: readonly string[]): boolean => {
  if (argv.length === 0 || argv[0] === "help") return true;
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((t) => t === "--help" || t === "-h");
};

function emitHelpForVerb(argv: readonly string[]): ExitCode {
  const verbArg = argv[0];
  const verbSpec = verbArg !== undefined && verbArg !== "--help" && verbArg !== "-h" && verbArg !== "help" ? resolveCommandSpec(verbArg) : undefined;
  writeStdoutFrameAdapter(buildHelpText(verbSpec?.verb));
  return EXIT_CODES.OK;
}

const resolveCliHeaders = (shell: ExtractedShellArgs, effectiveTty: boolean, env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> => {
  const rawSession = shell.headers[TRANSPORT_HEADERS.SESSION] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined);
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined ? { [TRANSPORT_HEADERS.SESSION]: sessionId } : {}),
  };
};

function handleCliFailure(error: Error | null): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writeStdoutFrameAdapter(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrPayloadAdapter(mapped.error);
  return mapped.exitCode;
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    if (wantsHelp(argv)) return emitHelpForVerb(argv);
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const env = readEnvMap();
    const explicitPermit = shell.permitToken ?? ctx.permitToken ?? readEnvVar("CAPCLI_PERMIT");
    const rootKeyPermit = explicitPermit === undefined && ctx.isTty && !isAgentHarnessEnv(env) ? readOptionalRootKey(ctx.stateDir) : undefined;
    const effectiveTty = resolveEffectiveTty(ctx.isTty, "human", env);
    return await dispatchCliCommand(shell, ctx, resolveCliHeaders(shell, effectiveTty, env), effectiveTty, explicitPermit, rootKeyPermit);
  } catch (error) {
    return handleCliFailure(error instanceof Error ? error : null);
  }
}

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, { workspaceDir, stateDir, storePath: `${stateDir}/private/capcli.db`, isTty, hostUid: readHostUid() });
});
```

```diff
--- a/packages/cli/src/index.ts
+++ b/packages/cli/src/index.ts
@@ -1,5 +1,6 @@
-export { runCapcliMcpServer, runCliMain } from "./channel.wire";
+export { runCliMain } from "./channel.wire";
 export type { ExtractedShellArgs } from "./cli.types";
 export { runInitVerb } from "./init.wire";
 export { dispatchVerb, runUpCommand } from "./lifecycle.wire";
+export { runCapcliMcpServer } from "./mcp-channel.wire";
 export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint } from "./rpc-client.wire";
```

```diff
--- a/packages/cli/test/cli-surface.test.ts
+++ b/packages/cli/test/cli-surface.test.ts
@@ -52,4 +52,4 @@
 describe("format.core keeps non-TTY output lossless", () => {
-  const longToken = "tok".repeat(60); // 180 chars, far beyond the 120-col TTY width
+  const longToken = "tok".repeat(60);
```

---

### Final loose ends (apply before running `bun run lint`)
1. `packages/surface/src/rpc-server.wire.ts`: move `createRpcGate` + `drainActive` from `rpc-http.adapter.ts` into `rpc-server.wire.ts` and inject them into `startRpcHttpServerAdapter` / `startRpcSocketServerAdapter` (eliminates the sole remaining adapter→adapter import).
2. `packages/cli/src/init-workspace.wire.ts`: drop the unused `env` parameter from `writeInitFiles` (and remove `void env;`).
3. `scripts/gate/boundaries.ts`: 256 lines (>250, unseen file) — extract 1 helper or split to <= 250 lines.
4. Run: `bun run lint && bun run typecheck && bun test`. (Also check `lint:dead` — prune any newly unreferenced helper exports.)
