export { classifyIoResponse, normalizeIoReplyCore, resolveOutboxEndpointCore } from "./io.core.js";
export { executeIoOutboxItem, reconcileAmbiguousIo, runIoOutboxTick, validateResourceSimMocks } from "./io.wire.js";
export type { IoOutboxTickInput } from "./io.wire.js";
export { executeIoOutboxRecord } from "./io-exec.wire.js";
export { fetchWithHardenedRedirects } from "./http-egress.wire.js";
export { deriveWebhookDedupKey, handleWebhookIngress, startWebhookServer } from "./webhook.wire.js";
export { deriveWebhookDedupKeyCore } from "./webhook.core.js";
export type { StartWebhookServerOptions, WebhookServerEntry } from "./webhook.wire.js";
export type { WebhookServerOptions } from "./webhook-http.wire.js";
export { extractWebhookFields, formatWebhookTarget } from "./webhook.core.js";
export {
  assertVaultBackendReady,
  createVaultCacheCore,
  reloadVaultCache,
  resolveAllVaultLiterals,
  resolveVaultSecrets,
  resolveVaultSecretsWithSources,
  rotateVaultSecrets,
  writeVaultSecret,
} from "./vault.wire.js";
export type { ReloadVaultResult, VaultCache } from "./vault.wire.js";
export { ensureVaultKeyFile, vaultKeyFilePath } from "./vault-files.wire.js";
export { assertNoVaultLeak, findVaultLeakCore, redactVaultLiteralsCore } from "./secret-leak.core.js";
export type { SecretLeakConfidence } from "./secret-leak.core.js";
export {
  createIoKernelClient,
  createIsolatedWebhookHost,
  createIoVaultContext,
  handleVaultMethod,
  startIoServer,
  vaultScanText,
} from "./server.wire.js";
export type { IoServerHandle, IoVaultContext, StartIoServerOptions } from "./server.wire.js";
export { createIpcSocketTransport as createSocketWireTransport } from "@capcli/runtime";
export type { IpcSocketTransportOptions as SocketTransportOptions } from "@capcli/runtime";
export type { HttpTransportResponse, IoOutboxQuotaRecord, IoOutboxRowLike } from "@capcli/protocol";
export type {
  EgressFetchRequest,
  IoHost,
  RedirectState,
  ResolvedVaultSecrets,
  VaultOptions,
  VaultSecretSource,
  WebhookHost,
} from "./driver.types.js";

export { handleIpcFrame } from "@capcli/wire";
