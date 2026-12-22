import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCapcliError } from "@capcli/protocol";

const LEGACY_PLAINTEXT_MARKER = ".legacy-plaintext";

export const decodeVaultKeyAdapter = (raw: string, label: string): Uint8Array => {
  const trimmed = raw.trim();
  const fail = (): never => {
    throw createCapcliError(
      "E_MISSING_SECRET",
      `${label} must be base64-encoded 32 bytes (44 base64 chars, optional trailing newline in a key file); hex and raw bytes are not accepted`,
      "caller",
    );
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

export function assertPrivateKeyFileModeAdapter(keyPath: string, label: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(keyPath);
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${label} not found: ${keyPath}`, "caller");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  const mode = stat.mode & 0o777;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid) {
    throw createCapcliError("E_PERMISSION_DENIED", `${label} must be a regular file owned by the current user: ${keyPath}`, "caller");
  }
  if ((mode & 0o077) !== 0) {
    throw createCapcliError(
      "E_PERMISSION_DENIED",
      `${label} ${keyPath} must be mode 0600 or stricter (found 0${mode.toString(8)}); run: chmod 600 ${keyPath}`,
      "caller",
    );
  }
}

export const readVaultKeyFileAdapter = (stateDir: string): Uint8Array | null => {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (!existsSync(keyPath)) return null;
  assertPrivateKeyFileModeAdapter(keyPath, "vault key file");
  const bytes = new Uint8Array(readFileSync(keyPath));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw createCapcliError(
      "E_MISSING_SECRET",
      "vault key file must contain base64-encoded 32 bytes (44 base64 chars, optional trailing newline); hex and raw bytes are not accepted",
      "caller",
    );
  }
  return decodeVaultKeyAdapter(text, "vault key file");
};

export function ensureVaultKeyFileAdapter(stateDir: string): string {
  const keyPath = `${stateDir}/private/keys/vault.key`;
  if (existsSync(keyPath)) {
    assertPrivateKeyFileModeAdapter(keyPath, "vault key file");
    readVaultKeyFileAdapter(stateDir);
    return keyPath;
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const encoded = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  writeFileSync(keyPath, `${encoded}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(keyPath, 0o600);
  return keyPath;
}

function legacyPlaintextMarkerPathAdapter(stateDir: string): string {
  return `${stateDir}/private/vault/${LEGACY_PLAINTEXT_MARKER}`;
}

export function hasLegacyPlaintextMarkerAdapter(stateDir: string): boolean {
  return existsSync(legacyPlaintextMarkerPathAdapter(stateDir));
}

export function ensureLegacyPlaintextMarkerAdapter(stateDir: string): void {
  const marker = legacyPlaintextMarkerPathAdapter(stateDir);
  if (existsSync(marker)) return;
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
  writeFileSync(marker, "plaintext vault existed under an explicitly configured plaintext backend\n", { mode: 0o600, flag: "wx" });
}

const listVaultFiles = (dir: string, prefix: string, out: string[]): void => {
  const entries = ((): readonly { readonly name: string; isDirectory(): boolean; isFile(): boolean }[] | null => {
    try {
      return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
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
    else if (entry.isFile() && rel !== LEGACY_PLAINTEXT_MARKER) out.push(rel);
  }
};

export function clearLegacyMarkerIfMigratedAdapter(stateDir: string): void {
  const marker = legacyPlaintextMarkerPathAdapter(stateDir);
  if (!existsSync(marker)) return;
  const files: string[] = [];
  listVaultFiles(`${stateDir}/private/vault`, "", files);
  const remainingPlaintext = files.some((rel) => {
    try {
      const bytes = new Uint8Array(readFileSync(`${stateDir}/private/vault/${rel}`));
      return new TextDecoder().decode(bytes.subarray(0, 8)) !== "CAPVLT01";
    } catch {
      return true;
    }
  });
  if (!remainingPlaintext) unlinkSync(marker);
}

export function listVaultFileRefsAdapter(stateDir: string): readonly string[] {
  const files: string[] = [];
  listVaultFiles(`${stateDir}/private/vault`, "", files);
  return files.sort();
}
