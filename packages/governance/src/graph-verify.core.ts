import {
  AWAITING_APPROVAL_STATUS,
  type Diagnostic,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  createDiagnostic,
  hasOwn,
} from "@capcli/protocol";

const diag = (code: "E_VERIFY_COMPILE" | "E_VERIFY_VIEW", msg: string): Diagnostic => createDiagnostic(code, msg, "cell");

const unwrapSchema = (node: SchemaNode): SchemaNode =>
  node.kind === "optional" || node.kind === "nullable" ? unwrapSchema(node.inner) : node;

const objectFields = (node: SchemaNode | null): Readonly<Record<string, SchemaNode>> => {
  if (node === null) return {};
  const u = unwrapSchema(node);
  return u.kind === "object" ? u.properties : {};
};

const schemaAtPath = (node: SchemaNode | null, path: string): SchemaNode | null => {
  let cur: SchemaNode | null = node;
  for (const seg of path.split(".")) {
    if (cur === null) return null;
    const fields = objectFields(cur);
    cur = fields[seg] ?? null;
  }
  return cur;
};

const isStringSchema = (node: SchemaNode): boolean => {
  const u = unwrapSchema(node);
  if (u.kind === "primitive") return u.primitive === "string";
  if (u.kind === "literal") return typeof u.value === "string";
  return u.kind === "enum" && u.values.every((v) => typeof v === "string");
};

const gateRank = (cell: RegistryCellEntry, name: string): number => {
  const spec = cell.messages[name];
  if (spec === undefined) return -1;
  const hasGateId = spec.schema.kind === "object" && hasOwn(spec.schema.properties, "gate_id");
  const fromGate = (cell.transitions[name] ?? spec.transitions ?? []).some(([from]) => from === AWAITING_APPROVAL_STATUS);
  if (name === "approve") return 4;
  if (hasGateId && fromGate) return 3;
  if (hasGateId) return 2;
  if (fromGate) return 1;
  return spec.require_right?.startsWith("approve:") ? 0 : -1;
};

const canParkAtGate = (cell: RegistryCellEntry): boolean => {
  const status = objectFields(cell.state_schema)["status"];
  if (status === undefined) return false;
  const u = unwrapSchema(status);
  return u.kind === "enum" && u.values.includes(AWAITING_APPROVAL_STATUS);
};

const approvalFieldOk = (fieldSchema: SchemaNode, kind: string): boolean => {
  if (kind !== "approve") return isStringSchema(fieldSchema);
  const u = unwrapSchema(fieldSchema);
  return (
    (u.kind === "enum" && u.values.includes("approve")) ||
    (u.kind === "literal" && u.value === "approve") ||
    (u.kind === "primitive" && u.primitive === "string")
  );
};

const checkApprovalSender = (cid: string, cell: RegistryCellEntry): readonly Diagnostic[] => {
  if (!canParkAtGate(cell)) return [];
  const hit = Object.keys(cell.messages)
    .map((name) => ({ name, rank: gateRank(cell, name) }))
    .filter((e) => e.rank >= 0)
    .sort((a, b) => b.rank - a.rank)[0];
  if (hit === undefined) return [];
  const spec = cell.messages[hit.name];
  if (spec === undefined) return [];
  const sender = `permit approve -> ${cid}.${hit.name}`;
  if (spec.schema.kind !== "object") return [diag("E_VERIFY_COMPILE", `${sender}: approval payload schema must be an object schema`)];
  const partitionBy = cell.concurrency.mode === "partitioned" ? cell.concurrency.partition_by : null;
  const constructible = new Map<string, string>([
    ["gate_id", "string"],
    ["decision", "approve"],
    ...(partitionBy !== null ? [[partitionBy, "string"] as const] : []),
  ]);
  const diags: Diagnostic[] = [];
  for (const field of spec.schema.required) {
    if (!constructible.has(field)) {
      diags.push(
        diag(
          "E_VERIFY_COMPILE",
          `${sender}: required field ${field} is not constructible by permit approve (constructible: ${[...constructible.keys()].join(",")}); add a default, make it optional, or remove it`,
        ),
      );
    }
  }
  for (const [field, kind] of constructible) {
    const fieldSchema = spec.schema.properties[field];
    if (fieldSchema !== undefined && !approvalFieldOk(fieldSchema, kind)) {
      diags.push(diag("E_VERIFY_COMPILE", `${sender}: field ${field} schema does not accept the permit-approve value`));
    }
  }
  return diags;
};

const checkWebhookSenders = (registry: RegistryJson): readonly Diagnostic[] =>
  Object.entries(registry.resources).flatMap(([rid, res]) => {
    const hook = res.webhook;
    if (hook === undefined || hook.payloadMap === undefined) return [];
    const [cellId, msgName] = [hook.target.split(".")[0] ?? "", hook.target.split(".").slice(1).join(".")];
    const spec = registry.cells[cellId]?.messages[msgName];
    if (spec === undefined) return [diag("E_VERIFY_COMPILE", `webhook ${rid} -> ${hook.target}: unknown target message`)];
    if (spec.schema.kind !== "object") return [];
    const mapped = new Set(Object.keys(hook.payloadMap));
    const sender = `webhook ${rid} -> ${hook.target}`;
    return [
      ...spec.schema.required
        .filter((f) => !mapped.has(f))
        .map((f) => diag("E_VERIFY_COMPILE", `${sender}: required field ${f} is not in payloadMap`)),
      ...[...mapped]
        .filter((f) => !hasOwn(spec.schema.kind === "object" ? spec.schema.properties : {}, f))
        .map((f) => diag("E_VERIFY_COMPILE", `${sender}: payloadMap field ${f} is not in target schema`)),
    ];
  });

export const checkInternalSendersCore = (registry: RegistryJson): readonly Diagnostic[] => [
  ...Object.entries(registry.cells).flatMap(([cid, cell]) => checkApprovalSender(cid, cell)),
  ...checkWebhookSenders(registry),
];

const viewParamNames = (registry: RegistryJson, viewId: string): readonly string[] => {
  const view = registry.views[viewId];
  if (view === undefined) return [];
  return view.params !== undefined ? view.params.map((p) => p.name) : view.optional_params;
};

const checkPrefetchBinding = (
  registry: RegistryJson,
  cid: string,
  cell: RegistryCellEntry,
  label: string,
  slot: string,
  spec: {
    readonly view_id: string;
    readonly params?: Readonly<Record<string, { readonly source: string; readonly path?: string }>> | undefined;
  },
  payloadSchema: SchemaNode | null,
): readonly Diagnostic[] => {
  const view = registry.views[spec.view_id];
  if (view === undefined) return [];
  const declared = viewParamNames(registry, spec.view_id);
  const bound = Object.keys(spec.params ?? {});
  const where = `${label} prefetch.${slot} -> view ${spec.view_id}`;
  const diags: Diagnostic[] = [
    ...bound
      .filter((k) => !declared.includes(k))
      .map((k) => diag("E_VERIFY_VIEW", `${where}: param ${k} is not a view param (declared: ${declared.join(",") || "none"})`)),
    ...declared
      .filter((k) => !bound.includes(k))
      .map((k) => diag("E_VERIFY_VIEW", `${where}: view param ${k} is unbound; unbound params must not silently widen the view`)),
  ];
  for (const [key, binding] of Object.entries(spec.params ?? {})) {
    if (binding.source === "const" || binding.path === undefined) continue;
    const root = binding.source === "payload" ? payloadSchema : cell.state_schema;
    if (root !== null && schemaAtPath(root, binding.path) === null) {
      diags.push(
        diag("E_VERIFY_VIEW", `${where}: param ${key} path ${binding.source}.${binding.path} not in ${binding.source} schema of ${cid}`),
      );
    }
  }
  return diags;
};

export const checkPrefetchParamsCore = (registry: RegistryJson): readonly Diagnostic[] =>
  Object.entries(registry.cells).flatMap(([cid, cell]) => [
    ...Object.entries(cell.prefetch ?? {}).flatMap(([slot, spec]) => checkPrefetchBinding(registry, cid, cell, cid, slot, spec, null)),
    ...Object.entries(cell.messages).flatMap(([msg, spec]) =>
      Object.entries(spec.prefetch ?? {}).flatMap(([slot, binding]) =>
        checkPrefetchBinding(registry, cid, cell, `${cid}.${msg}`, slot, binding, spec.schema),
      ),
    ),
  ]);

const rightCovered = (declared: readonly string[], right: string): boolean =>
  declared.some((d) => d === "*" || d === right || ((d.endsWith(".*") || d.endsWith(":*")) && right.startsWith(d.slice(0, -1))));

export const checkRightsVsSendsCore = (
  registry: RegistryJson,
  inferredRights: Readonly<Record<string, readonly string[]>>,
): readonly Diagnostic[] =>
  Object.entries(inferredRights).flatMap(([cid, inferred]) => {
    const cell = registry.cells[cid];
    if (cell === undefined) return [];
    const declared = cell.required_rights;
    const literal = inferred.filter((r) => !r.endsWith(":*"));
    const dynamicPrefixes = inferred.filter((r) => r.endsWith(":*")).map((r) => r.slice(0, -1));
    return [
      ...literal
        .filter((r) => !rightCovered(declared, r))
        .map((r) => diag("E_VERIFY_COMPILE", `cell ${cid} handler uses right ${r} without declaring it in .rights([...])`)),
      ...declared
        .filter((d) => !literal.some((r) => rightCovered([d], r)) && !dynamicPrefixes.some((p) => d.startsWith(p)))
        .map((d) => diag("E_VERIFY_COMPILE", `cell ${cid} declares unused right ${d}; remove it from .rights([...])`)),
    ];
  });
