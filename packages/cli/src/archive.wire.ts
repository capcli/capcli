import type { SourceArchive } from "@capcli/governance";
import type { JcsValue } from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import {
  formatExportBundleManifestCore,
  resolveClientPayloadInputCore,
  resolveWorktreeEntriesCore,
  writeClientOutputFileCore,
} from "./archive.core";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  sha256Hex(worktreeDir);
  return resolveWorktreeEntriesCore(worktreeDir, sliceCell);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string): JcsValue {
  return resolveClientPayloadInputCore(rawArg, worktreeDir);
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  formatExportBundleManifestCore(outDir, bundleFiles);
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeClientOutputFileCore(outPath, bytes);
}
