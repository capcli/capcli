import { FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type { VerbResult } from "./surface.types";

export function utf8ByteLenCore(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  let cur: JcsValue = data;
  for (const seg of pickPath.split(".")) {
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)] ?? null;
    } else if (isJcsObject(cur)) {
      cur = cur[seg] ?? null;
    } else {
      return null;
    }
  }
  return cur;
}

function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
  if (measureWidth(text) <= maxCols) return text;
  let end = text.length;
  while (end > 3 && measureWidth(`${text.slice(0, end)}...`) > maxCols) end -= 1;
  return `${text.slice(0, end)}...`;
}

function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
  const entries = Object.entries(data);
  if (!isTty) return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return entries
    .map(([k, v], idx) => {
      const branch = idx === entries.length - 1 ? "└─" : "├─";
      const pad = " ".repeat(Math.max(1, maxKey - measureWidth(k) + 2));
      return truncateToWidth(`${branch} ${k}${pad}${JSON.stringify(v)}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
    })
    .join("\n");
}

export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
  const body = formatEntriesTree(result.data, isTty, measureWidth);
  const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
  return `${body}\n${footer}`;
}

export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  const tokenCount = Math.ceil(utf8Bytes / 4);
  switch (kind) {
    case "status":
      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
      break;
    case "caps":
      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
      break;
    case "leaf":
      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
      break;
    case "json":
      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
        throw createCapcliError(
          "E_BUDGET_EXHAUSTED",
          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
          "engine",
          utf8Bytes,
          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
        );
      break;
  }
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
  if (bytes > byteCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
}
