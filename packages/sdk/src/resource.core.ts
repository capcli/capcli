import {
  DELIVERY_MODES,
  type EndpointRef,
  HTTP_METHODS,
  type HttpTransportSpec,
  type JcsValue,
  type OpenApiLockSpec,
  RESOURCE_AUTH_SPEC,
  type ResourceOpSpec,
  type ResourceSpec,
  type SchemaNode,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertStrictJcs,
  assertVaultRef,
  contractFail,
  decodeStruct,
  fromEntries,
  isArrayOf,
  isEndpointRef,
  objectEntries,
  reqObjValue,
  validateResourceSpec,
} from "@capcli/protocol";
import { type PhasedNext, makePhasedBuilder } from "./builder.core.js";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./fail.core.js";
import type { InitialResourcePhase, ResourceBuilder } from "./resource-scenario.types.js";
import { isSchemaNodeCarrier, once } from "./schema.core.js";

interface ResourceState {
  readonly http?: HttpTransportSpec;
  readonly openapi_lock?: OpenApiLockSpec;
  readonly operations?: Readonly<Record<string, ResourceOpSpec>>;
  readonly webhook?: WebhookSpec;
  readonly webhookRefs: readonly VaultRef[];
}

const endpointRefOf = (value: JcsValue, label: string): EndpointRef => {
  const ref = assertNonEmptyCore(typeof value === "string" ? value : "", label);
  return isEndpointRef(ref) ? ref : contractFail(`invalid ${label} ${ref}; expected endpoint://<id>`);
};

const schemaNodeOf = (value: JcsValue, label: string): SchemaNode =>
  isSchemaNodeCarrier(value) ? value.node : contractFail(`${label} requires SchemaDef`);

const normalizeHttp = (input: unknown): HttpTransportSpec => {
  const spec = decodeStruct(
    input,
    {
      base_url_ref: { kind: "custom", decode: endpointRefOf },
      auth: RESOURCE_AUTH_SPEC,
      rate_limit: {
        kind: "struct",
        fields: {
          calls_per_min: { kind: "number" },
          calls_per_month: { kind: "number" },
        },
      },
    },
    { label: "http" },
  );
  return Object.freeze({
    base_url_ref: spec.base_url_ref,
    auth: Object.freeze(spec.auth),
    rate_limit: Object.freeze(spec.rate_limit),
  });
};

const normalizeLock = (input: unknown): OpenApiLockSpec => {
  const spec = decodeStruct(
    input,
    {
      spec_sha256: { kind: "string", non_empty: true },
      ops: { kind: "array", items: { kind: "string" } },
    },
    { label: "openapi_lock" },
  );
  return Object.freeze({
    spec_sha256: assertNonEmptyCore(spec.spec_sha256, "openapi_lock.spec_sha256"),
    ops: Object.freeze([...new Set(spec.ops)]),
  });
};

const normalizeOps = (input: unknown): Readonly<Record<string, ResourceOpSpec>> => {
  const ops = reqObjValue(input, "operations");
  const entries = objectEntries(ops);
  if (entries.length === 0) return contractFail("resource requires at least one operation");
  return Object.freeze(
    fromEntries(
      entries.map(([name, rawOp]): readonly [string, ResourceOpSpec] => {
        const op = decodeStruct(
          rawOp,
          {
            method: { kind: "enum", values: HTTP_METHODS },
            path: { kind: "string", non_empty: true },
            delivery: { kind: "enum", values: DELIVERY_MODES },
            req: { kind: "custom", decode: schemaNodeOf },
            res: { kind: "custom", decode: schemaNodeOf },
            idempotency_header: { kind: "string", optional: true, non_empty: true },
            sim_mock: { kind: "jcs", optional: true },
          },
          { label: `operation ${name}` },
        );
        return [
          name,
          Object.freeze({
            method: op.method,
            path: assertNonEmptyCore(op.path, `operation ${name}.path`),
            delivery: op.delivery,
            req: op.req,
            res: op.res,
            ...(op.idempotency_header !== undefined
              ? { idempotency_header: assertNonEmptyCore(op.idempotency_header, `operation ${name}.idempotency_header`) }
              : {}),
            ...(op.sim_mock !== undefined ? { sim_mock: assertStrictJcs(op.sim_mock) } : {}),
          }),
        ];
      }),
    ),
  );
};

const webhookRefsOf = (value: JcsValue): { readonly vault_ref: VaultRef | readonly VaultRef[]; readonly refs: readonly VaultRef[] } => {
  if (typeof value === "string") {
    const ref = assertVaultRef(value);
    return { vault_ref: ref, refs: [ref] };
  }
  if (!isArrayOf(value) || value.length === 0 || !value.every((item) => typeof item === "string"))
    return contractFail("webhook vault_ref must be vault:// string or non-empty array");
  const refs = Object.freeze(value.map((item) => assertVaultRef(item)));
  return { vault_ref: refs, refs };
};

const normalizeWebhook = (input: unknown): { readonly webhook: WebhookSpec; readonly refs: readonly VaultRef[] } => {
  const spec = decodeStruct(
    input,
    {
      signature_header: { kind: "string", non_empty: true },
      scheme: { kind: "enum", values: WEBHOOK_SCHEMES },
      vault_ref: { kind: "custom", decode: (value) => webhookRefsOf(value) },
      tolerance_seconds: { kind: "number" },
      target: { kind: "string", non_empty: true },
      scope_key: { kind: "string", optional: true, non_empty: true },
      scope_key_from: { kind: "string", optional: true, non_empty: true },
      partition_key_from: { kind: "string", optional: true, non_empty: true },
      payload_map: { kind: "record", optional: true, values: { kind: "string" } },
    },
    { label: "webhook" },
  );
  const scopeKey = spec.scope_key === undefined ? undefined : assertNonEmptyCore(spec.scope_key, "webhook.scope_key");
  const scopeKeyFrom = spec.scope_key_from === undefined ? undefined : assertNonEmptyCore(spec.scope_key_from, "webhook.scope_key_from");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    return contractFail("webhook requires exactly one of scope_key or scope_key_from");
  const base = {
    signature_header: assertNonEmptyCore(spec.signature_header, "webhook.signature_header"),
    scheme: spec.scheme,
    vault_ref: spec.vault_ref.vault_ref,
    tolerance_seconds: spec.tolerance_seconds,
    target: assertNonEmptyCore(spec.target, "webhook.target"),
    ...(spec.partition_key_from !== undefined
      ? { partition_key_from: assertNonEmptyCore(spec.partition_key_from, "webhook.partition_key_from") }
      : {}),
    ...(spec.payload_map !== undefined ? { payload_map: Object.freeze(spec.payload_map) } : {}),
  };
  const webhook: WebhookSpec = Object.freeze(
    scopeKey !== undefined ? { ...base, scope_key: scopeKey } : { ...base, scope_key_from: scopeKeyFrom ?? contractFail("webhook scope") },
  );
  return { webhook, refs: spec.vault_ref.refs };
};

const buildSpec = (id: string, state: ResourceState): ResourceSpec => {
  if (state.http === undefined) return contractFail(`resource ${id} missing .http()`);
  if (state.operations === undefined) return contractFail(`resource ${id} missing .operations()`);
  if (state.openapi_lock !== undefined) {
    const locked = new Set(state.openapi_lock.ops);
    const unlocked = Object.keys(state.operations).find((op) => !locked.has(op));
    if (unlocked !== undefined) return contractFail(`operation ${id}.${unlocked} not in openapi_lock`);
  }
  const vault_refs = Object.freeze([...new Set<VaultRef>([state.http.auth.vault_ref, ...state.webhookRefs])].sort());
  const spec: ResourceSpec = Object.freeze({
    id,
    http: state.http,
    operations: state.operations,
    vault_refs,
    ...(state.openapi_lock !== undefined ? { openapi_lock: state.openapi_lock } : {}),
    ...(state.webhook !== undefined ? { webhook: state.webhook } : {}),
  });
  validateResourceSpec(spec);
  return spec;
};

interface ResourceBuilderCore {
  readonly http: (spec: unknown) => ResourceBuilderCore;
  readonly openapi_lock: (spec: unknown) => ResourceBuilderCore;
  readonly operations: (ops: unknown) => ResourceBuilderCore;
  readonly webhook: (spec: unknown) => ResourceBuilderCore;
  readonly build: () => ResourceSpec;
}

const resourceMethods =
  (id: string) =>
  (state: ResourceState, next: PhasedNext<ResourceState>): ResourceBuilderCore => ({
    http: (spec: unknown) => next({ http: once(state.http, "http", normalizeHttp(spec)) }),
    openapi_lock: (spec: unknown) => next({ openapi_lock: once(state.openapi_lock, "openapi_lock", normalizeLock(spec)) }),
    operations: (ops: unknown) => next({ operations: once(state.operations, "operations", normalizeOps(ops)) }),
    webhook: (spec: unknown) => {
      if (state.webhook !== undefined) return contractFail("webhook already configured");
      const normalized = normalizeWebhook(spec);
      return next({ webhook: normalized.webhook, webhookRefs: normalized.refs });
    },
    build: () => buildSpec(id, state),
  });

export const resource = (id: string): ResourceBuilder =>
  makePhasedBuilder<ResourceState, ResourceBuilderCore, ResourceBuilder<InitialResourcePhase>>(
    { webhookRefs: [] },
    resourceMethods(assertSafeEntityIdCore(id, "resource id")),
    ["http", "openapi_lock", "operations", "webhook", "build"],
    "resource",
  );
