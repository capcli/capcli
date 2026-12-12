import { readRuntimeMeta } from "@capcli/engine";
import type {
  AxisFlags,
  ExitCode,
  JsonSchemaObject,
  JsonValue,
  TransportApp,
  TransportCommandSpec,
  TransportErrorPayload,
  TransportInvocationInput,
  TransportInvocationResult,
  TransportOutcome,
} from "@dyffr/contracts";
import type { CapcliTransportDeps } from "./dyffr.types";
import { parseVerbCommandCore } from "./flags.core";
import { narrowJcsRecordCore } from "./jcs-record.core";
import { invokeRpcVerb } from "./rpc.wire";
import { newTraceIdAdapter, tryCatchAsyncAdapter } from "./stdio.adapter";
import type { CaughtFailure, ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
import {
  type SyncViewOptions,
  buildSyncCryptoProvider,
  checkEmitIfState,
  openSyncCacheDb,
  resolveDyffrHmac,
  runSyncReadCycle,
} from "./sync-cache.wire";
import { dispatchVerb } from "./verbs.wire";

function buildViewOptions(sync: AxisFlags): SyncViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

const strProp = (description: string): { readonly type: string; readonly description: string } => ({ type: "string", description });
const boolProp = (description: string): { readonly type: string; readonly description: string } => ({ type: "boolean", description });

function objSchema(
  props: Record<string, { readonly type: string; readonly description: string }>,
  required: readonly string[],
): JsonSchemaObject {
  return { type: "object", properties: props, required, additionalProperties: false };
}

function commandSpec(
  name: string,
  kind: "query" | "mutate",
  description: string,
  props: Record<string, { readonly type: string; readonly description: string }>,
  required: readonly string[],
): TransportCommandSpec {
  return { name, kind, description, inputSchema: objSchema(props, required), requireOpId: false, argKeys: Object.keys(props) };
}

function commandSpecs(): readonly TransportCommandSpec[] {
  return [
    commandSpec(
      "query",
      "query",
      "query a registered view",
      { view: strProp("view id"), params: strProp("params JSON"), since: strProp("since token") },
      ["view"],
    ),
    commandSpec("inspect", "query", "inspect a single entity", { target: strProp("entity target") }, ["target"]),
    commandSpec(
      "emit",
      "mutate",
      "emit a signal to a target",
      {
        target: strProp("signal target"),
        payload: strProp("payload JSON"),
        dedup_key: strProp("idempotency key"),
        expected_epoch: strProp("epoch guard"),
        wait: boolProp("wait for settle"),
      },
      ["target", "payload"],
    ),
    commandSpec(
      "status",
      "query",
      "read principal status",
      { caps: boolProp("include capabilities"), attention: boolProp("show attention"), slice: strProp("cell slice") },
      [],
    ),
    commandSpec(
      "verify",
      "query",
      "verify worktree bundle",
      { fast: boolProp("fast verification"), contracts_only: boolProp("contracts only"), slice: strProp("cell slice") },
      [],
    ),
    commandSpec(
      "apply",
      "mutate",
      "apply a staged bundle",
      { approve: strProp("approval id"), reject: strProp("reject id"), stage: boolProp("stage only") },
      [],
    ),
    commandSpec(
      "permit",
      "mutate",
      "permit subcommand",
      { sub: strProp("subcommand"), arg: strProp("subcommand argument"), budget: strProp("turn budget") },
      ["sub"],
    ),
    commandSpec("data", "mutate", "data subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
  ];
}

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: 1,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: commandSpecs(),
    invoke: (input) => invokeTransport(deps, input),
  };
}

function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
  return tryCatchAsyncAdapter(
    async () => okResult(await runCommand(deps, input)),
    (failure) => mapFailure(failure, input.traceId),
  );
}

type DecodedHeaders = { readonly ctx: SurfaceContext; readonly permitToken: string | undefined; readonly principal: string };

function decodeHeaders(deps: CapcliTransportDeps, input: TransportInvocationInput): DecodedHeaders {
  const headers = input.headers ?? {};
  const permitToken = headers["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
  const ctx: SurfaceContext = {
    workspaceDir: deps.workspaceDir,
    storePath: deps.store.dbPath,
    outputFormat: "compact",
    isTty: false,
    permitToken,
  };
  return { ctx, permitToken, principal: permitToken !== undefined && permitToken.length > 0 ? "human" : "agent" };
}

function rebuildArgv(input: TransportInvocationInput): readonly string[] {
  const argv: string[] = [input.command];
  for (const [key, value] of Object.entries(input.args)) {
    argv.push(`--${key.replaceAll("_", "-")}=${stringifyArg(value)}`);
  }
  for (const [key, value] of Object.entries(input.sync)) {
    if (value === undefined) continue;
    argv.push(`--${key === "ifState" ? "if-state" : key}=${stringifyArg(value)}`);
  }
  return argv;
}

function stringifyArg(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(String).join(",");
  return JSON.stringify(value);
}

async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
  const shell = decodeHeaders(deps, input);
  const parsed: ParsedCommand = parseVerbCommandCore(rebuildArgv(input));
  if (deps.endpoint !== undefined) {
    const remote = await invokeRpcVerb(deps.endpoint, { verb: parsed.verb, payload: input.args }, shell.permitToken);
    return {
      verb: parsed.verb,
      stateModified: remote.state_modified,
      data: narrowJcsRecordCore(remote.data),
      nextCommand: "capcli status",
    };
  }
  if (input.command === "query" || input.command === "inspect")
    return verbResultFor(input.command, await runQueryCycle(deps, input, shell));
  if (input.command === "emit" && input.sync.ifState !== undefined) await checkEmitPreFlight(input);
  return dispatchVerb(shell.ctx, parsed);
}

async function runQueryCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  shell: DecodedHeaders,
): Promise<{ readonly frameJson: string; readonly token: string | null }> {
  const syncDb = openSyncCacheDb(deps.syncDb);
  const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
  const viewId = typeof input.args["view"] === "string" ? input.args["view"] : "overview";
  const meta = readRuntimeMeta(deps.store);
  const viewArg: SyncViewOptions = { ...buildViewOptions(input.sync) };
  const cycle = await runSyncReadCycle({
    store: deps.store,
    workspaceDir: deps.workspaceDir,
    viewId,
    scopeKey: input.headers?.["x-capcli-scope"] ?? "*",
    principal: shell.principal,
    crypto,
    syncDb,
    activeBundleSha: meta.active_bundle_sha ?? "",
    view: viewArg,
    sinceToken: input.sync.since,
    haveToken: input.sync.have,
  });
  syncDb.close();
  return { frameJson: cycle.frame.json, token: cycle.frame.token };
}

function verbResultFor(command: string, outcome: { readonly frameJson: string; readonly token: string | null }): VerbResult {
  return {
    verb: command === "inspect" ? "inspect" : "query",
    stateModified: false,
    data: { frame: outcome.frameJson, token: outcome.token },
    nextCommand: "capcli status",
  };
}

async function checkEmitPreFlight(input: TransportInvocationInput): Promise<void> {
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  checkEmitIfState(input.sync.ifState ?? "", "", target, [], "1");
}

function okResult(result: VerbResult): TransportInvocationResult {
  return {
    outcome: "OK",
    exitCode: 0,
    frame: { kind: "snapshot", token: null, text: JSON.stringify(result.data), json: JSON.stringify(result.data) },
    renderEntities: result.entities,
  };
}

function mapFailure(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  const id = traceId || newTraceIdAdapter();
  if (failure.kind === "viewsig")
    return { outcome: "CONFLICT", exitCode: 4, error: buildErrorPayload(failure.code, failure.message, id, true) };
  if (failure.kind === "capcli") {
    const error = buildErrorPayload(failure.diagnostic.code, failure.diagnostic.remedy, id, false);
    return { outcome: outcomeForExit(failure.exitCode), exitCode: failure.exitCode, error };
  }
  return { outcome: "ERROR", exitCode: 1, error: buildErrorPayload("E_IO_UPSTREAM", failure.message, id, false) };
}

const EXIT_OUTCOMES: Readonly<Record<number, TransportOutcome>> = { 0: "OK", 4: "CONFLICT", 5: "GATE_TIMEOUT", 6: "AMBIGUOUS_COMMIT" };

function outcomeForExit(exitCode: ExitCode): TransportOutcome {
  return EXIT_OUTCOMES[exitCode] ?? "ERROR";
}

function buildErrorPayload(code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload {
  return { code, retryable, trace_id: traceId, hint: message };
}
