import type { ParsedCommand, SharedCommandOptions } from "@capcli/protocol";
import {
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliFlagSpec,
  DiagCode,
  JOURNAL_OUTCOMES,
  type JcsValue,
  PRINCIPALS,
  RUNTIME_ENVS,
  type ScaffoldTargetKind,
  TAINT_VALUES,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isOutputFormat,
  objectEntries,
  pickOneOf,
  resolveCommandSpec,
  specForWireKeyCore,
  validateTransportArgs,
} from "@capcli/protocol";
import type { AxisFlags, TransportInvocationInput } from "@dyffr/contracts";

const RESOLUTIONS: readonly ("ok" | "fail")[] = Object.freeze(["ok", "fail"]);

const posStrOpt = (key: string, val: JcsValue | undefined): string | undefined => {
  if (val === undefined) return undefined;
  if (typeof val !== "string" || val.length === 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `argument ${JSON.stringify(key)} must be a non-empty string`,
      culprit: "caller",
    });
  return val;
};

function decodeHeaderValue(spec: CliFlagSpec, raw: JcsValue): JcsValue {
  if (typeof raw !== "string") return raw;
  if (spec.kind === "boolean") return raw === "true";
  if (spec.kind === "number") return Number(raw);
  if (spec.kind === "string_list") return raw.split(",").map((item) => item.trim());
  return raw;
}

function createOptionReader(verb: CapcliVerb, input: TransportInvocationInput) {
  const a = input.args;
  const h = input.headers ?? {};
  const read = (wireKey: string): JcsValue | undefined => {
    const spec = specForWireKeyCore(verb, wireKey, true);
    if (spec === undefined) return undefined;
    const argRaw = a[wireKey];
    if (argRaw !== undefined) return argRaw;
    const headerRaw = spec.headerKey !== undefined ? h[spec.headerKey] : undefined;
    if (headerRaw === undefined) return undefined;
    return decodeHeaderValue(spec, headerRaw);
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
      if (!isArrayOf(v)) return undefined;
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

function sharedOptions(r: ReturnType<typeof createOptionReader>): SharedCommandOptions {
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
    session: r.str("session"),
  };
}

type OptionReader = ReturnType<typeof createOptionReader>;
type CommandBuilder = (r: OptionReader, shared: SharedCommandOptions, positional: readonly string[]) => ParsedCommand;

const COMMAND_BUILDERS: Readonly<Record<CapcliVerb, CommandBuilder>> = {
  init: (r, shared, positional) => ({
    verb: "init",
    positional,
    options: {
      ...shared,
      sliceCell: r.str("slice"),
      seed: r.bool("seed"),
      mirror: r.str("mirror"),
      refreshSurface: r.bool("refresh_surface"),
      fromCorr: r.str("from_corr"),
      toKind: parseScaffoldKind(r),
      openapi: r.str("openapi"),
      ops: r.list("ops"),
      fetchRemote: r.bool("fetch"),
      rpcAddr: r.str("rpc_addr"),
      profile: r.str("profile"),
      template: r.str("template"),
    },
  }),
  up: (r, shared, positional) => ({
    verb: "up",
    positional,
    options: {
      ...shared,
      mirror: r.str("mirror"),
      recovery: r.bool("recovery"),
      webhookAddr: r.str("webhook_addr"),
      rpcAddr: r.str("rpc_addr"),
    },
  }),
  down: (r, shared, positional) => ({ verb: "down", positional, options: { ...shared, mirror: r.str("mirror") } }),
  mcp: (r, shared, positional) => ({ verb: "mcp", positional, options: { ...shared, mcpAddr: r.str("mcp_addr") } }),
  status: (r, shared, positional) => ({
    verb: "status",
    positional,
    options: {
      ...shared,
      sliceCell: r.str("slice"),
      attention: r.bool("attention"),
      caps: r.bool("caps"),
      drift: r.bool("drift"),
      receipt: r.bool("receipt"),
      watch: r.bool("watch"),
    },
  }),
  inspect: (r, shared, positional) => ({
    verb: "inspect",
    positional,
    options: {
      ...shared,
      forPermit: r.str("for"),
      turns: r.bool("turns"),
      within: r.str("within"),
      outcome: r.strIn("outcome", JOURNAL_OUTCOMES),
      limit: r.num("limit"),
    },
  }),
  query: (_r, shared, positional) => ({ verb: "query", positional, options: shared }),
  emit: (r, shared, positional) => ({
    verb: "emit",
    positional,
    options: {
      ...shared,
      target: r.str("target"),
      expectedEpoch: r.num("expected_epoch"),
      dedupKey: r.str("dedup_key"),
      wait: r.bool("wait"),
      replayDlq: r.str("replay_dlq"),
      fixture: r.str("fixture"),
      state: r.str("state"),
    },
  }),
  verify: (r, shared, positional) => ({
    verb: "verify",
    positional,
    options: {
      ...shared,
      sliceCell: r.str("slice"),
      fast: r.bool("fast"),
      contractsOnly: r.bool("contracts_only"),
      inferRights: r.bool("infer_rights"),
      noSurface: r.bool("no_surface"),
      bundleOut: r.str("bundle_out"),
    },
  }),
  apply: (r, shared, positional) => ({
    verb: "apply",
    positional,
    options: { ...shared, stageOnly: r.bool("stage"), approveId: r.str("approve"), rejectId: r.str("reject") },
  }),
  permit: (r, shared, positional) => ({
    verb: "permit",
    positional,
    options: {
      ...shared,
      principal: r.strIn("principal", PRINCIPALS),
      taint: r.strIn("taint", TAINT_VALUES),
      rights: r.list("rights"),
      turnBudget: r.num("turn_budget"),
      webhook: r.str("webhook"),
      note: r.str("note"),
      wait: r.bool("wait"),
      dedupKey: r.str("dedup_key"),
      secretValue: r.str("secret_value"),
    },
  }),
  data: (r, shared, positional) => ({
    verb: "data",
    positional,
    options: {
      ...shared,
      mime: r.str("mime"),
      dropPoison: r.bool("drop_poison"),
      resolution: r.strIn("resolution", RESOLUTIONS),
      payload: r.str("payload"),
    },
  }),
};

function buildParsedCommand(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const posKeys = resolveCommandSpec(verb)?.positionalKeys ?? [];
  const positional: string[] = [];
  for (const key of posKeys) {
    const v = posStrOpt(key, input.args[key]);
    if (v !== undefined) positional.push(v);
  }
  const r = createOptionReader(verb, input);
  return COMMAND_BUILDERS[verb](r, sharedOptions(r), positional);
}

export function buildParsedCommandFromTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const cliOnlyKeys = new Set(CLI_FLAG_SPECS.filter((spec) => spec.cliOnly === true).map((spec) => spec.wireKey));
  const args = fromEntries(objectEntries(input.args).filter(([key]) => !cliOnlyKeys.has(key)));
  const stripped: TransportInvocationInput = { ...input, args };
  validateTransportArgs(verb, stripped);
  return buildParsedCommand(verb, stripped);
}

export function parseTransportInvocationCore(
  verb: CapcliVerb,
  input: TransportInvocationInput,
): { readonly parsed: ParsedCommand; readonly sync: AxisFlags } {
  const sync = validateTransportArgs(verb, input);
  const parsed = buildParsedCommand(verb, input);
  const str = (key: string): string | undefined => (typeof sync[key] === "string" ? sync[key] : undefined);
  const fields = sync["fields"];
  const axis: AxisFlags = {
    ...(str("since") !== undefined ? { since: str("since") } : {}),
    ...(str("have") !== undefined ? { have: str("have") } : {}),
    ...(str("repair") !== undefined ? { repair: str("repair") } : {}),
    ...(isArrayOf(fields) ? { fields: fields.filter((field): field is string => typeof field === "string") } : {}),
    ...(typeof sync["budget"] === "number" ? { budget: sync["budget"] } : {}),
    ...(str("after") !== undefined ? { after: str("after") } : {}),
    ...(isOutputFormat(sync["format"]) ? { format: sync["format"] } : {}),
    ...(str("ifState") !== undefined ? { ifState: str("ifState") } : {}),
  };
  return { parsed, sync: axis };
}
