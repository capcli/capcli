import { DiagCode, createCapcliError, isJcsObject, objectEntries, parseJcs } from "@capcli/protocol";

interface TsLibManifestCore {
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const drift = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: msg, culprit: "engine" });
};

export function parseTsLibManifestCore(text: string): TsLibManifestCore {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(text);
  } catch {
    return drift("corrupt ts-lib manifest.json");
  }
  if (!isJcsObject(parsed)) return drift("ts-lib manifest must be an object");
  const version = parsed["version"];
  const files = parsed["files"];
  if (typeof version !== "string" || version.length === 0) return drift("ts-lib manifest missing version");
  if (!isJcsObject(files)) return drift("ts-lib manifest missing files");
  const entries = objectEntries(files);
  if (entries.length === 0) return drift("ts-lib manifest has no files");
  const fileHashes: Record<string, string> = {};
  for (const [name, hash] of entries) {
    if (!/^lib.*\.d\.ts$/.test(name) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      return drift(`ts-lib manifest corrupt entry ${name}`);
    }
    fileHashes[name] = hash;
  }
  return { version, files: fileHashes };
}

export function assertTsLibManifestAnchorCore(manifestSha256: string, expectedSha256: string): void {
  if (manifestSha256 !== expectedSha256) drift("ts-lib manifest sha256 mismatch with embedded anchor");
}

export function assertTsLibManifestCore(
  manifest: TsLibManifestCore,
  fileHashes: Readonly<Record<string, string>>,
  expectedVersion: string,
): void {
  if (manifest.version !== expectedVersion) {
    drift(`ts-lib manifest version ${manifest.version} != typescript ${expectedVersion}`);
  }
  const manifestNames = Object.keys(manifest.files).sort();
  const actualNames = Object.keys(fileHashes).sort();
  if (manifestNames.join("\n") !== actualNames.join("\n")) drift("ts-lib files differ from manifest file list");
  for (const name of manifestNames) {
    if (fileHashes[name] !== manifest.files[name]) drift(`ts-lib file ${name} sha256 mismatch with manifest`);
  }
}
