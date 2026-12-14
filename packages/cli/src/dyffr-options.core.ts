import {
  type CapcliVerb,
  type JcsValue,
  type Principal,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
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

const strOpt = (val: JcsValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);

function boolOpt(val: JcsValue | undefined): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return undefined;
}

function numOpt(val: JcsValue | undefined): number | undefined {
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string" && val.length > 0) return Number.isFinite(Number(val)) ? Number(val) : undefined;
  return undefined;
}

const listOpt = (val: JcsValue | undefined): readonly string[] | undefined =>
  typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;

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
  if (h[hKey] !== undefined) return h[hKey] === "true";
  return boolOpt(a[aKey]) === true;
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
    ifState: input.sync.ifState,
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
    expectedEpoch: numOpt(a["expected_epoch"]),
    dedupKey: strOpt(a["dedup_key"]),
    wait: boolOpt(a["wait"]),
    replayDlq: strOpt(a["replay_dlq"]),
    target: strOpt(a["target"]),
    principal: parsePrincipal(strOpt(a["principal"])),
    taint: parseTaint(strOpt(a["taint"])),
    rights: listOpt(a["rights"]),
    turnBudget: numOpt(a["turn_budget"]),
    webhookResource: strOpt(a["webhook_resource"]),
    note: strOpt(a["note"]),
    mime: strOpt(a["mime"]),
    dropPoison: boolOpt(a["drop_poison"]),
    resolution: parseResolution(strOpt(a["resolution"])),
    payloadJson: strOpt(a["payload_json"]),
  };
}

function firstStr(a: Readonly<Record<string, JcsValue | undefined>>, keys: readonly string[]): string {
  for (const key of keys) {
    const v = strOpt(a[key]);
    if (v !== undefined) return v;
  }
  return "";
}

export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const a = input.args;
  const p0 = firstStr(a, ["sub", "view", "target"]);
  const p1 = firstStr(a, ["payload", "params", "arg"]);
  const p2 = strOpt(a["name"]) ?? "";
  const positional: string[] = [];
  if (p0.length > 0) positional.push(p0);
  if (p1.length > 0) positional.push(p1);
  if (p2.length > 0) positional.push(p2);
  return { verb, positional, options: buildOptionsFromInput(input) };
}
