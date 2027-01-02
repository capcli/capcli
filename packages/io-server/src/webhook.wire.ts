import { CapcliDomainError, DEFAULT_SYSTEM_LIMITS, DiagCode } from "@capcli/protocol";
import { FROZEN_LIMITS, type MetricsAuthOptions, type RawHttpRequest } from "@capcli/protocol";
import type { JcsObject, JcsValue, RawHttpResponse, ResourceSpec, SchemaNode, TlsOptions, WebhookEntry } from "@capcli/protocol";
import type { WebhookIngressInput, WebhookIngressResult, WebhookScheme, WebhookServerHandle } from "@capcli/protocol";
import { decodeUtf8, fromEntries, getDotPath, isArrayOf, isJcsObject, isLoopbackHost, objectEntries } from "@capcli/protocol";
import { objectValues, parseBindAddr, parseJcs, parseSignalTarget } from "@capcli/protocol";
import { strictBearerToken, utf8Bytes, validateWebhookScopeCore } from "@capcli/protocol";
import { decodeBase64, decodeHex, encodeBase64, formatTypedHttpError, hmacSha256Bytes, hmacSha256Hex, newTraceId } from "@capcli/runtime";
import { nowMs, sha256Hex, startPolicyHttpServer, timingSafeEqBytes, timingSafeTokenEq, verifyEd25519Sync } from "@capcli/runtime";
import type { WebhookHost } from "./driver.types.js";
import { ioFail as fail } from "./io.core.js";

const webhookHeaderCore = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of objectEntries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};

const stripeSignaturePartsCore = (sigHdr: string): { readonly ts: string; readonly v1s: readonly string[] } => {
  let ts = "";
  const v1s: string[] = [];
  for (const part of sigHdr.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") ts = v;
    else if (k === "v1" && v.length > 0) v1s.push(v);
  }
  return { ts, v1s };
};

const getPath = (obj: JcsObject, pathExpr: string): JcsValue | undefined => {
  const hit = getDotPath(obj, pathExpr.replace(/^\$\./, ""));
  return hit.found ? hit.value : undefined;
};

const coerceKey = (val: JcsValue | undefined): string | undefined => {
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return undefined;
};

export function buildWebhookSignaturePayloadCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
): string {
  if (scheme === "rfc_standard") {
    const id = webhookHeaderCore(headers, "webhook-id");
    const ts = webhookHeaderCore(headers, "webhook-timestamp");
    if (id.length === 0 || ts.length === 0) throw fail(DiagCode.E_PERMIT_INVALID, "missing standard webhook headers");
    return `${id}.${ts}.${rawBody}`;
  }
  const ts =
    scheme === "stripe_v1"
      ? stripeSignaturePartsCore(webhookHeaderCore(headers, "stripe-signature")).ts
      : webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp");
  if (ts.length === 0)
    throw fail(
      DiagCode.E_PERMIT_INVALID,
      scheme === "stripe_v1" ? "missing stripe timestamp" : scheme === "ed25519" ? "missing ed25519 timestamp" : "missing hmac timestamp",
    );
  return `${ts}.${rawBody}`;
}

export function extractWebhookFields(
  rawBody: string,
  scope_key?: string,
  scope_key_from?: string,
  partition_key_from?: string,
  payload_map?: Readonly<Record<string, string>>,
): { readonly scope_key: string; readonly partition_key?: string | undefined; readonly payload: JcsObject } {
  const parsed = parseJcs(rawBody);
  if (!isJcsObject(parsed)) throw fail(DiagCode.E_CONTRACT_VIOLATION, "webhook body must be JSON object");
  const fromScope = scope_key_from !== undefined ? coerceKey(getPath(parsed, scope_key_from)) : undefined;
  const partition_key = partition_key_from !== undefined ? coerceKey(getPath(parsed, partition_key_from)) : undefined;
  const payload: JcsObject =
    payload_map !== undefined
      ? fromEntries(objectEntries(payload_map).map(([outK, srcPath]) => [outK, getPath(parsed, srcPath) ?? null]))
      : parsed;
  return { scope_key: scope_key ?? fromScope ?? "", ...(partition_key !== undefined ? { partition_key } : {}), payload };
}

export function isWebhookJsonContentTypeCore(headers: Readonly<Record<string, string>>): boolean {
  const contentType = webhookHeaderCore(headers, "content-type").split(";")[0]?.trim().toLowerCase() ?? "";
  return contentType === "application/json" || contentType.endsWith("+json");
}

export function deriveWebhookDedupKeyCore(
  resourceId: string,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
  sha256Hex: (text: string) => string,
  scheme?: WebhookScheme,
): string {
  const headerEventId = scheme === "rfc_standard" ? webhookHeaderCore(headers, "webhook-id").trim() : "";
  if (headerEventId.length > 0) return `wh:${resourceId}:evt:${headerEventId}`;
  try {
    const parsed = parseJcs(rawBody);
    if (isJcsObject(parsed) && typeof parsed["id"] === "string" && parsed["id"].length > 0) return `wh:${resourceId}:evt:${parsed["id"]}`;
    if (isJcsObject(parsed) && typeof parsed["id"] === "number" && Number.isFinite(parsed["id"]))
      return `wh:${resourceId}:evt:${String(parsed["id"])}`;
  } catch {
    return `wh:${resourceId}:sig:${sha256Hex(rawBody)}`;
  }
  return `wh:${resourceId}:sig:${sha256Hex(rawBody)}`;
}

export function formatWebhookTarget(baseTarget: string, partition_key?: string): string {
  if (partition_key === undefined || partition_key.length === 0) return baseTarget;
  const p = parseSignalTarget(baseTarget);
  return p.kind === "cell" && p.partition_key === undefined ? `${p.cell_id}:${partition_key}.${p.msg_name}` : baseTarget;
}

const assertTs = (rawTs: string, toleranceSeconds: number, nowMsValue: number): void => {
  const ts = Number(rawTs);
  if (!Number.isFinite(ts) || Math.abs(nowMsValue / 1_000 - ts) > toleranceSeconds)
    throw fail(DiagCode.E_PERMIT_INVALID, "webhook timestamp outside tolerance");
};

type WebhookVerifyInput = {
  readonly scheme: WebhookScheme;
  readonly headers: Readonly<Record<string, string>>;
  readonly signedPayload: string;
  readonly secrets: readonly string[];
  readonly toleranceSeconds: number;
  readonly nowMs: number;
};

const webhookTsOf = (scheme: WebhookScheme, headers: Readonly<Record<string, string>>): string =>
  scheme === "stripe_v1"
    ? stripeSignaturePartsCore(webhookHeaderCore(headers, "stripe-signature")).ts
    : scheme === "rfc_standard"
      ? webhookHeaderCore(headers, "webhook-timestamp")
      : webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp");

const SCHEME_VERIFIERS: Readonly<Record<WebhookScheme, (input: WebhookVerifyInput) => boolean>> = {
  hmac_sha256: ({ headers, signedPayload, secrets }) => {
    const given = (
      webhookHeaderCore(headers, "x-hub-signature-256") ||
      webhookHeaderCore(headers, "x-signature") ||
      webhookHeaderCore(headers, "webhook-signature")
    )
      .replace(/^sha256=/i, "")
      .toLowerCase();
    if (given.length === 0) return false;
    const givenBytes = decodeHex(given);
    return secrets.some((s) => timingSafeEqBytes(hmacSha256Bytes(utf8Bytes(s), signedPayload), givenBytes));
  },
  stripe_v1: ({ headers, signedPayload, secrets }) => {
    const { v1s } = stripeSignaturePartsCore(webhookHeaderCore(headers, "stripe-signature"));
    return secrets.some((s) => {
      const exp = utf8Bytes(hmacSha256Hex(s, signedPayload));
      return v1s.some((v) => timingSafeEqBytes(exp, utf8Bytes(v.toLowerCase())));
    });
  },
  rfc_standard: ({ headers, signedPayload, secrets }) => {
    const sigs = webhookHeaderCore(headers, "webhook-signature")
      .split(/\s+/)
      .filter((p) => p.startsWith("v1,"))
      .map((p) => p.slice(3));
    if (sigs.length === 0) return false;
    return secrets.some((s) => {
      const exp = hmacSha256Bytes(decodeBase64(s.replace(/^whsec_/, "")), signedPayload);
      return sigs.some((sig) => timingSafeEqBytes(exp, decodeBase64(sig)));
    });
  },
  ed25519: ({ headers, signedPayload, secrets }) => {
    const rawSig = webhookHeaderCore(headers, "x-signature-ed25519") || webhookHeaderCore(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBytes = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? decodeHex(rawSig) : decodeBase64(rawSig);
    return secrets.some((pub) => verifyEd25519Sync(pub, signedPayload, encodeBase64(sigBytes)));
  },
};

export async function assertWebhookSignature(input: WebhookVerifyInput): Promise<void> {
  if (input.secrets.length === 0) throw fail(DiagCode.E_PERMIT_INVALID, "missing webhook secret");
  assertTs(webhookTsOf(input.scheme, input.headers), input.toleranceSeconds, input.nowMs);
  if (!SCHEME_VERIFIERS[input.scheme](input)) throw fail(DiagCode.E_PERMIT_INVALID, "invalid webhook signature");
}

function mapWebhookErrorStatus(err: unknown): 400 | 401 | 429 {
  if (!(err instanceof CapcliDomainError)) return 400;
  const code = err.diagnostic.code;
  if (code === DiagCode.E_PERMIT_INVALID || code === DiagCode.E_PERMIT_REVOKED) return 401;
  if (code === DiagCode.E_QUEUE_FULL || code === DiagCode.E_THRASH_COOLDOWN || code === DiagCode.E_BUDGET_EXHAUSTED) return 429;
  return 400;
}

export async function handleWebhookIngress(args: {
  readonly host: WebhookHost;
  readonly resource: ResourceSpec;
  readonly input: WebhookIngressInput;
  readonly secrets: readonly string[];
  readonly target_schema: SchemaNode;
  readonly require_clean: boolean;
  readonly max_webhook_bytes?: number | undefined;
}): Promise<WebhookIngressResult> {
  const {
    host,
    resource,
    input,
    secrets,
    target_schema: targetSchema,
    require_clean: requireClean,
    max_webhook_bytes: maxWebhookBytes = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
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
    });
    const hook = resource.webhook;
    const extracted = extractWebhookFields(input.raw_body, hook.scope_key, hook.scope_key_from, hook.partition_key_from, hook.payload_map);
    const admitted = await host.admit(
      {
        target: formatWebhookTarget(hook.target, extracted.partition_key),
        payload: extracted.payload,
        schema: targetSchema,
        permit_id: permitId,
        signal_id: newTraceId(),
        dedup_key: deriveWebhookDedupKeyCore(resource.id, input.headers, input.raw_body, sha256Hex, resource.webhook.scheme),
        dedup_global: true,
        taint: "untrusted",
        require_clean: requireClean,
        scope_key: validateWebhookScopeCore(extracted.scope_key),
      },
      input.now_ms,
    );
    return { http_status: 202, signal_id: admitted.signal_id, deduplicated: admitted.deduplicated };
  } catch (err) {
    return { http_status: mapWebhookErrorStatus(err) };
  }
}

export type WebhookServerOptions = MetricsAuthOptions & {
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
};
export type StartWebhookServerOptions = WebhookServerOptions & {
  readonly max_webhook_bytes?: number | undefined;
  readonly render_metrics: () => string;
};

const metricsAuthorized = (req: RawHttpRequest, loopbackBind: boolean, opts: WebhookServerOptions): boolean => {
  const expected = opts.metrics_token;
  if (expected === undefined || expected.length === 0) return loopbackBind;
  const given = strictBearerToken(req.headers);
  return given !== null && timingSafeTokenEq(given, expected);
};

type OnWebhook = (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>;

async function handleWebhookPost(req: RawHttpRequest, onWebhook: OnWebhook, getMaxWebhookBytes: () => number): Promise<RawHttpResponse> {
  const resourceId = req.path.slice("/webhooks/".length);
  if (resourceId.length === 0 || resourceId.includes("/")) return formatTypedHttpError(400, "bad resource");
  if (req.body.byteLength > getMaxWebhookBytes()) return formatTypedHttpError(413, "payload too large");
  let rawBody: string;
  try {
    rawBody = decodeUtf8(req.body);
  } catch {
    return formatTypedHttpError(400, "invalid UTF-8 webhook payload");
  }
  const out = await onWebhook(resourceId, { headers: req.headers, raw_body: rawBody, now_ms: nowMs() });
  return {
    status: out.http_status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      out.signal_id !== undefined ? { signal_id: out.signal_id, deduplicated: out.deduplicated ?? false } : { status: out.http_status },
    ),
  };
}

export async function startWebhookHttpServer(input: {
  readonly addr: string;
  readonly onWebhook: OnWebhook;
  readonly onMetrics: () => string;
  readonly getMaxWebhookBytes: () => number;
  readonly opts?: WebhookServerOptions | undefined;
}): Promise<WebhookServerHandle> {
  const { addr, onWebhook, onMetrics, getMaxWebhookBytes, opts = {} } = input;
  const { hostname, port, protocol } = parseBindAddr(addr, { allow_zero_port: true, allow_https: true });
  const loopbackBind = isLoopbackHost(hostname);
  const server = startPolicyHttpServer(
    {
      hostname,
      port,
      https: protocol === "https",
      ...(opts.tls !== undefined ? { tls: opts.tls } : {}),
      require_bearer: false,
      allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
      https_message: "https webhook bind requires TLS cert/key options",
      plaintext_message:
        "refusing plaintext non-loopback webhook bind; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind",
      max_body_bytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      max_connections: 32,
    },
    async ({ req }) => {
      if (req.method === "GET" && req.path === "/metrics") {
        if (!metricsAuthorized(req, loopbackBind, opts)) return formatTypedHttpError(401, "unauthorized");
        return { status: 200, headers: { "content-type": "text/plain; version=0.0.4" }, body: onMetrics() };
      }
      if (req.method === "POST" && req.path.startsWith("/webhooks/")) {
        try {
          return await handleWebhookPost(req, onWebhook, getMaxWebhookBytes);
        } catch (err) {
          if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW)
            return formatTypedHttpError(413, "payload too large");
          throw err;
        }
      }
      return formatTypedHttpError(404, "not found");
    },
    (status, message) => formatTypedHttpError(status, message),
  );
  return { addr: `${server.hostname}:${server.port}`, stop: () => server.stop() };
}

export function startWebhookServer(
  host: WebhookHost,
  addr: string,
  entries: readonly WebhookEntry[],
  opts: StartWebhookServerOptions,
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  const getMaxBytes = (): number => opts.max_webhook_bytes ?? host.maxWebhookBytes() ?? DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes;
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
          target_schema: found.target_schema,
          require_clean: found.require_clean,
          max_webhook_bytes: getMaxBytes(),
        });
      } catch (err) {
        return { http_status: mapWebhookErrorStatus(err) };
      }
    },
    onMetrics: opts.render_metrics,
    getMaxWebhookBytes: getMaxBytes,
    opts,
  });
}
