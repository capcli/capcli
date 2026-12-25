import {
  AUTH_TYPES,
  DELIVERY_MODES,
  HTTP_METHODS,
  type HttpTransportSpec,
  type OpenApiLockSpec,
  type ResourceOpSpec,
  type ResourceSpec,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertStrictJcs,
  assertVaultRef,
  fromEntries,
  isArrayOf,
  isEndpointRef,
  objectEntries,
  pickOneOf,
  validateResourceSpec,
} from "@capcli/protocol";
import { assertNonEmptyCore, assertSafeEntityIdCore, fail, isRecord } from "./fail.core.js";
import type { InitialResourcePhase, ResourceBuilder } from "./resource-scenario.types.js";
import { isSchemaNodeCarrier, once } from "./schema.core.js";

/**
 * Resource casing boundary: builder-facing camelCase inputs enter as
 * `unknown`, are narrowed explicitly, and leave as the snake_case manifest
 * spec. No other SDK module translates resource fields.
 */
interface ResourceState {
  readonly http?: HttpTransportSpec;
  readonly openapiLock?: OpenApiLockSpec;
  readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec;
  readonly webhookRefs: readonly VaultRef[];
}

const reqRecord = (value: unknown, label: string): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : fail(`${label} must be an object`);

const reqString = (rec: Readonly<Record<string, unknown>>, key: string, label: string): string => {
  const value = rec[key];
  return typeof value === "string" ? assertNonEmptyCore(value, `${label}.${key}`) : fail(`${label}.${key} must be a non-empty string`);
};

const optString = (rec: Readonly<Record<string, unknown>>, key: string, label: string): string | undefined => {
  const value = rec[key];
  if (value === undefined) return undefined;
  return typeof value === "string" ? assertNonEmptyCore(value, `${label}.${key}`) : fail(`${label}.${key} must be a non-empty string`);
};

const reqNumber = (rec: Readonly<Record<string, unknown>>, key: string, label: string): number => {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fail(`${label}.${key} must be a finite number`);
};

const normalizeHttp = (input: unknown): HttpTransportSpec => {
  const spec = reqRecord(input, "http");
  const baseUrlRef = reqString(spec, "baseUrlRef", "http");
  if (!isEndpointRef(baseUrlRef)) return fail(`invalid baseUrlRef ${baseUrlRef}; expected endpoint://<id>`);
  const auth = reqRecord(spec["auth"], "http.auth");
  const authType = typeof auth["type"] === "string" ? pickOneOf(AUTH_TYPES, auth["type"]) : undefined;
  if (authType === undefined) return fail(`invalid http.auth.type ${String(auth["type"])}`);
  const rateLimit = reqRecord(spec["rateLimit"], "http.rateLimit");
  return Object.freeze({
    base_url_ref: baseUrlRef,
    auth: Object.freeze({ type: authType, vault_ref: assertVaultRef(reqString(auth, "vaultRef", "http.auth")) }),
    rate_limit: Object.freeze({
      calls_per_min: reqNumber(rateLimit, "callsPerMin", "http.rateLimit"),
      calls_per_month: reqNumber(rateLimit, "callsPerMonth", "http.rateLimit"),
    }),
  });
};

const stringArrayOf = (value: unknown): readonly string[] | undefined => {
  if (!isArrayOf<unknown>(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string");
  return strings.length === value.length ? strings : undefined;
};

const normalizeLock = (input: unknown): OpenApiLockSpec => {
  const spec = reqRecord(input, "openapiLock");
  const ops = stringArrayOf(spec["ops"]);
  if (ops === undefined) return fail("openapiLock.ops must be string[]");
  return Object.freeze({ spec_sha256: reqString(spec, "specSha256", "openapiLock"), ops: Object.freeze([...new Set(ops)]) });
};

const normalizeOps = (input: unknown): Readonly<Record<string, ResourceOpSpec>> => {
  const ops = reqRecord(input, "operations");
  const entries = objectEntries(ops);
  if (entries.length === 0) return fail("resource requires at least one operation");
  return Object.freeze(
    fromEntries(
      entries.map(([name, rawOp]): readonly [string, ResourceOpSpec] => {
        const op = reqRecord(rawOp, `operation ${name}`);
        const method = typeof op["method"] === "string" ? pickOneOf(HTTP_METHODS, op["method"]) : undefined;
        const delivery = typeof op["delivery"] === "string" ? pickOneOf(DELIVERY_MODES, op["delivery"]) : undefined;
        if (method === undefined || delivery === undefined) return fail(`invalid operation ${name} method/delivery`);
        if (!isSchemaNodeCarrier(op["req"]) || !isSchemaNodeCarrier(op["res"])) return fail(`missing req/res schema on ${name}`);
        const idempotencyHeader = optString(op, "idempotencyHeader", `operation ${name}`);
        return [
          name,
          Object.freeze({
            method,
            path: reqString(op, "path", `operation ${name}`),
            delivery,
            req: op["req"].node,
            res: op["res"].node,
            ...(idempotencyHeader !== undefined ? { idempotency_header: idempotencyHeader } : {}),
            ...(op["simMock"] !== undefined ? { sim_mock: assertStrictJcs(op["simMock"]) } : {}),
          }),
        ];
      }),
    ),
  );
};

const extractWebhookRefs = (vaultRef: unknown): readonly VaultRef[] => {
  if (typeof vaultRef === "string") return [assertVaultRef(vaultRef)];
  const refs = stringArrayOf(vaultRef);
  if (refs !== undefined && refs.length > 0) return Object.freeze(refs.map(assertVaultRef));
  return fail("webhook vaultRef must be vault:// string or non-empty array");
};

const normalizeWebhook = (input: unknown): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
  const spec = reqRecord(input, "webhook");
  const scheme = typeof spec["scheme"] === "string" ? pickOneOf(WEBHOOK_SCHEMES, spec["scheme"]) : undefined;
  if (scheme === undefined) return fail(`invalid webhook.scheme ${String(spec["scheme"])}`);
  const refs = extractWebhookRefs(spec["vaultRef"]);
  const single = typeof spec["vaultRef"] === "string" ? assertVaultRef(spec["vaultRef"]) : undefined;
  const payloadMapRaw = spec["payloadMap"];
  const payloadMap =
    payloadMapRaw === undefined
      ? undefined
      : Object.freeze(
          fromEntries(
            objectEntries(reqRecord(payloadMapRaw, "webhook.payloadMap")).map(([k, v]): readonly [string, string] =>
              typeof v === "string" ? [k, v] : fail(`webhook.payloadMap.${k} must be string`),
            ),
          ),
        );
  const scopeKey = optString(spec, "scopeKey", "webhook");
  const scopeKeyFrom = optString(spec, "scopeKeyFrom", "webhook");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined)) return fail("webhook requires exactly one of scopeKey or scopeKeyFrom");
  const partitionKeyFrom = optString(spec, "partitionKeyFrom", "webhook");
  const base = {
    signature_header: reqString(spec, "signatureHeader", "webhook"),
    scheme,
    vault_ref: single ?? refs,
    tolerance_seconds: reqNumber(spec, "toleranceSeconds", "webhook"),
    target: reqString(spec, "target", "webhook"),
    ...(partitionKeyFrom !== undefined ? { partition_key_from: partitionKeyFrom } : {}),
    ...(payloadMap !== undefined ? { payload_map: payloadMap } : {}),
  };
  const webhook: WebhookSpec = Object.freeze(
    scopeKey !== undefined ? { ...base, scope_key: scopeKey } : { ...base, scope_key_from: scopeKeyFrom ?? fail("webhook scope") },
  );
  return { webhook, refs };
};

const buildSpec = (id: string, state: ResourceState): ResourceSpec => {
  if (state.http === undefined) return fail(`resource ${id} missing .http()`);
  if (state.operations === undefined) return fail(`resource ${id} missing .operations()`);
  if (state.openapiLock !== undefined) {
    const locked = new Set(state.openapiLock.ops);
    const unlocked = Object.keys(state.operations).find((op) => !locked.has(op));
    if (unlocked !== undefined) return fail(`operation ${id}.${unlocked} not in openapiLock`);
  }
  const vault_refs = Object.freeze([...new Set<VaultRef>([state.http.auth.vault_ref, ...state.webhookRefs])].sort());
  const spec: ResourceSpec = Object.freeze({
    id,
    http: state.http,
    operations: state.operations,
    vault_refs,
    ...(state.openapiLock !== undefined ? { openapi_lock: state.openapiLock } : {}),
    ...(state.webhook !== undefined ? { webhook: state.webhook } : {}),
  });
  validateResourceSpec(spec);
  return spec;
};

/** Unphased internal builder; every input is narrowed from `unknown` above. */
interface ResourceBuilderCore {
  readonly http: (spec: unknown) => ResourceBuilderCore;
  readonly openapiLock: (spec: unknown) => ResourceBuilderCore;
  readonly operations: (ops: unknown) => ResourceBuilderCore;
  readonly webhook: (spec: unknown) => ResourceBuilderCore;
  readonly build: () => ResourceSpec;
}

const makeBuilder = (id: string, state: ResourceState): ResourceBuilderCore =>
  Object.freeze({
    http: (spec: unknown) => makeBuilder(id, { ...state, http: once(state.http, "http", normalizeHttp(spec)) }),
    openapiLock: (spec: unknown) => makeBuilder(id, { ...state, openapiLock: once(state.openapiLock, "openapiLock", normalizeLock(spec)) }),
    operations: (ops: unknown) => makeBuilder(id, { ...state, operations: once(state.operations, "operations", normalizeOps(ops)) }),
    webhook: (spec: unknown) => {
      if (state.webhook !== undefined) return fail("webhook already configured");
      const next = normalizeWebhook(spec);
      return makeBuilder(id, { ...state, webhook: next.webhook, webhookRefs: next.refs });
    },
    build: () => buildSpec(id, state),
  });

/**
 * The phased public surface is compile-time only: the runtime object is
 * the unphased core, whose build() validates readiness. Narrowing checks
 * the method shape actually present on the minted builder.
 */
const isPhasedResourceBuilder = (builder: ResourceBuilderCore): builder is ResourceBuilderCore & ResourceBuilder<InitialResourcePhase> =>
  [builder.http, builder.openapiLock, builder.operations, builder.webhook, builder.build].every((fn) => typeof fn === "function");

export const resource = (id: string): ResourceBuilder => {
  const builder = makeBuilder(assertSafeEntityIdCore(id, "resource id"), { webhookRefs: [] });
  return isPhasedResourceBuilder(builder) ? builder : fail("resource builder shape corrupt");
};
