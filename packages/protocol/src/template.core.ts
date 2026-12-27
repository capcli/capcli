import { assertClosedKeys } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { ENTITY_ID_RE, SHA256_HEX_RE, hasCtrlChar } from "./ids.core.js";
import { isArrayOf, isJcsObject } from "./object.core.js";
import { assertSafeRelativePath, isPortableRelativePathCore, pathFoldKeyCore } from "./path.core.js";
import type { InitTemplateManifest, TemplateServerSpec } from "./template.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export { INIT_PROFILES } from "./enums.core.js";

const MANIFEST_KEYS: readonly string[] = ["version", "name", "description", "view_providers", "files", "files_sha256", "servers"];
const SERVER_KEYS: readonly string[] = ["id", "kind", "bin", "bin_sha256", "read_after_write", "max_restart_attempts", "max_mem_mb", "env"];
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_BANNED_PREFIXES: readonly string[] = ["CAPCLI_", "LD_", "DYLD_", "BUN_", "NODE_OPTIONS"];
const ENV_BANNED_KEYS: readonly string[] = ["PATH", "HOME", "SHELL", "USER", "LOGNAME", "TMPDIR"];
const MAX_MEM_MB = Math.floor(Number.MAX_SAFE_INTEGER / 1_048_576);

const fail = (message: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller" });
};

const reqManifestStr = (rec: JcsObject, key: string, label: string): string => {
  const value = rec[key];
  if (typeof value !== "string" || value.length === 0 || hasCtrlChar(value)) return fail(`${label} must be a non-empty string`);
  return value;
};

const optSha256 = (rec: JcsObject, key: string, label: string): string | undefined => {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) return fail(`${label} must be a 64-char lowercase hex sha256`);
  return value;
};

const parseTemplatePath = (raw: JcsValue | undefined, label: string): string => {
  if (typeof raw !== "string" || raw.length === 0) return fail(`${label} must be a non-empty relative path string`);
  const clean = assertSafeRelativePath(raw);
  if (!isPortableRelativePathCore(clean)) return fail(`${label} is not a portable relative path: ${JSON.stringify(raw)}`);
  return clean;
};

const parseFiles = (rec: JcsObject): readonly string[] => {
  const raw = rec["files"];
  if (!isArrayOf(raw)) return fail("template manifest files must be an array of relative path strings");
  const files = raw.map((entry, idx) => parseTemplatePath(entry, `template manifest files[${idx}]`));
  const seen = new Set<string>();
  for (const file of files) {
    const folded = pathFoldKeyCore(file);
    if (seen.has(folded)) return fail(`template manifest files has duplicate path ${JSON.stringify(file)}`);
    seen.add(folded);
  }
  return Object.freeze(files);
};

const parseFilesSha256 = (rec: JcsObject, files: readonly string[]): Readonly<Record<string, string>> | undefined => {
  const raw = rec["files_sha256"];
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return fail("template manifest files_sha256 must be an object mapping file paths to sha256 digests");
  const out: Record<string, string> = {};
  for (const [path, digest] of Object.entries(raw)) {
    const clean = parseTemplatePath(path, "template manifest files_sha256 key");
    if (!files.includes(clean)) return fail(`template manifest files_sha256 key ${JSON.stringify(path)} is not listed in files`);
    if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest))
      return fail(`template manifest files_sha256[${JSON.stringify(path)}] must be a 64-char lowercase hex sha256`);
    if (Object.hasOwn(out, clean)) return fail(`template manifest files_sha256 has duplicate path ${JSON.stringify(clean)}`);
    out[clean] = digest;
  }
  return Object.freeze(out);
};

const parseViewProviders = (rec: JcsObject): readonly string[] | undefined => {
  const raw = rec["view_providers"];
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw)) return fail("template manifest view_providers must be an array of provider ids");
  const providers = raw.map((entry, idx) => {
    if (typeof entry !== "string" || !ENTITY_ID_RE.test(entry))
      return fail(`template manifest view_providers[${idx}] must be a provider id`);
    return entry;
  });
  if (new Set(providers).size !== providers.length) return fail("template manifest view_providers has duplicate ids");
  return Object.freeze(providers);
};

const parseServerEnv = (rec: JcsObject, label: string): Readonly<Record<string, string>> | undefined => {
  const raw = rec["env"];
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return fail(`${label}.env must be an object mapping env names to strings`);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY_RE.test(key)) return fail(`${label}.env has invalid env name ${JSON.stringify(key)}`);
    if (ENV_BANNED_KEYS.includes(key) || ENV_BANNED_PREFIXES.some((prefix) => key.startsWith(prefix)))
      return fail(`${label}.env key ${JSON.stringify(key)} is banned`);
    if (typeof value !== "string" || hasCtrlChar(value)) return fail(`${label}.env[${JSON.stringify(key)}] must be a string`);
    out[key] = value;
  }
  return Object.freeze(out);
};

interface TemplateServerIdentity {
  readonly id: string;
  readonly kind: "view" | "sink";
}

const parseServerIdentity = (raw: JcsObject, label: string): TemplateServerIdentity => {
  const id = reqManifestStr(raw, "id", `${label}.id`);
  if (!ENTITY_ID_RE.test(id)) return fail(`${label}.id must be a server id`);
  const kindRaw = raw["kind"];
  if (kindRaw !== "view" && kindRaw !== "sink") return fail(`${label}.kind must be "view" or "sink"`);
  return { id, kind: kindRaw };
};

interface TemplateServerBin {
  readonly bin: string;
  readonly binSha256: string | undefined;
}

const parseServerBin = (raw: JcsObject, id: string, label: string): TemplateServerBin => {
  const bin = parseTemplatePath(raw["bin"], `${label}.bin`);
  const binPrefix = `private/extensions/${id}/`;
  if (!bin.startsWith(binPrefix) || bin.length === binPrefix.length)
    return fail(`${label}.bin must be inside ${JSON.stringify(binPrefix)}`);
  return { bin, binSha256: optSha256(raw, "bin_sha256", `${label}.bin_sha256`) };
};

interface TemplateServerLimits {
  readonly readAfterWrite: boolean;
  readonly maxRestart: number;
  readonly maxMemMb: number | undefined;
}

const parseServerLimits = (raw: JcsObject, label: string): TemplateServerLimits => {
  const readAfterWrite = raw["read_after_write"];
  if (typeof readAfterWrite !== "boolean") return fail(`${label}.read_after_write must be a boolean`);
  const maxRestart = raw["max_restart_attempts"];
  if (typeof maxRestart !== "number" || !Number.isSafeInteger(maxRestart) || maxRestart < 0 || maxRestart > 100)
    return fail(`${label}.max_restart_attempts must be an integer 0..100`);
  const maxMemRaw = raw["max_mem_mb"];
  if (
    maxMemRaw !== undefined &&
    (typeof maxMemRaw !== "number" || !Number.isSafeInteger(maxMemRaw) || maxMemRaw < 1 || maxMemRaw > MAX_MEM_MB)
  )
    return fail(`${label}.max_mem_mb must be a positive integer`);
  return { readAfterWrite, maxRestart, maxMemMb: typeof maxMemRaw === "number" ? maxMemRaw : undefined };
};

const parseServer = (raw: JcsValue, idx: number): TemplateServerSpec => {
  const label = `template manifest servers[${idx}]`;
  if (!isJcsObject(raw)) return fail(`${label} must be an object`);
  assertClosedKeys(raw, SERVER_KEYS, label, { style: "key-suggest" });
  const { id, kind } = parseServerIdentity(raw, label);
  const { bin, binSha256 } = parseServerBin(raw, id, label);
  const { readAfterWrite, maxRestart, maxMemMb } = parseServerLimits(raw, label);
  const env = parseServerEnv(raw, label);
  return Object.freeze({
    id,
    kind,
    bin,
    ...(binSha256 !== undefined ? { bin_sha256: binSha256 } : {}),
    read_after_write: readAfterWrite,
    max_restart_attempts: maxRestart,
    ...(maxMemMb !== undefined ? { max_mem_mb: maxMemMb } : {}),
    ...(env !== undefined ? { env } : {}),
  });
};

const parseServers = (rec: JcsObject): readonly TemplateServerSpec[] | undefined => {
  const raw = rec["servers"];
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw)) return fail("template manifest servers must be an array");
  const servers = raw.map((entry, idx) => parseServer(entry, idx));
  const ids = servers.map((server) => server.id);
  if (new Set(ids).size !== ids.length) return fail("template manifest servers has duplicate ids");
  return Object.freeze(servers);
};

export function parseTemplateManifestCore(raw: unknown): InitTemplateManifest {
  if (!isJcsObject(raw)) return fail("template manifest must be a JSON object");
  assertClosedKeys(raw, MANIFEST_KEYS, "template manifest", { style: "key-suggest" });
  if (raw["version"] !== 1) return fail("template manifest version must be 1");
  const name = reqManifestStr(raw, "name", "template manifest name");
  if (!ENTITY_ID_RE.test(name)) return fail("template manifest name must be an id");
  const description = reqManifestStr(raw, "description", "template manifest description");
  const files = parseFiles(raw);
  const viewProviders = parseViewProviders(raw);
  const filesSha256 = parseFilesSha256(raw, files);
  const servers = parseServers(raw);
  return Object.freeze({
    version: 1,
    name,
    description,
    ...(viewProviders !== undefined ? { view_providers: viewProviders } : {}),
    files,
    ...(filesSha256 !== undefined ? { files_sha256: filesSha256 } : {}),
    ...(servers !== undefined ? { servers } : {}),
  });
}
