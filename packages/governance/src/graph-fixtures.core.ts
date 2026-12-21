import {
  type Diagnostic,
  type JcsObject,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  createDiagnostic,
  hasOwn,
  validateSchemaNode,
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
    cur = objectFields(cur)[seg] ?? null;
  }
  return cur;
};

const colValueOk = (type: string, value: JcsObject[string]): boolean => {
  if (value === null || type === "json") return true;
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "int") return typeof value === "number" && Number.isSafeInteger(value);
  return typeof value === "number" && Number.isFinite(value);
};

const checkFixturePrefetched = (
  registry: RegistryJson,
  cid: string,
  cell: RegistryCellEntry,
  fixture: RegistryCellEntry["fixtures"][number],
): readonly Diagnostic[] => {
  const slots = {
    ...(cell.prefetch ?? {}),
    ...(cell.messages[fixture.message]?.prefetch ?? {}),
  };
  return Object.entries(fixture.prefetched ?? {}).flatMap(([slot, data]) => {
    const binding = slots[slot];
    if (binding === undefined) {
      return [diag("E_VERIFY_VIEW", `fixture ${cid}.${fixture.name} prefetched.${slot} is not a declared prefetch slot`)];
    }
    const view = registry.views[binding.view_id];
    if (view === undefined) return [];
    const colNames = view.columns.map((c) => c.name);
    return data.items.flatMap((row, i) => {
      const keys = Object.keys(row);
      const where = `fixture ${cid}.${fixture.name} prefetched.${slot}[${i}] (view ${binding.view_id})`;
      return [
        ...keys
          .filter((k) => !colNames.includes(k))
          .map((k) => diag("E_VERIFY_VIEW", `${where}: row key ${k} is not a view column (${colNames.join(",")})`)),
        ...colNames.filter((k) => !keys.includes(k)).map((k) => diag("E_VERIFY_VIEW", `${where}: row is missing view column ${k}`)),
        ...view.columns
          .filter((c) => keys.includes(c.name) && !colValueOk(c.type, row[c.name] ?? null))
          .map((c) => diag("E_VERIFY_VIEW", `${where}: column ${c.name} must be ${c.type}`)),
      ];
    });
  });
};

const checkFixture = (
  registry: RegistryJson,
  cid: string,
  cell: RegistryCellEntry,
  fixture: RegistryCellEntry["fixtures"][number],
): readonly Diagnostic[] => {
  const diags = [...checkFixturePrefetched(registry, cid, cell, fixture)];
  const ver = fixture.schema_ver ?? cell.schema_ver;
  if (ver > cell.schema_ver) {
    diags.push(diag("E_VERIFY_COMPILE", `fixture ${cid}.${fixture.name} schemaVer ${ver} exceeds cell schema_ver ${cell.schema_ver}`));
    return diags;
  }
  if (ver < cell.schema_ver) return diags;
  const resolveIoRes = (rid: string, op: string) => registry.resources[rid]?.operations[op]?.res;
  const msgSchema = cell.messages[fixture.message]?.schema ?? cell.subscribes[fixture.message]?.schema;
  if (msgSchema !== undefined) {
    for (const err of validateSchemaNode(msgSchema, fixture.payload, resolveIoRes)) {
      diags.push(diag("E_VERIFY_COMPILE", `fixture ${cid}.${fixture.name} payload ${err}`));
    }
  }
  if (cell.state_schema !== null && fixture.state !== null) {
    for (const err of validateSchemaNode(cell.state_schema, fixture.state, resolveIoRes)) {
      diags.push(diag("E_VERIFY_COMPILE", `fixture ${cid}.${fixture.name} state ${err}`));
    }
  }
  return diags;
};

export const checkFixturesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  Object.entries(registry.cells).flatMap(([cid, cell]) => cell.fixtures.flatMap((f) => checkFixture(registry, cid, cell, f)));

export const checkPartitionAndIndexesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  Object.entries(registry.cells).flatMap(([cid, cell]) => {
    const diags: Diagnostic[] = [];
    if (cell.concurrency.mode === "partitioned") {
      const key = cell.concurrency.partition_by;
      const inState = hasOwn(objectFields(cell.state_schema), key);
      const inPayload = Object.values(cell.messages).some((m) => hasOwn(objectFields(m.schema), key));
      if (!inState && !inPayload) {
        diags.push(diag("E_VERIFY_COMPILE", `cell ${cid} partitioned("${key}") matches no state or message payload field`));
      }
    }
    for (const index of cell.indexes) {
      for (const path of typeof index === "string" ? [index] : index) {
        if (cell.state_schema !== null && schemaAtPath(cell.state_schema, path) === null) {
          diags.push(diag("E_VERIFY_COMPILE", `cell ${cid} index path ${path} not in state schema`));
        }
      }
    }
    return diags;
  });
