import { type ExitCode, type JcsObject, TRANSPORT_HEADERS, type TransportInvocationResult } from "@capcli/protocol";
import { newTraceId, readEnvVar, stdoutIsTty } from "@capcli/runtime";
import type { TransportApp } from "@dyffr/contracts";
import { type ShellInvocation, parseTransportCommandArgv, wantsJsonFormat } from "./cli-parse.core.js";
import { renderEntitiesTable } from "./format-line.core.js";
import type { TransportAuthOptions } from "./mcp.types.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { resolveProgressFd, writePrimaryFrame, writeProgressHeartbeat, writeStderrError, writeStderrLine } from "./stdio.wire.js";

export interface ServeTransportCliOptions extends TransportAuthOptions {
  readonly argv?: readonly string[] | undefined;
  readonly isTty?: boolean | undefined;
  readonly traceParent?: string | undefined;
  readonly extraArgs?: Readonly<Record<string, string>> | undefined;
}

export function serveTransportForShell(
  app: TransportApp,
  shell: ShellInvocation,
  effectiveTty: boolean,
  permitToken: string | undefined,
  headers: Readonly<Record<string, string>>,
): Promise<ExitCode> {
  const secretValue = shell.wireArgs["secret_value"];
  return serveTransportCli(app, {
    argv: shell.passthroughArgv,
    isTty: effectiveTty,
    authHeader: permitToken,
    headers,
    ...(typeof secretValue === "string" ? { extraArgs: { secret_value: secretValue } } : {}),
  });
}

function selectPrimaryOutput(
  format: string | undefined,
  result: TransportInvocationResult,
  fields: readonly string[] | undefined,
): string | undefined {
  const frame = result.frame;
  if (frame === undefined) return undefined;
  if (format === "json") return frame.json;
  if (format === "human" && frame.kind === "snapshot" && result.renderEntities !== undefined) {
    const table = renderEntitiesTable(result.renderEntities, fields);
    const lines = frame.text.split("\n");
    const boundary = lines[lines.length - 1];
    return boundary?.startsWith("... ") ? `${table}\n${boundary}` : table;
  }
  return frame.text;
}

function printTransportResult(
  result: TransportInvocationResult,
  format: string | undefined,
  fields?: readonly string[],
  output?: { readonly quiet: boolean; readonly outFile: string | undefined },
): void {
  if (result.error === undefined && output?.quiet) return;
  if (result.error === undefined && output?.outFile !== undefined) {
    writePrimaryFrame(format === "json" ? JSON.stringify({ out: output.outFile }) : `out=${JSON.stringify(output.outFile)}`);
    return;
  }
  const out = selectPrimaryOutput(format, result, fields);
  if (out !== undefined && out.length > 0) writePrimaryFrame(out);
  if (result.error === undefined) return;
  if (format === "json") {
    if (result.frame === undefined) writePrimaryFrame(JSON.stringify(result.error));
    return;
  }
  writeStderrError(result.error);
}

function transportPrintOpts(
  opts: ServeTransportCliOptions,
  args: JcsObject,
): { readonly quiet: boolean; readonly outFile: string | undefined } {
  const outArg = args["out"];
  return {
    quiet: opts.headers?.[TRANSPORT_HEADERS.QUIET] === "true" || args["quiet"] === true,
    outFile: typeof outArg === "string" && outArg.length > 0 ? outArg : opts.headers?.[TRANSPORT_HEADERS.OUT],
  };
}

export async function serveTransportCli(app: TransportApp, opts: ServeTransportCliOptions): Promise<ExitCode> {
  const argv = opts.argv ?? [];
  const isTty = opts.isTty ?? stdoutIsTty();
  try {
    const { command, args: parsedArgs, sync } = parseTransportCommandArgv(app, argv, isTty);
    const args = { ...parsedArgs, ...(opts.extraArgs ?? {}) };
    const progressFd = resolveProgressFd(sync.progressFd) ?? undefined;
    const traceParent = opts.traceParent ?? readEnvVar("TRACEPARENT");
    const traceId = newTraceId();
    if (traceParent !== undefined && traceParent.length > 0 && sync.format !== "json")
      writeStderrLine(JSON.stringify({ traceparent: traceParent, trace_id: traceId, command: command.name }));
    const result = await app.invoke(
      { command: command.name, args, sync, traceId, authHeader: opts.authHeader, headers: opts.headers },
      (event) => writeProgressHeartbeat(event, { progressFd, traceParent }),
    );
    printTransportResult(result, sync.format, sync.fields, transportPrintOpts(opts, args));
    return result.exitCode;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceId());
    printTransportResult(mapped, wantsJsonFormat(argv) ? "json" : undefined);
    return mapped.exitCode;
  }
}
