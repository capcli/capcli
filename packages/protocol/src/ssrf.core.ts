import { createCapcliError } from "./errors.core.js";
import { normalizeHostname } from "./url.core.js";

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

function isBlockedIpv4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function blockedByV4Groups(groups: readonly number[]): boolean {
  const [a = 256, b = 256, c = 256] = groups;
  return isBlockedIpv4(a, b, c);
}

function parseIpv6(raw: string): readonly number[] | null {
  let text = raw;
  const lastColon = raw.lastIndexOf(":");
  if (lastColon !== -1 && EMBEDDED_V4_RE.test(raw.slice(lastColon + 1))) {
    const v4 = parseIpv4Groups(raw.slice(lastColon + 1));
    if (v4 === null) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    text = `${raw.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  if (!text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): readonly number[] | null => {
    if (side.length === 0) return [];
    const groups: number[] = [];
    for (const section of side.split(":")) {
      if (!HEX_GROUP_RE.test(section)) return null;
      groups.push(Number.parseInt(section, 16));
    }
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseSide(halves[0] ?? "");
    if (groups === null || groups.length !== 8) return null;
    return groups;
  }
  const left = parseSide(halves[0] ?? "");
  const right = parseSide(halves[1] ?? "");
  if (left === null || right === null) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isBlockedIpv6(ip: string): boolean {
  const groups = parseIpv6(ip);
  if (groups === null || groups.length !== 8) return true;
  if (groups.every((g) => g === 0)) return true;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[6] !== 0 || groups[7] !== 0)) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return isBlockedIpv4(hi >> 8, hi & 255, lo >> 8);
  }
  const first = groups[0] ?? 0;
  if (first === 0xfc || first === 0xfd) return true;
  if (first >= 0xfe80 && first <= 0xfebf) return true;
  if (first >> 8 === 0xff) return true;
  return false;
}

export function isBlockedIpCore(rawIp: string): boolean {
  const ip = normalizeHostname(rawIp);
  if (ip.length === 0) return false;
  if (ip.includes(":")) return isBlockedIpv6(ip);
  if (STRICT_V4_RE.test(ip)) {
    const groups = parseIpv4Groups(ip);
    return groups === null ? true : blockedByV4Groups(groups);
  }
  if (PURE_DECIMAL_RE.test(ip) || HEX_INTEGER_RE.test(ip)) return true;
  if (ip.includes(".") && ip.split(".").every((part) => NUMERIC_DOT_PART_RE.test(part))) return true;
  return false;
}

function assertEgressHostAllowed(host: string, egressHosts: readonly string[] | undefined): void {
  if (egressHosts === undefined) return;
  const allowed = egressHosts.some((entry) => {
    const clean = normalizeHostname(entry);
    return clean.length > 0 && (host === clean || host.endsWith(`.${clean}`));
  });
  if (!allowed) throw createCapcliError("E_IO_SSRF", `egress host ${JSON.stringify(host)} is not allowlisted`, "caller");
}

export function assertSafeEgressUrlCore(
  urlStr: string,
  opts: { readonly httpsOnly: boolean; readonly egressHosts?: readonly string[] },
): URL {
  if (urlStr.length === 0 || /[\s\\\0\r\n]/.test(urlStr)) throw createCapcliError("E_IO_SSRF", "invalid egress url characters", "caller");
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw createCapcliError("E_IO_SSRF", `invalid egress url`, "caller");
  }
  if (url.protocol !== "https:" && (opts.httpsOnly || url.protocol !== "http:"))
    throw createCapcliError("E_IO_SSRF", `blocked egress protocol ${url.protocol}`, "caller");
  if (url.username.length > 0 || url.password.length > 0)
    throw createCapcliError("E_IO_SSRF", "egress url must not embed credentials", "caller");
  const host = normalizeHostname(url.hostname);
  if (host.length === 0 || BLOCKED_HOSTS.includes(host) || BLOCKED_LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw createCapcliError("E_IO_SSRF", `blocked egress host ${JSON.stringify(host)}`, "caller");
  }
  if (isBlockedIpCore(host)) throw createCapcliError("E_IO_SSRF", `blocked private egress ip ${JSON.stringify(host)}`, "caller");
  assertEgressHostAllowed(host, opts.egressHosts);
  return url;
}
