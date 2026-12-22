import {
  ARCHIVE_MODES,
  type InstanceConfig,
  type JcsValue,
  RUNTIME_ENVS,
  SIM_MODES,
  TOPOLOGY_MODES,
  createCapcliError,
  isJcsObject,
  parseJcs,
  pickOneOf,
} from "@capcli/protocol";

const isValidMaxWorkers = (value: JcsValue | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 64;

const parseEndpoints = (
  raw: JcsValue | undefined,
): Readonly<Record<string, { readonly baseUrl: string; readonly egressHosts: readonly string[]; readonly allowHttp?: boolean }>> => {
  if (!isJcsObject(raw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
  const endpoints: Record<string, { readonly baseUrl: string; readonly egressHosts: readonly string[]; readonly allowHttp?: boolean }> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isJcsObject(v) || typeof v["baseUrl"] !== "string" || !Array.isArray(v["egressHosts"])) {
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
    }
    if (!v["egressHosts"].every((h): h is string => typeof h === "string")) {
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
    }
    if (v["allowHttp"] !== undefined && typeof v["allowHttp"] !== "boolean") {
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
    }
    endpoints[k] = { baseUrl: v["baseUrl"], egressHosts: v["egressHosts"], ...(v["allowHttp"] === true ? { allowHttp: true } : {}) };
  }
  return endpoints;
};

const pickModeField = <T extends string>(obj: Readonly<Record<string, JcsValue>>, key: string, modes: readonly T[]): T | undefined => {
  const raw = obj[key];
  return typeof raw === "string" ? pickOneOf(modes, raw) : undefined;
};

const pickSimMode = (simObj: JcsValue | undefined): (typeof SIM_MODES)[number] | undefined =>
  isJcsObject(simObj) ? pickModeField(simObj, "mode", SIM_MODES) : undefined;

const corruptConfig = (): never => {
  throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
};

const parseVaultBackend = (vault: JcsValue | undefined): "env_or_host_store" | "aes256gcm" => {
  if (!isJcsObject(vault)) return corruptConfig();
  const backend = vault["backend"];
  if (backend !== "env_or_host_store" && backend !== "aes256gcm") return corruptConfig();
  return backend;
};

const parseBundleConfig = (
  bundle: JcsValue | undefined,
): { readonly public_key?: string; readonly require_signature?: boolean } | undefined => {
  if (bundle === undefined) return undefined;
  if (!isJcsObject(bundle)) return corruptConfig();
  const publicKey = bundle["public_key"];
  const requireSignature = bundle["require_signature"];
  if (publicKey !== undefined && (typeof publicKey !== "string" || publicKey.trim().length === 0)) return corruptConfig();
  if (requireSignature !== undefined && typeof requireSignature !== "boolean") return corruptConfig();
  return {
    ...(typeof publicKey === "string" ? { public_key: publicKey.trim() } : {}),
    ...(typeof requireSignature === "boolean" ? { require_signature: requireSignature } : {}),
  };
};

const parseWorkerSandbox = (worker: JcsValue | undefined): "required" | "cooperative" | undefined => {
  if (worker === undefined) return undefined;
  if (!isJcsObject(worker)) return corruptConfig();
  const sandbox = worker["sandbox"];
  if (sandbox !== "required" && sandbox !== "cooperative") return corruptConfig();
  return sandbox;
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string): InstanceConfig {
  const obj = parseJcs(instanceConfigJson);
  if (!isJcsObject(obj)) throw createCapcliError("E_SCHEMA_DRIFT", "instance config must be object", "engine");
  const env = pickModeField(obj, "env", RUNTIME_ENVS);
  const topology = pickModeField(obj, "topology_mode", TOPOLOGY_MODES);
  const archive = pickModeField(obj, "journal_archive_mode", ARCHIVE_MODES);
  const simMode = pickSimMode(obj["sim"]);
  const maxWorkers = obj["max_workers"];
  if (env === undefined || topology === undefined || archive === undefined || simMode === undefined) return corruptConfig();
  if (typeof obj["mirror_sync"] !== "boolean" || !isValidMaxWorkers(maxWorkers)) return corruptConfig();
  const sandbox = parseWorkerSandbox(obj["worker"]);
  const bundle = parseBundleConfig(obj["bundle"]);
  return {
    env,
    mirror_sync: obj["mirror_sync"],
    topology_mode: topology,
    journal_archive_mode: archive,
    sim: { mode: simMode },
    endpoints: parseEndpoints(obj["endpoints"]),
    vault: { backend: parseVaultBackend(obj["vault"]) },
    ...(bundle === undefined ? {} : { bundle }),
    ...(sandbox === undefined ? {} : { worker: { sandbox } }),
    max_workers: maxWorkers,
  };
}
