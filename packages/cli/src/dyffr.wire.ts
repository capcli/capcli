import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import type { CapcliDomainError } from "@capcli/protocol";
import {
  type AxisFlags,
  type ExitCode,
  type JsonSchemaObject,
  type JsonValue,
  type TransportApp,
  type TransportCommandSpec,
  type TransportErrorPayload,
  type TransportInvocationInput,
  type TransportInvocationResult,
  type TransportOutcome,
  ViewSigError,
} from "@dyffr/contracts";
import type { CapcliTransportDeps } from "./dyffr.types";
import { parseVerbCommandCore } from "./flags.core";
import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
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
  return {
    format: sync.format,
    repairPrefix: sync.repair,
    fields: sync.fields,
    budget: sync.budget,
    after: sync.after,
  };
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
    commandSpec("query", "query", "query a registered view", { view: strProp("view id"), since: strProp("since token") }, ["view"]),
    commandSpec("inspect", "query", "inspect a single entity", { target: strProp("entity target") }, ["target"]),
    commandSpec("emit", "mutate", "emit a signal to a target", { target: strProp("signal target"), payload: strProp("payload JSON") }, [
      "target",
      "payload",
    ]),
    commandSpec("status", "query", "read principal status", { caps: boolProp("include capabilities") }, []),
    commandSpec("verify", "query", "verify worktree bundle", { fast: boolProp("fast verification") }, []),
    commandSpec("apply", "mutate", "apply a staged bundle", { approve_id: strProp("approval id"), reject_id: strProp("reject id") }, []),
    commandSpec("permit", "mutate", "permit subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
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

async function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
  try {
    const result = await runCommand(deps, input);
    return okResult(result);
  } catch (error) {
    return mapError(error, input.traceId);
  }
}

interface DecodedHeaders {
  readonly ctx: SurfaceContext;
  readonly permitToken: string | undefined;
  readonly principal: string;
}

function decodeHeaders(deps: CapcliTransportDeps, input: TransportInvocationInput): DecodedHeaders {
  const headers = input.headers ?? {};
  const permitToken = headers["x-capcli-permit"] ?? input.authHeader?.replace(/^Bearer\s+/, "") ?? deps.permitToken;
  const principal = permitToken !== undefined && permitToken.length > 0 ? "human" : "agent";
  const ctx: SurfaceContext = {
    workspaceDir: deps.workspaceDir,
    storePath: deps.store.dbPath,
    outputFormat: "compact",
    isTty: false,
    permitToken,
  };
  return { ctx, permitToken, principal };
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
  const store = openEngineStore(deps.store.dbPath);
  const shell = decodeHeaders(deps, input);
  const parsed: ParsedCommand = parseVerbCommandCore(rebuildArgv(input));
  if (input.command === "query" || input.command === "inspect")
    return verbResultFor(input.command, await runQueryCycle(deps, store, input, shell));
  if (input.command === "emit" && input.sync.ifState !== undefined) await checkEmitPreFlight(input);
  return dispatchVerb(shell.ctx, parsed);
}

async function runQueryCycle(
  deps: CapcliTransportDeps,
  store: EngineStoreHandle,
  input: TransportInvocationInput,
  shell: DecodedHeaders,
): Promise<{ readonly frameJson: string; readonly token: string | null }> {
  const syncDb = openSyncCacheDb(deps.syncDb);
  const hmac = resolveDyffrHmac(deps.syncDb);
  const crypto = buildSyncCryptoProvider(hmac);
  const viewId = typeof input.args["view"] === "string" ? input.args["view"] : "overview";
  const viewArg: SyncViewOptions = { ...buildViewOptions(input.sync) };
  const cycle = await runSyncReadCycle({
    store,
    viewId,
    scopeKey: "*",
    principal: shell.principal,
    crypto,
    syncDb,
    readEpoch: 1,
    activeBundleSha: "",
    view: viewArg,
    sinceToken: input.sync.since,
    haveToken: input.sync.have,
  });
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

function mapError(error: unknown, traceId: string): TransportInvocationResult {
  if (error instanceof ViewSigError) return conflictResult(error, traceId);
  if (isCasConflict(error)) return conflictResult(error, traceId);
  if (isCapcliDomainError(error)) return domainErrorResult(error, traceId);
  return genericErrorResult(error, traceId);
}

function isCasConflict(error: unknown): error is Error {
  return error instanceof Error && error.message.includes("cas conflict");
}

function isCapcliDomainError(error: unknown): error is CapcliDomainError {
  return error instanceof Error && "exitCode" in error && "diagnostic" in error;
}

function conflictResult(error: Error, traceId: string): TransportInvocationResult {
  return { outcome: "CONFLICT", exitCode: 4, error: buildErrorPayload("CAS_CONFLICT", error.message, traceId, true) };
}

function domainErrorResult(error: CapcliDomainError, traceId: string): TransportInvocationResult {
  const payload = buildErrorPayload(error.diagnostic.code, error.diagnostic.remedy, traceId, false);
  return { outcome: outcomeForExit(error.exitCode), exitCode: error.exitCode, error: payload };
}

function genericErrorResult(error: unknown, traceId: string): TransportInvocationResult {
  const message = error instanceof Error ? error.message : String(error);
  return { outcome: "ERROR", exitCode: 1, error: buildErrorPayload("E_IO_UPSTREAM", message, traceId, false) };
}

function outcomeForExit(exitCode: ExitCode): TransportOutcome {
  if (exitCode === 0) return "OK";
  if (exitCode === 4) return "CONFLICT";
  if (exitCode === 5) return "GATE_TIMEOUT";
  if (exitCode === 6) return "AMBIGUOUS_COMMIT";
  return "ERROR";
}

function buildErrorPayload(code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload {
  return { code, retryable, trace_id: traceId, hint: message };
}
