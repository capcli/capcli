import {
  ARCHIVE_MODES,
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type JcsObject,
  type JcsValue,
  RUNTIME_ENVS,
  SIM_MODES,
  type ServerConfig,
  type ServerKind,
  TOPOLOGY_MODES,
  type VaultBackend,
  type WorkerSandboxMode,
  assertClosedKeys,
  createCapcliError,
  fromEntries,
  isArrayOf,
  objectEntries,
  optBoolField,
  optIntField,
  optStrField,
  parseJcs,
  parseUrl,
  reqBoolField,
  reqEnumField,
  reqObjectValueCore,
  reqStrField,
} from "@capcli/protocol";

const TOP_KEYS: readonly string[] = [
  "env",
  "profile",
  "servers",
  "mirror_sync",
  "topology_mode",
  "journal_archive_mode",
  "sim",
  "endpoints",
  "vault",
  "bundle",
  "worker",
  "max_workers",
];
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const ENDPOINT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const WORKER_SANDBOX_MODES: readonly WorkerSandboxMode[] = ["required", "cooperative"];

type ConfigFail = (msg: string) => never;

const modeField = <T extends string>(obj: JcsObject, key: string, modes: readonly T[]): T => reqEnumField(obj, key, modes, key);

const parseEgressHosts = (name: string, egressHosts: JcsValue | undefined, fail: ConfigFail): readonly string[] => {
  if (!isArrayOf(egressHosts) || egressHosts.length === 0) return fail(`endpoints.${name}.egress_hosts must be a non-empty array`);
  const hosts = egressHosts.map((h) => {
    if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
      return fail(`endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
    return h.toLowerCase();
  });
  if (new Set(hosts).size !== hosts.length) fail(`endpoints.${name}.egress_hosts has duplicates`);
  return hosts;
};

const assertEndpointUrl = (name: string, baseUrl: string, hosts: readonly string[], allowHttp: boolean, fail: ConfigFail): void => {
  let url: ReturnType<typeof parseUrl>;
  try {
    url = parseUrl(baseUrl);
  } catch {
    fail(`endpoints.${name}.base_url ${JSON.stringify(baseUrl)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowHttp))
    fail(`endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) fail(`endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) fail(`endpoints.${name}.base_url host ${host} is not in egress_hosts`);
};

const parseEndpoint = (name: string, raw: JcsValue, fail: ConfigFail): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) fail(`invalid endpoint name ${JSON.stringify(name)}`);
  const v = reqObjectValueCore(raw, `endpoints.${name}`);
  assertClosedKeys(v, ["base_url", "egress_hosts", "allow_http"], `endpoints.${name}`, { style: "field" });
  const baseUrl = reqStrField(v, "base_url", `endpoints.${name}.base_url`, { nonEmpty: true });
  const hosts = parseEgressHosts(name, v["egress_hosts"], fail);
  const allowHttp = optBoolField(v, "allow_http", `endpoints.${name}.allow_http`);
  assertEndpointUrl(name, baseUrl, hosts, allowHttp === true, fail);
  return { base_url: baseUrl, egress_hosts: hosts, ...(allowHttp === true ? { allow_http: true } : {}) };
};

const parseEndpoints = (raw: JcsValue | undefined, fail: ConfigFail): InstanceConfig["endpoints"] => {
  const obj = reqObjectValueCore(raw, "endpoints");
  return fromEntries(objectEntries(obj).map(([k, v]) => [k, parseEndpoint(k, v, fail)]));
};

const parseVaultBackend = (raw: JcsValue | undefined, fail: ConfigFail): VaultBackend => {
  const vault = reqObjectValueCore(raw, "vault");
  assertClosedKeys(vault, ["backend"], "vault", { style: "field" });
  const backend = vault["backend"];
  if (backend === "aes256gcm") return "aes256gcm";
  if (backend === "plaintext") return "plaintext";
  return fail(`invalid vault.backend ${JSON.stringify(backend)}; valid backends: aes256gcm, plaintext`);
};

const parseBundle = (raw: JcsValue | undefined, fail: ConfigFail): InstanceConfig["bundle"] => {
  if (raw === undefined) return undefined;
  const bundle = reqObjectValueCore(raw, "bundle");
  assertClosedKeys(bundle, ["public_key", "require_signature"], "bundle", { style: "field" });
  const publicKey = optStrField(bundle, "public_key", "bundle.public_key", { nonEmpty: true });
  if (publicKey !== undefined && publicKey.trim().length === 0) fail("bundle.public_key must be a non-empty string");
  const requireSignature = optBoolField(bundle, "require_signature", "bundle.require_signature");
  return {
    ...(publicKey !== undefined ? { public_key: publicKey.trim() } : {}),
    ...(requireSignature !== undefined ? { require_signature: requireSignature } : {}),
  };
};

const parseWorker = (raw: JcsValue | undefined): InstanceConfig["worker"] => {
  if (raw === undefined) return undefined;
  const worker = reqObjectValueCore(raw, "worker");
  assertClosedKeys(worker, ["sandbox"], "worker", { style: "field" });
  return { sandbox: reqEnumField(worker, "sandbox", WORKER_SANDBOX_MODES, "worker.sandbox") };
};

const SERVER_KINDS: readonly ServerKind[] = ["view", "sink", "io", "sql_view"];
const SERVER_ID_RE = /^[a-z][a-z0-9_-]*$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BANNED_ENV_PREFIXES: readonly string[] = ["CAPCLI_", "LD_", "DYLD_", "BUN_", "NODE_OPTIONS"];
const BANNED_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "TEMP",
  "TMP",
];

export const isBannedServerEnvKeyCore = (key: string): boolean => {
  const upper = key.toUpperCase();
  return BANNED_ENV_KEYS.includes(upper) || BANNED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
};

export const isAbsoluteBinPathCore = (bin: string): boolean => bin.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(bin) || bin.startsWith("\\\\");

export const isExtensionBinPathCore = (serverId: string, bin: string): boolean => {
  if (bin.includes("\\") || bin.includes("\0")) return false;
  const segments = bin.split("/");
  if (segments.length < 4) return false;
  if (segments[0] !== "private" || segments[1] !== "extensions" || segments[2] !== serverId) return false;
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
};

const assertServerBinPresence = (
  bin: string | undefined,
  binSha: string | undefined,
  id: string,
  kind: ServerKind,
  fail: ConfigFail,
): void => {
  if ((kind === "view" || kind === "sink") && bin === undefined) fail(`servers[${id}].bin is required for kind ${kind}`);
  if (bin === undefined && binSha !== undefined) fail(`servers[${id}].bin_sha256 requires bin`);
};

const assertServerBinPath = (
  bin: string,
  binSha: string | undefined,
  id: string,
  kind: ServerKind,
  profile: string,
  fail: ConfigFail,
): void => {
  if (bin.includes("\0")) fail(`servers[${id}].bin must not contain NUL`);
  if (!isAbsoluteBinPathCore(bin) && !isExtensionBinPathCore(id, bin))
    fail(
      `servers[${id}].bin ${JSON.stringify(bin)} must be an absolute path or strictly inside private/extensions/${id}/; bare package specifiers are rejected`,
    );
  if ((profile === "isolated" || kind === "view" || kind === "sink") && binSha === undefined)
    fail(`servers[${id}].bin requires bin_sha256 under profile isolated and for kind view|sink`);
};

const parseServerBin = (
  v: JcsObject,
  id: string,
  kind: ServerKind,
  profile: string,
  fail: ConfigFail,
): { readonly bin?: string; readonly binSha?: string } => {
  const bin = optStrField(v, "bin", "servers[].bin", { nonEmpty: true });
  const binSha = optStrField(v, "bin_sha256", "servers[].bin_sha256", { nonEmpty: true });
  if (binSha !== undefined && !SHA256_HEX_RE.test(binSha)) fail(`servers[${id}].bin_sha256 must be 64 lowercase hex chars`);
  assertServerBinPresence(bin, binSha, id, kind, fail);
  if (bin !== undefined) assertServerBinPath(bin, binSha, id, kind, profile, fail);
  return { ...(bin !== undefined ? { bin } : {}), ...(binSha !== undefined ? { binSha } : {}) };
};

const parseMaxRestartAttempts = (v: JcsObject, id: string, fail: ConfigFail): number => {
  const maxRestart = v["max_restart_attempts"];
  if (typeof maxRestart !== "number" || !Number.isInteger(maxRestart) || maxRestart < 0 || maxRestart > 100)
    return fail(`servers[${id}].max_restart_attempts must be an integer 0..100`);
  return maxRestart;
};

const parseServerEnv = (v: JcsObject, id: string, fail: ConfigFail): Readonly<Record<string, string>> | undefined => {
  const raw = v["env"];
  if (raw === undefined) return undefined;
  const obj = reqObjectValueCore(raw, `servers[${id}].env`);
  const env: Record<string, string> = {};
  for (const [key, value] of objectEntries(obj)) {
    if (!ENV_KEY_RE.test(key)) fail(`servers[${id}].env key ${JSON.stringify(key)} is not a valid environment variable name`);
    if (isBannedServerEnvKeyCore(key)) fail(`servers[${id}].env key ${key} is banned`);
    if (typeof value !== "string") return fail(`servers[${id}].env.${key} must be a string`);
    env[key] = value;
  }
  return env;
};

const parseServer = (raw: JcsValue, profile: string, fail: ConfigFail): ServerConfig => {
  const v = reqObjectValueCore(raw, "servers[]");
  assertClosedKeys(
    v,
    ["id", "kind", "bin", "bin_sha256", "data_dir", "read_after_write", "max_restart_attempts", "max_mem_mb", "env", "uid", "gid"],
    "servers[]",
    { style: "field" },
  );
  const id = reqStrField(v, "id", "servers[].id", { nonEmpty: true });
  if (!SERVER_ID_RE.test(id)) fail(`servers[].id ${JSON.stringify(id)} must match ${SERVER_ID_RE.source}`);
  const kind = reqEnumField(v, "kind", SERVER_KINDS, "servers[].kind");
  const { bin, binSha } = parseServerBin(v, id, kind, profile, fail);
  const dataDir = reqStrField(v, "data_dir", "servers[].data_dir", { nonEmpty: true });
  if (dataDir !== `private/servers/${id}`) fail(`servers[${id}].data_dir must equal private/servers/${id}`);
  const maxRestart = parseMaxRestartAttempts(v, id, fail);
  const maxMemMb = optIntField(v, "max_mem_mb", `servers[${id}].max_mem_mb`, 1);
  const uid = optIntField(v, "uid", `servers[${id}].uid`, 0);
  const gid = optIntField(v, "gid", `servers[${id}].gid`, 0);
  const env = parseServerEnv(v, id, fail);
  return {
    id,
    kind,
    ...(bin !== undefined ? { bin } : {}),
    ...(binSha !== undefined ? { bin_sha256: binSha } : {}),
    data_dir: dataDir,
    read_after_write: reqBoolField(v, "read_after_write", "servers[].read_after_write"),
    max_restart_attempts: maxRestart,
    ...(maxMemMb !== undefined ? { max_mem_mb: maxMemMb } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(gid !== undefined ? { gid } : {}),
  };
};

const parseServers = (raw: JcsValue | undefined, profile: string, fail: ConfigFail): readonly ServerConfig[] => {
  if (!isArrayOf(raw)) return fail("servers must be an array");
  const servers = raw.map((entry) => parseServer(entry, profile, fail));
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.id)) fail(`duplicate servers[].id ${server.id}`);
    ids.add(server.id);
  }
  return servers;
};

const assembleInstanceConfig = (obj: JcsObject, fail: ConfigFail): InstanceConfig => {
  assertClosedKeys(obj, TOP_KEYS, "instance config", { style: "field" });
  const sim = reqObjectValueCore(obj["sim"], "sim");
  assertClosedKeys(sim, ["mode"], "sim", { style: "field" });
  const mirrorSync = reqBoolField(obj, "mirror_sync", "mirror_sync");
  const maxWorkers = obj["max_workers"];
  if (typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64)
    fail(`max_workers must be an integer 1..64 (got ${JSON.stringify(maxWorkers)})`);
  const bundle = parseBundle(obj["bundle"], fail);
  const worker = parseWorker(obj["worker"]);
  const profile = reqEnumField(obj, "profile", ["embedded", "isolated"] as const, "profile");
  return {
    env: modeField(obj, "env", RUNTIME_ENVS),
    profile,
    servers: parseServers(obj["servers"], profile, fail),
    mirror_sync: mirrorSync,
    topology_mode: modeField(obj, "topology_mode", TOPOLOGY_MODES),
    journal_archive_mode: modeField(obj, "journal_archive_mode", ARCHIVE_MODES),
    sim: { mode: modeField(sim, "mode", SIM_MODES) },
    endpoints: parseEndpoints(obj["endpoints"], fail),
    vault: { backend: parseVaultBackend(obj["vault"], fail) },
    ...(bundle === undefined ? {} : { bundle }),
    ...(worker === undefined ? {} : { worker }),
    max_workers: typeof maxWorkers === "number" ? maxWorkers : 1,
  };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  const fail: ConfigFail = (msg: string): never => {
    throw createCapcliError({
      code: source === "instance.json" ? DiagCode.E_CONTRACT_VIOLATION : DiagCode.E_SCHEMA_DRIFT,
      remedy: `${source}: ${msg}`,
      culprit: "caller",
    });
  };
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    return fail(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return assembleInstanceConfig(reqObjectValueCore(parsed, "instance config"), fail);
  } catch (err) {
    if (err instanceof CapcliDomainError && !err.diagnostic.remedy.startsWith(`${source}: `)) return fail(err.diagnostic.remedy);
    throw err;
  }
}
