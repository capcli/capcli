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
  reqObjectValue,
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

const fail = (source: string, msg: string): never => {
  throw createCapcliError({
    code: source === "instance.json" ? DiagCode.E_CONTRACT_VIOLATION : DiagCode.E_SCHEMA_DRIFT,
    remedy: `${source}: ${msg}`,
    culprit: "caller",
  });
};

const srcFail =
  (source: string): DecodeFail =>
  (msg: string): never =>
    fail(source, msg);

const reqObj = (raw: JcsValue | undefined, source: string, label: string): JcsObject => reqObjectValue(raw, label, srcFail(source));

const modeField = <T extends string>(obj: JcsObject, key: string, modes: readonly T[], source: string): T =>
  reqEnumField(obj, key, modes, key, srcFail(source));

const parseEgressHosts = (name: string, egress_hosts: JcsValue | undefined, source: string): readonly string[] => {
  if (!isArrayOf(egress_hosts) || egress_hosts.length === 0)
    return fail(source, `endpoints.${name}.egress_hosts must be a non-empty array`);
  const hosts = egress_hosts.map((h) => {
    if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
      return fail(source, `endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
    return h.toLowerCase();
  });
  if (new Set(hosts).size !== hosts.length) fail(source, `endpoints.${name}.egress_hosts has duplicates`);
  return hosts;
};

const assertEndpointUrl = (name: string, baseUrl: string, hosts: readonly string[], allow_http: boolean, source: string): void => {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail(source, `endpoints.${name}.base_url ${JSON.stringify(baseUrl)} is not a valid URL`);
    return;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allow_http))
    fail(source, `endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) fail(source, `endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    fail(source, `endpoints.${name}.base_url host ${host} is not in egress_hosts`);
};

const parseEndpoint = (name: string, raw: JcsValue, source: string): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) fail(source, `invalid endpoint name ${JSON.stringify(name)}`);
  const v = reqObj(raw, source, `endpoints.${name}`);
  assertClosedKeys(v, ["base_url", "egress_hosts", "allow_http"], `endpoints.${name}`, srcFail(source), "field");
  const baseUrl = reqStrField(v, "base_url", `endpoints.${name}.base_url`, srcFail(source), { nonEmpty: true });
  const hosts = parseEgressHosts(name, v["egress_hosts"], source);
  const allow_http = optBoolField(v, "allow_http", `endpoints.${name}.allow_http`, srcFail(source));
  assertEndpointUrl(name, baseUrl, hosts, allow_http === true, source);
  return { base_url: baseUrl, egress_hosts: hosts, ...(allow_http === true ? { allow_http: true } : {}) };
};

const parseEndpoints = (raw: JcsValue | undefined, source: string): InstanceConfig["endpoints"] => {
  const obj = reqObj(raw, source, "endpoints");
  return fromEntries(objectEntries(obj).map(([k, v]) => [k, parseEndpoint(k, v, source)]));
};

const parseVaultBackend = (raw: JcsValue | undefined, source: string): "plaintext" | "aes256gcm" => {
  const vault = reqObj(raw, source, "vault");
  assertClosedKeys(vault, ["backend"], "vault", srcFail(source), "field");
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
  assertClosedKeys(bundle, ["public_key", "require_signature"], "bundle", srcFail(source), "field");
  const publicKey = optStrField(bundle, "public_key", "bundle.public_key", srcFail(source), { nonEmpty: true });
  if (publicKey !== undefined && publicKey.trim().length === 0) fail(source, "bundle.public_key must be a non-empty string");
  const requireSignature = optBoolField(bundle, "require_signature", "bundle.require_signature", srcFail(source));
  return {
    ...(publicKey !== undefined ? { public_key: publicKey.trim() } : {}),
    ...(requireSignature !== undefined ? { require_signature: requireSignature } : {}),
  };
};

const parseWorker = (raw: JcsValue | undefined, source: string): InstanceConfig["worker"] => {
  if (raw === undefined) return undefined;
  const worker = reqObj(raw, source, "worker");
  assertClosedKeys(worker, ["sandbox"], "worker", srcFail(source), "field");
  return { sandbox: reqEnumField(worker, "sandbox", ["required", "cooperative"], "worker.sandbox", srcFail(source)) };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    return fail(source, `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const obj = reqObj(parsed, source, "instance config");
  assertClosedKeys(obj, TOP_KEYS, "instance config", srcFail(source), "field");
  const sim = reqObj(obj["sim"], source, "sim");
  assertClosedKeys(sim, ["mode"], "sim", srcFail(source), "field");
  const mirrorSync = reqBoolField(obj, "mirror_sync", "mirror_sync", srcFail(source));
  const maxWorkers = obj["max_workers"];
  if (typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64)
    fail(source, `max_workers must be an integer 1..64 (got ${JSON.stringify(maxWorkers)})`);
  const bundle = parseBundle(obj["bundle"], source);
  const worker = parseWorker(obj["worker"], source);
  return {
    env: modeField(obj, "env", RUNTIME_ENVS, source),
    mirror_sync: mirrorSync,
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
