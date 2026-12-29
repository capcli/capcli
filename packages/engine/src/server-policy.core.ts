import type { ServerConfig } from "@capcli/protocol";
import {
  DiagCode,
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  createCapcliError,
  isAbsoluteBinPathCore,
  isBannedServerEnvKeyCore,
  isExtensionBinPathCore,
} from "@capcli/protocol";

const dataDirSegmentViolationCore = (segment: string): string | null => {
  if (segment.length === 0 || segment === ".") return "contains an empty or dot segment";
  if (segment === "..") return "escapes via ..";
  return null;
};

const dataDirShapeViolationCore = (dataDir: string): string | null => {
  if (dataDir.length === 0) return "is empty";
  if (dataDir.startsWith("/") || dataDir.startsWith("\\") || /^[a-zA-Z]:/.test(dataDir)) return "is absolute";
  if (dataDir.includes("\\")) return "contains backslash separators";
  if (dataDir.includes("\0")) return "contains NUL";
  return null;
};

const dataDirViolationCore = (serverId: string, dataDir: string, segments: readonly string[]): string | null => {
  const shapeViolation = dataDirShapeViolationCore(dataDir);
  if (shapeViolation !== null) return shapeViolation;
  for (const segment of segments) {
    const violation = dataDirSegmentViolationCore(segment);
    if (violation !== null) return violation;
  }
  if (segments[0] !== "private" || segments[1] !== "servers" || segments[2] !== serverId) return `is outside private/servers/${serverId}/`;
  if (segments.length !== 3) return `must equal private/servers/${serverId} exactly`;
  return null;
};

export const assertServerDataDirCore = (serverId: string, dataDir: string): readonly string[] => {
  const segments = dataDir.split("/");
  const why = dataDirViolationCore(serverId, dataDir, segments);
  if (why !== null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `servers[${serverId}].data_dir ${JSON.stringify(dataDir)} ${why}; must be private/servers/${serverId}`,
      culprit: "caller",
    });
  return segments;
};

interface ServerBinCmdInput {
  readonly binPath: string;
  readonly selfExe: string;
  readonly platform: string;
  readonly comspec?: string | undefined;
}

export const serverBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  const { binPath, selfExe, platform } = input;
  if (platform !== "win32") {
    if (binPath.endsWith(".js") || binPath.endsWith(".mjs")) return [selfExe, binPath];
    return [binPath];
  }
  const lower = binPath.toLowerCase();
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return [selfExe, binPath];
  if (lower.endsWith(".exe") || lower.endsWith(".com")) return [binPath];
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return [input.comspec ?? "cmd.exe", "/c", binPath];
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `server bin ${JSON.stringify(binPath)} is not executable on win32; use a .exe, .com, .cmd, .bat, .js, or .mjs bin`,
    culprit: "caller",
  });
};

export const serverDataDirCore = (stateDir: string, config: ServerConfig): string =>
  `${stateDir}/${assertServerDataDirCore(config.id, config.data_dir).join("/")}`;

export const serverBinPathCore = (stateDir: string, server: ServerConfig): string | null => {
  if (server.bin === undefined) return null;
  if (isAbsoluteBinPathCore(server.bin)) return server.bin;
  if (isExtensionBinPathCore(server.id, server.bin)) return `${stateDir}/${server.bin}`;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `server ${server.id} bin ${JSON.stringify(server.bin)} must be an absolute path or strictly inside private/extensions/${server.id}/; bare package specifiers are rejected`,
    culprit: "caller",
  });
};

const IO_ENV_KEYS: readonly string[] = ["CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN", WEBHOOK_ALLOW_PLAINTEXT_ENV];
const SVC_ENV_KEYS: readonly string[] = ["CAPCLI_BUNDLE_PUBKEY"];

const extraEnvAllowedCore = (kind: ServerConfig["kind"], upper: string): boolean =>
  upper === "PATH" ||
  ((kind === "io" || kind === "sql_view") && SVC_ENV_KEYS.includes(upper)) ||
  (kind === "io" && (upper.startsWith("CAPCLI_VAULT_") || upper.startsWith("CAPCLI_SECRET_") || IO_ENV_KEYS.includes(upper)));

export function envForServerKind(
  kind: ServerConfig["kind"],
  extraEnv: Readonly<Record<string, string>> | undefined,
  serverEnv?: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    const upper = key.toUpperCase();
    if (extraEnvAllowedCore(kind, upper)) out[upper] = value;
  }
  for (const [key, value] of Object.entries(serverEnv ?? {})) {
    if (isBannedServerEnvKeyCore(key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `server env key ${key} is banned`, culprit: "caller" });
    out[key] = value;
  }
  return out;
}

export interface ServerSpawnPolicy {
  readonly readOnlyPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly network: "none" | "host";
}

export function spawnPolicyForServerKind(kind: ServerConfig["kind"], stateDir: string, serverId: string): ServerSpawnPolicy {
  const priv = `${stateDir}/private`;
  const db = `${priv}/capcli.db`;
  const stateReads: readonly string[] = [db, `${db}-wal`, `${db}-shm`, `${priv}/instance.json`, `${stateDir}/public/bundles`];
  if (kind === "io") return { readOnlyPaths: stateReads, writePaths: [`${priv}/keys/vault.key`, `${priv}/vault`], network: "host" };
  if (kind === "sql_view") return { readOnlyPaths: stateReads, writePaths: [], network: "none" };
  const extensionPaths = {
    readOnlyPaths: [`${priv}/extensions/${serverId}`],
    writePaths: [`${priv}/servers/${serverId}`],
  };
  if (kind === "sink") return { ...extensionPaths, network: "host" };
  return { ...extensionPaths, network: "none" };
}
