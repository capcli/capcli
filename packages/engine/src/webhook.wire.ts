import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ResourceSpec,
  type SchemaNode,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  isArrayOf,
  objectValues,
} from "@capcli/protocol";
import { utf8Bytes } from "@capcli/protocol";
import {
  decodeBase64,
  decodeHex,
  encodeBase64,
  hmacSha256Bytes,
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqBytes,
  verifyEd25519Sync,
} from "@capcli/runtime";
import { newTraceId, nowMs } from "@capcli/runtime";
import { admitSignal } from "./dispatch-admit.wire.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { assertPermitRowActiveCore, validateWebhookScopeCore } from "./permit.core.js";
import { readWebhookPermit } from "./permit.repo.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";
import { resolveVaultSecrets } from "./vault.wire.js";
import { type WebhookServerOptions, startWebhookHttpServer } from "./webhook-http.wire.js";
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
  verifyEd25519: async (publicKey, signedPayload, signature) => verifyEd25519Sync(publicKey, signedPayload, encodeBase64(signature)),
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
  readonly store: EngineStore;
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
  if (resource.webhook === undefined) return { http_status: 400 };
  if (utf8Bytes(input.raw_body).byteLength > maxWebhookBytes) return { http_status: 413 };
  if (!isWebhookJsonContentTypeCore(input.headers)) return { http_status: 415 };
  try {
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, resource.id), "webhook permit", input.now_ms);
    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.raw_body);
    await assertWebhookSignatureCore({
      scheme: resource.webhook.scheme,
      headers: input.headers,
      signedPayload,
      secrets,
      toleranceSeconds: resource.webhook.tolerance_seconds,
      nowMs: input.now_ms,
      deps: WEBHOOK_CRYPTO,
    });
    const hook = resource.webhook;
    const extracted = extractWebhookFields(input.raw_body, hook.scope_key, hook.scope_key_from, hook.partition_key_from, hook.payload_map);
    const target = formatWebhookTarget(hook.target, extracted.partitionKey);
    const admitted = admitSignal(
      store,
      {
        target,
        payload: extracted.payload,
        schema: targetSchema,
        permit_id: permit.id,
        signal_id: newTraceId(),
        dedup_key: deriveWebhookDedupKeyCore(resource.id, input.headers, input.raw_body, sha256Hex),
        dedup_global: true,
        taint: "untrusted",
        require_clean: requireClean,
        scope_key: validateWebhookScopeCore(extracted.scopeKey),
      },
      input.now_ms,
    );
    return { http_status: 202, signal_id: admitted.signal_id, deduplicated: admitted.deduplicated };
  } catch (err) {
    return { http_status: mapWebhookErrorStatus(err instanceof Error ? err : null) };
  }
}

export interface WebhookServerEntry {
  readonly resource: ResourceSpec;
  readonly targetSchema: SchemaNode;
  readonly requireClean: boolean;
}

export interface StartWebhookServerOptions extends WebhookServerOptions {
  readonly maxWebhookBytes?: number | undefined;
  /** Surface-owned Prometheus rendering over engine numeric metrics. */
  readonly renderMetrics: () => string;
}

export function startWebhookServer(
  store: EngineStore,
  addr: string,
  entries: readonly WebhookServerEntry[],
  opts: StartWebhookServerOptions,
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  const getMaxBytes = () =>
    opts.maxWebhookBytes ?? readActiveRegistry(store)?.limits.max_webhook_payload_bytes ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
  return startWebhookHttpServer({
    addr,
    onWebhook: async (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { http_status: 400 };
      try {
        const refs = isArrayOf(found.resource.webhook.vault_ref) ? found.resource.webhook.vault_ref : [found.resource.webhook.vault_ref];
        const secrets = objectValues(
          resolveVaultSecrets(
            refs,
            deriveStateDirFromDbPathCore(store.dbPath),
            { backend: readInstanceConfig(store).vault.backend },
            store.caches.vaultCache,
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
        return { http_status: mapWebhookErrorStatus(err instanceof Error ? err : null) };
      }
    },
    onMetrics: opts.renderMetrics,
    getMaxWebhookBytes: getMaxBytes,
    deps: { nowMs },
    opts,
  });
}
