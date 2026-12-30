import type {
  AdmissionEmitInput,
  AdmissionEmitResult,
  EndpointBinding,
  IoExecutionResult,
  IoOutboxQuotaRecord,
  OutboxAuthorizeResponse,
  OutboxGeneration,
  ResourceSpec,
  RuntimeEnv,
  SimMode,
  SystemLimits,
  VaultBackend,
  VaultRef,
} from "@capcli/protocol";
import type { PinnedHttpRequest } from "@capcli/runtime";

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

export interface IoHost {
  readonly settle: (outboxId: string, result: IoExecutionResult, nowMs: number, generation: OutboxGeneration) => void | Promise<void>;
  readonly authorizeOutbox?: ((outboxId: string) => Promise<OutboxAuthorizeResponse>) | undefined;
  readonly revokePermit?: ((permitId: string, nowMs: number) => void | Promise<void>) | undefined;
  readonly flushAtMostOnce?: (() => Promise<void>) | undefined;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly limits: () => SystemLimits;
  readonly env: () => RuntimeEnv;
}

export interface WebhookHost {
  readonly resolveWebhookPermit: (resourceId: string, nowMs: number) => Promise<string>;
  readonly admit: (input: AdmissionEmitInput, nowMs: number) => Promise<AdmissionEmitResult>;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly maxWebhookBytes: () => number;
}

export interface IoOutboxRecordInput {
  readonly host: IoHost;
  readonly record: IoOutboxQuotaRecord;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
}
