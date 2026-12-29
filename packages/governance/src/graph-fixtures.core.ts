import {
  DiagCode,
  type Diagnostic,
  type JcsObject,
  type RegistryCellEntry,
  type RegistryJson,
  hasOwn,
  objectEntries,
  objectFields,
  objectValues,
  schemaAtPath,
  validateSchemaNode,
} from "@capcli/protocol";
import { graphDiagCore } from "./graph-refs.core.js";

const colValueOk = (type: string, value: JcsObject[string]): boolean => {
  if (value === null || type === "json") return true;
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "int") return typeof value === "number" && Number.isSafeInteger(value);
  return typeof value === "number" && Number.isFinite(value);
};

interface FixtureCtx {
  readonly registry: RegistryJson;
  readonly cid: string;
  readonly cell: RegistryCellEntry;
  readonly fixture: RegistryCellEntry["fixtures"][number];
}

const checkFixturePrefetched = ({ registry, cid, cell, fixture }: FixtureCtx): readonly Diagnostic[] => {
  const slots = {
    ...(cell.prefetch ?? {}),
    ...(cell.messages[fixture.message]?.prefetch ?? {}),
  };
  return objectEntries(fixture.prefetched ?? {}).flatMap(([slot, data]) => {
    const binding = slots[slot];
    if (binding === undefined) {
      return [graphDiagCore(DiagCode.E_VERIFY_VIEW, `fixture ${cid}.${fixture.name} prefetched.${slot} is not a declared prefetch slot`)];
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
          .map((k) => graphDiagCore(DiagCode.E_VERIFY_VIEW, `${where}: row key ${k} is not a view column (${colNames.join(",")})`)),
        ...colNames
          .filter((k) => !keys.includes(k))
          .map((k) => graphDiagCore(DiagCode.E_VERIFY_VIEW, `${where}: row is missing view column ${k}`)),
        ...view.columns
          .filter((c) => keys.includes(c.name) && !colValueOk(c.type, row[c.name] ?? null))
          .map((c) => graphDiagCore(DiagCode.E_VERIFY_VIEW, `${where}: column ${c.name} must be ${c.type}`)),
      ];
    });
  });
};

const fixtureSchemaDiags = (
  cid: string,
  fixtureName: string,
  label: string,
  schema: Parameters<typeof validateSchemaNode>[0],
  value: Parameters<typeof validateSchemaNode>[1],
): readonly Diagnostic[] =>
  validateSchemaNode(schema, value).map((err) => graphDiagCore(DiagCode.E_VERIFY_COMPILE, `fixture ${cid}.${fixtureName} ${label} ${err}`));

const checkFixture = (ctx: FixtureCtx): readonly Diagnostic[] => {
  const { cid, cell, fixture } = ctx;
  const diags = [...checkFixturePrefetched(ctx)];
  const ver = fixture.schema_ver ?? cell.schema_ver;
  if (ver > cell.schema_ver) {
    diags.push(
      graphDiagCore(
        DiagCode.E_VERIFY_COMPILE,
        `fixture ${cid}.${fixture.name} schemaVer ${ver} exceeds cell schema_ver ${cell.schema_ver}`,
      ),
    );
    return diags;
  }
  if (ver < cell.schema_ver) return diags;
  const msgSchema = cell.messages[fixture.message]?.schema ?? cell.subscribes[fixture.message]?.schema;
  if (msgSchema !== undefined) diags.push(...fixtureSchemaDiags(cid, fixture.name, "payload", msgSchema, fixture.payload));
  if (cell.state_schema !== null && fixture.state !== null)
    diags.push(...fixtureSchemaDiags(cid, fixture.name, "state", cell.state_schema, fixture.state));
  return diags;
};

export const checkFixturesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.cells).flatMap(([cid, cell]) =>
    cell.fixtures.flatMap((fixture) => checkFixture({ registry, cid, cell, fixture })),
  );

export const checkPartitionAndIndexesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.cells).flatMap(([cid, cell]) => {
    const diags: Diagnostic[] = [];
    if (cell.concurrency.mode === "partitioned") {
      const key = cell.concurrency.partition_by;
      const inState = hasOwn(objectFields(cell.state_schema), key);
      const inPayload = objectValues(cell.messages).some((m) => hasOwn(objectFields(m.schema), key));
      if (!inState && !inPayload) {
        diags.push(graphDiagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} partitioned("${key}") matches no state or message payload field`));
      }
    }
    for (const index of cell.indexes) {
      for (const path of typeof index === "string" ? [index] : index) {
        if (cell.state_schema !== null && schemaAtPath(cell.state_schema, path) === null) {
          diags.push(graphDiagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} index path ${path} not in state schema`));
        }
      }
    }
    return diags;
  });
