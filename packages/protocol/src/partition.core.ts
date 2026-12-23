import type { CellConcurrency, CellMode } from "./cell.types.js";
import { createCapcliError } from "./diagnostics.core.js";
import { hasOwn, isJcsObject, isPartitionKeyCore } from "./primitives.core.js";
import { parseSignalTarget, parseTargetPrefix } from "./target.core.js";
import type { JcsObject, JcsValue, ParsedSignalTarget } from "./wire.types.js";

export const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");

export const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;

export function messageOfTarget(target: string): string {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "cell") return parsed.msgName;
  if (parsed.kind === "topic") return target;
  return parsed.op;
}

export function deriveRequiredRightCore(target: string): string {
  const p = parseSignalTarget(target);
  if (p.kind === "io") return `io:${p.resourceId}.${p.op}`;
  return p.kind === "topic" ? `emit:${target}` : `emit:${p.cellId}.${p.msgName}`;
}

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

export type PartitionPolicy = "admission" | "turn" | "claim" | "insert" | "dry-run" | "fixture" | "fence" | "backfill";

export interface TargetPartitionInput {
  readonly policy: PartitionPolicy;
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

function admissionPartition(input: TargetPartitionInput): TargetPartition {
  if (input.parsed?.kind !== "cell") return { cellId: "", partitionKey: "" };
  const concurrency = concOf(input);
  if (concurrency === undefined) return { cellId: input.parsed.cellId, partitionKey: explicitOf(input) ?? "" };
  if (concurrency.mode === "stateless") return { cellId: input.parsed.cellId, partitionKey: "" };
  return {
    cellId: input.parsed.cellId,
    partitionKey: resolveCellPartitionKey(concurrency, payloadOf(input) ?? null, explicitOf(input)),
  };
}

function turnPartition(input: TargetPartitionInput): TargetPartition {
  const explicit = explicitOf(input);
  if (explicit !== undefined) return { cellId: cellIdOf(input), partitionKey: explicit };
  const concurrency = concOf(input);
  if (concurrency?.mode === "singleton") return { cellId: cellIdOf(input), partitionKey: "_singleton" };
  if (concurrency?.mode === "partitioned")
    return { cellId: cellIdOf(input), partitionKey: partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? "" };
  return { cellId: cellIdOf(input), partitionKey: "" };
}

function claimPartition(input: TargetPartitionInput, storedWins: boolean): TargetPartition {
  if (input.parsed?.kind === "io") return { cellId: null, partitionKey: null };
  const cellId = cellIdOf(input);
  if (cellId === null) return { cellId: null, partitionKey: null };
  if (storedWins && input.stored) return { cellId, partitionKey: input.stored };
  const concurrency = concOf(input);
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return { cellId, partitionKey: fixed };
  const explicit = explicitOf(input);
  if (explicit !== undefined) return { cellId, partitionKey: explicit };
  if (concurrency?.mode !== "partitioned" || input.payload === undefined) return { cellId, partitionKey: null };
  return { cellId, partitionKey: partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? null };
}

function insertPartition(input: TargetPartitionInput): TargetPartition {
  const cellId = cellIdOf(input);
  if (input.stored !== undefined && input.stored !== null) return { cellId, partitionKey: input.stored };
  const explicit = explicitOf(input);
  if (explicit !== undefined) return { cellId, partitionKey: explicit };
  if (cellId === null) return { cellId, partitionKey: null };
  const concurrency = concOf(input);
  if (concurrency === undefined) return { cellId, partitionKey: null };
  const fixed = fixedPartitionKey(concurrency);
  if (fixed !== undefined) return { cellId, partitionKey: fixed };
  return { cellId, partitionKey: partitionKeyFromPayloadValueCore(concurrency, payloadOf(input)) ?? null };
}

function dryRunPartition(input: TargetPartitionInput): TargetPartition {
  if (input.parsed?.kind !== "cell") return { cellId: "", partitionKey: "" };
  const concurrency = concOf(input);
  if (concurrency === undefined) return { cellId: input.parsed.cellId, partitionKey: explicitOf(input) ?? "" };
  return {
    cellId: input.parsed.cellId,
    partitionKey: resolveCellPartitionKey(concurrency, payloadOf(input) ?? null, explicitOf(input)),
  };
}

function fixturePartition(input: TargetPartitionInput): TargetPartition {
  const concurrency = concOf(input);
  const fromPayload = partitionKeyFromPayloadValueCore(concurrency, payloadOf(input));
  const fromState = partitionKeyFromPayloadValueCore(concurrency, input.state);
  if (fromPayload !== undefined) return { cellId: cellIdOf(input), partitionKey: fromPayload };
  if (fromState !== undefined) return { cellId: cellIdOf(input), partitionKey: fromState };
  if (concurrency === undefined) return { cellId: cellIdOf(input), partitionKey: input.fallbackName ?? null };
  return {
    cellId: cellIdOf(input),
    partitionKey:
      concurrency.mode === "partitioned" ? (input.fallbackName ?? null) : resolveCellPartitionKey(concurrency, input.strictPayload ?? null),
  };
}

function fencePartition(input: TargetPartitionInput): TargetPartition {
  const explicit = explicitOf(input);
  if (explicit !== undefined) return { cellId: cellIdOf(input), partitionKey: explicit };
  return {
    cellId: cellIdOf(input),
    partitionKey: partitionKeyFromPayloadValueCore(concOf(input), payloadOf(input)) ?? null,
  };
}

export function resolveTargetPartition(input: TargetPartitionInput): TargetPartition {
  if (input.policy === "admission") return admissionPartition(input);
  if (input.policy === "turn") return turnPartition(input);
  if (input.policy === "claim") return claimPartition(input, true);
  if (input.policy === "backfill") return claimPartition(input, false);
  if (input.policy === "insert") return insertPartition(input);
  if (input.policy === "dry-run") return dryRunPartition(input);
  if (input.policy === "fixture") return fixturePartition(input);
  return fencePartition(input);
}

// --- payload partition keys (from grammar.core.ts) ---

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
