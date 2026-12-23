import { createCapcliError } from "./diagnostics.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { assertSha256Hex } from "./primitives.core.js";

export const deriveTurnUuid = (permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string => {
  if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid turn uuid inputs" });
  const hex = assertSha256Hex(sha256(canonicalizeJcs([permitId, signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};
