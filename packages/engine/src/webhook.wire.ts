import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type EngineStoreHandle,
  type ResourceSpec,
  type SchemaNode,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
} from "@capcli/protocol";
import { admitSignal } from "./admission.wire.js";
import {
  decodeBase64Adapter,
  decodeHexAdapter,
  hmacSha256BytesAdapter,
  hmacSha256HexAdapter,
  sha256HexAdapter,
  timingSafeEqBufAdapter,
  verifyEd25519Adapter,
} from "./crypto.adapter.js";
import { readFileSizeAdapter, readFreeDiskPctAdapter } from "./fs-safe.adapter.js";
import { type WebhookServerOptions, startBunWebhookServerAdapter } from "./http.adapter.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { formatMetricsPrometheusCore } from "./metrics.core.js";
import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core.js";
import { newUuidAdapter, nowMsAdapter, utf8ByteLengthAdapter } from "./runtime.adapter.js";
import { readPrometheusDbCounts } from "./sqlite-journal.wire.js";
import { readWebhookPermit } from "./sqlite-permits.wire.js";
import { deriveStateDirFromDbPathCore } from "./store.core.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { readCappedStreamAdapter } from "./stream.adapter.js";
import { resolveVaultSecrets } from "./vault.wire.js";
import {
  type WebhookCryptoDeps,
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  deriveWebhookDedupKeyCore,
  extractWebhookFieldsCore,
  formatWebhookTargetCore,
  isWebhookJsonContentTypeCore,
} from "./webhook.core.js";

const WEBHOOK_CRYPTO: WebhookCryptoDeps = {
  hmacSha256Hex: hmacSha256HexAdapter,
  hmacSha256Bytes: hmacSha256BytesAdapter,
  timingSafeEqBuf: timingSafeEqBufAdapter,
  decodeBase64: decodeBase64Adapter,
  decodeHex: decodeHexAdapter,
  verifyEd25519: verifyEd25519Adapter,
};

function mapWebhookErrorStatus(err: Error | null): 400 | 401 | 429 {
  if (!(err instanceof CapcliDomainError)) return 400;
  const code = err.diagnostic.code;
  if (code === DIAGNOSTIC_CODE_PERMIT_INVALID || code === "E_PERMIT_REVOKED") return 401;
  if (code === "E_QUEUE_FULL" || code === "E_THRASH_COOLDOWN" || code === "E_BUDGET_EXHAUSTED") return 429;
  return 400;
}

export async function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
  targetSchema: SchemaNode,
  requireClean: boolean,
  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
): Promise<WebhookIngressResult> {
  if (resource.webhook === undefined) return { httpStatus: 400 };
  if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
  if (!isWebhookJsonContentTypeCore(input.headers)) return { httpStatus: 415 };
  try {
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, resource.id), "webhook permit", input.nowMs);
    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
    await assertWebhookSignatureCore(
      resource.webhook.scheme,
      input.headers,
      signedPayload,
      secrets,
      resource.webhook.toleranceSeconds,
      input.nowMs,
      WEBHOOK_CRYPTO,
    );
    const hook = resource.webhook;
    const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
    const target = formatWebhookTargetCore(hook.target, extracted.partitionKey);
    const admitted = admitSignal(store, {
      target,
      payload: extracted.payload,
      schema: targetSchema,
      permitId: permit.id,
      signalId: newUuidAdapter(),
      dedupKey: deriveWebhookDedupKeyCore(resource.id, input.headers, input.rawBody, signedPayload, sha256HexAdapter),
      taint: "untrusted",
      requireClean,
      scopeKey: validateWebhookScopeCore(extracted.scopeKey),
    });
    return { httpStatus: 202, signalId: admitted.signal_id, deduplicated: admitted.deduplicated };
  } catch (err) {
    return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
  }
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  const counts = readPrometheusDbCounts(store);
  return formatMetricsPrometheusCore({
    ...counts,
    wal_bytes: readFileSizeAdapter(`${store.dbPath}-wal`),
    free_disk_pct: readFreeDiskPctAdapter(store.dbPath),
  });
}

export function startWebhookServer(
  store: EngineStoreHandle,
  addr: string,
  entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[],
  maxWebhookBytes?: number,
  opts: WebhookServerOptions = {},
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  const getMaxBytes = () =>
    maxWebhookBytes ?? readActiveRegistryJson(store)?.limits.max_webhook_payload_bytes ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
  return startBunWebhookServerAdapter(
    addr,
    async (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { httpStatus: 400 };
      try {
        const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
        const secrets = Object.values(
          resolveVaultSecrets(refs, deriveStateDirFromDbPathCore(store.dbPath), nowMsAdapter(), {
            backend: readInstanceConfig(store).vault.backend,
          }),
        );
        return await handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, getMaxBytes());
      } catch (err) {
        return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
      }
    },
    () => renderPrometheusMetrics(store),
    getMaxBytes,
    { readCappedStream: readCappedStreamAdapter, nowMs: nowMsAdapter },
    opts,
  );
}
