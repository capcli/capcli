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
  utf8Bytes,
  validateWebhookScopeCore,
} from "@capcli/protocol";
import {
  decodeBase64,
  decodeHex,
  encodeBase64,
  hmacSha256Bytes,
  hmacSha256Hex,
  newTraceId,
  nowMs,
  sha256Hex,
  timingSafeEqBytes,
  verifyEd25519Sync,
} from "@capcli/runtime";
import type { WebhookHost } from "./driver.types.js";
import { type WebhookServerOptions, startWebhookHttpServer } from "./webhook-http.wire.js";
import {
  buildWebhookSignaturePayloadCore,
  deriveWebhookDedupKeyCore,
  extractWebhookFields,
  formatWebhookTarget,
  isWebhookJsonContentTypeCore,
} from "./webhook-parse.core.js";
import { type WebhookCryptoDeps, assertWebhookSignature } from "./webhook-verify.wire.js";

const WEBHOOK_CRYPTO: WebhookCryptoDeps = {
  hmacSha256Hex: hmacSha256Hex,
  hmacSha256Bytes: hmacSha256Bytes,
  timingSafeEqBuf: timingSafeEqBytes,
  decodeBase64: decodeBase64,
  decodeHex: decodeHex,
  verify_ed25519_sig: async (publicKey, signedPayload, signature) => verifyEd25519Sync(publicKey, signedPayload, encodeBase64(signature)),
};

function mapWebhookErrorStatus(err: unknown): 400 | 401 | 429 {
  if (!(err instanceof CapcliDomainError)) return 400;
  const code = err.diagnostic.code;
  if (code === DiagCode.E_PERMIT_INVALID || code === DiagCode.E_PERMIT_REVOKED) return 401;
  if (code === DiagCode.E_QUEUE_FULL || code === DiagCode.E_THRASH_COOLDOWN || code === DiagCode.E_BUDGET_EXHAUSTED) return 429;
  return 400;
}

export const deriveWebhookDedupKey = (resourceId: string, rawBody: string): string =>
  deriveWebhookDedupKeyCore(resourceId, {}, rawBody, sha256Hex);

export async function handleWebhookIngress(args: {
  readonly host: WebhookHost;
  readonly resource: ResourceSpec;
  readonly input: WebhookIngressInput;
  readonly secrets: readonly string[];
  readonly targetSchema: SchemaNode;
  readonly requireClean: boolean;
  readonly maxWebhookBytes?: number | undefined;
}): Promise<WebhookIngressResult> {
  const {
    host,
    resource,
    input,
    secrets,
    targetSchema,
    requireClean,
    maxWebhookBytes = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
  } = args;
  if (resource.webhook === undefined) return { http_status: 400 };
  if (!Number.isSafeInteger(maxWebhookBytes) || maxWebhookBytes < 0) return { http_status: 413 };
  if (utf8Bytes(input.raw_body).byteLength > maxWebhookBytes) return { http_status: 413 };
  if (!isWebhookJsonContentTypeCore(input.headers)) return { http_status: 415 };
  try {
    const permitId = await host.resolveWebhookPermit(resource.id, input.now_ms);
    const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.raw_body);
    await assertWebhookSignature({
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
    const admitted = await host.admit(
      {
        target,
        payload: extracted.payload,
        schema: targetSchema,
        permit_id: permitId,
        signal_id: newTraceId(),
        dedup_key: deriveWebhookDedupKeyCore(resource.id, input.headers, input.raw_body, sha256Hex, resource.webhook.scheme),
        dedup_global: true,
        taint: "untrusted",
        require_clean: requireClean,
        scope_key: validateWebhookScopeCore(extracted.scopeKey),
      },
      input.now_ms,
    );
    return { http_status: 202, signal_id: admitted.signal_id, deduplicated: admitted.deduplicated };
  } catch (err) {
    return { http_status: mapWebhookErrorStatus(err) };
  }
}

export interface WebhookServerEntry {
  readonly resource: ResourceSpec;
  readonly targetSchema: SchemaNode;
  readonly requireClean: boolean;
}

export interface StartWebhookServerOptions extends WebhookServerOptions {
  readonly maxWebhookBytes?: number | undefined;
  readonly renderMetrics: () => string;
}

export function startWebhookServer(
  host: WebhookHost,
  addr: string,
  entries: readonly WebhookServerEntry[],
  opts: StartWebhookServerOptions,
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  const getMaxBytes = (): number => opts.maxWebhookBytes ?? host.maxWebhookBytes() ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
  return startWebhookHttpServer({
    addr,
    onWebhook: async (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { http_status: 400 };
      try {
        const refs = isArrayOf(found.resource.webhook.vault_ref) ? found.resource.webhook.vault_ref : [found.resource.webhook.vault_ref];
        const secrets = objectValues(host.vaultSecrets(refs));
        return await handleWebhookIngress({
          host,
          resource: found.resource,
          input,
          secrets,
          targetSchema: found.targetSchema,
          requireClean: found.requireClean,
          maxWebhookBytes: getMaxBytes(),
        });
      } catch (err) {
        return { http_status: mapWebhookErrorStatus(err) };
      }
    },
    onMetrics: opts.renderMetrics,
    getMaxWebhookBytes: getMaxBytes,
    deps: { nowMs },
    opts,
  });
}
