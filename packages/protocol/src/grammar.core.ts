import type { CellConcurrency } from "./cell.types.js";
import { createCapcliError } from "./errors.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { ENTITY_ID_RE, assertEntityId, isPlainObject } from "./validators.core.js";
import type { JcsObject, JcsValue, ParsedSignalTarget, TurnViewData } from "./wire.types.js";

export const TOPIC_RE: RegExp = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char filter
export const PARTITION_KEY_RE: RegExp = /^[^\s\x00-\x1f\x7f]{1,128}$/;

export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (!ENTITY_ID_RE.test(cellId) || (partitionKey !== undefined && !PARTITION_KEY_RE.test(partitionKey))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell reference ${JSON.stringify(cellRef)}`);
  }
  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const resourceId = parts[1] ?? "";
    const op = parts[2] ?? "";
    if (parts.length !== 3 || !ENTITY_ID_RE.test(resourceId) || !ENTITY_ID_RE.test(op)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io target ${JSON.stringify(target)}`);
    }
    return { kind: "io", resourceId, op };
  }
  if (target.startsWith("topic.")) {
    const topic = target.slice(6);
    if (!TOPIC_RE.test(topic)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid topic target ${JSON.stringify(target)}`);
    return { kind: "topic", topic };
  }
  const dot = target.lastIndexOf(".");
  const msgName = dot > 0 ? target.slice(dot + 1) : "";
  if (dot <= 0 || !ENTITY_ID_RE.test(msgName))
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${JSON.stringify(target)}`);
  return { kind: "cell", ...parseCellRef(target.slice(0, dot)), msgName };
}

export function parseTargetPrefix(target: string, knownMessages?: ReadonlySet<string>): ParsedSignalTarget {
  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
  const colon = target.indexOf(":");
  if (colon !== -1) {
    const tail = target.slice(target.lastIndexOf(".") + 1);
    if (knownMessages === undefined || !knownMessages.has(tail)) {
      return { kind: "cell", ...parseCellRef(target), msgName: "" };
    }
    return parseSignalTarget(target);
  }
  const dot = target.lastIndexOf(".");
  return dot > 0 && dot < target.length - 1 ? parseSignalTarget(target) : { kind: "cell", ...parseCellRef(target), msgName: "" };
}

export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
  if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
  const value = payload[concurrency.partition_by];
  if (typeof value === "string" && PARTITION_KEY_RE.test(value)) return value;
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0) ? String(value) : undefined;
}

export function resolveCellPartitionKey(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string {
  if (concurrency.mode === "stateless") return "_stateless";
  if (concurrency.mode === "singleton") return "_singleton";
  if (explicitKey !== undefined) {
    if (!PARTITION_KEY_RE.test(explicitKey))
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid partition key ${JSON.stringify(explicitKey)}`);
    return explicitKey;
  }
  const key = isPlainObject(payload) ? extractPartitionKeyFromPayload(concurrency, payload) : undefined;
  if (key === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing partition key ${JSON.stringify(concurrency.partition_by)}`);
  return key;
}

export function toPrefetchedViewsMap(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
): Readonly<Record<string, TurnViewData>> {
  if (prefetched === undefined) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      Object.entries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
        assertEntityId(slot, "prefetched view slot"),
        Object.freeze({
          items: data.items,
          result_sha256: sha256Hex(canonicalizeJcs({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
          view_id: slot,
          params: Object.freeze({}),
        }),
      ]),
    ),
  );
}
