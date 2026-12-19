import {
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type JcsValue,
  type JournalOutcome,
  type Principal,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  type Taint,
  coerceCliFlagValue,
  createCapcliError,
  resolveCommandSpec,
} from "@capcli/protocol";
import { canonicalizeJcs } from "@capcli/sdk";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { ParsedCommand, VerbCommandOptions } from "./surface.types";

const SPEC_BY_WIRE_KEY = new Map(CLI_FLAG_SPECS.map((spec) => [spec.wireKey, spec]));

const posStrOpt = (val: JcsValue | undefined): string | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === "string") return val.length > 0 ? val : undefined;
  return canonicalizeJcs(val);
};

function createOptionReader(input: TransportInvocationInput) {
  const a = input.args;
  const h = input.headers ?? {};
  const read = (wireKey: string): JcsValue | undefined => {
    const spec = SPEC_BY_WIRE_KEY.get(wireKey);
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown wire key ${wireKey}`);
    // Coerced args win over raw header strings: headers are re-coerced only
    // when the wire arg was not provided, so a raw header value can never
    // overwrite an already-coerced wireArgs entry (no double coercion).
    const raw = a[wireKey] ?? (spec.headerKey !== undefined ? h[spec.headerKey] : undefined);
    return coerceCliFlagValue(spec, raw);
  };
  return {
    str: <T extends string = string>(k: string): T | undefined => {
      const v = read(k);
      return typeof v === "string" && v.length > 0 ? (v as T) : undefined;
    },
    bool: (k: string): boolean | undefined => read(k) as boolean | undefined,
    flag: (k: string): boolean => read(k) === true,
    num: (k: string): number | undefined => read(k) as number | undefined,
    list: (k: string): readonly string[] | undefined => read(k) as readonly string[] | undefined,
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
    env: r.str<RuntimeEnv>("env"),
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
    inferFromProbe: r.str("infer_from_probe"),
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
    outcome: r.str<JournalOutcome>("outcome"),
    limit: r.num("limit"),
    fixture: r.str("fixture"),
    state: r.str("state"),
    principal: r.str<Principal>("principal"),
    taint: r.str<Taint>("taint"),
    rights: r.list("rights"),
    turnBudget: r.num("turn_budget"),
    webhook: r.str("webhook"),
    note: r.str("note"),
    mime: r.str("mime"),
    dropPoison: r.bool("drop_poison"),
    resolution: r.str<"ok" | "fail">("resolution"),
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
