import {
  CLI_FLAG_SPECS,
  type CapcliVerb,
  JOURNAL_OUTCOMES,
  type JcsValue,
  PRINCIPALS,
  RUNTIME_ENVS,
  type ScaffoldTargetKind,
  TAINT_VALUES,
  canonicalizeJcs,
  createCapcliError,
  pickOneOf,
  resolveCommandSpec,
  specAppliesToVerb,
  validateCliFlagValue,
  validateVerbArgs,
} from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { suggestionSuffixCore } from "./args.core.js";
import type { ParsedCommand, VerbCommandOptions } from "./surface.types.js";

const specForWireKey = (verb: CapcliVerb, wireKey: string): (typeof CLI_FLAG_SPECS)[number] | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey && specAppliesToVerb(spec, verb)) ??
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey);
const RESOLUTIONS: readonly ("ok" | "fail")[] = Object.freeze(["ok", "fail"]);

const posStrOpt = (val: JcsValue | undefined): string | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === "string") return val.length > 0 ? val : undefined;
  return canonicalizeJcs(val);
};

function createOptionReader(verb: CapcliVerb, input: TransportInvocationInput) {
  const a = input.args;
  const h = input.headers ?? {};
  const read = (wireKey: string): JcsValue | undefined => {
    const spec = specForWireKey(verb, wireKey);
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown wire key ${wireKey}`);
    const raw = a[wireKey] ?? (spec.headerKey !== undefined ? h[spec.headerKey] : undefined);
    return raw === undefined ? undefined : validateCliFlagValue(spec, raw, verb);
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

function buildOptionsFromInput(verb: CapcliVerb, input: TransportInvocationInput): VerbCommandOptions {
  const r = createOptionReader(verb, input);
  return {
    env: r.strIn("env", RUNTIME_ENVS),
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
  return { verb, positional, options: buildOptionsFromInput(verb, input) };
}

function assertKnownArgKeys(verb: CapcliVerb, input: TransportInvocationInput): void {
  const spec = resolveCommandSpec(verb);
  const positionalKeys = (spec?.positionalKeys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );
  const allowedKeys = new Set([
    ...positionalKeys,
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

function effectiveWire(verb: CapcliVerb, input: TransportInvocationInput): Record<string, JcsValue> {
  const positionalKeys = new Set(resolveCommandSpec(verb)?.positionalKeys ?? []);
  const wire: Record<string, JcsValue> = {};
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.headerKey === undefined) continue;
    const raw = input.headers?.[spec.headerKey];
    if (raw !== undefined && input.args[spec.wireKey] === undefined) wire[spec.wireKey] = validateCliFlagValue(spec, raw, verb);
  }
  for (const [key, raw] of Object.entries(input.args)) {
    if (raw === undefined || raw === null) continue;
    const spec = positionalKeys.has(key) ? undefined : specForWireKey(verb, key);
    wire[key] = spec === undefined ? raw : validateCliFlagValue(spec, raw, verb);
  }
  return wire;
}

function transportPositional(verb: CapcliVerb, input: TransportInvocationInput): readonly string[] {
  const positional: string[] = [];
  for (const key of resolveCommandSpec(verb)?.positionalKeys ?? []) {
    const value = posStrOpt(input.args[key]);
    if (value === undefined) break;
    positional.push(value);
  }
  return positional;
}

export function assertTransportArgShapeCore(verb: CapcliVerb, input: TransportInvocationInput, parsed: ParsedCommand): void {
  assertKnownArgKeys(verb, input);
  validateVerbArgs(verb, transportPositional(verb, input), effectiveWire(verb, input), {
    allowMissingRequired: parsed.options.help === true,
  });
}
