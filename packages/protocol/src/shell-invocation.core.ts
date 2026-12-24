import { rejectBannedFlags, shortFlagHintCore } from "./argv-parse.core.js";
import { CLI_COMMAND_SPECS } from "./commands-spec.core.js";
import { resolveCommandSpec, resolveEmitPositionals, validateUpTls } from "./commands.core.js";
import { CapcliDomainError, DiagCode, contractError, createCapcliError } from "./diagnostics.core.js";
import { fromEntries, suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb } from "./protocol.types.js";
import { type ShellParseOptions, foldShellTokens } from "./shell-fold.core.js";
import type { OutputFormat } from "./system.types.js";
import { validateVerbArgs } from "./verb-args.core.js";
import type { JcsValue } from "./wire.types.js";

export interface ShellInvocation {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
  readonly format?: OutputFormat | undefined;
}

function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
  const [p0, p1, ...rest] = raw;
  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
  return raw;
}

function resolveShellVerb(verbToken: string | undefined) {
  const cmdSpec = resolveCommandSpec(verbToken);
  if (cmdSpec !== undefined) return cmdSpec;
  const valid = CLI_COMMAND_SPECS.map((spec) => spec.verb);
  if (verbToken === undefined || verbToken.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <verb>; usage: capcli <verb> [args] [flags]; valid verbs: ${valid.join(", ")}`,
      culprit: "caller",
      nextCommand: "capcli --help",
    });
  if (verbToken.startsWith("-"))
    throw contractError(
      `unknown flag ${verbToken}${shortFlagHintCore(verbToken) || suggestionSuffix(verbToken, ["--help", "--version", "--format", "--state-dir"])}`,
      "capcli --help",
    );
  throw contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, valid)}; valid verbs: ${valid.join(", ")}`,
    "capcli --help",
  );
}

export function parseShellInvocation(argv: readonly string[], opts: ShellParseOptions = {}): ShellInvocation {
  rejectBannedFlags(argv);
  const cmdSpec = resolveShellVerb(argv[0]);
  const acc = foldShellTokens(argv, cmdSpec.verb, opts);
  if (cmdSpec.verb === "up") validateUpTls(acc.wireArgs);
  const positional = resolveEmitPositionals(normalizeSubcommandPositionals(cmdSpec.verb, acc.positional), acc.wireArgs);
  const lenient = opts.allowMissingRequired === true;
  try {
    validateVerbArgs(cmdSpec.verb, positional, acc.wireArgs);
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_NEEDS_INPUT) throw err;
  }
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  const mapped = positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JcsValue> = { ...acc.wireArgs, ...fromEntries(mapped) };
  return {
    passthroughArgv: [cmdSpec.verb, ...mapped.map(([k, v]) => `--${k}=${v}`), ...acc.passthrough],
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb: cmdSpec.verb,
    positional,
    wireArgs,
    format: acc.format,
  };
}
