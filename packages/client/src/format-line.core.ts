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

export function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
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

export function formatTreeLines(items: readonly string[], w: (s: string) => number): readonly string[] {
  return items.map((item, idx) => formatLine(`${idx === items.length - 1 ? "└─" : "├─"} ${item}`, w));
}

export function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
  const entries = objectEntries(data);
  const val = (v: JcsObject[string]): string => JSON.stringify(v);
  if (!isTty) return entries.map(([k, v]) => `${k}=${val(v)}`).join(" ");
  const valTty = (v: JcsObject[string], budget: number): string => truncateToWidth(JSON.stringify(v), budget, measureWidth);
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return formatTreeLines(
    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${valTty(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`),
    measureWidth,
  ).join("\n");
}

export const formatLine = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);

export const joinWithNext = (lines: readonly string[], w: (s: string) => number, nextCommand: string): string =>
  [...lines, formatLine(`> next: ${nextCommand}`, w)].join("\n");

const formatCell = (value: JcsObject[string] | undefined): string => {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return JSON.stringify(value);
};

function collectColumns(entities: readonly JcsObject[], explicit?: readonly string[]): readonly string[] {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const cols: string[] = [];
  for (const entity of entities) {
    for (const key of Object.keys(entity)) {
      if (!cols.includes(key)) cols.push(key);
    }
  }
  return cols;
}

export function renderEntitiesTable(entities: readonly JcsObject[], columns?: readonly string[], terminalWidth?: number): string {
  if (entities.length === 0) return "(empty)";
  const cols = collectColumns(entities, columns);
  const maxColWidth = Math.max(12, Math.floor(((terminalWidth ?? 100) - cols.length * 2) / cols.length));
  const truncate = (text: string): string => (text.length > maxColWidth ? `${text.slice(0, maxColWidth - 1)}…` : text);
  const widths = cols.map((col) => entities.reduce((maxW, entity) => Math.max(maxW, truncate(formatCell(entity[col])).length), col.length));
  const header = `\u001b[1;36m ${cols.map((col, idx) => col.toUpperCase().padEnd(widths[idx] ?? col.length)).join("  ")}\u001b[0m`;
  const rows = entities.map(
    (entity) => ` ${cols.map((col, idx) => truncate(formatCell(entity[col])).padEnd(widths[idx] ?? col.length)).join("  ")}`,
  );
  return [header, ...rows].join("\n");
}
