import { type Culprit, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcsCore } from "./jcs.core.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const assertSha256HexCore = (digest: string, culprit: Culprit = "caller"): string => {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid sha256 hex digest", culprit);
  return digest;
};

export const deriveTurnUuidCore = (permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string => {
  if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid turn uuid inputs");
  const hex = assertSha256HexCore(sha256(canonicalizeJcsCore([permitId, signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};
