import { isOutputFormat, resolveCommandSpec } from "./commands.core.js";
import { BANNED_FLAGS } from "./commands.types.js";
import { createCapcliError } from "./diagnostics.types.js";
import type { CapcliVerb } from "./protocol.types.js";
import type { OutputFormat } from "./system.types.js";

export type BinMetaAction =
  | { readonly kind: "help"; readonly verb: CapcliVerb | undefined; readonly format: string | undefined }
  | { readonly kind: "version"; readonly format: string | undefined }
  | { readonly kind: "run" };

export type MetaAction =
  | { readonly kind: "help"; readonly verb?: CapcliVerb | undefined; readonly format?: OutputFormat | undefined }
  | { readonly kind: "version"; readonly format?: OutputFormat | undefined }
  | { readonly kind: "run"; readonly argv: readonly string[] };

export const flagNameOfCore = (token: string): string =>
  token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

export const beforeDashDashCore = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormat(argv: readonly string[]): OutputFormat | undefined {
  const formats: OutputFormat[] = [];
  const scanned = beforeDashDashCore(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    let raw: string | undefined;
    if (token === "--format") raw = scanned[idx + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== undefined && isOutputFormat(raw)) formats.push(raw);
  }
  if (formats.length > 1 && formats.includes("json")) return "json";
  return formats[0];
}

export function wantsJsonFormat(argv: readonly string[]): boolean {
  const scanned = beforeDashDashCore(argv);
  return scanned.reduce((json, token, idx) => {
    if (token === "--format") return scanned[idx + 1] === "json";
    if (token.startsWith("--format=")) return token === "--format=json";
    return json;
  }, false);
}

export const wantsVersion = (argv: readonly string[]): boolean =>
  beforeDashDashCore(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlags(argv: readonly string[]): void {
  const hit = beforeDashDashCore(argv).find((token) => BANNED_FLAGS.includes(flagNameOfCore(token)));
  if (hit !== undefined)
    throw createCapcliError({
      code: "E_BANNED_FLAG",
      remedy: `banned flag ${flagNameOfCore(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`,
    });
}

const isFlagBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);

export function bannedFlagsInText(text: string): readonly string[] {
  const found: string[] = [];
  for (const flag of BANNED_FLAGS) {
    for (let from = 0; ; ) {
      const idx = text.indexOf(flag, from);
      if (idx === -1) break;
      if (isFlagBoundary(text[idx - 1]) && isFlagBoundary(text[idx + flag.length])) {
        found.push(flag);
        break;
      }
      from = idx + flag.length;
    }
  }
  return found;
}

export const shortFlagHintCore = (name: string): string => {
  if (name === "-v") return "; did you mean -V (--version)?";
  if (name === "-H") return "; did you mean -h (--help)?";
  return "";
};

export interface ArgvFlagValue {
  readonly val: string;
  readonly step: number;
}

const isMissingValue = (next: string | undefined, style: "global" | "verb"): boolean =>
  next === undefined || next.startsWith("--") || (style === "global" ? next.length === 0 : next === "--");

const missingValueError = (name: string, style: "global" | "verb"): Error =>
  createCapcliError({
    code: "E_NEEDS_INPUT",
    remedy:
      style === "global" ? `flag ${name} requires a value` : `flag ${name} requires a value; usage: ${name} <value> or ${name}=<value>`,
    culprit: "caller",
    nextCommand: `${name} <value>`,
  });

export function readArgvFlagValueCore(
  argv: readonly string[],
  idx: number,
  name: string,
  kind: "boolean" | "value",
  style: "global" | "verb",
): ArgvFlagValue {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (kind === "boolean") return next === "true" || next === "false" ? { val: next, step: 2 } : { val: "true", step: 1 };
  if (isMissingValue(next, style)) throw missingValueError(name, style);
  return { val: next ?? "", step: 2 };
}

const extractBinFormat = (argv: readonly string[]): { readonly rest: readonly string[]; readonly format: string | undefined } | null => {
  const isFormatToken = (token: string): boolean => token === "--format" || token.startsWith("--format=");
  const formatIdx = argv.findIndex(isFormatToken);
  if (formatIdx === -1) return { rest: argv, format: undefined };
  if (argv.some((token, idx) => idx !== formatIdx && isFormatToken(token))) return null;
  const token = argv[formatIdx] ?? "";
  const format = token === "--format" ? argv[formatIdx + 1] : token.slice("--format=".length);
  if (format === undefined || !isOutputFormat(format)) return null;
  const rest = argv.filter((_, idx) => idx !== formatIdx && !(token === "--format" && idx === formatIdx + 1));
  return { rest, format };
};

const binVerbTokenOf = (rest: readonly string[]): string | undefined => {
  if (rest[0] === "help") return rest[1];
  return ["--help", "-h"].includes(rest[1] ?? "") ? rest[0] : undefined;
};

export function scanBinMetaCore(argv: readonly string[]): BinMetaAction {
  const extracted = extractBinFormat(argv);
  if (extracted === null) return { kind: "run" };
  const { rest, format } = extracted;
  const single = rest.length === 1 ? rest[0] : undefined;
  if (rest.length === 0 || ["--help", "-h", "help"].includes(single ?? "")) return { kind: "help", verb: undefined, format };
  if (["--version", "-V"].includes(single ?? "")) return { kind: "version", format };
  const verb = rest.length === 2 ? resolveCommandSpec(binVerbTokenOf(rest))?.verb : undefined;
  return verb === undefined ? { kind: "run" } : { kind: "help", verb, format };
}
