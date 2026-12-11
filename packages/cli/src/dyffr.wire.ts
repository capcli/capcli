import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
import type { CapcliDomainError } from "@capcli/protocol";
import {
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

const strProp = (description: string): { readonly type: string; readonly description: string } => ({
  type: "string",
  description,
});
const boolProp = (description: string): { readonly type: string; readonly description: string } => ({
  type: "boolean",
  description,
});

function querySchema(): JsonSchemaObject {
  return {
    type: "object",
    properties: { view: strProp("view id to query"), since: strProp("since token for delta poll") },
    required: ["view"],
  };
}

function inspectSchema(): JsonSchemaObject {
  return { type: "object", properties: { target: strProp("entity target to inspect") }, required: ["target"] };
}

function emitSchema(): JsonSchemaObject {
  return {
    type: "object",
    properties: { target: strProp("signal target"), payload: strProp("signal payload JSON") },
    required: ["target", "payload"],
  };
}

function statusSchema(): JsonSchemaObject {
  return { type: "object", properties: { caps: boolProp("include capabilities") }, required: [] };
}

function verifySchema(): JsonSchemaObject {
  return { type: "object", properties: { fast: boolProp("fast verification") }, required: [] };
}

function applySchema(): JsonSchemaObject {
  return { type: "object", properties: { approve_id: strProp("apply approval id"), reject_id: strProp("apply reject id") }, required: [] };
}

function permitSchema(): JsonSchemaObject {
  return {
    type: "object",
    properties: { sub: strProp("permit subcommand"), arg: strProp("permit subcommand argument") },
    required: ["sub"],
  };
}

function dataSchema(): JsonSchemaObject {
  return {
    type: "object",
    properties: { sub: strProp("data subcommand"), arg: strProp("data subcommand argument") },
    required: ["sub"],
  };
}

function commandSpecs(): readonly TransportCommandSpec[] {
  return [
    {
      name: "query",
      kind: "query",
      description: "query a registered view",
      inputSchema: querySchema(),
      requireOpId: false,
      argKeys: ["view", "since"],
    },
    {
      name: "inspect",
      kind: "query",
      description: "inspect a single entity",
      inputSchema: inspectSchema(),
      requireOpId: false,
      argKeys: ["target"],
    },
    {
      name: "emit",
      kind: "mutate",
      description: "emit a signal to a target",
      inputSchema: emitSchema(),
      requireOpId: false,
      argKeys: ["target", "payload"],
    },
    {
      name: "status",
      kind: "query",
      description: "read principal status",
      inputSchema: statusSchema(),
      requireOpId: false,
      argKeys: ["caps"],
    },
    {
      name: "verify",
      kind: "query",
      description: "verify worktree bundle",
      inputSchema: verifySchema(),
      requireOpId: false,
      argKeys: ["fast"],
    },
    {
      name: "apply",
      kind: "mutate",
      description: "apply a staged bundle",
      inputSchema: applySchema(),
      requireOpId: false,
      argKeys: ["approve_id", "reject_id"],
    },
    {
      name: "permit",
      kind: "mutate",
      description: "permit subcommand",
      inputSchema: permitSchema(),
      requireOpId: false,
      argKeys: ["sub", "arg"],
    },
    {
      name: "data",
      kind: "mutate",
      description: "data subcommand",
      inputSchema: dataSchema(),
      requireOpId: false,
      argKeys: ["sub", "arg"],
    },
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

async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
  const store = openEngineStore(deps.store.dbPath);
  const shell = decodeHeaders(deps, input);
  const parsed = buildParsedCommand(input);
  if (input.command === "query" || input.command === "inspect") {
    const frame = await runQueryCycle(deps, store, input, shell);
    return verbResultFor(input.command, frame);
  }
  if (input.command === "emit" && input.sync.ifState !== undefined) {
    await checkEmitPreFlight(input);
  }
  return dispatchVerb(shell.ctx, parsed);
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

function buildParsedCommand(input: TransportInvocationInput): ParsedCommand {
  const argv = rebuildArgv(input);
  return parseVerbCommandCore(argv);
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

async function runQueryCycle(
  deps: CapcliTransportDeps,
  store: EngineStoreHandle,
  input: TransportInvocationInput,
  shell: DecodedHeaders,
): Promise<QueryOutcome> {
  const syncDb = openSyncCacheDb(deps.syncDb);
  const hmac = resolveDyffrHmac(deps.syncDb);
  const crypto = buildSyncCryptoProvider(hmac);
  const viewId = typeof input.args["view"] === "string" ? input.args["view"] : "overview";
  const viewArg: SyncViewOptions = input.sync.format !== undefined ? { format: input.sync.format } : {};
  const cycle = await runSyncReadCycle({
    store,
    viewId,
    scopeKey: shell.ctx.permitToken !== undefined ? "*" : "*",
    principal: shell.principal,
    crypto,
    syncDb,
    readEpoch: 1,
    activeBundleSha: "",
    view: viewArg,
    sinceToken: input.sync.since,
    haveToken: input.sync.have,
  });
  return { frameText: cycle.frame.text, frameJson: cycle.frame.json, token: cycle.frame.token };
}

interface QueryOutcome {
  readonly frameText: string;
  readonly frameJson: string;
  readonly token: string | null;
}

function verbResultFor(command: string, outcome: QueryOutcome): VerbResult {
  return {
    verb: command === "inspect" ? "inspect" : "query",
    stateModified: false,
    data: { frame: outcome.frameJson, token: outcome.token },
    nextCommand: "capcli status",
  };
}

async function checkEmitPreFlight(input: TransportInvocationInput): Promise<void> {
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const readEpoch = 1;
  checkEmitIfState(input.sync.ifState ?? "", "", target, [], String(readEpoch));
}

function okResult(result: VerbResult): TransportInvocationResult {
  return {
    outcome: "OK",
    exitCode: 0,
    frame: {
      kind: "snapshot",
      token: null,
      text: JSON.stringify(result.data),
      json: JSON.stringify(result.data),
    },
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
  const payload = buildErrorPayload("CAS_CONFLICT", error.message, traceId, true);
  return { outcome: "CONFLICT", exitCode: 4, error: payload };
}

function domainErrorResult(error: CapcliDomainError, traceId: string): TransportInvocationResult {
  const payload = buildErrorPayload(error.diagnostic.code, error.diagnostic.remedy, traceId, false);
  const exitCode = error.exitCode;
  return { outcome: outcomeForExit(exitCode), exitCode, error: payload };
}

function genericErrorResult(error: unknown, traceId: string): TransportInvocationResult {
  const message = error instanceof Error ? error.message : String(error);
  const payload = buildErrorPayload("E_IO_UPSTREAM", message, traceId, false);
  return { outcome: "ERROR", exitCode: 1, error: payload };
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
