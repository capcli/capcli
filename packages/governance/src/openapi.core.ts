import {
  FROZEN_LIMITS,
  type HttpMethod,
  type JcsObject,
  type JcsValue,
  type OpenApiOpLock,
  type ResourceSpec,
  type SchemaNode,
  type VaultRef,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { cmpStr } from "./contracts.core";

const SAFE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const EMPTY_OBJ: SchemaNode = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} };
function fail(msg: string): never {
  throw createCapcliError("E_VERIFY_RESOURCE", msg, "caller");
}
function ssrfFail(msg: string): never {
  throw createCapcliError("E_IO_SSRF", msg, "caller");
}

const isBlockedIpv4 = (a: number, b: number, c: number, d: number): boolean =>
  [a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
  a === 0 ||
  a === 10 ||
  a === 127 ||
  a >= 224 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
  (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
  (a === 203 && b === 0 && c === 113);

export function isBlockedIpCore(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4 !== null) return isBlockedIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:0" || ip === "0:0:0:0:0:0:0:1") return true;
  if (/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(ip)) return isBlockedIpCore(ip.slice(7));
  const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (v4Hex !== null) {
    const hi = Number.parseInt(v4Hex[1] ?? "0", 16);
    const lo = Number.parseInt(v4Hex[2] ?? "0", 16);
    return isBlockedIpv4(hi >> 8, hi & 255, lo >> 8, lo & 255);
  }
  const v4Compat = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (v4Compat !== null) {
    const hi = Number.parseInt(v4Compat[1] ?? "0", 16);
    const lo = Number.parseInt(v4Compat[2] ?? "0", 16);
    return isBlockedIpv4(hi >> 8, hi & 255, lo >> 8, lo & 255);
  }
  return /^f[cd][0-9a-f]{0,2}:/.test(ip) || /^fe[89ab][0-9a-f]{0,2}:/.test(ip) || /^ff[0-9a-f]{0,2}:/.test(ip);
}

export function assertOpenApiSsrfSafeCore(sourceUrl: string): void {
  if (sourceUrl.length === 0 || /[\s\\\0\r\n]/.test(sourceUrl)) ssrfFail("invalid OpenAPI URL characters");
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    ssrfFail(`invalid OpenAPI URL ${sourceUrl}`);
  }
  if (url.protocol !== "https:") ssrfFail(`OpenAPI URL must use https: ${sourceUrl}`);
  if (url.username.length > 0 || url.password.length > 0) ssrfFail("OpenAPI URL credentials forbidden");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host.length === 0 || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    ssrfFail(`blocked OpenAPI host ${host}`);
  }
  if (isBlockedIpCore(host)) ssrfFail(`blocked private/metadata OpenAPI IP ${host}`);
}

export function assertOpenApiServersSafeCore(rawJson: string): void {
  const doc = parseJcs(rawJson);
  if (!isJcsObject(doc)) fail("OpenAPI document must be JSON object");
  const servers = doc["servers"];
  if (servers === undefined) return;
  if (!Array.isArray(servers)) fail("OpenAPI servers must be array");
  for (const srv of servers) {
    if (!isJcsObject(srv) || typeof srv["url"] !== "string") fail("OpenAPI server entry missing url");
    const rawUrl = srv["url"];
    const vars = isJcsObject(srv["variables"]) ? srv["variables"] : {};
    const renderWith = (overrides: Readonly<Record<string, string>>): string =>
      rawUrl.replace(/\{([^}]+)\}/g, (_m, k: string) => {
        const chosen = overrides[k];
        if (chosen !== undefined) return chosen;
        const spec = vars[k];
        if (!isJcsObject(spec) || typeof spec["default"] !== "string") fail(`OpenAPI server variable {${k}} missing default`);
        return spec["default"];
      });
    assertOpenApiSsrfSafeCore(renderWith({}));
    for (const [k, spec] of Object.entries(vars)) {
      if (isJcsObject(spec) && Array.isArray(spec["enum"])) {
        for (const candidate of spec["enum"]) if (typeof candidate === "string") assertOpenApiSsrfSafeCore(renderWith({ [k]: candidate }));
      }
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
    if (!isJcsObject(cur) || !(seg in cur)) fail(`unresolved OpenAPI $ref ${ref}`);
    const next: JcsValue | undefined = cur[seg];
    if (next === undefined) fail(`unresolved OpenAPI $ref ${ref}`);
    cur = next;
  }
  return resolveRef(root, cur, new Set([...seen, ref]));
};

const toSchemaNode = (root: JcsObject, raw: JcsValue, seen: ReadonlySet<string> = new Set()): SchemaNode => {
  const { obj, seen: refSeen } = resolveRef(root, raw, seen);
  const wrapNullable = (node: SchemaNode): SchemaNode => (obj["nullable"] === true ? { kind: "nullable", inner: node, meta: {} } : node);
  if (Array.isArray(obj["enum"])) {
    const values = obj["enum"].filter(
      (v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
    );
    if (values.length === 0) fail("OpenAPI enum has no primitive values");
    const [first, ...rest] = values;
    if (first === undefined) fail("OpenAPI enum has no primitive values");
    return wrapNullable({ kind: "enum", values: [first, ...rest], meta: {} });
  }
  const t = obj["type"];
  if (t === "string" || t === "boolean" || t === "number") return wrapNullable({ kind: "primitive", primitive: t, meta: {} });
  if (t === "integer") return wrapNullable({ kind: "primitive", primitive: "int", meta: {} });
  if (t === "array") {
    if (obj["items"] === undefined) fail("OpenAPI array schema missing items");
    return wrapNullable({ kind: "array", items: toSchemaNode(root, obj["items"], refSeen), meta: {} });
  }
  if (t === "object" || isJcsObject(obj["properties"])) {
    const propsRaw = isJcsObject(obj["properties"]) ? obj["properties"] : {};
    const required = Array.isArray(obj["required"]) ? obj["required"].filter((r): r is string => typeof r === "string") : [];
    const properties = Object.fromEntries(
      Object.entries(propsRaw)
        .sort(([a], [b]) => cmpStr(a, b))
        .map(([k, v]) => [k, toSchemaNode(root, v, refSeen)]),
    );
    return wrapNullable({ kind: "object", properties, required, additionalProperties: false, meta: {} });
  }
  return EMPTY_OBJ;
};

const pickJsonSchema = (root: JcsObject, container: JcsValue | undefined): SchemaNode => {
  if (!isJcsObject(container)) return EMPTY_OBJ;
  const content = resolveRef(root, container, new Set()).obj["content"];
  const appJson = isJcsObject(content) ? content["application/json"] : undefined;
  return isJcsObject(appJson) && appJson["schema"] !== undefined ? toSchemaNode(root, appJson["schema"]) : EMPTY_OBJ;
};

const mergeParams = (root: JcsObject, req: SchemaNode, rawParams: JcsValue | undefined): SchemaNode => {
  if (!Array.isArray(rawParams) || req.kind !== "object") return req;
  const props: Record<string, SchemaNode> = { ...req.properties };
  const required = new Set(req.required);
  for (const item of rawParams) {
    const p = resolveRef(root, item, new Set()).obj;
    const loc = p["in"];
    const name = p["name"];
    if ((loc !== "path" && loc !== "query") || typeof name !== "string" || name.length === 0) continue;
    if (p["schema"] !== undefined && !(name in props)) props[name] = toSchemaNode(root, p["schema"]);
    if (loc === "path" || p["required"] === true) required.add(name);
  }
  return { kind: "object", properties: props, required: [...required].sort(cmpStr), additionalProperties: false, meta: req.meta };
};

export function parseOpenApiJsonCore(rawJson: string, selectedOps: readonly string[], specSha256: string): readonly OpenApiOpLock[] {
  if (!SHA256_RE.test(specSha256)) fail("invalid OpenAPI specSha256");
  if (selectedOps.length === 0 || selectedOps.length > FROZEN_LIMITS.MAX_OPENAPI_OPS) {
    fail(`selectedOps count must be 1..${FROZEN_LIMITS.MAX_OPENAPI_OPS}`);
  }
  const root = parseJcs(rawJson);
  if (!isJcsObject(root) || !isJcsObject(root["paths"])) fail("OpenAPI document missing paths object");
  const found = new Map<string, OpenApiOpLock>();
  for (const [path, item] of Object.entries(root["paths"])) {
    if (!isJcsObject(item)) continue;
    for (const method of HTTP_METHODS) {
      const opRaw = item[method.toLowerCase()];
      if (!isJcsObject(opRaw) || typeof opRaw["operationId"] !== "string") continue;
      const opId = opRaw["operationId"];
      if (found.has(opId)) fail(`duplicate OpenAPI operationId ${opId}`);
      const resMap = isJcsObject(opRaw["responses"]) ? opRaw["responses"] : {};
      const okRes = resMap["200"] ?? resMap["201"] ?? resMap["202"] ?? resMap["default"];
      const params = [
        ...(Array.isArray(item["parameters"]) ? item["parameters"] : []),
        ...(Array.isArray(opRaw["parameters"]) ? opRaw["parameters"] : []),
      ];
      found.set(opId, {
        op_id: opId,
        method,
        path,
        req: mergeParams(root, pickJsonSchema(root, opRaw["requestBody"]), params),
        res: pickJsonSchema(root, okRes),
      });
    }
  }
  return [...new Set(selectedOps)].sort(cmpStr).map((opId) => {
    const op = found.get(opId);
    if (op === undefined) fail(`OpenAPI operationId ${opId} not found`);
    return op;
  });
}

const renderSchemaDsl = (node: SchemaNode): string => {
  switch (node.kind) {
    case "primitive":
      return `s.${node.primitive}()`;
    case "enum":
      return `s.enum(${JSON.stringify(node.values)})`;
    case "literal":
      return `s.literal(${JSON.stringify(node.value)})`;
    case "array":
      return `s.array(${renderSchemaDsl(node.items)})`;
    case "optional":
      return `s.optional(${renderSchemaDsl(node.inner)})`;
    case "nullable":
      return `s.nullable(${renderSchemaDsl(node.inner)})`;
    case "io_reply":
      return `s.ioReply(${JSON.stringify(node.resource)}, ${JSON.stringify(node.op)})`;
    case "object": {
      const req = new Set(node.required);
      const fields = Object.entries(node.properties)
        .sort(([a], [b]) => cmpStr(a, b))
        .map(
          ([k, v]) =>
            `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`,
        );
      return `s.object({ ${fields.join(", ")} })`;
    }
  }
};

export function renderResourceModuleTsCore(resourceId: string, specSha256: string, ops: readonly OpenApiOpLock[]): string {
  if (!SAFE_ID_RE.test(resourceId)) fail(`invalid resource id ${resourceId}`);
  const opLines = [...ops]
    .sort((a, b) => cmpStr(a.op_id, b.op_id))
    .map((op) => {
      const delivery = op.method === "GET" || op.method === "PUT" || op.method === "DELETE" ? "idempotent" : "at_most_once";
      return `    ${JSON.stringify(op.op_id)}: { method: ${JSON.stringify(op.method)}, path: ${JSON.stringify(op.path)}, delivery: ${JSON.stringify(delivery)}, req: ${renderSchemaDsl(op.req)}, res: ${renderSchemaDsl(op.res)} },`;
    });
  return `import { resource, s } from "@capcli/sdk";\n\nexport default resource(${JSON.stringify(resourceId)})\n  .http({ baseUrlRef: ${JSON.stringify(`endpoint://${resourceId}`)}, auth: { type: "bearer", vaultRef: ${JSON.stringify(`vault://${resourceId}/api_key`)} }, rateLimit: { callsPerMin: 60, callsPerMonth: 10000 } })\n  .openapiLock({ specSha256: ${JSON.stringify(specSha256)}, ops: ${JSON.stringify(ops.map((o) => o.op_id).sort(cmpStr))} })\n  .operations({\n${opLines.join("\n")}\n  })\n  .build();\n`;
}

const checkVaultRef = (ref: VaultRef, declared: ReadonlySet<string>, label: string): void => {
  if (!ref.startsWith("vault://") || ref.length <= 8) fail(`invalid vault ref ${ref} for ${label}`);
  if (!declared.has(ref)) fail(`undeclared vault ref ${ref} for ${label}`);
};

export function validateResourceSpecCore(resource: ResourceSpec): void {
  if (!SAFE_ID_RE.test(resource.id)) fail(`invalid resource id ${resource.id}`);
  if (
    !resource.http.baseUrlRef.startsWith("endpoint://") ||
    resource.http.baseUrlRef.length <= 11 ||
    /[\s\0\r\n]/.test(resource.http.baseUrlRef)
  )
    fail(`invalid baseUrlRef ${resource.http.baseUrlRef}`);
  const declared = new Set<string>(resource.vault_refs);
  for (const ref of resource.vault_refs) if (!ref.startsWith("vault://") || ref.length <= 8) fail(`invalid vault_ref ${ref}`);
  checkVaultRef(resource.http.auth.vaultRef, declared, "http.auth");
  const { callsPerMin, callsPerMonth } = resource.http.rateLimit;
  if (!Number.isInteger(callsPerMin) || callsPerMin <= 0 || !Number.isInteger(callsPerMonth) || callsPerMonth <= 0)
    fail(`invalid rateLimit on ${resource.id}`);
  const opIds = Object.keys(resource.operations);
  if (opIds.length === 0 || opIds.length > FROZEN_LIMITS.MAX_OPENAPI_OPS)
    fail(`resource ${resource.id} ops count must be 1..${FROZEN_LIMITS.MAX_OPENAPI_OPS}`);
  for (const [opId, op] of Object.entries(resource.operations)) {
    if (!SAFE_ID_RE.test(opId)) fail(`invalid op id ${resource.id}.${opId}`);
    if (
      !op.path.startsWith("/") ||
      op.path.startsWith("//") ||
      op.path.includes("://") ||
      op.path.includes("..") ||
      /[\s\\\0\r\n]/.test(op.path)
    )
      fail(`unsafe op path ${op.path} on ${resource.id}.${opId}`);
    if (
      op.delivery === "idempotent" &&
      (op.method === "POST" || op.method === "PATCH") &&
      (!op.idempotencyHeader || op.idempotencyHeader.length === 0)
    )
      fail(`idempotent ${op.method} ${resource.id}.${opId} requires idempotencyHeader`);
  }
  if (resource.openapi_lock !== undefined) {
    if (!SHA256_RE.test(resource.openapi_lock.specSha256)) fail(`invalid openapi_lock sha on ${resource.id}`);
    for (const opId of resource.openapi_lock.ops) if (!(opId in resource.operations)) fail(`openapi_lock references unknown op ${opId}`);
  }
  if (resource.webhook !== undefined) {
    const hook = resource.webhook;
    if (hook.signatureHeader.length === 0 || /[\r\n\0]/.test(hook.signatureHeader))
      fail(`invalid webhook signatureHeader on ${resource.id}`);
    if (!Number.isFinite(hook.toleranceSeconds) || hook.toleranceSeconds <= 0) fail(`invalid webhook toleranceSeconds on ${resource.id}`);
    if (parseSignalTarget(hook.target).kind !== "cell") fail(`webhook target must be a cell message on ${resource.id}`);
    const refs = Array.isArray(hook.vaultRef) ? hook.vaultRef : [hook.vaultRef];
    if (refs.length === 0) fail(`webhook missing vaultRef on ${resource.id}`);
    for (const ref of refs) checkVaultRef(ref, declared, "webhook");
    if (hook.scopeKey !== undefined && (hook.scopeKey.length === 0 || hook.scopeKey === "*"))
      fail(`invalid webhook scopeKey on ${resource.id}`);
    if (hook.scopeKey === undefined && (hook.scopeKeyFrom === undefined || hook.scopeKeyFrom.length === 0))
      fail(`webhook missing scopeKey/scopeKeyFrom on ${resource.id}`);
  }
}
