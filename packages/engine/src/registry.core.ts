import {
  CELL_HANDLERS_SPEC,
  CELL_IDENTITY_SPEC,
  DELIVERY_MODES,
  DiagCode,
  type ExternalViewSpec,
  HTTP_METHODS,
  type JcsValue,
  MODULE_FIELD_SPEC,
  type ModuleManifestEntry,
  RESOURCE_AUTH_SPEC,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RegistryViewParam,
  type ResourceOpSpec,
  type ResourceSpec,
  SYSTEM_MANIFEST_VERSION,
  VIEW_DEF_SPEC_BASE,
  type VaultRef,
  type ViewSpec,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  decodeCellFixtureCore,
  decodeCellSchemaCore,
  decodeExternalViewSpecCore,
  decodeFail,
  decodeIndexesCore,
  decodeModuleFieldsOfCore,
  decodePrefetchCore,
  decodeSchemaMetaMapCore,
  decodeStruct,
  decodeTransitionsCore,
  fromEntries,
  isArrayOf,
  isEndpointRef,
  isJcsObject,
  isVaultRef,
  objectEntries,
  optField,
  optionalRecordSpecCore,
  parseJcs,
  parseSystemManifest,
  parseSystemModulesCore,
  registeredViewKeyCore,
  sha256HexPure,
  validateResourceSpec,
} from "@capcli/protocol";
import type { EngineStore } from "./store.types.js";

const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!isVaultRef(raw)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} must be vault:// ref` });
  return raw;
};

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "registry_json must be object", culprit: "engine" });
  const top = decodeStruct(
    parsed,
    {
      bundle_sha256: { kind: "custom", decode: (value) => assertBundleSha64(typeof value === "string" ? value : "", "engine") },
      limits: { kind: "object" },
      blobs: { kind: "object" },
      cells: { kind: "object" },
      views: { kind: "object" },
      resources: { kind: "record", values: { kind: "custom", decode: (value) => decodeRegistryResource(value) } },
      external_views: { kind: "object", optional: true },
      modules: { kind: "custom", optional: true, decode: (value) => parseSystemModulesCore(value, "registry") },
    },
    { label: "registry" },
  );
  const sys = parseSystemManifest(canonicalizeJcs({ capcli_version: SYSTEM_MANIFEST_VERSION, limits: top.limits, blobs: top.blobs }));
  const cells = fromEntries(objectEntries(top.cells).map(([id, spec]) => [id, decodeRegistryCell(id, spec)]));
  const views = fromEntries(objectEntries(top.views).map(([id, spec]) => [id, decodeRegistryView(spec, id)]));
  const externalViews =
    top.external_views === undefined
      ? undefined
      : fromEntries(objectEntries(top.external_views).map(([id, spec]) => [id, decodeRegistryExternalView(id, spec)]));
  assertRegistryModuleStampsCore(top.modules, cells, views, externalViews ?? {});
  return {
    bundle_sha256: top.bundle_sha256,
    limits: sys.limits,
    blobs: sys.blobs,
    cells,
    views,
    resources: top.resources,
    ...(externalViews !== undefined ? { external_views: externalViews } : {}),
    ...(top.modules !== undefined ? { modules: top.modules } : {}),
  };
}

type RegistryStampKind = "cells" | "views" | "external_views";

const assertRegistryModuleStampsCore = (
  modules: readonly ModuleManifestEntry[] | undefined,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, ViewSpec>>,
  externalViews: Readonly<Record<string, ExternalViewSpec>>,
): void => {
  if (modules === undefined) return;
  const byId = new Map(modules.map((entry) => [entry.id, entry]));
  const check = (
    kind: RegistryStampKind,
    entries: Readonly<Record<string, { readonly module?: string | undefined; readonly visibility?: string | undefined }>>,
  ): void => {
    for (const [id, entry] of objectEntries(entries)) {
      if (entry.module === undefined) continue;
      const declared = byId.get(entry.module);
      if (declared === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `registry ${kind} ${id} stamps module ${entry.module} absent from registry modules`,
          culprit: "engine",
        });
      if ((entry.visibility === "public") !== declared.exports[kind].includes(id))
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `registry ${kind} ${id} visibility ${entry.visibility ?? "none"} contradicts registry modules.${entry.module}.exports.${kind}`,
          culprit: "engine",
        });
    }
  };
  check("cells", cells);
  check("views", views);
  check("external_views", externalViews);
};

const decodeRegistryExternalView = (id: string, raw: JcsValue): ExternalViewSpec => {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `external_views.${id} must be object`, culprit: "engine" });
  const spec = decodeExternalViewSpecCore(raw, decodeFail(DiagCode.E_CONTRACT_VIOLATION, "engine"));
  if (id !== registeredViewKeyCore(spec.provider, spec.view))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `external_views key ${id} != ${registeredViewKeyCore(spec.provider, spec.view)}`,
      culprit: "engine",
    });
  return spec;
};

const decodeFixture = (raw: JcsValue): RegistryFixtureEntry => {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "fixture must be object", culprit: "engine" });
  const keyRenames: Readonly<Record<string, string>> = { schema_ver: "schemaVer", expect_effects: "expectEffects" };
  const renamed = fromEntries(objectEntries(raw).map(([key, value]) => [keyRenames[key] ?? key, value]));
  const fixture = decodeCellFixtureCore(renamed);
  return {
    name: fixture.name,
    golden: fixture.golden,
    state: fixture.state,
    payload: fixture.payload,
    message: fixture.message,
    ...(fixture.schemaVer !== undefined ? { schema_ver: fixture.schemaVer } : {}),
    ...(fixture.prefetched !== undefined ? { prefetched: fixture.prefetched } : {}),
    ...(fixture.taint !== undefined ? { taint: fixture.taint } : {}),
    ...(fixture.ts !== undefined ? { ts: fixture.ts } : {}),
    expect_effects: fixture.expectEffects,
  };
};

const decodeRegistryCell = (cellId: string, raw: JcsValue): RegistryCellEntry => {
  const obj = decodeStruct(
    raw,
    {
      doc: { kind: "string", optional: true },
      ...MODULE_FIELD_SPEC,
      ...CELL_IDENTITY_SPEC,
      retired: { kind: "boolean", optional: true },
      turn_budget_ceiling: { kind: "int", min: 1, optional: true },
      meta: { kind: "custom", optional: true, decode: (value) => decodeSchemaMetaMapCore(value, "meta") },
      required_rights: { kind: "array", items: { kind: "string" } },
      prefetch: { kind: "custom", optional: true, decode: (value) => decodePrefetchCore(value) },
      indexes: { kind: "custom", optional: true, decode: (value) => decodeIndexesCore(value) },
      refs: {
        kind: "array",
        optional: true,
        items: { kind: "struct", fields: { path: { kind: "string" }, target_cell: { kind: "string" } } },
      },
      outbound_edges: { kind: "array", optional: true, items: { kind: "string" } },
      transitions: {
        kind: "record",
        values: { kind: "custom", decode: (value, label) => decodeTransitionsCore(value, label) },
      },
      state_schema: {
        kind: "custom",
        optional: true,
        nullable: true,
        decode: (value) => decodeCellSchemaCore(value),
      },
      ...CELL_HANDLERS_SPEC,
      fixtures: { kind: "array", optional: true, items: { kind: "custom", decode: (value) => decodeFixture(value) } },
    },
    { label: `cell ${cellId}` },
  );
  const moduleFields = decodeModuleFieldsOfCore(obj, cellId, `cell ${cellId}`);
  return {
    ...moduleFields,
    doc: obj.doc ?? "",
    schema_ver: obj.schema_ver,
    concurrency: obj.concurrency,
    ...optField("summary", obj.summary),
    ...optField("supersedes", obj.supersedes),
    ...(obj.retired === true ? { retired: true } : {}),
    ...(obj.turn_budget_ceiling !== undefined ? { turn_budget_ceiling: obj.turn_budget_ceiling } : {}),
    ...(obj.meta !== undefined ? { meta: obj.meta } : {}),
    required_rights: obj.required_rights,
    ...(obj.prefetch !== undefined ? { prefetch: obj.prefetch } : {}),
    indexes: obj.indexes ?? [],
    refs: obj.refs ?? [],
    outbound_edges: obj.outbound_edges ?? [],
    transitions: obj.transitions,
    state_schema: obj.state_schema ?? null,
    messages: obj.messages,
    subscribes: obj.subscribes,
    fixtures: obj.fixtures ?? [],
  };
};

export const decodeRegistryView = (raw: JcsValue, viewId: string): ViewSpec => {
  const obj = decodeStruct(
    raw,
    {
      ...MODULE_FIELD_SPEC,
      key_col: { kind: "string" },
      key_cell: { kind: "string", optional: true },
      priority_col: { kind: "string", optional: true },
      ...VIEW_DEF_SPEC_BASE,
      volatile_cols: { kind: "array", optional: true, items: { kind: "string" } },
      secret_cols: { kind: "array", optional: true, items: { kind: "string" } },
      root_only: { kind: "boolean", optional: true },
      sql: { kind: "string", optional: true },
    },
    { label: `view ${viewId}` },
  );
  const moduleFields = decodeModuleFieldsOfCore(obj, viewId, `view ${viewId}`);
  const params: readonly RegistryViewParam[] | undefined = obj.params;
  return {
    ...moduleFields,
    key_col: obj.key_col,
    ...optField("key_cell", obj.key_cell),
    ...optField("priority_col", obj.priority_col),
    optional_params: obj.optional_params,
    ...optField("params", params),
    fence_cols: obj.fence_cols,
    volatile_cols: obj.volatile_cols ?? obj.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
    secret_cols: obj.secret_cols ?? obj.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
    root_only: obj.root_only ?? false,
    columns: obj.columns,
  };
};

const decodeWebhookVaultRef = (raw: JcsValue): VaultRef | readonly VaultRef[] => {
  if (typeof raw === "string") return toVaultRef(raw, "vault_ref");
  if (isArrayOf(raw) && raw.every((v): v is string => typeof v === "string")) return raw.map((v) => toVaultRef(v, "vault_ref"));
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook.vault_ref must be vault:// string or string[]" });
};

const decodeWebhook = (raw: JcsValue): WebhookSpec => {
  const obj = decodeStruct(
    raw,
    {
      signature_header: { kind: "string" },
      scheme: { kind: "enum", values: WEBHOOK_SCHEMES },
      vault_ref: { kind: "custom", decode: (value) => decodeWebhookVaultRef(value) },
      tolerance_seconds: { kind: "int", min: 0 },
      target: { kind: "string" },
      scope_key: { kind: "string", optional: true },
      scope_key_from: { kind: "string", optional: true },
      partition_key_from: { kind: "string", optional: true },
      payload_map: optionalRecordSpecCore((k, v) => {
        if (typeof v !== "string")
          throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `payload_map.${k} must be string` });
        return v;
      }),
    },
    { label: "webhook" },
  );
  if ((obj.scope_key === undefined) === (obj.scope_key_from === undefined))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook requires exactly one of scope_key | scope_key_from" });
  const base = {
    signature_header: obj.signature_header,
    scheme: obj.scheme,
    vault_ref: obj.vault_ref,
    tolerance_seconds: obj.tolerance_seconds,
    target: obj.target,
    ...(obj.partition_key_from !== undefined ? { partition_key_from: obj.partition_key_from } : {}),
    ...(obj.payload_map !== undefined ? { payload_map: obj.payload_map } : {}),
  };
  return obj.scope_key !== undefined ? { ...base, scope_key: obj.scope_key } : { ...base, scope_key_from: obj.scope_key_from ?? "" };
};

const decodeRegistryResource = (raw: JcsValue): ResourceSpec => {
  const obj = decodeStruct(
    raw,
    {
      id: { kind: "string" },
      http: {
        kind: "struct",
        fields: {
          base_url_ref: {
            kind: "custom",
            decode: (value) => {
              if (typeof value !== "string" || !isEndpointRef(value))
                throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "base_url_ref must be endpoint:// ref" });
              return value;
            },
          },
          auth: RESOURCE_AUTH_SPEC,
          rate_limit: {
            kind: "struct",
            fields: {
              calls_per_min: { kind: "int", min: 0 },
              calls_per_month: { kind: "int", min: 0 },
            },
          },
        },
      },
      openapi_lock: {
        kind: "custom",
        optional: true,
        decode: (value) =>
          isJcsObject(value)
            ? decodeStruct(
                value,
                { spec_sha256: { kind: "string" }, ops: { kind: "array", items: { kind: "string" } } },
                { label: "openapi_lock" },
              )
            : undefined,
      },
      operations: {
        kind: "record",
        values: {
          kind: "custom",
          decode: (value): ResourceOpSpec => {
            const op = decodeStruct(
              value,
              {
                method: { kind: "enum", values: HTTP_METHODS },
                path: { kind: "string" },
                delivery: { kind: "enum", values: DELIVERY_MODES },
                idempotency_header: { kind: "string", optional: true },
                req: { kind: "custom", decode: (v) => decodeCellSchemaCore(v) },
                res: { kind: "custom", decode: (v) => decodeCellSchemaCore(v) },
                sim_mock: { kind: "jcs", optional: true },
              },
              { label: "operation" },
            );
            return {
              method: op.method,
              path: op.path,
              delivery: op.delivery,
              ...(op.idempotency_header !== undefined ? { idempotency_header: op.idempotency_header } : {}),
              req: op.req,
              res: op.res,
              ...(op.sim_mock !== undefined ? { sim_mock: op.sim_mock } : {}),
            };
          },
        },
      },
      webhook: { kind: "custom", optional: true, decode: (value) => (isJcsObject(value) ? decodeWebhook(value) : undefined) },
      vault_refs: {
        kind: "array",
        items: { kind: "custom", decode: (value) => toVaultRef(typeof value === "string" ? value : "", "vault_refs") },
      },
    },
    { label: "resource" },
  );
  return {
    id: obj.id,
    http: obj.http,
    ...(obj.openapi_lock !== undefined ? { openapi_lock: obj.openapi_lock } : {}),
    operations: obj.operations,
    ...(obj.webhook !== undefined ? { webhook: obj.webhook } : {}),
    vault_refs: obj.vault_refs,
  };
};

export function decodeResourceSpecCore(raw: unknown): ResourceSpec {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "resource spec must be object", culprit: "cell" });
  const spec = decodeRegistryResource(raw);
  validateResourceSpec(spec);
  return spec;
}

export const resolveRegistry = (registry: RegistryJson | null, rawJson: string | null): RegistryJson | null =>
  registry ?? (rawJson !== null ? parseRegistryJsonCore(rawJson) : null);

export function cachedRegistry(store: EngineStore, registryJson: string | null, expectedBundleSha?: string | null): RegistryJson | null {
  if (registryJson === null) return null;
  const cacheKey = sha256HexPure(registryJson);
  const hit = store.caches.registry.get(cacheKey);
  const parsed = hit ?? parseRegistryJsonCore(registryJson);
  if (expectedBundleSha !== undefined && expectedBundleSha !== null && parsed.bundle_sha256 !== expectedBundleSha)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `registry bundle sha mismatch: registry declares ${parsed.bundle_sha256}, active bundle is ${expectedBundleSha}`,
      culprit: "engine",
    });
  if (hit === undefined) store.caches.cacheRegistry(cacheKey, parsed);
  return parsed;
}
