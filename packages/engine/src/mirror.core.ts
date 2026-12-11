import { UnimplementedError } from "@capcli/protocol";
import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";

export function buildMirrorHeadKeyCore(_prefix: string): string {
  throw new UnimplementedError("mirror.headKey");
}

export function buildMirrorBaseKeyCore(_prefix: string, _gen: number): string {
  throw new UnimplementedError("mirror.baseKey");
}

export function buildMirrorWalChunkKeyCore(_prefix: string, _gen: number, _seq: number): string {
  throw new UnimplementedError("mirror.walChunkKey");
}

export function signS3RequestCore(
  _method: string,
  _urlStr: string,
  _headers: Readonly<Record<string, string>>,
  _payloadSha256: string,
): Readonly<Record<string, string>> {
  throw new UnimplementedError("mirror.signS3");
}

export function runLifecycleSweepCore(_nowMs: number, _journalArchiveDir: string | null): LifecycleSweepResult {
  throw new UnimplementedError("lifecycle.sweep");
}

export function createBackupSnapshotCore(_destDir: string): SnapshotBackupResult {
  throw new UnimplementedError("lifecycle.backup");
}

export function restoreFromSnapshotCore(_snapshotPath: string, _mirrorConfig?: MirrorConfig): void {
  throw new UnimplementedError("lifecycle.restore");
}
