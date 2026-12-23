import { CLI_COMMAND_SPECS, CLI_FLAG_SPECS } from "./commands.types.js";
import { createCapcliError } from "./diagnostics.types.js";
import { OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./enums.types.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { isPlainObject, objectEntries, objectValues, pickOneOf, suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb, CliCommandSpec, CliFlagSpec } from "./protocol.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export const isOutputFormat = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
  typeof value === "string" && pickOneOf(OUTPUT_FORMATS, value) !== undefined;

export const resolveCommandSpec = (verb: string | undefined): CliCommandSpec | undefined =>
  CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);

export const specAppliesToVerb = (spec: CliFlagSpec, verb: CapcliVerb): boolean =>
  spec.verbs === "universal" ? spec.universalVerbs === undefined || spec.universalVerbs.includes(verb) : spec.verbs.includes(verb);

export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.cliFlag === flagName && specAppliesToVerb(spec, verb));

export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === flag && candidate.verbs === "universal");
  return spec === undefined || specAppliesToVerb(spec, verb);
};

export const acceptedFlagsForVerb = (verb: CapcliVerb): readonly string[] =>
  CLI_FLAG_SPECS.filter((spec) => specAppliesToVerb(spec, verb)).map((spec) => spec.cliFlag);

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : validateCliFlagValueCore(spec, raw);

export const hasWireKeyCore = (wire: JcsObject, key: string): boolean => wire[key] !== undefined && wire[key] !== false;
export const flagNameForWireKeyCore = (key: string): string => `--${key.replaceAll("_", "-")}`;
export const contractErrorCore = (message: string, usage?: string): Error =>
  createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: message, culprit: "caller", nextCommand: usage });
export const usageErrorCore = (message: string, usage: string): Error =>
  createCapcliError({ code: "E_NEEDS_INPUT", remedy: `${message}; usage: ${usage}`, culprit: "caller", nextCommand: usage });

export function assertNoExtraPositionalCore(verb: CapcliVerb, positional: readonly string[], max: number, usage: string): void {
  if (positional.length > max)
    throw contractErrorCore(`unexpected positional argument ${JSON.stringify(positional[max])} for ${verb}; usage: ${usage}`, usage);
}

export function rejectFlagsForContextCore(context: string, wire: JcsObject, keys: readonly string[], usage: string): void {
  for (const key of keys) {
    if (hasWireKeyCore(wire, key))
      throw contractErrorCore(`flag ${flagNameForWireKeyCore(key)} is invalid for ${context}; usage: ${usage}`, usage);
  }
}

export function requireArgCore(context: string, arg: string | undefined, label: string, usage: string, lenient: boolean): void {
  if (!lenient && (arg === undefined || arg.length === 0)) throw usageErrorCore(`missing ${label} for ${context}`, usage);
}

export function assertCombosCore(combos: readonly (readonly [boolean, string, (string | undefined)?])[], usage?: string): void {
  for (const [bad, message, comboUsage] of combos) {
    if (bad) throw contractErrorCore(message, comboUsage ?? usage);
  }
}

const looksLikePayload = (value: string): boolean => value.startsWith("{") || value.startsWith("@") || value === "-";

export function resolveEmitPositionals(positional: readonly string[], wire: JcsObject): readonly string[] {
  const targetFlag = typeof wire["target"] === "string" ? wire["target"] : undefined;
  if (targetFlag === undefined) return positional;
  const first = positional[0];
  if (first === undefined || looksLikePayload(first)) return positional;
  throw contractErrorCore(
    `conflicting emit target: positional ${JSON.stringify(first)} and --target ${JSON.stringify(targetFlag)}; supply only one`,
    "capcli emit <target> [payload-json]",
  );
}

const wireStr = (wire: JcsObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;

export function validateUpTls(wire: JcsObject): void {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const rpcAddr = wireStr(wire, "rpc_addr");
  assertCombosCore(
    [
      [(cert === undefined) !== (key === undefined), "--rpc-tls-cert and --rpc-tls-key must be supplied together"],
      [ca !== undefined && cert === undefined, "--rpc-tls-ca requires --rpc-tls-cert and --rpc-tls-key"],
      [
        rpcAddr?.startsWith("https://") === true && cert === undefined,
        "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      ],
      [
        cert !== undefined && (rpcAddr === undefined || !/^https?:\/\//.test(rpcAddr)),
        "--rpc-tls-cert/--rpc-tls-key require --rpc-addr http://host:port or https://host:port",
      ],
    ],
    "capcli up --help",
  );
}

export function assertSubcommandFlagRulesCore(sub: string, rules: readonly (readonly [readonly string[], boolean, string])[]): void {
  for (const [allowed, present, message] of rules) {
    if (present && !allowed.includes(sub)) throw contractErrorCore(message);
  }
}
const headerSpecFor = (key: string): CliFlagSpec | undefined => CLI_FLAG_SPECS.find((spec) => spec.headerKey === key);

function validatedHeaderValue(
  verb: CapcliVerb,
  key: string,
  raw: JcsValue,
  argsWire: Record<string, JcsValue>,
): readonly [string, JcsValue] | undefined {
  if (raw === null) throw contractErrorCore(`header ${JSON.stringify(key)} must not be null; omit it instead`);
  if (typeof raw !== "string") throw contractErrorCore(`header ${JSON.stringify(key)} must be a string`);
  if (key === TRANSPORT_HEADERS.TTY || key === TRANSPORT_HEADERS.EXPLICIT_FORMAT) {
    if (raw !== "0" && raw !== "1") throw contractErrorCore(`header ${JSON.stringify(key)} must be "0" or "1"`);
    return undefined;
  }
  const spec = headerSpecFor(key);
  if (spec === undefined)
    throw contractErrorCore(`unknown header ${JSON.stringify(key)}${suggestionSuffix(key, objectValues(TRANSPORT_HEADERS))}`);
  if (!specAppliesToVerb(spec, verb)) throw contractErrorCore(`flag ${spec.cliFlag} is invalid for ${verb}`);
  const value = validateCliFlagValueCore(spec, raw, verb);
  const argValue = argsWire[spec.wireKey];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractErrorCore(`conflicting ${spec.cliFlag} argument and ${key} header; supply only one value`);
  return [spec.wireKey, value];
}

export function validatedHeadersCore(
  verb: CapcliVerb,
  headers: JcsObject | undefined,
  argsWire: Record<string, JcsValue>,
): Record<string, JcsValue> {
  const rawHeaders: object = headers ?? {};
  if (!isPlainObject(rawHeaders)) throw contractErrorCore("headers must be an object");
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawHeaders)) {
    const entry = validatedHeaderValue(verb, key, raw, argsWire);
    if (entry !== undefined) wire[entry[0]] = entry[1];
  }
  return wire;
}
