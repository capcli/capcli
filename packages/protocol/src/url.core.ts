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

function assertBindProtocolAndCredentials(url: URL): void {
  if (url.protocol !== "http:")
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `unsupported rpc protocol ${url.protocol}; terminate TLS externally`, "caller");
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", "bind address must not contain credentials", "caller");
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
  opts?: { readonly allowZeroPort?: boolean },
): { readonly hostname: string; readonly port: number; readonly path: string } {
  if (rawAddr.length === 0 || /[\s\0\r\n]/.test(rawAddr))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid bind address ${JSON.stringify(rawAddr)}`, "caller");
  const url = parseBindUrl(rawAddr);
  assertBindProtocolAndCredentials(url);
  const port = parseBindPort(url, rawAddr, opts?.allowZeroPort === true);
  const hostname = normalizeHostname(url.hostname);
  if (hostname.length === 0) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `empty hostname in ${rawAddr}`, "caller");
  return { hostname, port, path: url.pathname.length > 0 ? url.pathname : "/" };
}
