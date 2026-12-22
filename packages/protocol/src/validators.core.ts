import { AUTH_TYPES, HTTP_METHODS, WEBHOOK_SCHEMES } from "./enums.types.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { parseSignalTargetCore } from "./grammar.core.js";
import { isValidJcsValueCore } from "./jcs.core.js";
import { FROZEN_LIMITS } from "./limits.types.js";
import { CRLF_RE } from "./patterns.types.js";
import {
  assertEntityIdCore,
  assertSha256HexCore,
  hasCtrlCharCore,
  hasOwnCore,
  isEndpointRefCore,
  isVaultRefCore,
} from "./primitives.core.js";
import type { ResourceOpSpec, ResourceSpec, VaultRef, WebhookSpec } from "./resource.types.js";
import type { JcsObject } from "./wire.types.js";

export function stripUndefinedCore<T extends object>(obj: T): JcsObject {
  const out: Record<string, JcsObject[string]> = {};
  for (const entry of Object.entries(obj)) {
    const key = entry[0];
    const value = entry[1];
    if (value !== undefined && isValidJcsValueCore(value)) out[key] = value;
  }
  return out;
}

function failResource(msg: string): never {
  throw createCapcliErrorCore("E_VERIFY_RESOURCE", msg, "caller");
}

const assertVaultRef = (value: string): VaultRef =>
  isVaultRefCore(value) ? value : failResource(`invalid vaultRef ${JSON.stringify(value)}`);

function assertHeaderName(value: string, label: string): string {
  if (value.length === 0 || hasCtrlCharCore(value)) return failResource(`${label} must be a clean non-empty header name`);
  return value;
}

function webhookVaultRefs(resource: ResourceSpec): readonly VaultRef[] {
  const webhook = resource.webhook;
  if (webhook === undefined) return [];
  const refs = typeof webhook.vaultRef === "string" ? [webhook.vaultRef] : webhook.vaultRef;
  if (refs.length === 0) return failResource("webhook requires at least one vaultRef");
  return refs;
}

function validateHttp(resource: ResourceSpec): void {
  assertEntityIdCore(resource.id, "resource id");
  if (!isEndpointRefCore(resource.http.baseUrlRef)) failResource(`invalid baseUrlRef ${JSON.stringify(resource.http.baseUrlRef)}`);
  if (!AUTH_TYPES.includes(resource.http.auth.type)) failResource(`invalid auth type ${resource.http.auth.type}`);
  assertVaultRef(resource.http.auth.vaultRef);
  if (!Number.isSafeInteger(resource.http.rateLimit.callsPerMin) || resource.http.rateLimit.callsPerMin < 1)
    failResource("rateLimit.callsPerMin must be a positive integer");
  if (!Number.isSafeInteger(resource.http.rateLimit.callsPerMonth) || resource.http.rateLimit.callsPerMonth < 1)
    failResource("rateLimit.callsPerMonth must be a positive integer");
}

const hasInvalidOpPath = (op: ResourceOpSpec): boolean =>
  !op.path.startsWith("/") ||
  op.path.includes("..") ||
  op.path.includes("//") ||
  op.path.includes("://") ||
  CRLF_RE.test(op.path) ||
  hasCtrlCharCore(op.path);

function validateOperation(name: string, op: ResourceOpSpec): void {
  assertEntityIdCore(name, "operation name");
  if (!HTTP_METHODS.includes(op.method)) failResource(`invalid http method ${op.method} on ${name}`);
  if (hasInvalidOpPath(op)) failResource(`invalid path ${JSON.stringify(op.path)} on ${name}`);
  if (op.idempotencyHeader !== undefined) assertHeaderName(op.idempotencyHeader, `${name}.idempotencyHeader`);
  if (op.delivery === "idempotent" && (op.method === "POST" || op.method === "PATCH") && op.idempotencyHeader === undefined)
    failResource(`idempotent ${op.method} ${name} requires idempotencyHeader`);
}

function validateOperations(resource: ResourceSpec): void {
  const opEntries = Object.entries(resource.operations);
  if (opEntries.length === 0) failResource(`resource ${resource.id} requires at least one operation`);
  if (opEntries.length > FROZEN_LIMITS.MAX_OPENAPI_OPS)
    failResource(`resource ${resource.id} exceeds ${FROZEN_LIMITS.MAX_OPENAPI_OPS} operations`);
  for (const [name, op] of opEntries) validateOperation(name, op);
}

function validateOpenApiLock(resource: ResourceSpec): void {
  if (resource.openapi_lock === undefined) return;
  const lock = resource.openapi_lock;
  assertSha256HexCore(lock.specSha256);
  if (!Array.isArray(lock.ops) || lock.ops.length === 0) failResource("openapi_lock ops must be non-empty");
  for (const op of lock.ops) {
    assertEntityIdCore(op, "openapi_lock op");
    if (!hasOwnCore(resource.operations, op)) failResource(`openapi_lock op ${op} missing from operations`);
  }
}

function validateWebhookScope(webhook: WebhookSpec): void {
  if ((webhook.scopeKey !== undefined) === (webhook.scopeKeyFrom !== undefined))
    failResource("webhook requires exactly one of scopeKey or scopeKeyFrom");
  if (webhook.scopeKey !== undefined) {
    if (webhook.scopeKey.length === 0) failResource("webhook.scopeKey must be non-empty");
    if (webhook.scopeKey === "*") failResource("webhook.scopeKey cannot be wildcard");
  }
  if (webhook.scopeKeyFrom !== undefined && webhook.scopeKeyFrom.length === 0) failResource("webhook.scopeKeyFrom must be non-empty");
  if (webhook.partitionKeyFrom !== undefined && webhook.partitionKeyFrom.length === 0)
    failResource("webhook.partitionKeyFrom must be non-empty");
}

function validateWebhookPayloadMap(webhook: WebhookSpec): void {
  if (webhook.payloadMap === undefined) return;
  for (const [key, value] of Object.entries(webhook.payloadMap)) {
    if (key.length === 0 || value.length === 0) failResource("webhook.payloadMap entries must be non-empty");
  }
}

function validateWebhook(resource: ResourceSpec): void {
  if (resource.webhook === undefined) return;
  const webhook = resource.webhook;
  assertHeaderName(webhook.signatureHeader, "webhook.signatureHeader");
  if (!WEBHOOK_SCHEMES.includes(webhook.scheme)) failResource(`invalid webhook scheme ${webhook.scheme}`);
  if (!Number.isFinite(webhook.toleranceSeconds) || webhook.toleranceSeconds <= 0) failResource("webhook.toleranceSeconds must be > 0");
  if (parseSignalTargetCore(webhook.target).kind !== "cell") failResource("webhook.target must be a cell message");
  validateWebhookScope(webhook);
  validateWebhookPayloadMap(webhook);
}

function validateDeclaredVaultRefs(resource: ResourceSpec): void {
  const declared = new Set<string>(resource.vault_refs);
  for (const ref of [resource.http.auth.vaultRef, ...webhookVaultRefs(resource)]) {
    if (!declared.has(ref)) failResource(`vault_ref ${ref} missing from declared vault_refs`);
  }
}

export function validateResourceSpec(resource: ResourceSpec): void {
  validateHttp(resource);
  validateOperations(resource);
  validateOpenApiLock(resource);
  validateWebhook(resource);
  validateDeclaredVaultRefs(resource);
}
