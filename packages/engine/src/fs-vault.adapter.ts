import { existsSync, readFileSync, statSync } from "node:fs";
import {
  CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type IsolationLevel,
  UnimplementedError,
  type VaultRef,
} from "@capcli/protocol";

export function nowMsAdapter(): number {
  return Date.now();
}

export function newEngineUuidAdapter(): string {
  return crypto.randomUUID();
}

export function readFreeDiskPctAdapter(_path: string): number {
  throw new UnimplementedError("fs.readFreeDiskPct");
}

export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[], _stateDir: string): Readonly<Record<string, string>> {
  throw new UnimplementedError("vault.resolveSecrets");
}

export function writeVaultSecretAdapter(_stateDir: string, _vaultRef: VaultRef, _secretValue: string): void {
  throw new UnimplementedError("vault.writeSecret");
}

export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
  throw new UnimplementedError("fs.extractBundleZst");
}

export function compressFileZstAdapter(_filePath: string): Uint8Array {
  throw new UnimplementedError("fs.compressZst");
}

export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
  throw new UnimplementedError("fs.decompressZst");
}

export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  throw new UnimplementedError("fs.compressMapZst");
}

export function sha256BytesAdapter(_bytes: Uint8Array): string {
  throw new UnimplementedError("fs.sha256Bytes");
}

export function writeCompressedArchiveFileAdapter(_archiveDir: string, _filename: string, _payloadJson: string): Uint8Array {
  throw new UnimplementedError("fs.writeCompressedArchive");
}

export function readOptionalEngineTextAdapter(_filePath: string): string | null {
  throw new UnimplementedError("fs.readOptionalText");
}

export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
  throw new UnimplementedError("fs.readWalDelta");
}

export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
  throw new UnimplementedError("fs.applyWalChunk");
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
