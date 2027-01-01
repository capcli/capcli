import { createCapcliError } from "./diagnostics.core.js";
import type { RawHttpResponse } from "./http.types.js";
import { isLoopbackHost, normalizeHostname, parseUrl } from "./url.core.js";

function hostParts(hostHeader: string): { readonly host: string; readonly port: string } | null {
  if (!/^[A-Za-z0-9._\-:\[\]]+$/.test(hostHeader)) return null;
  try {
    const url = parseUrl(`http://${hostHeader}`);
    if (url.username.length > 0 || url.password.length > 0 || url.pathname !== "/" || url.search.length > 0) return null;
    return { host: normalizeHostname(url.hostname), port: url.port };
  } catch {
    return null;
  }
}

export function hostHeaderOk(hostHeader: string | undefined, bindHostname: string, serverPort: number): boolean {
  if (hostHeader === undefined || hostHeader.length === 0) return false;
  const parts = hostParts(hostHeader);
  if (parts === null || parts.host.length === 0) return false;
  if (parts.port.length > 0 && Number(parts.port) !== serverPort) return false;
  if (isLoopbackHost(bindHostname)) return isLoopbackHost(parts.host);
  if (bindHostname === "0.0.0.0" || bindHostname === "::") return true;
  return parts.host === normalizeHostname(bindHostname);
}

export const formatJsonHttpError = (status: number, message: string, extraHeaders?: Readonly<Record<string, string>>): RawHttpResponse => ({
  status,
  headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}), ...extraHeaders },
  body: JSON.stringify({ error: message }),
});

export interface HttpBindPolicyOptions {
  readonly hostname: string;
  readonly https?: boolean | undefined;
  readonly tlsPresent: boolean;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly httpsMessage: string;
  readonly plaintextMessage: string;
}

export function assertHttpBindPolicy(opts: HttpBindPolicyOptions): void {
  if (opts.https === true && !opts.tlsPresent)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: opts.httpsMessage, culprit: "caller" });
  if (!isLoopbackHost(opts.hostname) && !opts.tlsPresent && opts.allow_plaintext_non_loopback !== true)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: opts.plaintextMessage, culprit: "caller" });
}

export const httpRequireBearer = (hostname: string, tlsPresent: boolean): boolean => tlsPresent || !isLoopbackHost(hostname);
