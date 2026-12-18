import {
  CLI_COMMAND_SPECS,
  type CapcliVerb,
  JOURNAL_OUTCOMES,
  type JcsValue,
  type JournalOutcome,
  type Principal,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeJcs } from "@capcli/sdk";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { ParsedCommand, VerbCommandOptions } from "./surface.types";

const badEnum = (field: string, v: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} value ${v}`);
};

const parseEnv = (v: string | undefined): RuntimeEnv | undefined => {
  if (v === undefined) return undefined;
  return v === "dev" || v === "sim" || v === "prod" ? v : badEnum("env", v);
};

const parsePrincipal = (v: string | undefined): Principal | undefined => {
  if (v === undefined) return undefined;
  return v === "human" || v === "agent" || v === "service" ? v : badEnum("principal", v);
};

const parseTaint = (v: string | undefined): Taint | undefined => {
  if (v === undefined) return undefined;
  return v === "clean" || v === "untrusted" ? v : badEnum("taint", v);
};

const parseResolution = (v: string | undefined): "ok" | "fail" | undefined => {
  if (v === undefined) return undefined;
  return v === "ok" || v === "fail" ? v : badEnum("resolution", v);
};

const parseOutcome = (v: string | undefined): JournalOutcome | undefined => {
  if (v === undefined) return undefined;
  return JOURNAL_OUTCOMES.find((o) => o === v) ?? badEnum("outcome", v);
};

const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);

const posStrOpt = (val: JcsValue | undefined): string | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === "string") return val.length > 0 ? val : undefined;
  return canonicalizeJcs(val);
};

function boolOpt(val: JcsValue | undefined): boolean | undefined {
  if (val === undefined) return undefined;
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean value ${String(val)}`);
}

function numOpt(val: JcsValue | undefined, field: string): number | undefined {
  if (val === undefined) return undefined;
  let n = Number.NaN;
  if (typeof val === "number") n = val;
  else if (typeof val === "string" && val.length > 0) n = Number(val);
  if (!Number.isFinite(n)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${field} number ${String(val)}`);
  return n;
}

function listOpt(val: JcsValue | undefined): readonly string[] | undefined {
  if (Array.isArray(val)) return val.filter((s): s is string => typeof s === "string" && s.length > 0);
  return typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;
}

function hdrOrArgStr(
  h: Readonly<Record<string, string>>,
  hKey: string,
  a: Readonly<Record<string, JcsValue | undefined>>,
  aKey: string,
): string | undefined {
  return h[hKey] ?? strOpt(a[aKey]);
}

function hdrOrArgBool(
  h: Readonly<Record<string, string>>,
  hKey: string,
  a: Readonly<Record<string, JcsValue | undefined>>,
  aKey: string,
): boolean {
  const raw = h[hKey];
  if (raw === undefined) return boolOpt(a[aKey]) === true;
  if (raw === "true" || raw === "false") return raw === "true";
  throw createCapcliError("E_CONTRACT_VIOLATION", `invalid boolean header ${hKey}`);
}

function parseScaffoldKind(a: Readonly<Record<string, JcsValue | undefined>>): ScaffoldTargetKind | undefined {
  if (boolOpt(a["to_cell"])) return "cell";
  if (boolOpt(a["to_scenario"])) return "scenario";
  if (boolOpt(a["to_fixture"])) return "fixture";
  if (boolOpt(a["to_mock"])) return "mock";
  return undefined;
}

function buildUniversalOptions(input: TransportInvocationInput): VerbCommandOptions {
  const a = input.args;
  const h = input.headers ?? {};
  return {
    env: parseEnv(hdrOrArgStr(h, "x-capcli-env", a, "env")),
    permit: strOpt(a["permit"]),
    scopeKey: hdrOrArgStr(h, "x-capcli-scope", a, "scope_key"),
    intent: hdrOrArgStr(h, "x-capcli-intent", a, "intent"),
    corrId: hdrOrArgStr(h, "x-capcli-corr", a, "corr"),
    pick: hdrOrArgStr(h, "x-capcli-pick", a, "pick"),
    out: hdrOrArgStr(h, "x-capcli-out", a, "out"),
    quiet: hdrOrArgBool(h, "x-capcli-quiet", a, "quiet"),
    noColor: hdrOrArgBool(h, "x-capcli-no_color", a, "no_color"),
    dryRun: hdrOrArgBool(h, "x-capcli-dry_run", a, "dry_run"),
    confirm: hdrOrArgBool(h, "x-capcli-confirm", a, "confirm"),
    help: boolOpt(a["help"]),
  };
}

function buildQueryAndVerifyOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
  return {
    sliceCell: strOpt(a["slice"]),
    attention: boolOpt(a["attention"]),
    caps: boolOpt(a["caps"]),
    drift: boolOpt(a["drift"]),
    receipt: boolOpt(a["receipt"]),
    watch: boolOpt(a["watch"]),
    fast: boolOpt(a["fast"]),
    contractsOnly: boolOpt(a["contracts_only"]),
    inferRights: boolOpt(a["infer_rights"]),
    noSurface: boolOpt(a["no_surface"]),
    bundleOut: strOpt(a["bundle_out"]),
  };
}

function buildLifecycleExtraOptions(a: Readonly<Record<string, JcsValue | undefined>>): VerbCommandOptions {
  return {
    seed: boolOpt(a["seed"]),
    mirror: strOpt(a["mirror"]),
    refreshSurface: boolOpt(a["refresh_surface"]),
    fromCorr: strOpt(a["from_corr"]),
    toKind: parseScaffoldKind(a),
    openapi: strOpt(a["openapi"]),
    ops: listOpt(a["ops"]),
    fetchRemote: boolOpt(a["fetch"]),
    inferFromProbe: strOpt(a["infer_from_probe"]),
    recovery: boolOpt(a["recovery"]),
    webhookAddr: strOpt(a["webhook_addr"]),
    rpcAddr: strOpt(a["rpc_addr"]),
    mcpAddr: strOpt(a["mcp_addr"]),
  };
}

function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
  const a = input.args;
  return {
    ...buildUniversalOptions(input),
    ...buildQueryAndVerifyOptions(a),
    ...buildLifecycleExtraOptions(a),
    stageOnly: boolOpt(a["stage"]),
    approveId: strOpt(a["approve"]),
    rejectId: strOpt(a["reject"]),
    expectedEpoch: numOpt(a["expected_epoch"], "expected_epoch"),
    dedupKey: strOpt(a["dedup_key"]),
    wait: boolOpt(a["wait"]),
    replayDlq: strOpt(a["replay_dlq"]),
    target: strOpt(a["target"]),
    session: hdrOrArgStr(input.headers ?? {}, "x-capcli-session", a, "session"),
    forPermit: strOpt(a["for"]),
    turns: boolOpt(a["turns"]),
    within: strOpt(a["within"]),
    outcome: parseOutcome(strOpt(a["outcome"])),
    limit: numOpt(a["limit"], "limit"),
    fixture: strOpt(a["fixture"]),
    state: strOpt(a["state"]),
    principal: parsePrincipal(strOpt(a["principal"])),
    taint: parseTaint(strOpt(a["taint"])),
    rights: listOpt(a["rights"]),
    turnBudget: numOpt(a["turn_budget"], "turn_budget"),
    webhook: strOpt(a["webhook"]),
    note: strOpt(a["note"]),
    mime: strOpt(a["mime"]),
    dropPoison: boolOpt(a["drop_poison"]),
    resolution: parseResolution(strOpt(a["resolution"])),
    payload: posStrOpt(a["payload"]),
  };
}

export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const a = input.args;
  const posKeys = CLI_COMMAND_SPECS.find((c) => c.verb === verb)?.positionalKeys ?? [];
  const positional: string[] = [];
  for (const key of posKeys) {
    const v = posStrOpt(a[key]);
    if (v !== undefined) positional.push(v);
  }
  return { verb, positional, options: buildOptionsFromInput(input) };
}
