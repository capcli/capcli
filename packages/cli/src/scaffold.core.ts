import type { EngineStoreHandle } from "@capcli/engine";
import type { SourceArchive } from "@capcli/governance";
import { type CliEnvelope, UnimplementedError } from "@capcli/protocol";
import type { VerbCommandOptions } from "./surface.types";

export function resolveWorktreeEntriesCore(_worktreeDir: string, _sliceCell?: string): SourceArchive {
  throw new UnimplementedError("archive.collectWorktree");
}

export function formatExportBundleManifestCore(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  throw new UnimplementedError("archive.exportBundle");
}

export function initWorkspaceSkeletonCore(_workspaceDir: string, _options: VerbCommandOptions): EngineStoreHandle {
  throw new UnimplementedError("scaffold.initWorkspace");
}

export function scaffoldFromCorrCore(
  _workspaceDir: string,
  _corrOrSha: string,
  _targetKind: "cell" | "scenario" | "fixture" | "mock",
): CliEnvelope {
  throw new UnimplementedError("scaffold.fromCorr");
}

export function syncWorktreeSliceCore(_workspaceDir: string, _rpcEndpoint: string, _sliceCell: string): CliEnvelope {
  throw new UnimplementedError("scaffold.syncWorktree");
}

export function scaffoldTargetCore(_workspaceDir: string, _kind: "cell" | "view" | "scenario", _name: string): CliEnvelope {
  throw new UnimplementedError("scaffold.target");
}
