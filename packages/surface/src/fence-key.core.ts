import {
  type JcsObject,
  type RegistryJson,
  type RegistryViewEntry,
  extractPartitionKeyFromPayload,
  getDotPath,
  parseSignalTarget,
  parseTargetPrefix,
} from "@capcli/protocol";
import { normalizeDotPath } from "@dyffr/contracts";

function resolvePayloadStringPath(payload: JcsObject, pathExpr: string): string | undefined {
  const clean = normalizeDotPath(pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr);
  const hit = getDotPath(payload, clean);
  if (!hit.found) return undefined;
  if (typeof hit.value === "string" && hit.value.length > 0) return hit.value;
  return typeof hit.value === "number" && Number.isFinite(hit.value) ? String(hit.value) : undefined;
}

type CellEntry = RegistryJson["cells"][string];
type ParsedCellTarget = Extract<ReturnType<typeof parseTargetPrefix>, { readonly kind: "cell" }>;

function resolveRefEdgeKey(payload: JcsObject, cell: CellEntry, keyCell: string, msgName: string): string | undefined {
  const msgPrefix = msgName.length > 0 ? `$.${msgName}.` : "";
  const refEdge =
    (msgPrefix.length > 0 ? cell.refs.find((r) => r.target_cell === keyCell && r.path.startsWith(msgPrefix)) : undefined) ??
    cell.refs.find((r) => r.target_cell === keyCell);
  const cleanPath =
    refEdge !== undefined && msgPrefix.length > 0 && refEdge.path.startsWith(msgPrefix)
      ? refEdge.path.slice(msgPrefix.length)
      : refEdge?.path;
  return cleanPath !== undefined ? resolvePayloadStringPath(payload, cleanPath) : undefined;
}

function resolveKeyCellRefKey(
  payload: JcsObject,
  parsed: ParsedCellTarget,
  viewEntry: RegistryViewEntry,
  cell: CellEntry | undefined,
): string | undefined {
  if (viewEntry.key_cell === undefined || viewEntry.key_cell === parsed.cellId || cell === undefined) return undefined;
  return resolveRefEdgeKey(payload, cell, viewEntry.key_cell, parsed.msgName);
}

export function extractFenceTargetKeyCore(
  target: string,
  payload: JcsObject,
  viewEntry: RegistryViewEntry,
  registry: RegistryJson | null,
): string {
  if (target.length === 0) return target;
  let parsed: ReturnType<typeof parseTargetPrefix>;
  try {
    parsed = parseSignalTarget(target);
  } catch {
    parsed = parseTargetPrefix(target);
  }
  if (parsed.kind !== "cell") return target;
  const cell = registry?.cells[parsed.cellId];
  const refKey = resolveKeyCellRefKey(payload, parsed, viewEntry, cell);
  if (refKey !== undefined) return refKey;
  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (cell !== undefined) return extractPartitionKeyFromPayload(cell.concurrency, payload) ?? target;
  return target;
}
