import {
  AUTH_TYPES,
  DELIVERY_MODES,
  HTTP_METHODS,
  type HttpTransportSpec,
  type JcsObject,
  type OpenApiLockSpec,
  type ResourceOpSpec,
  type ResourceSpec,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertClosedKeys,
  assertStrictJcs,
  assertVaultRef,
  contractFail,
  fromEntries,
  isEndpointRef,
  objectEntries,
  optStr,
  reqEnum,
  reqNonEmptyStr,
  reqNum,
  reqObj,
  reqObjValue,
  reqStr,
  reqStrArr,
  validateResourceSpec,
} from "@capcli/protocol";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./fail.core.js";
import type { InitialResourcePhase, ResourceBuilder } from "./resource-scenario.types.js";
import { isSchemaNodeCarrier, once } from "./schema.core.js";

interface ResourceState {
  readonly http?: HttpTransportSpec;
  readonly openapiLock?: OpenApiLockSpec;
  readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec;
  readonly webhookRefs: readonly VaultRef[];
}

const normalizeHttp = (input: unknown): HttpTransportSpec => {
  const spec = reqObjValue(input, "http");
  assertClosedKeys(spec, ["baseUrlRef", "auth", "rateLimit"], "http", { fail: (m) => contractFail(m) });
  const baseUrlRef = assertNonEmptyCore(reqNonEmptyStr(spec, "baseUrlRef", { label: "http.baseUrlRef" }), "http.baseUrlRef");
  if (!isEndpointRef(baseUrlRef)) return contractFail(`invalid baseUrlRef ${baseUrlRef}; expected endpoint://<id>`);
  const auth = reqObj(spec, "auth", { label: "http.auth" });
  assertClosedKeys(auth, ["type", "vaultRef"], "http.auth", { fail: (m) => contractFail(m) });
  const authType = reqEnum(auth, "type", AUTH_TYPES, { fail: () => contractFail(`invalid http.auth.type ${String(auth["type"])}`) });
  const rateLimit = reqObj(spec, "rateLimit", { label: "http.rateLimit" });
  assertClosedKeys(rateLimit, ["callsPerMin", "callsPerMonth"], "http.rateLimit", { fail: (m) => contractFail(m) });
  return Object.freeze({
    base_url_ref: baseUrlRef,
    auth: Object.freeze({
      type: authType,
      vault_ref: assertVaultRef(
        assertNonEmptyCore(reqNonEmptyStr(auth, "vaultRef", { label: "http.auth.vaultRef" }), "http.auth.vaultRef"),
      ),
    }),
    rate_limit: Object.freeze({
      calls_per_min: reqNum(rateLimit, "callsPerMin", { label: "http.rateLimit.callsPerMin" }),
      calls_per_month: reqNum(rateLimit, "callsPerMonth", { label: "http.rateLimit.callsPerMonth" }),
    }),
  });
};

const normalizeLock = (input: unknown): OpenApiLockSpec => {
  const spec = reqObjValue(input, "openapiLock");
  assertClosedKeys(spec, ["specSha256", "ops"], "openapiLock", { fail: (m) => contractFail(m) });
  const ops = reqStrArr(spec, "ops", { fail: () => contractFail("openapiLock.ops must be string[]") });
  return Object.freeze({
    spec_sha256: assertNonEmptyCore(reqNonEmptyStr(spec, "specSha256", { label: "openapiLock.specSha256" }), "openapiLock.specSha256"),
    ops: Object.freeze([...new Set(ops)]),
  });
};

const normalizeOps = (input: unknown): Readonly<Record<string, ResourceOpSpec>> => {
  const ops = reqObjValue(input, "operations");
  const entries = objectEntries(ops);
  if (entries.length === 0) return contractFail("resource requires at least one operation");
  return Object.freeze(
    fromEntries(
      entries.map(([name, rawOp]): readonly [string, ResourceOpSpec] => {
        const op = reqObjValue(rawOp, `operation ${name}`);
        assertClosedKeys(op, ["method", "path", "delivery", "req", "res", "idempotencyHeader", "simMock"], `operation ${name}`, {
          fail: (m) => contractFail(m),
        });
        const method = reqEnum(op, "method", HTTP_METHODS, { fail: () => contractFail(`invalid operation ${name} method/delivery`) });
        const delivery = reqEnum(op, "delivery", DELIVERY_MODES, { fail: () => contractFail(`invalid operation ${name} method/delivery`) });
        if (!isSchemaNodeCarrier(op["req"]) || !isSchemaNodeCarrier(op["res"])) return contractFail(`missing req/res schema on ${name}`);
        const idempotencyHeaderRaw = optStr(op, "idempotencyHeader", {
          label: `operation ${name}.idempotencyHeader`,
          nonEmpty: true,
        });
        const idempotencyHeader =
          idempotencyHeaderRaw === undefined ? undefined : assertNonEmptyCore(idempotencyHeaderRaw, `operation ${name}.idempotencyHeader`);
        return [
          name,
          Object.freeze({
            method,
            path: assertNonEmptyCore(reqNonEmptyStr(op, "path", { label: `operation ${name}.path` }), `operation ${name}.path`),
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

const extractWebhookRefs = (spec: JcsObject): readonly VaultRef[] => {
  const vaultRef = spec["vaultRef"];
  if (typeof vaultRef === "string") return [assertVaultRef(vaultRef)];
  const refs = reqStrArr(spec, "vaultRef", {
    fail: () => contractFail("webhook vaultRef must be vault:// string or non-empty array"),
  });
  if (refs.length === 0) return contractFail("webhook vaultRef must be vault:// string or non-empty array");
  return Object.freeze(refs.map(assertVaultRef));
};

const webhookOptNonEmpty = (spec: JcsObject, key: string): string | undefined => {
  const raw = optStr(spec, key, { label: `webhook.${key}`, nonEmpty: true });
  return raw === undefined ? undefined : assertNonEmptyCore(raw, `webhook.${key}`);
};

const webhookPayloadMap = (spec: JcsObject): Readonly<Record<string, string>> | undefined => {
  if (spec["payloadMap"] === undefined) return undefined;
  const payloadMapObj = reqObj(spec, "payloadMap", { label: "webhook.payloadMap" });
  return Object.freeze(
    fromEntries(
      objectEntries(payloadMapObj).map(([k]): readonly [string, string] => [
        k,
        reqStr(payloadMapObj, k, { label: `webhook.payloadMap.${k}` }),
      ]),
    ),
  );
};

const normalizeWebhook = (input: unknown): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
  const spec = reqObjValue(input, "webhook");
  assertClosedKeys(
    spec,
    ["signatureHeader", "scheme", "vaultRef", "toleranceSeconds", "target", "scopeKey", "scopeKeyFrom", "partitionKeyFrom", "payloadMap"],
    "webhook",
    { fail: (m) => contractFail(m) },
  );
  const scheme = reqEnum(spec, "scheme", WEBHOOK_SCHEMES, { fail: () => contractFail(`invalid webhook.scheme ${String(spec["scheme"])}`) });
  const refs = extractWebhookRefs(spec);
  const single = typeof spec["vaultRef"] === "string" ? assertVaultRef(spec["vaultRef"]) : undefined;
  const payloadMap = webhookPayloadMap(spec);
  const scopeKey = webhookOptNonEmpty(spec, "scopeKey");
  const scopeKeyFrom = webhookOptNonEmpty(spec, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    return contractFail("webhook requires exactly one of scopeKey or scopeKeyFrom");
  const partitionKeyFrom = webhookOptNonEmpty(spec, "partitionKeyFrom");
  const base = {
    signature_header: assertNonEmptyCore(
      reqNonEmptyStr(spec, "signatureHeader", { label: "webhook.signatureHeader" }),
      "webhook.signatureHeader",
    ),
    scheme,
    vault_ref: single ?? refs,
    tolerance_seconds: reqNum(spec, "toleranceSeconds", { label: "webhook.toleranceSeconds" }),
    target: assertNonEmptyCore(reqNonEmptyStr(spec, "target", { label: "webhook.target" }), "webhook.target"),
    ...(partitionKeyFrom !== undefined ? { partition_key_from: partitionKeyFrom } : {}),
    ...(payloadMap !== undefined ? { payload_map: payloadMap } : {}),
  };
  const webhook: WebhookSpec = Object.freeze(
    scopeKey !== undefined ? { ...base, scope_key: scopeKey } : { ...base, scope_key_from: scopeKeyFrom ?? contractFail("webhook scope") },
  );
  return { webhook, refs };
};

const buildSpec = (id: string, state: ResourceState): ResourceSpec => {
  if (state.http === undefined) return contractFail(`resource ${id} missing .http()`);
  if (state.operations === undefined) return contractFail(`resource ${id} missing .operations()`);
  if (state.openapiLock !== undefined) {
    const locked = new Set(state.openapiLock.ops);
    const unlocked = Object.keys(state.operations).find((op) => !locked.has(op));
    if (unlocked !== undefined) return contractFail(`operation ${id}.${unlocked} not in openapiLock`);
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
      if (state.webhook !== undefined) return contractFail("webhook already configured");
      const next = normalizeWebhook(spec);
      return makeBuilder(id, { ...state, webhook: next.webhook, webhookRefs: next.refs });
    },
    build: () => buildSpec(id, state),
  });

const isPhasedResourceBuilder = (builder: ResourceBuilderCore): builder is ResourceBuilderCore & ResourceBuilder<InitialResourcePhase> =>
  [builder.http, builder.openapiLock, builder.operations, builder.webhook, builder.build].every((fn) => typeof fn === "function");

export const resource = (id: string): ResourceBuilder => {
  const builder = makeBuilder(assertSafeEntityIdCore(id, "resource id"), { webhookRefs: [] });
  return isPhasedResourceBuilder(builder) ? builder : contractFail("resource builder shape corrupt");
};
