import type {
  AdmissionEmitInput,
  AdmissionEmitResult,
  IoExecutionResult,
  RuntimeEnv,
  SystemLimits,
  VaultBackend,
  VaultRef,
} from "@capcli/protocol";
import type { PinnedHttpRequest } from "@capcli/runtime";

/**
 * io-server host seam. The kernel (engine) owns capcli.db; io-server never
 * opens it. Embedded mode injects callbacks backed by the in-process
 * EngineStore; isolated mode injects callbacks backed by the kernel bus
 * (`outbox.claim` / `outbox.complete` over `@capcli/wire`). Vault material
 * never crosses this seam outward: only resolved secret values for the
 * resource being executed stay inside io-server.
 */

export interface VaultFileFingerprint {
  readonly ino: number;
  readonly size: number;
  readonly mtimeNs: string;
  readonly sha256: string;
}

export interface VaultCachedSecret {
  readonly value: string;
  readonly fingerprint: VaultFileFingerprint;
}

/** Vault secret cache + logged-once set; owned by the io-server instance, never a module global. */
export interface VaultCache {
  readonly secrets: Map<string, VaultCachedSecret>;
  readonly envSourceLogged: Set<string>;
}

export interface VaultOptions {
  readonly backend?: VaultBackend | undefined;
}

export type VaultSecretSource = "env" | "vault_file";

export interface ResolvedVaultSecrets {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
}

export type EgressFetchRequest = Omit<PinnedHttpRequest, "body"> & {
  readonly body?: string | undefined;
  readonly maxRedirects?: number | undefined;
};

export type RedirectState = Pick<PinnedHttpRequest, "url" | "method"> & {
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
};

/** Outbox row projection io-server executes; mirrors the kernel lease plus quota counts. */
/**
 * Host callbacks supplied by the embedding process (surface daemon in
 * embedded mode, `__svc io` bootstrap in isolated mode).
 */
export interface IoHost {
  /** Settle one outbox row in the kernel (embedded: markIoOutboxResult; isolated: outbox.complete). */
  readonly settle: (outboxId: string, result: IoExecutionResult, nowMs: number) => void | Promise<void>;
  /** Revoke a permit after a high-confidence upstream echo leak (embedded only; IPC settle carries E_SECRET_LEAK). */
  readonly revokePermit?: ((permitId: string, nowMs: number) => void | Promise<void>) | undefined;
  /** Flush the WAL mirror before an at_most_once send (embedded mirror binding; kernel claim flushes over IPC). */
  readonly flushAtMostOnce?: (() => Promise<void>) | undefined;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly limits: () => SystemLimits;
  readonly env: () => RuntimeEnv;
}

/** Webhook admission seam: kernel permit lookup + signal admission stay kernel-side. */
export interface WebhookHost {
  /** Resolve and assert the active webhook permit id for a resource; throws CapcliDomainError when invalid. */
  readonly resolveWebhookPermit: (resourceId: string, nowMs: number) => Promise<string>;
  readonly admit: (input: AdmissionEmitInput, nowMs: number) => Promise<AdmissionEmitResult>;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly maxWebhookBytes: () => number;
}
