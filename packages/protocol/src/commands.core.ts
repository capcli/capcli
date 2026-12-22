import { CLI_COMMAND_SPECS, CLI_FLAG_SPECS } from "./commands.types.js";
import { OUTPUT_FORMATS } from "./enums.types.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { pickOneOfCore } from "./primitives.core.js";
import type { CapcliVerb, CliCommandSpec, CliFlagSpec } from "./protocol.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export const isOutputFormatCore = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
  typeof value === "string" && pickOneOfCore(OUTPUT_FORMATS, value) !== undefined;

export const resolveCommandSpecCore = (verb: string | undefined): CliCommandSpec | undefined =>
  CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);

export const specAppliesToVerbCore = (spec: CliFlagSpec, verb: CapcliVerb): boolean =>
  spec.verbs === "universal" ? spec.universalVerbs === undefined || spec.universalVerbs.includes(verb) : spec.verbs.includes(verb);

export const findCliFlagSpecCore = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.cliFlag === flagName && specAppliesToVerbCore(spec, verb));

export const universalFlagAllowedCore = (flag: string, verb: CapcliVerb): boolean => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === flag && candidate.verbs === "universal");
  return spec === undefined || specAppliesToVerbCore(spec, verb);
};

export const acceptedFlagsForVerbCore = (verb: CapcliVerb): readonly string[] =>
  CLI_FLAG_SPECS.filter((spec) => specAppliesToVerbCore(spec, verb)).map((spec) => spec.cliFlag);

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : validateCliFlagValueCore(spec, raw);

const editDistance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = row;
  }
  return prev[b.length] ?? Number.MAX_SAFE_INTEGER;
};

export function didYouMeanCore(input: string, candidates: readonly string[]): string | undefined {
  const clean = input.replace(/^--/, "").toLowerCase();
  if (clean.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = Number.MAX_SAFE_INTEGER;
  let prefix: string | undefined;
  for (const cand of candidates) {
    const bare = cand.replace(/^--/, "").toLowerCase();
    if (bare === clean) return cand;
    if (bare.startsWith(clean) && (prefix === undefined || cand.length < prefix.length)) prefix = cand;
    if (bare[0] !== clean[0]) continue;
    const dist = editDistance(clean, bare);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  if (bestDist <= Math.max(2, Math.floor(clean.length / 3))) return best;
  return prefix;
}

export const suggestionSuffixCore = (input: string, candidates: readonly string[]): string => {
  const hit = didYouMeanCore(input, candidates);
  return hit !== undefined && hit !== input ? `; did you mean ${hit}?` : "";
};

export const hasWireKeyCore = (wire: JcsObject, key: string): boolean => wire[key] !== undefined && wire[key] !== false;
export const flagNameForWireKeyCore = (key: string): string => `--${key.replaceAll("_", "-")}`;
export const contractErrorCore = (message: string, usage?: string): Error =>
  createCapcliErrorCore("E_CONTRACT_VIOLATION", message, "caller", undefined, undefined, usage);
export const usageErrorCore = (message: string, usage: string): Error =>
  createCapcliErrorCore("E_NEEDS_INPUT", `${message}; usage: ${usage}`, "caller", undefined, undefined, usage);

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

export function resolveEmitPositionalsCore(positional: readonly string[], wire: JcsObject): readonly string[] {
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

export function validateUpTlsCore(wire: JcsObject): void {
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
