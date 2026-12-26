import { DiagCode, createCapcliError, decodeUtf8, extractErrCode } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  decodeBase64,
  dirname,
  encodeBase64,
  ensureDir,
  pathExists,
  randomBytes,
  readBytesFile,
  readDirEntries,
  writeNewFile,
} from "@capcli/runtime";

export const decodeVaultKey = (raw: string, label: string): Uint8Array => {
  const trimmed = raw.trim();
  const fail = (): never => {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: `${label} must be base64-encoded 32 bytes (44 base64 chars, optional trailing newline in a key file); hex and raw bytes are not accepted`,
      culprit: "caller",
    });
  };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return fail();
  let out: Uint8Array;
  try {
    out = decodeBase64(trimmed);
  } catch {
    return fail();
  }
  if (out.byteLength !== 32 || encodeBase64(out) !== trimmed) return fail();
  return out;
};

export const readVaultKeyFile = (stateDir: string): Uint8Array | null => {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (!pathExists(keyPath)) return null;
  assertPrivateKeyFileMode(keyPath, "vault key file");
  let text: string;
  try {
    text = decodeUtf8(readBytesFile(keyPath));
  } catch {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy:
        "vault key file must contain base64-encoded 32 bytes (44 base64 chars, optional trailing newline); hex and raw bytes are not accepted",
      culprit: "caller",
    });
  }
  return decodeVaultKey(text, "vault key file");
};

/**
 * Create-only key file, POSIX mode 0o600 from birth (Windows ACLs govern;
 * no POSIX mode is claimed there): writeNewFile opens with
 * O_EXCL and the mode set before any byte lands, so there is no
 * write-then-chmod TOCTOU window and a racing creator's key is never
 * overwritten (EEXIST falls through to validating the winner's file).
 */
export function ensureVaultKeyFile(stateDir: string): string {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (pathExists(keyPath)) {
    assertPrivateKeyFileMode(keyPath, "vault key file");
    readVaultKeyFile(stateDir);
    return keyPath;
  }
  ensureDir(dirname(keyPath), { mode: 0o700 });
  const encoded = encodeBase64(randomBytes(32));
  try {
    writeNewFile(keyPath, `${encoded}\n`, { mode: 0o600 });
  } catch (err) {
    if (extractErrCode(err) !== "EEXIST") throw err;
    assertPrivateKeyFileMode(keyPath, "vault key file");
    readVaultKeyFile(stateDir);
  }
  return keyPath;
}

const listVaultFiles = (dir: string, prefix: string, out: string[]): void => {
  let entries: ReturnType<typeof readDirEntries>;
  try {
    entries = readDirEntries(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) listVaultFiles(`${dir}/${entry.name}`, rel, out);
    else if (entry.isFile) out.push(rel);
  }
};

export function listVaultFileRefs(stateDir: string): readonly string[] {
  const files: string[] = [];
  listVaultFiles(`${stateDir}/private/vault`, "", files);
  return files.sort();
}
