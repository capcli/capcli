import {
  ARCHIVE_MODES,
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type JcsValue,
  RUNTIME_ENVS,
  SIM_MODES,
  type ServerConfig,
  type ServerKind,
  TOPOLOGY_MODES,
  type WorkerSandboxMode,
  contractFail,
  createCapcliError,
  decodeStruct,
  errorMessageOfCore,
  fromEntries,
  isArrayOf,
  normalizeVaultBackendCore,
  objectEntries,
  parseJcs,
  parseServerBinSpec,
  parseServerEnvSpec,
  parseUrl,
} from "@capcli/protocol";

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const ENDPOINT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const WORKER_SANDBOX_MODES: readonly WorkerSandboxMode[] = ["required", "cooperative"];
const SERVER_KINDS: readonly ServerKind[] = ["view", "sink", "io", "sql_view"];
const SERVER_ID_RE = /^[a-z][a-z0-9_-]*$/;

const parseEndpoint = (name: string, raw: JcsValue): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) contractFail(`invalid endpoint name ${JSON.stringify(name)}`);
  const obj = decodeStruct(
    raw,
    {
      base_url: { kind: "string", non_empty: true },
      egress_hosts: {
        kind: "custom",
        decode: (value) => {
          if (!isArrayOf(value) || value.length === 0) return contractFail(`endpoints.${name}.egress_hosts must be a non-empty array`);
          const hosts = value.map((h) => {
            if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
              return contractFail(`endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
            return h.toLowerCase();
          });
          if (new Set(hosts).size !== hosts.length) contractFail(`endpoints.${name}.egress_hosts has duplicates`);
          return hosts;
        },
      },
      allow_http: { kind: "boolean", optional: true },
    },
    { label: `endpoints.${name}` },
  );
  let url: ReturnType<typeof parseUrl>;
  try {
    url = parseUrl(obj.base_url);
  } catch {
    return contractFail(`endpoints.${name}.base_url ${JSON.stringify(obj.base_url)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && obj.allow_http === true))
    contractFail(`endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) contractFail(`endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!obj.egress_hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    contractFail(`endpoints.${name}.base_url host ${host} is not in egress_hosts`);
  return { base_url: obj.base_url, egress_hosts: obj.egress_hosts, ...(obj.allow_http === true ? { allow_http: true } : {}) };
};

const parseServer = (raw: JcsValue, profile: string): ServerConfig => {
  const obj = decodeStruct(
    raw,
    {
      id: { kind: "string", non_empty: true },
      kind: { kind: "enum", values: SERVER_KINDS },
      bin: { kind: "jcs", optional: true },
      bin_sha256: { kind: "jcs", optional: true },
      data_dir: { kind: "string", non_empty: true },
      read_after_write: { kind: "boolean" },
      max_restart_attempts: { kind: "int", min: 0, max: 100 },
      max_mem_mb: { kind: "int", min: 1, optional: true },
      env: { kind: "jcs", optional: true },
      uid: { kind: "int", min: 0, optional: true },
      gid: { kind: "int", min: 0, optional: true },
    },
    { label: "servers[]" },
  );
  if (!SERVER_ID_RE.test(obj.id)) contractFail(`servers[].id ${JSON.stringify(obj.id)} must match ${SERVER_ID_RE.source}`);
  const rawObj: Record<string, JcsValue> = {
    ...(obj.bin !== undefined ? { bin: obj.bin } : {}),
    ...(obj.bin_sha256 !== undefined ? { bin_sha256: obj.bin_sha256 } : {}),
    ...(obj.env !== undefined ? { env: obj.env } : {}),
  };
  const { bin, bin_sha256: binSha } = parseServerBinSpec(rawObj, {
    id: obj.id,
    kind: obj.kind,
    label: `servers[${obj.id}]`,
    requireBinSha: profile === "isolated" || obj.kind === "view" || obj.kind === "sink",
    fail: contractFail,
  });
  if (obj.data_dir !== `private/servers/${obj.id}`) contractFail(`servers[${obj.id}].data_dir must equal private/servers/${obj.id}`);
  const env = parseServerEnvSpec(rawObj, `servers[${obj.id}]`, contractFail);
  return {
    id: obj.id,
    kind: obj.kind,
    data_dir: obj.data_dir,
    read_after_write: obj.read_after_write,
    max_restart_attempts: obj.max_restart_attempts,
    ...(bin !== undefined ? { bin } : {}),
    ...(binSha !== undefined ? { bin_sha256: binSha } : {}),
    ...(obj.uid !== undefined ? { uid: obj.uid } : {}),
    ...(obj.gid !== undefined ? { gid: obj.gid } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(obj.max_mem_mb !== undefined ? { max_mem_mb: obj.max_mem_mb } : {}),
  };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  const code = source === "instance.json" ? DiagCode.E_CONTRACT_VIOLATION : DiagCode.E_SCHEMA_DRIFT;
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    throw createCapcliError({ code, remedy: `${source}: invalid JSON: ${errorMessageOfCore(err)}`, culprit: "caller" });
  }
  try {
    const obj = decodeStruct(
      parsed,
      {
        env: { kind: "enum", values: RUNTIME_ENVS },
        profile: { kind: "enum", values: ["embedded", "isolated"] as const },
        servers: { kind: "array", items: { kind: "jcs" } },
        mirror_sync: { kind: "boolean" },
        topology_mode: { kind: "enum", values: TOPOLOGY_MODES },
        journal_archive_mode: { kind: "enum", values: ARCHIVE_MODES },
        sim: { kind: "struct", fields: { mode: { kind: "enum", values: SIM_MODES } } },
        endpoints: { kind: "record", values: { kind: "jcs" } },
        vault: {
          kind: "struct",
          fields: {
            backend: {
              kind: "custom",
              decode: (value) => normalizeVaultBackendCore(typeof value === "string" ? value : JSON.stringify(value), "vault.backend"),
            },
          },
        },
        bundle: {
          kind: "struct",
          optional: true,
          fields: {
            public_key: { kind: "string", optional: true, non_empty: true },
            require_signature: { kind: "boolean", optional: true },
          },
        },
        worker: {
          kind: "struct",
          optional: true,
          fields: { sandbox: { kind: "enum", values: WORKER_SANDBOX_MODES } },
        },
        max_workers: { kind: "int", min: 1, max: 64 },
      },
      { label: "instance config" },
    );
    const servers = obj.servers.map((entry) => parseServer(entry, obj.profile));
    const ids = new Set<string>();
    for (const server of servers) {
      if (ids.has(server.id)) contractFail(`duplicate servers[].id ${server.id}`);
      ids.add(server.id);
    }
    const bundle =
      obj.bundle === undefined
        ? undefined
        : {
            ...(obj.bundle.public_key !== undefined ? { public_key: obj.bundle.public_key.trim() } : {}),
            ...(obj.bundle.require_signature !== undefined ? { require_signature: obj.bundle.require_signature } : {}),
          };
    if (bundle?.public_key !== undefined && bundle.public_key.length === 0) contractFail("bundle.public_key must be a non-empty string");
    return {
      env: obj.env,
      profile: obj.profile,
      servers,
      mirror_sync: obj.mirror_sync,
      topology_mode: obj.topology_mode,
      journal_archive_mode: obj.journal_archive_mode,
      sim: obj.sim,
      endpoints: fromEntries(objectEntries(obj.endpoints).map(([k, v]) => [k, parseEndpoint(k, v)])),
      vault: obj.vault,
      ...(bundle === undefined ? {} : { bundle }),
      ...(obj.worker === undefined ? {} : { worker: obj.worker }),
      max_workers: obj.max_workers,
    };
  } catch (err) {
    if (err instanceof CapcliDomainError && !err.diagnostic.remedy.startsWith(`${source}: `))
      throw createCapcliError({ code, remedy: `${source}: ${err.diagnostic.remedy}`, culprit: "caller" });
    throw err;
  }
}
