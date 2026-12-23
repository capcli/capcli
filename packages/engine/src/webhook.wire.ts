import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EngineStoreHandle,
  type ResourceSpec,
  type SchemaNode,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  isArrayOf,
  objectValues,
} from "@capcli/protocol";
import { utf8Bytes } from "@capcli/protocol";
import { decodeBase64, decodeHex, hmacSha256Bytes, hmacSha256Hex, sha256Hex, timingSafeEqBytes } from "@capcli/runtime";
import { newTraceId, nowMs } from "@capcli/runtime";
import { readCappedStream } from "@capcli/runtime";
import { verifyEd25519Adapter } from "@capcli/runtime";
import { admitSignal } from "./dispatch-admit.wire.js";
import { type WebhookServerOptions, startBunWebhookServerAdapter } from "./http.adapter.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core.js";
import { renderPrometheusMetrics } from "./sqlite-metrics.wire.js";
import { readWebhookPermit } from "./sqlite-permits.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { resolveVaultSecrets, vaultCacheOf } from "./vault.wire.js";
import {
  type WebhookCryptoDeps,
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  deriveWebhookDedupKeyCore,
  extractWebhookFields,
  formatWebhookTarget,
  isWebhookJsonContentTypeCore,
} from "./webhook.core.js";

const WEBHOOK_CRYPTO: WebhookCryptoDeps = {
  hmacSha256Hex: hmacSha256Hex,
  hmacSha256Bytes: hmacSha256Bytes,
  timingSafeEqBuf: timingSafeEqBytes,
  decodeBase64: decodeBase64,
  decodeHex: decodeHex,
  verifyEd25519: verifyEd25519Adapter,
};

function mapWebhookErrorStatus(err: Error | null): 400 | 401 | 429 {
  if (!(err instanceof CapcliDomainError)) return 400;
  const code = err.diagnostic.code;
  if (code === DiagCode.E_PERMIT_INVALID || code === DiagCode.E_PERMIT_REVOKED) return 401;
  if (code === DiagCode.E_QUEUE_FULL || code === DiagCode.E_THRASH_COOLDOWN || code === DiagCode.E_BUDGET_EXHAUSTED) return 429;
  return 400;
}

export const deriveWebhookDedupKey = (resourceId: string, rawBody: string): string =>
  deriveWebhookDedupKeyCore(resourceId, {}, rawBody, sha256Hex);

export async function handleWebhookIngress(args: {
  readonly store: EngineStoreHandle;
  readonly resource: ResourceSpec;
  readonly input: WebhookIngressInput;
  readonly secrets: readonly string[];
  readonly targetSchema: SchemaNode;
  readonly requireClean: boolean;
  readonly maxWebhookBytes?: number | undefined;
}): Promise<WebhookIngressResult> {
  const {
    store,
    resource,
    input,
    secrets,
    targetSchema,
    requireClean,
    maxWebhookBytes = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
  } = args;
  if (resource.webhook === undefined) return { httpStatus: 400 };
  if (utf8Bytes(input.rawBody).byteLength > maxWebhookBytes) return { httpStatus: 413 };
  if (!isWebhookJsonContentTypeCore(input.headers)) return { httpStatus: 415 };
  try {
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, resource.id), "webhook permit", input.nowMs);
    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
    await assertWebhookSignatureCore({
      scheme: resource.webhook.scheme,
      headers: input.headers,
      signedPayload,
      secrets,
      toleranceSeconds: resource.webhook.toleranceSeconds,
      nowMs: input.nowMs,
      deps: WEBHOOK_CRYPTO,
    });
    const hook = resource.webhook;
    const extracted = extractWebhookFields(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
    const target = formatWebhookTarget(hook.target, extracted.partitionKey);
    const admitted = admitSignal(store, {
      target,
      payload: extracted.payload,
      schema: targetSchema,
      permitId: permit.id,
      signalId: newTraceId(),
      dedupKey: deriveWebhookDedupKeyCore(resource.id, input.headers, input.rawBody, sha256Hex),
      dedupGlobal: true,
      taint: "untrusted",
      requireClean,
      scopeKey: validateWebhookScopeCore(extracted.scopeKey),
    });
    return { httpStatus: 202, signalId: admitted.signal_id, deduplicated: admitted.deduplicated };
  } catch (err) {
    return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
  }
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
  return startBunWebhookServerAdapter({
    addr,
    onWebhook: async (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { httpStatus: 400 };
      try {
        const refs = isArrayOf(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
        const secrets = objectValues(
          resolveVaultSecrets(
            refs,
            deriveStateDirFromDbPathCore(store.dbPath),
            { backend: readInstanceConfig(store).vault.backend },
            vaultCacheOf(store),
          ),
        );
        return await handleWebhookIngress({
          store,
          resource: found.resource,
          input,
          secrets,
          targetSchema: found.targetSchema,
          requireClean: found.requireClean,
          maxWebhookBytes: getMaxBytes(),
        });
      } catch (err) {
        return { httpStatus: mapWebhookErrorStatus(err instanceof Error ? err : null) };
      }
    },
    onMetrics: () => renderPrometheusMetrics(store),
    getMaxWebhookBytes: getMaxBytes,
    deps: { readCappedStream: readCappedStream, nowMs: nowMs },
    opts,
  });
}
