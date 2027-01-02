import { fetchWithHardenedRedirects } from "@capcli/io-server";
import {
  DiagCode,
  FROZEN_LIMITS,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type OpenApiOpLock,
  type OpenApiSyncInput,
  type OpenApiSyncResult,
  type SchemaNode,
  assertEntityId,
  assertSafeEgressUrl,
  assertSha256Hex,
  cmpLex,
  failCore,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isLoopbackHost,
  objectEntries,
  parseJcs,
  sortRecordEntries,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";

const EMPTY_OBJ: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const MAX_SERVER_COMBOS = 64;
const REQUIRED_ID_FIRST_CHAR_RE = /^[A-Za-z]/;

export const assertResourceEntityIdCore = (id: string, label: string): string => {
  assertEntityId(id, label);
  if (!REQUIRED_ID_FIRST_CHAR_RE.test(id.slice(0, 1)))
    failCore(DiagCode.E_VERIFY_RESOURCE, `${label} '${id}' must start with a letter`, "caller");
  return id;
};

export function assertOpenApiSsrfSafeCore(sourceUrl: string): void {
  try {
    assertSafeEgressUrl(sourceUrl, { https_only: true });
  } catch (err) {
    failCore(DiagCode.E_IO_SSRF, `blocked OpenAPI URL ${sourceUrl}: ${err instanceof Error ? err.message : String(err)}`, "caller");
  }
}

const serverVarCandidates = (vars: JcsObject, name: string): readonly string[] => {
  const spec = vars[name];
  if (!isJcsObject(spec) || typeof spec["default"] !== "string")
    failCore(DiagCode.E_VERIFY_RESOURCE, `OpenAPI server variable {${name}} missing default`, "caller");
  const candidates = isArrayOf(spec["enum"]) ? spec["enum"].filter((v): v is string => typeof v === "string") : [];
  if (!candidates.includes(spec["default"])) candidates.push(spec["default"]);
  return candidates;
};

const expandServerCombos = (vars: JcsObject): readonly Readonly<Record<string, string>>[] => {
  let combos: readonly Readonly<Record<string, string>>[] = [{}];
  for (const name of Object.keys(vars).sort(cmpLex)) {
    const candidates = serverVarCandidates(vars, name);
    const expanded: Record<string, string>[] = [];
    for (const combo of combos) for (const candidate of candidates) expanded.push({ ...combo, [name]: candidate });
    if (expanded.length > MAX_SERVER_COMBOS)
      failCore(DiagCode.E_VERIFY_RESOURCE, `OpenAPI server variables exceed ${MAX_SERVER_COMBOS} bounded combinations`, "caller");
    combos = expanded;
  }
  return combos;
};

const isLocalServerUrl = (raw: string): boolean => {
  if (raw.startsWith("/") && !raw.startsWith("//")) return true;
  try {
    const url = new URL(raw);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      isLoopbackHost(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
};

export function assertOpenApiServersSafeCore(rawJson: string, opts: { readonly allowLocalServers?: boolean } = {}): void {
  const doc = parseJcs(rawJson);
  if (!isJcsObject(doc)) failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI document must be JSON object", "caller");
  const servers = doc["servers"];
  if (servers === undefined) return;
  if (!isArrayOf(servers)) failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI servers must be array", "caller");
  for (const srv of servers) {
    if (!isJcsObject(srv) || typeof srv["url"] !== "string")
      failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI server entry missing url", "caller");
    const vars = isJcsObject(srv["variables"]) ? srv["variables"] : {};
    for (const combo of expandServerCombos(vars)) {
      const expanded = srv["url"].replace(/\{([^}]+)\}/g, (_m, k: string) => {
        const val = combo[k];
        if (val === undefined && !hasOwn(vars, k))
          failCore(DiagCode.E_VERIFY_RESOURCE, `OpenAPI server URL references unknown variable {${k}}`, "caller");
        return val ?? "";
      });
      if (opts.allowLocalServers === true && isLocalServerUrl(expanded)) continue;
      assertOpenApiSsrfSafeCore(expanded);
    }
  }
}

const resolveRef = (
  root: JcsObject,
  raw: JcsValue,
  seen: ReadonlySet<string>,
): { readonly obj: JcsObject; readonly seen: ReadonlySet<string> } => {
  if (!isJcsObject(raw)) failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI schema must be object", "caller");
  const ref = raw["$ref"];
  if (ref === undefined) return { obj: raw, seen };
  if (typeof ref !== "string" || !ref.startsWith("#/"))
    failCore(DiagCode.E_VERIFY_RESOURCE, `external or invalid OpenAPI $ref ${String(ref)}`, "caller");
  if (seen.has(ref)) failCore(DiagCode.E_VERIFY_RESOURCE, `cyclic OpenAPI $ref ${ref}`, "caller");
  let cur: JcsValue = root;
  for (const seg of ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!isJcsObject(cur) || !hasOwn(cur, seg)) failCore(DiagCode.E_VERIFY_RESOURCE, `unresolved OpenAPI $ref ${ref}`, "caller");
    const next: JcsValue | undefined = cur[seg];
    if (next === undefined) failCore(DiagCode.E_VERIFY_RESOURCE, `unresolved OpenAPI $ref ${ref}`, "caller");
    cur = next;
  }
  return resolveRef(root, cur, new Set([...seen, ref]));
};

const toEnumNode = (rawEnum: readonly JcsValue[]): SchemaNode => {
  const values = rawEnum.filter(
    (v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );
  const [first, ...rest] = values;
  if (first === undefined) failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI enum has no primitive values", "caller");
  return { kind: "enum", values: [first, ...rest], meta: {} };
};

const toObjectNode = (root: JcsObject, obj: JcsObject, refSeen: ReadonlySet<string>): SchemaNode => {
  const propsRaw = isJcsObject(obj["properties"]) ? obj["properties"] : {};
  const required = isArrayOf(obj["required"]) ? obj["required"].filter((r): r is string => typeof r === "string") : [];
  const properties = fromEntries(
    objectEntries(propsRaw)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([k, v]) => [k, toSchemaNode(root, v, refSeen)]),
  );
  return { kind: "object", properties, required, additional_properties: false, meta: {} };
};

const assertNoCombinators = (obj: JcsObject): void => {
  for (const combinator of ["oneOf", "anyOf", "allOf", "not"]) {
    if (hasOwn(obj, combinator))
      failCore(DiagCode.E_VERIFY_RESOURCE, `OpenAPI ${combinator} schemas are not supported; use concrete types`, "caller");
  }
};

const toTypedNode = (root: JcsObject, obj: JcsObject, refSeen: ReadonlySet<string>): SchemaNode => {
  const t = obj["type"];
  if (t === "string" || t === "boolean" || t === "number") return { kind: "primitive", primitive: t, meta: {} };
  if (t === "integer") return { kind: "primitive", primitive: "int", meta: {} };
  if (t === "array") {
    if (obj["items"] === undefined) failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI array schema missing items", "caller");
    return { kind: "array", items: toSchemaNode(root, obj["items"], refSeen), meta: {} };
  }
  if (t === "object" || isJcsObject(obj["properties"])) {
    if (t !== "object" && t !== undefined) failCore(DiagCode.E_VERIFY_RESOURCE, `unsupported OpenAPI schema type ${String(t)}`, "caller");
    return toObjectNode(root, obj, refSeen);
  }
  failCore(
    DiagCode.E_VERIFY_RESOURCE,
    "OpenAPI schema is untyped (no type/enum/properties); refusing to collapse to empty object",
    "caller",
  );
};

const toSchemaNode = (root: JcsObject, raw: JcsValue, seen: ReadonlySet<string> = new Set()): SchemaNode => {
  const { obj, seen: refSeen } = resolveRef(root, raw, seen);
  const wrapNullable = (node: SchemaNode): SchemaNode => (obj["nullable"] === true ? { kind: "nullable", inner: node, meta: {} } : node);
  assertNoCombinators(obj);
  if (isArrayOf(obj["enum"])) return wrapNullable(toEnumNode(obj["enum"]));
  return wrapNullable(toTypedNode(root, obj, refSeen));
};

const pickJsonSchema = (root: JcsObject, container: JcsValue | undefined): SchemaNode => {
  if (!isJcsObject(container)) return EMPTY_OBJ;
  const content = resolveRef(root, container, new Set()).obj["content"];
  const appJson = isJcsObject(content) ? content["application/json"] : undefined;
  return isJcsObject(appJson) && appJson["schema"] !== undefined ? toSchemaNode(root, appJson["schema"]) : EMPTY_OBJ;
};

const mergeParams = (root: JcsObject, req: SchemaNode, rawParams: JcsValue | undefined): SchemaNode => {
  if (!isArrayOf(rawParams) || req.kind !== "object") return req;
  const props: Record<string, SchemaNode> = { ...req.properties };
  const required = new Set(req.required);
  for (const item of rawParams) {
    const p = resolveRef(root, item, new Set()).obj;
    const loc = p["in"];
    const name = p["name"];
    if ((loc !== "path" && loc !== "query") || typeof name !== "string" || name.length === 0) continue;
    if (p["schema"] !== undefined && !hasOwn(props, name)) props[name] = toSchemaNode(root, p["schema"]);
    if (loc === "path" || p["required"] === true) required.add(name);
  }
  return { kind: "object", properties: props, required: [...required].sort(cmpLex), additional_properties: false, meta: req.meta };
};

const buildOpLock = (input: {
  readonly root: JcsObject;
  readonly path: string;
  readonly method: (typeof HTTP_METHODS)[number];
  readonly opId: string;
  readonly item: JcsObject;
  readonly opRaw: JcsObject;
}): OpenApiOpLock => {
  const { root, path, method, opId, item, opRaw } = input;
  const resMap = isJcsObject(opRaw["responses"]) ? opRaw["responses"] : {};
  const okRes = resMap["200"] ?? resMap["201"] ?? resMap["202"] ?? resMap["default"];
  const params = [
    ...(isArrayOf(item["parameters"]) ? item["parameters"] : []),
    ...(isArrayOf(opRaw["parameters"]) ? opRaw["parameters"] : []),
  ];
  return {
    op_id: opId,
    method,
    path,
    req: mergeParams(root, pickJsonSchema(root, opRaw["requestBody"]), params),
    res: pickJsonSchema(root, okRes),
  };
};

const collectOpsForPath = (
  root: JcsObject,
  path: string,
  item: JcsObject,
  found: ReadonlyMap<string, OpenApiOpLock>,
): readonly (readonly [string, OpenApiOpLock])[] => {
  const entries: (readonly [string, OpenApiOpLock])[] = [];
  for (const method of HTTP_METHODS) {
    const opRaw = item[method.toLowerCase()];
    if (!isJcsObject(opRaw) || typeof opRaw["operationId"] !== "string") continue;
    const opId = opRaw["operationId"];
    if (found.has(opId) || entries.some(([id]) => id === opId))
      failCore(DiagCode.E_VERIFY_RESOURCE, `duplicate OpenAPI operationId ${opId}`, "caller");
    entries.push([opId, buildOpLock({ root, path, method, opId, item, opRaw })]);
  }
  return entries;
};

export function parseOpenApiJsonCore(rawJson: string, selectedOps: readonly string[], specSha256: string): readonly OpenApiOpLock[] {
  assertSha256Hex(specSha256, "caller");
  if (selectedOps.length === 0 || selectedOps.length > FROZEN_LIMITS.MAX_OPENAPI_OPS) {
    failCore(DiagCode.E_VERIFY_RESOURCE, `selectedOps count must be 1..${FROZEN_LIMITS.MAX_OPENAPI_OPS}`, "caller");
  }
  const root = parseJcs(rawJson);
  if (!isJcsObject(root) || !isJcsObject(root["paths"]))
    failCore(DiagCode.E_VERIFY_RESOURCE, "OpenAPI document missing paths object", "caller");
  const found = new Map<string, OpenApiOpLock>();
  for (const [path, item] of objectEntries(root["paths"])) {
    if (!isJcsObject(item)) continue;
    for (const [opId, op] of collectOpsForPath(root, path, item, found)) found.set(opId, op);
  }
  return [...new Set(selectedOps)].sort(cmpLex).map((opId) => {
    const op = found.get(opId);
    if (op === undefined) failCore(DiagCode.E_VERIFY_RESOURCE, `OpenAPI operationId ${opId} not found`, "caller");
    return op;
  });
}

const SCHEMA_DSL_MAP: Readonly<Record<OpenApiOpLock["req"]["kind"], (node: OpenApiOpLock["req"]) => string>> = {
  primitive: (n) => (n.kind === "primitive" ? `s.${n.primitive}()` : ""),
  enum: (n) => (n.kind === "enum" ? `s.enum(${JSON.stringify(n.values)})` : ""),
  literal: (n) => (n.kind === "literal" ? `s.literal(${JSON.stringify(n.value)})` : ""),
  array: (n) => (n.kind === "array" ? `s.array(${renderSchemaDsl(n.items)})` : ""),
  optional: (n) => (n.kind === "optional" ? `s.optional(${renderSchemaDsl(n.inner)})` : ""),
  nullable: (n) => (n.kind === "nullable" ? `s.nullable(${renderSchemaDsl(n.inner)})` : ""),
  io_reply: (n) => (n.kind === "io_reply" ? `s.io_reply(${JSON.stringify(n.resource)}, ${JSON.stringify(n.op)})` : ""),
  opaque: (n) => (n.kind === "opaque" ? "s.opaque()" : ""),
  object: (n) => {
    if (n.kind !== "object") return "";
    const req = new Set(n.required);
    const fields = sortRecordEntries(n.properties).map(
      ([k, v]) => `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`,
    );
    return `s.object({ ${fields.join(", ")} })`;
  },
};

const renderSchemaDsl = (node: OpenApiOpLock["req"]): string => SCHEMA_DSL_MAP[node.kind](node);

function renderResourceModuleTsCore(resourceId: string, specSha256: string, ops: readonly OpenApiOpLock[]): string {
  assertResourceEntityIdCore(resourceId, "resource id");
  assertEntityId(resourceId, "resource id");
  const opLines = [...ops]
    .sort((a, b) => cmpLex(a.op_id, b.op_id))
    .map((op) => {
      const delivery = op.method === "GET" || op.method === "PUT" || op.method === "DELETE" ? "idempotent" : "at_most_once";
      return `    ${JSON.stringify(op.op_id)}: { method: ${JSON.stringify(op.method)}, path: ${JSON.stringify(op.path)}, delivery: ${JSON.stringify(delivery)}, req: ${renderSchemaDsl(op.req)}, res: ${renderSchemaDsl(op.res)} },`;
    });
  return `import { resource, s } from "@capcli/sdk";\n\nexport default resource(${JSON.stringify(resourceId)})\n  .http({ base_url_ref: ${JSON.stringify(`endpoint://${resourceId}`)}, auth: { type: "bearer", vault_ref: ${JSON.stringify(`vault://${resourceId}/api_key`)} }, rate_limit: { calls_per_min: 60, calls_per_month: 10000 } })\n  .openapi_lock({ spec_sha256: ${JSON.stringify(specSha256)}, ops: ${JSON.stringify(ops.map((o) => o.op_id).sort(cmpLex))} })\n  .operations({\n${opLines.join("\n")}\n  })\n  .build();\n`;
}

const MAX_OPENAPI_BYTES = 2_097_152;
const FETCH_TIMEOUT_MS = 10_000;

async function fetchOpenApiText(sourceUrl: string): Promise<string> {
  const res = await fetchWithHardenedRedirects({
    url: sourceUrl,
    method: "GET",
    headers: { accept: "application/json" },
    https_only: true,
    max_bytes: MAX_OPENAPI_BYTES,
    timeout_ms: FETCH_TIMEOUT_MS,
  });
  if (res.status < 200 || res.status >= 300)
    failCore(DiagCode.E_IO_UPSTREAM, `OpenAPI fetch ${sourceUrl} returned HTTP ${res.status}`, "engine");
  return res.body;
}

export function syncOpenApiResource(input: OpenApiSyncInput, rawOpenApiJson: string): OpenApiSyncResult {
  if (input.fetch_remote) assertOpenApiSsrfSafeCore(input.source);
  assertOpenApiServersSafeCore(rawOpenApiJson, { allowLocalServers: !input.fetch_remote });
  const specSha256 = sha256Hex(rawOpenApiJson);
  const ops = parseOpenApiJsonCore(rawOpenApiJson, input.ops, specSha256);
  return {
    resource_id: input.resource_id,
    spec_sha256: specSha256,
    ops,
    generated_ts: renderResourceModuleTsCore(input.resource_id, specSha256, ops),
  };
}

export async function fetchAndSyncOpenApiResource(input: OpenApiSyncInput): Promise<OpenApiSyncResult> {
  assertOpenApiSsrfSafeCore(input.source);
  const rawJson = await fetchOpenApiText(input.source);
  return syncOpenApiResource(input, rawJson);
}
