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
  targetCell: string | null = null,
): { readonly cellType: string; readonly partitionKey: string } {
  try {
    const parsed = parseTargetPrefix(target);
    return {
      cellType: targetCell ?? (parsed.kind === "cell" ? parsed.cellId : ""),
      partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
    };
  } catch {
    return { cellType: targetCell ?? "", partitionKey: "" };
  }
}

export const admittedTarget = (parsed: ParsedSignalTarget, target: string, partitionKey: string): string =>
  parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
    ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
    : target;

export const fixedPartitionKey = (concurrency: CellConcurrency | undefined): string | undefined =>
  concurrency?.mode === "singleton" || concurrency?.mode === "stateless" ? `_${concurrency.mode}` : undefined;

export function partitionKeyFromPayloadValueCore(
  concurrency: CellConcurrency | undefined,
  payload: JcsValue | undefined,
): string | undefined {
  if (concurrency === undefined || payload === undefined || !isJcsObject(payload)) return undefined;
  return extractPartitionKeyFromPayload(concurrency, payload);
}

export interface TargetPartitionInput {
  readonly parsed?: ParsedSignalTarget | undefined;
  readonly concurrency?: CellConcurrency | undefined | (() => CellConcurrency | undefined);
  readonly payload?: JcsValue | undefined | (() => JcsValue);
  readonly state?: JcsValue | undefined;
  readonly strictPayload?: JcsValue | undefined;
  readonly stored?: string | null | undefined;
  readonly targetCell?: string | null | undefined;
  readonly fallbackName?: string | undefined;
}

export interface TargetPartition {
  readonly cellId: string | null;
  readonly partitionKey: string | null;
}

const concOf = (input: TargetPartitionInput): CellConcurrency | undefined =>
  typeof input.concurrency === "function" ? input.concurrency() : input.concurrency;

const payloadOf = (input: TargetPartitionInput): JcsValue | undefined =>
  typeof input.payload === "function" ? input.payload() : input.payload;

const explicitOf = (input: TargetPartitionInput): string | undefined =>
  input.parsed?.kind === "cell" ? input.parsed.partitionKey : undefined;

const cellIdOf = (input: TargetPartitionInput): string | null =>
  input.targetCell ?? (input.parsed?.kind === "cell" ? input.parsed.cellId : null);

const part = (cellId: string | null, partitionKey: string | null): TargetPartition => ({ cellId, partitionKey });

const explicitPart = (input: TargetPartitionInput): TargetPartition | undefined => {
  const explicit = explicitOf(input);
  return explicit === undefined ? undefined : part(cellIdOf(input), explicit);
};

const payloadKeyOf = (input: TargetPartitionInput): string | undefined => partitionKeyFromPayloadValueCore(concOf(input), payloadOf(input));

const resolveParsedCellPartition = (input: TargetPartitionInput, statelessKey: string | null): TargetPartition => {
  if (input.parsed?.kind !== "cell") return part("", "");
  const concurrency = concOf(input);
  if (concurrency === undefined) return part(input.parsed.cellId, explicitOf(input) ?? "");
  if (statelessKey !== null && concurrency.mode === "stateless") return part(input.parsed.cellId, statelessKey);
  return part(input.parsed.cellId, resolveCellPartitionKey(concurrency, payloadOf(input) ?? null, explicitOf(input)));
};

export function resolveAdmissionPartition(input: TargetPartitionInput): TargetPartition {
  return resolveParsedCellPartition(input, "");
}

export function resolveDryRunPartition(input: TargetPartitionInput): TargetPartition {
  return resolveParsedCellPartition(input, null);
}

export function resolveTurnPartition(input: TargetPartitionInput): TargetPartition {
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  const concurrency = concOf(input);
  if (concurrency?.mode === "singleton") return part(cellIdOf(input), "_singleton");
  if (concurrency?.mode === "partitioned")
    return part(cellIdOf(input), partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? "");
  return part(cellIdOf(input), "");
}

export function resolveClaimPartition(input: TargetPartitionInput): TargetPartition {
  if (input.parsed?.kind === "io") return part(null, null);
  const cellId = cellIdOf(input);
  if (cellId === null) return part(null, null);
  if (input.stored) return part(cellId, input.stored);
  const concurrency = concOf(input);
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cellId, fixed);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (concurrency?.mode !== "partitioned" || input.payload === undefined) return part(cellId, null);
  return part(cellId, partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? null);
}

export function resolveInsertPartition(input: TargetPartitionInput): TargetPartition {
  const cellId = cellIdOf(input);
  if (input.stored !== undefined && input.stored !== null) return part(cellId, input.stored);
  const explicit = explicitPart(input);
  if (explicit !== undefined) return explicit;
  if (cellId === null) return part(cellId, null);
  const concurrency = concOf(input);
  if (concurrency === undefined) return part(cellId, null);
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return part(cellId, fixed);
  return part(cellId, partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? null);
}

export function resolveFixturePartition(input: TargetPartitionInput): TargetPartition {
  const concurrency = concOf(input);
  const fromPayload = partitionKeyFromPayloadValueCore(concurrency, payloadOf(input));
  const fromState = partitionKeyFromPayloadValueCore(concurrency, input.state);
  if (fromPayload !== undefined) return part(cellIdOf(input), fromPayload);
  if (fromState !== undefined) return part(cellIdOf(input), fromState);
  if (concurrency === undefined) return part(cellIdOf(input), input.fallbackName ?? null);
  return part(
    cellIdOf(input),
    concurrency.mode === "partitioned" ? (input.fallbackName ?? null) : resolveCellPartitionKey(concurrency, input.strictPayload ?? null),
  );
}

export function resolveFencePartition(input: TargetPartitionInput): TargetPartition {
  return explicitPart(input) ?? part(cellIdOf(input), payloadKeyOf(input) ?? null);
}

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
