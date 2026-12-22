import type { CellConcurrency, CellMessageManifest, TransitionPair } from "./cell.types.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { canonicalizeJcsCore } from "./jcs.core.js";
import { AWAITING_APPROVAL_STATUS } from "./limits.types.js";
import { ENTITY_ID_RE, TOPIC_RE } from "./patterns.types.js";
import { assertEntityIdCore, hasOwnCore, isPartitionKeyCore, isPlainObjectCore } from "./primitives.core.js";
import type { JcsObject, JcsValue, ParsedSignalTarget, TurnViewData } from "./wire.types.js";

export function parseCellRefCore(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (!ENTITY_ID_RE.test(cellId) || (partitionKey !== undefined && !isPartitionKeyCore(partitionKey))) {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid cell reference ${JSON.stringify(cellRef)}`);
  }
  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
}

export function parseSignalTargetCore(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const resourceId = parts[1] ?? "";
    const op = parts[2] ?? "";
    if (parts.length !== 3 || !ENTITY_ID_RE.test(resourceId) || !ENTITY_ID_RE.test(op)) {
      throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid io target ${JSON.stringify(target)}`);
    }
    return { kind: "io", resourceId, op };
  }
  if (target.startsWith("topic.")) {
    const topic = target.slice(6);
    if (!TOPIC_RE.test(topic)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid topic target ${JSON.stringify(target)}`);
    return { kind: "topic", topic };
  }
  const dot = target.lastIndexOf(".");
  const msgName = dot > 0 ? target.slice(dot + 1) : "";
  if (dot <= 0 || !ENTITY_ID_RE.test(msgName))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid emit target ${JSON.stringify(target)}`);
  return { kind: "cell", ...parseCellRefCore(target.slice(0, dot)), msgName };
}

export function parseTargetPrefixCore(target: string, knownMessages?: ReadonlySet<string>): ParsedSignalTarget {
  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTargetCore(target);
  const colon = target.indexOf(":");
  if (colon !== -1) {
    const tail = target.slice(target.lastIndexOf(".") + 1);
    if (knownMessages === undefined || !knownMessages.has(tail)) {
      return { kind: "cell", ...parseCellRefCore(target), msgName: "" };
    }
    return parseSignalTargetCore(target);
  }
  const dot = target.lastIndexOf(".");
  return dot > 0 && dot < target.length - 1 ? parseSignalTargetCore(target) : { kind: "cell", ...parseCellRefCore(target), msgName: "" };
}

export function extractPartitionKeyFromPayloadCore(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
  if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
  const value = payload[concurrency.partition_by];
  if (typeof value === "string" && isPartitionKeyCore(value)) return value;
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0) ? String(value) : undefined;
}

export function resolveCellPartitionKeyCore(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string {
  if (concurrency.mode === "stateless") return "_stateless";
  if (concurrency.mode === "singleton") return "_singleton";
  const rawPayloadKey =
    isPlainObjectCore(payload) && hasOwnCore(payload, concurrency.partition_by) ? payload[concurrency.partition_by] : undefined;
  if (explicitKey !== undefined) {
    if (!isPartitionKeyCore(explicitKey))
      throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid partition key ${JSON.stringify(explicitKey)}`);
    if ((typeof rawPayloadKey === "string" || typeof rawPayloadKey === "number") && String(rawPayloadKey) !== explicitKey)
      throw createCapcliErrorCore(
        "E_CONTRACT_VIOLATION",
        `partition_key_mismatch: target key ${JSON.stringify(explicitKey)} != payload.${concurrency.partition_by}`,
      );
    return explicitKey;
  }
  const key = isPlainObjectCore(payload) ? extractPartitionKeyFromPayloadCore(concurrency, payload) : undefined;
  if (key === undefined)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `missing partition key ${JSON.stringify(concurrency.partition_by)}`);
  return key;
}

export function rankApprovalGateMessageCore(name: string, spec: CellMessageManifest, transitions: readonly TransitionPair[]): number {
  const hasGateId = spec.schema.kind === "object" && hasOwnCore(spec.schema.properties, "gate_id");
  const fromGate = transitions.some(([from]) => from === AWAITING_APPROVAL_STATUS);
  if (name === "approve") return 4;
  if (hasGateId && fromGate) return 3;
  if (hasGateId) return 2;
  if (fromGate) return 1;
  return spec.require_right?.startsWith("approve:") ? 0 : -1;
}

export function toPrefetchedViewsMapCore(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
  viewIds?: Readonly<Record<string, string>>,
): Readonly<Record<string, TurnViewData>> {
  if (prefetched === undefined) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      Object.entries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
        assertEntityIdCore(slot, "prefetched view slot"),
        Object.freeze({
          items: data.items,
          result_sha256: sha256Hex(canonicalizeJcsCore({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
          view_id: viewIds?.[slot] ?? slot,
          params: Object.freeze({}),
        }),
      ]),
    ),
  );
}
