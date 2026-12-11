import type { SourceArchive } from "@capcli/governance";
import { sha256Hex } from "@capcli/sdk";
import { formatExportBundleManifestCore, resolveWorktreeEntriesCore } from "./scaffold.core";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  sha256Hex(worktreeDir);
  return resolveWorktreeEntriesCore(worktreeDir, sliceCell);
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  formatExportBundleManifestCore(outDir, bundleFiles);
}
