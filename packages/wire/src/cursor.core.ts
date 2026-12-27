import {
  DiagCode,
  type JcsObject,
  assertClosedKeys,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  optStr,
  parseJcs,
  reqNonNegInt,
  reqStr,
} from "@capcli/protocol";
import type { CursorState, QuarantineEntry } from "./wire.types.js";

const codecFail = (message: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller" });
};

export function encodeCursor(state: CursorState): string {
  if (!Number.isSafeInteger(state.after_seq) || state.after_seq < 0) return codecFail("cursor after_seq must be a non-negative integer");
  if (state.bundle_sha !== null && (typeof state.bundle_sha !== "string" || state.bundle_sha.length === 0))
    return codecFail("cursor bundle_sha must be a non-empty string or null");
  return `${canonicalizeJcs({ after_seq: state.after_seq, bundle_sha: state.bundle_sha })}\n`;
}

const cursorBundleSha = (value: JcsObject): string | null => {
  if (!Object.hasOwn(value, "bundle_sha")) return codecFail("cursor bundle_sha is required (string or null)");
  const bundleSha = value["bundle_sha"];
  if (bundleSha === null) return null;
  if (typeof bundleSha !== "string" || bundleSha.length === 0) return codecFail("cursor bundle_sha must be a non-empty string or null");
  return bundleSha;
};

export function parseCursor(text: string | null): CursorState | null {
  if (text === null || text.trim().length === 0) return null;
  const value = parseJcs(text.trim());
  if (!isJcsObject(value)) return codecFail("cursor must be a JSON object");
  assertClosedKeys(value, ["after_seq", "bundle_sha"], "cursor");
  return Object.freeze({ after_seq: reqNonNegInt(value, "after_seq"), bundle_sha: cursorBundleSha(value) });
}

export function encodeQuarantineEntry(entry: QuarantineEntry): string {
  if (!Number.isSafeInteger(entry.commit_seq) || entry.commit_seq < 0)
    return codecFail("quarantine commit_seq must be a non-negative integer");
  if (entry.reason.length === 0) return codecFail("quarantine reason must be non-empty");
  const obj: JcsObject = {
    commit_seq: entry.commit_seq,
    reason: entry.reason,
    ...(entry.cell_type !== undefined ? { cell_type: entry.cell_type } : {}),
    ...(entry.partition_key !== undefined ? { partition_key: entry.partition_key } : {}),
    ...(entry.scope_key !== undefined ? { scope_key: entry.scope_key } : {}),
  };
  return `${canonicalizeJcs(obj)}\n`;
}

const parseQuarantineLine = (line: string): QuarantineEntry => {
  const value = parseJcs(line);
  if (!isJcsObject(value)) return codecFail("quarantine entry must be a JSON object");
  assertClosedKeys(value, ["commit_seq", "reason", "cell_type", "partition_key", "scope_key"], "quarantine entry");
  const cellType = optStr(value, "cell_type");
  const partitionKey = optStr(value, "partition_key");
  const scopeKey = optStr(value, "scope_key");
  return Object.freeze({
    commit_seq: reqNonNegInt(value, "commit_seq"),
    reason: reqStr(value, "reason"),
    ...(cellType !== undefined ? { cell_type: cellType } : {}),
    ...(partitionKey !== undefined ? { partition_key: partitionKey } : {}),
    ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
  });
};

export function parseQuarantine(text: string): readonly QuarantineEntry[] {
  return Object.freeze(
    text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map(parseQuarantineLine),
  );
}

export function countQuarantineEntries(text: string): number {
  return text.split("\n").filter((line) => line.trim().length > 0).length;
}
