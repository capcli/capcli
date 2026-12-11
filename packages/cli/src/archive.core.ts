import type { SourceArchive } from "@capcli/governance";
import { type JcsValue, UnimplementedError } from "@capcli/protocol";

export function resolveWorktreeEntriesCore(_worktreeDir: string, _sliceCell?: string): SourceArchive {
  throw new UnimplementedError("archive.collectWorktree");
}

export function resolveClientPayloadInputCore(_rawArg: string, _worktreeDir: string): JcsValue {
  throw new UnimplementedError("archive.resolvePayload");
}

export function formatExportBundleManifestCore(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  throw new UnimplementedError("archive.exportBundle");
}

export function writeClientOutputFileCore(_outPath: string, _bytes: Uint8Array): void {
  throw new UnimplementedError("archive.writeOutputFile");
}
