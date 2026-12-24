import { flagNameOfCore, readArgvFlagValueCore, shortFlagHintCore } from "./argv-parse.core.js";
import { acceptedFlagsForVerb, coerceCliFlagValueCore, isOutputFormat, specAppliesToVerb } from "./commands.core.js";
import { contractError } from "./diagnostics.core.js";
import { TRANSPORT_HEADERS } from "./enums.core.js";
import { CLI_FLAG_SPECS } from "./flag-specs.core.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { isArrayOf, suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb, CliFlagSpec } from "./protocol.types.js";
import type { OutputFormat } from "./system.types.js";
import type { JcsValue } from "./wire.types.js";

export interface ShellParseOptions {
  readonly allowMissingRequired?: boolean | undefined;
  readonly normalizeFlagValue?: ((verb: CapcliVerb, spec: CliFlagSpec, value: string) => string) | undefined;
}

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
  readonly format: OutputFormat | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
  readonly rawOnly: boolean;
  readonly seen: readonly string[];
}

const EMPTY_ACC: ShellAcc = {
  passthrough: [],
  positional: [],
  wireArgs: {},
  format: undefined,
  headers: {},
  permitToken: undefined,
  rawOnly: false,
  seen: [],
};

function throwUnknownFlag(verb: CapcliVerb, name: string): never {
  const usage = `capcli ${verb} --help`;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.cliFlag === name);
  if (elsewhere !== undefined) {
    const validOn = elsewhere.verbs === "universal" ? (elsewhere.universalVerbs?.join(", ") ?? "all verbs") : elsewhere.verbs.join(", ");
    throw contractError(`flag ${name} is invalid for ${verb}; valid on: ${validOn}`, usage);
  }
  throw contractError(`unknown flag ${name}${suggestionSuffix(name, [...acceptedFlagsForVerb(verb), "--version"])}`, usage);
}

const nextHeadersForFlag = (
  headers: Readonly<Record<string, string>>,
  spec: CliFlagSpec,
  val: string,
): Readonly<Record<string, string>> => {
  if (spec.cliFlag === "--format") return { ...headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" };
  return spec.headerKey !== undefined ? { ...headers, [spec.headerKey]: val } : headers;
};

interface ApplyTokenInput {
  readonly verb: CapcliVerb;
  readonly token: string;
  readonly name: string;
  readonly rawVal: string;
  readonly acc: ShellAcc;
  readonly opts: ShellParseOptions;
}

const resolveApplySpec = (input: ApplyTokenInput): CliFlagSpec => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === input.name && specAppliesToVerb(candidate, input.verb));
  if (spec === undefined) throwUnknownFlag(input.verb, input.name);
  if (input.acc.seen.includes(input.name))
    throw contractError(`repeated flag ${input.name}; supply it once`, `capcli ${input.verb} --help`);
  return spec;
};

const normalizedFlagValue = (input: ApplyTokenInput, spec: CliFlagSpec): { readonly normalized: string; readonly wireVal: JcsValue } => {
  const validated = validateCliFlagValueCore(spec, input.rawVal, input.verb);
  const val = isArrayOf(validated) ? validated.join(",") : String(validated);
  const normalized = input.opts.normalizeFlagValue !== undefined ? input.opts.normalizeFlagValue(input.verb, spec, val) : val;
  const wireVal = normalized === val ? validated : (coerceCliFlagValueCore(spec, normalized) ?? normalized);
  return { normalized, wireVal };
};

function applyToken(input: ApplyTokenInput): ShellAcc {
  const { token, name, acc } = input;
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = resolveApplySpec(input);
  const { normalized, wireVal } = normalizedFlagValue(input, spec);
  const passthrough =
    spec.headerKey !== undefined || spec.cliFlag === "--permit" || spec.cliOnly === true
      ? acc.passthrough
      : [...acc.passthrough, `--${spec.wireKey}=${normalized}`];
  return {
    passthrough,
    positional: acc.positional,
    wireArgs: { ...acc.wireArgs, [spec.wireKey]: wireVal },
    format: spec.cliFlag === "--format" && isOutputFormat(normalized) ? normalized : acc.format,
    headers: nextHeadersForFlag(acc.headers, spec, normalized),
    permitToken: spec.cliFlag === "--permit" ? normalized : acc.permitToken,
    rawOnly: acc.rawOnly,
    seen: [...acc.seen, name],
  };
}

const isPositionalToken = (acc: ShellAcc, token: string): boolean =>
  acc.rawOnly || token === "-" || !token.startsWith("-") || /^-\d/.test(token);

function foldFlagToken(
  argv: readonly string[],
  idx: number,
  verb: CapcliVerb,
  acc: ShellAcc,
  opts: ShellParseOptions,
): readonly [ShellAcc, number] {
  const token = argv[idx] ?? "";
  if (token === "-h") return [applyToken({ verb, token: "--help", name: "--help", rawVal: "true", acc, opts }), 1];
  if (!token.startsWith("--"))
    throw contractError(
      `unknown flag ${token}${shortFlagHintCore(token) || suggestionSuffix(token, ["--help", "--version"])}`,
      `capcli ${verb} --help`,
    );
  const name = flagNameOfCore(token);
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name && specAppliesToVerb(candidate, verb));
  if (spec === undefined) throwUnknownFlag(verb, name);
  const { val, step } = readArgvFlagValueCore(argv, idx, name, spec.kind === "boolean" ? "boolean" : "value", "verb");
  return [applyToken({ verb, token, name, rawVal: val, acc, opts }), step];
}

export function foldShellTokens(argv: readonly string[], verb: CapcliVerb, opts: ShellParseOptions): ShellAcc {
  let acc = EMPTY_ACC;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!acc.rawOnly && token === "--") {
      acc = { ...acc, rawOnly: true };
      idx += 1;
    } else if (isPositionalToken(acc, token)) {
      acc = { ...acc, positional: [...acc.positional, token] };
      idx += 1;
    } else {
      const [nextAcc, step] = foldFlagToken(argv, idx, verb, acc, opts);
      acc = nextAcc;
      idx += step;
    }
  }
  return acc;
}
