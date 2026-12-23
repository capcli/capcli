import { FROZEN_LIMITS, type JcsObject, objectEntries } from "@capcli/protocol";

const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const stripAnsi = (text: string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      i += 2;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
};
const graphemes = (text: string): readonly string[] => [...GRAPHEME_SEG.segment(stripAnsi(text))].map((s) => s.segment);

export function truncateToWidthCore(text: string, maxCols: number, measureWidth: (text: string) => number): string {
  const clean = stripAnsi(text);
  if (measureWidth(clean) <= maxCols) return text;
  const units = graphemes(clean);
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measureWidth(`${units.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
    else hi = mid - 1;
  }
  return `${units.slice(0, lo).join("")}...`;
}

export function formatTreeLinesCore(items: readonly string[], w: (s: string) => number): readonly string[] {
  return items.map((item, idx) => formatLineCore(`${idx === items.length - 1 ? "└─" : "├─"} ${item}`, w));
}

export function formatEntriesTreeCore(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
  const entries = objectEntries(data);
  const val = (v: JcsObject[string]): string => JSON.stringify(v);
  if (!isTty) return entries.map(([k, v]) => `${k}=${val(v)}`).join(" ");
  const valTty = (v: JcsObject[string], budget: number): string => truncateToWidthCore(JSON.stringify(v), budget, measureWidth);
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return formatTreeLinesCore(
    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${valTty(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`),
    measureWidth,
  ).join("\n");
}

export const formatLineCore = (text: string, w: (s: string) => number): string =>
  truncateToWidthCore(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);
