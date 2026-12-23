import { type MetaAction, flagNameOfCore, readArgvFlagValueCore, shortFlagHintCore } from "./argv.core.js";
import { isOutputFormat, resolveCommandSpec } from "./commands.core.js";
import { CLI_COMMAND_SPECS, CLI_FLAG_SPECS } from "./commands.types.js";
import { CapcliDomainError, createCapcliError } from "./diagnostics.types.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { suggestionSuffix } from "./primitives.core.js";
import type { OutputFormat } from "./system.types.js";

const contractError = (message: string, usage?: string): Error =>
  createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: message, culprit: "caller", nextCommand: usage });

function validateGlobalFlagValue(name: string, raw: string): void {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name);
  if (spec === undefined) return;
  try {
    validateCliFlagValueCore(spec, raw);
  } catch (err) {
    if (err instanceof CapcliDomainError) throw contractError(err.diagnostic.remedy, "capcli --help");
    throw err;
  }
}

const GLOBAL_VALUE_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((spec) => spec.globalValue === true).map((spec) => spec.cliFlag);

interface GlobalScan {
  readonly help: boolean | undefined;
  readonly version: boolean;
  readonly format: OutputFormat | undefined;
  readonly rest: readonly string[];
}

function readGlobalValue(argv: readonly string[], idx: number, name: string): { readonly raw: string; readonly step: number } {
  const { val, step } = readArgvFlagValueCore(argv, idx, name, "value", "global");
  if (name === "--format") validateGlobalFlagValue(name, val);
  return { raw: val, step };
}

function assertNotSeen(seen: readonly string[], name: string): void {
  if (seen.includes(name)) throw contractError(`repeated flag ${name}; supply it once`, "capcli --help");
}

function scanGlobalTokens(argv: readonly string[]): GlobalScan {
  let help: boolean | undefined;
  let version = false;
  let format: OutputFormat | undefined;
  const rest: string[] = [];
  const seen: string[] = [];
  for (let idx = 0; idx < argv.length; idx++) {
    const token = argv[idx] ?? "";
    const name = flagNameOfCore(token);
    if (name === "--help" || token === "-h") {
      assertNotSeen(seen, "--help");
      seen.push("--help");
      const { val: raw, step } = readArgvFlagValueCore(argv, idx, "--help", "boolean", "global");
      validateGlobalFlagValue("--help", raw);
      help = raw === "true";
      idx += step - 1;
      continue;
    }
    if (token === "--version" || token === "-V") {
      assertNotSeen(seen, "--version");
      seen.push("--version");
      version = true;
      continue;
    }
    if (GLOBAL_VALUE_FLAGS.includes(name)) {
      assertNotSeen(seen, name);
      seen.push(name);
      const { raw, step } = readGlobalValue(argv, idx, name);
      if (name === "--format" && isOutputFormat(raw)) format = raw;
      idx += step - 1;
      continue;
    }
    rest.push(token);
  }
  return { help, version, format, rest };
}

const validVerbs = (): readonly string[] => CLI_COMMAND_SPECS.map((cmd) => cmd.verb);

const unknownVerbError = (verbToken: string, usage: string): Error =>
  contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, validVerbs())}; valid verbs: ${validVerbs().join(", ")}`,
    usage,
  );

const unknownGlobalFlagError = (token: string): Error => {
  const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
  return contractError(
    `unknown flag ${name}${shortFlagHintCore(name) || suggestionSuffix(name, ["--help", "--version", "--format", "--state-dir"])}`,
    "capcli --help",
  );
};

function parseHelpVerb(argv: readonly string[]): MetaAction {
  const scan = scanGlobalTokens(argv.slice(1));
  if (scan.version) throw contractError("--version cannot combine with help", "capcli --version");
  const extraFlag = scan.rest.find((token) => token.startsWith("-"));
  if (extraFlag !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format; remove ${extraFlag}`,
      "capcli help [<verb>] [--format <compact|json|human>]",
    );
  if (scan.rest.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(scan.rest[1])} for help`, "capcli help [<verb>]");
  const verbToken = scan.rest[0];
  if (verbToken === undefined) return { kind: "help", format: scan.format };
  const spec = resolveCommandSpec(verbToken);
  if (spec === undefined) throw unknownVerbError(verbToken, "capcli help [<verb>]");
  return { kind: "help", verb: spec.verb, format: scan.format };
}

function parseVerbFirstMeta(argv: readonly string[]): MetaAction | undefined {
  if (resolveCommandSpec(argv[0]) === undefined) return undefined;
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  if (scanned.some((token) => token === "--version" || token === "-V"))
    throw contractError("--version takes no verb; usage: capcli --version [--format <compact|json|human>]", "capcli --version");
  return { kind: "run", argv };
}

function parseHelpScan(argv: readonly string[], scan: GlobalScan): MetaAction {
  const firstRest = scan.rest[0] ?? "";
  if (!firstRest.startsWith("-") && resolveCommandSpec(firstRest) === undefined) return { kind: "run", argv };
  if (!firstRest.startsWith("-") && scan.rest.length === 1)
    return { kind: "help", verb: resolveCommandSpec(firstRest)?.verb, format: scan.format };
  throw contractError(
    `--help must be the only action flag besides --format; remove ${firstRest}`,
    "capcli --help [--format <compact|json|human>]",
  );
}

function parseRestMeta(scan: GlobalScan): MetaAction {
  const first = scan.rest[0];
  if (first === undefined || first.length === 0)
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: "missing <verb>; usage: capcli <verb> [args] [flags]",
      culprit: "caller",
      nextCommand: "capcli --help",
    });
  if (!first.startsWith("-")) throw unknownVerbError(first, "capcli --help");
  const laterVerb = scan.rest.find((token) => resolveCommandSpec(token) !== undefined);
  const flagName = first.includes("=") ? first.slice(0, first.indexOf("=")) : first;
  const knownFlag = CLI_FLAG_SPECS.some((spec) => spec.cliFlag === flagName);
  if (laterVerb !== undefined && knownFlag)
    throw contractError(
      `flag ${first} must come after the verb; only --format and --state-dir may precede it; usage: capcli ${laterVerb} ${first}`,
      `capcli ${laterVerb} --help`,
    );
  throw unknownGlobalFlagError(first);
}

function parseScannedMeta(argv: readonly string[], scan: GlobalScan): MetaAction {
  if (scan.help === true && scan.version) throw contractError("cannot supply both --help and --version", "capcli --help");
  if (scan.version && scan.rest.length > 0)
    throw contractError(
      `--version takes no verb or other flags besides --format; remove ${scan.rest[0]}`,
      "capcli --version [--format <compact|json|human>]",
    );
  if (scan.help === true && scan.rest.length > 0) return parseHelpScan(argv, scan);
  if (scan.help === true) return { kind: "help", format: scan.format };
  if (scan.version) return { kind: "version", format: scan.format };
  return parseRestMeta(scan);
}

export function parseMetaAction(argv: readonly string[]): MetaAction {
  if (argv.length === 0) return { kind: "help" };
  if (argv[0] === "help") return parseHelpVerb(argv);
  const verbFirst = parseVerbFirstMeta(argv);
  if (verbFirst !== undefined) return verbFirst;
  const normalized = normalizeGlobalPrefix(argv);
  if (normalized !== undefined) return { kind: "run", argv: normalized };
  return parseScannedMeta(argv, scanGlobalTokens(argv));
}

function globalPrefixStep(argv: readonly string[], idx: number): number {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  const name = flagNameOfCore(token);
  if (token === "-h" || name === "--help") return 1;
  if (!GLOBAL_VALUE_FLAGS.includes(name)) return 0;
  const next = argv[idx + 1];
  return eq === -1 && next !== undefined && !next.startsWith("--") ? 2 : 1;
}

function normalizeGlobalPrefix(argv: readonly string[]): readonly string[] | undefined {
  const prefix: string[] = [];
  let idx = 0;
  for (;;) {
    const step = globalPrefixStep(argv, idx);
    if (step === 0) break;
    prefix.push(...argv.slice(idx, idx + step));
    idx += step;
  }
  if (prefix.length === 0) return undefined;
  const verbToken = argv[idx];
  if (verbToken === undefined || resolveCommandSpec(verbToken) === undefined) return undefined;
  return [verbToken, ...prefix, ...argv.slice(idx + 1)];
}
