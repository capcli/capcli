import { type JcsObject, type JcsValue, canonicalizeJcs, contractError, contractFail, decodeStruct, parseJcs } from "@capcli/protocol";
import type { CursorState, QuarantineEntry } from "./wire.types.js";

const nonNegIntOf = (value: JcsValue, label: string, fail: (message: string) => never): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(`${label} must be a non-negative integer`);

export function encodeCursor(state: CursorState): string {
  if (!Number.isSafeInteger(state.after_seq) || state.after_seq < 0) throw contractError("cursor after_seq must be a non-negative integer");
  if (state.bundle_sha !== null && (typeof state.bundle_sha !== "string" || state.bundle_sha.length === 0))
    throw contractError("cursor bundle_sha must be a non-empty string or null");
  return `${canonicalizeJcs({ after_seq: state.after_seq, bundle_sha: state.bundle_sha })}\n`;
}

export function parseCursor(text: string | null): CursorState | null {
  if (text === null || text.trim().length === 0) return null;
  return decodeStruct(
    parseJcs(text.trim()),
    {
      after_seq: { kind: "custom", decode: nonNegIntOf },
      bundle_sha: {
        kind: "custom",
        nullable: true,
        decode: (value, label, fail) =>
          typeof value === "string" && value.length > 0 ? value : fail(`${label} must be a non-empty string or null`),
      },
    },
    { label: "cursor", fail: contractFail },
  );
}

export function encodeQuarantineEntry(entry: QuarantineEntry): string {
  if (!Number.isSafeInteger(entry.commit_seq) || entry.commit_seq < 0)
    throw contractError("quarantine commit_seq must be a non-negative integer");
  if (entry.reason.length === 0) throw contractError("quarantine reason must be non-empty");
  const obj: JcsObject = {
    commit_seq: entry.commit_seq,
    reason: entry.reason,
    ...(entry.cell_type !== undefined ? { cell_type: entry.cell_type } : {}),
    ...(entry.partition_key !== undefined ? { partition_key: entry.partition_key } : {}),
    ...(entry.scope_key !== undefined ? { scope_key: entry.scope_key } : {}),
  };
  return `${canonicalizeJcs(obj)}\n`;
}

const parseQuarantineLine = (line: string): QuarantineEntry =>
  decodeStruct(
    parseJcs(line),
    {
      commit_seq: { kind: "custom", decode: nonNegIntOf },
      reason: { kind: "string" },
      cell_type: { kind: "string", optional: true },
      partition_key: { kind: "string", optional: true },
      scope_key: { kind: "string", optional: true },
    },
    { label: "quarantine entry", fail: contractFail },
  );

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
