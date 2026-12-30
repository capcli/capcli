import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type ExitCode,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  type TransportInvocationResult,
  axisFlagFieldsCore,
  contractError,
  specAppliesToVerb,
} from "@capcli/protocol";
import { newTraceId, readEnvVar } from "@capcli/runtime";
import type { AxisFlags } from "@dyffr/contracts";
import { validateAxisRequest } from "@dyffr/contracts";
import type { ShellInvocation } from "./cli-parse.core.js";
import type { TransportApp } from "./client.types.js";
import { renderEntitiesTable } from "./format-line.core.js";
import type { TransportAuthOptions } from "./mcp.types.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { resolveProgressFd, writePrimaryFrame, writeProgressHeartbeat, writeStderrError, writeStderrLine } from "./stdio.wire.js";

interface ServeTransportCliOptions extends TransportAuthOptions {
  readonly isTty: boolean;
  readonly traceParent?: string | undefined;
}

const SYNC_WIRE_KEYS: readonly string[] = ["format", "since", "have", "repair", "fields", "budget", "after"];

function transportArgsOf(shell: ShellInvocation): JcsObject {
  const excluded = new Set<string>([...SYNC_WIRE_KEYS, "permit"]);
  for (const spec of CLI_FLAG_SPECS) {
    if ((spec.header_key !== undefined || spec.cli_only === true) && specAppliesToVerb(spec, shell.verb)) excluded.add(spec.wire_key);
  }
  const args: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(shell.wireArgs)) {
    if (!excluded.has(key)) args[key] = value;
  }
  return args;
}

function syncOf(shell: ShellInvocation, isTty: boolean): AxisFlags {
  return { format: shell.format ?? (isTty ? "human" : "compact"), ...axisFlagFieldsCore(shell.wireArgs) };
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
  const frame = result.frame;
  let out: string | undefined;
  if (frame !== undefined) {
    if (format === "json") out = frame.json;
    else if (format === "human" && frame.kind === "snapshot" && result.renderEntities !== undefined) {
      const table = renderEntitiesTable(result.renderEntities, fields);
      const boundary = frame.text.split("\n").at(-1);
      out = boundary?.startsWith("... ") ? `${table}\n${boundary}` : table;
    } else out = frame.text;
  }
  if (out !== undefined && out.length > 0) writePrimaryFrame(out);
  if (result.error === undefined) return;
  if (format === "json") {
    if (frame === undefined) writePrimaryFrame(JSON.stringify(result.error));
    return;
  }
  writeStderrError(result.error);
}

export async function serveTransportCli(app: TransportApp, shell: ShellInvocation, opts: ServeTransportCliOptions): Promise<ExitCode> {
  try {
    const cmdSpec = CLI_COMMAND_SPECS.find((cmd) => cmd.verb === shell.verb);
    if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate"))
      throw contractError(`Unknown command "${shell.verb}"`);
    const sync = syncOf(shell, opts.isTty);
    const axisErr = validateAxisRequest(app.capabilities, cmdSpec.kind, sync);
    if (axisErr !== null) throw contractError(axisErr.message);
    const args = transportArgsOf(shell);
    for (const req of cmdSpec.required_wire_keys) {
      if (!Object.hasOwn(args, req)) throw contractError(`Missing required flag "--${req.replaceAll("_", "-")}"`);
    }
    const progressFd = resolveProgressFd() ?? undefined;
    const traceParent = opts.traceParent ?? readEnvVar("TRACEPARENT");
    const traceId = newTraceId();
    if (traceParent !== undefined && traceParent.length > 0 && sync.format !== "json")
      writeStderrLine(JSON.stringify({ traceparent: traceParent, trace_id: traceId, command: shell.verb }));
    const result = await app.invoke(
      { command: shell.verb, args, sync, traceId, authHeader: opts.authHeader, headers: opts.headers },
      (event) => writeProgressHeartbeat(event, { progressFd, traceParent }),
    );
    const outArg = args["out"];
    printTransportResult(result, sync.format, sync.fields, {
      quiet: opts.headers?.[TRANSPORT_HEADERS.QUIET] === "true" || args["quiet"] === true,
      outFile: typeof outArg === "string" && outArg.length > 0 ? outArg : opts.headers?.[TRANSPORT_HEADERS.OUT],
    });
    return result.exitCode;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceId());
    printTransportResult(mapped, shell.format === "json" ? "json" : undefined);
    return mapped.exitCode;
  }
}
