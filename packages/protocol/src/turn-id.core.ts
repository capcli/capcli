import { createCapcliError } from "./diagnostics.core.js";
import { assertSha256Hex } from "./ids.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import type { HmacFn } from "./wire.types.js";

/**
 * Turn UUID is HMAC-SHA256 keyed by permit id over the domain-separated
 * canonical message `["turn", signalId, opSeq]`, formatted as a version-5
 * UUID. Never a plain hash: permit ids are not secret, but the HMAC keying
 * keeps turn ids unforgeable from signal ids alone under a rotated permit.
 */
export const deriveTurnUuid = (permitId: string, signalId: string, opSeq: number, hmacSha256Hex: HmacFn): string => {
  if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid turn uuid inputs" });
  const hex = assertSha256Hex(hmacSha256Hex(permitId, canonicalizeJcs(["turn", signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};

/** IO idempotency key is the full HMAC-SHA256 hex keyed by permit id over `["io", invocationUuid]`. */
export const deriveIoIdempotencyKey = (permitId: string, invocationUuid: string, hmacSha256Hex: HmacFn): string => {
  if (permitId.length === 0 || invocationUuid.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid io idempotency key inputs" });
  return assertSha256Hex(hmacSha256Hex(permitId, canonicalizeJcs(["io", invocationUuid])), "engine");
};
