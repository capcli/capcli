import {
  CLI_FLAG_SPECS,
  type CapcliVerb,
  JOURNAL_OUTCOMES,
  type JcsValue,
  PRINCIPALS,
  RUNTIME_ENVS,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  TAINT_VALUES,
  canonicalizeJcs,
  coerceCliFlagValue,
  createCapcliError,
  pickOneOf,
  resolveCommandSpec,
} from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { suggestionSuffixCore, universalFlagAllowedCore } from "./args.core";
import type { ParsedCommand, VerbCommandOptions } from "./surface.types";

const SPEC_BY_WIRE_KEY: Readonly<Record<string, (typeof CLI_FLAG_SPECS)[number]>> = Object.fromEntries(
  CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]),
);
const RESOLUTIONS: readonly ("ok" | "fail")[] = Object.freeze(["ok", "fail"]);

const posStrOpt = (val: JcsValue | undefined): string | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === "string") return val.length > 0 ? val : undefined;
  return canonicalizeJcs(val);
};

function createOptionReader(input: TransportInvocationInput) {
  const a = input.args;
  const h = input.headers ?? {};
  const read = (wireKey: string): JcsValue | undefined => {
    const spec = Object.hasOwn(SPEC_BY_WIRE_KEY, wireKey) ? SPEC_BY_WIRE_KEY[wireKey] : undefined;
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown wire key ${wireKey}`);
    const raw = a[wireKey] ?? (spec.headerKey !== undefined ? h[spec.headerKey] : undefined);
    if (spec.enumValues !== undefined && typeof raw === "string" && raw.length > 0 && !spec.enumValues.includes(raw))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; valid values: ${spec.enumValues.join("|")}`,
        "caller",
      );
    if (typeof raw === "string" && raw.length === 0 && spec.kind !== "boolean")
      throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a non-empty value`, "caller");
    return coerceCliFlagValue(spec, raw);
  };
  return {
    str: (k: string): string | undefined => {
      const v = read(k);
      return typeof v === "string" && v.length > 0 ? v : undefined;
    },
    strIn: <T extends string>(k: string, allowed: readonly T[]): T | undefined => {
      const v = read(k);
      if (typeof v !== "string" || v.length === 0) return undefined;
      return pickOneOf(allowed, v);
    },
    bool: (k: string): boolean | undefined => {
      const v = read(k);
      return typeof v === "boolean" ? v : undefined;
    },
    flag: (k: string): boolean => read(k) === true,
    num: (k: string): number | undefined => {
      const v = read(k);
      return typeof v === "number" ? v : undefined;
    },
    list: (k: string): readonly string[] | undefined => {
      const v = read(k);
      if (!Array.isArray(v)) return undefined;
      const out: string[] = [];
      for (const x of v) {
        if (typeof x !== "string") return undefined;
        out.push(x);
      }
      return out;
    },
  };
}

function parseScaffoldKind(r: ReturnType<typeof createOptionReader>): ScaffoldTargetKind | undefined {
  if (r.bool("to_cell")) return "cell";
  if (r.bool("to_scenario")) return "scenario";
  if (r.bool("to_fixture")) return "fixture";
  if (r.bool("to_mock")) return "mock";
  return undefined;
}

function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
  const r = createOptionReader(input);
  return {
    env: r.strIn("env", RUNTIME_ENVS) satisfies RuntimeEnv | undefined,
    permit: r.str("permit"),
    scopeKey: r.str("scope_key"),
    intent: r.str("intent"),
    corrId: r.str("corr"),
    pick: r.str("pick"),
    out: r.str("out"),
    quiet: r.flag("quiet"),
    noColor: r.flag("no_color"),
    dryRun: r.flag("dry_run"),
    confirm: r.flag("confirm"),
    help: r.bool("help"),
    sliceCell: r.str("slice"),
    attention: r.bool("attention"),
    caps: r.bool("caps"),
    drift: r.bool("drift"),
    receipt: r.bool("receipt"),
    watch: r.bool("watch"),
    fast: r.bool("fast"),
    contractsOnly: r.bool("contracts_only"),
    inferRights: r.bool("infer_rights"),
    noSurface: r.bool("no_surface"),
    bundleOut: r.str("bundle_out"),
    seed: r.bool("seed"),
    mirror: r.str("mirror"),
    refreshSurface: r.bool("refresh_surface"),
    fromCorr: r.str("from_corr"),
    toKind: parseScaffoldKind(r),
    openapi: r.str("openapi"),
    ops: r.list("ops"),
    fetchRemote: r.bool("fetch"),
    recovery: r.bool("recovery"),
    webhookAddr: r.str("webhook_addr"),
    rpcAddr: r.str("rpc_addr"),
    mcpAddr: r.str("mcp_addr"),
    stageOnly: r.bool("stage"),
    approveId: r.str("approve"),
    rejectId: r.str("reject"),
    expectedEpoch: r.num("expected_epoch"),
    dedupKey: r.str("dedup_key"),
    wait: r.bool("wait"),
    replayDlq: r.str("replay_dlq"),
    target: r.str("target"),
    session: r.str("session"),
    forPermit: r.str("for"),
    turns: r.bool("turns"),
    within: r.str("within"),
    outcome: r.strIn("outcome", JOURNAL_OUTCOMES),
    limit: r.num("limit"),
    fixture: r.str("fixture"),
    state: r.str("state"),
    principal: r.strIn("principal", PRINCIPALS),
    taint: r.strIn("taint", TAINT_VALUES),
    rights: r.list("rights"),
    turnBudget: r.num("turn_budget"),
    webhook: r.str("webhook"),
    note: r.str("note"),
    mime: r.str("mime"),
    dropPoison: r.bool("drop_poison"),
    resolution: r.strIn("resolution", RESOLUTIONS),
    payload: posStrOpt(input.args["payload"]),
  };
}

export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const posKeys = resolveCommandSpec(verb)?.positionalKeys ?? [];
  const positional: string[] = [];
  for (const key of posKeys) {
    const v = posStrOpt(input.args[key]);
    if (v !== undefined) positional.push(v);
  }
  return { verb, positional, options: buildOptionsFromInput(input) };
}

const UNIVERSAL_OPT_FLAGS: readonly (readonly [keyof VerbCommandOptions, string])[] = [
  ["scopeKey", "--scope-key"],
  ["intent", "--intent"],
  ["corrId", "--corr"],
  ["dryRun", "--dry-run"],
  ["confirm", "--confirm"],
];

function assertKnownArgKeys(verb: CapcliVerb, input: TransportInvocationInput): void {
  const spec = resolveCommandSpec(verb);
  const allowedKeys = new Set([
    ...(spec?.positionalKeys ?? []),
    ...CLI_FLAG_SPECS.filter((f) => f.cliOnly !== true && (f.verbs === "universal" || f.verbs.includes(verb))).map((f) => f.wireKey),
  ]);
  for (const key of Object.keys(input.args)) {
    if (!allowedKeys.has(key))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffixCore(key, [...allowedKeys])}`,
        "caller",
      );
  }
}

export function assertTransportArgShapeCore(verb: CapcliVerb, input: TransportInvocationInput, parsed: ParsedCommand): void {
  assertKnownArgKeys(verb, input);
  const opts = parsed.options;
  if (opts.dryRun && opts.confirm) throw createCapcliError("E_CONTRACT_VIOLATION", "cannot supply both --dry-run and --confirm", "caller");
  for (const [key, flag] of UNIVERSAL_OPT_FLAGS) {
    const present = opts[key] !== undefined && opts[key] !== false;
    if (present && !universalFlagAllowedCore(flag, verb))
      throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${flag} is invalid for ${verb}`, "caller");
  }
  const approveFlow = opts.approveId !== undefined || opts.rejectId !== undefined;
  if (verb === "apply" && approveFlow && (opts.stageOnly || opts.dryRun))
    throw createCapcliError("E_CONTRACT_VIOLATION", "--approve/--reject cannot combine with --stage/--dry-run", "caller");
}
