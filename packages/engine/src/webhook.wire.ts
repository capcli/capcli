import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type ResourceSpec,
  type SchemaNode,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
} from "@capcli/protocol";
import { admitSignal } from "./admission.wire";
import {
  decodeBase64Adapter,
  decodeHexAdapter,
  hmacSha256BytesAdapter,
  hmacSha256HexAdapter,
  timingSafeEqBufAdapter,
  verifyEd25519Adapter,
} from "./crypto.adapter";
import { readFileSizeAdapter, readFreeDiskPctAdapter } from "./fs-safe.adapter";
import { startBunWebhookServerAdapter } from "./http.adapter";
import { formatMetricsPrometheusCore } from "./metrics.core";
import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core";
import { newUuidAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
import { readWebhookPermitAdapter } from "./sqlite-governance.adapter";
import { readPrometheusDbCountsAdapter } from "./sqlite-queries.adapter";
import { deriveStateDirFromDbPathCore } from "./store.core";
import { resolveVaultSecretsAdapter } from "./vault.adapter";
import {
  type WebhookCryptoDeps,
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatWebhookTargetCore,
} from "./webhook.core";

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
  if (code === "E_PERMIT_INVALID" || code === "E_PERMIT_REVOKED") return 401;
  if (code === "E_QUEUE_FULL" || code === "E_THRASH_COOLDOWN" || code === "E_BUDGET_EXHAUSTED") return 429;
  return 400;
}

export function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
  targetSchema: SchemaNode,
  requireClean: boolean,
  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
): WebhookIngressResult {
  if (resource.webhook === undefined) return { httpStatus: 400 };
  if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
  try {
    const permit = assertPermitRowActiveCore(readWebhookPermitAdapter(store, resource.id), "webhook permit", input.nowMs);
    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
    assertWebhookSignatureCore(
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
      taint: "untrusted",
      requireClean,
      scopeKey: validateWebhookScopeCore(extracted.scopeKey),
    });
    return { httpStatus: 202, signalId: admitted.signal_id };
  } catch (err) {
    return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
  }
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  const counts = readPrometheusDbCountsAdapter(store);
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
  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  // vault.adapter resolveVaultSecretsAdapter keeps an mtime/TTL cache — no disk stat per POST.
  return startBunWebhookServerAdapter(
    addr,
    (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { httpStatus: 400 };
      try {
        const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
        const secrets = Object.values(resolveVaultSecretsAdapter(refs, deriveStateDirFromDbPathCore(store.dbPath)));
        return handleWebhookIngress(store, found.resource, input, secrets, found.targetSchema, found.requireClean, maxWebhookBytes);
      } catch (err) {
        return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
      }
    },
    () => renderPrometheusMetrics(store),
  );
}
