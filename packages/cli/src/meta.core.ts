import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type OutputFormat,
  createCapcliError,
  isOutputFormat,
  resolveCommandSpec,
} from "@capcli/protocol";
import { suggestionSuffixCore } from "@capcli/surface";

export type MetaAction =
  | { readonly kind: "help"; readonly verb?: CapcliVerb | undefined; readonly format?: OutputFormat | undefined }
  | { readonly kind: "version"; readonly format?: OutputFormat | undefined }
  | { readonly kind: "run"; readonly argv: readonly string[] };

const contractError = (message: string, usage?: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", message, "caller", undefined, undefined, usage);

const GLOBAL_VALUE_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((spec) => spec.globalValue === true).map((spec) => spec.cliFlag);

interface GlobalScan {
  readonly help: boolean | undefined;
  readonly version: boolean;
  readonly format: OutputFormat | undefined;
  readonly rest: readonly string[];
}

function readBoolToken(argv: readonly string[], idx: number, token: string, eq: number): { readonly raw: string; readonly step: number } {
  if (eq !== -1) return { raw: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (next === "true" || next === "false") return { raw: next, step: 2 };
  return { raw: "true", step: 1 };
}

function readGlobalValue(
  argv: readonly string[],
  idx: number,
  token: string,
  eq: number,
  name: string,
): { readonly raw: string; readonly step: number } {
  const raw = eq !== -1 ? token.slice(eq + 1) : argv[idx + 1];
  if (raw === undefined || raw.length === 0 || raw.startsWith("--"))
    throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`, "caller", undefined, undefined, `${name} <value>`);
  if (name === "--format" && !isOutputFormat(raw))
    throw contractError(`invalid --format value ${JSON.stringify(raw)}; valid values: compact|json|human`, "capcli --help");
  return { raw, step: eq !== -1 ? 1 : 2 };
}

function assertNotSeen(seen: readonly string[], name: string): void {
  if (seen.includes(name)) throw contractError(`repeated flag ${name}; supply it once`, "capcli --help");
}

const tokenName = (token: string, eq: number): string => (token.startsWith("--") && eq !== -1 ? token.slice(0, eq) : token);

function scanGlobalTokens(argv: readonly string[]): GlobalScan {
  let help: boolean | undefined;
  let version = false;
  let format: OutputFormat | undefined;
  const rest: string[] = [];
  const seen: string[] = [];
  for (let idx = 0; idx < argv.length; idx++) {
    const token = argv[idx] ?? "";
    const eq = token.indexOf("=");
    const name = tokenName(token, eq);
    if (name === "--help" || token === "-h") {
      assertNotSeen(seen, "--help");
      seen.push("--help");
      const { raw, step } = readBoolToken(argv, idx, token, eq);
      if (raw !== "true" && raw !== "false")
        throw contractError(`invalid --help value ${JSON.stringify(raw)}; valid values: true|false`, "capcli --help");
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
      const { raw, step } = readGlobalValue(argv, idx, token, eq, name);
      if (name === "--format" && isOutputFormat(raw)) format = raw;
      idx += step - 1;
      continue;
    }
    rest.push(token);
  }
  return { help, version, format, rest };
}

function parseHelpVerb(argv: readonly string[]): MetaAction {
  const scan = scanGlobalTokens(argv.slice(1));
  if (scan.version) throw contractError("--version cannot combine with help", "capcli --version");
  if (scan.rest.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(scan.rest[1])} for help`, "capcli help [<verb>]");
  const verbToken = scan.rest[0];
  if (verbToken === undefined) return { kind: "help", format: scan.format };
  const spec = resolveCommandSpec(verbToken);
  if (spec === undefined) {
    const valid = CLI_COMMAND_SPECS.map((cmd) => cmd.verb);
    throw contractError(
      `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffixCore(verbToken, valid)}; valid verbs: ${valid.join(", ")}`,
      "capcli help [<verb>]",
    );
  }
  return { kind: "help", verb: spec.verb, format: scan.format };
}

export function parseMetaActionCore(argv: readonly string[]): MetaAction {
  if (argv.length === 0) return { kind: "help" };
  if (argv[0] === "help") return parseHelpVerb(argv);
  const verbSpec = resolveCommandSpec(argv[0]);
  if (verbSpec !== undefined) {
    const end = argv.indexOf("--");
    const scanned = end === -1 ? argv : argv.slice(0, end);
    if (scanned.some((token) => token === "--version" || token === "-V"))
      throw contractError("--version takes no verb; usage: capcli --version [--format json]", "capcli --version");
    return { kind: "run", argv };
  }
  const normalized = normalizeGlobalPrefix(argv);
  if (normalized !== undefined) return { kind: "run", argv: normalized };
  const scan = scanGlobalTokens(argv);
  if (scan.rest.length > 0) return { kind: "run", argv };
  if (scan.help === true && scan.version) throw contractError("cannot supply both --help and --version", "capcli --help");
  if (scan.help === true) return { kind: "help", format: scan.format };
  if (scan.version) return { kind: "version", format: scan.format };
  throw createCapcliError(
    "E_NEEDS_INPUT",
    "missing <verb>; usage: capcli <verb> [args] [flags]",
    "caller",
    undefined,
    undefined,
    "capcli --help",
  );
}

function globalPrefixStep(argv: readonly string[], idx: number): number {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  const name = token.startsWith("--") && eq !== -1 ? token.slice(0, eq) : token;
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
