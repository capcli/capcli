import {
  ARCHIVE_MODES,
  type DecodeFail,
  DiagCode,
  type InstanceConfig,
  type JcsObject,
  type JcsValue,
  RUNTIME_ENVS,
  SIM_MODES,
  TOPOLOGY_MODES,
  assertClosedKeys,
  createCapcliError,
  fromEntries,
  isArrayOf,
  objectEntries,
  optBoolField,
  optStrField,
  parseJcs,
  reqBoolField,
  reqEnumField,
  reqObjectValueCore,
  reqStrField,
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

const modeField = <T extends string>(obj: JcsObject, key: string, modes: readonly T[], fail: DecodeFail): T =>
  reqEnumField(obj, key, modes, key, fail);

const parseEgressHosts = (name: string, egress_hosts: JcsValue | undefined, fail: DecodeFail): readonly string[] => {
  if (!isArrayOf(egress_hosts) || egress_hosts.length === 0) return fail(`endpoints.${name}.egress_hosts must be a non-empty array`);
  const hosts = egress_hosts.map((h) => {
    if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
      return fail(`endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
    return h.toLowerCase();
  });
  if (new Set(hosts).size !== hosts.length) fail(`endpoints.${name}.egress_hosts has duplicates`);
  return hosts;
};

const assertEndpointUrl = (name: string, baseUrl: string, hosts: readonly string[], allow_http: boolean, fail: DecodeFail): void => {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail(`endpoints.${name}.base_url ${JSON.stringify(baseUrl)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allow_http))
    fail(`endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) fail(`endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) fail(`endpoints.${name}.base_url host ${host} is not in egress_hosts`);
};

const parseEndpoint = (name: string, raw: JcsValue, fail: DecodeFail): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) fail(`invalid endpoint name ${JSON.stringify(name)}`);
  const v = reqObjectValueCore(raw, `endpoints.${name}`, fail);
  assertClosedKeys(v, ["base_url", "egress_hosts", "allow_http"], `endpoints.${name}`, fail, "field");
  const baseUrl = reqStrField(v, "base_url", `endpoints.${name}.base_url`, fail, { nonEmpty: true });
  const hosts = parseEgressHosts(name, v["egress_hosts"], fail);
  const allow_http = optBoolField(v, "allow_http", `endpoints.${name}.allow_http`, fail);
  assertEndpointUrl(name, baseUrl, hosts, allow_http === true, fail);
  return { base_url: baseUrl, egress_hosts: hosts, ...(allow_http === true ? { allow_http: true } : {}) };
};

const parseEndpoints = (raw: JcsValue | undefined, fail: DecodeFail): InstanceConfig["endpoints"] => {
  const obj = reqObjectValueCore(raw, "endpoints", fail);
  return fromEntries(objectEntries(obj).map(([k, v]) => [k, parseEndpoint(k, v, fail)]));
};

const parseVaultBackend = (raw: JcsValue | undefined, fail: DecodeFail): "plaintext" | "aes256gcm" => {
  const vault = reqObjectValueCore(raw, "vault", fail);
  assertClosedKeys(vault, ["backend"], "vault", fail, "field");
  const backend = vault["backend"];
  if (backend === "aes256gcm") return "aes256gcm";
  if (backend === "plaintext") return "plaintext";
  return fail(`invalid vault.backend ${JSON.stringify(backend)}; valid backends: aes256gcm, plaintext`);
};

const parseBundle = (raw: JcsValue | undefined, fail: DecodeFail): InstanceConfig["bundle"] => {
  if (raw === undefined) return undefined;
  const bundle = reqObjectValueCore(raw, "bundle", fail);
  assertClosedKeys(bundle, ["public_key", "require_signature"], "bundle", fail, "field");
  const publicKey = optStrField(bundle, "public_key", "bundle.public_key", fail, { nonEmpty: true });
  if (publicKey !== undefined && publicKey.trim().length === 0) fail("bundle.public_key must be a non-empty string");
  const requireSignature = optBoolField(bundle, "require_signature", "bundle.require_signature", fail);
  return {
    ...(publicKey !== undefined ? { public_key: publicKey.trim() } : {}),
    ...(requireSignature !== undefined ? { require_signature: requireSignature } : {}),
  };
};

const parseWorker = (raw: JcsValue | undefined, fail: DecodeFail): InstanceConfig["worker"] => {
  if (raw === undefined) return undefined;
  const worker = reqObjectValueCore(raw, "worker", fail);
  assertClosedKeys(worker, ["sandbox"], "worker", fail, "field");
  return { sandbox: reqEnumField(worker, "sandbox", ["required", "cooperative"], "worker.sandbox", fail) };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  const fail: DecodeFail = (msg: string): never => {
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
  const obj = reqObjectValueCore(parsed, "instance config", fail);
  assertClosedKeys(obj, TOP_KEYS, "instance config", fail, "field");
  const sim = reqObjectValueCore(obj["sim"], "sim", fail);
  assertClosedKeys(sim, ["mode"], "sim", fail, "field");
  const mirrorSync = reqBoolField(obj, "mirror_sync", "mirror_sync", fail);
  const maxWorkers = obj["max_workers"];
  if (typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64)
    fail(`max_workers must be an integer 1..64 (got ${JSON.stringify(maxWorkers)})`);
  const bundle = parseBundle(obj["bundle"], fail);
  const worker = parseWorker(obj["worker"], fail);
  return {
    env: modeField(obj, "env", RUNTIME_ENVS, fail),
    mirror_sync: mirrorSync,
    topology_mode: modeField(obj, "topology_mode", TOPOLOGY_MODES, fail),
    journal_archive_mode: modeField(obj, "journal_archive_mode", ARCHIVE_MODES, fail),
    sim: { mode: modeField(sim, "mode", SIM_MODES, fail) },
    endpoints: parseEndpoints(obj["endpoints"], fail),
    vault: { backend: parseVaultBackend(obj["vault"], fail) },
    ...(bundle === undefined ? {} : { bundle }),
    ...(worker === undefined ? {} : { worker }),
    max_workers: typeof maxWorkers === "number" ? maxWorkers : 1,
  };
}
