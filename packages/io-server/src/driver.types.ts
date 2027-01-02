import type { AdmissionEmitInput, AdmissionEmitResult, EndpointBinding, IoExecutionResult, IoOutboxQuotaRecord } from "@capcli/protocol";
import type { OutboxAuthorizeResponse, OutboxGeneration, ResourceSpec, RuntimeEnv, SimMode, SystemLimits } from "@capcli/protocol";
import type { VaultBackend, VaultRef } from "@capcli/protocol";
import type { PinnedHttpRequest } from "@capcli/runtime";

export type VaultFileFingerprint = { readonly ino: number; readonly size: number; readonly mtimeNs: string; readonly sha256: string };
export type VaultCachedSecret = { readonly value: string; readonly fingerprint: VaultFileFingerprint };
export type SecretLeakKind =
  | "raw"
  | "reversed"
  | "split"
  | "json_escaped"
  | "hex"
  | "base64"
  | "base64url"
  | "base64_offset"
  | "url_encoded"
  | "form_encoded"
  | "unicode_escaped"
  | "html_entity"
  | "utf16le_hex"
  | "utf16le_base64";
export type SecretLeakForm = { readonly kind: SecretLeakKind; readonly text: string };
export type SecretLeakForms = {
  readonly secret: string;
  readonly forms: readonly SecretLeakForm[];
  readonly strippedSecret: string;
  readonly wrappedForms: readonly SecretLeakForm[];
};
export type VaultCache = {
  readonly secrets: Map<string, VaultCachedSecret>;
  readonly envSourceLogged: Set<string>;
  readonly leakForms: Map<string, SecretLeakForms>;
};
export type VaultOptions = { readonly backend?: VaultBackend | undefined };
export type VaultSecretSource = "env" | "vault_file";
export type ResolvedVaultSecrets = {
  readonly values: Readonly<Record<string, string>>;
  readonly sources: Readonly<Record<string, VaultSecretSource>>;
};
export type EgressFetchRequest = Omit<PinnedHttpRequest, "body" | "redirect"> & {
  readonly body?: string | undefined;
  readonly max_redirects?: number | undefined;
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
  readonly leakFormsCache: Map<string, SecretLeakForms>;
  readonly limits: () => SystemLimits;
  readonly env: () => RuntimeEnv;
}
export interface WebhookHost {
  readonly resolveWebhookPermit: (resourceId: string, nowMs: number) => Promise<string>;
  readonly admit: (input: AdmissionEmitInput, nowMs: number) => Promise<AdmissionEmitResult>;
  readonly vaultSecrets: (refs: readonly VaultRef[]) => Readonly<Record<string, string>>;
  readonly maxWebhookBytes: () => number;
}
export type IoOutboxRecordInput = {
  readonly host: IoHost;
  readonly record: IoOutboxQuotaRecord;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
};
