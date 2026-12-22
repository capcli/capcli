import { createCapcliErrorCore } from "./errors.core.js";
import type { UrlConstructor } from "./url.types.js";

declare const URL: UrlConstructor;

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

const parseBindUrl = (rawAddr: string): URL => {
  try {
    return new URL(bindUrlWithScheme(rawAddr));
  } catch {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid bind address ${JSON.stringify(rawAddr)}`, "caller");
  }
};

function assertBindProtocolAndCredentials(url: URL, allowHttps: boolean): void {
  if (url.protocol !== "http:" && !(allowHttps && url.protocol === "https:"))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `unsupported rpc protocol ${url.protocol}; terminate TLS externally`, "caller");
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", "bind address must not contain credentials", "caller");
  if (url.search.length > 0 || url.hash.length > 0)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", "bind address must not contain a query or fragment", "caller");
}

const parseBindPort = (url: URL, rawAddr: string, allowZeroPort: boolean): number => {
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || Object.is(port, -0))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid rpc port in ${rawAddr}`, "caller");
  if (port === 0 && !allowZeroPort)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `zero port requires explicit allowZeroPort in ${rawAddr}`, "caller");
  return port;
};

export function parseBindAddr(
  rawAddr: string,
  opts?: { readonly allowZeroPort?: boolean; readonly allowHttps?: boolean },
): { readonly hostname: string; readonly port: number; readonly path: string; readonly protocol: "http" | "https" } {
  if (rawAddr.length === 0 || /[\s\0\r\n]/.test(rawAddr))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid bind address ${JSON.stringify(rawAddr)}`, "caller");
  const url = parseBindUrl(rawAddr);
  assertBindProtocolAndCredentials(url, opts?.allowHttps === true);
  const port = parseBindPort(url, rawAddr, opts?.allowZeroPort === true);
  const hostname = normalizeHostname(url.hostname);
  if (hostname.length === 0) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `empty hostname in ${rawAddr}`, "caller");
  return { hostname, port, path: url.pathname.length > 0 ? url.pathname : "/", protocol: url.protocol === "https:" ? "https" : "http" };
}

const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function isLoopbackHostCore(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (IPV4_LOOPBACK_RE.test(host)) return host.split(".").every((part) => Number(part) <= 255);
  const expanded = host.replace(/^::ffff:(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/, "$1");
  if (expanded !== host) return isLoopbackHostCore(expanded);
  const groups = host.split(":");
  if (groups.length < 3 || groups[groups.length - 1] !== "1") return false;
  return groups.slice(0, -1).every((group) => group === "" || /^0+$/.test(group));
}
