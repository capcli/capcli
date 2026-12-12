import { type JcsObject, type JcsValue, type Principal, type RuntimeEnv, type Taint, createCapcliError } from "@capcli/protocol";
import type {
  AxisFlags,
  JsonObject,
  JsonSchemaObject,
  JsonValue,
  TransportCommandSpec,
  TransportErrorPayload,
  TransportInvocationInput,
  TransportInvocationResult,
} from "@dyffr/contracts";
import type { SyncViewOptions } from "./dyffr.types";
import type { CapcliVerb, CaughtFailure, ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types";

type SchemaProp = { readonly type: string; readonly description: string };
const sProp = (description: string): SchemaProp => ({ type: "string", description });
const bProp = (description: string): SchemaProp => ({ type: "boolean", description });

const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };

function cmd(
  name: string,
  kind: "query" | "mutate",
  description: string,
  props: Record<string, SchemaProp>,
  required: readonly string[],
): TransportCommandSpec {
  const withHelp = { ...props, help: bProp("show help") };
  const inputSchema: JsonSchemaObject = { type: "object", properties: withHelp, required, additionalProperties: false };
  return { name, kind, description, inputSchema, requireOpId: false, argKeys: Object.keys(withHelp) };
}

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  return [
    cmd("query", "query", "query a registered view", { view: sProp("view id"), params: sProp("params JSON") }, ["view"]),
    cmd("inspect", "query", "inspect a target or diagnostic view", { target: sProp("inspect target") }, ["target"]),
    cmd(
      "emit",
      "mutate",
      "emit a signal to a target",
      {
        target: sProp("signal target"),
        payload: sProp("payload JSON"),
        dedup_key: sProp("idempotency key"),
        expected_epoch: sProp("epoch guard"),
        wait: bProp("wait for settle"),
        replay_dlq: sProp("dlq signal id"),
      },
      [],
    ),
    cmd(
      "status",
      "query",
      "read principal status",
      {
        caps: bProp("capabilities"),
        attention: bProp("triage inbox"),
        drift: bProp("bundle drift"),
        receipt: bProp("last receipt"),
        watch: bProp("live refresh"),
        slice: sProp("cell slice"),
      },
      [],
    ),
    cmd(
      "verify",
      "query",
      "verify worktree bundle",
      {
        target: sProp("cell id"),
        fast: bProp("fast check"),
        contracts_only: bProp("contracts only"),
        infer_rights: bProp("infer rights"),
        no_surface: bProp("skip surface"),
        bundle_out: sProp("export dir"),
        slice: sProp("cell slice"),
      },
      [],
    ),
    cmd(
      "apply",
      "mutate",
      "apply a staged bundle",
      { target: sProp("bundle sha or dir"), approve: sProp("approval id"), reject: sProp("reject id"), stage: bProp("stage dry-run") },
      [],
    ),
    cmd(
      "permit",
      "mutate",
      "permit subcommand",
      {
        sub: sProp("subcommand"),
        arg: sProp("subcommand arg"),
        target: sProp("target"),
        principal: sProp("principal"),
        taint: sProp("taint"),
        rights: sProp("comma-separated rights"),
        webhook_resource: sProp("webhook resource"),
        note: sProp("approval note"),
      },
      ["sub"],
    ),
    cmd(
      "data",
      "mutate",
      "data subcommand",
      {
        sub: sProp("subcommand"),
        arg: sProp("subcommand arg"),
        mime: sProp("blob mime"),
        drop_poison: bProp("drop poisoned signal"),
        resolution: sProp("reconcile resolution"),
        payload_json: sProp("reconcile payload"),
      },
      ["sub"],
    ),
  ];
}

export function buildSyncViewOptionsCore(sync: AxisFlags): SyncViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

const strOpt = (val: JsonValue | undefined): string | undefined => (typeof val === "string" && val.length > 0 ? val : undefined);

function boolOpt(val: JsonValue | undefined): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return undefined;
}

function numOpt(val: JsonValue | undefined): number | undefined {
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string" && val.length > 0) return Number.isFinite(Number(val)) ? Number(val) : undefined;
  return undefined;
}

const listOpt = (val: JsonValue | undefined): readonly string[] | undefined =>
  typeof val === "string" && val.length > 0 ? val.split(",").filter((s) => s.length > 0) : undefined;

function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
  const a = input.args;
  const h = input.headers ?? {};
  return {
    env: ENVS[h["x-capcli-env"] ?? ""],
    ifState: input.sync.ifState,
    scopeKey: h["x-capcli-scope"],
    intent: h["x-capcli-intent"],
    corrId: h["x-capcli-corr"],
    pick: h["x-capcli-pick"],
    out: h["x-capcli-out"],
    quiet: h["x-capcli-quiet"] === "true",
    noColor: h["x-capcli-no_color"] === "true",
    dryRun: h["x-capcli-dry_run"] === "true",
    confirm: h["x-capcli-confirm"] === "true",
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
    stageOnly: boolOpt(a["stage"]),
    approveId: strOpt(a["approve"]),
    rejectId: strOpt(a["reject"]),
    expectedEpoch: numOpt(a["expected_epoch"]),
    dedupKey: strOpt(a["dedup_key"]),
    wait: boolOpt(a["wait"]),
    replayDlq: strOpt(a["replay_dlq"]),
    target: strOpt(a["target"]),
    principal: PRINCIPALS[strOpt(a["principal"]) ?? ""],
    taint: TAINTS[strOpt(a["taint"]) ?? ""],
    rights: listOpt(a["rights"]),
    turnBudget: numOpt(a["turn_budget"]) ?? (input.command === "permit" ? input.sync.budget : undefined),
    webhookResource: strOpt(a["webhook_resource"]),
    note: strOpt(a["note"]),
    mime: strOpt(a["mime"]),
    dropPoison: boolOpt(a["drop_poison"]),
    resolution: RESOLUTIONS[strOpt(a["resolution"]) ?? ""],
    payloadJson: strOpt(a["payload_json"]),
  };
}

export function buildParsedCommandFromTransportCore(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  const a = input.args;
  const p0 = strOpt(a["sub"]) ?? strOpt(a["view"]) ?? strOpt(a["target"]) ?? "";
  const p1 = strOpt(a["payload"]) ?? strOpt(a["params"]) ?? strOpt(a["arg"]) ?? "";
  let positional: readonly string[] = [];
  if (p1.length > 0) positional = [p0, p1];
  else if (p0.length > 0) positional = [p0];
  return { verb, positional, options: buildOptionsFromInput(input) };
}

const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
  code,
  retryable,
  trace_id: traceId,
  hint: message,
});

export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "viewsig")
    return { outcome: "CONFLICT", exitCode: 4, error: buildErr(failure.code, failure.message, traceId, true) };
  if (failure.kind === "other") return { outcome: "ERROR", exitCode: 1, error: buildErr("E_IO_UPSTREAM", failure.message, traceId, false) };
  const err = buildErr(failure.diagnostic.code, failure.diagnostic.remedy, traceId, false);
  if (failure.exitCode === 4) return { outcome: "CONFLICT", exitCode: 4, error: err };
  if (failure.exitCode === 5)
    return { outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR", exitCode: 5, error: err };
  if (failure.exitCode === 6) {
    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "NEEDS_INPUT";
    return { outcome, exitCode: 6, error: err } as TransportInvocationResult;
  }
  return { outcome: "ERROR", exitCode: 1, error: err };
}

export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
  if (result.syncFrame !== undefined) {
    return {
      outcome: "OK",
      exitCode: 0,
      frame: { kind: result.syncFrame.kind, token: result.syncFrame.token, text: result.syncFrame.text, json: result.syncFrame.json },
      renderEntities: result.entities,
    };
  }
  return {
    outcome: "OK",
    exitCode: 0,
    frame: { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) },
    renderEntities: result.entities,
  };
}

export function assertJcsObjectCore(value: JcsValue): JcsObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  }
  return value as JcsObject;
}

export function buildQueryParamsCore(rawParams: JsonValue | undefined): JsonObject {
  if (rawParams === undefined || rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams)) return {};
  return rawParams as JsonObject;
}

function toStringRecord(val: JcsValue | undefined): Readonly<Record<string, string>> {
  const rec = (typeof val === "object" && val !== null && !Array.isArray(val) ? val : {}) as JcsObject;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObjectCore(value ?? null);
  const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
  const argsObj = assertJcsObjectCore(obj["args"] ?? {});
  const formatRaw = syncObj["format"];
  const format = formatRaw === "compact" || formatRaw === "json" || formatRaw === "human" ? formatRaw : undefined;
  const fieldsRaw = syncObj["fields"];
  const fields = Array.isArray(fieldsRaw) ? fieldsRaw.filter((x): x is string => typeof x === "string") : undefined;
  return {
    command: typeof obj["command"] === "string" ? obj["command"] : "",
    args: argsObj,
    headers: toStringRecord(obj["headers"]),
    traceId: typeof obj["traceId"] === "string" ? obj["traceId"] : "",
    authHeader: typeof obj["authHeader"] === "string" ? obj["authHeader"] : undefined,
    sync: {
      format,
      fields,
      since: typeof syncObj["since"] === "string" ? syncObj["since"] : undefined,
      have: typeof syncObj["have"] === "string" ? syncObj["have"] : undefined,
      repair: typeof syncObj["repair"] === "string" ? syncObj["repair"] : undefined,
      budget: typeof syncObj["budget"] === "number" ? syncObj["budget"] : undefined,
      after: typeof syncObj["after"] === "string" ? syncObj["after"] : undefined,
      ifState: typeof syncObj["ifState"] === "string" ? syncObj["ifState"] : undefined,
    },
  };
}
