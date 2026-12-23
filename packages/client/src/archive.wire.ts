import {
  ARCHIVE_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  assertClosedKeys,
  assertSafeRelativePath,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isJcsObject,
  normalizeArchiveEntries,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import { mapBlobRefs } from "@capcli/protocol";
import { decodeBase64, encodeBase64, readConfinedBytes } from "@capcli/runtime";
import { FROZEN_LIMITS, assertSafeRelativePath, decodeUtf8 } from "@capcli/protocol";
import { readPayloadText, readWorktreeBlobBytes } from "./blob-source.adapter.js";
import { walkWorktreeEntries } from "@capcli/runtime";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeArchiveEntries(walkWorktreeEntries(worktreeDir), sliceCell);
}

export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
  if (isArrayOf(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
  if (isJcsObject(value)) {
    const entries = await Promise.all(
      objectEntries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const),
    );
    return fromEntries(entries);
  }
  return value;
}

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    sliceCell: archive.sliceCell ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64(e.bytes) })),
  };
}

function assertArchiveShape(rawArchive: JcsValue): asserts rawArchive is JcsObject & { readonly entries: readonly JcsValue[] } {
  if (!isJcsObject(rawArchive) || !isArrayOf(rawArchive["entries"]))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid transport archive", culprit: "caller" });
  assertClosedKeys(rawArchive, ["sliceCell", "entries"], "archive", (msg) => {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });
  });
  const rawSlice = rawArchive["sliceCell"];
  if (rawSlice !== undefined && rawSlice !== null && typeof rawSlice !== "string")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid transport archive sliceCell", culprit: "caller" });
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (rawArchive === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "archive must not be null; omit it instead",
      culprit: "caller",
    });
  assertArchiveShape(rawArchive);
  const rawSlice = rawArchive["sliceCell"];
  if (rawArchive["entries"].length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      culprit: "caller",
      measured: rawArchive["entries"].length,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
  }
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || e["path"].length === 0 || typeof e["b64"] !== "string") {
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "corrupt transport archive entry", culprit: "caller" });
    }
    assertClosedKeys(e, ["path", "b64"], "archive entry", (msg) => {
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });
    });
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: "archive exceeds RPC ceiling",
        culprit: "caller",
        measured: totalB64,
        ceiling: FROZEN_LIMITS.MAX_RPC_BYTES,
      });
    return { path: e["path"], bytes: decodeBase64(e["b64"]) };
  });
  return normalizeArchiveEntries(entries, typeof rawSlice === "string" ? rawSlice : undefined);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadText(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? mapBlobRefs(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobBytes(p, worktreeDir))}`) : parsed;
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePath(workspaceDir, target);
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      culprit: "caller",
    });
  }
  return readWorktreeBlobBytes(relPath, workspaceDir);
}
