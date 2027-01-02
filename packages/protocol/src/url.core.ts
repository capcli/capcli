import { utf8Bytes } from "./bytes.core.js";
import { hasCtrlChar } from "./constants.core.js";
import { DiagCode, contractError, createCapcliError } from "./diagnostics.core.js";
import type { UrlLike } from "./system.types.js";
import type { RawHttpResponse } from "./transport.types.js";

declare const URL: { new (url: string, base?: string): UrlLike };

export function parseUrl(raw: string, base?: string): UrlLike {
  return base === undefined ? new URL(raw) : new URL(raw, base);
}

const HOST_SUFFIX_RE = /\.$/;
const IPV6_BRACKET_RE = /^\[(.*)\]$/;

export const stripIpv6Brackets = (hostname: string): string => {
  const match = IPV6_BRACKET_RE.exec(hostname);
  return match !== null && match[1] !== undefined ? match[1] : hostname;
};

export const normalizeHostname = (rawHostname: string): string =>
  stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(HOST_SUFFIX_RE, "");

const bindUrlWithScheme = (rawAddr: string): string => {
  if (rawAddr.includes("://")) return rawAddr;
  if (rawAddr.startsWith(":")) return `http://127.0.0.1${rawAddr}`;
  return `http://${rawAddr}`;
};

const parseBindUrl = (rawAddr: string): UrlLike => {
  try {
    return parseUrl(bindUrlWithScheme(rawAddr));
  } catch {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid bind address ${JSON.stringify(rawAddr)}`, culprit: "caller" });
  }
};

function assertBindProtocolAndCredentials(url: UrlLike, allow_https: boolean): void {
  if (url.protocol !== "http:" && !(allow_https && url.protocol === "https:"))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `unsupported rpc protocol ${url.protocol}; terminate TLS externally`,
      culprit: "caller",
    });
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "bind address must not contain credentials", culprit: "caller" });
  if (url.search.length > 0 || url.hash.length > 0)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "bind address must not contain a query or fragment",
      culprit: "caller",
    });
}

export function parsePort(raw: string, opts?: { readonly allow_zero_port?: boolean | undefined }): number {
  const port = raw.length === 0 ? 0 : Number(raw);
  if (!/^\d+$/.test(raw) && raw.length !== 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid port ${JSON.stringify(raw)}`, culprit: "caller" });
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || Object.is(port, -0))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid port ${JSON.stringify(raw)}`, culprit: "caller" });
  if (port === 0 && opts?.allow_zero_port !== true)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `zero port requires explicit allow_zero_port in ${JSON.stringify(raw)}`,
      culprit: "caller",
    });
  return port;
}

const parseBindPort = (url: UrlLike, rawAddr: string, allow_zero_port: boolean): number => {
  try {
    return parsePort(url.port, { allow_zero_port });
  } catch {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid rpc port in ${rawAddr}`, culprit: "caller" });
  }
};

export interface BindAddr {
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly protocol: "http" | "https";
}

export function parseBindAddr(rawAddr: string, opts?: { readonly allow_zero_port?: boolean; readonly allow_https?: boolean }): BindAddr {
  if (rawAddr.length === 0 || /[\s\0\r\n]/.test(rawAddr))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid bind address ${JSON.stringify(rawAddr)}`, culprit: "caller" });
  const url = parseBindUrl(rawAddr);
  assertBindProtocolAndCredentials(url, opts?.allow_https === true);
  const port = parseBindPort(url, rawAddr, opts?.allow_zero_port === true);
  const hostname = normalizeHostname(url.hostname);
  if (hostname.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `empty hostname in ${rawAddr}`, culprit: "caller" });
  return { hostname, port, path: url.pathname.length > 0 ? url.pathname : "/", protocol: url.protocol === "https:" ? "https" : "http" };
}

const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

const isLoopbackIpLiteral = (host: string): boolean => {
  if (IPV4_LOOPBACK_RE.test(host)) return host.split(".").every((part) => Number(part) <= 255);
  const groups = host.split(":");
  if (groups.length < 3 || groups[groups.length - 1] !== "1") return false;
  return groups.slice(0, -1).every((group) => group === "" || /^0+$/.test(group));
};

export function isLoopbackHost(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const expanded = host.replace(/^::ffff:(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/, "$1");
  return isLoopbackIpLiteral(expanded);
}

export function isLoopbackAddress(address: string): boolean {
  return isLoopbackIpLiteral(normalizeHostname(address));
}

const MIRROR_URI_RE = /^(?:none|s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\s?#]*)?)$/;

export const assertMirrorUri = (raw: string): string => {
  if (!MIRROR_URI_RE.test(raw))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid --mirror ${JSON.stringify(raw)}; expected s3://<bucket>[/<prefix>] or none`,
      culprit: "caller",
    });
  return raw;
};

export const RPC_ADDR_HINT =
  "expected host:port[/path], http://host:port[/path], https://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock; port 1..65535; no query, fragment, or credentials";

export const SOCKET_PATH_MAX_BYTES = 103;
const DRIVE_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_INVALID_PATH_CHARS_RE = /[<>"|*]/;

const isWindowsFormPath = (path: string): boolean => DRIVE_ABS_PATH_RE.test(path) || path.includes("\\");

const socketBasename = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

function hasCleanSocketChars(path: string): boolean {
  if (path.length === 0 || utf8Bytes(path).length > SOCKET_PATH_MAX_BYTES) return false;
  if (hasCtrlChar(path) || path.includes("?") || path.includes("#")) return false;
  if (path.startsWith(" ") || path.endsWith(" ")) return false;
  if (path.startsWith("//") || path.startsWith("\\\\")) return false;
  if (isWindowsFormPath(path) && !hasCleanWindowsSegments(path)) return false;
  return true;
}

function hasCleanWindowsSegments(path: string): boolean {
  const rest = DRIVE_ABS_PATH_RE.test(path) ? path.slice(2) : path;
  if (rest.includes(":") || WINDOWS_INVALID_PATH_CHARS_RE.test(path)) return false;
  const segments = path.split(/[\\/]/);
  if (segments.some((seg) => seg.length === 0)) return false;
  return !segments.some((seg) => seg !== "." && seg !== ".." && (seg.endsWith(".") || seg.endsWith(" ")));
}

const hasSockSuffix = (path: string): boolean => {
  const base = socketBasename(path);
  return base.length > ".sock".length && base.endsWith(".sock");
};

const isBareSocketPath = (path: string): boolean =>
  hasCleanSocketChars(path) &&
  !path.includes("://") &&
  !/^[^/\\:\s?#]+:\d+(?:[\\/]|$)/.test(path) &&
  !/^\[[^\]]+\]:\d+/.test(path) &&
  Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) > 0 &&
  hasSockSuffix(path);

const isUnixSchemeSocketPath = (path: string): boolean => {
  if (!hasCleanSocketChars(path) || path.includes("://")) return false;
  if (DRIVE_ABS_PATH_RE.test(path) || path.startsWith("/")) return true;
  const firstSegment = path.split(/[\\/]/)[0] ?? "";
  if (firstSegment.includes("@") || firstSegment.includes(":")) return false;
  return isBareSocketPath(path);
};

const formatAddrHost = (hostname: string): string => (hostname.includes(":") ? `[${hostname}]` : hostname);

const isHostPortAddr = (raw: string): boolean =>
  raw.startsWith("http://") ||
  raw.startsWith("https://") ||
  /^[^/:\s?#]+:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^\[[^\]]+\]:\d+(\/[^\s?#]*)?$/.test(raw);

function normalizeHttpRpcAddr(raw: string, allow_https: boolean): string {
  let parsed: BindAddr;
  try {
    parsed = parseBindAddr(raw, { allow_https });
  } catch {
    throw contractError(`invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`);
  }
  return `${parsed.protocol}://${formatAddrHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
}

export function normalizeRpcAddrCore(raw: string, opts?: { readonly allow_https?: boolean }): string {
  if (raw.startsWith("ssh://"))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unsupported ssh:// rpc endpoint ${JSON.stringify(raw)}; ssh transport is not supported; use unix://<socket-path>, <dir>/<name>.sock, <drive>:\\<dir>\\<name>.sock, host:port[/path], http://host:port[/path], or https://host:port[/path]`,
      culprit: "caller",
    });
  if (raw.length === 0 || hasCtrlChar(raw) || raw.includes("?") || raw.includes("#"))
    throw contractError(`invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`);
  if (raw.startsWith("unix://")) return normalizeUnixSchemeAddr(raw);
  if (isBareSocketPath(raw)) return raw;
  if (raw.includes(" ") || raw.includes("\\")) throw contractError(`invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`);
  if (isHostPortAddr(raw)) return normalizeHttpRpcAddr(raw, opts?.allow_https === true);
  throw contractError(`invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`);
}

function normalizeUnixSchemeAddr(raw: string): string {
  const path = raw.slice("unix://".length);
  const native = /^\/([A-Za-z]:[\\/].*)$/.exec(path)?.[1] ?? path;
  if (!isUnixSchemeSocketPath(native)) throw contractError(`invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`);
  return `unix://${native}`;
}

export function socketEndpointPath(endpoint: string): string | undefined {
  const path = endpoint.startsWith("unix://") ? endpoint.slice("unix://".length) : endpoint;
  const native = /^\/([A-Za-z]:[\\/].*)$/.exec(path)?.[1] ?? path;
  return isUnixSchemeSocketPath(native) || isBareSocketPath(native) ? native : undefined;
}

const canonicalSocketPath = (path: string): string => {
  const slashed = path.replaceAll("\\", "/");
  return DRIVE_ABS_PATH_RE.test(path) ? slashed.toLowerCase() : slashed;
};

export function sameSocketEndpoint(a: string, b: string): boolean {
  const pathA = socketEndpointPath(a);
  const pathB = socketEndpointPath(b);
  return pathA !== undefined && pathB !== undefined && canonicalSocketPath(pathA) === canonicalSocketPath(pathB);
}

const STRICT_V4_RE = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;
const PURE_DECIMAL_RE = /^\d{1,10}$/;
const HEX_INTEGER_RE = /^0x[0-9a-f]+$/;
const NUMERIC_DOT_PART_RE = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9]\d*|0)$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;
const EMBEDDED_V4_RE = /^(?:(?:0|[1-9]\d{0,2})\.){3}(?:0|[1-9]\d{0,2})$/;

const BLOCKED_LOCAL_SUFFIXES: readonly string[] = [".localhost", ".local", ".internal"];
const BLOCKED_HOSTS: readonly string[] = ["localhost"];

function parseIpv4Groups(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num > 255) return null;
    nums.push(num);
  }
  const [a = -1, b = -1, c = -1, d = -1] = nums;
  return [a, b, c, d];
}

const BLOCKED_V4_PREFIXES: readonly (readonly [number, number, number])[] = [
  [0, -1, -1],
  [10, -1, -1],
  [127, -1, -1],
  [169, 254, -1],
  [192, 168, -1],
  [192, 31, 196],
  [192, 52, 193],
  [192, 88, 99],
  [192, 175, 48],
  [198, 51, 100],
  [203, 0, 113],
];

const BLOCKED_V4_SECOND_RANGES: readonly (readonly [number, number, number])[] = [
  [100, 64, 127],
  [172, 16, 31],
  [198, 18, 19],
];

const matchesBlockedV4Prefix = (a: number, b: number, c: number): boolean =>
  BLOCKED_V4_PREFIXES.some(([x, y, z]) => x === a && (y === -1 || y === b) && (z === -1 || z === c));

const matchesBlockedV4SecondRange = (a: number, b: number): boolean =>
  BLOCKED_V4_SECOND_RANGES.some(([x, lo, hi]) => x === a && b >= lo && b <= hi);

function isBlockedIpv4(a: number, b: number, c: number): boolean {
  if (a >= 224) return true;
  if (matchesBlockedV4Prefix(a, b, c)) return true;
  if (matchesBlockedV4SecondRange(a, b)) return true;
  return a === 192 && b === 0 && (c === 0 || c === 2);
}

function blockedByV4Groups(groups: readonly number[]): boolean {
  const [a = 256, b = 256, c = 256] = groups;
  return isBlockedIpv4(a, b, c);
}

const expandEmbeddedV4 = (raw: string): string | null => {
  const lastColon = raw.lastIndexOf(":");
  if (lastColon === -1 || !EMBEDDED_V4_RE.test(raw.slice(lastColon + 1))) return raw;
  const v4 = parseIpv4Groups(raw.slice(lastColon + 1));
  if (v4 === null) return null;
  const [a = 0, b = 0, c = 0, d = 0] = v4;
  return `${raw.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const parseIpv6Side = (side: string): readonly number[] | null => {
  if (side.length === 0) return [];
  const groups: number[] = [];
  for (const section of side.split(":")) {
    if (!HEX_GROUP_RE.test(section)) return null;
    groups.push(Number.parseInt(section, 16));
  }
  return groups;
};

const joinIpv6Halves = (left: readonly number[], right: readonly number[]): readonly number[] | null => {
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
};

function parseIpv6(raw: string): readonly number[] | null {
  const text = expandEmbeddedV4(raw);
  if (text === null || !text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0] ?? "");
    if (groups === null || groups.length !== 8) return null;
    return groups;
  }
  const left = parseIpv6Side(halves[0] ?? "");
  const right = parseIpv6Side(halves[1] ?? "");
  if (left === null || right === null) return null;
  return joinIpv6Halves(left, right);
}

const isUnspecifiedOrLoopbackV6 = (groups: readonly number[]): boolean =>
  groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1);

const mappedV4Blocked = (groups: readonly number[]): boolean | null => {
  if (!groups.slice(0, 5).every((group) => group === 0)) return null;
  if (groups[5] !== 0xffff && groups[6] === 0 && groups[7] === 0) return null;
  const hi = groups[6] ?? 0;
  const lo = groups[7] ?? 0;
  return isBlockedIpv4(hi >> 8, hi & 255, lo >> 8);
};

const hasBlockedV6Prefix = (first: number): boolean =>
  (first & 0xfe00) === 0xfc00 || (first >= 0xfe80 && first <= 0xfeff) || first >> 8 === 0xff;

const isNat64V6 = (groups: readonly number[]): boolean =>
  (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) ||
  (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001);

const isSpecialPurposeV6 = (groups: readonly number[]): boolean =>
  isNat64V6(groups) ||
  (groups[0] === 0x2001 && groups[1] === 0x0db8) ||
  (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0);

function isBlockedIpv6(ip: string): boolean {
  if (ip.includes("%")) return true;
  const groups = parseIpv6(ip);
  if (groups === null || groups.length !== 8) return true;
  if (isUnspecifiedOrLoopbackV6(groups)) return true;
  if (isSpecialPurposeV6(groups)) return true;
  const mapped = mappedV4Blocked(groups);
  if (mapped !== null) return mapped;
  return hasBlockedV6Prefix(groups[0] ?? 0);
}

const isNumericHostForm = (ip: string): boolean =>
  PURE_DECIMAL_RE.test(ip) ||
  HEX_INTEGER_RE.test(ip) ||
  (ip.includes(".") && ip.split(".").every((part) => NUMERIC_DOT_PART_RE.test(part)));

export function isBlockedIp(rawIp: string): boolean {
  const ip = normalizeHostname(rawIp);
  if (ip.length === 0) return false;
  if (ip.includes("%")) return true;
  if (ip.includes(":")) return isBlockedIpv6(ip);
  if (STRICT_V4_RE.test(ip)) {
    const groups = parseIpv4Groups(ip);
    return groups === null ? true : blockedByV4Groups(groups);
  }
  return isNumericHostForm(ip);
}

function assertEgressHostAllowed(host: string, egressHosts: readonly string[] | undefined): void {
  if (egressHosts === undefined) return;
  const allowed = egressHosts.some((entry) => {
    const clean = normalizeHostname(entry);
    return clean.length > 0 && (host === clean || host.endsWith(`.${clean}`));
  });
  if (!allowed)
    throw createCapcliError({ code: "E_IO_SSRF", remedy: `egress host ${JSON.stringify(host)} is not allowlisted`, culprit: "caller" });
}

const parseEgressUrl = (urlStr: string): UrlLike => {
  if (urlStr.length === 0 || /[\s\\\0\r\n]/.test(urlStr))
    throw createCapcliError({ code: "E_IO_SSRF", remedy: "invalid egress url characters", culprit: "caller" });
  try {
    return parseUrl(urlStr);
  } catch {
    throw createCapcliError({ code: "E_IO_SSRF", remedy: "invalid egress url", culprit: "caller" });
  }
};

function assertEgressProtocol(url: UrlLike, httpsOnly: boolean): void {
  if (url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:"))
    throw createCapcliError({ code: "E_IO_SSRF", remedy: `blocked egress protocol ${url.protocol}`, culprit: "caller" });
}

const egressHostname = (url: UrlLike): string => {
  const host = normalizeHostname(url.hostname);
  if (host.length === 0 || BLOCKED_HOSTS.includes(host) || BLOCKED_LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw createCapcliError({ code: "E_IO_SSRF", remedy: `blocked egress host ${JSON.stringify(host)}`, culprit: "caller" });
  }
  if (isBlockedIp(host))
    throw createCapcliError({ code: "E_IO_SSRF", remedy: `blocked private egress ip ${JSON.stringify(host)}`, culprit: "caller" });
  return host;
};

export interface EgressUrlOpts {
  readonly https_only?: boolean | undefined;
  readonly egress_hosts?: readonly string[] | undefined;
  readonly allow_loopback?: boolean | undefined;
  readonly s3?: boolean | undefined;
}

export function assertSafeEgressUrl(urlStr: string, opts: EgressUrlOpts = {}): UrlLike {
  const url = parseEgressUrl(urlStr);
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliError({ code: "E_IO_SSRF", remedy: "egress url must not embed credentials", culprit: "caller" });
  const loopback = isLoopbackHost(url.hostname.toLowerCase());
  if (opts.s3 === true) {
    if (url.protocol === "https:") {
      assertEgressHostAllowed(normalizeHostname(url.hostname), opts.egress_hosts);
      return url;
    }
    if (url.protocol === "http:" && loopback) return url;
    throw createCapcliError({ code: "E_IO_SSRF", remedy: "s3 endpoint must be https or loopback http", culprit: "caller" });
  }
  assertEgressProtocol(url, opts.https_only === true);
  if (opts.allow_loopback === true && loopback) return url;
  assertEgressHostAllowed(egressHostname(url), opts.egress_hosts);
  return url;
}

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
  readonly tls_present: boolean;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly https_message: string;
  readonly plaintext_message: string;
}

export function assertHttpBindPolicy(opts: HttpBindPolicyOptions): void {
  if (opts.https === true && !opts.tls_present)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: opts.https_message, culprit: "caller" });
  if (!isLoopbackHost(opts.hostname) && !opts.tls_present && opts.allow_plaintext_non_loopback !== true)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: opts.plaintext_message, culprit: "caller" });
}

export const httpRequireBearer = (hostname: string, tls_present: boolean): boolean => tls_present || !isLoopbackHost(hostname);

const AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/;

export function stripBearerPrefix(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (hasCtrlChar(header)) throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: "invalid authorization header" });
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  const match = AUTH_SCHEME_RE.exec(trimmed);
  if (match === null) return trimmed;
  const scheme = match[1] ?? "";
  const rest = match[2];
  if (scheme.toLowerCase() === "bearer") {
    if (rest === undefined || rest.length === 0 || /\s/.test(rest))
      throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: "invalid bearer <redacted> header" });
    return rest;
  }
  if (rest !== undefined)
    throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: `unsupported authorization scheme ${JSON.stringify(scheme)}` });
  return trimmed;
}

export function strictBearerToken(headers: Readonly<Record<string, string>>): string | null {
  const header = headers["authorization"];
  if (header === undefined) return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1] ?? null;
}

export type BearerAuthResult =
  | { readonly kind: "ok"; readonly token: string | null }
  | { readonly kind: "malformed" }
  | { readonly kind: "required" }
  | { readonly kind: "mismatch" };
