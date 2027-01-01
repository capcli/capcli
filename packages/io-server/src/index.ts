export { classifyIoResponse, classifyMockOutboxSettlement, resolveOutboxEndpointCore } from "./io.core.js";

export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire.js";

export { executeIoOutboxRecord } from "./io-exec.wire.js";
export { fetchWithHardenedRedirects } from "./http-egress.wire.js";
export { deriveWebhookDedupKey, handleWebhookIngress, startWebhookServer } from "./webhook.wire.js";
export { deriveWebhookDedupKeyCore, extractWebhookFields, formatWebhookTarget } from "./webhook-parse.core.js";
export type { StartWebhookServerOptions } from "./webhook.wire.js";
export type { WebhookServerOptions } from "./webhook-http.wire.js";
export { createVaultCacheCore } from "./vault-policy.core.js";
export {
  assertVaultBackendReady,
  leakFormsListOf,
  leakFormsOf,
  reloadVaultCache,
  resolveAllVaultLeakForms,
  resolveVaultSecrets,
  resolveVaultSecretsWithSources,
  rotateVaultSecrets,
  writeVaultSecret,
} from "./vault.wire.js";

export { ensureVaultKeyFile } from "./vault-files.wire.js";
export {
  assertNoVaultLeak,
  buildSecretLeakFormsCore,
  findVaultLeak,
  redactVaultFormsCore,
} from "./secret-leak.core.js";
export type { SecretLeakMatch } from "./secret-leak.core.js";

export { createIoVaultContext, createIsolatedWebhookHost, handleVaultMethod, startIoServer, vaultScanText } from "./server.wire.js";
export type { VaultMethod } from "./server.wire.js";

export type {
  EgressFetchRequest,
  IoHost,
  IoOutboxRecordInput,
  RedirectState,
  ResolvedVaultSecrets,
  SecretLeakForm,
  SecretLeakForms,
  SecretLeakKind,
  VaultCache,
  VaultOptions,
  VaultSecretSource,
  WebhookHost,
} from "./driver.types.js";
