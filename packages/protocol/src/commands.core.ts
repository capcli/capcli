import { CLI_COMMAND_SPECS, CLI_FLAG_SPECS } from "./commands.types.js";
import { OUTPUT_FORMATS } from "./enums.types.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { pickOneOfCore } from "./primitives.core.js";
import type { CapcliVerb, CliCommandSpec, CliFlagSpec, CliFlagValueKind } from "./protocol.types.js";
import type { JcsValue } from "./wire.types.js";

const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export const isOutputFormatCore = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
  typeof value === "string" && pickOneOfCore(OUTPUT_FORMATS, value) !== undefined;

export const resolveCommandSpecCore = (verb: string | undefined): CliCommandSpec | undefined =>
  CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);

export const findCliFlagSpecCore = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.cliFlag === flagName && spec.verbs !== "universal" && spec.verbs.includes(verb)) ??
  CLI_FLAG_SPECS.find((spec) => spec.cliFlag === flagName && spec.verbs === "universal");

const parseFlagNumber = (raw: JcsValue): number => {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && DECIMAL_RE.test(raw.trim())) return Number(raw.trim());
  return Number.NaN;
};

const coerceNumber = (spec: CliFlagSpec, raw: JcsValue): number => {
  const parsed = parseFlagNumber(raw);
  if (!Number.isFinite(parsed) || Object.is(parsed, -0))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite JCS number`);
  if (spec.integer && !Number.isSafeInteger(parsed))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a safe integer`);
  if (spec.min !== undefined && parsed < spec.min)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} must be >= ${spec.min}`);
  return parsed;
};

const coerceBoolean = (spec: CliFlagSpec, raw: JcsValue): boolean => {
  if (typeof raw === "boolean" || raw === "true" || raw === "false") return raw === true || raw === "true";
  throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
};

const coerceStringList = (spec: CliFlagSpec, raw: JcsValue): readonly string[] => {
  if (typeof raw === "string") {
    return Object.freeze(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    );
  }
  if (!Array.isArray(raw)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
  return Object.freeze(
    raw
      .map((item) => {
        if (typeof item !== "string") throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
        return item.trim();
      })
      .filter((item) => item.length > 0),
  );
};

const coerceString = (spec: CliFlagSpec, raw: JcsValue): string => {
  if (typeof raw !== "string") throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
  return raw;
};

const COERCERS: Readonly<Record<CliFlagValueKind, (spec: CliFlagSpec, raw: JcsValue) => JcsValue>> = Object.freeze({
  boolean: coerceBoolean,
  number: coerceNumber,
  string_list: coerceStringList,
  string: coerceString,
});

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : COERCERS[spec.kind](spec, raw);

const FLAG_VALUE_HINTS: Readonly<Record<CliFlagValueKind, string>> = Object.freeze({
  boolean: "",
  number: " <value>",
  string: " <value>",
  string_list: " <a,b>",
});

function renderFlagLines(verb: CapcliVerb): readonly string[] {
  const universal: string[] = [];
  const scoped: string[] = [];
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.cliFlag === "--help") continue;
    const applies = spec.verbs === "universal" || spec.verbs.includes(verb);
    if (!applies) continue;
    const line = `  ${spec.cliFlag}${FLAG_VALUE_HINTS[spec.kind]}  ${spec.description}`;
    if (spec.verbs === "universal") universal.push(line);
    else scoped.push(line);
  }
  return [...universal, ...scoped];
}

const buildVerbHelpText = (verb: CapcliVerb): string => {
  const spec = resolveCommandSpecCore(verb);
  if (spec === undefined) throw createCapcliErrorCore("E_NEEDS_INPUT", `unknown verb ${verb}`);
  const positional = spec.positionalKeys.length > 0 ? ` [${spec.positionalKeys.join("] [")}]` : "";
  return [
    `capcli ${verb} — ${spec.description}`,
    "",
    `Usage: capcli ${verb}${positional} [flags]`,
    "",
    "Flags:",
    ...renderFlagLines(verb),
    "",
  ].join("\n");
};

export function buildHelpTextCore(verb?: CapcliVerb): string {
  if (verb !== undefined) return buildVerbHelpText(verb);
  const verbLines = CLI_COMMAND_SPECS.map((spec) => `  ${spec.verb.padEnd(8)} ${spec.description}`);
  return [
    "capcli — deterministic signal ledger",
    "",
    "Usage: capcli <verb> [args] [flags]",
    "",
    "Verbs:",
    ...verbLines,
    "",
    '  --version  print capcli version (with --format json: {"version": ...})',
    "  --wait     emit/permit settle wait: settled exit 0; dead-lettered/rejected typed nonzero; parked/timeout exit 6 (E_WAIT_PARKED)",
    "",
    `Run "capcli <verb> --help" for verb-specific flags.`,
    "",
  ].join("\n");
}
