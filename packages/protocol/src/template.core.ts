import { AUTH_TYPES, AWAITING_APPROVAL_STATUS, CRLF_RE, ENTITY_ID_RE, FROZEN_LIMITS, HTTP_METHODS } from "./constants.core.js";
import { SHA256_HEX_RE, WEBHOOK_SCHEMES, assertEntityId, assertSha256Hex, assertVaultRef, hasCtrlChar } from "./constants.core.js";
import { isEndpointRef, isVaultRef } from "./constants.core.js";
import { assertClosedKeys, optStr } from "./decode.core.js";
import type { DecodeFail } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError } from "./diagnostics.core.js";
import type { CellMessageManifest, TransitionPair } from "./engine.types.js";
import { parseViewProvidersCore } from "./manifest.core.js";
import { assertSafeRelativePath, isPortableRelativePathCore, pathFoldKeyCore } from "./path.core.js";
import { hasOwn, isArrayOf, isJcsObject, objectEntries } from "./primitives.core.js";
import type { HttpAuthType, InitTemplateManifest, ResourceOpSpec, ResourceSpec, ServerKind, TemplateServerSpec } from "./system.types.js";
import type { VaultRef, WebhookSpec } from "./system.types.js";
import { parseSignalTarget } from "./target.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const MANIFEST_KEYS: readonly string[] = ["version", "name", "description", "view_providers", "files", "files_sha256", "servers"];
const SERVER_KEYS: readonly string[] = ["id", "kind", "bin", "bin_sha256", "read_after_write", "max_restart_attempts", "max_mem_mb", "env"];
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_BANNED_PREFIXES: readonly string[] = ["CAPCLI_", "LD_", "DYLD_", "BUN_", "NODE_OPTIONS"];
const ENV_BANNED_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "TEMP",
  "TMP",
];

export const isBannedServerEnvKeyCore = (key: string): boolean => {
  const upper = key.toUpperCase();
  return ENV_BANNED_KEYS.includes(upper) || ENV_BANNED_PREFIXES.some((prefix) => upper.startsWith(prefix));
};

export const isAbsoluteBinPathCore = (bin: string): boolean => bin.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(bin) || bin.startsWith("\\\\");

export const isExtensionBinPathCore = (serverId: string, bin: string): boolean => {
  if (bin.includes("\\") || bin.includes("\0")) return false;
  const segments = bin.split("/");
  if (segments.length < 4) return false;
  if (segments[0] !== "private" || segments[1] !== "extensions" || segments[2] !== serverId) return false;
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
};
const MAX_MEM_MB = Math.floor(Number.MAX_SAFE_INTEGER / 1_048_576);

const reqManifestStr = (rec: JcsObject, key: string, label: string): string => {
  const value = rec[key];
  if (typeof value !== "string" || value.length === 0 || hasCtrlChar(value)) return contractFail(`${label} must be a non-empty string`);
  return value;
};

const optSha256 = (rec: JcsObject, key: string, label: string, failFn: DecodeFail = contractFail): string | undefined => {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) return failFn(`${label} must be a 64-char lowercase hex sha256`);
  return value;
};

const parseTemplatePath = (raw: JcsValue | undefined, label: string): string => {
  if (typeof raw !== "string" || raw.length === 0) return contractFail(`${label} must be a non-empty relative path string`);
  const clean = assertSafeRelativePath(raw);
  if (!isPortableRelativePathCore(clean)) return contractFail(`${label} is not a portable relative path: ${JSON.stringify(raw)}`);
  return clean;
};

const parseFiles = (rec: JcsObject): readonly string[] => {
  const raw = rec["files"];
  if (!isArrayOf(raw)) return contractFail("template manifest files must be an array of relative path strings");
  const files = raw.map((entry, idx) => parseTemplatePath(entry, `template manifest files[${idx}]`));
  const seen = new Set<string>();
  for (const file of files) {
    const folded = pathFoldKeyCore(file);
    if (seen.has(folded)) return contractFail(`template manifest files has duplicate path ${JSON.stringify(file)}`);
    seen.add(folded);
  }
  return Object.freeze(files);
};

const parseFilesSha256 = (rec: JcsObject, files: readonly string[]): Readonly<Record<string, string>> | undefined => {
  const raw = rec["files_sha256"];
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return contractFail("template manifest files_sha256 must be an object mapping file paths to sha256 digests");
  const out: Record<string, string> = {};
  for (const [path, digest] of Object.entries(raw)) {
    const clean = parseTemplatePath(path, "template manifest files_sha256 key");
    if (!files.includes(clean)) return contractFail(`template manifest files_sha256 key ${JSON.stringify(path)} is not listed in files`);
    if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest))
      return contractFail(`template manifest files_sha256[${JSON.stringify(path)}] must be a 64-char lowercase hex sha256`);
    if (Object.hasOwn(out, clean)) return contractFail(`template manifest files_sha256 has duplicate path ${JSON.stringify(clean)}`);
    out[clean] = digest;
  }
  return Object.freeze(out);
};

export function parseServerEnvSpec(
  rec: JcsObject,
  label: string,
  failFn: DecodeFail = contractFail,
): Readonly<Record<string, string>> | undefined {
  const raw = rec["env"];
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return failFn(`${label}.env must be an object mapping env names to strings`);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY_RE.test(key)) return failFn(`${label}.env has invalid env name ${JSON.stringify(key)}`);
    if (isBannedServerEnvKeyCore(key)) return failFn(`${label}.env key ${JSON.stringify(key)} is banned`);
    if (typeof value !== "string" || hasCtrlChar(value)) return failFn(`${label}.env[${JSON.stringify(key)}] must be a string`);
    out[key] = value;
  }
  return Object.freeze(out);
}

interface TemplateServerIdentity {
  readonly id: string;
  readonly kind: "view" | "sink";
}

const parseServerIdentity = (raw: JcsObject, label: string): TemplateServerIdentity => {
  const id = reqManifestStr(raw, "id", `${label}.id`);
  if (!ENTITY_ID_RE.test(id)) return contractFail(`${label}.id must be a server id`);
  const kindRaw = raw["kind"];
  if (kindRaw !== "view" && kindRaw !== "sink") return contractFail(`${label}.kind must be "view" or "sink"`);
  return { id, kind: kindRaw };
};

export interface ServerBinSpec {
  readonly bin?: string | undefined;
  readonly bin_sha256?: string | undefined;
}

export interface ParseServerBinOpts {
  readonly id: string;
  readonly kind: ServerKind;
  readonly label: string;
  readonly require_extension_bin?: boolean | undefined;
  readonly require_bin_sha?: boolean | undefined;
  readonly fail?: DecodeFail | undefined;
}

const assertServerBinPath = (bin: string, opts: ParseServerBinOpts, failFn: DecodeFail): string => {
  if (bin.includes("\0")) return failFn(`${opts.label}.bin must not contain NUL`);
  if (opts.require_extension_bin === true) {
    const clean = parseTemplatePath(bin, `${opts.label}.bin`);
    if (!isExtensionBinPathCore(opts.id, clean))
      return failFn(`${opts.label}.bin must be inside ${JSON.stringify(`private/extensions/${opts.id}/`)}`);
    return clean;
  }
  if (!isAbsoluteBinPathCore(bin) && !isExtensionBinPathCore(opts.id, bin))
    return failFn(
      `${opts.label}.bin ${JSON.stringify(bin)} must be an absolute path or strictly inside private/extensions/${opts.id}/; bare package specifiers are rejected`,
    );
  return bin;
};

const binRequired = (opts: ParseServerBinOpts): boolean =>
  opts.kind === "view" || opts.kind === "sink" || opts.require_extension_bin === true;

export function parseServerBinSpec(rec: JcsObject, opts: ParseServerBinOpts): ServerBinSpec {
  const failFn = opts.fail ?? contractFail;
  const binRaw = optStr(rec, "bin", { label: `${opts.label}.bin`, non_empty: true, fail: failFn });
  const binSha256 = optSha256(rec, "bin_sha256", `${opts.label}.bin_sha256`, failFn);
  if (binRequired(opts) && binRaw === undefined) return failFn(`${opts.label}.bin is required for kind ${opts.kind}`);
  if (binRaw === undefined && binSha256 !== undefined) return failFn(`${opts.label}.bin_sha256 requires bin`);
  if (binRaw === undefined) return {};
  const bin = assertServerBinPath(binRaw, opts, failFn);
  if (opts.require_bin_sha === true && binSha256 === undefined)
    return failFn(`${opts.label}.bin requires bin_sha256 under profile isolated and for kind view|sink`);
  return { bin, ...(binSha256 !== undefined ? { bin_sha256: binSha256 } : {}) };
}

interface TemplateServerLimits {
  readonly readAfterWrite: boolean;
  readonly maxRestart: number;
  readonly maxMemMb: number | undefined;
}

const parseServerLimits = (raw: JcsObject, label: string): TemplateServerLimits => {
  const readAfterWrite = raw["read_after_write"];
  if (typeof readAfterWrite !== "boolean") return contractFail(`${label}.read_after_write must be a boolean`);
  const maxRestart = raw["max_restart_attempts"];
  if (typeof maxRestart !== "number" || !Number.isSafeInteger(maxRestart) || maxRestart < 0 || maxRestart > 100)
    return contractFail(`${label}.max_restart_attempts must be an integer 0..100`);
  const maxMemRaw = raw["max_mem_mb"];
  if (
    maxMemRaw !== undefined &&
    (typeof maxMemRaw !== "number" || !Number.isSafeInteger(maxMemRaw) || maxMemRaw < 1 || maxMemRaw > MAX_MEM_MB)
  )
    return contractFail(`${label}.max_mem_mb must be a positive integer`);
  return { readAfterWrite, maxRestart, maxMemMb: typeof maxMemRaw === "number" ? maxMemRaw : undefined };
};

const parseServer = (raw: JcsValue, idx: number): TemplateServerSpec => {
  const label = `template manifest servers[${idx}]`;
  if (!isJcsObject(raw)) return contractFail(`${label} must be an object`);
  assertClosedKeys(raw, SERVER_KEYS, label);
  const { id, kind } = parseServerIdentity(raw, label);
  const binSpec = parseServerBinSpec(raw, { id, kind, label, require_extension_bin: true });
  const bin = binSpec.bin ?? contractFail(`${label}.bin is required for kind ${kind}`);
  const binSha256 = binSpec.bin_sha256;
  const { readAfterWrite, maxRestart, maxMemMb } = parseServerLimits(raw, label);
  const env = parseServerEnvSpec(raw, label);
  return Object.freeze({
    id,
    kind,
    bin,
    ...(binSha256 !== undefined ? { bin_sha256: binSha256 } : {}),
    read_after_write: readAfterWrite,
    max_restart_attempts: maxRestart,
    ...(maxMemMb !== undefined ? { max_mem_mb: maxMemMb } : {}),
    ...(env !== undefined ? { env } : {}),
  });
};

const parseServers = (rec: JcsObject): readonly TemplateServerSpec[] | undefined => {
  const raw = rec["servers"];
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw)) return contractFail("template manifest servers must be an array");
  const servers = raw.map((entry, idx) => parseServer(entry, idx));
  const ids = servers.map((server) => server.id);
  if (new Set(ids).size !== ids.length) return contractFail("template manifest servers has duplicate ids");
  return Object.freeze(servers);
};

export function parseTemplateManifestCore(raw: unknown): InitTemplateManifest {
  if (!isJcsObject(raw)) return contractFail("template manifest must be a JSON object");
  assertClosedKeys(raw, MANIFEST_KEYS, "template manifest");
  if (raw["version"] !== 1) return contractFail("template manifest version must be 1");
  const name = reqManifestStr(raw, "name", "template manifest name");
  if (!ENTITY_ID_RE.test(name)) return contractFail("template manifest name must be an id");
  const description = reqManifestStr(raw, "description", "template manifest description");
  const files = parseFiles(raw);
  const viewProviders = parseViewProvidersCore(raw["view_providers"], "template manifest");
  const filesSha256 = parseFilesSha256(raw, files);
  const servers = parseServers(raw);
  return Object.freeze({
    version: 1,
    name,
    description,
    ...(viewProviders !== undefined ? { view_providers: viewProviders } : {}),
    files,
    ...(filesSha256 !== undefined ? { files_sha256: filesSha256 } : {}),
    ...(servers !== undefined ? { servers } : {}),
  });
}

function assertHeaderName(value: string, label: string): string {
  if (value.length === 0 || hasCtrlChar(value))
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `${label} must be a clean non-empty header name`, culprit: "caller" });
  return value;
}

function webhookVaultRefs(resource: ResourceSpec): readonly VaultRef[] {
  const webhook = resource.webhook;
  if (webhook === undefined) return [];
  const refs = typeof webhook.vault_ref === "string" ? [webhook.vault_ref] : webhook.vault_ref;
  if (refs.length === 0)
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook requires at least one vault_ref", culprit: "caller" });
  return refs;
}

function validateHttp(resource: ResourceSpec): void {
  assertEntityId(resource.id, "resource id");
  if (!isEndpointRef(resource.http.base_url_ref))
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: `invalid base_url_ref ${JSON.stringify(resource.http.base_url_ref)}`,
      culprit: "caller",
    });
  if (!AUTH_TYPES.includes(resource.http.auth.type))
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `invalid auth type ${resource.http.auth.type}`, culprit: "caller" });
  if (!isVaultRef(resource.http.auth.vault_ref))
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: `invalid vault_ref ${JSON.stringify(resource.http.auth.vault_ref)}`,
      culprit: "caller",
    });
  if (!Number.isSafeInteger(resource.http.rate_limit.calls_per_min) || resource.http.rate_limit.calls_per_min < 1)
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: "rate_limit.calls_per_min must be a positive integer",
      culprit: "caller",
    });
  if (!Number.isSafeInteger(resource.http.rate_limit.calls_per_month) || resource.http.rate_limit.calls_per_month < 1)
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: "rate_limit.calls_per_month must be a positive integer",
      culprit: "caller",
    });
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
  if (!HTTP_METHODS.includes(op.method))
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `invalid http method ${op.method} on ${name}`, culprit: "caller" });
  if (hasInvalidOpPath(op))
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `invalid path ${JSON.stringify(op.path)} on ${name}`, culprit: "caller" });
  if (op.idempotency_header !== undefined) assertHeaderName(op.idempotency_header, `${name}.idempotency_header`);
  if (op.delivery === "idempotent" && (op.method === "POST" || op.method === "PATCH") && op.idempotency_header === undefined)
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: `idempotent ${op.method} ${name} requires idempotency_header`,
      culprit: "caller",
    });
}

function validateOperations(resource: ResourceSpec): void {
  const opEntries = objectEntries(resource.operations);
  if (opEntries.length === 0)
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: `resource ${resource.id} requires at least one operation`,
      culprit: "caller",
    });
  if (opEntries.length > FROZEN_LIMITS.MAX_OPENAPI_OPS)
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: `resource ${resource.id} exceeds ${FROZEN_LIMITS.MAX_OPENAPI_OPS} operations`,
      culprit: "caller",
    });
  for (const [name, op] of opEntries) validateOperation(name, op);
}

function validateOpenApiLock(resource: ResourceSpec): void {
  if (resource.openapi_lock === undefined) return;
  const lock = resource.openapi_lock;
  assertSha256Hex(lock.spec_sha256);
  if (!isArrayOf(lock.ops) || lock.ops.length === 0)
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "openapi_lock ops must be non-empty", culprit: "caller" });
  for (const op of lock.ops) {
    assertEntityId(op, "openapi_lock op");
    if (!hasOwn(resource.operations, op))
      throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `openapi_lock op ${op} missing from operations`, culprit: "caller" });
  }
}

function validateWebhookScope(webhook: WebhookSpec): void {
  if ((webhook.scope_key !== undefined) === (webhook.scope_key_from !== undefined))
    throw createCapcliError({
      code: "E_VERIFY_RESOURCE",
      remedy: "webhook requires exactly one of scope_key or scope_key_from",
      culprit: "caller",
    });
  if (webhook.scope_key !== undefined) {
    if (webhook.scope_key.length === 0)
      throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.scope_key must be non-empty", culprit: "caller" });
    if (webhook.scope_key === "*")
      throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.scope_key cannot be wildcard", culprit: "caller" });
  }
  if (webhook.scope_key_from !== undefined && webhook.scope_key_from.length === 0)
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.scope_key_from must be non-empty", culprit: "caller" });
  if (webhook.partition_key_from !== undefined && webhook.partition_key_from.length === 0)
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.partition_key_from must be non-empty", culprit: "caller" });
}

function validateWebhookPayloadMap(webhook: WebhookSpec): void {
  if (webhook.payload_map === undefined) return;
  for (const [key, value] of objectEntries(webhook.payload_map)) {
    if (key.length === 0 || value.length === 0)
      throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.payload_map entries must be non-empty", culprit: "caller" });
  }
}

function validateWebhook(resource: ResourceSpec): void {
  if (resource.webhook === undefined) return;
  const webhook = resource.webhook;
  assertHeaderName(webhook.signature_header, "webhook.signature_header");
  if (!WEBHOOK_SCHEMES.includes(webhook.scheme))
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: `invalid webhook scheme ${webhook.scheme}`, culprit: "caller" });
  if (!Number.isFinite(webhook.tolerance_seconds) || webhook.tolerance_seconds <= 0)
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.tolerance_seconds must be > 0", culprit: "caller" });
  if (parseSignalTarget(webhook.target).kind !== "cell")
    throw createCapcliError({ code: "E_VERIFY_RESOURCE", remedy: "webhook.target must be a cell message", culprit: "caller" });
  validateWebhookScope(webhook);
  validateWebhookPayloadMap(webhook);
}

function validateDeclaredVaultRefs(resource: ResourceSpec): void {
  const declared = new Set<string>(resource.vault_refs);
  for (const ref of [resource.http.auth.vault_ref, ...webhookVaultRefs(resource)]) {
    if (!declared.has(ref))
      throw createCapcliError({
        code: "E_VERIFY_RESOURCE",
        remedy: `vault_ref ${ref} missing from declared vault_refs`,
        culprit: "caller",
      });
  }
}

export function validateResourceSpec(resource: ResourceSpec): void {
  validateHttp(resource);
  validateOperations(resource);
  validateOpenApiLock(resource);
  validateWebhook(resource);
  validateDeclaredVaultRefs(resource);
}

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

export function rankApprovalGateMessage(name: string, spec: CellMessageManifest, transitions: readonly TransitionPair[]): number {
  const hasGateId = spec.schema.kind === "object" && hasOwn(spec.schema.properties, "gate_id");
  const fromGate = transitions.some(([from]) => from === AWAITING_APPROVAL_STATUS);
  if (name === "approve") return 4;
  if (hasGateId && fromGate) return 3;
  if (hasGateId) return 2;
  if (fromGate) return 1;
  return spec.require_right?.startsWith("approve:") ? 0 : -1;
}

export const RESOURCE_AUTH_SPEC: {
  readonly kind: "struct";
  readonly fields: {
    readonly type: { readonly kind: "enum"; readonly values: readonly HttpAuthType[] };
    readonly vault_ref: { readonly kind: "custom"; readonly decode: (value: JcsValue) => VaultRef };
  };
} = {
  kind: "struct",
  fields: {
    type: { kind: "enum", values: AUTH_TYPES },
    vault_ref: {
      kind: "custom",
      decode: (value: JcsValue): VaultRef => assertVaultRef(typeof value === "string" ? value : ""),
    },
  },
};
