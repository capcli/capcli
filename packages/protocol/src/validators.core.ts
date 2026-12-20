import { AUTH_TYPES, HTTP_METHODS, WEBHOOK_SCHEMES } from "./enums.core.js";
import { createCapcliError } from "./errors.core.js";
import { parseSignalTarget } from "./grammar.core.js";
import { isValidJcsValue } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import type { EndpointRef, ResourceSpec, VaultRef } from "./resource.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char filter
export const CTRL_RE: RegExp = /[\x00-\x1f\x7f]/;
export const CRLF_RE: RegExp = /[\r\n\0]/;

export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function pickOneOf<T extends string>(values: readonly T[], raw: string): T | undefined {
  return values.find((v) => v === raw);
}

export function isPlainObject(
  value: object | string | number | boolean | bigint | symbol | null | undefined,
): value is Readonly<Record<string, JcsValue>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: object | null = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasCtrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function stripUndefined<T extends object>(obj: T): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const entry of Object.entries(obj)) {
    const key = entry[0];
    const value = entry[1];
    if (value !== undefined && isValidJcsValue(value)) out[key] = value;
  }
  return out;
}

export function extractErrCode(err: Error | object | string | number | boolean | null | undefined): string | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(err, "code");
  const value: JcsValue | object | bigint | symbol = descriptor?.value;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function assertEntityId(value: string, label: string): string {
  if (!ENTITY_ID_RE.test(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

export function assertFieldPath(value: string, label: string): string {
  if (!FIELD_PATH_RE.test(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

export function assertSha256Hex(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid sha256 hex digest", culprit);
  return digest;
}

export function assertBundleSha64(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest))
    throw createCapcliError("E_CONTRACT_VIOLATION", "bundle sha256 must be the full 64-char lowercase hex digest", culprit);
  return digest;
}

export function assertSnapshotId(value: string): string {
  if (!SNAPSHOT_ID_RE.test(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe snapshot id ${value}`, "engine");
  return value;
}

export function assertSafeRelativePath(rawPath: string): string {
  if (
    CTRL_RE.test(rawPath) ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    /^[a-zA-Z]:/.test(rawPath) ||
    rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  const clean = rawPath.replace(/^(?:\.\/)+/, "");
  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim())) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  return clean;
}

export const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;
const assertVaultRef = (value: string): VaultRef => (isVaultRef(value) ? value : failResource(`invalid vaultRef ${JSON.stringify(value)}`));
export const isEndpointRef = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;

function failResource(msg: string): never {
  throw createCapcliError("E_VERIFY_RESOURCE", msg, "caller");
}

function assertHeaderName(value: string, label: string): string {
  if (value.length === 0 || CRLF_RE.test(value) || CTRL_RE.test(value))
    return failResource(`${label} must be a clean non-empty header name`);
  return value;
}

function webhookVaultRefs(resource: ResourceSpec): readonly VaultRef[] {
  const webhook = resource.webhook;
  if (webhook === undefined) return [];
  const refs = typeof webhook.vaultRef === "string" ? [webhook.vaultRef] : webhook.vaultRef;
  if (refs.length === 0) return failResource("webhook requires at least one vaultRef");
  return refs;
}

export function validateResourceSpecCore(resource: ResourceSpec): void {
  assertEntityId(resource.id, "resource id");
  if (!isEndpointRef(resource.http.baseUrlRef)) failResource(`invalid baseUrlRef ${JSON.stringify(resource.http.baseUrlRef)}`);
  if (!AUTH_TYPES.includes(resource.http.auth.type)) failResource(`invalid auth type ${resource.http.auth.type}`);
  assertVaultRef(resource.http.auth.vaultRef);
  if (!Number.isSafeInteger(resource.http.rateLimit.callsPerMin) || resource.http.rateLimit.callsPerMin < 1)
    failResource("rateLimit.callsPerMin must be a positive integer");
  if (!Number.isSafeInteger(resource.http.rateLimit.callsPerMonth) || resource.http.rateLimit.callsPerMonth < 1)
    failResource("rateLimit.callsPerMonth must be a positive integer");

  const opEntries = Object.entries(resource.operations);
  if (opEntries.length === 0) failResource(`resource ${resource.id} requires at least one operation`);
  if (opEntries.length > FROZEN_LIMITS.MAX_OPENAPI_OPS)
    failResource(`resource ${resource.id} exceeds ${FROZEN_LIMITS.MAX_OPENAPI_OPS} operations`);
  for (const [name, op] of opEntries) {
    assertEntityId(name, "operation name");
    if (!HTTP_METHODS.includes(op.method)) failResource(`invalid http method ${op.method} on ${name}`);
    if (
      !op.path.startsWith("/") ||
      op.path.includes("..") ||
      op.path.includes("//") ||
      op.path.includes("://") ||
      CRLF_RE.test(op.path) ||
      CTRL_RE.test(op.path)
    ) {
      failResource(`invalid path ${JSON.stringify(op.path)} on ${name}`);
    }
    if (op.idempotencyHeader !== undefined) assertHeaderName(op.idempotencyHeader, `${name}.idempotencyHeader`);
    if (op.delivery === "idempotent" && (op.method === "POST" || op.method === "PATCH") && op.idempotencyHeader === undefined)
      failResource(`idempotent ${op.method} ${name} requires idempotencyHeader`);
  }

  if (resource.openapi_lock !== undefined) {
    const lock = resource.openapi_lock;
    assertSha256Hex(lock.specSha256);
    if (!Array.isArray(lock.ops) || lock.ops.length === 0) failResource("openapi_lock ops must be non-empty");
    for (const op of lock.ops) {
      assertEntityId(op, "openapi_lock op");
      if (!hasOwn(resource.operations, op)) failResource(`openapi_lock op ${op} missing from operations`);
    }
  }

  if (resource.webhook !== undefined) {
    const webhook = resource.webhook;
    assertHeaderName(webhook.signatureHeader, "webhook.signatureHeader");
    if (!WEBHOOK_SCHEMES.includes(webhook.scheme)) failResource(`invalid webhook scheme ${webhook.scheme}`);
    if (!Number.isFinite(webhook.toleranceSeconds) || webhook.toleranceSeconds <= 0) failResource("webhook.toleranceSeconds must be > 0");
    if (parseSignalTarget(webhook.target).kind !== "cell") failResource("webhook.target must be a cell message");
    if ((webhook.scopeKey !== undefined) === (webhook.scopeKeyFrom !== undefined))
      failResource("webhook requires exactly one of scopeKey or scopeKeyFrom");
    if (webhook.scopeKey !== undefined) {
      if (webhook.scopeKey.length === 0) failResource("webhook.scopeKey must be non-empty");
      if (webhook.scopeKey === "*") failResource("webhook.scopeKey cannot be wildcard");
    }
    if (webhook.scopeKeyFrom !== undefined && webhook.scopeKeyFrom.length === 0) failResource("webhook.scopeKeyFrom must be non-empty");
    if (webhook.partitionKeyFrom !== undefined && webhook.partitionKeyFrom.length === 0)
      failResource("webhook.partitionKeyFrom must be non-empty");
    if (webhook.payloadMap !== undefined) {
      for (const [key, value] of Object.entries(webhook.payloadMap)) {
        if (key.length === 0 || value.length === 0) failResource("webhook.payloadMap entries must be non-empty");
      }
    }
  }

  const declared = new Set<string>(resource.vault_refs);
  for (const ref of [resource.http.auth.vaultRef, ...webhookVaultRefs(resource)]) {
    if (!declared.has(ref)) failResource(`vault_ref ${ref} missing from declared vault_refs`);
  }
}
