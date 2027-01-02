import {
  CELL_HANDLERS_SPEC,
  CELL_IDENTITY_SPEC,
  type CellFixtureTurn,
  DELIVERY_MODES,
  DiagCode,
  type Effect,
  type ExternalViewSpec,
  HTTP_METHODS,
  type HmacFn,
  type JcsValue,
  type ModuleFields,
  type ModuleManifestEntry,
  RESOURCE_AUTH_SPEC,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewParam,
  type ResourceOpSpec,
  type ResourceSpec,
  SYSTEM_MANIFEST_VERSION,
  type SchemaNode,
  type SecretLeakConfidence,
  VIEW_DEF_SPEC_BASE,
  type VaultRef,
  type ViewSpec,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertSha256Hex,
  canonicalizeJcs,
  decodeCellFixtureCore,
  decodeCellSchemaCore,
  decodeExternalViewSpecCore,
  decodeFail,
  decodeIndexesCore,
  decodePrefetchCore,
  decodeSchemaMetaMapCore,
  decodeStruct,
  decodeTransitionsCore,
  failCore,
  fromEntries,
  isArrayOf,
  isEndpointRef,
  isJcsObject,
  isModuleIdQualifiedCore,
  isVaultRef,
  mapValueWithSchemaCore,
  objectEntries,
  objectFields,
  objectValues,
  optField,
  optionalRecordSpecCore,
  parseJcs,
  parseSignalTarget,
  parseSystemManifest,
  parseSystemModulesCore,
  registeredViewKeyCore,
  unwrapSchemaMeta,
  validateResourceSpec,
} from "@capcli/protocol";
import type { ClaimedTurnContext } from "./engine.types.js";

const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!isVaultRef(raw)) failCore(DiagCode.E_CONTRACT_VIOLATION, `${label} must be vault:// ref`, "caller");
  return raw;
};

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isJcsObject(parsed)) failCore(DiagCode.E_SCHEMA_DRIFT, "registry_json must be object", "engine");
  const top = decodeStruct(
    parsed,
    {
      bundle_sha256: { kind: "custom", decode: (value) => assertSha256Hex(typeof value === "string" ? value : "", "engine") },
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
  assertCellModuleStampsCore(top.modules, cells);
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

const assertCellModuleStampsCore = (
  modules: readonly ModuleManifestEntry[] | undefined,
  cells: Readonly<Record<string, RegistryCellEntry>>,
): void => {
  if (modules === undefined) return;
  const byId = new Map(modules.map((entry) => [entry.id, entry]));
  for (const [id, entry] of objectEntries(cells)) {
    if (entry.module === undefined) continue;
    const declared = byId.get(entry.module);
    if (declared === undefined)
      failCore(DiagCode.E_CONTRACT_VIOLATION, `registry cells ${id} stamps module ${entry.module} absent from registry modules`, "engine");
    if ((entry.visibility === "public") !== declared.exports.cells.includes(id))
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `registry cells ${id} visibility ${entry.visibility ?? "none"} contradicts registry modules.${entry.module}.exports.cells`,
        "engine",
      );
  }
};

export type ModuleEntityKind = "cells" | "views" | "external_views" | "resources";

export function moduleFieldsOfCore(registry: RegistryJson | null, kind: ModuleEntityKind, entityKey: string): ModuleFields {
  const modules = registry?.modules;
  if (registry === null || modules === undefined || modules.length === 0) {
    if (kind === "cells") {
      const cell = registry?.cells[entityKey];
      if (cell?.module !== undefined) return { module: cell.module, visibility: cell.visibility };
    }
    return {};
  }
  const head = kind === "external_views" ? (entityKey.split(".")[0] ?? entityKey) : entityKey;
  const sep = head.indexOf("__");
  if (sep <= 0) return {};
  const owner = head.slice(0, sep);
  const declared = modules.find((entry) => entry.id === owner);
  if (declared === undefined) return {};
  return { module: owner, visibility: declared.exports[kind].includes(entityKey) ? "public" : "private" };
}

const decodeRegistryExternalView = (id: string, raw: JcsValue): ExternalViewSpec => {
  if (!isJcsObject(raw)) failCore(DiagCode.E_CONTRACT_VIOLATION, `external_views.${id} must be object`, "engine");
  const spec = decodeExternalViewSpecCore(raw, decodeFail(DiagCode.E_CONTRACT_VIOLATION, "engine"));
  if (id !== registeredViewKeyCore(spec.provider, spec.view))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `external_views key ${id} != ${registeredViewKeyCore(spec.provider, spec.view)}`, "engine");
  return spec;
};

const decodeFixture = (raw: JcsValue): CellFixtureTurn => {
  if (!isJcsObject(raw)) failCore(DiagCode.E_CONTRACT_VIOLATION, "fixture must be object", "engine");
  return decodeCellFixtureCore(raw);
};

const decodeRegistryCell = (cellId: string, raw: JcsValue): RegistryCellEntry => {
  const obj = decodeStruct(
    raw,
    {
      doc: { kind: "string", optional: true },
      module: { kind: "string", optional: true },
      visibility: { kind: "enum", values: ["public", "private"] as const, optional: true },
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
  if ((obj.module === undefined) !== (obj.visibility === undefined))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `cell ${cellId} module and visibility stamps must appear together`, "engine");
  if (obj.module !== undefined && !isModuleIdQualifiedCore(cellId, obj.module))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `cell ${cellId} is not qualified by stamped module ${obj.module}`, "engine");
  return {
    ...optField("module", obj.module),
    ...optField("visibility", obj.visibility),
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
  const params: readonly RegistryViewParam[] | undefined = obj.params;
  return {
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
  failCore(DiagCode.E_CONTRACT_VIOLATION, "webhook.vault_ref must be vault:// string or string[]", "caller");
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
        if (typeof v !== "string") failCore(DiagCode.E_CONTRACT_VIOLATION, `payload_map.${k} must be string`, "caller");
        return v;
      }),
    },
    { label: "webhook" },
  );
  if ((obj.scope_key === undefined) === (obj.scope_key_from === undefined))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "webhook requires exactly one of scope_key | scope_key_from", "caller");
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
                failCore(DiagCode.E_CONTRACT_VIOLATION, "base_url_ref must be endpoint:// ref", "caller");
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
  if (!isJcsObject(raw)) failCore(DiagCode.E_CONTRACT_VIOLATION, "resource spec must be object", "cell");
  const spec = decodeRegistryResource(raw);
  validateResourceSpec(spec);
  return spec;
}

export const resolveRegistry = (registry: RegistryJson | null, rawJson: string | null): RegistryJson | null =>
  registry ?? (rawJson !== null ? parseRegistryJsonCore(rawJson) : null);

export function secretLeakConfidenceOfReasonCore(reason: string): SecretLeakConfidence | null {
  if (reason.includes("confidence=high")) return "high";
  if (reason.includes("confidence=low")) return "low";
  return null;
}

export function redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue {
  return mapValueWithSchemaCore(value, schema, (_value, node) => (unwrapSchemaMeta(node).meta.secret === true ? "[REDACTED]" : undefined));
}

const collectStringLeaves = (value: JcsValue): readonly string[] => {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (isArrayOf(value)) return value.flatMap(collectStringLeaves);
  if (isJcsObject(value)) return objectValues(value).flatMap(collectStringLeaves);
  return [];
};

const secretLeavesOf = (value: JcsValue, schema: SchemaNode | null): readonly string[] => {
  if (schema === null || value === null) return [];
  const unwrapped = unwrapSchemaMeta(schema);
  if (unwrapped.meta.secret === true) return collectStringLeaves(value);
  const node = unwrapped.node;
  if (node.kind === "array" && isArrayOf(value)) return value.flatMap((item) => secretLeavesOf(item, node.items));
  if (node.kind === "object" && isJcsObject(value)) {
    const fields = objectFields(schema);
    return objectEntries(value).flatMap(([key, entry]) => secretLeavesOf(entry, Object.hasOwn(fields, key) ? (fields[key] ?? null) : null));
  }
  return [];
};

export function collectSecretLeafStrings(value: JcsValue, schema: SchemaNode | null): readonly string[] {
  return schema === null ? [] : [...new Set(secretLeavesOf(value, schema))];
}

const MIN_SUBSTRING_SECRET_LEN = 4;

export function scrubSecretLeafStrings(text: string, secretLeaves: readonly string[]): string {
  let out = text;
  const ordered = [...new Set(secretLeaves)].filter((leaf) => leaf.length > 0).sort((a, b) => b.length - a.length);
  for (const leaf of ordered) {
    if (leaf.length >= MIN_SUBSTRING_SECRET_LEN) out = out.replaceAll(leaf, "[REDACTED]");
    else if (out === leaf) out = "[REDACTED]";
  }
  return out;
}

const synthPiiScalar = (value: JcsValue, hashHex: string): JcsValue => {
  if (typeof value === "string") return `pii_${hashHex.slice(0, 12)}`;
  if (typeof value === "number") return Number.parseInt(hashHex.slice(0, 8), 16) % 1_000_000;
  if (typeof value === "boolean") return (Number.parseInt(hashHex.slice(0, 2), 16) & 1) === 1;
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string, hmac: HmacFn): JcsValue =>
  mapValueWithSchemaCore(value, schema, (nodeValue, node, _unwrapped, path) =>
    unwrapSchemaMeta(node).meta.pii === true ? synthPiiScalar(nodeValue, hmac(seed, `${path}\0${canonicalizeJcs(nodeValue)}`)) : undefined,
  );

interface EffectSecretTarget {
  readonly value: JcsValue;
  readonly schema: SchemaNode | null | undefined;
  readonly rebuild: (value: JcsValue) => Effect;
}

const effectSecretTarget = (e: Effect, ctx: ClaimedTurnContext): EffectSecretTarget | null => {
  if (e.kind === "Mutate" && e.mode === "set")
    return { value: e.next_state, schema: ctx.stateSchema, rebuild: (next_state) => ({ kind: "Mutate", mode: "set", next_state }) };
  if (e.kind === "Send") {
    const p = parseSignalTarget(e.target);
    const schema = ctx.outboundSchemas[e.target] ?? (p.kind === "cell" ? ctx.outboundSchemas[`${p.cell_id}.${p.msg_name}`] : undefined);
    return { value: e.payload, schema, rebuild: (payload) => ({ ...e, payload }) };
  }
  if (e.kind === "Io")
    return { value: e.request, schema: ctx.ioRequestSchemas[`${e.resource_id}.${e.op}`], rebuild: (request) => ({ ...e, request }) };
  return null;
};

const redactEffect = (e: Effect, ctx: ClaimedTurnContext): Effect => {
  const target = effectSecretTarget(e, ctx);
  if (target === null || target.schema === null || target.schema === undefined) return e;
  return target.rebuild(redactSecrets(target.value, target.schema));
};

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => redactEffect(e, ctx));
}

const effectSecretLeaves = (e: Effect, ctx: ClaimedTurnContext): readonly string[] => {
  const target = effectSecretTarget(e, ctx);
  return target === null ? [] : collectSecretLeafStrings(target.value, target.schema ?? null);
};

export function collectTurnSecretLeafStringsCore(
  ctx: ClaimedTurnContext,
  payload: JcsValue,
  preState: JcsValue | null,
  effects: readonly Effect[],
): readonly string[] {
  return [
    ...new Set([
      ...collectSecretLeafStrings(payload, ctx.inputSchema),
      ...(preState !== null ? collectSecretLeafStrings(preState, ctx.stateSchema) : []),
      ...effects.flatMap((e) => effectSecretLeaves(e, ctx)),
    ]),
  ];
}
