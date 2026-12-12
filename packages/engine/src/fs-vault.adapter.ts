import { UnimplementedError, type VaultRef } from "@capcli/protocol";

export function nowMsAdapter(): number {
  return Date.now();
}

export function newEngineUuidAdapter(): string {
  return crypto.randomUUID();
}

export function readFreeDiskPctAdapter(_path: string): number {
  throw new UnimplementedError("fs.readFreeDiskPct");
}

export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  throw new UnimplementedError("vault.resolveSecrets");
}

export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
  throw new UnimplementedError("fs.extractBundleZst");
}
