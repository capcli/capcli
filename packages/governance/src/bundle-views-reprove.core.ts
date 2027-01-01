import {
  DiagCode,
  type SchemaNode,
  type StagedBundleArtifact,
  type ViewSpec,
  createCapcliError,
  decodeUtf8,
  fromEntries,
  objectEntries,
  utf8Bytes,
} from "@capcli/protocol";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";

interface ReprovedBundleViews {
  readonly changed: boolean;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
}

const reproveOneView = (
  viewId: string,
  entry: ViewSpec,
  sqlBytes: Uint8Array,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
  cells: StagedBundleArtifact["registry"]["cells"],
): { readonly canonicalBytes: Uint8Array; readonly changed: boolean } => {
  const { entry: proven, cell_type_refs } = proveViewEntryWithRefsCore(viewId, decodeUtf8(sqlBytes), stateSchemas, entry);
  for (const ref of cell_type_refs) {
    const target = cells[ref];
    if (target !== undefined && target.visibility === "private" && target.module !== entry.module)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_SCOPE,
        remedy: `view ${viewId} references private module cell_type ${ref}`,
        culprit: "cell",
      });
  }
  if (entry.module !== undefined && !proven.canonical_sql.includes(":scope_key"))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_SCOPE,
      remedy: `module view ${viewId} must bind :scope_key`,
      culprit: "cell",
    });
  const canonicalBytes = utf8Bytes(proven.canonical_sql);
  const changed = canonicalBytes.byteLength !== sqlBytes.byteLength || canonicalBytes.some((b, i) => b !== sqlBytes[i]);
  return { canonicalBytes, changed };
};

export function reproveBundleViewsCore(bundle: StagedBundleArtifact): ReprovedBundleViews {
  const stateSchemas = fromEntries(
    objectEntries(bundle.registry.cells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
  const files: Record<string, Uint8Array> = { ...bundle.cell_js_files };
  let changed = false;
  for (const [viewId, entry] of objectEntries(bundle.registry.views)) {
    const sqlBytes = files[`views/${viewId}.sql`];
    if (sqlBytes === undefined)
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId} sql missing from bundle`, culprit: "cell" });
    const reproved = reproveOneView(viewId, entry, sqlBytes, stateSchemas, bundle.registry.cells);
    if (reproved.changed) changed = true;
    files[`views/${viewId}.sql`] = reproved.canonicalBytes;
  }
  for (const path of Object.keys(files)) {
    if (path.startsWith("views/") && path.endsWith(".sql") && !Object.hasOwn(bundle.registry.views, path.slice(6, -4))) {
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `unregistered view sql in bundle: ${path}`, culprit: "cell" });
    }
  }
  return { changed, cellJsFiles: files };
}
