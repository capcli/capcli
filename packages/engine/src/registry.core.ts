import {
  type CellConcurrency,
  DELIVERY_MODES,
  HTTP_METHODS,
  type IoDeliveryMode,
  type JcsObject,
  type JcsValue,
  type SchemaLiteral,
  type SchemaMeta,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type TransitionPair,
  type VaultRef,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type {
  EngineRegistry,
  EngineRegistryCell,
  EngineRegistryMessageSpec,
  EngineRegistryOp,
  EngineRegistryResource,
  EngineRegistrySubscribeSpec,
  EngineRegistryView,
} from "./driver.types";

const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const reqPrimitive = (v: string): SchemaPrimitiveKind => {
  const hit = SCHEMA_PRIMITIVES.find((p) => p === v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${v}`, "engine");
  return hit;
};
const reqDelivery = (v: string): IoDeliveryMode => {
  const hit = DELIVERY_MODES.find((d) => d === v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt op delivery ${v}`, "engine");
  return hit;
};

const decodeMeta = (v: JcsValue | undefined): SchemaMeta => {
  const out: {
    pii?: boolean;
    secret?: boolean;
    volatile?: boolean;
    noise?: boolean;
    indexed?: boolean;
    refCell?: string;
    doc?: string;
  } = {};
  if (!isJcsObject(v)) return out;
  if (typeof v["pii"] === "boolean") out.pii = v["pii"];
  if (typeof v["secret"] === "boolean") out.secret = v["secret"];
  if (typeof v["volatile"] === "boolean") out.volatile = v["volatile"];
  if (typeof v["noise"] === "boolean") out.noise = v["noise"];
  if (typeof v["indexed"] === "boolean") out.indexed = v["indexed"];
  if (typeof v["refCell"] === "string") out.refCell = v["refCell"];
  if (typeof v["doc"] === "string") out.doc = v["doc"];
  return out;
};

export function decodeSchemaNode(v: JcsValue): SchemaNode {
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "schema node must be object", "engine");
  switch (v["kind"]) {
    case "primitive": {
      const rawPrimitive = v["primitive"];
      if (typeof rawPrimitive !== "string") {
        throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${String(rawPrimitive)}`, "engine");
      }
      return { kind: "primitive", primitive: reqPrimitive(rawPrimitive), meta: decodeMeta(v["meta"]) };
    }
    case "enum": {
      const rawValues = v["values"];
      if (!Array.isArray(rawValues) || rawValues.length === 0) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
      const values: SchemaLiteral[] = [];
      for (const item of rawValues) {
        if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
          throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum value", "engine");
        }
        values.push(item);
      }
      const [head, ...tail] = values;
      if (head === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
      return { kind: "enum", values: [head, ...tail], meta: decodeMeta(v["meta"]) };
    }
    case "literal": {
      const value = v["value"];
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema literal", "engine");
      }
      return { kind: "literal", value, meta: decodeMeta(v["meta"]) };
    }
    case "array": {
      const items = v["items"];
      if (items === undefined || items === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema array", "engine");
      return { kind: "array", items: decodeSchemaNode(items), meta: decodeMeta(v["meta"]) };
    }
    case "object": {
      const propsRaw = v["properties"];
      const requiredRaw = v["required"];
      if (!isJcsObject(propsRaw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object properties", "engine");
      const properties: Record<string, SchemaNode> = {};
      for (const [k, prop] of Object.entries(propsRaw)) {
        if (prop === undefined || prop === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object property", "engine");
        properties[k] = decodeSchemaNode(prop);
      }
      if (!Array.isArray(requiredRaw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object required", "engine");
      const required: string[] = [];
      for (const r of requiredRaw) {
        if (typeof r !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema required field", "engine");
        required.push(r);
      }
      return { kind: "object", properties, required, additionalProperties: false, meta: decodeMeta(v["meta"]) };
    }
    case "optional": {
      const inner = v["inner"];
      if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema optional", "engine");
      return { kind: "optional", inner: decodeSchemaNode(inner), meta: decodeMeta(v["meta"]) };
    }
    case "nullable": {
      const inner = v["inner"];
      if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema nullable", "engine");
      return { kind: "nullable", inner: decodeSchemaNode(inner), meta: decodeMeta(v["meta"]) };
    }
    case "io_reply": {
      const resource = v["resource"];
      const op = v["op"];
      if (typeof resource !== "string" || typeof op !== "string") {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt io_reply schema", "engine");
      }
      return { kind: "io_reply", resource, op, meta: decodeMeta(v["meta"]) };
    }
    default:
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema kind ${String(v["kind"])}`, "engine");
  }
}

const decodeTransitionPairs = (v: JcsValue | undefined): readonly TransitionPair[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt transitions", "engine");
  const out: TransitionPair[] = [];
  for (const pair of v) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
      throw createCapcliError("E_SCHEMA_DRIFT", "corrupt transition pair", "engine");
    }
    out.push([pair[0], pair[1]]);
  }
  return out;
};

const decodeStringArray = (v: JcsValue | undefined): readonly string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw createCapcliError("E_SCHEMA_DRIFT", "expected string array", "engine");
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "expected string array item", "engine");
    out.push(item);
  }
  return out;
};

const decodeConcurrency = (v: JcsValue | undefined): CellConcurrency => {
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt cell concurrency", "engine");
  if (v["mode"] === "stateless") return { mode: "stateless" };
  if (v["mode"] === "singleton") return { mode: "singleton" };
  if (v["mode"] === "partitioned") {
    if (typeof v["partition_by"] !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt partition_by", "engine");
    return { mode: "partitioned", partition_by: v["partition_by"] };
  }
  throw createCapcliError("E_SCHEMA_DRIFT", "corrupt concurrency mode", "engine");
};

const decodePrefetchBindings = (v: JcsValue | undefined): Readonly<Record<string, { readonly view_id: string }>> => {
  const out: Record<string, { readonly view_id: string }> = {};
  if (v === undefined || v === null) return out;
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt prefetch bindings", "engine");
  for (const [slot, spec] of Object.entries(v)) {
    if (!isJcsObject(spec) || typeof spec["view_id"] !== "string") {
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt prefetch binding ${slot}`, "engine");
    }
    out[slot] = { view_id: spec["view_id"] };
  }
  return out;
};

const decodeCellEntry = (cellId: string, v: JcsObject): EngineRegistryCell => {
  const schemaVer = v["schema_ver"];
  if (typeof schemaVer !== "number" || !Number.isInteger(schemaVer) || schemaVer < 1) {
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema_ver on cell ${cellId}`, "engine");
  }
  const stateSchemaRaw = v["state_schema"];
  const stateSchema = stateSchemaRaw === null || stateSchemaRaw === undefined ? null : decodeSchemaNode(stateSchemaRaw);
  const transitions: Record<string, readonly TransitionPair[]> = {};
  const transitionsRaw = v["transitions"];
  if (isJcsObject(transitionsRaw)) {
    for (const [msg, pairs] of Object.entries(transitionsRaw)) transitions[msg] = decodeTransitionPairs(pairs);
  }
  const messages: Record<string, EngineRegistryMessageSpec> = {};
  const messagesRaw = v["messages"];
  if (!isJcsObject(messagesRaw)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt messages on cell ${cellId}`, "engine");
  for (const [msgName, spec] of Object.entries(messagesRaw)) {
    if (!isJcsObject(spec)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt message ${msgName}`, "engine");
    const schemaRaw = spec["schema"];
    if (schemaRaw === undefined || schemaRaw === null) throw createCapcliError("E_SCHEMA_DRIFT", `missing schema on ${msgName}`, "engine");
    messages[msgName] = {
      schema: decodeSchemaNode(schemaRaw),
      requireClean: spec["require_clean"] === true,
      requireRight: typeof spec["require_right"] === "string" ? spec["require_right"] : undefined,
      transitions: decodeTransitionPairs(spec["transitions"]),
      prefetch: decodePrefetchBindings(spec["prefetch"]),
    };
  }
  const subscribes: Record<string, EngineRegistrySubscribeSpec> = {};
  const subscribesRaw = v["subscribes"];
  if (isJcsObject(subscribesRaw)) {
    for (const [topic, spec] of Object.entries(subscribesRaw)) {
      if (!isJcsObject(spec)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt subscribe ${topic}`, "engine");
      const schemaRaw = spec["schema"];
      if (schemaRaw === undefined || schemaRaw === null) throw createCapcliError("E_SCHEMA_DRIFT", `missing schema on ${topic}`, "engine");
      subscribes[topic] = {
        schema: decodeSchemaNode(schemaRaw),
        requireClean: spec["require_clean"] === true,
        transitions: decodeTransitionPairs(spec["transitions"]),
      };
    }
  }
  const limitsRaw = v["limits"];
  const turnBudgetCeiling = isJcsObject(limitsRaw) && typeof limitsRaw["turn_budget_ceiling"] === "number"
    ? limitsRaw["turn_budget_ceiling"]
    : null;
  return {
    schemaVer,
    concurrency: decodeConcurrency(v["concurrency"]),
    requiredRights: decodeStringArray(v["required_rights"]),
    stateSchema,
    transitions,
    messages,
    subscribes,
    prefetch: decodePrefetchBindings(v["prefetch"]),
    turnBudgetCeiling,
  };
};

const decodeViewEntry = (viewId: string, v: JcsObject): EngineRegistryView => {
  const keyCol = v["key_col"];
  if (typeof keyCol !== "string" || keyCol.length === 0) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt view ${viewId}`, "engine");
  const volatileCols: string[] = [];
  const secretCols: string[] = [];
  const colsRaw = v["columns"];
  if (Array.isArray(colsRaw)) {
    for (const c of colsRaw) {
      if (!isJcsObject(c)) continue;
      const name = c["name"];
      const fc = c["field_class"];
      if (typeof name !== "string") continue;
      if (fc === "volatile") volatileCols.push(name);
      if (fc === "secret") secretCols.push(name);
    }
  }
  return {
    keyCol,
    keyCell: typeof v["key_cell"] === "string" ? v["key_cell"] : undefined,
    priorityCol: typeof v["priority_col"] === "string" ? v["priority_col"] : undefined,
    optionalParams: decodeStringArray(v["optional_params"]),
    fenceCols: decodeStringArray(v["fence_cols"]),
    volatileCols,
    secretCols,
  };
};

const decodeOpEntry = (v: JcsObject): EngineRegistryOp => {
  const method = v["method"];
  const rawDelivery = v["delivery"];
  if (typeof method !== "string" || HTTP_METHODS.find((m) => m === method) === undefined)
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt op method", "engine");
  if (typeof rawDelivery !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt op delivery ${String(rawDelivery)}`, "engine");
  const delivery = reqDelivery(rawDelivery);
  const reqRaw = v["req"];
  const resRaw = v["res"];
  if (reqRaw === undefined || reqRaw === null || resRaw === undefined || resRaw === null) {
    throw createCapcliError("E_SCHEMA_DRIFT", "missing op schema", "engine");
  }
  return {
    method,
    path: typeof v["path"] === "string" ? v["path"] : "",
    delivery,
    idempotencyHeader: typeof v["idempotencyHeader"] === "string" ? v["idempotencyHeader"] : undefined,
    req: decodeSchemaNode(reqRaw),
    res: decodeSchemaNode(resRaw),
    simMock: v["simMock"],
  };
};

const isVaultRef = (s: string): s is VaultRef => s.startsWith("vault://");

const decodeResourceEntry = (v: JcsObject): EngineRegistryResource => {
  const vaultRefs: VaultRef[] = [];
  for (const ref of decodeStringArray(v["vault_refs"])) {
    if (!isVaultRef(ref)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt vault ref ${ref}`, "engine");
    vaultRefs.push(ref);
  }
  const operations: Record<string, EngineRegistryOp> = {};
  const opsRaw = v["operations"];
  if (isJcsObject(opsRaw)) {
    for (const [op, spec] of Object.entries(opsRaw)) {
      if (!isJcsObject(spec)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt op ${op}`, "engine");
      operations[op] = decodeOpEntry(spec);
    }
  }
  return { vaultRefs, operations };
};

export function parseRegistryJsonCore(rawJson: string): EngineRegistry {
  const parsed = parseJcs(rawJson);
  if (!isJcsObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
  const cellsRaw = parsed["cells"];
  const viewsRaw = parsed["views"];
  const resourcesRaw = parsed["resources"];
  const bundleSha = parsed["bundle_sha256"];
  if (!isJcsObject(cellsRaw) || !isJcsObject(viewsRaw) || !isJcsObject(resourcesRaw) || typeof bundleSha !== "string") {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt registry_json", "engine");
  }
  const cells: Record<string, EngineRegistryCell> = {};
  for (const [cellId, entry] of Object.entries(cellsRaw)) {
    if (!isJcsObject(entry)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt cell entry ${cellId}`, "engine");
    cells[cellId] = decodeCellEntry(cellId, entry);
  }
  const views: Record<string, EngineRegistryView> = {};
  for (const [viewId, entry] of Object.entries(viewsRaw)) {
    if (!isJcsObject(entry)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt view entry ${viewId}`, "engine");
    views[viewId] = decodeViewEntry(viewId, entry);
  }
  const resources: Record<string, EngineRegistryResource> = {};
  for (const [resourceId, entry] of Object.entries(resourcesRaw)) {
    if (!isJcsObject(entry)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt resource entry ${resourceId}`, "engine");
    resources[resourceId] = decodeResourceEntry(entry);
  }
  return { bundleSha256: bundleSha, cells, views, resources };
}
