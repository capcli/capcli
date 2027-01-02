import {
  DELIVERY_MODES,
  EXTERNAL_VIEW_TAINT_POLICIES,
  type EndpointRef,
  type ExternalViewSpec,
  HTTP_METHODS,
  type HttpTransportSpec,
  type JcsObject,
  type JcsValue,
  type OpenApiLockSpec,
  RESOURCE_AUTH_SPEC,
  type ResourceOpSpec,
  type ResourceSpec,
  type ScenarioSpec,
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
  isJcsObject,
  objectEntries,
  pickOneOf,
  unwrapSchema,
  validateResourceSpec,
  validateSchemaNode,
} from "@capcli/protocol";
import { type PhasedNext, assertNonEmptyCore, assertSafeEntityIdCore, isFn, makePhasedBuilder, once } from "./builder.core.js";
import type { ExternalViewDocStep, ResourceHttpStep, ScenarioBuilder, TypedScenarioHarness } from "./builder.types.js";
import { isSchemaNodeCarrier } from "./schema.core.js";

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
  if (!isJcsObject(input)) return contractFail("operations must be an object");
  const entries = objectEntries(input);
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

export const resource = (id: string): ResourceHttpStep =>
  makePhasedBuilder<ResourceState, ResourceBuilderCore, ResourceHttpStep>(
    { webhookRefs: [] },
    resourceMethods(assertSafeEntityIdCore(id, "resource id")),
    ["http", "openapi_lock", "operations", "webhook", "build"],
    "resource",
  );

interface ExternalViewState extends Omit<ExternalViewSpec, "doc" | "params" | "row" | "sim_mock"> {
  readonly doc?: string;
  readonly params?: SchemaNode;
  readonly row?: SchemaNode;
  readonly sim_mock?: readonly JcsObject[];
}

interface ExternalViewBuilderCore {
  readonly doc: (text: string) => ExternalViewBuilderCore;
  readonly taint_policy: (policy: unknown) => ExternalViewBuilderCore;
  readonly params: (schema: unknown) => ExternalViewBuilderCore;
  readonly row: (schema: unknown) => ExternalViewBuilderCore;
  readonly sim_mock: (rows: unknown) => ExternalViewBuilderCore;
  readonly build: () => ExternalViewSpec;
}

const objectSchemaOf = (schema: unknown, label: string): SchemaNode => {
  if (!isSchemaNodeCarrier(schema)) return contractFail(`${label} requires SchemaDef`);
  if (unwrapSchema(schema.node).kind !== "object") return contractFail(`${label} requires an object schema`);
  return schema.node;
};

const normalizeSimMock = (rows: unknown, label: string): readonly JcsObject[] => {
  if (!isArrayOf(rows)) return contractFail(`${label} sim_mock must be an array of row objects`);
  return Object.freeze(
    rows.map((row, index) => {
      const value = assertStrictJcs(row);
      if (!isJcsObject(value)) return contractFail(`${label} sim_mock[${index}] must be an object`);
      return Object.freeze(value);
    }),
  );
};

const buildExternalViewSpec = (state: ExternalViewState): ExternalViewSpec => {
  const label = `externalView ${state.provider}.${state.view}`;
  for (const step of ["doc", "params", "row", "sim_mock"] as const)
    if (state[step] === undefined) return contractFail(`${label} missing .${step}()`);
  const rowSchema = state.row ?? contractFail(`${label} missing .row()`);
  const simMock = state.sim_mock ?? contractFail(`${label} missing .sim_mock()`);
  for (const [index, row] of simMock.entries()) {
    const errs = validateSchemaNode(rowSchema, row);
    if (errs.length > 0) return contractFail(`${label} sim_mock[${index}] does not match row schema: ${errs.join("; ")}`);
  }
  return Object.freeze({
    provider: state.provider,
    view: state.view,
    doc: state.doc ?? contractFail(`${label} missing .doc()`),
    taint_policy: state.taint_policy,
    params: state.params ?? contractFail(`${label} missing .params()`),
    row: rowSchema,
    sim_mock: simMock,
  });
};

const externalViewMethods = (state: ExternalViewState, next: PhasedNext<ExternalViewState>): ExternalViewBuilderCore => {
  const label = `externalView ${state.provider}.${state.view}`;
  return {
    doc: (text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, `${label} doc`)) }),
    taint_policy: (policy: unknown) => {
      const hit = typeof policy === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, policy) : undefined;
      return hit !== undefined ? next({ taint_policy: hit }) : contractFail(`${label} taint_policy must be aggregate or clean_only`);
    },
    params: (schema: unknown) => next({ params: once(state.params, "params", objectSchemaOf(schema, `${label} params`)) }),
    row: (schema: unknown) => next({ row: once(state.row, "row", objectSchemaOf(schema, `${label} row`)) }),
    sim_mock: (rows: unknown) => next({ sim_mock: once(state.sim_mock, "sim_mock", normalizeSimMock(rows, label)) }),
    build: () => buildExternalViewSpec(state),
  };
};

export const externalView = (provider: string, view: string): ExternalViewDocStep =>
  makePhasedBuilder<ExternalViewState, ExternalViewBuilderCore, ExternalViewDocStep>(
    {
      provider: assertSafeEntityIdCore(provider, "externalView provider"),
      view: assertSafeEntityIdCore(view, "externalView view"),
      taint_policy: "aggregate",
    },
    externalViewMethods,
    ["doc", "taint_policy", "params", "row", "sim_mock", "build"],
    "externalView",
  );

const UNSAFE_SCENARIO_ID = /[/\\\0]|\.\./;

export function scenario(id: string): ScenarioBuilder {
  const safeId = assertNonEmptyCore(id, "scenario id");
  if (UNSAFE_SCENARIO_ID.test(safeId)) return contractFail(`invalid scenario id ${safeId}`);
  return Object.freeze({
    scope: (scope_key: string) => {
      const safeScope = assertNonEmptyCore(scope_key, "scenario scope_key");
      return Object.freeze({
        run: (fn: (t: TypedScenarioHarness) => Promise<void> | void): ScenarioSpec<TypedScenarioHarness> => {
          if (!isFn(fn)) return contractFail("scenario run must be a function");
          return Object.freeze({ id: safeId, scope_key: safeScope, run: fn });
        },
      });
    },
  });
}
