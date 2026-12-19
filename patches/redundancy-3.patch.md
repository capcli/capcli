**Total: 5 parts** (strictly bottom-up, zero aliases/shims):
1. **Part 1/5 (this):** `@capcli/protocol` + `@capcli/sdk` — canonical JCS, UUIDv5, base64, wire decoders, enum/ref guards, `E_LEASE_RECLAIMED`, `DAY_MS`, strip SDK crypto/JCS leaks.
2. **Part 2/5:** `@capcli/engine` cores + `package.json` (drop `@capcli/sdk`, split `s3-sigv4.core.ts`, move `extractFaultInfoCore`).
3. **Part 3/5:** `@capcli/engine` adapters, wires, `index.ts` (fix vault reload, admission lock stall, BLOB-less meta reads, expose `runColdUpcastWorker`).
4. **Part 4/5:** `@capcli/governance` (delete `registry-json.core.ts` + `upcast-worker.adapter.ts`, fix `ts-lib-cache` & `|| true` AST bug, shared `ast-util.core.ts`).
5. **Part 5/5:** `@capcli/surface` + `@capcli/cli` + tests (delete `dyffr.core.ts`, `registry-wire.core.ts`, `sync-token.core.ts`, fix `AWAITING_APPROVAL_STATUS`, `cwd` vs `workspaceDir` confinement, `unlinkSync` leak, `blob-put` bypass).

---

### Part 1/5 — `@capcli/protocol` & `@capcli/sdk`

#### `packages/protocol/src/wire.types.ts`
```diff
   | "E_WORKER_TIMEOUT"
   | "E_EGRESS_OVERFLOW"
   | "E_SECRET_LEAK"
+  | "E_LEASE_RECLAIMED"
   | "E_IO_UPSTREAM"
```

#### `packages/protocol/src/errors.core.ts`
```diff
   "E_WORKER_CRASH",
   "E_WORKER_TIMEOUT",
   "E_EGRESS_OVERFLOW",
   "E_SECRET_LEAK",
+  "E_LEASE_RECLAIMED",
   "E_IO_UPSTREAM",
@@
   E_WORKER_TIMEOUT: meta("worker", EXIT_CODES.GATE_OR_LEAK),
   E_EGRESS_OVERFLOW: meta("worker", EXIT_CODES.ERROR),
   E_SECRET_LEAK: meta("worker", EXIT_CODES.GATE_OR_LEAK),
+  E_LEASE_RECLAIMED: meta("worker", EXIT_CODES.ERROR),
   E_IO_UPSTREAM: meta("io", EXIT_CODES.ERROR),
@@
 export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];
 
+const DIAGNOSTIC_CODE_MAP: ReadonlyMap<string, DiagnosticCode> = new Map(DIAGNOSTIC_CODES.map((c) => [c, c]));
+
+export const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => DIAGNOSTIC_CODE_MAP.get(raw);
+
+export const isDiagnosticCode = (raw: string): raw is DiagnosticCode => DIAGNOSTIC_CODE_MAP.has(raw);
+
 export const createNoActiveBundleError = (context: string): CapcliDomainError =>
```

#### `packages/protocol/src/limits.core.ts`
```diff
 const frozen = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
 
+export const DAY_MS: 86_400_000 = 86_400_000;
+
 export const FROZEN_LIMITS: Readonly<{
@@
   BLOB_GC_GRACE_MS: 300_000,
-  TOMBSTONE_GRACE_MS: 86_400_000,
+  TOMBSTONE_GRACE_MS: DAY_MS,
   TXN_CEILING_MS: 50,
   WAL_CHECKPOINT_TARGET_BYTES: 104_857_600,
   DLQ_MAX_ITEMS: 1_000,
-  DLQ_MAX_AGE_MS: 2_592_000_000,
+  DLQ_MAX_AGE_MS: 30 * DAY_MS,
@@
   max_webhook_payload_bytes: 1_048_576,
-  dedup_ttl_ms: 604_800_000,
+  dedup_ttl_ms: 7 * DAY_MS,
   max_pending_applies: 3,
```

#### `packages/protocol/src/bytes.core.ts`
```diff
+const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
+
 export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
   const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
   const out = new Uint8Array(total);
   let offset = 0;
   for (const chunk of chunks) {
     out.set(chunk, offset);
     offset += chunk.byteLength;
   }
   return out;
 }
+
+export function encodeBase64PureCore(bytes: Uint8Array): string {
+  let out = "";
+  for (let i = 0; i < bytes.byteLength; i += 3) {
+    const b0 = bytes[i] ?? 0;
+    const has1 = i + 1 < bytes.byteLength;
+    const has2 = i + 2 < bytes.byteLength;
+    const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
+    const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
+    out += B64_ALPHABET[b0 >> 2] ?? "";
+    out += B64_ALPHABET[((b0 & 0x03) << 4) | (has1 ? b1 >> 4 : 0)] ?? "";
+    out += has1 ? (B64_ALPHABET[((b1 & 0x0f) << 2) | (has2 ? b2 >> 6 : 0)] ?? "") : "=";
+    out += has2 ? (B64_ALPHABET[b2 & 0x3f] ?? "") : "=";
+  }
+  return out;
+}
```

#### `packages/protocol/src/validators.core.ts`
```diff
-import { isJcsValueValue } from "./decode.core.js";
 import { AUTH_TYPES, HTTP_METHODS, WEBHOOK_SCHEMES } from "./enums.core.js";
 import { createCapcliError } from "./errors.core.js";
+import { parseSignalTarget } from "./grammar.core.js";
+import { isValidJcsValue } from "./jcs.core.js";
 import { FROZEN_LIMITS } from "./limits.core.js";
-import type { ResourceSpec, VaultRef } from "./resource.types.js";
+import type { EndpointRef, ResourceSpec, VaultRef } from "./resource.types.js";
 import type { JcsObject, JcsValue } from "./wire.types.js";
 
 export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
 export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
 export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
 export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;
 
 // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char filter
-const CTRL_RE = /[\x00-\x1f\x7f]/;
-const CRLF_RE = /[\r\n\0]/;
+export const CTRL_RE: RegExp = /[\x00-\x1f\x7f]/;
+export const CRLF_RE: RegExp = /[\r\n\0]/;
 
 export function hasOwn(obj: object, key: PropertyKey): boolean {
   return Object.prototype.hasOwnProperty.call(obj, key);
 }
 
 export function cmpLex(a: string, b: string): number {
   return a < b ? -1 : a > b ? 1 : 0;
 }
 
+export function pickOneOf<T extends string>(values: readonly T[], raw: string): T | undefined {
+  return values.find((v) => v === raw);
+}
+
 export function isPlainObject(
@@
   for (const entry of Object.entries(obj)) {
     const key = entry[0];
     const value = entry[1];
-    if (value !== undefined && isJcsValueValue(value)) out[key] = value;
+    if (value !== undefined && isValidJcsValue(value)) out[key] = value;
   }
   return out;
 }
@@
-const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;
+export const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;
 const assertVaultRef = (value: string): VaultRef => (isVaultRef(value) ? value : failResource(`invalid vaultRef ${JSON.stringify(value)}`));
-const isEndpointRef = (value: string): value is `endpoint://${string}` => value.startsWith("endpoint://") && value.length > 11;
+export const isEndpointRef = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;
@@
   if (resource.webhook !== undefined) {
     const webhook = resource.webhook;
     assertHeaderName(webhook.signatureHeader, "webhook.signatureHeader");
     if (!WEBHOOK_SCHEMES.includes(webhook.scheme)) failResource(`invalid webhook scheme ${webhook.scheme}`);
     if (!Number.isFinite(webhook.toleranceSeconds) || webhook.toleranceSeconds <= 0) failResource("webhook.toleranceSeconds must be > 0");
+    if (parseSignalTarget(webhook.target).kind !== "cell") failResource("webhook.target must be a cell message");
     if ((webhook.scopeKey !== undefined) === (webhook.scopeKeyFrom !== undefined))
```

#### `packages/protocol/src/jcs.core.ts` (NEW)
```typescript
import { createCapcliError } from "./errors.core.js";
import { assertSha256Hex, cmpLex, isPlainObject } from "./validators.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const MAX_JCS_DEPTH = 64;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const jcsFail = (msg: string, measured?: number, ceiling?: number): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg, "caller", measured, ceiling);
};
const assertValidNum = (n: number): number => (Number.isFinite(n) && !Object.is(n, -0) ? n : jcsFail("invalid JCS number"));
const assertValidStr = (s: string): string => (LONE_SURROGATE_RE.test(s) ? jcsFail("lone UTF-16 surrogate in JCS string") : s);

const enterContainer = (value: object, seen: WeakSet<object>, depth: number): void => {
  if (depth > MAX_JCS_DEPTH) jcsFail(`JCS depth exceeds ${MAX_JCS_DEPTH}`, depth, MAX_JCS_DEPTH);
  if (seen.has(value)) jcsFail("cyclic JCS value");
  seen.add(value);
};

function encodeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(assertValidStr(value));
  if (typeof value === "number") return JSON.stringify(assertValidNum(value));
  if (typeof value !== "object") return jcsFail(`unsupported JCS type ${typeof value}`);
  enterContainer(value, seen, depth);
  try {
    if (Array.isArray(value)) return `[${Array.from(value, (item) => encodeNode(item, seen, depth + 1)).join(",")}]`;
    if (!isPlainObject(value)) return jcsFail("expected plain JCS object");
    return `{${Object.entries(value)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([k, v]) => `${JSON.stringify(assertValidStr(k))}:${encodeNode(v, seen, depth + 1)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function normalizeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): JcsValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return assertValidStr(value);
  if (typeof value === "number") return assertValidNum(value);
  if (typeof value !== "object") return jcsFail(`unsupported JCS type ${typeof value}`);
  enterContainer(value, seen, depth);
  try {
    if (Array.isArray(value)) return Array.from(value, (item) => normalizeNode(item, seen, depth + 1));
    if (!isPlainObject(value)) return jcsFail("expected plain JCS object");
    return Object.fromEntries(
      Object.entries(value).map(([k, v]): readonly [string, JcsValue] => [assertValidStr(k), normalizeNode(v, seen, depth + 1)]),
    );
  } finally {
    seen.delete(value);
  }
}

export function isValidJcsValue(
  value: JcsValue | object | bigint | symbol,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): value is JcsValue {
  if (depth > MAX_JCS_DEPTH) return false;
  if (value === null) return true;
  if (typeof value === "string") return !LONE_SURROGATE_RE.test(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isValidJcsValue(item, seen, depth + 1));
    if (!isPlainObject(value)) return false;
    return Object.entries(value).every(([k, v]) => !LONE_SURROGATE_RE.test(k) && isValidJcsValue(v, seen, depth + 1));
  } finally {
    seen.delete(value);
  }
}

export const isJcsObject = (value: JcsValue | object | undefined | null): value is JcsObject => isPlainObject(value);

export const canonicalizeJcs = (value: JcsValue | object): string => encodeNode(value, new WeakSet(), 0);

export const assertStrictJcs = (value: JcsValue | object): JcsValue => normalizeNode(value, new WeakSet(), 0);

export function parseJcs(raw: string): JcsValue {
  if (typeof raw !== "string") return jcsFail("expected JSON string");
  let parsed: JcsValue;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return jcsFail(err instanceof Error ? err.message : "invalid JSON");
  }
  return normalizeNode(parsed, new WeakSet(), 0);
}

export const deriveTurnUuidCore = (permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string => {
  if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid turn uuid inputs");
  const hex = assertSha256Hex(sha256(canonicalizeJcs([permitId, signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};
```

#### `packages/protocol/src/decode.core.ts`
```diff
 import { createCapcliError } from "./errors.core.js";
-import { isPlainObject } from "./validators.core.js";
+import { isPlainObject, pickOneOf } from "./validators.core.js";
 import type { JcsObject, JcsValue } from "./wire.types.js";
@@
-export function reqEnum(rec: JcsObject, key: string, values: readonly string[]): string {
+export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
   const value = reqStr(rec, key);
-  if (!values.includes(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
-  return value;
+  const hit = pickOneOf(values, value);
+  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
+  return hit;
 }
+
+export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
+  const value = optStr(rec, key);
+  if (value === undefined) return undefined;
+  const hit = pickOneOf(values, value);
+  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
+  return hit;
+}
@@
 export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
   if (rec[key] === undefined) return undefined;
   return reqPlainObj(rec, key);
 }
-
-export function isJcsValueValue(value: JcsValue | object | bigint | symbol, depth = 0): value is JcsValue {
-  if (depth > 64) return false;
-  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
-  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
-  if (typeof value !== "object") return false;
-  if (Array.isArray(value)) return value.every((item) => isJcsValueValue(item, depth + 1));
-  const proto: object | null = Object.getPrototypeOf(value);
-  if (proto !== Object.prototype && proto !== null) return false;
-  return Object.values(value).every((item) => isJcsValueValue(item, depth + 1));
-}
```

#### `packages/protocol/src/wire-decode.core.ts` (NEW)
```typescript
import { optStr, reqNonEmptyStr, reqNonNegInt, reqPlainObj, reqStrArr } from "./decode.core.js";
import { createCapcliError } from "./errors.core.js";
import { SHA256_HEX_RE, isPlainObject } from "./validators.core.js";
import type { Culprit, DiagnosticCode, JcsValue, SignalPrecondition, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

export interface PreconditionDecodeOpts {
  readonly code?: DiagnosticCode | undefined;
  readonly culprit?: Culprit | undefined;
  readonly requireSha64?: boolean | undefined;
}

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliError(code, err instanceof Error ? err.message : String(err), culprit);
  }
};

export function decodeViewFenceWindowCore(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const key_cell = optStr(raw, "key_cell");
    const after_key = optStr(raw, "after_key");
    const cut_key = optStr(raw, "cut_key");
    const fields = raw["fields"] !== undefined ? reqStrArr(raw, "fields") : undefined;
    return Object.freeze({
      ...(key_cell !== undefined ? { key_cell } : {}),
      ...(after_key !== undefined ? { after_key } : {}),
      ...(cut_key !== undefined ? { cut_key } : {}),
      ...(fields !== undefined ? { fields } : {}),
    });
  });
}

export function decodeViewFenceCore(raw: JcsValue, label = "view_fence", opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const view_id = reqNonEmptyStr(raw, "view_id");
    const params = reqPlainObj(raw, "params");
    const sha = reqNonEmptyStr(raw, "expected_result_sha256");
    if (opts?.requireSha64 !== false && !SHA256_HEX_RE.test(sha)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `${label}.expected_result_sha256 must be 64-char lowercase hex`);
    }
    const window = raw["window"] !== undefined ? decodeViewFenceWindowCore(raw["window"], `${label}.window`) : undefined;
    return Object.freeze({ view_id, params, expected_result_sha256: sha, ...(window !== undefined ? { window } : {}) });
  });
}

export function decodePreconditionCore(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return wrapDecode(opts, () => {
    if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a plain object`);
    const expected_epoch = raw["expected_epoch"] !== undefined ? reqNonNegInt(raw, "expected_epoch") : undefined;
    const view_fence =
      raw["view_fence"] !== undefined && raw["view_fence"] !== null
        ? decodeViewFenceCore(raw["view_fence"], `${label}.view_fence`, { requireSha64: opts?.requireSha64 })
        : undefined;
    return Object.freeze({
      ...(expected_epoch !== undefined ? { expected_epoch } : {}),
      ...(view_fence !== undefined ? { view_fence } : {}),
    });
  });
}
```

#### `packages/protocol/src/auth-header.core.ts`
```diff
 import { createCapcliError } from "./errors.core.js";
+import { CTRL_RE } from "./validators.core.js";
 
-// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char filter
-const CTRL_RE = /[\x00-\x1f\x7f]/;
 const AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/;
```

#### `packages/protocol/src/manifest.core.ts`
```diff
-import { isJcsValueValue } from "./decode.core.js";
 import { createCapcliError } from "./errors.core.js";
+import { parseJcs } from "./jcs.core.js";
 import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, SYSTEM_MANIFEST_VERSION } from "./limits.core.js";
@@
-function parseJsonDoc(rawJson: string): JcsValue {
-  let parsed: JcsValue | object | bigint | symbol;
-  try {
-    parsed = JSON.parse(rawJson);
-  } catch (err) {
-    throw createCapcliError(
-      "E_CONTRACT_VIOLATION",
-      `invalid JSON document: ${err instanceof Error ? err.message : "parse failure"}`,
-      "caller",
-    );
-  }
-  if (!isJcsValueValue(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "JSON document must contain only JCS values", "caller");
-  return parsed;
-}
-
 function parseLimits(raw: JcsValue): SystemLimits {
@@
-  const doc = parseJsonDoc(rawJson);
+  const doc = parseJcs(rawJson);
@@
-  const doc = parseJsonDoc(rawJson);
+  const doc = parseJcs(rawJson);
```

#### `packages/protocol/src/commands.core.ts`
```diff
 import { createCapcliError } from "./errors.core.js";
+import { pickOneOf } from "./validators.core.js";
@@
-export const isOutputFormat = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
-  typeof value === "string" && OUTPUT_FORMATS.some((fmt) => fmt === value);
-
-export const resolveSubcommand = <T extends string>(list: readonly T[], raw: string): T | undefined => list.find((s) => s === raw);
+export const isOutputFormat = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
+  typeof value === "string" && pickOneOf(OUTPUT_FORMATS, value) !== undefined;
```

#### `packages/protocol/src/index.ts`
```diff
   findCliFlagSpec,
   isOutputFormat,
   resolveCommandSpec,
-  resolveSubcommand,
 } from "./commands.core.js";
 export {
   CapcliDomainError,
   UnimplementedError,
   createCapcliError,
   createDiagnostic,
   createNoActiveBundleError,
+  findDiagnosticCode,
   getDiagnosticExitCode,
+  isDiagnosticCode,
 } from "./errors.core.js";
 export { DIAGNOSTIC_CODES, DIAGNOSTIC_CODE_SECRET_LEAK, DIAGNOSTIC_META, EXIT_CODES } from "./errors.core.js";
 export {
   ARCHIVE_LIMITS,
   AWAITING_APPROVAL_STATUS,
+  DAY_MS,
   DEFAULT_SYSTEM_BLOBS,
@@
 export {
-  isJcsValueValue,
+  optEnum,
   reqBool,
   reqEnum,
@@
   assertSnapshotId,
   cmpLex,
   extractErrCode,
   hasOwn,
+  isEndpointRef,
   isPlainObject,
+  isVaultRef,
+  pickOneOf,
   stripUndefined,
   validateResourceSpecCore,
+  CRLF_RE,
+  CTRL_RE,
   ENTITY_ID_RE,
   FIELD_PATH_RE,
   SHA256_HEX_RE,
   SNAPSHOT_ID_RE,
 } from "./validators.core.js";
+export { assertStrictJcs, canonicalizeJcs, deriveTurnUuidCore, isJcsObject, isValidJcsValue, parseJcs } from "./jcs.core.js";
+export { decodePreconditionCore, decodeViewFenceCore, decodeViewFenceWindowCore } from "./wire-decode.core.js";
+export type { PreconditionDecodeOpts } from "./wire-decode.core.js";
@@
 export { normalizeArchiveEntriesCore } from "./archive.core.js";
-export { concatBytes } from "./bytes.core.js";
+export { concatBytes, encodeBase64PureCore } from "./bytes.core.js";
```

#### `packages/protocol/test/protocol.test.ts`
```diff
   parseTargetPrefix,
+  pickOneOf,
   resolveCommandSpec,
-  resolveSubcommand,
   stripBearerPrefix,
 } from "../src/index.js";
@@
-    expect(resolveSubcommand(PERMIT_SUBCOMMANDS, "list")).toBe("list");
-    expect(resolveSubcommand(DATA_SUBCOMMANDS, "blob-get")).toBe("blob-get");
+    expect(pickOneOf(PERMIT_SUBCOMMANDS, "list")).toBe("list");
+    expect(pickOneOf(DATA_SUBCOMMANDS, "blob-get")).toBe("blob-get");
     for (const bad of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
-      expect(resolveSubcommand(PERMIT_SUBCOMMANDS, bad)).toBeUndefined();
-      expect(resolveSubcommand(DATA_SUBCOMMANDS, bad)).toBeUndefined();
+      expect(pickOneOf(PERMIT_SUBCOMMANDS, bad)).toBeUndefined();
+      expect(pickOneOf(DATA_SUBCOMMANDS, bad)).toBeUndefined();
     }
```

#### DELETE `packages/sdk/src/jcs.core.ts`
#### DELETE `packages/sdk/src/hmac.core.ts`

#### `packages/sdk/src/schema.core.ts`
```diff
 const PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
 const EMPTY_META: SchemaMeta = Object.freeze({});
-const fail = (msg: string): never => {
+export const fail = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg);
 };
+export const once = <T>(curr: T | undefined, label: string, next: T): T =>
+  curr === undefined ? next : fail(`${label} already configured`);
```

#### `packages/sdk/src/cell-runtime.core.ts`
```diff
   type TurnContextWire,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type ViewFenceSpec,
-  type ViewFenceWindow,
-  createCapcliError,
+  assertStrictJcs,
+  decodePreconditionCore,
+  decodeViewFenceWindowCore,
+  deriveTurnUuidCore,
   isPlainObject,
-  optStr,
   parseSignalTarget,
+  pickOneOf,
   reqNum,
   reqStr,
-  reqStrArr,
 } from "@capcli/protocol";
-import type { SignalPrecondition } from "@capcli/protocol";
 import type { TurnViewData } from "@capcli/protocol";
 import { flattenEffects } from "./effects.core.js";
-import { deriveTurnUuidCore } from "./hmac.core.js";
-import { assertStrictJcsCore } from "./jcs.core.js";
-import { assertNonEmptyCore, assertSafeEntityIdCore } from "./schema.core.js";
+import { assertNonEmptyCore, assertSafeEntityIdCore, fail } from "./schema.core.js";
 
 export type HandlerFnT = (input: never) => object | JcsValue | undefined;
 
-export const fail = (msg: string): never => {
-  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
-};
-
-export const once = <T>(curr: T | undefined, label: string, next: T): T =>
-  curr === undefined ? next : fail(`${label} already configured`);
-
-const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && TAINT_VALUES.some((t) => t === v);
+const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;
 
 export const reqObj = (v: JcsValue | undefined, label: string): JcsObject => (isPlainObject(v) ? v : fail(`${label} must be plain object`));
 
 export const reqArrObj = (v: JcsValue | undefined, label: string): readonly JcsObject[] =>
   Array.isArray(v) ? v.map((item) => reqObj(item, `${label}[]`)) : fail(`${label} must be array`);
 
-const optStrArr = (rec: JcsObject, k: string): readonly string[] | undefined => (rec[k] === undefined ? undefined : reqStrArr(rec, k));
-
-const parseWindow = (raw: JcsValue | undefined, label: string): ViewFenceWindow | undefined => {
-  if (raw === undefined) return undefined;
-  const w = reqObj(raw, label);
-  const key_cell = optStr(w, "key_cell");
-  const after_key = optStr(w, "after_key");
-  const cut_key = optStr(w, "cut_key");
-  const fields = optStrArr(w, "fields");
-  return Object.freeze({
-    ...(key_cell !== undefined ? { key_cell } : {}),
-    ...(after_key !== undefined ? { after_key } : {}),
-    ...(cut_key !== undefined ? { cut_key } : {}),
-    ...(fields !== undefined ? { fields } : {}),
-  });
-};
-
-const cleanPrecondition = (p: SignalPrecondition): SignalPrecondition => {
-  if (p.expected_epoch !== undefined && (!Number.isInteger(p.expected_epoch) || p.expected_epoch < 0))
-    return fail("expected_epoch must be non-negative int");
-  const vf =
-    p.view_fence !== undefined
-      ? Object.freeze({
-          view_id: assertNonEmptyCore(p.view_fence.view_id, "view_fence.view_id"),
-          params: reqObj(assertStrictJcsCore(p.view_fence.params), "view_fence.params"),
-          expected_result_sha256: assertNonEmptyCore(p.view_fence.expected_result_sha256, "view_fence.expected_result_sha256"),
-          ...(p.view_fence.window !== undefined
-            ? { window: parseWindow(assertStrictJcsCore(p.view_fence.window), "view_fence.window") }
-            : {}),
-        })
-      : undefined;
-  return Object.freeze({
-    ...(p.expected_epoch !== undefined ? { expected_epoch: p.expected_epoch } : {}),
-    ...(vf !== undefined ? { view_fence: vf } : {}),
-  });
-};
-
 const parseTurnContext = (raw: JcsValue | undefined): TurnContextWire => {
@@
       const entry = reqObj(v, `prefetched_views.${slot}`);
-      const window = parseWindow(entry["window"], `prefetched_views.${slot}.window`);
+      const window =
+        entry["window"] !== undefined ? decodeViewFenceWindowCore(entry["window"], `prefetched_views.${slot}.window`) : undefined;
@@
       return Object.freeze({
         kind: "Send",
         target: resolved,
-        payload: assertStrictJcsCore(payload),
+        payload: assertStrictJcs(payload),
         ...(opts?.deliverAt !== undefined ? { deliver_at: opts.deliverAt } : {}),
         ...(opts?.replyTo !== undefined ? { reply_to: routeSelf(opts.replyTo) } : {}),
         ...(opts?.cancelKey !== undefined ? { cancel_key: assertNonEmptyCore(opts.cancelKey, "cancelKey") } : {}),
         ...(opts?.dedupKey !== undefined ? { dedup_key: assertNonEmptyCore(opts.dedupKey, "dedupKey") } : {}),
-        ...(opts?.precondition !== undefined ? { precondition: cleanPrecondition(opts.precondition) } : {}),
+        ...(opts?.precondition !== undefined
+          ? { precondition: decodePreconditionCore(assertStrictJcs(opts.precondition), "precondition", { requireSha64: false }) }
+          : {}),
       });
@@
       mutate: (nextState: JcsValue | object) =>
         manifest.concurrency.mode === "stateless"
           ? fail("stateless cell cannot mutate")
-          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcsCore(nextState) }),
+          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcs(nextState) }),
@@
       io: (resourceId: string, op: string, request: JcsValue | object, replyTo: string) =>
         Object.freeze({
           kind: "Io",
           resource_id: assertSafeEntityIdCore(resourceId, "io resourceId"),
           op: assertSafeEntityIdCore(op, "io op"),
-          request: assertStrictJcsCore(request),
+          request: assertStrictJcs(request),
           reply_to: routeSelf(replyTo),
         }),
```

#### `packages/sdk/src/cell-builder.core.ts`
```diff
   ON_MAX_ATTEMPTS_MODES,
   type PrefetchBindingSpec,
   type SchemaDef,
   TAINT_VALUES,
   type TransitionPair,
+  assertStrictJcs,
+  pickOneOf,
 } from "@capcli/protocol";
 import type { CellBuildPhase, EmptyViews, InitialCellPhase } from "./builder.phase.types.js";
 import type { CellModeOptions } from "./builder.types.js";
 import type { CellBuilder, CellLimitsInput, StateConfigBuilder } from "./builder.types.js";
-import { type HandlerFnT, buildHandle, fail, once, reqArrObj } from "./cell-runtime.core.js";
+import { type HandlerFnT, buildHandle, reqArrObj } from "./cell-runtime.core.js";
 import { flattenEffects } from "./effects.core.js";
-import { assertStrictJcsCore } from "./jcs.core.js";
 import { immutablePropCore } from "./resource.core.js";
-import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core.js";
+import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail, once } from "./schema.core.js";
 import { type UpcastStep, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";
 
-const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => EFFECT_KINDS.some((v) => v === k);
+const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => pickOneOf(EFFECT_KINDS, k) !== undefined;
@@
-const isTaintValue = (v: JcsValue | undefined): v is "clean" | "untrusted" => typeof v === "string" && TAINT_VALUES.some((t) => t === v);
+const isTaintValue = (v: JcsValue | undefined): v is "clean" | "untrusted" =>
+  typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;
@@
-              Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcsCore(v.items), `fixture.${raw.name}.${slot}.items`)) }),
+              Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcs(v.items), `fixture.${raw.name}.${slot}.items`)) }),
@@
     message: assertNonEmptyCore(raw.message, `fixture ${raw.name} message`),
-    state: raw.state === null ? null : assertStrictJcsCore(raw.state),
-    payload: assertStrictJcsCore(raw.payload),
+    state: raw.state === null ? null : assertStrictJcs(raw.state),
+    payload: assertStrictJcs(raw.payload),
@@
       return makeStateBuilder<TState>({
         ...cfg,
-        upcasts: Object.freeze([...cfg.upcasts, { fromVer, upcast: (v) => assertStrictJcsCore(Reflect.apply(fn, undefined, [v])) }]),
+        upcasts: Object.freeze([...cfg.upcasts, { fromVer, upcast: (v) => assertStrictJcs(Reflect.apply(fn, undefined, [v])) }]),
       });
```

#### `packages/sdk/src/resource.core.ts`
```diff
 import {
-  AUTH_TYPES,
-  DELIVERY_MODES,
-  type EndpointRef,
-  HTTP_METHODS,
   type HttpTransportSpec,
   type JcsValue,
   type OpenApiLockSpec,
   type ResourceOpSpec,
   type ResourceSpec,
   type VaultRef,
-  WEBHOOK_SCHEMES,
   type WebhookSpec,
-  assertSha256Hex,
-  createCapcliError,
-  parseSignalTarget,
+  assertStrictJcs,
+  isVaultRef,
+  validateResourceSpecCore,
 } from "@capcli/protocol";
-import { assertStrictJcsCore } from "./jcs.core.js";
 import type {
   InferOpReq,
   InferOpRes,
   InitialResourcePhase,
   ResourceBuildPhase,
   ResourceBuilder,
   ResourceOpInput,
 } from "./resource-scenario.types.js";
-import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core.js";
+import { assertSafeEntityIdCore, fail, once } from "./schema.core.js";
 
 interface ResourceState {
   readonly http?: HttpTransportSpec;
   readonly openapi_lock?: OpenApiLockSpec;
   readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
   readonly webhook?: WebhookSpec;
   readonly webhookRefs: readonly VaultRef[];
 }
 
-const fail = (msg: string): never => {
-  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
-};
-const once = <T>(curr: T | undefined, label: string, next: T): T => (curr === undefined ? next : fail(`${label} already configured`));
-const isVaultRef = (v: string): v is VaultRef => v.startsWith("vault://") && v.length > 8;
 const isResourceOpInput = (v: object | null): v is ResourceOpInput<JcsValue, JcsValue> =>
   v !== null &&
   Object.hasOwn(v, "method") &&
   Object.hasOwn(v, "path") &&
   Object.hasOwn(v, "delivery") &&
   Object.hasOwn(v, "req") &&
   Object.hasOwn(v, "res");
-const isEndpointRef = (v: string): v is EndpointRef => v.startsWith("endpoint://") && v.length > 11;
 const assertVaultRef = (v: string): VaultRef => (isVaultRef(v) ? v : fail(`invalid vaultRef ${v}`));
 export const immutablePropCore = (value: object): PropertyDescriptor => ({ value, enumerable: true, writable: false, configurable: false });
 
-const normalizeHttp = (spec: HttpTransportSpec): HttpTransportSpec => {
-  if (!isEndpointRef(spec.baseUrlRef)) return fail(`invalid baseUrlRef ${spec.baseUrlRef}`);
-  if (!AUTH_TYPES.includes(spec.auth.type)) return fail(`invalid auth type ${spec.auth.type}`);
-  return Object.freeze({
-    baseUrlRef: spec.baseUrlRef,
-    auth: Object.freeze({ type: spec.auth.type, vaultRef: assertVaultRef(spec.auth.vaultRef) }),
-    rateLimit: Object.freeze({
-      callsPerMin: assertPosIntCore(spec.rateLimit.callsPerMin, "callsPerMin"),
-      callsPerMonth: assertPosIntCore(spec.rateLimit.callsPerMonth, "callsPerMonth"),
-    }),
-  });
-};
-const normalizeLock = (spec: OpenApiLockSpec): OpenApiLockSpec =>
-  !Array.isArray(spec.ops) || spec.ops.length === 0
-    ? fail("openapiLock ops must be non-empty")
-    : Object.freeze({
-        specSha256: assertSha256Hex(spec.specSha256),
-        ops: Object.freeze([...new Set(spec.ops.map((op) => assertSafeEntityIdCore(op, "openapiLock op")))]),
-      });
+const freezeHttp = (spec: HttpTransportSpec): HttpTransportSpec =>
+  Object.freeze({
+    baseUrlRef: spec.baseUrlRef,
+    auth: Object.freeze({ type: spec.auth.type, vaultRef: assertVaultRef(spec.auth.vaultRef) }),
+    rateLimit: Object.freeze({ callsPerMin: spec.rateLimit.callsPerMin, callsPerMonth: spec.rateLimit.callsPerMonth }),
+  });
+const freezeLock = (spec: OpenApiLockSpec): OpenApiLockSpec =>
+  Object.freeze({ specSha256: spec.specSha256, ops: Object.freeze([...new Set(spec.ops)]) });
 const normalizeOps = <
   const TOps extends { readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>> },
 >(
   ops: TOps,
 ): Readonly<Record<string, ResourceOpSpec>> => {
   const entries = Object.entries(ops);
   if (entries.length === 0) return fail("resource requires at least one operation");
   return Object.freeze(
     Object.fromEntries(
       entries.map(([name, rawOp]): readonly [string, ResourceOpSpec] => {
         if (typeof rawOp !== "object" || rawOp === null || !isResourceOpInput(rawOp)) return fail(`invalid operation ${name}`);
-        const op = rawOp;
-        assertSafeEntityIdCore(name, "resource op");
-        if (!HTTP_METHODS.includes(op.method)) return fail(`invalid http method ${op.method} on ${name}`);
-        if (typeof op.path !== "string" || !op.path.startsWith("/") || op.path.includes("\0")) return fail(`invalid path on ${name}`);
-        if (!DELIVERY_MODES.includes(op.delivery)) return fail(`invalid delivery mode ${op.delivery} on ${name}`);
-        if (op.idempotencyHeader !== undefined) assertNonEmptyCore(op.idempotencyHeader, `${name}.idempotencyHeader`);
-        if (!op.req?.node || !op.res?.node) return fail(`missing req/res schema on ${name}`);
+        if (!rawOp.req?.node || !rawOp.res?.node) return fail(`missing req/res schema on ${name}`);
         return [
           name,
           Object.freeze({
-            method: op.method,
-            path: op.path,
-            delivery: op.delivery,
-            req: op.req.node,
-            res: op.res.node,
-            ...(op.idempotencyHeader !== undefined ? { idempotencyHeader: op.idempotencyHeader } : {}),
-            ...(op.simMock !== undefined ? { simMock: assertStrictJcsCore(op.simMock) } : {}),
+            method: rawOp.method,
+            path: rawOp.path,
+            delivery: rawOp.delivery,
+            req: rawOp.req.node,
+            res: rawOp.res.node,
+            ...(rawOp.idempotencyHeader !== undefined ? { idempotencyHeader: rawOp.idempotencyHeader } : {}),
+            ...(rawOp.simMock !== undefined ? { simMock: assertStrictJcs(rawOp.simMock) } : {}),
           }),
         ];
       }),
     ),
   );
 };
-const normalizeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
-  assertNonEmptyCore(spec.signatureHeader, "webhook signatureHeader");
-  if (!WEBHOOK_SCHEMES.includes(spec.scheme)) return fail(`invalid webhook scheme ${spec.scheme}`);
-  if (!Number.isFinite(spec.toleranceSeconds) || spec.toleranceSeconds <= 0) return fail("webhook toleranceSeconds must be > 0");
-  if (parseSignalTarget(spec.target).kind !== "cell") return fail("webhook target must be a cell message");
-  if ((spec.scopeKey !== undefined) === (spec.scopeKeyFrom !== undefined))
-    return fail("webhook requires exactly one of scopeKey or scopeKeyFrom");
-  if (spec.scopeKey !== undefined && assertNonEmptyCore(spec.scopeKey, "webhook scopeKey") === "*")
-    return fail("webhook scopeKey cannot be wildcard");
-  if (spec.scopeKeyFrom !== undefined) assertNonEmptyCore(spec.scopeKeyFrom, "webhook scopeKeyFrom");
-  if (spec.partitionKeyFrom !== undefined) assertNonEmptyCore(spec.partitionKeyFrom, "webhook partitionKeyFrom");
+const freezeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
   const single = typeof spec.vaultRef === "string" ? assertVaultRef(spec.vaultRef) : undefined;
   const refs =
     single !== undefined
       ? [single]
       : Array.isArray(spec.vaultRef) && spec.vaultRef.length > 0
         ? Object.freeze(spec.vaultRef.map(assertVaultRef))
         : fail("webhook vaultRef must be vault:// string or non-empty array");
-  const payloadMap =
-    spec.payloadMap !== undefined
-      ? Object.freeze(
-          Object.fromEntries(
-            Object.entries(spec.payloadMap).map(([k, v]): readonly [string, string] => [
-              assertNonEmptyCore(k, "payloadMap key"),
-              assertNonEmptyCore(v, "payloadMap value"),
-            ]),
-          ),
-        )
-      : undefined;
+  const payloadMap = spec.payloadMap !== undefined ? Object.freeze({ ...spec.payloadMap }) : undefined;
   const base = {
     signatureHeader: spec.signatureHeader,
     scheme: spec.scheme,
     vaultRef: single ?? refs,
     toleranceSeconds: spec.toleranceSeconds,
     target: spec.target,
     ...(spec.partitionKeyFrom !== undefined ? { partitionKeyFrom: spec.partitionKeyFrom } : {}),
     ...(payloadMap !== undefined ? { payloadMap } : {}),
   };
   const webhook: WebhookSpec =
     spec.scopeKey !== undefined
       ? { ...base, scopeKey: spec.scopeKey }
       : spec.scopeKeyFrom !== undefined
         ? { ...base, scopeKeyFrom: spec.scopeKeyFrom }
         : fail("webhook requires scopeKey or scopeKeyFrom");
   return { webhook: Object.freeze(webhook), refs };
 };
 const buildSpec = (id: string, state: ResourceState): ResourceSpec => {
   if (state.http === undefined) return fail(`resource ${id} missing .http()`);
   if (state.operations === undefined) return fail(`resource ${id} missing .operations()`);
   if (state.openapi_lock !== undefined) {
     const locked = new Set(state.openapi_lock.ops);
     const unlocked = Object.keys(state.operations).find((op) => !locked.has(op));
     if (unlocked !== undefined) return fail(`operation ${id}.${unlocked} not in openapiLock`);
   }
   const vault_refs = Object.freeze([...new Set<VaultRef>([state.http.auth.vaultRef, ...state.webhookRefs])].sort());
-  return Object.freeze({
+  const spec: ResourceSpec = Object.freeze({
     id,
     http: state.http,
     operations: state.operations,
     vault_refs,
     ...(state.openapi_lock !== undefined ? { openapi_lock: state.openapi_lock } : {}),
     ...(state.webhook !== undefined ? { webhook: state.webhook } : {}),
   });
+  validateResourceSpecCore(spec);
+  return spec;
 };
 const makeBuilder = <TPhase extends ResourceBuildPhase>(id: string, state: ResourceState): ResourceBuilder<TPhase> =>
   Object.create(null, {
     http: immutablePropCore((spec: HttpTransportSpec) =>
-      makeBuilder(id, { ...state, http: once(state.http, "http", normalizeHttp(spec)) }),
+      makeBuilder(id, { ...state, http: once(state.http, "http", freezeHttp(spec)) }),
     ),
     openapiLock: immutablePropCore((spec: OpenApiLockSpec) =>
-      makeBuilder(id, { ...state, openapi_lock: once(state.openapi_lock, "openapiLock", normalizeLock(spec)) }),
+      makeBuilder(id, { ...state, openapi_lock: once(state.openapi_lock, "openapiLock", freezeLock(spec)) }),
     ),
     operations: immutablePropCore(
       <const TOps extends { readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>> }>(
         ops: TOps,
       ) => makeBuilder(id, { ...state, operations: once(state.operations, "operations", normalizeOps(ops)) }),
     ),
     webhook: immutablePropCore((spec: WebhookSpec) => {
       if (state.webhook !== undefined) return fail("webhook already configured");
-      const next = normalizeWebhook(spec);
+      const next = freezeWebhook(spec);
       return makeBuilder(id, { ...state, webhook: next.webhook, webhookRefs: next.refs });
     }),
     build: immutablePropCore(() => buildSpec(id, state)),
   });
```

#### `packages/sdk/src/upcast.core.ts`
```diff
   type UpcastInputEnvelope,
   type UpcastOutputEnvelope,
   type UpcastStepFn,
+  assertStrictJcs,
   createCapcliError,
   optStr,
   reqNum,
 } from "@capcli/protocol";
 import type { MessageUpcastStep } from "./builder.phase.types.js";
-import { fail, reqObj } from "./cell-runtime.core.js";
-import { assertStrictJcsCore } from "./jcs.core.js";
-import { assertPosIntCore } from "./schema.core.js";
+import { reqObj } from "./cell-runtime.core.js";
+import { assertPosIntCore, fail } from "./schema.core.js";
@@
-  return steps.reduce((curr, step) => (step.fromVer >= fromVer ? step.upcast(curr) : curr), assertStrictJcsCore(value));
+  return steps.reduce((curr, step) => (step.fromVer >= fromVer ? step.upcast(curr) : curr), assertStrictJcs(value));
@@
-    const upcast: UpcastStepFn = (value) => assertStrictJcsCore(Reflect.apply(fn, undefined, [value]));
+    const upcast: UpcastStepFn = (value) => assertStrictJcs(Reflect.apply(fn, undefined, [value]));
@@
-  if (input.from_ver === input.to_ver) return { value: assertStrictJcsCore(input.value) };
+  if (input.from_ver === input.to_ver) return { value: assertStrictJcs(input.value) };
   if (input.kind === "state")
-    return { value: assertStrictJcsCore(cellModule.upcastState ? cellModule.upcastState(input.from_ver, input.value) : input.value) };
+    return { value: assertStrictJcs(cellModule.upcastState ? cellModule.upcastState(input.from_ver, input.value) : input.value) };
   return {
-    value: assertStrictJcsCore(
+    value: assertStrictJcs(
       cellModule.upcastSignal ? cellModule.upcastSignal(input.message ?? "", input.from_ver, input.value) : input.value,
     ),
   };
```

#### `packages/sdk/src/runner.wire.ts`
```diff
-import type { BuiltCellModule } from "@capcli/protocol";
+import { type BuiltCellModule, canonicalizeJcs, parseJcs } from "@capcli/protocol";
 import { executeWorkerTurnCore } from "./cell-runtime.core.js";
-import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core.js";
 import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter.js";
 import { executeWorkerUpcastCore } from "./upcast.core.js";
 
 export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
-  const parsed = parseJcsCore(rawInput);
+  const parsed = parseJcs(rawInput);
   const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
-  return canonicalizeJcsCore(result);
+  return canonicalizeJcs(result);
 }
```

#### `packages/sdk/src/dsl.wire.ts`
```diff
-import type { JcsObject, JcsValue } from "@capcli/protocol";
 import type { EmptyViews, InitialCellPhase } from "./builder.phase.types.js";
 import type { CellBuilder, SchemaDsl } from "./builder.types.js";
 import { createCellBuilderCore } from "./cell-builder.core.js";
-import { hmacSha256HexAdapter, sha256HexAdapter } from "./crypto.adapter.js";
-import { deriveTurnUuidCore } from "./hmac.core.js";
-import { assertStrictJcsCore, canonicalizeJcsCore, isJcsObjectValueCore, parseJcsCore } from "./jcs.core.js";
+import { sha256HexAdapter } from "./crypto.adapter.js";
 import type { ResourceBuilder, ScenarioBuilder } from "./resource-scenario.types.js";
 import { createResourceBuilderCore } from "./resource.core.js";
 import { createScenarioBuilderCore } from "./scenario.core.js";
 import { createSchemaCompositeCore, createSchemaNodeCore } from "./schema.core.js";
@@
 export function scenario(id: string): ScenarioBuilder {
   return createScenarioBuilderCore(id);
 }
-
-export function canonicalizeJcs(value: JcsValue): string {
-  return canonicalizeJcsCore(value);
-}
-
-export function parseJcs(raw: string): JcsValue {
-  return parseJcsCore(raw);
-}
-
-export function assertStrictJcs(value: JcsValue | object): JcsValue {
-  return assertStrictJcsCore(value);
-}
-
-export function sha256Hex(data: string): string {
-  return sha256HexAdapter(data);
-}
-
-export function hmacSha256Hex(key: string, message: string): string {
-  return hmacSha256HexAdapter(key, message);
-}
-
-export function deriveTurnUuid(permitId: string, signalId: string, opSeq: number): string {
-  return deriveTurnUuidCore(permitId, signalId, opSeq, sha256HexAdapter);
-}
-
-export function isJcsObject(value: JcsValue | undefined | null): value is JcsObject {
-  return isJcsObjectValueCore(value);
-}
```

#### `packages/sdk/src/crypto.adapter.ts`
```diff
-import { createHash, createHmac } from "node:crypto";
+import { createHash } from "node:crypto";
 
 export const sha256HexAdapter = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
-export const hmacSha256HexAdapter = (key: string, message: string): string =>
-  createHmac("sha256", key).update(message, "utf8").digest("hex");
```

#### `packages/sdk/src/index.ts`
```diff
-export {
-  assertStrictJcs,
-  canonicalizeJcs,
-  cell,
-  deriveTurnUuid,
-  hmacSha256Hex,
-  isJcsObject,
-  parseJcs,
-  resource,
-  s,
-  scenario,
-  sha256Hex,
-} from "./dsl.wire.js";
+export { cell, resource, s, scenario } from "./dsl.wire.js";
```

*(Say "next" for Part 2/5 — `@capcli/engine` cores & package decoupling.)*

### Part 2/5 — `@capcli/engine` cores & package decoupling

#### `packages/engine/package.json`
```diff
   "dependencies": {
-    "@capcli/protocol": "workspace:*",
-    "@capcli/sdk": "workspace:*"
+    "@capcli/protocol": "workspace:*"
   },
```

#### `packages/engine/src/driver.types.ts`
```diff
 import type {
+  CapcliDomainError,
   CellConcurrency,
   CellMode,
   CellStateUpgrade,
   ClockFn,
+  Culprit,
+  DiagnosticCode,
   FullCutoverCommitInput,
@@
 export type IoSettleStatus = "done" | "failed" | "ambiguous";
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
```

#### `packages/engine/src/isolation.adapter.ts`
```diff
 import { existsSync, readFileSync, statSync } from "node:fs";
-import { CapcliDomainError, type Culprit, type DiagnosticCode, type IsolationLevel } from "@capcli/protocol";
+import { type IsolationLevel, extractErrCode } from "@capcli/protocol";
 
 export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
   if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
   try {
     if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
       return "host-confined";
     }
     if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
       return "host-confined";
     }
   } catch (err) {
-    if (errCodeOf(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
+    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
   }
   return "cooperative";
 }
-
-export interface FaultInfo {
-  readonly code: DiagnosticCode;
-  readonly culprit: Culprit;
-  readonly reason: string;
-  readonly domainError: CapcliDomainError | null;
-}
-
-export function extractFaultInfoAdapter(err: CapcliDomainError | Error | null | undefined): FaultInfo {
-  if (err instanceof CapcliDomainError) {
-    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
-  }
-  return {
-    code: "E_WORKER_CRASH",
-    culprit: "cell",
-    reason: err instanceof Error ? err.message : String(err),
-    domainError: null,
-  };
-}
-
-const errCodeOf = (err: object | null | undefined): string | null => {
-  if (err === null || err === undefined) return null;
-  const value = Object.getOwnPropertyDescriptor(err, "code")?.value;
-  return typeof value === "string" ? value : null;
-};
```

#### `packages/engine/src/sqlite-row.core.ts`
```diff
   RUNTIME_ENVS,
   type RuntimeEnv,
   SIGNAL_STATUSES,
   type SignalPriority,
   type SignalStatus,
   TAINT_VALUES,
   type Taint,
   createCapcliError,
+  pickOneOf,
 } from "@capcli/protocol";
@@
-export function decodeCountRow(row: CountSqlRow | null): number {
-  return row === null ? 0 : row.cnt;
-}
-
 export interface PermitSqlRow {
@@
 const enumOf = <T extends string>(values: readonly T[], v: string, label: string): T => {
-  const hit = values.find((x) => x === v);
+  const hit = pickOneOf(values, v);
   if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} ${v}`, "engine");
   return hit;
 };
 const reqTaint = (v: string): Taint => enumOf(TAINT_VALUES, v, "taint");
 const reqPrincipal = (v: string): Principal => enumOf(PRINCIPALS, v, "principal");
 const reqCellStatus = (v: string): CellStatus => enumOf(CELL_STATUSES, v, "cell status");
 const reqSignalStatus = (v: string): SignalStatus => enumOf(SIGNAL_STATUSES, v, "signal status");
 const reqOutboxStatus = (v: string): IoOutboxStatus => enumOf(IO_OUTBOX_STATUSES, v, "io_outbox status");
 const reqPendingApplyStatus = (v: string): PendingApplyStatus => enumOf(PENDING_APPLY_STATUSES, v, "pending_applies status");
 const reqRuntimeEnv = (v: string): RuntimeEnv => enumOf(RUNTIME_ENVS, v, "env");
 const reqChangeClass = (v: string): ChangeClass => enumOf(CHANGE_CLASSES, v, "change_class");
-const reqPriority = (v: string): SignalPriority => enumOf(SIGNAL_PRIORITIES, v, "signal priority");
+export const reqSignalPriority = (v: string): SignalPriority => enumOf(SIGNAL_PRIORITIES, v, "signal priority");
@@
-const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
-
-/** Pure base64 encoding (used by pure cores that must not import node:crypto). */
-export function encodeBase64PureCore(bytes: Uint8Array): string {
-  let out = "";
-  for (let i = 0; i < bytes.byteLength; i += 3) {
-    const b0 = bytes[i] ?? 0;
-    const b1 = i + 1 < bytes.byteLength ? (bytes[i + 1] ?? 0) : 0;
-    const b2 = i + 2 < bytes.byteLength ? (bytes[i + 2] ?? 0) : 0;
-    const has1 = i + 1 < bytes.byteLength;
-    const has2 = i + 2 < bytes.byteLength;
-    out += B64_ALPHABET[b0 >> 2] ?? "";
-    out += B64_ALPHABET[((b0 & 0x03) << 4) | (has1 ? b1 >> 4 : 0)] ?? "";
-    out += has1 ? (B64_ALPHABET[((b1 & 0x0f) << 2) | (has2 ? b2 >> 6 : 0)] ?? "") : "=";
-    out += has2 ? (B64_ALPHABET[b2 & 0x3f] ?? "") : "=";
-  }
-  return out;
-}
-
 export function decodePermitRow(row: PermitSqlRow): PermitRow {
@@
-    priority: reqPriority(row.priority),
+    priority: reqSignalPriority(row.priority),
@@
 export function decodeJournalRow(row: JournalSqlRow): JournalRow {
-  const outcome = JOURNAL_OUTCOMES.find((o) => o === row.outcome);
-  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
+  const outcome = enumOf(JOURNAL_OUTCOMES, row.outcome, "journal outcome");
```

#### `packages/engine/src/json-schema.core.ts`
```diff
-import type { JcsObject, JcsValue, SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";
+import { type JcsValue, type SchemaNode, type SchemaPrimitiveKind, isPlainObject } from "@capcli/protocol";
 
 const IO_REPLY_KEYS = new Set(["ok", "data", "error_code", "http_status", "io_id"]);
-const isPlain = (v: JcsValue): v is JcsObject => {
-  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
-  const p = Object.getPrototypeOf(v);
-  return p === Object.prototype || p === null;
-};
 const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: JcsValue) => boolean>> = {
@@
     case "object": {
-      if (!isPlain(value)) return [`${path}: expected object`];
+      if (!isPlainObject(value)) return [`${path}: expected object`];
@@
     case "io_reply": {
-      if (!isPlain(value)) return [`${path}: expected io_reply object`];
+      if (!isPlainObject(value)) return [`${path}: expected io_reply object`];
```

#### `packages/engine/src/privacy.core.ts`
```diff
-import { DIAGNOSTIC_CODE_SECRET_LEAK, type JcsValue, type SchemaNode, createCapcliError } from "@capcli/protocol";
-import { hmacSha256Hex } from "@capcli/sdk";
-import { encodeBase64PureCore } from "./sqlite-row.core";
+import {
+  DIAGNOSTIC_CODE_SECRET_LEAK,
+  type HmacFn,
+  type JcsValue,
+  type SchemaNode,
+  canonicalizeJcs,
+  createCapcliError,
+  encodeBase64PureCore,
+  isPlainObject,
+} from "@capcli/protocol";
 
 const MIN_SECRET_SCAN_LEN = 8;
 
@@
   if (schema.kind === "array" && Array.isArray(value)) return value.map((item) => redactSecretsInner(item, schema.items));
-  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
+  if (schema.kind === "object" && isPlainObject(value)) {
     return Object.fromEntries(
       Object.entries(value).map(([k, v]) => [
         k,
         redactSecretsInner(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null),
       ]),
     );
   }
   return value;
 }
 
-const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string): JcsValue => {
+const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string, hmac: HmacFn): JcsValue => {
   if (schema === null || value === null) return value;
   if (schema.meta.pii) {
-    const h = hmacSha256Hex(seed, `${path}\0${JSON.stringify(value)}`);
+    const h = hmac(seed, `${path}\0${canonicalizeJcs(value)}`);
     if (typeof value === "string") return `pii_${h.slice(0, 12)}`;
     if (typeof value === "number") return Number.parseInt(h.slice(0, 8), 16) % 1_000_000;
     if (typeof value === "boolean") return (Number.parseInt(h.slice(0, 2), 16) & 1) === 1;
     return value;
   }
   if (schema.kind === "optional" || schema.kind === "nullable") return synthAt(value, schema.inner, seed, path, hmac);
-  if (schema.kind === "array" && Array.isArray(value)) return value.map((item, i) => synthAt(item, schema.items, seed, `${path}[${i}]`));
-  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
+  if (schema.kind === "array" && Array.isArray(value))
+    return value.map((item, i) => synthAt(item, schema.items, seed, `${path}[${i}]`, hmac));
+  if (schema.kind === "object" && isPlainObject(value)) {
     return Object.fromEntries(
       Object.entries(value).map(([k, v]) => [
         k,
-        synthAt(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null, seed, `${path}.${k}`),
+        synthAt(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null, seed, `${path}.${k}`, hmac),
       ]),
     );
   }
   return value;
 };
 
-export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string): JcsValue => synthAt(value, schema, seed, "$");
+export const synthesizePiiCore = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
+  synthAt(value, schema, seed, "$", hmac);
```

#### `packages/engine/src/permit.core.ts`
```diff
 import {
+  AWAITING_APPROVAL_STATUS,
   type AuthenticatedPermit,
   FROZEN_LIMITS,
   type JcsObject,
@@
   type RuntimeEnv,
   type Taint,
+  canonicalizeJcs,
   createCapcliError,
+  isJcsObject,
+  parseJcs,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { CellRow, PermitRow } from "./store.types";
 
+export function parseRightsJsonCore(rightsJson: string): readonly string[] {
+  const parsed = parseJcs(rightsJson);
+  if (!Array.isArray(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights_json", "engine");
+  }
+  return parsed;
+}
@@
   const active = assertPermitRowActiveCore(row, "permit", nowMs);
-  const parsedRights = parseJcs(active.rights_json);
-  if (!Array.isArray(parsedRights) || !parsedRights.every((r): r is string => typeof r === "string")) {
-    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt rights_json on ${active.id}`, "engine");
-  }
+  const parsedRights = parseRightsJsonCore(active.rights_json);
@@
-      rights_json: JSON.stringify([...input.rights]),
+      rights_json: canonicalizeJcs([...input.rights]),
@@
     const state = parseJcs(cell.json_state);
-    if (!isJcsObject(state) || state["status"] !== "awaiting_approval") continue;
+    if (!isJcsObject(state) || state["status"] !== AWAITING_APPROVAL_STATUS) continue;
@@
       ([name, spec]) =>
         name === "approve" ||
-        (entry.transitions[name] ?? spec.transitions ?? []).some(([from, to]) => from === "awaiting_approval" && to === "approved"),
+        (entry.transitions[name] ?? spec.transitions ?? []).some(([from, to]) => from === AWAITING_APPROVAL_STATUS && to === "approved"),
```

#### `packages/engine/src/mirror.core.ts`
```diff
-import { type MirrorHead, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
-import type { JcsObject } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import {
+  type JcsObject,
+  type MirrorHead,
+  assertSafeRelativePath,
+  canonicalizeJcs,
+  createCapcliError,
+  isJcsObject,
+  parseJcs,
+  reqNonEmptyStr,
+  reqNonNegInt,
+} from "@capcli/protocol";
@@
-const reqNonNegInt = (o: JcsObject, k: string): number => {
-  const v = o[k];
-  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || Object.is(v, -0))
-    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
-  return v;
-};
-const reqStr = (o: JcsObject, k: string): string => {
-  const v = o[k];
-  if (typeof v !== "string" || v.length === 0) throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
-  return v;
-};
-
-export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => new TextEncoder().encode(canonicalizeJcs(assertStrictJcs(head)));
+const mirrorField = <T>(fn: (o: JcsObject, k: string) => T, o: JcsObject, k: string): T => {
+  try {
+    return fn(o, k);
+  } catch {
+    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
+  }
+};
+
+export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => new TextEncoder().encode(canonicalizeJcs(head));
@@
   return {
-    epoch: reqNonNegInt(parsed, "epoch"),
-    holder_id: reqStr(parsed, "holder_id"),
-    gen: reqNonNegInt(parsed, "gen"),
-    wal_bytes: reqNonNegInt(parsed, "wal_bytes"),
-    base_key: reqStr(parsed, "base_key"),
-    heartbeat_ts: reqNonNegInt(parsed, "heartbeat_ts"),
+    epoch: mirrorField(reqNonNegInt, parsed, "epoch"),
+    holder_id: mirrorField(reqNonEmptyStr, parsed, "holder_id"),
+    gen: mirrorField(reqNonNegInt, parsed, "gen"),
+    wal_bytes: mirrorField(reqNonNegInt, parsed, "wal_bytes"),
+    base_key: mirrorField(reqNonEmptyStr, parsed, "base_key"),
+    heartbeat_ts: mirrorField(reqNonNegInt, parsed, "heartbeat_ts"),
   };
```

#### `packages/engine/src/io.core.ts`
```diff
 import {
+  CRLF_RE,
   type DiagnosticCode,
   type EndpointBinding,
+  type HmacFn,
   type HttpAuthSpec,
   type IoDeliveryMode,
   type IoExecutionResult,
   type IoReply,
   type JcsObject,
   type JcsValue,
   type ResourceSpec,
   type SimMode,
   assertSafeEgressUrlCore,
   createCapcliError,
+  encodeBase64PureCore,
   isBlockedIpCore,
+  isJcsObject,
+  parseJcs,
 } from "@capcli/protocol";
-import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
 import type { IoOutboxQuotaRecord } from "./driver.types";
-import { encodeBase64PureCore } from "./sqlite-row.core";
 
-const CRLF_RE = /[\r\n\0]/;
@@
 export function buildIoRequestHeadersCore(
   auth: HttpAuthSpec,
   secrets: Readonly<Record<string, string>>,
   idempotencyHeader: string | undefined,
   idempotencyKey: string,
+  hmacSha256Hex: HmacFn,
 ): Readonly<Record<string, string>> {
```

#### `packages/engine/src/webhook.core.ts`
```diff
-import { type JcsObject, type JcsValue, type WebhookScheme, createCapcliError, parseSignalTarget } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
+import {
+  type JcsObject,
+  type JcsValue,
+  type WebhookScheme,
+  createCapcliError,
+  getDotPath,
+  isJcsObject,
+  parseJcs,
+  parseSignalTarget,
+} from "@capcli/protocol";
@@
 const getPath = (obj: JcsObject, pathExpr: string): JcsValue | undefined => {
-  let cur: JcsValue = obj;
-  for (const seg of pathExpr.replace(/^\$\./, "").split(".")) {
-    if (seg === "__proto__" || !isJcsObject(cur) || !Object.hasOwn(cur, seg)) return undefined;
-    cur = cur[seg] ?? null;
-  }
-  return cur;
+  const hit = getDotPath(obj, pathExpr.replace(/^\$\./, ""));
+  return hit.found ? hit.value : undefined;
 };
```

#### `packages/engine/src/view.core.ts`
```diff
 import {
+  type HashFn,
   type JcsObject,
   type RegistryViewEntry,
   type ViewDefinition,
   type ViewEnvelope,
   type ViewPagination,
+  canonicalizeJcs,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeJcs, sha256Hex } from "@capcli/sdk";
@@
 export function computeViewResultHashCore(
   items: readonly JcsObject[],
   pagination: ViewPagination,
   volatileCols: readonly string[],
+  sha256Hex: HashFn,
 ): string {
@@
 export function assembleViewEnvelopeCore(
   def: ViewDefinition,
   items: readonly JcsObject[],
   pagination: ViewPagination,
   resultSha256: string,
   readEpoch: number,
   staleSnapshot: boolean,
+  sha256Hex: HashFn,
 ): ViewEnvelope {
```

#### `packages/engine/src/store.core.ts`
```diff
 import {
   ARCHIVE_MODES,
   DEFAULT_SYSTEM_LIMITS,
   ENTITY_ID_RE,
   FIELD_PATH_RE,
   type InstanceConfig,
   RUNTIME_ENVS,
   type RuntimeEnv,
   SIM_MODES,
   TOPOLOGY_MODES,
   createCapcliError,
+  isJcsObject,
+  parseJcs,
+  pickOneOf,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { HashFn } from "./driver.types";
@@
-  const env = findEnumMember(RUNTIME_ENVS, obj["env"]);
-  const topology = findEnumMember(TOPOLOGY_MODES, obj["topology_mode"]);
-  const archive = findEnumMember(ARCHIVE_MODES, obj["journal_archive_mode"]);
+  const env = typeof obj["env"] === "string" ? pickOneOf(RUNTIME_ENVS, obj["env"]) : undefined;
+  const topology = typeof obj["topology_mode"] === "string" ? pickOneOf(TOPOLOGY_MODES, obj["topology_mode"]) : undefined;
+  const archive = typeof obj["journal_archive_mode"] === "string" ? pickOneOf(ARCHIVE_MODES, obj["journal_archive_mode"]) : undefined;
   const simObj = obj["sim"];
-  const simMode = isJcsObject(simObj) ? findEnumMember(SIM_MODES, simObj["mode"]) : undefined;
+  const simMode = isJcsObject(simObj) && typeof simObj["mode"] === "string" ? pickOneOf(SIM_MODES, simObj["mode"]) : undefined;
@@
-const findEnumMember = <T extends string>(
-  members: readonly T[],
-  value: string | number | boolean | null | undefined | object,
-): T | undefined => (typeof value === "string" ? members.find((m) => m === value) : undefined);
```

#### `packages/engine/src/registry.core.ts`
```diff
   assertBundleSha64,
   createCapcliError,
+  isEndpointRef,
+  isJcsObject,
   isPlainObject,
+  isVaultRef,
+  optEnum,
   optNum,
   optStr,
+  parseJcs,
+  pickOneOf,
   reqBool,
   reqEnum,
   reqNonNegInt,
   reqPlainObj,
   reqStr,
   reqStrArr,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { EngineRegistry, EngineRegistryCell, EngineRegistryOp, EngineRegistryResource, EngineRegistryView } from "./driver.types";
@@
-const pick = <T extends string>(values: readonly T[], raw: string, label: string): T => {
-  const hit = values.find((v) => v === raw);
-  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} ${raw}`, "engine");
-  return hit;
-};
-const reqEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T => pick(values, reqEnum(rec, key, values), key);
-const optEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined => {
-  const raw = optStr(rec, key);
-  return raw === undefined ? undefined : pick(values, raw, key);
-};
 const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
@@
 const toVaultRef = (raw: string, label: string): VaultRef => {
-  if (!raw.startsWith("vault://") || raw.length <= 8) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
-  return `vault://${raw.slice(8)}`;
+  if (!isVaultRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
+  return raw;
 };
 const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
   const raw = reqStr(rec, key);
-  if (!raw.startsWith("endpoint://") || raw.length <= 11) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
-  return `endpoint://${raw.slice(11)}`;
+  if (!isEndpointRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
+  return raw;
 };
@@
 const reqPrimitive = (v: string): SchemaPrimitiveKind => {
-  const hit = SCHEMA_PRIMITIVES.find((p) => p === v);
+  const hit = pickOneOf(SCHEMA_PRIMITIVES, v);
   if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${v}`, "engine");
   return hit;
 };
@@
   const taint = optEnum(raw, "taint", TAINT_VALUES);
@@
-    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
-      const target = optStr(e, "target");
-      return { kind: reqEnumOf(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
-    }),
+    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
+      const target = optStr(e, "target");
+      return { kind: reqEnum(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
+    }),
```
*(Replace remaining `reqEnumOf(` → `reqEnum(` and `optEnumOf(` → `optEnum(` in `registry.core.ts`—same exact parameter order.)*

#### `packages/engine/src/worker.core.ts`
```diff
 import {
   type Effect,
   type JcsObject,
   type JcsValue,
-  type SignalPrecondition,
   type TurnOutputEnvelope,
   type UpcastOutputEnvelope,
-  type ViewFenceSpec,
-  type ViewFenceWindow,
   createCapcliError,
+  decodePreconditionCore,
+  isJcsObject,
+  optNum,
+  optStr,
+  reqNonEmptyStr,
 } from "@capcli/protocol";
-import { isJcsObject } from "@capcli/sdk";
 
 const failEffect = (msg: string): never => {
   throw createCapcliError("E_CONTRACT_VIOLATION", msg, "cell");
 };
-const reqNonEmptyStr = (o: JcsObject, k: string): string => {
-  const v = o[k];
-  return typeof v === "string" && v.length > 0 ? v : failEffect(`effect missing ${k}`);
-};
-const optStr = (o: JcsObject, k: string): string | undefined => {
-  const v = o[k];
-  if (v === undefined) return undefined;
-  return typeof v === "string" ? v : failEffect(`effect ${k} must be string`);
-};
-const optNum = (o: JcsObject, k: string): number | undefined => {
-  const v = o[k];
-  if (v === undefined) return undefined;
-  return typeof v === "number" && Number.isFinite(v) ? v : failEffect(`effect ${k} must be finite number`);
-};
+const cellField = <T>(fn: (o: JcsObject, k: string) => T, o: JcsObject, k: string): T => {
+  try {
+    return fn(o, k);
+  } catch (err) {
+    return failEffect(err instanceof Error ? err.message : String(err));
+  }
+};
 
 const EFFECT_DECODERS: Readonly<Record<string, (e: JcsObject) => Effect>> = {
@@
       kind: "Send",
-      target: reqNonEmptyStr(e, "target"),
+      target: cellField(reqNonEmptyStr, e, "target"),
       payload: e["payload"] ?? null,
-      deliver_at: optNum(e, "deliver_at"),
-      reply_to: optStr(e, "reply_to"),
-      cancel_key: optStr(e, "cancel_key"),
-      dedup_key: optStr(e, "dedup_key"),
-      precondition: pre !== undefined ? decodePreconditionOf(pre) : undefined,
+      deliver_at: cellField(optNum, e, "deliver_at"),
+      reply_to: cellField(optStr, e, "reply_to"),
+      cancel_key: cellField(optStr, e, "cancel_key"),
+      dedup_key: cellField(optStr, e, "dedup_key"),
+      precondition: pre !== undefined ? decodePreconditionCore(pre, "Send.precondition", { culprit: "cell" }) : undefined,
     };
   },
   Cancel: (e) => {
     const mk = e["match_kind"];
     if (mk !== "cancel_key" && mk !== "corr_id") return failEffect("invalid Cancel match_kind");
-    return { kind: "Cancel", match_kind: mk, match_value: reqNonEmptyStr(e, "match_value") };
+    return { kind: "Cancel", match_kind: mk, match_value: cellField(reqNonEmptyStr, e, "match_value") };
   },
   Io: (e) => {
     if (!Object.hasOwn(e, "request")) return failEffect("Io missing request");
     return {
       kind: "Io",
-      resource_id: reqNonEmptyStr(e, "resource_id"),
-      op: reqNonEmptyStr(e, "op"),
+      resource_id: cellField(reqNonEmptyStr, e, "resource_id"),
+      op: cellField(reqNonEmptyStr, e, "op"),
       request: e["request"] ?? null,
-      reply_to: reqNonEmptyStr(e, "reply_to"),
+      reply_to: cellField(reqNonEmptyStr, e, "reply_to"),
     };
   },
@@
   return { value: parsed["value"] };
 }
-
-const decodeFenceCore = (v: JcsValue | undefined): ViewFenceSpec | undefined => { ... };
-const decodePreconditionOf = (pre: JcsObject): SignalPrecondition => { ... };
```

#### `packages/engine/src/dispatch.core.ts`
```diff
 import {
+  CapcliDomainError,
   type CellConcurrency,
   type CellMode,
   type Culprit,
   DIAGNOSTIC_CODE_SECRET_LEAK,
   type DiagnosticCode,
   type Effect,
+  type HashFn,
   type JcsValue,
   type ParsedSignalTarget,
   type PrefetchBindingSpec,
   type RuntimeEnv,
-  SHA256_HEX_RE,
   type SchemaNode,
   type SignalPrecondition,
   type SimulateTurnInput,
   type Taint,
   type TransitionPair,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
   type VaultRef,
   type ViewDefinition,
-  type ViewFenceSpec,
-  type ViewFenceWindow,
+  canonicalizeJcs,
   createCapcliError,
+  decodePreconditionCore,
+  deriveTurnUuidCore,
   extractPartitionKeyFromPayload,
+  isJcsObject,
+  parseJcs,
   parseSignalTarget,
   parseTargetPrefix,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
 import type {
   AdmissionContext,
   ClaimedPrefetchRequest,
   ClaimedTurnContext,
   EngineRegistry,
+  FaultInfo,
   RawAdmissionRows,
   RawTurnRows,
   TurnCommitPlan,
   TurnFaultPlan,
 } from "./driver.types";
-import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore, parseRightsJsonCore } from "./permit.core";
@@
-const parseRights = (rightsJson: string): readonly string[] => {
-  const parsed = parseJcs(rightsJson);
-  if (!Array.isArray(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
-    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights_json", "engine");
-  }
-  return parsed;
-};
+export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
+  if (err instanceof CapcliDomainError) {
+    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
+  }
+  return {
+    code: "E_WORKER_CRASH",
+    culprit: "cell",
+    reason: err instanceof Error ? err.message : String(err),
+    domainError: null,
+  };
+}
+
+export function safeParseTargetCellPartsCore(
+  target: string,
+  targetCell: string | null = null,
+): { readonly cellType: string; readonly partitionKey: string } {
+  try {
+    const parsed = parseTargetPrefix(target);
+    return {
+      cellType: targetCell ?? (parsed.kind === "cell" ? parsed.cellId : ""),
+      partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
+    };
+  } catch {
+    return { cellType: targetCell ?? "", partitionKey: "" };
+  }
+}
@@
-const decodeFence = (v: JcsValue): ViewFenceSpec | undefined => { ... };
 const parsePrecondition = (raw: string | null): SignalPrecondition | null => {
   if (raw === null) return null;
-  const p = parseJcs(raw);
-  if (!isJcsObject(p)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt precondition_json", "engine");
-  const epoch = p["expected_epoch"];
-  const fence = p["view_fence"];
-  const out: SignalPrecondition = {
-    ...(typeof epoch === "number" && Number.isInteger(epoch) && epoch >= 0 ? { expected_epoch: epoch } : {}),
-  };
-  const decodedFence = fence !== undefined && fence !== null ? decodeFence(fence) : undefined;
-  return decodedFence !== undefined ? { ...out, view_fence: decodedFence } : out;
+  return decodePreconditionCore(parseJcs(raw), "precondition_json", { code: "E_SCHEMA_DRIFT", culprit: "engine" });
 };
@@
-    permitRights: parseRights(raw.permit.rights_json),
+    permitRights: parseRightsJsonCore(raw.permit.rights_json),
@@
 export function planTurnCommitCore(
   signal: SignalRow,
   ctx: ClaimedTurnContext,
   output: TurnOutputEnvelope,
   redactedInputJson: string,
   redactedPrefetchedJson: string | null,
   redactedPreStateJson: string | null,
   nowMs: number,
   durationMs: number,
+  sha256: HashFn,
 ): TurnCommitPlan {
   const parsed = parseSignalTarget(signal.target);
   const activeCellType = signal.target_cell ?? cellTypeOf(parsed);
-  const turn_id = deriveTurnUuid(signal.permit_id, signal.id, signal.attempts);
+  const turn_id = deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256);
@@
-    effects_json: canonicalizeJcs(assertStrictJcs(redactTurnEffectsCore(output.effects, ctx))),
-    logs_json: JSON.stringify(output.logs),
+    effects_json: canonicalizeJcs(redactTurnEffectsCore(output.effects, ctx)),
+    logs_json: canonicalizeJcs(output.logs),
@@
-        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
+        id: deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, sha256),
@@
-        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
+        idempotency_key: e.dedup_key ?? deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, sha256),
@@
-        precondition_json: e.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(e.precondition)) : null,
+        precondition_json: e.precondition !== undefined ? canonicalizeJcs(e.precondition) : null,
@@
-        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
+        id: deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:0`, 0, sha256),
@@
-        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
+        idempotency_key: e.dedup_key ?? deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:0`, 0, sha256),
@@
-        precondition_json: e.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(e.precondition)) : null,
+        precondition_json: e.precondition !== undefined ? canonicalizeJcs(e.precondition) : null,
@@
-        id: deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0),
+        id: deriveTurnUuidCore(signal.permit_id, `${signal.id}:io:${idx}`, 0, sha256),
@@
-        idempotency_key: deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0),
+        idempotency_key: deriveTurnUuidCore(signal.permit_id, `${signal.id}:io:${idx}`, 0, sha256),
@@
 export function planTurnFaultCore(
   signal: SignalRow,
   errorCode: DiagnosticCode,
   culprit: Culprit,
   reason: string,
   nowMs: number,
   durationMs: number,
   maxAttempts: number,
   budgetDebited: boolean,
+  sha256: HashFn,
 ): TurnFaultPlan {
@@
-  let cellType = "";
-  let pk = "";
-  try {
-    const parsed = parseTargetPrefix(signal.target);
-    cellType = parsed.kind === "cell" ? parsed.cellId : "";
-    pk = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
-  } catch {
-    cellType = "";
-    pk = "";
-  }
+  const { cellType, partitionKey: pk } = safeParseTargetCellPartsCore(signal.target, signal.target_cell);
@@
-      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts),
+      turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256),
@@
-      logs_json: JSON.stringify([reason]),
+      logs_json: canonicalizeJcs([reason]),
@@
 export function buildDeniedJournalCore(
   target: string,
   scopeKey: string,
   permitId: string,
   corrId: string,
   signalId: string,
   errorCode: DiagnosticCode,
   inputJson: string,
   auditMetaJson: string | null,
   nowMs: number,
+  sha256: HashFn,
 ): Omit<JournalRow, "seq"> {
-  let cellType = "";
-  let partitionKey = "";
-  try {
-    const parsed = parseTargetPrefix(target);
-    cellType = parsed.kind === "cell" ? parsed.cellId : "";
-    partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
-  } catch {
-    cellType = "";
-    partitionKey = "";
-  }
+  const { cellType, partitionKey } = safeParseTargetCellPartsCore(target);
   return {
-    turn_id: deriveTurnUuid(permitId, signalId, 0),
+    turn_id: deriveTurnUuidCore(permitId, signalId, 0, sha256),
@@
   const pre =
     input.expectedEpoch !== undefined || input.viewFence !== undefined
-      ? canonicalizeJcs(
-          assertStrictJcs({
-            ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
-            ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
-          }),
-        )
+      ? canonicalizeJcs({
+          ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
+          ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
+        })
       : null;
```

#### `packages/engine/src/s3-sigv4.core.ts` (NEW)
```typescript
import { cmpLex } from "@capcli/protocol";
import type { HashFn, S3SigningCreds } from "./driver.types";

const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");

/** Pure SigV4 signing core (injected hash/HMAC adapters; zero env/HTTP I/O). */
export function signS3RequestCore(
  method: string,
  urlStr: string,
  headers: Readonly<Record<string, string>>,
  payloadSha256: string,
  creds: S3SigningCreds,
  crypto: { readonly sha256Hex: HashFn; readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array },
): Readonly<Record<string, string>> {
  const u = new URL(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : crypto.sha256Hex("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  lowered["x-amz-date"] = creds.amzDate;
  if (creds.sessionToken !== undefined && creds.sessionToken.length > 0) lowered["x-amz-security-token"] = creds.sessionToken;
  const keys = Object.keys(lowered).sort(cmpLex);
  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = keys.join(";");
  const canonicalQuery = [...u.searchParams.entries()]
    .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? cmpLex(a[1], b[1]) : cmpLex(a[0], b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [
    method.toUpperCase(),
    encS3Path(u.pathname || "/"),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const dateStamp = creds.amzDate.slice(0, 8);
  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, crypto.sha256Hex(canonicalRequest)].join("\n");
  let kSigning: Uint8Array = new TextEncoder().encode(`AWS4${creds.secretAccessKey}`);
  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = crypto.hmacSha256Bytes(kSigning, part);
  const signature = [...crypto.hmacSha256Bytes(kSigning, stringToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
```

#### `packages/engine/src/s3.adapter.ts`
```diff
 import { createCapcliError } from "@capcli/protocol";
 import { hmacSha256BytesAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
-import type { S3GetObjectResult } from "./driver.types";
+import type { S3GetObjectResult, S3SigningCreds } from "./driver.types";
 import { nowMsAdapter } from "./runtime.adapter";
+import { signS3RequestCore } from "./s3-sigv4.core";
@@
-export interface S3SigningCreds { ... }
-const enc3986 = ...;
-const encS3Path = ...;
-export function signS3RequestCore(...) { ... }
+const S3_CRYPTO = { sha256Hex: sha256HexAdapter, hmacSha256Bytes: hmacSha256BytesAdapter };
@@
-  const signed = signS3RequestCore(method, httpUrl, headers, payloadHash, creds);
+  const signed = signS3RequestCore(method, httpUrl, headers, payloadHash, creds, S3_CRYPTO);
```

*(Say "next" for Part 3/5 — `@capcli/engine` adapters, wires, `index.ts`, and `engine.test.ts`.)*



### Part 3/5 — `@capcli/engine` adapters, wires, `index.ts`, tests

#### `packages/engine/src/fs-safe.adapter.ts`
```diff
   renameSync,
   statfsSync,
+  statSync,
   unlinkSync,
   writeSync,
 } from "node:fs";
 import { dirname, relative, resolve } from "node:path";
-import { type SourceArchiveEntry, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
+import { ARCHIVE_LIMITS, type SourceArchiveEntry, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";
 import { newUuidAdapter } from "./runtime.adapter";
@@
-const errCodeOf = (err: object | null | undefined): string | null => {
-  if (err === null || err === undefined) return null;
-  const value = Object.getOwnPropertyDescriptor(err, "code")?.value;
-  return typeof value === "string" ? value : null;
-};
-const isEnoent = (err: object | null | undefined): boolean => errCodeOf(err) === "ENOENT";
+const isEnoent = (err: object | null | undefined): boolean => extractErrCode(err) === "ENOENT";
@@
+export function readFileSizeAdapter(filePath: string): number {
+  try {
+    return statSync(filePath).size;
+  } catch (err) {
+    if (isEnoent(err instanceof Error ? err : null)) return 0;
+    throw err;
+  }
+}
+
+export function unlinkFileAdapter(filePath: string): void {
+  try {
+    unlinkSync(filePath);
+  } catch (err) {
+    if (!isEnoent(err instanceof Error ? err : null)) throw err;
+  }
+}
+
 export function readFreeDiskPctAdapter(path: string): number {
@@
-const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([".capcli", ".git", "node_modules"]);
-
 export function walkSafeDirAdapter(
   rootDir: string,
   opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
 ): readonly SourceArchiveEntry[] {
-  const skip = opts?.skipDirs ?? DEFAULT_SKIP_DIRS;
-  const maxFiles = opts?.maxFiles ?? 1_024;
-  const maxBytes = opts?.maxBytes ?? 8_388_608;
+  const skip = opts?.skipDirs ?? ARCHIVE_LIMITS.SKIP_DIRS;
+  const maxFiles = opts?.maxFiles ?? ARCHIVE_LIMITS.MAX_FILES;
+  const maxBytes = opts?.maxBytes ?? ARCHIVE_LIMITS.MAX_BYTES;
```

#### `packages/engine/src/wal-file.adapter.ts`
```diff
-import { appendFileSync, closeSync, existsSync, constants as fsConstants, openSync, readSync, statSync, unlinkSync } from "node:fs";
+import { appendFileSync, closeSync, existsSync, constants as fsConstants, openSync, readSync, statSync } from "node:fs";
 import { createCapcliError } from "@capcli/protocol";
+import { unlinkFileAdapter } from "./fs-safe.adapter";
@@
 export function unlinkStaleWalSidecarsAdapter(dbPath: string): void {
   for (const suffix of ["-wal", "-shm"]) {
-    try {
-      existsCheckThenUnlink(`${dbPath}${suffix}`);
-    } catch (err) {
-      if (errCodeOf(err instanceof Error ? err : null) !== "ENOENT") throw err;
-    }
+    unlinkFileAdapter(`${dbPath}${suffix}`);
   }
 }
-const existsCheckThenUnlink = (path: string): void => {
-  unlinkSync(path);
-};
-const errCodeOf = (err: object | null | undefined): string | null => {
-  if (err === null || err === undefined) return null;
-  const value = Object.getOwnPropertyDescriptor(err, "code")?.value;
-  return typeof value === "string" ? value : null;
-};
```

#### `packages/engine/src/vault.adapter.ts`
```diff
-const statVaultFile = (file: string): number => {
-  const st = statSync(file);
-  return st.mtimeMs;
-};
-
 const readVaultFile = (stateDir: string, rel: string): string => {
   const bytes = readConfinedBytesAdapter(resolve(stateDir, "private/vault"), rel, MAX_SECRET_BYTES);
   return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
 };
 
 const readSecretCached = (stateDir: string, ref: VaultRef, rel: string, nowMs: number): string => {
   const cacheKey = `${stateDir}\0${ref}`;
   const hit = CACHE.get(cacheKey);
   if (hit !== undefined && nowMs - hit.cachedAtMs < VAULT_TTL_MS) return hit.value;
   const file = resolve(stateDir, "private/vault", rel);
-  const mtimeMs = statVaultFile(file);
+  const mtimeMs = statSync(file).mtimeMs;
   if (hit !== undefined && hit.mtimeMs === mtimeMs) {
     CACHE.set(cacheKey, { ...hit, cachedAtMs: nowMs });
     return hit.value;
   }
   const value = readVaultFile(stateDir, rel);
   CACHE.set(cacheKey, { value, mtimeMs, cachedAtMs: nowMs });
   return value;
 };
 
+const resolveSecret = (stateDir: string, ref: VaultRef, nowMs: number): string => {
+  const rel = vaultRelPath(ref);
+  const envVal = process.env[vaultEnvKey(rel)];
+  if (envVal !== undefined && envVal.length > 0) return envVal;
+  const value = readSecretCached(stateDir, ref, rel, nowMs);
+  if (value.length > 0) return value;
+  throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
+};
+
 export function resolveVaultSecretsAdapter(
   vaultRefs: readonly VaultRef[],
   stateDir: string,
   nowMs: number = nowMsAdapter(),
 ): Readonly<Record<string, string>> {
   const out: Record<string, string> = {};
-  for (const ref of vaultRefs) {
-    const rel = vaultRelPath(ref);
-    const envVal = process.env[vaultEnvKey(rel)];
-    if (envVal !== undefined && envVal.length > 0) {
-      out[ref] = envVal;
-      continue;
-    }
-    const value = readSecretCached(stateDir, ref, rel, nowMs);
-    if (value.length > 0) {
-      out[ref] = value;
-      continue;
-    }
-    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
-  }
+  for (const ref of vaultRefs) out[ref] = resolveSecret(stateDir, ref, nowMs);
   return out;
 }
@@
 export function reloadVaultCacheAdapter(vaultRefs: readonly VaultRef[], stateDir: string): number {
   clearVaultCacheAdapter();
-  let resolved = 0;
-  for (const ref of vaultRefs) {
-    const rel = vaultRelPath(ref);
-    const envVal = process.env[vaultEnvKey(rel)];
-    if (envVal !== undefined && envVal.length > 0) {
-      resolved += 1;
-      continue;
-    }
-    const value = readVaultFile(stateDir, rel);
-    if (value.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
-    resolved += 1;
-  }
-  return resolved;
+  const nowMs = nowMsAdapter();
+  for (const ref of vaultRefs) resolveSecret(stateDir, ref, nowMs);
+  return vaultRefs.length;
 }
```

#### `packages/engine/src/sqlite-pool.adapter.ts`
```diff
-import { type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
+import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
@@
   const ver = rw.query<{ user_version: SqlScalar }, []>("PRAGMA user_version").get();
-  if (ver !== null && ver.user_version === 0) rw.exec("PRAGMA user_version = 1;");
+  if (ver !== null && ver.user_version === 0) rw.exec(`PRAGMA user_version = ${FROZEN_LIMITS.DB_SCHEMA_VERSION};`);
```

#### `packages/engine/src/sqlite-blobs.adapter.ts`
```diff
-import { type BlobRefInput, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
-import { FROZEN_LIMITS } from "@capcli/protocol";
+import { type BlobRefInput, type EngineStoreHandle, FROZEN_LIMITS } from "@capcli/protocol";
@@
-export function assertBlobScopeAccessAdapter(blobScopes: readonly string[], requestedScope: string, strictIsolation: boolean): void {
-  if (!strictIsolation || requestedScope === "*") return;
-  if (!blobScopes.includes(requestedScope)) throw createCapcliError("E_SCOPE_DENIED", `blob denied for scope ${requestedScope}`, "caller");
-}
```

#### `packages/engine/src/sqlite-backup.adapter.ts`
```diff
 import {
+  DAY_MS,
   DEFAULT_SYSTEM_LIMITS,
   type EngineStoreHandle,
   type SnapshotBackupResult,
   assertSnapshotId,
   createCapcliError,
 } from "@capcli/protocol";
 import { withEngineDb } from "./sqlite-pool.adapter";
 import type { JournalSqlRow } from "./sqlite-row.core";
-import { decodeJournalRow, reqSqlStr } from "./sqlite-row.core";
+import { decodeJournalRow } from "./sqlite-row.core";
 import type { JournalRow } from "./store.types";
 import { unlinkStaleWalSidecarsAdapter } from "./wal-file.adapter";
 
-const DAY_MS = 86_400_000;
-
 export function vacuumBackupAdapter(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
@@
-export function readColdJournalRowsAdapter(store: EngineStoreHandle, cutoffTs: number): readonly JournalRow[] {
-  const hotCutoff = cutoffTs - DEFAULT_SYSTEM_LIMITS.max_journal_hot_days * DAY_MS;
+export function readColdJournalRowsAdapter(
+  store: EngineStoreHandle,
+  cutoffTs: number,
+  maxJournalHotDays: number = DEFAULT_SYSTEM_LIMITS.max_journal_hot_days,
+): readonly JournalRow[] {
+  const hotCutoff = cutoffTs - maxJournalHotDays * DAY_MS;
@@
   });
-
-export function assertSnapshotIntegritySqlAdapter(row: { readonly integrity_check: string } | null): string {
-  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing integrity row", "engine");
-  return reqSqlStr(row.integrity_check);
-}
```

#### `packages/engine/src/sqlite-outbox.adapter.ts`
```diff
-import { type EngineStoreHandle, type IoExecutionResult, type IoReply, type ReconcileIoInput, createCapcliError } from "@capcli/protocol";
-import { deriveTurnUuid } from "@capcli/sdk";
-import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import {
+  DAY_MS,
+  type EngineStoreHandle,
+  type IoExecutionResult,
+  type IoReply,
+  type ReconcileIoInput,
+  canonicalizeJcs,
+  createCapcliError,
+  deriveTurnUuidCore,
+  parseJcs,
+  parseSignalTarget,
+} from "@capcli/protocol";
+import { sha256HexAdapter } from "./crypto.adapter";
 import type { IoOutboxQuotaRecord, IoSettleStatus } from "./driver.types";
-import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
-import type { IoOutboxSqlRow, SqlParams } from "./sqlite-row.core";
+import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
+import type { IoOutboxSqlRow } from "./sqlite-row.core";
 import { decodeIoOutboxRow } from "./sqlite-row.core";
-import { enqueueReplyInTxn, insertJournalInTxn, insertSignalInTxn } from "./sqlite-signals.adapter";
+import { enqueueReplyInTxn, insertJournalInTxn } from "./sqlite-signals.adapter";
 import type { IoOutboxRow, SignalRow } from "./store.types";
 
 const IO_LEASE_MS = 60_000;
-const DAY_MS = 86_400_000;
 
 export function stageIoProbeOutboxAdapter(
   store: EngineStoreHandle,
   signal: SignalRow,
   nowMs: number,
 ): { readonly claimed: number; readonly committed: number; readonly failed: number } {
   return inImmediateTxn(store, (db) => {
-    const parsed = parseIoTarget(signal.target);
-    if (parsed === null) throw createOutboxError(`invalid io probe target ${signal.target}`);
+    const parsed = parseSignalTarget(signal.target);
+    if (parsed.kind !== "io") throw createOutboxError(`invalid io probe target ${signal.target}`);
@@
     insertJournalInTxn(db, {
-      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts),
+      turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256HexAdapter),
@@
-const parseIoTarget = (target: string): { readonly resourceId: string; readonly op: string } | null => {
-  const rest = target.slice(3);
-  const dot = rest.indexOf(".");
-  if (dot <= 0) return null;
-  return { resourceId: rest.slice(0, dot), op: rest.slice(dot + 1) };
-};
-
 const createOutboxError = (msg: string): Error => createCapcliError("E_CONTRACT_VIOLATION", msg, "caller");
@@
-const reqPriorityOf = (v: string | undefined): "CONTROL" | "OPS" | "WORK" => {
-  const p = v ?? "WORK";
-  if (p !== "CONTROL" && p !== "OPS" && p !== "WORK") return "WORK";
-  return p;
-};
-
 export function readIoOutboxItemAdapter(store: EngineStoreHandle, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
   return withEngineDb(store, "ro", (db) => {
     const raw = db.query<IoOutboxSqlRow, [string]>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
     if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
     const row = decodeIoOutboxRow(raw);
-    const count = (sql: string, params: readonly SqlParams[]): number => {
-      const r = db.query<{ cnt: number }, SqlParams[]>(sql).get(...params);
-      return r === null ? 0 : r.cnt;
-    };
     let permitId = row.permit_id;
     if (permitId.length === 0) {
       const sig = db.query<{ permit_id: string }, [string]>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1").get(row.signal_id);
       permitId = sig?.permit_id ?? "";
     }
     return {
       row,
       permitId,
-      minCount: count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
+      minCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
         row.resource_id,
         outboxId,
         nowMs - 60_000,
       ]),
-      monthCount: count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
+      monthCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
         row.resource_id,
         outboxId,
         nowMs - 30 * DAY_MS,
       ]),
     };
   });
 }
@@
     if (reply !== null && raw.reply_to.length > 0) {
-      const src = db
-        .query<{ priority: string; schema_ver: number }, [string]>("SELECT priority, schema_ver FROM signals WHERE id = ? LIMIT 1")
-        .get(raw.signal_id);
-      insertSignalInTxn(db, {
-        id: `settle_${outboxId}`,
-        target: raw.reply_to,
-        target_cell: null,
-        payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
-        permit_id: "",
-        root_id: "",
-        scope_key: raw.scope_key,
-        corr_id: raw.signal_id,
-        causation_id: raw.signal_id,
-        cancel_key: null,
-        deliver_at: nowMs,
-        idempotency_key: `settle:${outboxId}`,
-        priority: reqPriorityOf(src?.priority),
-        schema_ver: src?.schema_ver ?? 1,
-        precondition_json: null,
-        taint: "untrusted",
-        status: "queued",
-        audit_meta_json: null,
-      });
+      enqueueReplyInTxn(db, outboxId, raw.scope_key, raw.reply_to, raw.signal_id, reply, "settle", nowMs);
     }
```

#### `packages/engine/src/sqlite-signals.adapter.ts`
```diff
 import {
   type AdmissionEmitResult,
   type EngineStoreHandle,
   type IoReply,
   JOURNAL_OUTCOMES,
-  type SignalPriority,
   type WaitStatus,
+  canonicalizeJcs,
   createCapcliError,
+  deriveTurnUuidCore,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
+import { sha256HexAdapter } from "./crypto.adapter";
+import { safeParseTargetCellPartsCore } from "./dispatch.core";
 import type { EngineRegistry } from "./driver.types";
 import type { RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
 import { parseEngineRegistryCore } from "./registry.core";
 import { sleepMsAdapter } from "./runtime.adapter";
-import { activeRegistryJson, bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
-import type { CellSqlRow, CorrIdSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow, SqlParams } from "./sqlite-row.core";
-import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
+import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
+import type { CellSqlRow, CorrIdSqlRow, JournalSqlRow, PermitSqlRow, SignalSqlRow } from "./sqlite-row.core";
+import { decodeCellRow, decodeJournalRow, decodePermitRow, decodeSignalRow, reqSignalPriority } from "./sqlite-row.core";
@@
   insertSignalInTxn(db, {
     id: `${dedupPrefix}_${outboxId}`,
     target: replyTo,
     target_cell: null,
-    payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
+    payload_ref: canonicalizeJcs(reply),
     permit_id: src?.permit_id ?? "",
     root_id: src?.root_id ?? "",
     scope_key: scopeKey,
     corr_id: src?.corr_id ?? outboxId,
     causation_id: signalId,
     cancel_key: null,
     deliver_at: nowMs,
     idempotency_key: `${dedupPrefix}:${outboxId}`,
-    priority: reqPriorityOf(src?.priority),
+    priority: src !== null ? reqSignalPriority(src.priority) : "WORK",
@@
-  const cnt = (sql: string, params: readonly SqlParams[]): number => {
-    const row = db.query<{ cnt: number }, SqlParams[]>(sql).get(...params);
-    return row === null ? 0 : row.cnt;
-  };
   return {
     permit: pRow === null ? null : decodePermitRow(pRow),
     liveEpoch: cRow === null ? 0 : decodeCellRow(cRow).state_epoch,
-    corrTurnCount: corrId !== undefined ? cnt("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
-    queueFull: cnt("SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')", []) >= QUEUE_MAX_ITEMS,
-    registryJson: activeRegistryJsonOf(db),
+    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
+    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')", []) >= QUEUE_MAX_ITEMS,
+    registryJson: activeRegistryJson(db),
   };
 }
 
-const activeRegistryJsonOf = (db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0]): string | null => { ... };
-const reqPriorityOf = (v: string | undefined): SignalPriority => { ... };
-
 export function readTurnRowsAdapter(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
   return withEngineDb(store, "ro", (db) => {
-    const registryRaw = activeRegistryJsonOf(db);
+    const registryRaw = activeRegistryJson(db);
@@
 const cellStatusForDirectTarget = (
   db: Parameters<Parameters<typeof inImmediateTxn>[1]>[0],
   target: string,
   scopeKey: string,
 ): { readonly status: string } | null => {
-  const colon = target.indexOf(":");
-  const end = colon >= 0 ? colon : target.indexOf(".");
-  const cellId = end > 0 ? target.slice(0, end) : "";
-  if (cellId.length === 0 || target.startsWith("io.")) return null;
+  const { cellType } = safeParseTargetCellPartsCore(target);
+  if (cellType.length === 0) return null;
   return db
     .query<{ status: string }, [string, string]>(
       "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL ORDER BY state_epoch DESC LIMIT 1",
     )
-    .get(cellId, scopeKey);
+    .get(cellType, scopeKey);
 };
@@
       if (res.changes === 1) {
         reclaimed += 1;
+        const { cellType, partitionKey } = safeParseTargetCellPartsCore(sig.target, sig.target_cell);
         insertJournalInTxn(db, {
-          turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts),
+          turn_id: deriveTurnUuidCore(sig.permit_id, sig.id, sig.attempts, sha256HexAdapter),
           signal_id: sig.id,
           corr_id: sig.corr_id,
           target: sig.target,
-          cell_type: cellTypeOfTarget(sig.target, sig.target_cell),
-          partition_key: partitionOfTarget(sig.target),
+          cell_type: cellType,
+          partition_key: partitionKey,
@@
-const cellTypeOfTarget = ...;
-const partitionOfTarget = ...;
```

#### `packages/engine/src/sqlite-queries.adapter.ts`
```diff
-import { statSync } from "node:fs";
 import type {
+  AWAITING_APPROVAL_STATUS,
   AttentionSnapshot,
   EngineStoreHandle,
   JcsObject,
   JournalTurnsFilter,
   LiveCellSummary,
-  PrometheusSnapshot,
+  parseSignalTarget,
 } from "@capcli/protocol";
+import { safeParseTargetCellPartsCore } from "./dispatch.core";
 import type { ObservedTransition, ReadonlyViewRows } from "./driver.types";
-import { readFreeDiskPctAdapter } from "./fs-safe.adapter";
-import { withEngineDb } from "./sqlite-pool.adapter";
+import { countRows, withEngineDb } from "./sqlite-pool.adapter";
 import type { JournalSqlRow } from "./sqlite-row.core";
-import { type SqlScalar, decodeJournalRow, encodeBase64PureCore } from "./sqlite-row.core";
+import { type SqlScalar, decodeJournalRow } from "./sqlite-row.core";
+import { encodeBase64PureCore } from "@capcli/protocol";
```
*(Correction: use value import for `AWAITING_APPROVAL_STATUS`, `encodeBase64PureCore`, `parseSignalTarget` in the exact diff below.)*
```diff
-import { statSync } from "node:fs";
-import type {
+import {
+  AWAITING_APPROVAL_STATUS,
   AttentionSnapshot,
   EngineStoreHandle,
   JcsObject,
   JournalTurnsFilter,
   LiveCellSummary,
-  PrometheusSnapshot,
+  encodeBase64PureCore,
+  parseSignalTarget,
 } from "@capcli/protocol";
+import { safeParseTargetCellPartsCore } from "./dispatch.core";
 import type { ObservedTransition, ReadonlyViewRows } from "./driver.types";
-import { readFreeDiskPctAdapter } from "./fs-safe.adapter";
-import { withEngineDb } from "./sqlite-pool.adapter";
+import { countRows, withEngineDb } from "./sqlite-pool.adapter";
 import type { JournalSqlRow } from "./sqlite-row.core";
-import { type SqlScalar, decodeJournalRow, encodeBase64PureCore } from "./sqlite-row.core";
+import { type SqlScalar, decodeJournalRow } from "./sqlite-row.core";
@@
 const msgNameOfTarget = (target: string): string => {
-  const dot = target.lastIndexOf(".");
-  return dot >= 0 ? target.slice(dot + 1) : target;
+  try {
+    const parsed = parseSignalTarget(target);
+    return parsed.kind === "cell" ? parsed.msgName : target;
+  } catch {
+    return target;
+  }
 };
 
-export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
+function aggregateCellSummaries(store: EngineStoreHandle, scopeKey: string, cellType?: string): readonly LiveCellSummary[] {
   return withEngineDb(store, "ro", (db) => {
     const cellClauses = ["deleted_at IS NULL"];
     const cellParams: (string | number)[] = [];
+    if (cellType !== undefined) {
+      cellClauses.push("cell_type = ?");
+      cellParams.push(cellType);
+    }
     pushScopeClause(cellClauses, cellParams, scopeKey);
     const dlqClauses = ["status = 'dlq'"];
     const dlqParams: (string | number)[] = [];
     pushScopeClause(dlqClauses, dlqParams, scopeKey);
@@
     for (const d of dlqRows) {
-      const colon = d.target.indexOf(":");
-      const end = colon >= 0 ? colon : d.target.indexOf(".");
-      const cellId = end > 0 ? d.target.slice(0, end) : "";
-      if (cellId.length > 0) getAcc(cellId).dlq += d.cnt;
+      const { cellType: cellId } = safeParseTargetCellPartsCore(d.target);
+      if (cellId.length > 0 && (cellType === undefined || cellId === cellType)) getAcc(cellId).dlq += d.cnt;
     }
     return [...map.entries()].map(([cell_type, v]) => ({
       cell_type,
       rows: v.rows,
       status_counts: v.statuses,
       quarantined: v.quarantined,
       dlq: v.dlq,
     }));
   });
 }
+
+export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
+  return aggregateCellSummaries(store, scopeKey);
+}
+
+export function readCellSummaryByTypeAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): LiveCellSummary {
+  return aggregateCellSummaries(store, scopeKey, cellType)[0] ?? { cell_type: cellType, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 };
+}
@@
-export function readPrometheusSnapshotAdapter(store: EngineStoreHandle): PrometheusSnapshot {
-  const walPath = `${store.dbPath}-wal`;
-  return withEngineDb(store, "ro", (db) => {
-    const count = (sql: string): number => {
-      const r = db.query<{ cnt: number }, []>(sql).get();
-      return r === null ? 0 : r.cnt;
-    };
-    let walBytes = 0;
-    try {
-      walBytes = statSize(walPath);
-    } catch {
-      walBytes = 0;
-    }
-    return {
-      quarantined_cells: count("SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
-      dlq_depth: count("SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
-      ambiguous_io: count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
-      wal_bytes: walBytes,
-      free_disk_pct: readFreeDiskPctAdapter(store.dbPath),
-      secret_leaks: count("SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
-    };
-  });
-}
-const statSize = (p: string): number => statSync(p).size;
+export function readPrometheusDbCountsAdapter(store: EngineStoreHandle): {
+  readonly quarantined_cells: number;
+  readonly dlq_depth: number;
+  readonly ambiguous_io: number;
+  readonly secret_leaks: number;
+} {
+  return withEngineDb(store, "ro", (db) => ({
+    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL", []),
+    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'", []),
+    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'", []),
+    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'", []),
+  }));
+}
 
 export function readAttentionSnapshotAdapter(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
   const scoped = scopeKey !== "*";
   const sc = scoped ? " AND scope_key = ?" : "";
   return withEngineDb(store, "ro", (db) => {
-    const count = (sql: string, params: readonly (string | number)[]): number => {
-      const r = db.query<{ cnt: number }, (string | number)[]>(sql).get(...params);
-      return r === null ? 0 : r.cnt;
-    };
     const p = scoped ? [scopeKey] : [];
     return {
-      quarantined: count(`SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
-      dlq: count(`SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
-      ambiguousIo: count(`SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
-      awaitingApproval: count(
-        `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = 'awaiting_approval'${sc}`,
+      quarantined: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
+      dlq: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
+      ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
+      awaitingApproval: countRows(
+        db,
+        `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = '${AWAITING_APPROVAL_STATUS}'${sc}`,
         p,
       ),
     };
   });
 }
```
*(Note: keep `type EngineStoreHandle, type JcsObject, type JournalTurnsFilter, type LiveCellSummary` type-qualified for `verbatimModuleSyntax`.)*

#### `packages/engine/src/sqlite-governance.adapter.ts`
```diff
 import {
   type BundleRow,
   type CellRepairResult,
   type EngineStoreHandle,
   type JcsObject,
-  type LiveCellSummary,
   type PendingApplyRow,
   type PendingApplyStatus,
   type PermitGrantResult,
   type PermitSummary,
   type RuntimeMetaRow,
   createCapcliError,
+  isJcsObject,
   parseCellRef,
-  parseTargetPrefix,
+  parseJcs,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
-import { isJcsObject } from "@capcli/sdk";
 import { sha256HexAdapter } from "./crypto.adapter";
+import { safeParseTargetCellPartsCore } from "./dispatch.core";
 import type { CellStateUpgrade, FullCutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
+import { parseRightsJsonCore } from "./permit.core";
 import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
 import {
   type CellSqlRow,
   type IdSqlRow,
   type PendingApplySqlRow,
   type PermitSqlRow,
   decodeCellRow,
   decodePendingApplyRow,
   decodePermitRow,
 } from "./sqlite-row.core";
-import { buildCellIndexDdlCore, buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "./store.core";
+import { buildCellIndexDdlCore } from "./store.core";
@@
   for (const sig of queued) {
-    const cellId = cellIdOfTarget(sig.target);
+    const { cellType: cellId } = safeParseTargetCellPartsCore(sig.target);
     const liveVer = cellId.length > 0 ? cellVer.get(cellId) : undefined;
     if (liveVer !== undefined && sig.schema_ver < liveVer) {
       expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
     }
   }
   return expired;
 }
-interface StaleSignalSqlRow { ... }
-const cellIdOfTarget = (target: string): string | null => { ... };
+interface StaleSignalSqlRow {
+  readonly id: string;
+  readonly target: string;
+  readonly schema_ver: number;
+}
@@
-export function readCellSummaryByTypeAdapter(...) { ... }
+const insertPermitRowInTxn = (db: Database, row: PermitRow): void => {
+  db.run(
+    "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
+    [
+      row.id,
+      row.root_id,
+      row.token_hash,
+      row.principal,
+      row.taint,
+      row.scope_key,
+      row.rights_json,
+      row.webhook_resource,
+      row.turn_budget,
+      row.paused_until,
+      row.expires_at,
+      row.revoked_at,
+    ],
+  );
+};
 
 export function insertPermitAdapter(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
   inImmediateTxn(store, (db) => {
-    db.run("INSERT INTO permits ...", [...]);
+    insertPermitRowInTxn(db, row);
     bumpWriteSeq(db);
   });
   return result;
 }
@@
-    db.run("INSERT INTO permits ...", [...]);
+    insertPermitRowInTxn(db, insert.row);
     bumpWriteSeq(db);
     return insert.result;
   });
 }
@@
 const toPermitSummary = (row: PermitRow): PermitSummary => {
-  const parsed = parseJcs(row.rights_json);
-  if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === "string")) {
-    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights", "engine");
-  }
   return {
     id: row.id,
     root_id: row.root_id,
     principal: row.principal,
     taint: row.taint,
     scope_key: row.scope_key,
-    rights: parsed,
+    rights: parseRightsJsonCore(row.rights_json),
@@
 export function execSqliteDdlAdapter(store: EngineStoreHandle, statements: readonly string[]): void {
   withEngineDb(store, "rw", (db) => {
     for (const sql of statements) db.exec(sql);
   });
 }
-
-export function applyCoreSchemaDdlAdapter(store: EngineStoreHandle): void {
-  execSqliteDdlAdapter(store, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
-}
```

#### `packages/engine/src/store.wire.ts`
```diff
   const handle = openEngineDbAdapter(safePath);
   const pragmas = readBootPragmasAdapter(handle);
-  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
+  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
   execSqliteDdlAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
   return handle;
```

#### `packages/engine/src/admission.wire.ts`
```diff
   type EngineStoreHandle,
   FROZEN_LIMITS,
+  canonicalizeJcs,
   createCapcliError,
+  deriveTurnUuidCore,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
+import { sha256HexAdapter } from "./crypto.adapter";
@@
 import { readInstanceConfig } from "./store.wire";
+import { readActiveRegistry } from "./store.wire";
 import { resolveVaultSecretsAdapter } from "./vault.adapter";
 
 function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayloadJson: string, now: number): AdmissionEmitResult {
   assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
   const config = readInstanceConfig(store);
   if (config.topology_mode === "sharded" && input.scopeKey === "*") {
     throw createCapcliError("E_SCOPE_DENIED", "wildcard scope_key disabled in sharded mode", "caller");
   }
   const parsed = parseSignalTarget(input.target);
   const cellType = parsed.kind === "cell" ? parsed.cellId : "";
   const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
+  const preVaultRefs = parsed.kind === "io" ? (readActiveRegistry(store)?.resources[parsed.resourceId]?.vaultRefs ?? []) : [];
+  const preVaultLiterals =
+    preVaultRefs.length > 0 ? Object.values(resolveVaultSecretsAdapter(preVaultRefs, deriveStateDirFromDbPathCore(store.dbPath))) : [];
+  const preVaultSet = new Set(preVaultRefs);
   // Reads + checks + insert + write_seq bump all happen in ONE IMMEDIATE txn (TOCTOU-safe).
   return inImmediateTxn(store, (db) => {
@@
     if (adm.vaultRefs.length > 0) {
-      const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
-      assertNoVaultLeakCore(auditPayloadJson, Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
+      if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
+        throw createCapcliError("E_CAS_DRIFT", "active bundle vault refs changed during admission; retry", "engine");
+      }
+      assertNoVaultLeakCore(auditPayloadJson, preVaultLiterals);
     }
-    const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
+    const idempotencyKey = input.dedupKey ?? deriveTurnUuidCore(input.permitId, input.signalId, 0, sha256HexAdapter);
     const schemaVer = cellType.length > 0 ? (reg?.cells[cellType]?.schemaVer ?? 1) : 1;
     return insertAdmittedSignalInTxn(
       db,
       {
         signalId: input.signalId,
         permitId: input.permitId,
         rootId: adm.rootId,
         scopeKey: input.scopeKey,
         corrId: input.corrId ?? input.signalId,
         resolvedTarget: adm.resolvedTarget,
         auditPayloadJson,
         idempotencyKey,
         priority: input.priority ?? "WORK",
         schemaVer,
-        preconditionJson: input.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(input.precondition)) : null,
+        preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
         taint: input.taint,
         auditMetaJson: input.auditMetaJson ?? null,
       },
       now,
     );
   });
 }
@@
       const denied = buildDeniedJournalCore(
         input.target,
         input.scopeKey,
         input.permitId,
         input.corrId ?? input.signalId,
         input.signalId,
         err.diagnostic.code,
         canonicalizeJcs(auditPayload),
         input.auditMetaJson ?? null,
         now,
+        sha256HexAdapter,
       );
```

#### `packages/engine/src/dispatch.wire.ts`
```diff
   type WaitStatus,
+  canonicalizeJcs,
   createCapcliError,
+  parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import { sha256HexAdapter } from "./crypto.adapter";
 import {
   assertAdmissionTurnCeilingCore,
   assertAllSettledCore,
   assertCellTurnBudgetCore,
   assertPreTurnPermitCore,
   assertSignalEffectsAllowedCore,
   buildClaimedTurnContextCore,
   buildFenceViewDefCore,
   buildTurnInputCore,
   computeLeaseExpiryCore,
   computeWorkerBatchSizeCore,
   extractEffectOutputChecksCore,
+  extractFaultInfoCore,
   extractMutatedStatusCore,
   planTurnCommitCore,
   planTurnFaultCore,
   validateDeclaredTransitionsCore,
 } from "./dispatch.core";
@@
-import { extractFaultInfoAdapter } from "./isolation.adapter";
@@
-const canonicalizeEnvelopeText = (value: object): string => canonicalizeJcs(assertStrictJcs(value));
-
 export function executeTurnPrefetches(
@@
-    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(assertStrictJcs(entry)));
+    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(entry));
@@
-  return canonicalizeJcs(assertStrictJcs(redacted));
+  return canonicalizeJcs(redacted);
@@
-  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols);
+  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols, sha256HexAdapter);
@@
-  assertNoVaultLeakCore(canonicalizeEnvelopeText(output), vaultLiterals);
+  assertNoVaultLeakCore(canonicalizeJcs(output), vaultLiterals);
@@
-  const redactedInput = canonicalizeEnvelopeText({
+  const redactedInput = canonicalizeJcs({
@@
   const plan = planTurnCommitCore(
     sig,
     turnCtx,
     output,
     redactedInput,
     redactedPrefetchedJson,
     redactedState !== null ? canonicalizeJcs(redactedState) : null,
     now,
     now - turnStart,
+    sha256HexAdapter,
   );
@@
-  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart, limits.max_attempts, budgetDebited);
+  const plan = planTurnFaultCore(
+    sig,
+    fault.code,
+    fault.culprit,
+    fault.reason,
+    now,
+    now - turnStart,
+    limits.max_attempts,
+    budgetDebited,
+    sha256HexAdapter,
+  );
@@
   } catch (err) {
-    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
+    return recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
   }
 }
@@
       const fault = recordTurnFailure(
         store,
         sig,
-        extractFaultInfoAdapter(err instanceof Error ? err : null),
+        extractFaultInfoCore(err instanceof Error ? err : null),
         tickNow,
         limits,
         budgetDebited,
       );
```
*(In `runDispatchBatchSync`, replace the inline try/catch body with a shared `executePreparedWorker(store, bundleDir, sig, turnStart, limits, runWorker)` helper so both async and sync paths execute identical prepare → worker → finalize → fault logic.)*

#### `packages/engine/src/io.wire.ts`
```diff
   type SimMode,
+  assertStrictJcs,
   createCapcliError,
+  parseJcs,
 } from "@capcli/protocol";
-import { assertStrictJcs, parseJcs } from "@capcli/sdk";
+import { hmacSha256HexAdapter } from "./crypto.adapter";
@@
-    const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
+    const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key, hmacSha256HexAdapter);
```

#### `packages/engine/src/dry-run.wire.ts`
```diff
   createCapcliError,
+  parseJcs,
   parseSignalTarget,
   resolveCellPartitionKey,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
```

#### `packages/engine/src/data-lifecycle.wire.ts`
```diff
   type SnapshotBackupResult,
+  canonicalizeJcs,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import { writeCompressedArchiveFileAdapter } from "./bundle-archive.adapter";
+import { hmacSha256HexAdapter } from "./crypto.adapter";
 import { buildMirrorArchiveKeyCore } from "./mirror.core";
 import { pushRestoredMirrorSnapshot } from "./mirror.wire";
-import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore, assertNoVaultLeakCore, redactSecrets, synthesizePii } from "./privacy.core";
+import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore, assertNoVaultLeakCore, redactSecrets, synthesizePiiCore } from "./privacy.core";
@@
-export { redactSecrets, synthesizePii };
+export { redactSecrets };
+
+export const synthesizePii = (value: Parameters<typeof synthesizePiiCore>[0], schema: Parameters<typeof synthesizePiiCore>[1], seed: string): ReturnType<typeof synthesizePiiCore> =>
+  synthesizePiiCore(value, schema, seed, hmacSha256HexAdapter);
 
 export async function runLifecycleSweep(
   store: EngineStoreHandle,
   nowMs: number,
   journalArchiveDir: string | null,
   mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
+  maxJournalHotDays?: number,
 ): Promise<LifecycleSweepResult> {
   let archivedJournalRows = 0;
   if (journalArchiveDir !== null) {
-    const coldRows = readColdJournalRowsAdapter(store, nowMs);
+    const coldRows = readColdJournalRowsAdapter(store, nowMs, maxJournalHotDays);
     if (coldRows.length > 0) {
       const seqs = coldRows.map((r) => r.seq);
       const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
-      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(assertStrictJcs(coldRows)));
+      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(coldRows));
```

#### `packages/engine/src/permit.wire.ts`
```diff
   type VaultRef,
 } from "@capcli/protocol";
-import { sha256Hex } from "@capcli/sdk";
+import { sha256HexAdapter as sha256Hex } from "./crypto.adapter";
```

#### `packages/engine/src/view.wire.ts`
```diff
+import { sha256HexAdapter } from "./crypto.adapter";
 import { executeReadonlyViewQueryAdapter } from "./sqlite-queries.adapter";
@@
-  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols);
-  return assembleViewEnvelopeCore(def, paged.items, paged.pagination, resultSha, queried.readEpoch, queried.staleSnapshot);
+  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols, sha256HexAdapter);
+  return assembleViewEnvelopeCore(def, paged.items, paged.pagination, resultSha, queried.readEpoch, queried.staleSnapshot, sha256HexAdapter);
```

#### `packages/engine/src/webhook.wire.ts`
```diff
+import { readFileSizeAdapter, readFreeDiskPctAdapter } from "./fs-safe.adapter";
 import { startBunWebhookServerAdapter } from "./http.adapter";
@@
 import { readWebhookPermitAdapter } from "./sqlite-governance.adapter";
-import { readPrometheusSnapshotAdapter } from "./sqlite-queries.adapter";
+import { readPrometheusDbCountsAdapter } from "./sqlite-queries.adapter";
@@
 export function renderPrometheusMetrics(store: EngineStoreHandle): string {
-  return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
+  const counts = readPrometheusDbCountsAdapter(store);
+  return formatMetricsPrometheusCore({
+    ...counts,
+    wal_bytes: readFileSizeAdapter(`${store.dbPath}-wal`),
+    free_disk_pct: readFreeDiskPctAdapter(store.dbPath),
+  });
 }
```

#### `packages/engine/src/worker.wire.ts`
```diff
   assertEntityId,
+  canonicalizeJcs,
+  parseJcs,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
@@
 function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
-  const encoded = canonicalizeJcs(assertStrictJcs(input));
+  const encoded = canonicalizeJcs(input);
@@
-  const encoded = canonicalizeJcs(assertStrictJcs(input));
+  const encoded = canonicalizeJcs(input);
```

#### `packages/engine/src/index.ts`
```diff
   fileExistsAdapter,
   readFreeDiskPctAdapter,
+  readFileSizeAdapter,
+  unlinkFileAdapter,
 } from "./fs-safe.adapter";
 export { resolveVaultSecretsAdapter, writeVaultSecretAdapter, reloadVaultCacheAdapter, clearVaultCacheAdapter } from "./vault.adapter";
-export { redactSecrets, synthesizePii, assertNoVaultLeakCore } from "./privacy.core";
+export { redactSecrets, synthesizePiiCore, assertNoVaultLeakCore } from "./privacy.core";
@@
   readCellJsonStateAdapter,
-  readCellSummaryByTypeAdapter,
   grantPermitFromGrantorAdapter,
@@
   readAppliedBundleAdapter,
   readPendingUpcastCellsAdapter,
   readPendingUpcastSignalsAdapter,
   execSqliteDdlAdapter,
-  applyCoreSchemaDdlAdapter,
 } from "./sqlite-governance.adapter";
 
 export {
   readCommittedTransitionCountsAdapter,
   readCellSummariesAdapter,
+  readCellSummaryByTypeAdapter,
   readCommittedCellJournalRowsAdapter,
   readJournalTurnsAdapter,
   readJournalTurnByIdAdapter,
   readJournalByCorrScopedAdapter,
   readSessionJournalRowsAdapter,
   readLastJournalRowAdapter,
   readResourceAmbiguousCountAdapter,
   executeReadonlyViewQueryAdapter,
-  readPrometheusSnapshotAdapter,
+  readPrometheusDbCountsAdapter,
   readAttentionSnapshotAdapter,
 } from "./sqlite-queries.adapter";
@@
   detachBlobRefsAdapter,
   sweepLifecycleRowsAdapter,
-  assertBlobScopeAccessAdapter,
 } from "./sqlite-blobs.adapter";
@@
   evaluateDryRunWouldDenyCore,
+  extractFaultInfoCore,
   planTurnCommitCore,
   planTurnFaultCore,
   resolveDryRunMessageMetaCore,
+  safeParseTargetCellPartsCore,
   validateDeclaredTransitionsCore,
   assertSignalEffectsAllowedCore,
   assertPreTurnPermitCore,
 } from "./dispatch.core";
@@
   narrowScopeKeyCore,
+  parseRightsJsonCore,
   validateWebhookScopeCore,
 } from "./permit.core";
@@
   restoreFromSnapshot,
   assertNoVaultLeak,
+  synthesizePii,
 } from "./data-lifecycle.wire";
@@
 export {
   cellWorkerPath,
   runColdCellWorker,
   runColdCellWorkerSync,
+  runColdUpcastWorker,
   upcastFixtureInput,
 } from "./worker.wire";
@@
   ClaimedTurnContext,
   EngineRegistry,
   EgressFetchRequest,
+  FaultInfo,
   FullCutoverCommitInput,
```

#### `packages/engine/test/engine.test.ts`
```diff
-import type { EngineStoreHandle, SchemaNode } from "@capcli/protocol";
-import { canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
+import { type EngineStoreHandle, type SchemaNode, canonicalizeJcs, deriveTurnUuidCore } from "@capcli/protocol";
+import { sha256HexAdapter } from "../src/crypto.adapter";
@@
-import { readCellSummaryByTypeAdapter } from "../src/sqlite-governance.adapter";
 import { readIoOutboxItemAdapter } from "../src/sqlite-outbox.adapter";
 import { inImmediateTxn, openEngineDbAdapter, withEngineDb } from "../src/sqlite-pool.adapter";
-import { readCellSummariesAdapter } from "../src/sqlite-queries.adapter";
+import { readCellSummariesAdapter, readCellSummaryByTypeAdapter } from "../src/sqlite-queries.adapter";
@@
     const plan = planTurnCommitCore(
       signal,
       ctx,
       { effects: [{ kind: "Mutate", mode: "set", next_state: "ok" }], logs: [] },
       "{}",
       null,
       null,
       1_000,
       1,
+      sha256HexAdapter,
     );
     expect(plan.cellWrite?.cellType).toBe("subscriber");
     const sendPlan = planTurnCommitCore(
       syntheticSignal({ id: "sig_parent" }),
       ctx,
       { effects: [{ kind: "Send", target: "topic.order.created", payload: "hi", dedup_key: "dedup_1" }], logs: [] },
       "{}",
       null,
       null,
       1_000,
       1,
+      sha256HexAdapter,
     );
@@
-    const plan = planTurnFaultCore(syntheticSignal({ id: "sf", status: "leased" }), "E_TXN_TIMEOUT", "engine", "boom", 1_000, 1, 3, false);
+    const plan = planTurnFaultCore(
+      syntheticSignal({ id: "sf", status: "leased" }),
+      "E_TXN_TIMEOUT",
+      "engine",
+      "boom",
+      1_000,
+      1,
+      3,
+      false,
+      sha256HexAdapter,
+    );
@@
-    const a1 = deriveTurnUuid("perm_1", "sig_1", 0);
-    const a2 = deriveTurnUuid("perm_1", "sig_1", 0);
-    const b = deriveTurnUuid("perm_1", "sig_2", 0);
-    const c = deriveTurnUuid("perm_1", "sig_1", 1);
+    const a1 = deriveTurnUuidCore("perm_1", "sig_1", 0, sha256HexAdapter);
+    const a2 = deriveTurnUuidCore("perm_1", "sig_1", 0, sha256HexAdapter);
+    const b = deriveTurnUuidCore("perm_1", "sig_2", 0, sha256HexAdapter);
+    const c = deriveTurnUuidCore("perm_1", "sig_1", 1, sha256HexAdapter);
```

*(Say "next" for Part 4/5 — `@capcli/governance`.)*

### Part 4/5 — `@capcli/governance`

#### DELETE `packages/governance/src/registry-json.core.ts`
#### DELETE `packages/governance/src/upcast-worker.adapter.ts`

#### `packages/governance/src/ast-util.core.ts` (NEW)
```typescript
import ts from "typescript";

export const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

export const dirOfPath = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};

export const joinPosix = (base: string, rel: string): string => {
  const out: string[] = [];
  for (const s of `${base}/${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};

export const parseTsSource = (filePath: string, sourceText: string): ts.SourceFile =>
  ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

export const strLit = (node: ts.Expression | undefined): string | null =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

export const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);
```

#### `packages/governance/src/ast-purity.core.ts`
```diff
 import { type Diagnostic, type DiagnosticCode, type SourceSpan, createDiagnostic } from "@capcli/protocol";
 import ts from "typescript";
+import { dirOfPath, isFuncLike, joinPosix, normPath, parseTsSource, strLit } from "./ast-util.core";
@@
-const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
-const dirOf = (p: string): string => {
-  const i = p.lastIndexOf("/");
-  return i === -1 ? "" : p.slice(0, i);
-};
-const joinPosix = (base: string, rel: string): string => { ... };
-const parseTs = (filePath: string, sourceText: string): ts.SourceFile => ...;
 const spanOf = (sf: ts.SourceFile, node: ts.Node): SourceSpan => {
   const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
   return { file: sf.fileName, line: pos.line + 1, col: pos.character + 1 };
 };
 const diagAt = (sf: ts.SourceFile, node: ts.Node, code: DiagnosticCode, remedy: string): Diagnostic =>
   createDiagnostic(code, remedy, "cell", undefined, undefined, undefined, spanOf(sf, node));
-const strLit = (node: ts.Expression | undefined): string | null => ...;
-const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration => ...;
@@
 const hasMutableContainer = (expr: ts.Expression): boolean => {
-  if (ts.isObjectLiteralExpression(expr)) {
-    return expr.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer)) || true;
-  }
-  if (ts.isArrayLiteralExpression(expr)) return true;
+  if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return true;
@@
 export function checkCellAstPurityCore(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
-  const sf = parseTs(filePath, sourceText);
+  const sf = parseTsSource(filePath, sourceText);
   const diags: Diagnostic[] = [];
-  const normFile = norm(filePath);
+  const normFile = normPath(filePath);
@@
-      const resolved = joinPosix(dirOf(normFile), spec).replace(/\.ts$/, "");
+      const resolved = joinPosix(dirOfPath(normFile), spec).replace(/\.ts$/, "");
```

#### `packages/governance/src/ast-metrics.core.ts`
```diff
 import { type CellFixtureTurn, type CellManifest, type Diagnostic, FROZEN_LIMITS, createDiagnostic } from "@capcli/protocol";
 import ts from "typescript";
+import { isFuncLike, parseTsSource } from "./ast-util.core";
@@
-const parseTs = (sourceText: string): ts.SourceFile =>
-  ts.createSourceFile("module.ts", sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
-
-const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration => ...;
-
 function complexityOf(fn: ts.FunctionLikeDeclaration): number {
@@
 export function computeModuleComplexitiesCore(sourceText: string): readonly number[] {
-  const sf = parseTs(sourceText);
+  const sf = parseTsSource("module.ts", sourceText);
```

#### `packages/governance/src/ast-rights.core.ts`
```diff
 import { cmpLex } from "@capcli/protocol";
 import ts from "typescript";
+import { parseTsSource, strLit } from "./ast-util.core";
 
-const parseTs = (sourceText: string): ts.SourceFile =>
-  ts.createSourceFile("module.ts", sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
-const strLit = (node: ts.Expression | undefined): string | null => ...;
 const propNameText = (name: ts.PropertyName): string | null =>
@@
 export function inferCellRightsCore(sourceText: string): readonly string[] {
-  const sf = parseTs(sourceText);
+  const sf = parseTsSource("module.ts", sourceText);
```

#### `packages/governance/src/ts-typecheck.core.ts`
```diff
 import { type Diagnostic, createDiagnostic } from "@capcli/protocol";
 import ts from "typescript";
+import { dirOfPath, joinPosix, normPath } from "./ast-util.core";
@@
-const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
-const dirOf = (p: string): string => { ... };
 const baseOf = (p: string): string => {
   const i = p.lastIndexOf("/");
   return i === -1 ? p : p.slice(i + 1);
 };
-const joinPosix = (base: string, rel: string): string => { ... };
 
 export function runTypecheckFilesCore(
   stagedFiles: Readonly<Record<string, string>>,
   tsLibFiles: Readonly<Record<string, string>>,
 ): readonly Diagnostic[] {
   const files = new Map<string, string>();
-  for (const [k, v] of Object.entries(stagedFiles)) files.set(norm(k), v);
+  for (const [k, v] of Object.entries(stagedFiles)) files.set(normPath(k), v);
   for (const [k, v] of Object.entries(tsLibFiles)) {
-    const n = norm(k);
+    const n = normPath(k);
@@
   const host: ts.CompilerHost = {
     getSourceFile: (fileName, lang) => {
-      const txt = files.get(norm(fileName));
+      const txt = files.get(normPath(fileName));
       return txt === undefined ? undefined : ts.createSourceFile(fileName, txt, lang, true);
     },
     writeFile: () => undefined,
     getCurrentDirectory: () => "",
     getDirectories: () => [],
-    fileExists: (fileName) => files.has(norm(fileName)),
-    readFile: (fileName) => files.get(norm(fileName)),
-    getCanonicalFileName: (fileName) => norm(fileName),
+    fileExists: (fileName) => files.has(normPath(fileName)),
+    readFile: (fileName) => files.get(normPath(fileName)),
+    getCanonicalFileName: (fileName) => normPath(fileName),
     useCaseSensitiveFileNames: () => true,
     getNewLine: () => "\n",
     getDefaultLibFileName: (opts) => ts.getDefaultLibFileName(opts),
     resolveModuleNames: (names, containingFile) =>
       names.map((name) => {
         const pkgHit = PKG_ENTRY_MAP[name]?.find((c) => files.has(c));
         const hit =
-          pkgHit ?? (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOf(norm(containingFile)), name) : undefined);
+          pkgHit ?? (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOfPath(normPath(containingFile)), name) : undefined);
@@
   const roots = Object.keys(stagedFiles)
-    .map(norm)
+    .map(normPath)
     .filter((f) => f.endsWith(".ts") && !f.includes(".capcli/worktree/"));
```

#### `packages/governance/src/ts-lib-cache.adapter.ts`
```diff
 let cachedLibDir: string | null = null;
-let cachedLibFiles: Readonly<Record<string, string>> | null = null;
+const cachedLibFilesByDir = new Map<string, Readonly<Record<string, string>>>();
 
 export const resolveTsLibDirAdapter = (): string => {
   if (cachedLibDir === null) cachedLibDir = dirname(req.resolve("typescript/lib/lib.d.ts"));
   return cachedLibDir;
 };
 
 export const readTsLibFilesAdapter = (tsLibDir: string): Readonly<Record<string, string>> => {
-  if (cachedLibFiles !== null) return cachedLibFiles;
-  cachedLibFiles = Object.fromEntries(
+  const hit = cachedLibFilesByDir.get(tsLibDir);
+  if (hit !== undefined) return hit;
+  const files = Object.fromEntries(
     readdirSync(tsLibDir)
       .filter((f) => f.startsWith("lib") && f.endsWith(".d.ts"))
       .sort(cmpLex)
       .map((f) => [f, readFileSync(`${tsLibDir}/${f}`, "utf8")]),
   );
-  return cachedLibFiles;
+  cachedLibFilesByDir.set(tsLibDir, files);
+  return files;
 };
```

#### `packages/governance/src/staging.adapter.ts`
```diff
-import { type SourceArchive, assertEntityId, assertSafeRelativePath, createCapcliError, parseSystemManifestCore } from "@capcli/protocol";
+import {
+  ARCHIVE_LIMITS,
+  type SourceArchive,
+  assertEntityId,
+  assertSafeRelativePath,
+  createCapcliError,
+  parseSystemManifestCore,
+} from "@capcli/protocol";
 import type { StagedSourceTexts } from "./verify.types";
 
 const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;
-const WALK_SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);
@@
 export const readDirectoryTsFilesAdapter = (dirPath: string): Readonly<Record<string, string>> => {
   const out: Record<string, string> = {};
-  for (const entry of walkSafeDirAdapter(dirPath, { skipDirs: WALK_SKIP_DIRS })) {
+  for (const entry of walkSafeDirAdapter(dirPath, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
@@
 export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
   const manifestRaw = readOptionalFileTextAdapter(join(stagingDir, "system.manifest"));
   const systemManifest = parseSystemManifestCore(manifestRaw);
-  const files = walkSafeDirAdapter(stagingDir, { skipDirs: WALK_SKIP_DIRS });
+  const files = walkSafeDirAdapter(stagingDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS });
```

#### `packages/governance/src/bundle-fs.adapter.ts`
```diff
 import {
+  ARCHIVE_LIMITS,
   type RegistryJson,
   type StagedBundleArtifact,
   type VaultRef,
   assertBundleSha64,
   assertEntityId,
+  canonicalizeJcs,
   createCapcliError,
+  isVaultRef,
+  parseJcs,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 
-const WALK_SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);
-
 const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
@@
     const enc = new TextEncoder();
-    writeFileAtomicAdapter(join(tmpDir, "registry.json"), enc.encode(canonicalizeJcs(assertStrictJcs(staged.registry))));
+    writeFileAtomicAdapter(join(tmpDir, "registry.json"), enc.encode(canonicalizeJcs(staged.registry)));
     writeFileAtomicAdapter(join(tmpDir, "contracts.d.ts"), enc.encode(staged.contracts_dts));
-    writeFileAtomicAdapter(join(tmpDir, "vault_refs.json"), enc.encode(canonicalizeJcs(assertStrictJcs(staged.vault_refs))));
+    writeFileAtomicAdapter(join(tmpDir, "vault_refs.json"), enc.encode(canonicalizeJcs(staged.vault_refs)));
@@
   const vaultRefs: VaultRef[] = Array.isArray(rawRefs)
-    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && x.startsWith("vault://") ? [`vault://${x.slice(8)}`] : []))
+    ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && isVaultRef(x) ? [x] : []))
     : [];
   const files: Record<string, Uint8Array> = {};
-  for (const entry of walkSafeDirAdapter(dir, { skipDirs: WALK_SKIP_DIRS })) {
+  for (const entry of walkSafeDirAdapter(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
```

#### `packages/governance/src/bundler.adapter.ts`
```diff
 import { readCappedStreamAdapter, writeFileAtomicAdapter } from "@capcli/engine";
-import { type JcsValue, type ResourceSpec, createCapcliError, isPlainObject } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
+import { type JcsValue, type ResourceSpec, cmpLex, createCapcliError, isPlainObject, parseJcs } from "@capcli/protocol";
 import { type CellModuleDescriptor, isCellModuleDescriptor } from "./registry-mapper.core";
 import type { ScenarioHarnessArtifacts, ScenarioRunOutcome } from "./verify.types";
 
-const CELL_BOOTSTRAP = `import { parseJcs, canonicalizeJcs, assertStrictJcs } from "@capcli/sdk";
+const CELL_BOOTSTRAP = `import { parseJcs, canonicalizeJcs } from "@capcli/protocol";
 const request = parseJcs(await Bun.file(new URL("./descriptors.request.json", import.meta.url)).text());
@@
-await new Response(canonicalizeJcs(assertStrictJcs(out))).body.pipeTo(Bun.stdout.writer());
+await new Response(canonicalizeJcs(out)).body.pipeTo(Bun.stdout.writer());
 `;
 
 const SCENARIO_BOOTSTRAP = `import { createScenarioHarness } from ${JSON.stringify(new URL("./scenario-run.wire.ts", import.meta.url).href)};
 import { openEngineStore } from "@capcli/engine";
-const request = JSON.parse(await Bun.file(new URL("./scenarios.request.json", import.meta.url)).text());
+import { canonicalizeJcs, parseJcs } from "@capcli/protocol";
+const request = parseJcs(await Bun.file(new URL("./scenarios.request.json", import.meta.url)).text());
@@
-await new Response(JSON.stringify({ outcomes: out })).body.pipeTo(Bun.stdout.writer());
+await new Response(canonicalizeJcs({ outcomes: out })).body.pipeTo(Bun.stdout.writer());
 `;
@@
 export function bundleCellWorkersAdapter(
   stagingDir: string,
   entryPaths: Readonly<Record<string, string>>,
 ): Readonly<Record<string, Uint8Array>> {
   const out: Record<string, Uint8Array> = {};
-  for (const [id, entryPath] of Object.entries(entryPaths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
+  for (const [id, entryPath] of Object.entries(entryPaths).sort(([a], [b]) => cmpLex(a, b))) {
```

#### `packages/governance/src/contracts-dts.core.ts`
```diff
-import { cmpLex } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
+import { canonicalizeJcs, cmpLex } from "@capcli/protocol";
@@
-export const jcsStr = (value: JcsValue | object): string => canonicalizeJcs(assertStrictJcs(value));
+export const jcsStr = (value: JcsValue | object): string => canonicalizeJcs(value);
```

#### `packages/governance/src/openapi-parse.core.ts`
```diff
   createCapcliError,
   hasOwn,
+  isJcsObject,
+  parseJcs,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
```

#### `packages/governance/src/resource-codegen.core.ts`
```diff
-import { type OpenApiOpLock, assertEntityId, cmpLex, validateResourceSpecCore } from "@capcli/protocol";
+import { type OpenApiOpLock, assertEntityId, cmpLex } from "@capcli/protocol";
 import { assertResourceEntityIdCore } from "./openapi-parse.core";
@@
-export const assertGeneratedResourceSpecValidCore = (spec: Parameters<typeof validateResourceSpecCore>[0]): void =>
-  validateResourceSpecCore(spec);
```

#### `packages/governance/src/upcast.wire.ts`
```diff
-import { cellWorkerPath, readPendingUpcastCellsAdapter, readPendingUpcastSignalsAdapter } from "@capcli/engine";
+import { cellWorkerPath, readPendingUpcastCellsAdapter, readPendingUpcastSignalsAdapter, runColdUpcastWorker } from "@capcli/engine";
 import {
   type CellStateUpgrade,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type RegistryJson,
   type SignalPayloadUpgrade,
+  canonicalizeJcs,
   createCapcliError,
+  parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
-import { runColdUpcastWorkerAdapter } from "./upcast-worker.adapter";
@@
-    const res = await runColdUpcastWorkerAdapter(
+    const res = await runColdUpcastWorker(
       cellWorkerPath(bundleDir, row.cellType),
@@
-      const res = await runColdUpcastWorkerAdapter(
+      const res = await runColdUpcastWorker(
         cellWorkerPath(bundleDir, cellId),
```

#### `packages/governance/src/determinism.wire.ts`
```diff
 import {
   type CellFixtureTurn,
   type Diagnostic,
   type SystemLimits,
   type VerifyStageResult,
+  canonicalizeJcs,
   createCapcliError,
   resolveCellPartitionKey,
   toPrefetchedViewsMap,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
@@
-    if (canonicalizeJcs(assertStrictJcs(runA)) !== canonicalizeJcs(assertStrictJcs(runB))) {
+    if (canonicalizeJcs(runA) !== canonicalizeJcs(runB)) {
```

#### `packages/governance/src/bundle.wire.ts`
```diff
 import { join } from "node:path";
-import { sha256BytesAdapter } from "@capcli/engine";
+import { sha256BytesAdapter, sha256HexAdapter } from "@capcli/engine";
 import {
   CapcliDomainError,
   EXIT_CODES,
   type RegistryCellEntry,
   type RegistryViewEntry,
   type ResourceSpec,
   type SourceArchive,
   type StagedBundleArtifact,
   type VaultRef,
+  cmpLex,
   createCapcliError,
   createDiagnostic,
   normalizeArchiveEntriesCore,
 } from "@capcli/protocol";
-import { sha256Hex } from "@capcli/sdk";
@@
-  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))[0];
+  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
@@
-  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, cells, views, resources, sha256BytesAdapter));
+  const bundleSha = sha256HexAdapter(buildManifestSeedJsonCore(archive, cells, views, resources, sha256BytesAdapter));
```

#### `packages/governance/src/apply.wire.ts`
```diff
   type StagedBundleArtifact,
   type SystemLimits,
+  canonicalizeJcs,
   createCapcliError,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
@@
-        registry_json: canonicalizeJcs(assertStrictJcs(bundle.registry)),
+        registry_json: canonicalizeJcs(bundle.registry),
```

#### `packages/governance/src/verify.wire.ts`
```diff
-import { DIAGNOSTIC_CODES, createDiagnostic } from "@capcli/protocol";
+import { createDiagnostic, findDiagnosticCode } from "@capcli/protocol";
@@
-const isDiagnosticCode = (s: string): s is DiagnosticCode => DIAGNOSTIC_CODES.some((c) => c === s);
-
 export function runAstPurityStage(sources: StagedSourceTexts, options: VerifyOptions): VerifyStageResult {
@@
-      return createDiagnostic(isDiagnosticCode(o.code) ? o.code : "E_VERIFY_SCENARIO", `scenario ${label}: ${o.message}`, "cell");
+      return createDiagnostic(findDiagnosticCode(o.code) ?? "E_VERIFY_SCENARIO", `scenario ${label}: ${o.message}`, "cell");
```
*(Also drop unused `type DiagnosticCode` import from `verify.wire.ts`.)*

*(Say "next" for Part 5/5 — `@capcli/surface`, `@capcli/cli`, and tests.)*


### Part 5/5 — `@capcli/surface`, `@capcli/cli`, and tests

#### DELETE `packages/surface/src/dyffr.core.ts`
#### DELETE `packages/surface/src/registry-wire.core.ts`
#### DELETE `packages/surface/src/sync-token.core.ts`

#### `packages/surface/package.json`
```diff
     "@capcli/governance": "workspace:*",
-    "@capcli/sdk": "workspace:*",
     "@dyffr/codec": "^1.0.0",
```

#### `packages/surface/src/archive.core.ts`
```diff
-const BUNDLE_FILE_RE = /^(?:registry\.json|contracts\.d\.ts|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;
+export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;
+export const BUNDLE_FILE_RE: RegExp = /^(?:registry\.json|contracts\.d\.ts|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;
```

#### `packages/surface/src/fs.adapter.ts`
```diff
 import {
   ARCHIVE_LIMITS,
   FROZEN_LIMITS,
   type StagedBundleArtifact,
   assertBundleSha64,
   assertSafeRelativePath,
   cmpLex,
   createCapcliError,
   extractErrCode,
 } from "@capcli/protocol";
+import { BUNDLE_ENTRY_RE } from "./archive.core";
 
 const utf8 = new TextDecoder("utf-8", { fatal: true });
 const enc = new TextEncoder();
 const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;
-const BUNDLE_ENTRY_RE = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;
```

#### `packages/surface/src/archive.wire.ts`
```diff
 import {
+  ARCHIVE_LIMITS,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
   type SourceArchive,
   type SystemBlobConfig,
   createCapcliError,
+  isJcsObject,
   normalizeArchiveEntriesCore,
+  parseJcs,
   parseSystemManifestCore,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import { mapBlobRefsCore, validateBundleExportFilesCore } from "./archive.core";
@@
-export function encodeBase64(bytes: Uint8Array): string {
-  return encodeBase64BytesAdapter(bytes);
-}
-
-export function decodeBase64(b64: string): Uint8Array {
-  return decodeBase64Adapter(b64);
-}
-
 export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
@@
-  if (rawArchive["entries"].length > 1_024)
-    throw createCapcliError("E_EGRESS_OVERFLOW", "archive exceeds 1024 files", "caller", rawArchive["entries"].length, 1_024);
+  if (rawArchive["entries"].length > ARCHIVE_LIMITS.MAX_FILES) {
+    throw createCapcliError(
+      "E_EGRESS_OVERFLOW",
+      `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
+      "caller",
+      rawArchive["entries"].length,
+      ARCHIVE_LIMITS.MAX_FILES,
+    );
+  }
```

#### `packages/surface/src/actions.wire.ts`
```diff
   createNoActiveBundleError,
+  isJcsObject,
   parseCellRef,
+  parseJcs,
   parseSignalTarget,
   resolveCellPartitionKey,
   toPrefetchedViewsMap,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
```

#### `packages/surface/src/caps-projection.core.ts`
```diff
   type RegistryCellEntry,
   type RegistryJson,
+  canonicalizeJcs,
 } from "@capcli/protocol";
-import { canonicalizeJcs } from "@capcli/sdk";
```

#### `packages/surface/src/daemon-boot.wire.ts`
```diff
-  const webhookRef: { current: WebhookServerHandle | undefined; entries: readonly WebhookEntry[] } = { current: undefined, entries: [] };
+  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
@@
     initialWebhook = await startHooks(webhooks);
     webhookRef.current = initialWebhook;
-    webhookRef.entries = webhooks;
     // Hot-reload binds the new webhook server BEFORE closing the old one; the old server stays
     // alive untouched when the new bind fails.
     const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
       const prev = webhookRef.current;
       const next = await startHooks(entries);
-      webhookRef.entries = entries;
       webhookRef.current = next;
       await prev?.stop();
     };
```

#### `packages/surface/src/verbs.wire.ts`
```diff
-import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError, resolveSubcommand } from "@capcli/protocol";
+import {
+  DATA_SUBCOMMANDS,
+  type EngineStoreHandle,
+  PERMIT_SUBCOMMANDS,
+  type SourceArchive,
+  createCapcliError,
+  pickOneOf,
+} from "@capcli/protocol";
@@
 function localVerbRoutes(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
   positional: readonly string[],
+  remoteArchive?: SourceArchive,
 ): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
   const target = positional[0] ?? "";
   const arg2 = positional[1] ?? "";
   const emitPayload = positional[1] ?? "";
   return {
     status: () => runStatusVerb(store, ctx, opts),
     emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
-    verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
+    verify: () =>
+      runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }, remoteArchive),
     apply: () => runApplyVerb(store, ctx, opts, target),
     permit: () => {
-      const sub = resolveSubcommand(PERMIT_SUBCOMMANDS, target);
+      const sub = pickOneOf(PERMIT_SUBCOMMANDS, target);
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
       return runPermitVerb(store, ctx, sub, arg2, opts);
     },
     data: () => {
-      const sub = resolveSubcommand(DATA_SUBCOMMANDS, target);
+      const sub = pickOneOf(DATA_SUBCOMMANDS, target);
       if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
       return runDataVerb(store, ctx, sub, arg2, opts);
     },
   };
 }
 
 export function dispatchControlVerb(
   store: EngineStoreHandle,
   ctx: SurfaceContext,
   parsed: ParsedCommand,
+  remoteArchive?: SourceArchive,
 ): Promise<VerbResult> | VerbResult {
@@
-  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb]();
+  return localVerbRoutes(store, ctx, parsed.options, parsed.positional, remoteArchive)[routeVerb]();
 }
```

#### `packages/surface/src/dyffr-dispatch.wire.ts`
```diff
 import {
-  AWAITING_APPROVAL_STATUS,
   type AuthenticatedPermit,
@@
 import { assertSyncFlagsAllowedCore, resolveEffectiveTtyCore, resolveSessionIdCore } from "./surface-policy.core";
-import { runVerifyVerb } from "./surface-verify.wire";
 import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
 import { dispatchControlVerb } from "./verbs.wire";
@@
   if (verb === "query") {
-    if (targetArg === AWAITING_APPROVAL_STATUS || targetArg === "pending_applies") assertPendingAppliesRootScope(auth);
+    if (targetArg === "pending_applies") assertPendingAppliesRootScope(auth);
     if (!authorizeRight(auth.rights, `view:${targetArg}`))
@@
 async function runControlVerb(
   deps: CapcliTransportDeps,
   input: TransportInvocationInput,
   ctx: SurfaceContext,
   parsed: ParsedCommand,
   auth: AuthenticatedPermit,
   effectiveTty: boolean,
+  remoteArchive?: SourceArchive,
 ): Promise<CommandRunOutcome> {
@@
-  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed);
+  const result = await dispatchControlVerb(deps.store, effectiveCtx, effectiveParsed, remoteArchive);
@@
-  if (cmdSpec.verb === "verify") {
-    const sliceCell =
-      parsed.options.sliceCell ??
-      (parsed.positional[0] !== undefined && parsed.positional[0].length > 0 ? parsed.positional[0] : undefined);
-    return {
-      kind: "ok",
-      result: await runVerifyVerb(deps.store, ctx, { ...parsed.options, sliceCell }, remoteArchive),
-      opts: parsed.options,
-      effectiveTty,
-    };
-  }
-  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty);
+  return runControlVerb(deps, syncInput, ctx, parsed, auth, effectiveTty, remoteArchive);
```

#### `packages/surface/src/dyffr-options.core.ts`
```diff
   TAINT_VALUES,
+  canonicalizeJcs,
   coerceCliFlagValue,
   createCapcliError,
+  pickOneOf,
   resolveCommandSpec,
 } from "@capcli/protocol";
-import { canonicalizeJcs } from "@capcli/sdk";
 import type { TransportInvocationInput } from "@dyffr/contracts";
 import type { ParsedCommand, VerbCommandOptions } from "./surface.types";
 
 const SPEC_BY_WIRE_KEY = new Map(CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]));
 const RESOLUTIONS: readonly ("ok" | "fail")[] = Object.freeze(["ok", "fail"]);
 
-const isMember = <T extends string>(allowed: readonly T[], v: string): v is T => {
-  for (const m of allowed) if (m === v) return true;
-  return false;
-};
-
 const posStrOpt = (val: JcsValue | undefined): string | undefined => {
@@
     strIn: <T extends string>(k: string, allowed: readonly T[]): T | undefined => {
       const v = read(k);
       if (typeof v !== "string" || v.length === 0) return undefined;
-      return isMember(allowed, v) ? v : undefined;
+      return pickOneOf(allowed, v);
     },
```

#### `packages/surface/src/dyffr-sync.wire.ts`
```diff
-import { parseRegistryJsonCore, readActiveBundle, readActiveState, sha256HexAdapter } from "@capcli/engine";
+import { readActiveRegistryJson, readRuntimeMetaAdapter, sha256HexAdapter } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type CapcliTransportVerb,
-  type EngineStoreHandle,
   type JcsObject,
   type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
+  canonicalizeJcs,
   createCapcliError,
+  isJcsObject,
+  parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import { type FramePayload, type JsonObject, type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
+import { parseToken } from "@dyffr/viewsig";
@@
 import { extractRegistryViewEntryCore } from "./sync-cache.core";
-import { buildSyncCryptoProvider, checkEmitIfState, parseSyncToken, runSyncReadCycle } from "./sync-cache.wire";
+import { buildSyncCryptoProvider, checkEmitIfState, runSyncReadCycle } from "./sync-cache.wire";
@@
-function readActiveWireRegistry(store: EngineStoreHandle): RegistryJson | null {
-  const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
-}
-
 function resolveEmitFencePayload(
@@
 ): Promise<VerbResult> {
-  const { meta } = readActiveState(deps.store);
-  const registry = readActiveWireRegistry(deps.store);
+  const meta = readRuntimeMetaAdapter(deps.store);
+  const registry = readActiveRegistryJson(deps.store);
@@
 ): Promise<VerbResult> {
-  const { meta } = readActiveBundle(deps.store);
+  const meta = readRuntimeMetaAdapter(deps.store);
@@
 ): Promise<EmitPreFlightResult> {
-  const { meta } = readActiveState(deps.store);
-  const registry = readActiveWireRegistry(deps.store);
+  const meta = readRuntimeMetaAdapter(deps.store);
+  const registry = readActiveRegistryJson(deps.store);
@@
-  const tok = parseSyncToken(input.sync.ifState ?? "");
+  const tok = parseToken(input.sync.ifState ?? "");
```

#### `packages/surface/src/emit-admit.wire.ts`
```diff
   type ViewFenceSpec,
+  canonicalizeJcs,
   createCapcliError,
 } from "@capcli/protocol";
-import { canonicalizeJcs } from "@capcli/sdk";
```

#### `packages/surface/src/jcs-payload.core.ts`
```diff
-import { type JcsObject, type JcsValue, createCapcliError, getDotPath, stripUndefined } from "@capcli/protocol";
-import { assertStrictJcs, isJcsObject } from "@capcli/sdk";
+import { type JcsObject, type JcsValue, assertStrictJcs, createCapcliError, getDotPath, isJcsObject, stripUndefined } from "@capcli/protocol";
```

#### `packages/surface/src/permit-data.wire.ts`
```diff
-import { unlinkSync } from "node:fs";
 import {
   authorizeRight,
   createBackupSnapshot,
   findApprovalGate,
   getBlob,
   grantPermit,
   grantPermitFromGrantor,
   listPermits,
   narrowScopeKey,
-  parseRegistryJsonCore,
-  readActiveBundle,
+  readActiveRegistryJson,
   reconcileAmbiguousIo,
   reloadVaultCacheAdapter,
   repairQuarantinedCell,
   restoreFromSnapshot,
   revokePermit,
   setVaultSecret,
+  unlinkFileAdapter,
 } from "@capcli/engine";
 import {
   type AuthenticatedPermit,
   type DataSubcommand,
   type EngineStoreHandle,
   FROZEN_LIMITS,
   type PermitGrantInput,
   type PermitSubcommand,
-  type RegistryJson,
   type VaultRef,
   assertSafeRelativePath,
   createCapcliError,
   createNoActiveBundleError,
+  parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
@@
-function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
-  const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
-}
-
 function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
@@
-  const registry = readActiveRegistryWireJson(store);
+  const registry = readActiveRegistryJson(store);
@@
-  const reg = readActiveRegistryWireJson(store);
+  const reg = readActiveRegistryJson(store);
@@
     } finally {
       // The server-side temp snapshot is always removed after base64 encoding (or on failure).
-      unlinkSync(snap.filePath);
+      unlinkFileAdapter(snap.filePath);
     }
```

#### `packages/surface/src/registry-projection.wire.ts`
```diff
   inspectPermit,
   narrowScopeKey,
-  parseRegistryJsonCore,
-  readActiveBundle,
+  readActiveRegistryJson,
   readCellSummariesAdapter,
   readCellSummaryByTypeAdapter,
   readCommittedTransitionCountsAdapter,
   readJournalByCorrScopedAdapter,
   readJournalTurnByIdAdapter,
   readJournalTurnsAdapter,
   readResourceAmbiguousCountAdapter,
+  readRuntimeMetaAdapter,
   readSessionJournalRowsAdapter,
 } from "@capcli/engine";
@@
-function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
-  const { bundle } = readActiveBundle(store);
-  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
-}
-
 function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
@@
-  const { meta } = readActiveBundle(store);
-  const registry = readActiveRegistryWireJson(store);
+  const meta = readRuntimeMetaAdapter(store);
+  const registry = readActiveRegistryJson(store);
@@
-  const active = readActiveRegistryWireJson(store);
+  const active = readActiveRegistryJson(store);
@@
-  const registry = readActiveRegistryWireJson(store);
+  const registry = readActiveRegistryJson(store);
```

#### `packages/surface/src/rpc-codec.core.ts`
```diff
-import { type JcsObject, type JcsValue, TRANSPORT_HEADERS, createCapcliError, optNum, optStr, stripUndefined } from "@capcli/protocol";
-import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
+import {
+  type JcsObject,
+  type JcsValue,
+  TRANSPORT_HEADERS,
+  assertStrictJcs,
+  createCapcliError,
+  isJcsObject,
+  optNum,
+  optStr,
+  parseJcs,
+  stripUndefined,
+} from "@capcli/protocol";
```

#### `packages/surface/src/rpc-server.adapter.ts`
```diff
 const utf8 = new TextDecoder("utf-8", { fatal: true });
-const errCode = (err: Error | null): string | undefined => (err !== null ? extractErrCode(err) : undefined);
@@
-  } catch (err) {
-    if (errCode(err instanceof Error ? err : null) === "ENOENT") return;
+  } catch (err) {
+    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return;
     throw err;
   }
   try {
     const sock = await Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
     sock.end();
     throw createCapcliError("E_IO_UPSTREAM", `rpc socket already bound by live daemon: ${rawPath}`);
   } catch (err) {
-    const c = errCode(err instanceof Error ? err : null);
+    const c = extractErrCode(err instanceof Error ? err : null);
     if (c !== "ECONNREFUSED" && c !== "ENOENT") throw err;
   }
   try {
     unlinkSync(rawPath);
   } catch (err) {
-    if (errCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
+    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
   }
```

#### `packages/surface/src/rpc-server.wire.ts`
```diff
 import {
-  DIAGNOSTIC_CODES,
   type JcsObject,
   type JcsValue,
   type SourceArchive,
+  canonicalizeJcs,
   createCapcliError,
   createDiagnostic,
+  findDiagnosticCode,
   getDiagnosticExitCode,
+  parseJcs,
 } from "@capcli/protocol";
-import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { decodeTransportArchive } from "./archive.wire";
 import { mapTransportFailureCore, toRpcErrorLine } from "./error-map.core";
-import { buildWireTransportEnvelopeCore, decodeTransportResultCore, encodeTransportResultCore } from "./rpc-codec.core";
+import { encodeTransportResultCore } from "./rpc-codec.core";
@@
 const formatRpcLineError = (msg: string, code?: string): string => {
-  const diagCode = code !== undefined ? DIAGNOSTIC_CODES.find((c) => c === code) : undefined;
+  const diagCode = code !== undefined ? findDiagnosticCode(code) : undefined;
@@
-export function buildWireTransportEnvelope(...) { ... }
-export function decodeTransportResult(...) { ... }
```

#### `packages/surface/src/surface-policy.core.ts`
```diff
   type CliFlagSpec,
+  DAY_MS,
   FROZEN_LIMITS,
@@
-const DURATION_UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
+const DURATION_UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS };
```

#### `packages/surface/src/surface-verify.wire.ts`
```diff
   type VerifyReport,
   assertSafeRelativePath,
+  canonicalizeJcs,
   createCapcliError,
   createDiagnostic,
 } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
@@
-export function generateSkillMd(): string {
-  return renderSkillMdCore();
-}
-
 export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd?: string): readonly string[] {
@@
-      "registry.json": encodeUtf8(canonicalizeJcs(assertStrictJcs(report.staged_bundle.registry))),
+      "registry.json": encodeUtf8(canonicalizeJcs(report.staged_bundle.registry)),
```

#### `packages/surface/src/sync-cache.wire.ts`
```diff
-import { type DiagnosticCode, type RegistryViewEntry, type ViewFenceSpec, createCapcliError, stripUndefined } from "@capcli/protocol";
-import { assertStrictJcs, canonicalizeJcs, hmacSha256Hex, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
+import { hmacSha256HexAdapter, sha256HexAdapter } from "@capcli/engine";
+import {
+  type DiagnosticCode,
+  type RegistryViewEntry,
+  type ViewFenceSpec,
+  canonicalizeJcs,
+  createCapcliError,
+  isJcsObject,
+  parseJcs,
+  stripUndefined,
+} from "@capcli/protocol";
@@
     putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
       raw.putState(
         meta.scope,
         canonicalizeJcs(stripUndefined(meta)),
         record,
-        canonicalizeJcs(assertStrictJcs(record.entities)),
+        canonicalizeJcs(record.entities),
         config.maxBaselinesPerScope,
       ),
@@
   const key =
     masterKey !== undefined && masterKey.length > 0
-      ? sha256Hex(buildMasterHmacInputCore(masterKey))
+      ? sha256HexAdapter(buildMasterHmacInputCore(masterKey))
       : loadOrCreateHmacKeyAdapter(config.hmacKeyPath);
-  return { hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, buildHmacMessageCore(value, fieldPath)) };
+  return { hmac: (value: string, fieldPath?: string): string => hmacSha256HexAdapter(key, buildHmacMessageCore(value, fieldPath)) };
@@
-export function parseSyncToken(rawToken: string): ParsedToken | null {
-  return parseToken(rawToken);
-}
```

#### `packages/surface/src/sync-options.core.ts`
```diff
   createCapcliError,
+  isJcsObject,
   isOutputFormat,
 } from "@capcli/protocol";
-import { isJcsObject } from "@capcli/sdk";
```

#### `packages/surface/src/views.wire.ts`
```diff
   narrowScopeKey,
-  readActiveBundle,
   readAttentionSnapshotAdapter,
   readLastJournalRowAdapter,
+  readRuntimeMetaAdapter,
 } from "@capcli/engine";
@@
   const safeId = assertSafeId(viewId, "view_id");
-  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readActiveBundle(store).meta.active_bundle_sha;
+  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMetaAdapter(store).active_bundle_sha;
@@
-  const { meta } = readActiveBundle(store);
+  const meta = readRuntimeMetaAdapter(store);
```

#### `packages/surface/src/dyffr.wire.ts`
```diff
-export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
-  return buildSyncDbConfigCore(stateDir);
-}
-
```
*(Also drop unused `SurfaceSyncDbConfig` import from `dyffr.wire.ts`.)*

#### `packages/surface/src/index.ts`
```diff
 export {
   collectWorktreeArchive,
-  decodeBase64,
   decodeTransportArchive,
-  encodeBase64,
   encodeTransportArchive,
   readWorkspaceBlobPolicy,
   resolveBlobRefsAsync,
   resolveClientPayloadInput,
   uploadWorkspaceBlob,
   writeBundleExportFiles,
   writeClientOutputFile,
 } from "./archive.wire";
@@
 export {
   TRANSPORT_CAPABILITIES,
-  buildSyncDbConfig,
   buildTransportDeps,
@@
 export {
+  decodeBase64Adapter,
+  encodeBase64BytesAdapter,
   fileExistsAdapter,
@@
 export {
-  buildWireTransportEnvelope,
   createDaemonRpcLineHandler,
-  decodeTransportResult,
   resolveDaemonBindSocket,
   startDaemonRpcHttpListener,
   startDaemonRpcListener,
 } from "./rpc-server.wire";
+export { buildWireTransportEnvelopeCore, decodeTransportResultCore } from "./rpc-codec.core";
+export { renderSkillMdCore } from "./skill.core";
@@
-export { generateSkillMd, runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
+export { runApplyVerb, runVerifyVerb, verifySurfaceConformance } from "./surface-verify.wire";
```

#### `packages/surface/test/surface-core.test.ts`
```diff
-import { CLI_FLAG_SPECS, DYFFR_FLAG_SPECS, EXIT_CODES } from "@capcli/protocol";
+import { CLI_FLAG_SPECS, EXIT_CODES } from "@capcli/protocol";
@@
 describe("skill.md and CLI flags stay aligned", () => {
-  const knownFlags: ReadonlySet<string> = new Set([...CLI_FLAG_SPECS, ...DYFFR_FLAG_SPECS].map((s) => s.cliFlag));
+  const knownFlags: ReadonlySet<string> = new Set(CLI_FLAG_SPECS.map((s) => s.cliFlag));
```

#### `packages/cli/package.json`
```diff
     "@capcli/governance": "workspace:*",
-    "@capcli/sdk": "workspace:*",
     "@capcli/contracts": "workspace:*",
```

#### `packages/cli/src/rpc-client.adapter.ts`
```diff
 import { lstatSync, realpathSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
-import { FROZEN_LIMITS, assertSafeRelativePath, concatBytes, createCapcliError, extractErrCode } from "@capcli/protocol";
+import { readCappedStreamAdapter } from "@capcli/engine";
+import { FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, extractErrCode } from "@capcli/protocol";
 import { writeAtomicBytesAdapter } from "./stdio.adapter";
 
 const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);
-const errCodeOf = (err: Error | undefined | null): string | undefined => extractErrCode(err);
 const escapesBase = (base: string, target: string, allowEqual: boolean): boolean => {
@@
   } catch (err) {
-    const code = errCodeOf(err instanceof Error ? err : undefined);
+    const code = extractErrCode(err instanceof Error ? err : undefined);
@@
-export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
+export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array, baseDir: string = process.cwd()): void {
   const clean = assertSafeRelativePath(rawPath);
-  const realCwd = realpathSync(process.cwd());
-  const target = resolve(realCwd, clean);
-  if (escapesBase(realCwd, target, false)) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
+  const realBase = realpathSync(baseDir);
+  const target = resolve(realBase, clean);
+  if (escapesBase(realBase, target, false)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes workspace: ${rawPath}`, "caller");
   }
   for (let probe = target; ; ) {
     try {
-      if (escapesBase(realCwd, realpathSync(probe), true)) {
-        throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd via symlink: ${rawPath}`, "caller");
+      if (escapesBase(realBase, realpathSync(probe), true)) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes workspace via symlink: ${rawPath}`, "caller");
       }
       break;
     } catch (err) {
-      if (errCodeOf(err instanceof Error ? err : undefined) !== "ENOENT") throw err;
+      if (extractErrCode(err instanceof Error ? err : undefined) !== "ENOENT") throw err;
       try {
         lstatSync(probe);
         throw createCapcliError("E_CONTRACT_VIOLATION", `dangling symlink at output path: ${rawPath}`, "caller");
       } catch (linkErr) {
-        if (errCodeOf(linkErr instanceof Error ? linkErr : undefined) !== "ENOENT") throw linkErr;
+        if (extractErrCode(linkErr instanceof Error ? linkErr : undefined) !== "ENOENT") throw linkErr;
       }
       const parent = dirname(probe);
       if (parent === probe) break;
       probe = parent;
     }
   }
   writeAtomicBytesAdapter(target, bytes);
 }
@@
   if (res.body === null) return (await res.text()).trim();
-  const reader = res.body.getReader();
-  const chunks: Uint8Array[] = [];
-  let total = 0;
-  for (;;) {
-    const { done, value } = await reader.read();
-    if (done) break;
-    total += value.byteLength;
-    if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
-      await reader.cancel();
-      throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
-    }
-    chunks.push(value);
-  }
-  return new TextDecoder().decode(concatBytes(chunks)).trim();
+  return new TextDecoder().decode(await readCappedStreamAdapter(res.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc response")).trim();
 }
```

#### `packages/cli/src/rpc-client.wire.ts`
```diff
 import {
-  DIAGNOSTIC_CODES,
   type DiagnosticCode,
   FROZEN_LIMITS,
   type JcsObject,
   type JcsValue,
   TRANSPORT_HEADERS,
+  canonicalizeJcs,
   createCapcliError,
+  findDiagnosticCode,
+  isJcsObject,
+  parseJcs,
   parseRootConfigCore,
   stripBearerPrefix,
   stripUndefined,
 } from "@capcli/protocol";
-import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type RpcRemoteResult,
   TRANSPORT_CAPABILITIES,
   assertJcsObjectCore,
   buildTransportCommandsCore,
-  buildWireTransportEnvelope,
+  buildWireTransportEnvelopeCore,
   collectWorktreeArchive,
-  decodeBase64,
-  decodeTransportResult,
-  encodeBase64,
+  decodeBase64Adapter,
+  decodeTransportResultCore,
+  encodeBase64BytesAdapter,
   encodeTransportArchive,
@@
-const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => {
-  for (const code of DIAGNOSTIC_CODES) if (code === raw) return code;
-  return undefined;
-};
-
 export async function invokeRpcControlVerb(
@@
-    { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), ...(mime !== undefined ? { mime } : {}), b64: encodeBase64(bytes) },
+    {
+      ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
+      ...(mime !== undefined ? { mime } : {}),
+      b64: encodeBase64BytesAdapter(bytes),
+    },
@@
-function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
+function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string, workspaceDir: string): void {
   if (!hasRequestedOutFileCore(input)) return;
   const outFile =
     typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
-  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
+  if (outFile !== undefined && outFile.length > 0) {
+    writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText), workspaceDir);
+  }
 }
@@
-        writeRequestedOutFile(input, json);
+        writeRequestedOutFile(input, json, workspaceDir);
@@
-      const { result: res, clientFiles } = decodeTransportResult(await invokeRpcSocketAdapter(endpoint, line));
+      const { result: res, clientFiles } = decodeTransportResultCore(await invokeRpcSocketAdapter(endpoint, line));
       if (res.outcome === "OK") {
         if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
           const meta = parseJcs(res.frame.json);
           const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
           const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
           await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha, !keepSkillMd);
         }
-        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
-        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
+        for (const [path, b64] of Object.entries(clientFiles)) {
+          writeConfinedClientFileAdapter(path, decodeBase64Adapter(b64), workspaceDir);
+        }
+        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir);
       }
@@
-  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
+  return canonicalizeJcs(buildWireTransportEnvelopeCore(input, args, permitToken, session, wireArchive));
```

#### `packages/cli/src/channel.wire.ts`
```diff
   buildParsedCommandFromTransportCore,
-  buildSyncDbConfig,
+  buildSyncDbConfigCore,
   buildTransportDeps,
@@
-    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
+    const syncDbHandle = openSyncCacheDb(buildSyncDbConfigCore(ctx.stateDir));
@@
-  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText));
+  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText), ctx.workspaceDir);
```

#### `packages/cli/src/lifecycle.wire.ts`
```diff
-  buildSyncDbConfig,
+  buildSyncDbConfigCore,
   buildTransportDeps,
@@
-    syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
+    syncDbHandle = openSyncCacheDb(buildSyncDbConfigCore(ctx.stateDir));
```

#### `packages/cli/src/init.wire.ts`
```diff
   type SchemaNode,
   createCapcliError,
+  isJcsObject,
+  parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type SurfaceContext,
   type VerbCommandOptions,
   type VerbResult,
   fileExistsAdapter,
-  generateSkillMd,
   materializeEmbeddedSdkAdapter,
   materializeWorktreeSdk,
   newTraceIdAdapter,
+  renderSkillMdCore,
   resolveWorkspaceMirrorAdapter,
   writeTextFileAdapter,
 } from "@capcli/surface";
@@
-      writeTextFileAdapter(track(`${workspaceDir}/SKILL.md`), generateSkillMd());
+      writeTextFileAdapter(track(`${workspaceDir}/SKILL.md`), renderSkillMdCore());
@@
-  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd());
+  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore());
```

#### `packages/cli/test/cli-surface.test.ts`
```diff
   isPlainObject,
+  parseJcs,
   reqPlainObj,
   reqStr,
   reqStrArr,
 } from "@capcli/protocol";
-import { parseJcs } from "@capcli/sdk";
```

---

**Done (5/5).** Remaining conscious deferrals (require runtime/schema redesign, not targeted diff patches): moving `materializeEmbeddedSdkAdapter` out of `surface/src/fs.adapter.ts` into `cli`, splitting `sqlite-governance.adapter.ts` / `permit-data.wire.ts` / `surface-policy.core.ts` into domain modules, moving `denial`/`thrash` into `engine`, unifying `NodeNext` vs `bundler` `tsconfig`s, and deriving `sql-proof.core.ts` `TABLES` from a shared schema catalog with `CORE_SCHEMA_DDL`.
