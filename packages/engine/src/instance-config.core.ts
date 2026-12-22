import {
  ARCHIVE_MODES,
  type InstanceConfig,
  type JcsObject,
  type JcsValue,
  RUNTIME_ENVS,
  SIM_MODES,
  TOPOLOGY_MODES,
  createCapcliError,
  isJcsObject,
  parseJcs,
  pickOneOf,
} from "@capcli/protocol";

const TOP_KEYS: readonly string[] = [
  "env",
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

const fail = (source: string, msg: string): never => {
  throw createCapcliError(source === "instance.json" ? "E_CONTRACT_VIOLATION" : "E_SCHEMA_DRIFT", `${source}: ${msg}`, "caller");
};

const closedKeys = (obj: JcsObject, allowed: readonly string[], source: string, label: string): void => {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(source, `unknown ${label} field ${JSON.stringify(key)}`);
};

const reqObj = (raw: JcsValue | undefined, source: string, label: string): JcsObject => {
  if (!isJcsObject(raw)) return fail(source, `${label} must be an object`);
  return raw;
};

const modeField = <T extends string>(obj: JcsObject, key: string, modes: readonly T[], source: string): T => {
  const raw = obj[key];
  const hit = typeof raw === "string" ? pickOneOf(modes, raw) : undefined;
  if (hit === undefined) return fail(source, `invalid ${key} ${JSON.stringify(raw)}; valid values: ${modes.join("|")}`);
  return hit;
};

const parseEgressHosts = (name: string, egressHosts: JcsValue | undefined, source: string): readonly string[] => {
  if (!Array.isArray(egressHosts) || egressHosts.length === 0)
    return fail(source, `endpoints.${name}.egressHosts must be a non-empty array`);
  const hosts = egressHosts.map((h) => {
    if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
      return fail(source, `endpoints.${name}.egressHosts entry ${JSON.stringify(h)} is not a hostname`);
    return h.toLowerCase();
  });
  if (new Set(hosts).size !== hosts.length) fail(source, `endpoints.${name}.egressHosts has duplicates`);
  return hosts;
};

const assertEndpointUrl = (name: string, baseUrl: string, hosts: readonly string[], allowHttp: boolean, source: string): void => {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail(source, `endpoints.${name}.baseUrl ${JSON.stringify(baseUrl)} is not a valid URL`);
    return;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowHttp))
    fail(source, `endpoints.${name}.baseUrl must be https (http requires allowHttp: true)`);
  if (url.username.length > 0 || url.password.length > 0) fail(source, `endpoints.${name}.baseUrl must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    fail(source, `endpoints.${name}.baseUrl host ${host} is not in egressHosts`);
};

const parseEndpoint = (name: string, raw: JcsValue, source: string): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) fail(source, `invalid endpoint name ${JSON.stringify(name)}`);
  const v = reqObj(raw, source, `endpoints.${name}`);
  closedKeys(v, ["baseUrl", "egressHosts", "allowHttp"], source, `endpoints.${name}`);
  const baseUrl = v["baseUrl"];
  if (typeof baseUrl !== "string" || baseUrl.length === 0) return fail(source, `endpoints.${name}.baseUrl must be a non-empty string`);
  const hosts = parseEgressHosts(name, v["egressHosts"], source);
  if (v["allowHttp"] !== undefined && typeof v["allowHttp"] !== "boolean") fail(source, `endpoints.${name}.allowHttp must be boolean`);
  assertEndpointUrl(name, baseUrl, hosts, v["allowHttp"] === true, source);
  return { baseUrl, egressHosts: hosts, ...(v["allowHttp"] === true ? { allowHttp: true } : {}) };
};

const parseEndpoints = (raw: JcsValue | undefined, source: string): InstanceConfig["endpoints"] => {
  const obj = reqObj(raw, source, "endpoints");
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, parseEndpoint(k, v, source)]));
};

const parseVaultBackend = (raw: JcsValue | undefined, source: string): "plaintext" | "aes256gcm" => {
  const vault = reqObj(raw, source, "vault");
  closedKeys(vault, ["backend"], source, "vault");
  const backend = vault["backend"];
  if (backend === "aes256gcm") return "aes256gcm";
  if (backend === "plaintext" || backend === "env_or_host_store") return "plaintext";
  return fail(
    source,
    `invalid vault.backend ${JSON.stringify(backend)}; valid backends: aes256gcm, plaintext (legacy alias env_or_host_store)`,
  );
};

const parseBundle = (raw: JcsValue | undefined, source: string): InstanceConfig["bundle"] => {
  if (raw === undefined) return undefined;
  const bundle = reqObj(raw, source, "bundle");
  closedKeys(bundle, ["public_key", "require_signature"], source, "bundle");
  const publicKey = bundle["public_key"];
  const requireSignature = bundle["require_signature"];
  if (publicKey !== undefined && (typeof publicKey !== "string" || publicKey.trim().length === 0))
    fail(source, "bundle.public_key must be a non-empty string");
  if (requireSignature !== undefined && typeof requireSignature !== "boolean") fail(source, "bundle.require_signature must be boolean");
  return {
    ...(typeof publicKey === "string" ? { public_key: publicKey.trim() } : {}),
    ...(typeof requireSignature === "boolean" ? { require_signature: requireSignature } : {}),
  };
};

const parseWorker = (raw: JcsValue | undefined, source: string): InstanceConfig["worker"] => {
  if (raw === undefined) return undefined;
  const worker = reqObj(raw, source, "worker");
  closedKeys(worker, ["sandbox"], source, "worker");
  const sandbox = worker["sandbox"];
  if (sandbox !== "required" && sandbox !== "cooperative")
    return fail(source, `invalid worker.sandbox ${JSON.stringify(sandbox)}; valid values: required|cooperative`);
  return { sandbox };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    return fail(source, `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const obj = reqObj(parsed, source, "instance config");
  closedKeys(obj, TOP_KEYS, source, "instance config");
  const sim = reqObj(obj["sim"], source, "sim");
  closedKeys(sim, ["mode"], source, "sim");
  if (typeof obj["mirror_sync"] !== "boolean") fail(source, "mirror_sync must be boolean");
  const maxWorkers = obj["max_workers"];
  if (typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64)
    fail(source, `max_workers must be an integer 1..64 (got ${JSON.stringify(maxWorkers)})`);
  const bundle = parseBundle(obj["bundle"], source);
  const worker = parseWorker(obj["worker"], source);
  return {
    env: modeField(obj, "env", RUNTIME_ENVS, source),
    mirror_sync: obj["mirror_sync"] === true,
    topology_mode: modeField(obj, "topology_mode", TOPOLOGY_MODES, source),
    journal_archive_mode: modeField(obj, "journal_archive_mode", ARCHIVE_MODES, source),
    sim: { mode: modeField(sim, "mode", SIM_MODES, source) },
    endpoints: parseEndpoints(obj["endpoints"], source),
    vault: { backend: parseVaultBackend(obj["vault"], source) },
    ...(bundle === undefined ? {} : { bundle }),
    ...(worker === undefined ? {} : { worker }),
    max_workers: typeof maxWorkers === "number" ? maxWorkers : 1,
  };
}
