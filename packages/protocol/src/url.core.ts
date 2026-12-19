import { createCapcliError } from "./errors.core.js";

const HOST_SUFFIX_RE = /\.$/;
const IPV6_BRACKET_RE = /^\[(.*)\]$/;

export const stripIpv6Brackets = (hostname: string): string => {
  const match = IPV6_BRACKET_RE.exec(hostname);
  return match !== null && match[1] !== undefined ? match[1] : hostname;
};

export const normalizeHostname = (rawHostname: string): string =>
  stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(HOST_SUFFIX_RE, "");

export function parseBindAddrCore(
  rawAddr: string,
  opts?: { readonly allowZeroPort?: boolean },
): { readonly hostname: string; readonly port: number; readonly path: string } {
  if (rawAddr.length === 0 || /[\s\0\r\n]/.test(rawAddr))
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bind address ${JSON.stringify(rawAddr)}`, "caller");
  const withScheme = rawAddr.includes("://") ? rawAddr : rawAddr.startsWith(":") ? `http://127.0.0.1${rawAddr}` : `http://${rawAddr}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bind address ${JSON.stringify(rawAddr)}`, "caller");
  }
  if (url.protocol !== "http:")
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported rpc protocol ${url.protocol}; terminate TLS externally`, "caller");
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", `bind address must not contain credentials`, "caller");
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || Object.is(port, -0))
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid rpc port in ${rawAddr}`, "caller");
  if (port === 0 && opts?.allowZeroPort !== true)
    throw createCapcliError("E_CONTRACT_VIOLATION", `zero port requires explicit allowZeroPort in ${rawAddr}`, "caller");
  const hostname = normalizeHostname(url.hostname);
  if (hostname.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty hostname in ${rawAddr}`, "caller");
  return { hostname, port, path: url.pathname.length > 0 ? url.pathname : "/" };
}
