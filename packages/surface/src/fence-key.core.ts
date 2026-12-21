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
  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
    const msgPrefix = parsed.msgName.length > 0 ? `$.${parsed.msgName}.` : "";
    const refEdge =
      (msgPrefix.length > 0 ? cell.refs.find((r) => r.target_cell === viewEntry.key_cell && r.path.startsWith(msgPrefix)) : undefined) ??
      cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
    const cleanPath =
      refEdge !== undefined && msgPrefix.length > 0 && refEdge.path.startsWith(msgPrefix)
        ? refEdge.path.slice(msgPrefix.length)
        : refEdge?.path;
    const refKey = cleanPath !== undefined ? resolvePayloadStringPath(payload, cleanPath) : undefined;
    if (refKey !== undefined) return refKey;
  }
  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (cell !== undefined) return extractPartitionKeyFromPayload(cell.concurrency, payload) ?? target;
  return target;
}
