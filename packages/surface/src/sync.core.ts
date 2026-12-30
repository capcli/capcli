import {
  CapcliDomainError,
  type CaughtFailure,
  DiagCode,
  type DiagnosticCode,
  type ExternalViewSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  type RegistryViewColumn,
  SYNC_ARG_KEYS_CORE,
  type SchemaNode,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  type ViewSpec,
  assertClosedKeys,
  assertJcsObject,
  classifyErrorInstance,
  classifySchemaField,
  contractError,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  isPlainRecord,
  objectEntries,
  objectValues,
  optStr,
  parseJsonValue,
  reqStr,
  schemaColumnType,
  validatedSyncValueCore,
} from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import {
  type AuthzIdentity,
  DyffrDomainError,
  type DyffrErrorDetails,
  type EntityPolicyConfig,
  type EntityRecord,
  type JsonObject,
  type JsonValue,
  type ScopeMetadata,
  type TransportInvocationInput,
  ViewSigError,
} from "@dyffr/contracts";
import { assertBudgetCore } from "./args.core.js";
import { buildViewSpecCore, getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core.js";
import type { SurfaceSyncDbConfig } from "./transport.types.js";

function extractViewSpecCore(registry: RegistryJson | null, viewId: string): ViewSpec {
  if (registry === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `no active bundle for view ${viewId}; run capcli verify && capcli apply`,
      culprit: "caller",
    });
  const entry = registry.views[viewId];
  if (entry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown view ${viewId}` });
  return entry;
}
export function compileEntityPolicyConfigCore(entry: ViewSpec): EntityPolicyConfig<EntityRecord> {
  const parts = partitionColumns(entry);
  return {
    key: entry.key_col,
    identity: parts.identity,
    volatile: parts.volatile,
    secret: parts.secret,
    noise: parts.noise,
    knownPaths: parts.knownPaths,
  };
}
function partitionColumns(entry: ViewSpec): {
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
  readonly knownPaths: readonly string[];
} {
  const identity: string[] = [];
  const volatile: string[] = [];
  const secret: string[] = [];
  const noise: string[] = [];
  const knownPaths: string[] = [];
  for (const col of entry.columns) {
    knownPaths.push(col.name);
    switch (col.field_class) {
      case "identity":
        identity.push(col.name);
        break;
      case "volatile":
        volatile.push(col.name);
        break;
      case "secret":
        secret.push(col.name);
        break;
      case "noise":
        noise.push(col.name);
        break;
    }
  }
  return { identity, volatile, secret, noise, knownPaths };
}
export function scalarFenceColsCore(entry: ViewSpec): readonly string[] {
  const jsonCols = new Set(entry.columns.filter((col) => col.type === "json").map((col) => col.name));
  return entry.fence_cols.filter((col) => !jsonCols.has(col));
}
export function mergeFenceFieldsCore(fields: readonly string[] | undefined, entry: ViewSpec): readonly string[] | undefined {
  if (fields === undefined) return fields;
  const merged = new Set(fields);
  for (const col of scalarFenceColsCore(entry)) merged.add(col);
  return [...merged];
}

export function resolveRegisteredViewEntryCore(registry: RegistryJson | null, viewId: string): ViewSpec {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractViewSpecCore(registry, viewId);
}

export function resolveExternalViewSpecCore(registry: RegistryJson | null, target: string): ExternalViewSpec {
  if (registry === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `no active bundle for view ${target}; run capcli verify && capcli apply`,
      culprit: "caller",
    });
  const spec = registry.external_views?.[target];
  if (spec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown external view ${target}; declare contracts/views/*.ts and run capcli verify`,
      culprit: "caller",
    });
  return spec;
}

const fieldClassOf = (node: SchemaNode, isKey: boolean): RegistryViewColumn["field_class"] => {
  if (isKey) return "key";
  const fieldClass = classifySchemaField(node);
  return fieldClass === "semantic" ? "identity" : fieldClass;
};

export function externalViewEntryCore(spec: ExternalViewSpec): ViewSpec {
  const rowProps = spec.row.kind === "object" ? spec.row.properties : {};
  const names = Object.keys(rowProps);
  const keyCol = names.includes("id") ? "id" : (names[0] ?? "id");
  const columns: RegistryViewColumn[] = objectEntries(rowProps).map(([name, node]) => ({
    name,
    type: schemaColumnType(node),
    field_class: fieldClassOf(node, name === keyCol),
    ...(node.kind === "nullable" ? { nullable: true } : {}),
  }));
  const paramProps = spec.params.kind === "object" ? spec.params.properties : {};
  const required = spec.params.kind === "object" ? spec.params.required : [];
  return buildViewSpecCore({
    key_col: keyCol,
    optional_params: Object.keys(paramProps).filter((name) => !required.includes(name)),
    params: objectEntries(paramProps).map(([name, node]) => ({
      name,
      type: schemaColumnType(node),
      optional: !required.includes(name),
    })),
    fence_cols: [],
    columns: columns.length > 0 ? columns : [{ name: keyCol, type: "string", field_class: "key" }],
  });
}

export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
  return {
    dbPath: `${stateDir}/private/surface_sync.db`,
    hmacKeyPath: `${stateDir}/private/keys/sync_hmac.key`,
    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
  };
}

export function enforceHeadlessBudget(
  budget: number | undefined,
  isTty: boolean,
  hasOut: boolean,
  maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
): number | undefined {
  if (budget !== undefined) assertBudgetCore(budget);
  if (isTty || hasOut) return budget;
  return budget === undefined ? maxDefault : Math.min(budget, maxDefault);
}

export function buildSyncViewOptionsCore(sync: TransportInvocationInput["sync"]): ViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

function toStringRecord(value: JcsValue | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null) throw contractError("headers must not be null; omit it instead");
  const rec = assertJcsObject(value);
  assertClosedKeys(rec, objectValues(TRANSPORT_HEADERS), "header");
  const out: Record<string, string> = {};
  for (const k of Object.keys(rec)) {
    if (rec[k] === null) throw contractError(`header ${k} must not be null; omit it instead`);
    out[k] = reqStr(rec, k, { label: `header ${k}` });
  }
  return out;
}

function decodeSyncInput(syncObj: JcsObject): TransportInvocationInput["sync"] {
  assertClosedKeys(syncObj, objectValues(SYNC_ARG_KEYS_CORE), "sync");
  const sync: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(syncObj)) {
    if (raw === null) throw contractError(`sync.${key} must not be null; omit it instead`);
    sync[key] = validatedSyncValueCore(key, raw, "sync");
  }
  return sync;
}

export function decodeTransportInput(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObject(value ?? null);
  assertClosedKeys(obj, ["command", "args", "headers", "traceId", "authHeader", "sync"], "transport input");
  const command = optStr(obj, "command", { label: "command", nullMessage: "command must not be null; omit it instead" });
  if (command === undefined || command.length === 0) throw contractError("command must be a non-empty string");
  if (obj["args"] === null) throw contractError("args must not be null; omit it instead");
  if (obj["sync"] === null) throw contractError("sync must not be null; omit it instead");
  return {
    command,
    args: obj["args"] === undefined ? {} : assertJcsObject(obj["args"]),
    headers: toStringRecord(obj["headers"]),
    traceId: optStr(obj, "traceId", { label: "traceId", nullMessage: "traceId must not be null; omit it instead" }) ?? "",
    authHeader: optStr(obj, "authHeader", {
      label: "authHeader",
      nullable: true,
      nullMessage: "authHeader must not be null; omit it instead",
    }),
    sync: decodeSyncInput(obj["sync"] === undefined ? {} : assertJcsObject(obj["sync"])),
  };
}

interface DyffrErrorShape {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: DyffrErrorDetails;
}

export function mapViewSigCode(code: string): DiagnosticCode {
  switch (code) {
    case "CAS_CONFLICT":
      return DiagCode.E_STALE_FENCE;
    case "HIDDEN_TARGET":
      return DiagCode.E_HIDDEN_TARGET;
    case "FIELD_MASKED":
      return DiagCode.E_FIELD_MASKED;
    case "SCOPE_MISMATCH":
      return DiagCode.E_SCOPE_DENIED;
    default:
      return DiagCode.E_CONTRACT_VIOLATION;
  }
}

function mapSyncErrorCode(code: string, isViewSig: boolean): DiagnosticCode {
  if (isViewSig) return mapViewSigCode(code);
  switch (code) {
    case "INVALID_FLAG":
    case "UNKNOWN_FLAG":
    case "UNKNOWN_COMMAND":
    case "CAPABILITY_DISABLED":
      return DiagCode.E_CONTRACT_VIOLATION;
    case "IO_ERROR":
      return DiagCode.E_IO_UPSTREAM;
    default:
      return DiagCode.E_CONTRACT_VIOLATION;
  }
}

function dyffrDetailsOf(d: Readonly<Record<string, unknown>>): DyffrErrorShape["details"] {
  return {
    ...(typeof d["retryAfterMs"] === "number" ? { retryAfterMs: d["retryAfterMs"] } : {}),
    ...(typeof d["hint"] === "string" ? { hint: d["hint"] } : {}),
    ...(typeof d["expected"] === "string" ? { expected: d["expected"] } : {}),
    ...(typeof d["actual"] === "string" ? { actual: d["actual"] } : {}),
    ...(typeof d["opId"] === "string" ? { opId: d["opId"] } : {}),
  };
}

function dyffrErrorShapeOf(error: unknown): DyffrErrorShape | null {
  if (error instanceof DyffrDomainError) {
    return { code: error.code, retryable: error.retryable, details: error.details };
  }
  if (!isPlainRecord(error)) return null;
  const code = error["code"];
  const retryable = error["retryable"];
  const details = error["details"];
  if (typeof code !== "string" || typeof retryable !== "boolean" || !isPlainRecord(details)) return null;
  return { code, retryable, details: dyffrDetailsOf(details) };
}

function isViewSigError(error: unknown): boolean {
  return error instanceof ViewSigError || (error instanceof Error && error.name === "ViewSigError");
}

export function classifySyncError(error: unknown, fallbackMessage: string): CaughtFailure {
  if (error instanceof CapcliDomainError) return classifyErrorInstance(error, fallbackMessage);
  const shape = dyffrErrorShapeOf(error);
  if (shape !== null) {
    const message = error instanceof Error && error.message.length > 0 ? error.message : fallbackMessage;
    const mapped = createCapcliError({
      code: mapSyncErrorCode(shape.code, isViewSigError(error)),
      remedy: shape.details.hint ?? message,
      culprit: "caller",
      retryable: shape.retryable,
      ...(shape.details.opId !== undefined ? { opId: shape.details.opId } : {}),
    });
    return classifyErrorInstance(mapped, fallbackMessage);
  }
  return classifyErrorInstance(error instanceof Error ? error : null, fallbackMessage);
}

export function buildAuthzIdentityCore(principal: string, scopeKey: string): AuthzIdentity {
  return { principal, scope: scopeKey };
}
export function buildAuthzIdentityKeyCore(principal: string, scopeKey: string): string {
  return `${principal}:${scopeKey}`;
}
export function buildQueryFiltersCore(viewId: string, scopeKey: string, params: JsonObject = {}): JsonObject {
  return { view: viewId, scope_key: scopeKey, params };
}
function parseKnownFieldsCore(raw: JsonValue | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined || !isJcsObject(raw)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const [digest, list] of objectEntries(raw)) {
    if (isArrayOf(list)) out[digest] = list.filter((item): item is string => typeof item === "string");
  }
  return out;
}
export function parseScopeMetadataCore(raw: string | null): ScopeMetadata | null {
  if (raw === null) return null;
  let parsed: ReturnType<typeof parseJsonValue>;
  try {
    parsed = parseJsonValue(raw);
  } catch {
    return null;
  }
  if (parsed === null || !isJcsObject(parsed)) return null;
  const scope = parsed["scope"];
  const command = parsed["command"];
  const authz = parsed["authz_identity"];
  const schemaHash = parsed["schema_hash"];
  if (typeof scope !== "string" || typeof command !== "string" || typeof authz !== "string" || typeof schemaHash !== "string") {
    return null;
  }
  const knownFields = parseKnownFieldsCore(parsed["known_fields"]);
  const issuedViews = parseKnownFieldsCore(parsed["issued_views"]);
  return {
    scope,
    command,
    canonical_filters: parsed["canonical_filters"] ?? null,
    authz_identity: authz,
    schema_hash: schemaHash,
    ...(knownFields !== undefined ? { known_fields: knownFields } : {}),
    ...(issuedViews !== undefined ? { issued_views: issuedViews } : {}),
  };
}
export function mergeKnownFieldsCore(
  existing: Readonly<Record<string, readonly string[]>> | undefined,
  fieldsEntry: readonly [string, readonly string[]] | undefined,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (fieldsEntry === undefined) return existing;
  return { ...(existing ?? {}), [fieldsEntry[0]]: fieldsEntry[1] };
}

export function extractScopeParamsCore(scopeMeta: ScopeMetadata): JsonObject {
  const filters = scopeMeta.canonical_filters;
  return isJcsObject(filters) && isJcsObject(filters["params"]) ? filters["params"] : {};
}
