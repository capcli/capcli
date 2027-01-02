import { DiagCode, type ServerConfig, WEBHOOK_ALLOW_PLAINTEXT_ENV, failCore, isBannedServerEnvKeyCore, utf8Bytes } from "@capcli/protocol";

export const busSocketPath = (state_dir: string): string => `${state_dir}/private/bus.sock`;

export const busTokenPath = (state_dir: string): string => `${state_dir}/private/bus.token`;

export const chanSocketPath = (state_dir: string, server_id: string): string => `${state_dir}/private/servers/${server_id}/chan.sock`;

export const assertSocketPathFitsCore = (path: string, capBytes: number): void => {
  const bytes = utf8Bytes(path).byteLength;
  if (bytes > capBytes)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `unix socket path is ${bytes} bytes, over the ${capBytes}-byte cap: ${path}; use a shorter state dir (long macOS /var/folders tmp state dirs exceed the cap; place state under a short path such as /tmp)`,
      "caller",
    );
};

const dataDirSegmentViolationCore = (segment: string): string | null => {
  if (segment.length === 0 || segment === ".") return "contains an empty or dot segment";
  if (segment === "..") return "escapes via ..";
  return null;
};

const dataDirShapeViolationCore = (data_dir: string): string | null => {
  if (data_dir.length === 0) return "is empty";
  if (data_dir.startsWith("/") || data_dir.startsWith("\\") || /^[a-zA-Z]:/.test(data_dir)) return "is absolute";
  if (data_dir.includes("\\")) return "contains backslash separators";
  if (data_dir.includes("\0")) return "contains NUL";
  return null;
};

const dataDirViolationCore = (server_id: string, data_dir: string, segments: readonly string[]): string | null => {
  const shapeViolation = dataDirShapeViolationCore(data_dir);
  if (shapeViolation !== null) return shapeViolation;
  for (const segment of segments) {
    const violation = dataDirSegmentViolationCore(segment);
    if (violation !== null) return violation;
  }
  if (segments[0] !== "private" || segments[1] !== "servers" || segments[2] !== server_id)
    return `is outside private/servers/${server_id}/`;
  if (segments.length !== 3) return `must equal private/servers/${server_id} exactly`;
  return null;
};

export const assertServerDataDirCore = (server_id: string, data_dir: string): readonly string[] => {
  const segments = data_dir.split("/");
  const why = dataDirViolationCore(server_id, data_dir, segments);
  if (why !== null)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `servers[${server_id}].data_dir ${JSON.stringify(data_dir)} ${why}; must be private/servers/${server_id}`,
      "caller",
    );
  return segments;
};

export interface ServerBinStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
}

export interface ServerBinCmdInput {
  readonly bin_path: string;
  readonly self_exe: string;
  readonly platform: string;
  readonly comspec?: string | undefined;
  readonly server_id?: string | undefined;
  readonly stat?: ServerBinStat | null | undefined;
}

const assertServerBinStatCore = (input: ServerBinCmdInput): void => {
  const { bin_path, stat } = input;
  if (stat === undefined) return;
  const label = input.server_id === undefined ? "server" : `server ${input.server_id}`;
  if (stat === null) failCore(DiagCode.E_IO_UPSTREAM, `${label} bin not found: ${bin_path}`, "caller", { retryable: true });
  if (stat.isSymbolicLink || !stat.isFile)
    failCore(DiagCode.E_CONTRACT_VIOLATION, `${label} bin must be a regular non-symlink file: ${bin_path}`, "caller");
};

const isJsBinCore = (bin_path: string): boolean => bin_path.endsWith(".js") || bin_path.endsWith(".mjs");

const posixServerBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  const { bin_path, self_exe } = input;
  if (isJsBinCore(bin_path)) return [self_exe, bin_path];
  if (input.stat !== undefined && input.stat !== null && (input.stat.mode & 0o111) === 0)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `server bin ${JSON.stringify(bin_path)} is not executable; chmod +x it or use a .js or .mjs bin`,
      "caller",
    );
  return [bin_path];
};

const winServerBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  const { bin_path, self_exe } = input;
  const lower = bin_path.toLowerCase();
  if (isJsBinCore(lower)) return [self_exe, bin_path];
  if (lower.endsWith(".exe") || lower.endsWith(".com")) return [bin_path];
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return [input.comspec ?? "cmd.exe", "/c", bin_path];
  failCore(
    DiagCode.E_CONTRACT_VIOLATION,
    `server bin ${JSON.stringify(bin_path)} is not executable on win32; use a .exe, .com, .cmd, .bat, .js, or .mjs bin`,
    "caller",
  );
};

export const serverBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  assertServerBinStatCore(input);
  return input.platform === "win32" ? winServerBinCmdCore(input) : posixServerBinCmdCore(input);
};

export const serverDataDirCore = (state_dir: string, config: ServerConfig): string =>
  `${state_dir}/${assertServerDataDirCore(config.id, config.data_dir).join("/")}`;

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
    if (isBannedServerEnvKeyCore(key)) failCore(DiagCode.E_CONTRACT_VIOLATION, `server env key ${key} is banned`, "caller");
    out[key] = value;
  }
  return out;
}

interface ServerSpawnPolicy {
  readonly readOnlyPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly network: "none" | "host";
}

export function spawnPolicyForServerKind(kind: ServerConfig["kind"], state_dir: string, server_id: string): ServerSpawnPolicy {
  const priv = `${state_dir}/private`;
  const db = `${priv}/capcli.db`;
  const stateReads: readonly string[] = [db, `${db}-wal`, `${db}-shm`, `${priv}/instance.json`, `${state_dir}/public/bundles`];
  if (kind === "io") return { readOnlyPaths: stateReads, writePaths: [`${priv}/keys/vault.key`, `${priv}/vault`], network: "host" };
  if (kind === "sql_view") return { readOnlyPaths: stateReads, writePaths: [], network: "none" };
  const extensionPaths = {
    readOnlyPaths: [`${priv}/extensions/${server_id}`],
    writePaths: [`${priv}/servers/${server_id}`],
  };
  if (kind === "sink") return { ...extensionPaths, network: "host" };
  return { ...extensionPaths, network: "none" };
}
