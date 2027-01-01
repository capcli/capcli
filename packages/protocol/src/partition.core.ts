import type { CellConcurrency, CellMode } from "./cell.types.js";
import { createCapcliError } from "./diagnostics.core.js";
import { isPartitionKeyCore } from "./ids.core.js";
import { hasOwn, isJcsObject } from "./object.core.js";
import { parseTargetPrefix } from "./target.core.js";
import type { JcsObject, JcsValue, ParsedSignalTarget } from "./wire.types.js";

export const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");

export const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;

export function safeTargetCellParts(
  target: string,
  target_cell: string | null = null,
): { readonly cell_type: string; readonly partition_key: string } {
  try {
    const parsed = parseTargetPrefix(target);
    return {
      cell_type: target_cell ?? (parsed.kind === "cell" ? parsed.cellId : ""),
      partition_key: parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
    };
  } catch {
    return { cell_type: target_cell ?? "", partition_key: "" };
  }
}

export const admittedTarget = (parsed: ParsedSignalTarget, target: string, partitionKey: string): string =>
  parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
    ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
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
  input.parsed?.kind === "cell" ? input.parsed.partitionKey : undefined;

const cellIdOf = (input: TargetPartitionInput): string | null =>
  input.target_cell ?? (input.parsed?.kind === "cell" ? input.parsed.cellId : null);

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
  if (concurrency === undefined) return part(input.parsed.cellId, explicitOf(input) ?? "");
  if (statelessKey !== null && concurrency.mode === "stateless") return part(input.parsed.cellId, statelessKey);
  return part(input.parsed.cellId, resolveCellPartitionKey(concurrency, input.payload ?? null, explicitOf(input)));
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
  const cellId = cellIdOf(input);
  if (cellId === null) return part(null, null);
  if (input.stored) return part(cellId, input.stored);
  const concurrency = input.concurrency;
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cellId, fixed);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (concurrency?.mode !== "partitioned" || input.payload === undefined) return part(cellId, null);
  return part(cellId, partitionKeyFromPayloadValueCore(concurrency, input.payload) ?? null);
};

const resolveInsertPartition = (input: TargetPartitionInput): TargetPartition => {
  const cellId = cellIdOf(input);
  if (input.stored !== undefined && input.stored !== null) return part(cellId, input.stored);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (cellId === null) return part(cellId, null);
  const concurrency = input.concurrency;
  if (concurrency === undefined) return part(cellId, null);
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cellId, fixed);
  return part(cellId, partitionKeyFromPayloadValueCore(concurrency, input.payload) ?? null);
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
