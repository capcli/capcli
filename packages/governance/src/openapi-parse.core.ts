import {
  DiagCode,
  FROZEN_LIMITS,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type OpenApiOpLock,
  type SchemaNode,
  assertEntityId,
  assertSafeEgressUrl,
  assertSha256Hex,
  cmpLex,
  createCapcliError,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isLoopbackHost,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";

const EMPTY_OBJ: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const MAX_SERVER_COMBOS = 64;
const REQUIRED_ID_FIRST_CHAR_RE = /^[A-Za-z]/;

function fail(msg: string): never {
  throw createCapcliError({ code: DiagCode.E_VERIFY_RESOURCE, remedy: msg, culprit: "caller" });
}
function ssrfFail(msg: string): never {
  throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: msg, culprit: "caller" });
}

export const assertResourceEntityIdCore = (id: string, label: string): string => {
  assertEntityId(id, label);
  if (!REQUIRED_ID_FIRST_CHAR_RE.test(id.slice(0, 1))) fail(`${label} '${id}' must start with a letter`);
  return id;
};

export function assertOpenApiSsrfSafeCore(sourceUrl: string): void {
  try {
    assertSafeEgressUrl(sourceUrl, { httpsOnly: true });
  } catch (err) {
    ssrfFail(`blocked OpenAPI URL ${sourceUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const serverVarCandidates = (vars: JcsObject, name: string): readonly string[] => {
  const spec = vars[name];
  if (!isJcsObject(spec) || typeof spec["default"] !== "string") fail(`OpenAPI server variable {${name}} missing default`);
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
    if (expanded.length > MAX_SERVER_COMBOS) fail(`OpenAPI server variables exceed ${MAX_SERVER_COMBOS} bounded combinations`);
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
  if (!isJcsObject(doc)) fail("OpenAPI document must be JSON object");
  const servers = doc["servers"];
  if (servers === undefined) return;
  if (!isArrayOf(servers)) fail("OpenAPI servers must be array");
  for (const srv of servers) {
    if (!isJcsObject(srv) || typeof srv["url"] !== "string") fail("OpenAPI server entry missing url");
    const vars = isJcsObject(srv["variables"]) ? srv["variables"] : {};
    for (const combo of expandServerCombos(vars)) {
      const expanded = srv["url"].replace(/\{([^}]+)\}/g, (_m, k: string) => {
        const val = combo[k];
        if (val === undefined && !hasOwn(vars, k)) fail(`OpenAPI server URL references unknown variable {${k}}`);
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
  if (!isJcsObject(raw)) fail("OpenAPI schema must be object");
  const ref = raw["$ref"];
  if (ref === undefined) return { obj: raw, seen };
  if (typeof ref !== "string" || !ref.startsWith("#/")) fail(`external or invalid OpenAPI $ref ${String(ref)}`);
  if (seen.has(ref)) fail(`cyclic OpenAPI $ref ${ref}`);
  let cur: JcsValue = root;
  for (const seg of ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!isJcsObject(cur) || !hasOwn(cur, seg)) fail(`unresolved OpenAPI $ref ${ref}`);
    const next: JcsValue | undefined = cur[seg];
    if (next === undefined) fail(`unresolved OpenAPI $ref ${ref}`);
    cur = next;
  }
  return resolveRef(root, cur, new Set([...seen, ref]));
};

const toEnumNode = (rawEnum: readonly JcsValue[]): SchemaNode => {
  const values = rawEnum.filter(
    (v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );
  const [first, ...rest] = values;
  if (first === undefined) fail("OpenAPI enum has no primitive values");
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
    if (hasOwn(obj, combinator)) fail(`OpenAPI ${combinator} schemas are not supported; use concrete types`);
  }
};

const toTypedNode = (root: JcsObject, obj: JcsObject, refSeen: ReadonlySet<string>): SchemaNode => {
  const t = obj["type"];
  if (t === "string" || t === "boolean" || t === "number") return { kind: "primitive", primitive: t, meta: {} };
  if (t === "integer") return { kind: "primitive", primitive: "int", meta: {} };
  if (t === "array") {
    if (obj["items"] === undefined) fail("OpenAPI array schema missing items");
    return { kind: "array", items: toSchemaNode(root, obj["items"], refSeen), meta: {} };
  }
  if (t === "object" || isJcsObject(obj["properties"])) {
    if (t !== "object" && t !== undefined) fail(`unsupported OpenAPI schema type ${String(t)}`);
    return toObjectNode(root, obj, refSeen);
  }
  return fail("OpenAPI schema is untyped (no type/enum/properties); refusing to collapse to empty object");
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
    if (found.has(opId) || entries.some(([id]) => id === opId)) fail(`duplicate OpenAPI operationId ${opId}`);
    entries.push([opId, buildOpLock({ root, path, method, opId, item, opRaw })]);
  }
  return entries;
};

export function parseOpenApiJsonCore(rawJson: string, selectedOps: readonly string[], specSha256: string): readonly OpenApiOpLock[] {
  assertSha256Hex(specSha256, "caller");
  if (selectedOps.length === 0 || selectedOps.length > FROZEN_LIMITS.MAX_OPENAPI_OPS) {
    fail(`selectedOps count must be 1..${FROZEN_LIMITS.MAX_OPENAPI_OPS}`);
  }
  const root = parseJcs(rawJson);
  if (!isJcsObject(root) || !isJcsObject(root["paths"])) fail("OpenAPI document missing paths object");
  const found = new Map<string, OpenApiOpLock>();
  for (const [path, item] of objectEntries(root["paths"])) {
    if (!isJcsObject(item)) continue;
    for (const [opId, op] of collectOpsForPath(root, path, item, found)) found.set(opId, op);
  }
  return [...new Set(selectedOps)].sort(cmpLex).map((opId) => {
    const op = found.get(opId);
    if (op === undefined) fail(`OpenAPI operationId ${opId} not found`);
    return op;
  });
}
