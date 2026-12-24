import { dirname } from "node:path";
import { DiagCode, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  chmodSync,
  ensureDirSync,
  existsSync,
  readDirEntriesSync,
  readFileSync,
  writeBytesFileSync,
} from "@capcli/runtime";

export const decodeVaultKeyAdapter = (raw: string, label: string): Uint8Array => {
  const trimmed = raw.trim();
  const fail = (): never => {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: `${label} must be base64-encoded 32 bytes (44 base64 chars, optional trailing newline in a key file); hex and raw bytes are not accepted`,
      culprit: "caller",
    });
  };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return fail();
  let bin: string;
  try {
    bin = atob(trimmed);
  } catch {
    return fail();
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  if (out.byteLength !== 32 || btoa(bin) !== trimmed) return fail();
  return out;
};

export const readVaultKeyFileAdapter = (stateDir: string): Uint8Array | null => {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (!existsSync(keyPath)) return null;
  assertPrivateKeyFileMode(keyPath, "vault key file");
  const bytes = new Uint8Array(readFileSync(keyPath));
  let text: string;
  try {
    text = decodeUtf8(bytes);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy:
        "vault key file must contain base64-encoded 32 bytes (44 base64 chars, optional trailing newline); hex and raw bytes are not accepted",
      culprit: "caller",
    });
  }
  return decodeVaultKeyAdapter(text, "vault key file");
};

export function ensureVaultKeyFile(stateDir: string): string {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (existsSync(keyPath)) {
    assertPrivateKeyFileMode(keyPath, "vault key file");
    readVaultKeyFileAdapter(stateDir);
    return keyPath;
  }
  ensureDirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const encoded = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  writeBytesFileSync(keyPath, `${encoded}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(keyPath, 0o600);
  return keyPath;
}

const listVaultFiles = (dir: string, prefix: string, out: string[]): void => {
  const entries = ((): readonly { readonly name: string; isDirectory(): boolean; isFile(): boolean }[] | null => {
    try {
      return readDirEntriesSync(dir).map((entry) => ({
        name: String(entry.name),
        isDirectory: () => entry.isDirectory(),
        isFile: () => entry.isFile(),
      }));
    } catch {
      return null;
    }
  })();
  if (entries === null) return;
  for (const entry of entries) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listVaultFiles(`${dir}/${entry.name}`, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
};

export function listVaultFileRefsAdapter(stateDir: string): readonly string[] {
  const files: string[] = [];
  listVaultFiles(`${stateDir}/private/vault`, "", files);
  return files.sort();
}
