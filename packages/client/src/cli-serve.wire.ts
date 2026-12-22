import type { ExitCode } from "@capcli/protocol";
import { TRANSPORT_HEADERS } from "@capcli/protocol";
import {
  type ServeCliOptions,
  parseCliArgs,
  renderHumanTable,
  resolveProgressFd,
  writePrimaryFrame,
  writeProgressHeartbeat,
  writeStderrError,
} from "@dyffr/cli";
import type { JsonObject, TransportApp, TransportInvocationResult } from "@dyffr/contracts";
import { mapSurfaceFailure } from "./failure.wire.js";
import { createTraceId, readEnvValue } from "./runtime.adapter.js";
import { isStdoutTty, readProcessArgv, writeStderrLine } from "./stdio.adapter.js";

const wantsJsonFormat = (argv: readonly string[]): boolean => {
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  return scanned.reduce((json, token, idx) => {
    if (token === "--format") return scanned[idx + 1] === "json";
    if (token.startsWith("--format=")) return token === "--format=json";
    return json;
  }, false);
};

function selectPrimaryOutput(
  format: string | undefined,
  result: TransportInvocationResult,
  fields: readonly string[] | undefined,
): string | undefined {
  const frame = result.frame;
  if (frame === undefined) return undefined;
  if (format === "json") return frame.json;
  if (format === "human" && frame.kind === "snapshot" && result.renderEntities !== undefined) {
    const table = renderHumanTable(result.renderEntities, fields);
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

function transportPrintOpts(opts: ServeCliOptions, args: JsonObject): { readonly quiet: boolean; readonly outFile: string | undefined } {
  const outArg = args["out"];
  return {
    quiet: opts.headers?.[TRANSPORT_HEADERS.QUIET] === "true" || args["quiet"] === true,
    outFile: typeof outArg === "string" && outArg.length > 0 ? outArg : opts.headers?.[TRANSPORT_HEADERS.OUT],
  };
}

export async function serveDyffrCli(app: TransportApp, opts: ServeCliOptions): Promise<ExitCode> {
  const argv = opts.argv ?? readProcessArgv();
  const isTty = opts.isTty ?? isStdoutTty();
  try {
    const { command, args, sync } = parseCliArgs(app, argv, isTty);
    const progressFd = resolveProgressFd(sync.progressFd) ?? undefined;
    const traceParent = opts.traceParent ?? readEnvValue("TRACEPARENT");
    const traceId = createTraceId();
    if (traceParent !== undefined && traceParent.length > 0 && sync.format !== "json")
      writeStderrLine(JSON.stringify({ traceparent: traceParent, trace_id: traceId, command: command.name }));
    const result = await app.invoke(
      { command: command.name, args, sync, traceId, authHeader: opts.authHeader, headers: opts.headers },
      (event) => writeProgressHeartbeat(event, { progressFd, traceParent }),
    );
    printTransportResult(result, sync.format, sync.fields, transportPrintOpts(opts, args));
    return result.exitCode;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, createTraceId());
    printTransportResult(mapped, wantsJsonFormat(argv) ? "json" : undefined);
    return mapped.exitCode;
  }
}
