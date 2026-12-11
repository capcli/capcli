import { UnimplementedError } from "@capcli/protocol";
import type { LifecycleSweepResult, MirrorConfig, MirrorHead, SnapshotBackupResult } from "./driver.types";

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

export function runLifecycleSweepCore(_dbPath: string, _nowMs: number, _journalArchiveDir: string | null): LifecycleSweepResult {
  throw new UnimplementedError("lifecycle.sweep");
}

export function createBackupSnapshotCore(_dbPath: string, _destDir: string): SnapshotBackupResult {
  throw new UnimplementedError("lifecycle.backup");
}

export function restoreFromSnapshotCore(_dbPath: string, _snapshotPath: string, _mirrorConfig?: MirrorConfig): void {
  throw new UnimplementedError("lifecycle.restore");
}

export function claimMirrorOnBootCore(_config: MirrorConfig, _dbPath: string, _instanceId: string): MirrorHead {
  throw new UnimplementedError("mirror.claimOnBoot");
}

export function flushMirrorCheckpointCore(_config: MirrorConfig, _dbPath: string, _head: MirrorHead): MirrorHead {
  throw new UnimplementedError("mirror.flushCheckpoint");
}
