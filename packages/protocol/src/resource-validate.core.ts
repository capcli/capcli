import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { AUTH_TYPES, HTTP_METHODS, WEBHOOK_SCHEMES } from "./enums.core.js";
import { CRLF_RE } from "./ids.core.js";
import { assertEntityId, assertSha256Hex, isEndpointRef, isVaultRef } from "./ids.core.js";
import { hasCtrlChar } from "./ids.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { hasOwn, isArrayOf, objectEntries } from "./object.core.js";
import type { ResourceOpSpec, ResourceSpec, VaultRef, WebhookSpec } from "./resource.types.js";
import { parseSignalTarget } from "./target.core.js";

function failResource(msg: string): never {
  throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: msg, culprit: "caller" });
}

function assertHeaderName(value: string, label: string): string {
  if (value.length === 0 || hasCtrlChar(value)) return failResource(`${label} must be a clean non-empty header name`);
  return value;
}

function webhookVaultRefs(resource: ResourceSpec): readonly VaultRef[] {
  const webhook = resource.webhook;
  if (webhook === undefined) return [];
  const refs = typeof webhook.vault_ref === "string" ? [webhook.vault_ref] : webhook.vault_ref;
  if (refs.length === 0) return failResource("webhook requires at least one vault_ref");
  return refs;
}

function validateHttp(resource: ResourceSpec): void {
  assertEntityId(resource.id, "resource id");
  if (!isEndpointRef(resource.http.base_url_ref)) failResource(`invalid base_url_ref ${JSON.stringify(resource.http.base_url_ref)}`);
  if (!AUTH_TYPES.includes(resource.http.auth.type)) failResource(`invalid auth type ${resource.http.auth.type}`);
  if (!isVaultRef(resource.http.auth.vault_ref)) failResource(`invalid vault_ref ${JSON.stringify(resource.http.auth.vault_ref)}`);
  if (!Number.isSafeInteger(resource.http.rate_limit.calls_per_min) || resource.http.rate_limit.calls_per_min < 1)
    failResource("rate_limit.calls_per_min must be a positive integer");
  if (!Number.isSafeInteger(resource.http.rate_limit.calls_per_month) || resource.http.rate_limit.calls_per_month < 1)
    failResource("rate_limit.calls_per_month must be a positive integer");
}

const hasInvalidOpPath = (op: ResourceOpSpec): boolean =>
  !op.path.startsWith("/") ||
  op.path.includes("..") ||
  op.path.includes("//") ||
  op.path.includes("://") ||
  CRLF_RE.test(op.path) ||
  hasCtrlChar(op.path);

function validateOperation(name: string, op: ResourceOpSpec): void {
  assertEntityId(name, "operation name");
  if (!HTTP_METHODS.includes(op.method)) failResource(`invalid http method ${op.method} on ${name}`);
  if (hasInvalidOpPath(op)) failResource(`invalid path ${JSON.stringify(op.path)} on ${name}`);
  if (op.idempotency_header !== undefined) assertHeaderName(op.idempotency_header, `${name}.idempotency_header`);
  if (op.delivery === "idempotent" && (op.method === "POST" || op.method === "PATCH") && op.idempotency_header === undefined)
    failResource(`idempotent ${op.method} ${name} requires idempotency_header`);
}

function validateOperations(resource: ResourceSpec): void {
  const opEntries = objectEntries(resource.operations);
  if (opEntries.length === 0) failResource(`resource ${resource.id} requires at least one operation`);
  if (opEntries.length > FROZEN_LIMITS.MAX_OPENAPI_OPS)
    failResource(`resource ${resource.id} exceeds ${FROZEN_LIMITS.MAX_OPENAPI_OPS} operations`);
  for (const [name, op] of opEntries) validateOperation(name, op);
}

function validateOpenApiLock(resource: ResourceSpec): void {
  if (resource.openapi_lock === undefined) return;
  const lock = resource.openapi_lock;
  assertSha256Hex(lock.spec_sha256);
  if (!isArrayOf(lock.ops) || lock.ops.length === 0) failResource("openapi_lock ops must be non-empty");
  for (const op of lock.ops) {
    assertEntityId(op, "openapi_lock op");
    if (!hasOwn(resource.operations, op)) failResource(`openapi_lock op ${op} missing from operations`);
  }
}

function validateWebhookScope(webhook: WebhookSpec): void {
  if ((webhook.scope_key !== undefined) === (webhook.scope_key_from !== undefined))
    failResource("webhook requires exactly one of scope_key or scope_key_from");
  if (webhook.scope_key !== undefined) {
    if (webhook.scope_key.length === 0) failResource("webhook.scope_key must be non-empty");
    if (webhook.scope_key === "*") failResource("webhook.scope_key cannot be wildcard");
  }
  if (webhook.scope_key_from !== undefined && webhook.scope_key_from.length === 0) failResource("webhook.scope_key_from must be non-empty");
  if (webhook.partition_key_from !== undefined && webhook.partition_key_from.length === 0)
    failResource("webhook.partition_key_from must be non-empty");
}

function validateWebhookPayloadMap(webhook: WebhookSpec): void {
  if (webhook.payload_map === undefined) return;
  for (const [key, value] of objectEntries(webhook.payload_map)) {
    if (key.length === 0 || value.length === 0) failResource("webhook.payload_map entries must be non-empty");
  }
}

function validateWebhook(resource: ResourceSpec): void {
  if (resource.webhook === undefined) return;
  const webhook = resource.webhook;
  assertHeaderName(webhook.signature_header, "webhook.signature_header");
  if (!WEBHOOK_SCHEMES.includes(webhook.scheme)) failResource(`invalid webhook scheme ${webhook.scheme}`);
  if (!Number.isFinite(webhook.tolerance_seconds) || webhook.tolerance_seconds <= 0) failResource("webhook.tolerance_seconds must be > 0");
  if (parseSignalTarget(webhook.target).kind !== "cell") failResource("webhook.target must be a cell message");
  validateWebhookScope(webhook);
  validateWebhookPayloadMap(webhook);
}

function validateDeclaredVaultRefs(resource: ResourceSpec): void {
  const declared = new Set<string>(resource.vault_refs);
  for (const ref of [resource.http.auth.vault_ref, ...webhookVaultRefs(resource)]) {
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

/** Webhook scope must resolve to a concrete scope key; empty/wildcard never admits. */
export function validateWebhookScopeCore(resolvedScope: string): string {
  if (resolvedScope.length === 0 || resolvedScope === "*") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "webhook scope_key cannot be empty or wildcard",
      culprit: "caller",
    });
  }
  return resolvedScope;
}
