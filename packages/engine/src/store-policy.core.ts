import { DiagCode, type RuntimeEnv, type TopologyMode, UnimplementedError, createCapcliError } from "@capcli/protocol";

export function assertBootPragmaCore(journalMode: string, synchronous: number, userVersion: number, expectedVersion: number): void {
  if (journalMode.toLowerCase() !== "wal")
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `expected WAL, got ${journalMode}`, culprit: "engine" });
  if (synchronous < 2)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `expected synchronous>=FULL, got ${synchronous}`, culprit: "engine" });
  if (userVersion !== expectedVersion) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `schema user_version ${userVersion} != ${expectedVersion}`,
      culprit: "engine",
      measured: userVersion,
      ceiling: expectedVersion,
    });
  }
}

export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: RuntimeEnv): RuntimeEnv {
  if (requestedEnv !== undefined && requestedEnv !== actualEnv) {
    throw createCapcliError({
      code: DiagCode.E_ENV_MISMATCH,
      remedy: `requested env ${requestedEnv} mismatches pinned instance env ${actualEnv}`,
      culprit: "caller",
    });
  }
  return actualEnv;
}

export function assertDiskMarginCore(freePct: number, minFreePct: number): void {
  if (!Number.isFinite(freePct) || freePct < minFreePct) {
    throw createCapcliError({
      code: DiagCode.E_DISK_MARGIN,
      remedy: `free disk ${freePct}% below ${minFreePct}%`,
      culprit: "engine",
      measured: freePct,
      ceiling: minFreePct,
    });
  }
}

export function deriveStateDirFromDbPathCore(dbPath: string): string {
  const norm = dbPath.replace(/\\/g, "/");
  const priv = norm.lastIndexOf("/private/");
  if (priv > 0) return norm.slice(0, priv);
  const slash = norm.lastIndexOf("/");
  return slash > 0 ? norm.slice(0, slash) : ".";
}

export function buildJournalArchiveFilenameCore(fromSeq: number, toSeq: number): string {
  if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 0 || toSeq < fromSeq) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid archive seq range ${fromSeq}..${toSeq}`,
      culprit: "engine",
    });
  }
  return `journal-${String(fromSeq).padStart(16, "0")}-${String(toSeq).padStart(16, "0")}.json.zst`;
}

export function assertTopologySupportedCore(topologyMode: TopologyMode): void {
  if (topologyMode === "sharded") throw new UnimplementedError("topology_mode sharded");
}

export function isLiveDbPathCore(dbPath: string): boolean {
  const norm = dbPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
  return base === "capcli.db";
}

export function liveDbLockPathCore(dbPath: string): string {
  return `${deriveStateDirFromDbPathCore(dbPath)}/private/capcli.lock`;
}

export function assertMirrorNotFencedCore(fenced: boolean): void {
  if (fenced)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: "mirror fenced: this holder lost the mirror epoch; restart to re-claim before writing",
      culprit: "engine",
    });
}

export function assertMirrorWriteGateCore(fenced: boolean, mirrorSync: boolean, leaseArmed: boolean): void {
  assertMirrorNotFencedCore(fenced);
  if (mirrorSync && !leaseArmed)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: "mirror_sync is on and no verified mirror lease is bound to this store; refusing to write unfenced",
      culprit: "engine",
    });
}
