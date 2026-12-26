import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { hasCtrlChar } from "./ids.core.js";
import type { UrlParts } from "./url.types.js";
import { utf8Bytes } from "./utf8.core.js";

declare const URL: { new (url: string, base?: string): UrlParts };

/** Parses with the host URL implementation, exposed only as structural parts. Throws on invalid input. */
export function parseUrl(raw: string, base?: string): UrlParts {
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

const parseBindUrl = (rawAddr: string): UrlParts => {
  try {
    return parseUrl(bindUrlWithScheme(rawAddr));
  } catch {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid bind address ${JSON.stringify(rawAddr)}`, culprit: "caller" });
  }
};

function assertBindProtocolAndCredentials(url: UrlParts, allowHttps: boolean): void {
  if (url.protocol !== "http:" && !(allowHttps && url.protocol === "https:"))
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

const parseBindPort = (url: UrlParts, rawAddr: string, allowZeroPort: boolean): number => {
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || Object.is(port, -0))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid rpc port in ${rawAddr}`, culprit: "caller" });
  if (port === 0 && !allowZeroPort)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `zero port requires explicit allowZeroPort in ${rawAddr}`,
      culprit: "caller",
    });
  return port;
};

export function parseBindAddr(
  rawAddr: string,
  opts?: { readonly allowZeroPort?: boolean; readonly allowHttps?: boolean },
): { readonly hostname: string; readonly port: number; readonly path: string; readonly protocol: "http" | "https" } {
  if (rawAddr.length === 0 || /[\s\0\r\n]/.test(rawAddr))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid bind address ${JSON.stringify(rawAddr)}`, culprit: "caller" });
  const url = parseBindUrl(rawAddr);
  assertBindProtocolAndCredentials(url, opts?.allowHttps === true);
  const port = parseBindPort(url, rawAddr, opts?.allowZeroPort === true);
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

/** sun_path capacity shared by POSIX and Windows AF_UNIX, excluding the NUL terminator. */
const SOCKET_PATH_MAX_BYTES = 107;
const DRIVE_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_INVALID_PATH_CHARS_RE = /[<>"|*]/;

/** Windows-form paths (drive-absolute or backslash-separated) follow Windows path law on every host. */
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
  // Win32 collapses empty segments and strips trailing dots/spaces per segment; reject what it would rewrite.
  const segments = path.split(/[\\/]/);
  if (segments.some((seg) => seg.length === 0)) return false;
  return !segments.some((seg) => seg !== "." && seg !== ".." && (seg.endsWith(".") || seg.endsWith(" ")));
}

const hasSockSuffix = (path: string): boolean => {
  const base = socketBasename(path);
  return base.length > ".sock".length && base.endsWith(".sock");
};

/** Bare socket path: a directory, a separator, and a `<name>.sock` basename. Spaces inside the path are native. */
const isBareSocketPath = (path: string): boolean =>
  hasCleanSocketChars(path) &&
  !path.includes("://") &&
  // `host:port/...` and `[ipv6]:port/...` stay host:port addrs even when the path ends in `.sock`.
  !/^[^/\\:\s?#]+:\d+(?:[\\/]|$)/.test(path) &&
  !/^\[[^\]]+\]:\d+/.test(path) &&
  Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) > 0 &&
  hasSockSuffix(path);

/** Path part of a `unix://` addr: absolute POSIX, drive-absolute Windows, or a bare `<dir>/<name>.sock`. */
const isUnixSchemeSocketPath = (path: string): boolean => {
  if (!hasCleanSocketChars(path) || path.includes("://")) return false;
  if (DRIVE_ABS_PATH_RE.test(path) || path.startsWith("/")) return true;
  const firstSegment = path.split(/[\\/]/)[0] ?? "";
  // An authority-like first segment (`user@host`, `host:port`) is credentials/host ambiguity, not a directory.
  if (firstSegment.includes("@") || firstSegment.includes(":")) return false;
  return isBareSocketPath(path);
};

const invalidRpcAddr = (raw: string): Error =>
  createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`,
    culprit: "caller",
  });

const formatAddrHost = (hostname: string): string => (hostname.includes(":") ? `[${hostname}]` : hostname);

const isHostPortAddr = (raw: string): boolean =>
  raw.startsWith("http://") ||
  raw.startsWith("https://") ||
  /^[^/:\s?#]+:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^\[[^\]]+\]:\d+(\/[^\s?#]*)?$/.test(raw);

function normalizeHttpRpcAddr(raw: string, allowHttps: boolean): string {
  let parsed: ReturnType<typeof parseBindAddr>;
  try {
    parsed = parseBindAddr(raw, { allowHttps });
  } catch {
    throw invalidRpcAddr(raw);
  }
  return `${parsed.protocol}://${formatAddrHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
}

/**
 * Single-owner rpc addr grammar for `--rpc-addr`, `CAPCLI_ENDPOINT`, and recorded endpoints.
 * Socket paths keep their native separators and spaces; `unix:///C:/...` canonicalizes to `unix://C:/...`.
 */
export function normalizeRpcAddrCore(raw: string, opts?: { readonly allowHttps?: boolean }): string {
  if (raw.startsWith("ssh://"))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unsupported ssh:// rpc endpoint ${JSON.stringify(raw)}; ssh transport is not supported; use unix://<socket-path>, <dir>/<name>.sock, <drive>:\\<dir>\\<name>.sock, host:port[/path], http://host:port[/path], or https://host:port[/path]`,
      culprit: "caller",
    });
  if (raw.length === 0 || hasCtrlChar(raw) || raw.includes("?") || raw.includes("#")) throw invalidRpcAddr(raw);
  if (raw.startsWith("unix://")) return normalizeUnixSchemeAddr(raw);
  if (isBareSocketPath(raw)) return raw;
  if (raw.includes(" ") || raw.includes("\\")) throw invalidRpcAddr(raw);
  if (isHostPortAddr(raw)) return normalizeHttpRpcAddr(raw, opts?.allowHttps === true);
  throw invalidRpcAddr(raw);
}

function normalizeUnixSchemeAddr(raw: string): string {
  const path = raw.slice("unix://".length);
  const native = /^\/([A-Za-z]:[\\/].*)$/.exec(path)?.[1] ?? path;
  if (!isUnixSchemeSocketPath(native)) throw invalidRpcAddr(raw);
  return `unix://${native}`;
}

/** Native socket path for a socket endpoint (`unix://` stripped), or undefined for http(s) endpoints. */
export function socketEndpointPath(endpoint: string): string | undefined {
  const path = endpoint.startsWith("unix://") ? endpoint.slice("unix://".length) : endpoint;
  const native = /^\/([A-Za-z]:[\\/].*)$/.exec(path)?.[1] ?? path;
  return isUnixSchemeSocketPath(native) || isBareSocketPath(native) ? native : undefined;
}

const canonicalSocketPath = (path: string): string => {
  const slashed = path.replaceAll("\\", "/");
  // Drive-absolute paths compare under Windows semantics: separator- and case-insensitive.
  return DRIVE_ABS_PATH_RE.test(path) ? slashed.toLowerCase() : slashed;
};

/** True when both endpoints name the same socket file across `unix://`, separator, and drive-case spellings. */
export function sameSocketEndpoint(a: string, b: string): boolean {
  const pathA = socketEndpointPath(a);
  const pathB = socketEndpointPath(b);
  return pathA !== undefined && pathB !== undefined && canonicalSocketPath(pathA) === canonicalSocketPath(pathB);
}
