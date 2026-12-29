import { createCapcliError } from "./diagnostics.core.js";
import { ENTITY_ID_RE, TOPIC_RE } from "./ids.core.js";
import { isPartitionKeyCore } from "./ids.core.js";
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

export interface ExternalViewTarget {
  readonly provider: string;
  readonly view: string;
}

export function parseExternalViewTargetCore(target: string): ExternalViewTarget | undefined {
  const dot = target.indexOf(".");
  if (dot === -1) return undefined;
  const provider = target.slice(0, dot);
  const view = target.slice(dot + 1);
  return ENTITY_ID_RE.test(provider) && ENTITY_ID_RE.test(view) ? { provider, view } : undefined;
}

export function isQueryTargetCore(target: string): boolean {
  return ENTITY_ID_RE.test(target) || parseExternalViewTargetCore(target) !== undefined;
}

export function isDataRepairTargetCore(target: string): boolean {
  const colon = target.indexOf(":");
  if (colon === -1) return ENTITY_ID_RE.test(target);
  return ENTITY_ID_RE.test(target.slice(0, colon)) && target.length > colon + 1 && !target.slice(colon + 1).includes(":");
}

export function messageOfTarget(target: string): string {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "cell") return parsed.msgName;
  if (parsed.kind === "topic") return target;
  return parsed.op;
}

export function deriveRequiredRightCore(target: string): string {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "io") return `io:${parsed.resourceId}.${parsed.op}`;
  return parsed.kind === "topic" ? `emit:${target}` : `emit:${parsed.cellId}.${parsed.msgName}`;
}
