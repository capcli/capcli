import { type RegistryViewEntry, type SchemaNode, UnimplementedError } from "@capcli/contracts";

export function parseAndProveViewSqlCore(
  _viewId: string,
  _sqlText: string,
  _stateSchemas: Readonly<Record<string, SchemaNode>>,
): RegistryViewEntry {
  throw new UnimplementedError("governance.proveViewSql");
}
