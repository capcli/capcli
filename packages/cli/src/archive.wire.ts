import type { SourceArchive } from "@capcli/governance";
import type { JcsValue } from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import { normalizeWorktreeArchiveCore, parseClientPayloadInputCore, validateBundleExportFilesCore } from "./archive.core";
import { readPayloadFileSafeAdapter, walkWorktreeSafeAdapter, writeBinaryFileAdapter, writeBundleFilesAdapter } from "./fs.adapter";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  sha256Hex(worktreeDir);
  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
  return parseClientPayloadInputCore(text);
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeBinaryFileAdapter(outPath, bytes);
}
