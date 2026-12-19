import {
  type EndpointRef,
  type HttpTransportSpec,
  type JcsValue,
  type OpenApiLockSpec,
  type ResourceOpSpec,
  type ResourceSpec,
  type VaultRef,
  type WebhookSpec,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertSha256HexCore } from "./hmac.core.js";
import { assertStrictJcsCore } from "./jcs.core.js";
import type {
  InferOpReq,
  InferOpRes,
  InitialResourcePhase,
  ResourceBuildPhase,
  ResourceBuilder,
  ResourceOpInput,
} from "./resource-scenario.types.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core.js";

interface ResourceState {
  readonly http?: HttpTransportSpec;
  readonly openapi_lock?: OpenApiLockSpec;
  readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec;
  readonly webhookRefs: readonly VaultRef[];
}

const HTTP_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const AUTH_TYPES = new Set<string>(["bearer", "basic", "hmac"]);
const DELIVERY_MODES = new Set<string>(["idempotent", "at_most_once"]);
const WEBHOOK_SCHEMES = new Set<string>(["hmac_sha256", "stripe_v1", "rfc_standard", "ed25519"]);
const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};
const once = <T>(curr: T | undefined, label: string, next: T): T => (curr === undefined ? next : fail(`${label} already configured`));
const isVaultRef = (v: string): v is VaultRef => v.startsWith("vault://") && v.length > 8;
const isResourceOpInput = (v: object | null): v is ResourceOpInput<JcsValue, JcsValue> =>
  v !== null &&
  Object.hasOwn(v, "method") && Object.hasOwn(v, "path") && Object.hasOwn(v, "delivery") && Object.hasOwn(v, "req") && Object.hasOwn(v, "res");
const isEndpointRef = (v: string): v is EndpointRef => v.startsWith("endpoint://") && v.length > 11;
const assertVaultRef = (v: string): VaultRef => (isVaultRef(v) ? v : fail(`invalid vaultRef ${v}`));
export const immutablePropCore = (value: object): PropertyDescriptor => ({ value, enumerable: true, writable: false, configurable: false });

const normalizeHttp = (spec: HttpTransportSpec): HttpTransportSpec => {
  if (!isEndpointRef(spec.baseUrlRef)) return fail(`invalid baseUrlRef ${spec.baseUrlRef}`);
  if (!AUTH_TYPES.has(spec.auth.type)) return fail(`invalid auth type ${spec.auth.type}`);
  return Object.freeze({
    baseUrlRef: spec.baseUrlRef,
    auth: Object.freeze({ type: spec.auth.type, vaultRef: assertVaultRef(spec.auth.vaultRef) }),
    rateLimit: Object.freeze({
      callsPerMin: assertPosIntCore(spec.rateLimit.callsPerMin, "callsPerMin"),
      callsPerMonth: assertPosIntCore(spec.rateLimit.callsPerMonth, "callsPerMonth"),
    }),
  });
};
const normalizeLock = (spec: OpenApiLockSpec): OpenApiLockSpec =>
  !Array.isArray(spec.ops) || spec.ops.length === 0
    ? fail("openapiLock ops must be non-empty")
    : Object.freeze({
        specSha256: assertSha256HexCore(spec.specSha256),
        ops: Object.freeze([...new Set(spec.ops.map((op) => assertSafeEntityIdCore(op, "openapiLock op")))]),
      });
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
        const op = rawOp;
        assertSafeEntityIdCore(name, "resource op");
        if (!HTTP_METHODS.has(op.method)) return fail(`invalid http method ${op.method} on ${name}`);
        if (typeof op.path !== "string" || !op.path.startsWith("/") || op.path.includes("\0")) return fail(`invalid path on ${name}`);
        if (!DELIVERY_MODES.has(op.delivery)) return fail(`invalid delivery mode ${op.delivery} on ${name}`);
        if (op.idempotencyHeader !== undefined) assertNonEmptyCore(op.idempotencyHeader, `${name}.idempotencyHeader`);
        if (!op.req?.node || !op.res?.node) return fail(`missing req/res schema on ${name}`);
        return [
          name,
          Object.freeze({
            method: op.method,
            path: op.path,
            delivery: op.delivery,
            req: op.req.node,
            res: op.res.node,
            ...(op.idempotencyHeader !== undefined ? { idempotencyHeader: op.idempotencyHeader } : {}),
            ...(op.simMock !== undefined ? { simMock: assertStrictJcsCore(op.simMock) } : {}),
          }),
        ];
      }),
    ),
  );
};
const normalizeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
  assertNonEmptyCore(spec.signatureHeader, "webhook signatureHeader");
  if (!WEBHOOK_SCHEMES.has(spec.scheme)) return fail(`invalid webhook scheme ${spec.scheme}`);
  if (!Number.isFinite(spec.toleranceSeconds) || spec.toleranceSeconds <= 0) return fail("webhook toleranceSeconds must be > 0");
  if (parseSignalTarget(spec.target).kind !== "cell") return fail("webhook target must be a cell message");
  if ((spec.scopeKey !== undefined) === (spec.scopeKeyFrom !== undefined))
    return fail("webhook requires exactly one of scopeKey or scopeKeyFrom");
  if (spec.scopeKey !== undefined && assertNonEmptyCore(spec.scopeKey, "webhook scopeKey") === "*")
    return fail("webhook scopeKey cannot be wildcard");
  if (spec.scopeKeyFrom !== undefined) assertNonEmptyCore(spec.scopeKeyFrom, "webhook scopeKeyFrom");
  if (spec.partitionKeyFrom !== undefined) assertNonEmptyCore(spec.partitionKeyFrom, "webhook partitionKeyFrom");
  const single = typeof spec.vaultRef === "string" ? assertVaultRef(spec.vaultRef) : undefined;
  const refs =
    single !== undefined
      ? [single]
      : Array.isArray(spec.vaultRef) && spec.vaultRef.length > 0
        ? Object.freeze(spec.vaultRef.map(assertVaultRef))
        : fail("webhook vaultRef must be vault:// string or non-empty array");
  const payloadMap =
    spec.payloadMap !== undefined
      ? Object.freeze(
          Object.fromEntries(
            Object.entries(spec.payloadMap).map(([k, v]): readonly [string, string] => [
              assertNonEmptyCore(k, "payloadMap key"),
              assertNonEmptyCore(v, "payloadMap value"),
            ]),
          ),
        )
      : undefined;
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
  return Object.freeze({
    id,
    http: state.http,
    operations: state.operations,
    vault_refs,
    ...(state.openapi_lock !== undefined ? { openapi_lock: state.openapi_lock } : {}),
    ...(state.webhook !== undefined ? { webhook: state.webhook } : {}),
  });
};
const makeBuilder = <TPhase extends ResourceBuildPhase>(id: string, state: ResourceState): ResourceBuilder<TPhase> =>
  Object.create(null, {
    http: immutablePropCore((spec: HttpTransportSpec) =>
      makeBuilder(id, { ...state, http: once(state.http, "http", normalizeHttp(spec)) }),
    ),
    openapiLock: immutablePropCore((spec: OpenApiLockSpec) =>
      makeBuilder(id, { ...state, openapi_lock: once(state.openapi_lock, "openapiLock", normalizeLock(spec)) }),
    ),
    operations: immutablePropCore(
      <const TOps extends { readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>> }>(
        ops: TOps,
      ) => makeBuilder(id, { ...state, operations: once(state.operations, "operations", normalizeOps(ops)) }),
    ),
    webhook: immutablePropCore((spec: WebhookSpec) => {
      if (state.webhook !== undefined) return fail("webhook already configured");
      const next = normalizeWebhook(spec);
      return makeBuilder(id, { ...state, webhook: next.webhook, webhookRefs: next.refs });
    }),
    build: immutablePropCore(() => buildSpec(id, state)),
  });
export const createResourceBuilderCore = (id: string): ResourceBuilder =>
  makeBuilder<InitialResourcePhase>(assertSafeEntityIdCore(id, "resource id"), { webhookRefs: [] });
