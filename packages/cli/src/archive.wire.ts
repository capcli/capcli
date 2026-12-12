import type { SourceArchive } from "@capcli/governance";
import type { JcsValue } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { normalizeWorktreeArchiveCore, parseClientPayloadInputCore, validateBundleExportFilesCore } from "./archive.core";
import { readWorktreeBlobSafeAdapter } from "./fs.adapter";
import { readPayloadFileSafeAdapter, walkWorktreeSafeAdapter, writeBinaryFileAdapter, writeBundleFilesAdapter } from "./fs.adapter";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
}

function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (bytes: Uint8Array) => string): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) {
    return `blob://${uploadBlob(readWorktreeBlobSafeAdapter(value.slice(6), worktreeDir))}`;
  }
  if (Array.isArray(value)) return value.map((item) => resolveBlobRefs(item, worktreeDir, uploadBlob));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBlobRefs(v, worktreeDir, uploadBlob)]));
  }
  return value;
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parseClientPayloadInputCore(text);
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeBinaryFileAdapter(outPath, bytes);
}
