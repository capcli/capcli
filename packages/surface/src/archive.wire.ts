import { putBlob, readActiveRegistryJson } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  DEFAULT_SYSTEM_BLOBS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  type SystemBlobConfig,
  assertClosedKeys,
  assertSafeRelativePath,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  mapBlobRefs,
  normalizeArchiveEntries,
  parseJcs,
} from "@capcli/protocol";
import { DiagCode } from "@capcli/protocol";
import { assertBlobMimeMatches } from "@capcli/protocol";
import { decodeBase64, relativizeWorkspacePath, walkWorktreeEntries } from "@capcli/runtime";
import { validateBundleExportFilesCore } from "./archive.core.js";
import { readPayloadText } from "./blob-source.adapter.js";
import { readWorktreeBlobBytes } from "./blob-source.adapter.js";
import { writeBundleFilesAdapter } from "./fs.adapter.js";

export function readWorkspaceBlobPolicy(store: EngineStoreHandle): SystemBlobConfig {
  return readActiveRegistryJson(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
}

export function uploadWorkspaceBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime = "application/octet-stream",
): string {
  assertBlobMimeMatches(bytes, mime);
  const policy = readWorkspaceBlobPolicy(store);
  return putBlob({
    store,
    bytes,
    mime,
    allowedMime: policy.allowed_mime,
    maxBytes: policy.max_upload_bytes,
    ref: {
      scopeKey,
      refKind: "workspace_upload",
      refId: "workspace",
    },
  });
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePath(workspaceDir, target, { realpathBase: true });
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

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeArchiveEntries(walkWorktreeEntries(worktreeDir), sliceCell);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadText(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? mapBlobRefs(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobBytes(p, worktreeDir))}`) : parsed;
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
