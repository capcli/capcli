import {
  type HttpTransportSpec,
  type JcsValue,
  type OpenApiLockSpec,
  type ResourceOpSpec,
  type ResourceSpec,
  type VaultRef,
  type WebhookSpec,
  assertStrictJcs,
  isVaultRef,
  validateResourceSpecCore,
} from "@capcli/protocol";
import type {
  InferOpReq,
  InferOpRes,
  InitialResourcePhase,
  ResourceBuildPhase,
  ResourceBuilder,
  ResourceOpInput,
} from "./resource-scenario.types.js";
import { assertSafeEntityIdCore, fail, once } from "./schema.core.js";

interface ResourceState {
  readonly http?: HttpTransportSpec;
  readonly openapi_lock?: OpenApiLockSpec;
  readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec;
  readonly webhookRefs: readonly VaultRef[];
}

const isResourceOpInput = (v: object | null): v is ResourceOpInput<JcsValue, JcsValue> =>
  v !== null &&
  Object.hasOwn(v, "method") &&
  Object.hasOwn(v, "path") &&
  Object.hasOwn(v, "delivery") &&
  Object.hasOwn(v, "req") &&
  Object.hasOwn(v, "res");
const assertVaultRef = (v: string): VaultRef => (isVaultRef(v) ? v : fail(`invalid vaultRef ${v}`));
export const immutablePropCore = (value: object): PropertyDescriptor => ({ value, enumerable: true, writable: false, configurable: false });

const freezeHttp = (spec: HttpTransportSpec): HttpTransportSpec =>
  Object.freeze({
    baseUrlRef: spec.baseUrlRef,
    auth: Object.freeze({ type: spec.auth.type, vaultRef: assertVaultRef(spec.auth.vaultRef) }),
    rateLimit: Object.freeze({ callsPerMin: spec.rateLimit.callsPerMin, callsPerMonth: spec.rateLimit.callsPerMonth }),
  });
const freezeLock = (spec: OpenApiLockSpec): OpenApiLockSpec =>
  Object.freeze({ specSha256: spec.specSha256, ops: Object.freeze([...new Set(spec.ops)]) });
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
        if (!rawOp.req?.node || !rawOp.res?.node) return fail(`missing req/res schema on ${name}`);
        return [
          name,
          Object.freeze({
            method: rawOp.method,
            path: rawOp.path,
            delivery: rawOp.delivery,
            req: rawOp.req.node,
            res: rawOp.res.node,
            ...(rawOp.idempotencyHeader !== undefined ? { idempotencyHeader: rawOp.idempotencyHeader } : {}),
            ...(rawOp.simMock !== undefined ? { simMock: assertStrictJcs(rawOp.simMock) } : {}),
          }),
        ];
      }),
    ),
  );
};
const freezeWebhook = (spec: WebhookSpec): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
  const single = typeof spec.vaultRef === "string" ? assertVaultRef(spec.vaultRef) : undefined;
  const refs =
    single !== undefined
      ? [single]
      : Array.isArray(spec.vaultRef) && spec.vaultRef.length > 0
        ? Object.freeze(spec.vaultRef.map(assertVaultRef))
        : fail("webhook vaultRef must be vault:// string or non-empty array");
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
  const spec: ResourceSpec = Object.freeze({
    id,
    http: state.http,
    operations: state.operations,
    vault_refs,
    ...(state.openapi_lock !== undefined ? { openapi_lock: state.openapi_lock } : {}),
    ...(state.webhook !== undefined ? { webhook: state.webhook } : {}),
  });
  validateResourceSpecCore(spec);
  return spec;
};
const makeBuilder = <TPhase extends ResourceBuildPhase>(id: string, state: ResourceState): ResourceBuilder<TPhase> =>
  Object.create(null, {
    http: immutablePropCore((spec: HttpTransportSpec) => makeBuilder(id, { ...state, http: once(state.http, "http", freezeHttp(spec)) })),
    openapiLock: immutablePropCore((spec: OpenApiLockSpec) =>
      makeBuilder(id, { ...state, openapi_lock: once(state.openapi_lock, "openapiLock", freezeLock(spec)) }),
    ),
    operations: immutablePropCore(
      <const TOps extends { readonly [K in keyof TOps]: ResourceOpInput<NoInfer<InferOpReq<TOps[K]>>, NoInfer<InferOpRes<TOps[K]>>> }>(
        ops: TOps,
      ) => makeBuilder(id, { ...state, operations: once(state.operations, "operations", normalizeOps(ops)) }),
    ),
    webhook: immutablePropCore((spec: WebhookSpec) => {
      if (state.webhook !== undefined) return fail("webhook already configured");
      const next = freezeWebhook(spec);
      return makeBuilder(id, { ...state, webhook: next.webhook, webhookRefs: next.refs });
    }),
    build: immutablePropCore(() => buildSpec(id, state)),
  });
export const createResourceBuilderCore = (id: string): ResourceBuilder =>
  makeBuilder<InitialResourcePhase>(assertSafeEntityIdCore(id, "resource id"), { webhookRefs: [] });
