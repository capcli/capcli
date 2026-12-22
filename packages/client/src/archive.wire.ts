import {
  ARCHIVE_LIMITS,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  assertSafeRelativePath,
  createCapcliError,
  isJcsObject,
  normalizeArchiveEntriesCore,
  parseJcs,
} from "@capcli/protocol";
import { mapBlobRefs } from "./archive.core.js";
import { decodeBase64Value, encodeBase64BytesValue } from "./crypto.adapter.js";
import { readPayloadFileSafe, readWorktreeBlobSafeValue, relativizeWorkspacePath, writeBinaryFile } from "./fs.adapter.js";
import { walkWorktreeEntries } from "./walk.adapter.js";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeArchiveEntriesCore(walkWorktreeEntries(worktreeDir), sliceCell);
}

export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
  if (isJcsObject(value)) {
    const entries = await Promise.all(
      Object.entries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const),
    );
    return Object.fromEntries(entries);
  }
  return value;
}

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    sliceCell: archive.sliceCell ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64BytesValue(e.bytes) })),
  };
}

function assertArchiveShape(rawArchive: JcsValue): asserts rawArchive is JcsObject & { readonly entries: readonly JcsValue[] } {
  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"]))
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid transport archive", "caller");
  for (const key of Object.keys(rawArchive))
    if (key !== "sliceCell" && key !== "entries")
      throw createCapcliError("E_CONTRACT_VIOLATION", `unknown archive key ${JSON.stringify(key)}`, "caller");
  const rawSlice = rawArchive["sliceCell"];
  if (rawSlice !== undefined && rawSlice !== null && typeof rawSlice !== "string")
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid transport archive sliceCell", "caller");
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (rawArchive === null) throw createCapcliError("E_CONTRACT_VIOLATION", "archive must not be null; omit it instead", "caller");
  assertArchiveShape(rawArchive);
  const rawSlice = rawArchive["sliceCell"];
  if (rawArchive["entries"].length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      "caller",
      rawArchive["entries"].length,
      ARCHIVE_LIMITS.MAX_FILES,
    );
  }
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || e["path"].length === 0 || typeof e["b64"] !== "string") {
      throw createCapcliError("E_CONTRACT_VIOLATION", "corrupt transport archive entry", "caller");
    }
    for (const key of Object.keys(e))
      if (key !== "path" && key !== "b64")
        throw createCapcliError("E_CONTRACT_VIOLATION", `unknown archive entry key ${JSON.stringify(key)}`, "caller");
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      throw createCapcliError("E_EGRESS_OVERFLOW", "archive exceeds RPC ceiling", "caller", totalB64, FROZEN_LIMITS.MAX_RPC_BYTES);
    return { path: e["path"], bytes: decodeBase64Value(e["b64"]) };
  });
  return normalizeArchiveEntriesCore(entries, typeof rawSlice === "string" ? rawSlice : undefined);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadFileSafe(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? mapBlobRefs(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobSafeValue(p, worktreeDir))}`) : parsed;
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeBinaryFile(outPath, bytes);
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePath(workspaceDir, target);
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      "caller",
    );
  }
  return readWorktreeBlobSafeValue(relPath, workspaceDir);
}
