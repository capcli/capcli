import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type IsolationLevel,
  type VaultRef,
  assertSafeRelativePath,
  concatBytes,
  createCapcliError,
} from "@capcli/protocol";

const atomicWrite = (destPath: string, data: Uint8Array | string, mode = 0o600): void => {
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const tmp = `${destPath}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, destPath);
};
const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};
const readU32 = (buf: Uint8Array, off: number): number => {
  if (off + 4 > buf.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "truncated bundle archive", "engine");
  return new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, false);
};
const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
const vaultEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

export function nowMsAdapter(): number {
  return Date.now();
}

export function newEngineUuidAdapter(): string {
  return crypto.randomUUID();
}

export function readFreeDiskPctAdapter(path: string): number {
  let probe = resolve(path);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const st = statfsSync(probe);
  return st.blocks === 0 ? 0 : (Number(st.bavail) / Number(st.blocks)) * 100;
}

export function resolveVaultSecretsAdapter(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const ref of vaultRefs) {
    const rel = vaultRelPath(ref);
    const envVal = process.env[vaultEnvKey(rel)];
    if (envVal !== undefined && envVal.length > 0) {
      out[ref] = envVal;
      continue;
    }
    const file = resolve(stateDir, "private/vault", rel);
    if (existsSync(file)) {
      const val = readFileSync(file, "utf8").replace(/\r?\n$/, "");
      if (val.length > 0) {
        out[ref] = val;
        continue;
      }
    }
    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
  }
  return out;
}

export function writeVaultSecretAdapter(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
  atomicWrite(resolve(stateDir, "private/vault", vaultRelPath(vaultRef)), secretValue, 0o600);
}

export function extractBundleZstAdapter(artifactsZst: Uint8Array, destDir: string): string {
  const raw = new Uint8Array(Bun.zstdDecompressSync(artifactsZst));
  const dec = new TextDecoder("utf-8", { fatal: true });
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let off = 0;
  while (off < raw.byteLength) {
    const nameLen = readU32(raw, off);
    off += 4;
    if (off + nameLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry name", "engine");
    const safeName = assertSafeRelativePath(dec.decode(raw.subarray(off, off + nameLen)));
    off += nameLen;
    const bodyLen = readU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry body", "engine");
    const target = resolve(root, safeName);
    const rel = relative(root, target);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
      throw createCapcliError("E_CONTRACT_VIOLATION", `archive escape ${safeName}`, "engine");
    atomicWrite(target, raw.subarray(off, off + bodyLen), 0o600);
    off += bodyLen;
  }
  return root;
}

export const compressFileZstAdapter = (filePath: string): Uint8Array => new Uint8Array(Bun.zstdCompressSync(readFileSync(filePath)));

export const decompressToFileZstAdapter = (zstBytes: Uint8Array, destPath: string): void =>
  atomicWrite(destPath, new Uint8Array(Bun.zstdDecompressSync(zstBytes)), 0o600);

export function compressBytesMapZstAdapter(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const name of Object.keys(files).sort()) {
    const nameBytes = enc.encode(assertSafeRelativePath(name));
    const body = files[name] ?? new Uint8Array();
    chunks.push(u32(nameBytes.byteLength), nameBytes, u32(body.byteLength), body);
  }
  return new Uint8Array(Bun.zstdCompressSync(concatBytes(chunks)));
}

export const sha256BytesAdapter = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export function writeCompressedArchiveFileAdapter(archiveDir: string, filename: string, payloadJson: string): Uint8Array {
  const compressed = new Uint8Array(Bun.zstdCompressSync(Buffer.from(payloadJson, "utf8")));
  atomicWrite(resolve(archiveDir, assertSafeRelativePath(filename)), compressed, 0o600);
  return compressed;
}

export function readOptionalEngineTextAdapter(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
}

export function readWalDeltaAdapter(dbPath: string, offsetBytes: number): Uint8Array {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return new Uint8Array();
  const size = statSync(walPath).size;
  if (size < offsetBytes) throw createCapcliError("E_MIRROR_IO", `wal truncated ${size} < ${offsetBytes}`, "engine");
  if (size === offsetBytes) return new Uint8Array();
  const len = size - offsetBytes;
  const buf = new Uint8Array(len);
  const fd = openSync(walPath, "r");
  try {
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, offsetBytes + read);
      if (n === 0) break;
      read += n;
    }
    return read === len ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function applyWalChunkAdapter(dbPath: string, chunkBytes: Uint8Array): void {
  if (chunkBytes.byteLength === 0) return;
  appendFileSync(`${dbPath}-wal`, chunkBytes, { mode: 0o600 });
}

export function utf8ByteLengthAdapter(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
  if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
  try {
    if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
      return "host-confined";
    }
    if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
      return "host-confined";
    }
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) return "host-confined";
  }
  return "cooperative";
}

export function extractFaultInfoAdapter(err: unknown): {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domainError: CapcliDomainError | null;
} {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return {
    code: "E_WORKER_CRASH",
    culprit: "cell",
    reason: err instanceof Error ? err.message : String(err),
    domainError: null,
  };
}
