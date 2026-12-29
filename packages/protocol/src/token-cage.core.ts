import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { TOKEN_CAGE } from "./limits.core.js";

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`,
      culprit: "caller",
      measured: tokens,
      ceiling: tokenCeil,
    });
  if (bytes > byteCeil)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`,
      culprit: "caller",
      measured: bytes,
      ceiling: byteCeil,
    });
}
const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf" | "skill", readonly [number, number]>> = {
  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
  skill: [TOKEN_CAGE.SKILL_MD_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
};

export const estimateTokenCountCore = (utf8Bytes: number): number => Math.ceil(utf8Bytes / 4);

export function assertTokenCage(kind: "status" | "caps" | "leaf" | "skill" | "json", utf8Bytes: number): void {
  if (kind === "json") {
    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
      throw createCapcliError({
        code: DiagCode.E_NEEDS_INPUT,
        remedy: `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
        culprit: "caller",
        measured: utf8Bytes,
        ceiling: TOKEN_CAGE.ENVELOPE_MAX_BYTES,
      });
    }
    return;
  }
  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
  enforceCage(estimateTokenCountCore(utf8Bytes), tokCeil, utf8Bytes, byteCeil, kind);
}
