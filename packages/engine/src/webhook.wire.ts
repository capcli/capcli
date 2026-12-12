import type { ResourceSpec, SchemaNode } from "@capcli/protocol";
import { admitSignal } from "./dispatch.wire";
import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { startBunWebhookServerAdapter } from "./http.adapter";
import { validateWebhookScopeCore } from "./permit.core";
import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
import type { EngineStoreHandle } from "./store.types";
import {
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatMetricsPrometheusCore,
} from "./webhook.core";

export function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
  targetSchema: SchemaNode,
): WebhookIngressResult {
  if (resource.webhook === undefined) return { httpStatus: 400 };
  const permit = readWebhookPermitAdapter(store, resource.id);
  if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
  const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
  assertWebhookSignatureCore(
    resource.webhook.scheme,
    input.headers,
    signedPayload,
    secrets,
    resource.webhook.toleranceSeconds,
    input.nowMs,
  );
  const hook = resource.webhook;
  const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
  const target =
    extracted.partitionKey !== undefined
      ? `${hook.target.split(".")[0]}:${extracted.partitionKey}.${hook.target.split(".")[1]}`
      : hook.target;
  const admitted = admitSignal(store, {
    target,
    payload: extracted.payload,
    schema: targetSchema,
    permitId: permit.id,
    signalId: newEngineUuidAdapter(),
    taint: permit.taint,
    requireClean: false,
    scopeKey: validateWebhookScopeCore(extracted.scopeKey),
  });
  return { httpStatus: 202, signalId: admitted.signal_id };
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
}

export function startWebhookServer(
  store: EngineStoreHandle,
  addr: string,
  entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[],
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  return startBunWebhookServerAdapter(
    addr,
    (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { httpStatus: 400 };
      const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
      const secrets = Object.values(resolveVaultSecretsAdapter(refs));
      return handleWebhookIngress(store, found.resource, { ...input, nowMs: nowMsAdapter() }, secrets, found.targetSchema);
    },
    () => renderPrometheusMetrics(store),
  );
}
