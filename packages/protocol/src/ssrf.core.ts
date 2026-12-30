import { createCapcliError } from "./diagnostics.core.js";
import { isLoopbackHost, normalizeHostname, parseUrl } from "./url.core.js";
import type { UrlLike } from "./url.types.js";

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
