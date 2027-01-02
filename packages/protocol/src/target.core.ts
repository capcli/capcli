import { ENTITY_ID_RE, TOPIC_RE } from "./constants.core.js";
import { createCapcliError } from "./diagnostics.core.js";
import type { CellConcurrency, CellMode } from "./engine.types.js";
import { hasOwn, isJcsObject } from "./record.core.js";
import type { JcsObject, JcsValue, ParsedSignalTarget } from "./wire.types.js";

export function parseCellRef(cellRef: string): { readonly cell_id: string; readonly partition_key?: string | undefined } {
  const colon = cellRef.indexOf(":");
  const cell_id = colon === -1 ? cellRef : cellRef.slice(0, colon);
  const partition_key = colon === -1 ? undefined : cellRef.slice(colon + 1);
  if (!ENTITY_ID_RE.test(cell_id) || (partition_key !== undefined && !isPartitionKeyCore(partition_key))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid cell reference ${JSON.stringify(cellRef)}` });
  }
  return partition_key !== undefined ? { cell_id, partition_key } : { cell_id };
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  if (target.startsWith("io.")) {
    const parts = target.split(".");
    const resource_id = parts[1] ?? "";
    const op = parts[2] ?? "";
    if (parts.length !== 3 || !ENTITY_ID_RE.test(resource_id) || !ENTITY_ID_RE.test(op)) {
      throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid io target ${JSON.stringify(target)}` });
    }
    return { kind: "io", resource_id, op };
  }
  if (target.startsWith("topic.")) {
    const topic = target.slice(6);
    if (!TOPIC_RE.test(topic))
      throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid topic target ${JSON.stringify(target)}` });
    return { kind: "topic", topic };
  }
  const dot = target.lastIndexOf(".");
  const msg_name = dot > 0 ? target.slice(dot + 1) : "";
  if (dot <= 0 || !ENTITY_ID_RE.test(msg_name))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid emit target ${JSON.stringify(target)}` });
  return { kind: "cell", ...parseCellRef(target.slice(0, dot)), msg_name };
}

export function parseTargetPrefix(target: string, knownMessages?: ReadonlySet<string>): ParsedSignalTarget {
  if (target.startsWith("io.") || target.startsWith("topic.")) return parseSignalTarget(target);
  const colon = target.indexOf(":");
  if (colon !== -1) {
    const tail = target.slice(target.lastIndexOf(".") + 1);
    if (knownMessages === undefined || !knownMessages.has(tail)) {
      return { kind: "cell", ...parseCellRef(target), msg_name: "" };
    }
    return parseSignalTarget(target);
  }
  const dot = target.lastIndexOf(".");
  return dot > 0 && dot < target.length - 1 ? parseSignalTarget(target) : { kind: "cell", ...parseCellRef(target), msg_name: "" };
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
  if (parsed.kind === "cell") return parsed.msg_name;
  if (parsed.kind === "topic") return target;
  return parsed.op;
}

export function deriveRequiredRightCore(target: string): string {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "io") return `io:${parsed.resource_id}.${parsed.op}`;
  return parsed.kind === "topic" ? `emit:${target}` : `emit:${parsed.cell_id}.${parsed.msg_name}`;
}

export const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cell_id : "");

export const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;

export function safeTargetCellParts(
  target: string,
  target_cell: string | null = null,
): { readonly cell_type: string; readonly partition_key: string } {
  try {
    const parsed = parseTargetPrefix(target);
    return {
      cell_type: target_cell ?? (parsed.kind === "cell" ? parsed.cell_id : ""),
      partition_key: parsed.kind === "cell" ? (parsed.partition_key ?? "") : "",
    };
  } catch {
    return { cell_type: target_cell ?? "", partition_key: "" };
  }
}

export const admittedTarget = (parsed: ParsedSignalTarget, target: string, partition_key: string): string =>
  parsed.kind === "cell" && parsed.partition_key === undefined && partition_key.length > 0 && partition_key !== "_singleton"
    ? `${parsed.cell_id}:${partition_key}.${parsed.msg_name}`
    : target;

export const fixedPartitionKey = (concurrency: CellConcurrency | undefined): string | undefined =>
  concurrency?.mode === "singleton" || concurrency?.mode === "stateless" ? `_${concurrency.mode}` : undefined;

export const partitionByOfCore = (concurrency: CellConcurrency): string | null =>
  concurrency.mode === "partitioned" ? concurrency.partition_by : null;

export function partitionKeyFromPayloadValueCore(
  concurrency: CellConcurrency | undefined,
  payload: JcsValue | undefined,
): string | undefined {
  if (concurrency === undefined || payload === undefined || !isJcsObject(payload)) return undefined;
  return extractPartitionKeyFromPayload(concurrency, payload);
}

export interface TargetPartitionInput {
  readonly parsed?: ParsedSignalTarget | undefined;
  readonly concurrency?: CellConcurrency | undefined;
  readonly payload?: JcsValue | undefined;
  readonly state?: JcsValue | undefined;
  readonly strict_payload?: JcsValue | undefined;
  readonly stored?: string | null | undefined;
  readonly target_cell?: string | null | undefined;
  readonly fallback_name?: string | undefined;
}

export interface TargetPartition {
  readonly cell_id: string | null;
  readonly partition_key: string | null;
}

export type PartitionMode = "admission" | "dry_run" | "turn" | "claim" | "insert" | "fixture" | "fence";

const explicitOf = (input: TargetPartitionInput): string | undefined =>
  input.parsed?.kind === "cell" ? input.parsed.partition_key : undefined;

const cellIdOf = (input: TargetPartitionInput): string | null =>
  input.target_cell ?? (input.parsed?.kind === "cell" ? input.parsed.cell_id : null);

const part = (cell_id: string | null, partition_key: string | null): TargetPartition => ({ cell_id, partition_key });

const explicitPart = (input: TargetPartitionInput): TargetPartition | undefined => {
  const explicit = explicitOf(input);
  return explicit === undefined ? undefined : part(cellIdOf(input), explicit);
};

const payloadKeyOf = (input: TargetPartitionInput): string | undefined =>
  partitionKeyFromPayloadValueCore(input.concurrency, input.payload);

const resolveParsedCellPartition = (input: TargetPartitionInput, statelessKey: string | null): TargetPartition => {
  if (input.parsed?.kind !== "cell") return part("", "");
  const concurrency = input.concurrency;
  if (concurrency === undefined) return part(input.parsed.cell_id, explicitOf(input) ?? "");
  if (statelessKey !== null && concurrency.mode === "stateless") return part(input.parsed.cell_id, statelessKey);
  return part(input.parsed.cell_id, resolveCellPartitionKey(concurrency, input.payload ?? null, explicitOf(input)));
};

const resolveTurnPartition = (input: TargetPartitionInput): TargetPartition => {
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  const concurrency = input.concurrency;
  if (concurrency?.mode === "singleton") return part(cellIdOf(input), "_singleton");
  if (concurrency?.mode === "partitioned") return part(cellIdOf(input), partitionKeyFromPayloadValueCore(concurrency, input.payload) ?? "");
  return part(cellIdOf(input), "");
};

const resolveClaimPartition = (input: TargetPartitionInput): TargetPartition => {
  if (input.parsed?.kind === "io") return part(null, null);
  const cell_id = cellIdOf(input);
  if (cell_id === null) return part(null, null);
  if (input.stored) return part(cell_id, input.stored);
  const concurrency = input.concurrency;
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cell_id, fixed);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (concurrency?.mode !== "partitioned" || input.payload === undefined) return part(cell_id, null);
  return part(cell_id, partitionKeyFromPayloadValueCore(concurrency, input.payload) ?? null);
};

const resolveInsertPartition = (input: TargetPartitionInput): TargetPartition => {
  const cell_id = cellIdOf(input);
  if (input.stored !== undefined && input.stored !== null) return part(cell_id, input.stored);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (cell_id === null) return part(cell_id, null);
  const concurrency = input.concurrency;
  if (concurrency === undefined) return part(cell_id, null);
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cell_id, fixed);
  return part(cell_id, partitionKeyFromPayloadValueCore(concurrency, input.payload) ?? null);
};

const resolveFixturePartition = (input: TargetPartitionInput): TargetPartition => {
  const concurrency = input.concurrency;
  const fromPayload = partitionKeyFromPayloadValueCore(concurrency, input.payload);
  const fromState = partitionKeyFromPayloadValueCore(concurrency, input.state);
  if (fromPayload !== undefined) return part(cellIdOf(input), fromPayload);
  if (fromState !== undefined) return part(cellIdOf(input), fromState);
  if (concurrency === undefined) return part(cellIdOf(input), input.fallback_name ?? null);
  return part(
    cellIdOf(input),
    concurrency.mode === "partitioned" ? (input.fallback_name ?? null) : resolveCellPartitionKey(concurrency, input.strict_payload ?? null),
  );
};

const PARTITION_RESOLVERS: Readonly<Record<PartitionMode, (input: TargetPartitionInput) => TargetPartition>> = {
  admission: (input) => resolveParsedCellPartition(input, ""),
  dry_run: (input) => resolveParsedCellPartition(input, null),
  turn: resolveTurnPartition,
  claim: resolveClaimPartition,
  insert: resolveInsertPartition,
  fixture: resolveFixturePartition,
  fence: (input) => explicitPart(input) ?? part(cellIdOf(input), payloadKeyOf(input) ?? null),
};

export function resolvePartition(input: TargetPartitionInput, mode: PartitionMode): TargetPartition {
  return PARTITION_RESOLVERS[mode](input);
}

export const partitionKeyOf = (
  parsed: ParsedSignalTarget,
  concurrency: CellConcurrency | undefined,
  payload: JcsValue | undefined,
): string =>
  resolvePartition({ parsed, concurrency, payload: concurrency?.mode === "partitioned" ? payload : undefined }, "turn").partition_key ?? "";

export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
  if (concurrency.mode !== "partitioned" || !Object.hasOwn(payload, concurrency.partition_by)) return undefined;
  const value = payload[concurrency.partition_by];
  if (typeof value === "string" && isPartitionKeyCore(value)) return value;
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0) ? String(value) : undefined;
}

export function resolveCellPartitionKey(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string {
  if (concurrency.mode === "stateless") return "_stateless";
  if (concurrency.mode === "singleton") return "_singleton";
  const rawPayloadKey = isJcsObject(payload) && hasOwn(payload, concurrency.partition_by) ? payload[concurrency.partition_by] : undefined;
  if (explicitKey !== undefined) {
    if (!isPartitionKeyCore(explicitKey))
      throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid partition key ${JSON.stringify(explicitKey)}` });
    if ((typeof rawPayloadKey === "string" || typeof rawPayloadKey === "number") && String(rawPayloadKey) !== explicitKey)
      throw createCapcliError({
        code: "E_CONTRACT_VIOLATION",
        remedy: `partition_key_mismatch: target key ${JSON.stringify(explicitKey)} != payload.${concurrency.partition_by}`,
      });
    return explicitKey;
  }
  const key = isJcsObject(payload) ? extractPartitionKeyFromPayload(concurrency, payload) : undefined;
  if (key === undefined)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `missing partition key ${JSON.stringify(concurrency.partition_by)}` });
  return key;
}

export function isPartitionKeyCore(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(value);
}
