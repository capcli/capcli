import { type SourceArchive, type SourceArchiveEntry, UnimplementedError } from "@capcli/protocol";

export function normalizeWorktreeArchiveCore(_entries: readonly SourceArchiveEntry[], _sliceCell?: string): SourceArchive {
  throw new UnimplementedError("archive.normalizeWorktree");
}

export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  throw new UnimplementedError("archive.validateBundleExport");
}
