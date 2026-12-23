import type { VaultBackend } from "@capcli/protocol";

export interface VaultOptions {
  readonly backend?: VaultBackend | undefined;
}

export type VaultSecretSource = "env" | "vault_file";

export interface ResolvedVaultSecrets {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
}
