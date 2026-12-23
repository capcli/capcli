import { createCapcliError } from "./diagnostics.core.js";
import { ENTITY_ID_RE, TOPIC_RE } from "./patterns.core.js";
import { isPartitionKeyCore } from "./primitives.core.js";
import type { ParsedSignalTarget } from "./wire.types.js";

export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cellId = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partitionKey = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (!ENTITY_ID_RE.test(cellId) || (partitionKey !== undefined && !isPartitionKeyCore(partitionKey))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid cell reference ${JSON.stringify(cellRef)}` });
  }
  return partitionKey !== undefined ? { cellId, partitionKey } : { cellId };
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const resourceId = parts[1] ?? "";
    const op = parts[2] ?? "";
    if (parts.length !== 3 || !ENTITY_ID_RE.test(resourceId) || !ENTITY_ID_RE.test(op)) {
      throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid io target ${JSON.stringify(target)}` });
    }
    return { kind: "io", resourceId, op };
  }
  if (target.startsWith("topic.")) {
    const topic = target.slice(6);
    if (!TOPIC_RE.test(topic))
      throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid topic target ${JSON.stringify(target)}` });
    return { kind: "topic", topic };
  }
  const dot = target.lastIndexOf(".");
  const msgName = dot > 0 ? target.slice(dot + 1) : "";
  if (dot <= 0 || !ENTITY_ID_RE.test(msgName))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid emit target ${JSON.stringify(target)}` });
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
