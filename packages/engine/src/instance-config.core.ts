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
  contractFail,
  createCapcliError,
  fromEntries,
  isArrayOf,
  objectEntries,
  optBool,
  optInt,
  optStr,
  parseJcs,
  parseServerBinSpec,
  parseServerEnvSpec,
  parseUrl,
  reqBool,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObjValue,
} from "@capcli/protocol";
import { errMessageCore } from "./fault.core.js";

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

const parseEgressHosts = (name: string, egressHosts: JcsValue | undefined): readonly string[] => {
  if (!isArrayOf(egressHosts) || egressHosts.length === 0) return contractFail(`endpoints.${name}.egress_hosts must be a non-empty array`);
  const hosts = egressHosts.map((h) => {
    if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
      return contractFail(`endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
    return h.toLowerCase();
  });
  if (new Set(hosts).size !== hosts.length) contractFail(`endpoints.${name}.egress_hosts has duplicates`);
  return hosts;
};

const assertEndpointUrl = (name: string, baseUrl: string, hosts: readonly string[], allowHttp: boolean): void => {
  let url: ReturnType<typeof parseUrl>;
  try {
    url = parseUrl(baseUrl);
  } catch {
    contractFail(`endpoints.${name}.base_url ${JSON.stringify(baseUrl)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowHttp))
    contractFail(`endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) contractFail(`endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    contractFail(`endpoints.${name}.base_url host ${host} is not in egress_hosts`);
};

const parseEndpoint = (name: string, raw: JcsValue): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) contractFail(`invalid endpoint name ${JSON.stringify(name)}`);
  const v = reqObjValue(raw, `endpoints.${name}`);
  assertClosedKeys(v, ["base_url", "egress_hosts", "allow_http"], `endpoints.${name}`, { style: "field" });
  const baseUrl = reqNonEmptyStr(v, "base_url", { label: `endpoints.${name}.base_url` });
  const hosts = parseEgressHosts(name, v["egress_hosts"]);
  const allowHttp = optBool(v, "allow_http", { label: `endpoints.${name}.allow_http` });
  assertEndpointUrl(name, baseUrl, hosts, allowHttp === true);
  return { base_url: baseUrl, egress_hosts: hosts, ...(allowHttp === true ? { allow_http: true } : {}) };
};

const parseEndpoints = (raw: JcsValue | undefined): InstanceConfig["endpoints"] => {
  const obj = reqObjValue(raw, "endpoints");
  return fromEntries(objectEntries(obj).map(([k, v]) => [k, parseEndpoint(k, v)]));
};

const parseVaultBackend = (raw: JcsValue | undefined): VaultBackend => {
  const vault = reqObjValue(raw, "vault");
  assertClosedKeys(vault, ["backend"], "vault", { style: "field" });
  const backend = vault["backend"];
  if (backend === "aes256gcm") return "aes256gcm";
  if (backend === "plaintext") return "plaintext";
  return contractFail(`invalid vault.backend ${JSON.stringify(backend)}; valid backends: aes256gcm, plaintext`);
};

const parseBundle = (raw: JcsValue | undefined): InstanceConfig["bundle"] => {
  if (raw === undefined) return undefined;
  const bundle = reqObjValue(raw, "bundle");
  assertClosedKeys(bundle, ["public_key", "require_signature"], "bundle", { style: "field" });
  const publicKey = optStr(bundle, "public_key", { label: "bundle.public_key", nonEmpty: true });
  if (publicKey !== undefined && publicKey.trim().length === 0) contractFail("bundle.public_key must be a non-empty string");
  const requireSignature = optBool(bundle, "require_signature", { label: "bundle.require_signature" });
  return {
    ...(publicKey !== undefined ? { public_key: publicKey.trim() } : {}),
    ...(requireSignature !== undefined ? { require_signature: requireSignature } : {}),
  };
};

const parseWorker = (raw: JcsValue | undefined): InstanceConfig["worker"] => {
  if (raw === undefined) return undefined;
  const worker = reqObjValue(raw, "worker");
  assertClosedKeys(worker, ["sandbox"], "worker", { style: "field" });
  return { sandbox: reqEnum(worker, "sandbox", WORKER_SANDBOX_MODES, { label: "worker.sandbox" }) };
};

const SERVER_KINDS: readonly ServerKind[] = ["view", "sink", "io", "sql_view"];
const SERVER_ID_RE = /^[a-z][a-z0-9_-]*$/;
const parseServer = (raw: JcsValue, profile: string): ServerConfig => {
  const v = reqObjValue(raw, "servers[]");
  assertClosedKeys(
    v,
    ["id", "kind", "bin", "bin_sha256", "data_dir", "read_after_write", "max_restart_attempts", "max_mem_mb", "env", "uid", "gid"],
    "servers[]",
    { style: "field" },
  );
  const id = reqNonEmptyStr(v, "id", { label: "servers[].id" });
  if (!SERVER_ID_RE.test(id)) contractFail(`servers[].id ${JSON.stringify(id)} must match ${SERVER_ID_RE.source}`);
  const kind = reqEnum(v, "kind", SERVER_KINDS, { label: "servers[].kind" });
  const { bin, bin_sha256: binSha } = parseServerBinSpec(v, {
    id,
    kind,
    label: `servers[${id}]`,
    requireBinSha: profile === "isolated" || kind === "view" || kind === "sink",
    fail: contractFail,
  });
  const dataDir = reqNonEmptyStr(v, "data_dir", { label: "servers[].data_dir" });
  if (dataDir !== `private/servers/${id}`) contractFail(`servers[${id}].data_dir must equal private/servers/${id}`);
  const maxRestart = reqInt(v, "max_restart_attempts", {
    label: `servers[${id}].max_restart_attempts`,
    min: 0,
    max: 100,
    fail: contractFail,
  });
  const maxMemMb = optInt(v, "max_mem_mb", { label: `servers[${id}].max_mem_mb`, min: 1 });
  const uid = optInt(v, "uid", { label: `servers[${id}].uid`, min: 0 });
  const gid = optInt(v, "gid", { label: `servers[${id}].gid`, min: 0 });
  const env = parseServerEnvSpec(v, `servers[${id}]`, contractFail);
  const server: ServerConfig = {
    id,
    kind,
    data_dir: dataDir,
    read_after_write: reqBool(v, "read_after_write", { label: "servers[].read_after_write" }),
    max_restart_attempts: maxRestart,
  };
  return {
    ...server,
    ...(bin !== undefined ? { bin } : {}),
    ...(binSha !== undefined ? { bin_sha256: binSha } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(gid !== undefined ? { gid } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(maxMemMb !== undefined ? { max_mem_mb: maxMemMb } : {}),
  };
};

const parseServers = (raw: JcsValue | undefined, profile: string): readonly ServerConfig[] => {
  if (!isArrayOf(raw)) return contractFail("servers must be an array");
  const servers = raw.map((entry) => parseServer(entry, profile));
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.id)) contractFail(`duplicate servers[].id ${server.id}`);
    ids.add(server.id);
  }
  return servers;
};

const assembleInstanceConfig = (obj: JcsObject): InstanceConfig => {
  assertClosedKeys(obj, TOP_KEYS, "instance config", { style: "field" });
  const sim = reqObjValue(obj["sim"], "sim");
  assertClosedKeys(sim, ["mode"], "sim", { style: "field" });
  const mirrorSync = reqBool(obj, "mirror_sync", { label: "mirror_sync" });
  const maxWorkers = obj["max_workers"];
  if (typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64)
    contractFail(`max_workers must be an integer 1..64 (got ${JSON.stringify(maxWorkers)})`);
  const bundle = parseBundle(obj["bundle"]);
  const worker = parseWorker(obj["worker"]);
  const profile = reqEnum(obj, "profile", ["embedded", "isolated"] as const, { label: "profile" });
  return {
    env: reqEnum(obj, "env", RUNTIME_ENVS, { label: "env" }),
    profile,
    servers: parseServers(obj["servers"], profile),
    mirror_sync: mirrorSync,
    topology_mode: reqEnum(obj, "topology_mode", TOPOLOGY_MODES, { label: "topology_mode" }),
    journal_archive_mode: reqEnum(obj, "journal_archive_mode", ARCHIVE_MODES, { label: "journal_archive_mode" }),
    sim: { mode: reqEnum(sim, "mode", SIM_MODES, { label: "mode" }) },
    endpoints: parseEndpoints(obj["endpoints"]),
    vault: { backend: parseVaultBackend(obj["vault"]) },
    ...(bundle === undefined ? {} : { bundle }),
    ...(worker === undefined ? {} : { worker }),
    max_workers: typeof maxWorkers === "number" ? maxWorkers : 1,
  };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  const code = source === "instance.json" ? DiagCode.E_CONTRACT_VIOLATION : DiagCode.E_SCHEMA_DRIFT;
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    throw createCapcliError({ code, remedy: `${source}: invalid JSON: ${errMessageCore(err)}`, culprit: "caller" });
  }
  try {
    return assembleInstanceConfig(reqObjValue(parsed, "instance config"));
  } catch (err) {
    if (err instanceof CapcliDomainError && !err.diagnostic.remedy.startsWith(`${source}: `))
      throw createCapcliError({ code, remedy: `${source}: ${err.diagnostic.remedy}`, culprit: "caller" });
    throw err;
  }
}
