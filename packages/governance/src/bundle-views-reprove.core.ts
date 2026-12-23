import {
  DiagCode,
  type RegistryViewEntry,
  type StagedBundleArtifact,
  canonicalizeJcs,
  createCapcliError,
  decodeUtf8,
  fromEntries,
  objectEntries,
  ownPropValue,
  utf8Bytes,
} from "@capcli/protocol";
import { parseAndProveViewSqlDetailedCore } from "./sql-proof.core.js";

const comparableViewEntry = (entry: RegistryViewEntry): string =>
  canonicalizeJcs({
    key_col: entry.key_col,
    key_cell: entry.key_cell ?? null,
    priority_col: entry.priority_col ?? null,
    optional_params: entry.optional_params,
    params: entry.params ?? [],
    fence_cols: entry.fence_cols,
    columns: entry.columns.map((c) => ({ name: c.name, type: c.type, field_class: c.field_class })),
  });
export function reproveBundleViewsCore(bundle: StagedBundleArtifact): boolean {
  const stateSchemas = fromEntries(
    objectEntries(bundle.registry.cells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
  const files: Record<string, Uint8Array> = { ...bundle.cell_js_files };
  let changed = false;
  for (const [viewId, entry] of objectEntries(bundle.registry.views)) {
    const sqlBytes = files[`views/${viewId}.sql`];
    if (sqlBytes === undefined)
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId} sql missing from bundle`, culprit: "cell" });
    const sqlText = decodeUtf8(sqlBytes);
    const proven = parseAndProveViewSqlDetailedCore(viewId, sqlText, stateSchemas);
    if (comparableViewEntry(proven.entry) !== comparableViewEntry(entry)) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `registry view ${viewId} does not match re-proven view SQL`,
        culprit: "engine",
      });
    }
    const registryRootOnly = ownPropValue(entry, "root_only");
    if (typeof registryRootOnly === "boolean" && registryRootOnly !== proven.rootOnly) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `registry view ${viewId} root_only does not match re-proven view SQL`,
        culprit: "engine",
      });
    }
    const canonicalBytes = utf8Bytes(proven.canonicalSql);
    if (canonicalBytes.byteLength !== sqlBytes.byteLength || canonicalBytes.some((b, i) => b !== sqlBytes[i])) changed = true;
    files[`views/${viewId}.sql`] = canonicalBytes;
  }
  for (const path of Object.keys(files)) {
    if (path.startsWith("views/") && path.endsWith(".sql") && !Object.hasOwn(bundle.registry.views, path.slice(6, -4))) {
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `unregistered view sql in bundle: ${path}`, culprit: "cell" });
    }
  }
  Object.assign(bundle, { cell_js_files: files });
  return changed;
}
