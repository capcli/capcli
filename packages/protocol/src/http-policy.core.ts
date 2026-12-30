import { concatBytes } from "./bytes.core.js";
import { createCapcliError } from "./diagnostics.core.js";
import type { RawHttpParseResult, RawHttpRequest, RawHttpResponse } from "./http.types.js";
import { hasCtrlChar } from "./ids.core.js";
import { objectEntries } from "./object.core.js";
import { isLoopbackHost, normalizeHostname, parseUrl } from "./url.core.js";
import { decodeUtf8, decodeUtf8Lossy, utf8Bytes } from "./utf8.core.js";

const MAX_HEADER_BYTES = 65_536;
const MAX_HEADERS = 100;
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SINGLETON_HEADERS: Readonly<Record<string, boolean>> = {
  host: true,
  authorization: true,
  "content-length": true,
  "transfer-encoding": true,
  origin: true,
  "content-type": true,
  expect: true,
};
const STATUS_TEXT: Readonly<Record<number, string>> = {
  200: "OK",
  202: "Accepted",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  409: "Conflict",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

const parseError = (status: number, message: string): RawHttpParseResult => ({ kind: "error", status, message });
const incomplete = (expectContinue = false): RawHttpParseResult => ({ kind: "incomplete", expectContinue });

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

const findHeaderEnd = (bytes: Uint8Array): number => {
  for (let i = 0; i + 3 < bytes.byteLength; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
};

function parseRequestLine(
  line: string,
): { readonly method: string; readonly target: string; readonly version: string } | RawHttpParseResult {
  const parts = line.split(" ");
  if (parts.length !== 3) return parseError(400, "malformed request line");
  const [method = "", target = "", version = ""] = parts;
  if (!TOKEN_RE.test(method) || method !== method.toUpperCase()) return parseError(400, "malformed request method");
  if (version !== "HTTP/1.1" && version !== "HTTP/1.0") return parseError(400, "unsupported http version");
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("#") || hasCtrlChar(target) || target.includes(" ")) {
    return parseError(403, "absolute-uri request target rejected");
  }
  return { method, target, version };
}

function splitHeaderLine(line: string): { readonly name: string; readonly value: string } | RawHttpParseResult {
  if (line.startsWith(" ") || line.startsWith("\t")) return parseError(400, "folded header rejected");
  const colon = line.indexOf(":");
  const name = colon > 0 ? line.slice(0, colon).toLowerCase() : "";
  const value = colon > 0 ? line.slice(colon + 1).trim() : "";
  if (!TOKEN_RE.test(name) || hasCtrlChar(value, "\t")) return parseError(400, "malformed header");
  return { name, value };
}

function parseHeaderLines(lines: readonly string[]): { readonly headers: Readonly<Record<string, string>> } | RawHttpParseResult {
  if (lines.length > MAX_HEADERS) return parseError(400, "too many headers");
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const split = splitHeaderLine(line);
    if ("kind" in split) return split;
    if (headers[split.name] !== undefined && SINGLETON_HEADERS[split.name] === true) {
      return parseError(
        split.name === "host" ? 403 : 400,
        split.name === "host" ? "host header rejected" : `duplicate ${split.name} header`,
      );
    }
    headers[split.name] = headers[split.name] === undefined ? split.value : `${headers[split.name]}, ${split.value}`;
  }
  return { headers };
}

type Head = {
  readonly method: string;
  readonly target: string;
  readonly version: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyStart: number;
};

function parseHead(bytes: Uint8Array): Head | RawHttpParseResult {
  const end = findHeaderEnd(bytes);
  if (end === -1) return bytes.byteLength > MAX_HEADER_BYTES ? parseError(400, "headers too large") : incomplete();
  if (end > MAX_HEADER_BYTES) return parseError(400, "headers too large");
  let text: string;
  try {
    text = decodeUtf8(bytes.subarray(0, end));
  } catch {
    return parseError(400, "malformed headers");
  }
  const lines = text.split("\r\n");
  const requestLine = parseRequestLine(lines[0] ?? "");
  if ("kind" in requestLine) return requestLine;
  const parsedHeaders = parseHeaderLines(lines.slice(1));
  if ("kind" in parsedHeaders) return parsedHeaders;
  const headers = parsedHeaders.headers;
  if (headers["host"] === undefined || headers["host"].length === 0) return parseError(403, "host header rejected");
  return { ...requestLine, headers, bodyStart: end + 4 };
}

const expectContinue = (head: Head): boolean => head.headers["expect"]?.toLowerCase() === "100-continue";

function contentLengthBody(bytes: Uint8Array, head: Head, maxBodyBytes: number): RawHttpParseResult {
  const raw = head.headers["content-length"];
  if (raw === undefined) return finishRequest(head, new Uint8Array());
  if (!/^\d+$/.test(raw)) return parseError(400, "malformed content-length");
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) return parseError(400, "malformed content-length");
  if (length > maxBodyBytes) return parseError(413, "request body too large");
  const available = bytes.byteLength - head.bodyStart;
  if (available < length) return incomplete(expectContinue(head));
  return finishRequest(head, bytes.slice(head.bodyStart, head.bodyStart + length));
}

const findCrlf = (bytes: Uint8Array, from: number): number => {
  for (let i = from; i + 1 < bytes.byteLength; i += 1) if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  return -1;
};

function chunkedBody(bytes: Uint8Array, head: Head, maxBodyBytes: number): RawHttpParseResult {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let pos = head.bodyStart;
  for (;;) {
    const lineEnd = findCrlf(bytes, pos);
    if (lineEnd === -1) return incomplete(expectContinue(head));
    const sizeText = decodeUtf8Lossy(bytes.subarray(pos, lineEnd)).split(";", 1)[0]?.trim() ?? "";
    if (!/^[0-9A-Fa-f]+$/.test(sizeText)) return parseError(400, "malformed chunk size");
    const size = Number.parseInt(sizeText, 16);
    pos = lineEnd + 2;
    if (size === 0) return trailerEnd(bytes, pos, head, chunks);
    total += size;
    if (total > maxBodyBytes) return parseError(413, "request body too large");
    if (bytes.byteLength < pos + size + 2) return incomplete(expectContinue(head));
    if (bytes[pos + size] !== 13 || bytes[pos + size + 1] !== 10) return parseError(400, "malformed chunk");
    chunks.push(bytes.slice(pos, pos + size));
    pos += size + 2;
  }
}

function trailerEnd(bytes: Uint8Array, pos: number, head: Head, chunks: readonly Uint8Array[]): RawHttpParseResult {
  if (bytes.byteLength >= pos + 2 && bytes[pos] === 13 && bytes[pos + 1] === 10) return finishRequest(head, concatBytes(chunks));
  const end = findHeaderEnd(bytes.subarray(pos - 2));
  if (end === -1) return incomplete(expectContinue(head));
  return finishRequest(head, concatBytes(chunks));
}

function finishRequest(head: Head, body: Uint8Array): RawHttpParseResult {
  const path = head.target.split("?", 1)[0] ?? "";
  const request: RawHttpRequest = { method: head.method, target: head.target, path, version: head.version, headers: head.headers, body };
  return { kind: "request", request };
}

export function parseRawHttpRequest(bytes: Uint8Array, maxBodyBytes: number): RawHttpParseResult {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) return parseError(400, "invalid body cap");
  const head = parseHead(bytes);
  if ("kind" in head) return head;
  const transferEncoding = head.headers["transfer-encoding"];
  if (transferEncoding !== undefined && head.headers["content-length"] !== undefined) {
    return parseError(400, "content-length with transfer-encoding rejected");
  }
  if (transferEncoding !== undefined) {
    return transferEncoding.toLowerCase() === "chunked"
      ? chunkedBody(bytes, head, maxBodyBytes)
      : parseError(400, "unsupported transfer-encoding");
  }
  return contentLengthBody(bytes, head, maxBodyBytes);
}

export const formatJsonHttpError = (status: number, message: string, extraHeaders?: Readonly<Record<string, string>>): RawHttpResponse => ({
  status,
  headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}), ...extraHeaders },
  body: JSON.stringify({ error: message }),
});

export function formatRawHttpResponse(res: RawHttpResponse, omitBody = false): Uint8Array {
  const body = typeof res.body === "string" ? utf8Bytes(res.body) : (res.body ?? new Uint8Array());
  const headers = objectEntries(res.headers ?? {}).filter(([name]) => {
    const lower = name.toLowerCase();
    return lower !== "content-length" && lower !== "connection" && lower !== "transfer-encoding";
  });
  const lines = [
    `HTTP/1.1 ${res.status} ${STATUS_TEXT[res.status] ?? "Status"}`,
    ...headers.map(([name, value]) => `${name}: ${value.replace(/[\r\n]/g, " ")}`),
    `content-length: ${body.byteLength}`,
    "connection: close",
    "",
    "",
  ];
  return concatBytes([utf8Bytes(lines.join("\r\n")), omitBody ? new Uint8Array() : body]);
}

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
