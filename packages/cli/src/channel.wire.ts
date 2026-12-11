import type { CliEnvelope, ExitCode, OutputFormat } from "@capcli/protocol";
import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import { createCapcliTransportApp } from "./dyffr.wire";
import { assertEnvelopeStableCore, mapDyffrOutcomeExitCore } from "./envelope.core";
import { resolveOutputModeCore } from "./flags.core";
import { formatCliFooterCore, formatDiagnosticSpanCore } from "./format.core";
import type { SurfaceContext } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

export function emitCliEnvelope(envelope: CliEnvelope, format: OutputFormat, isTty: boolean): void {
  const mode = resolveOutputModeCore(format, "human", isTty);
  assertEnvelopeStableCore(envelope, mode);
  if (mode === "json") {
    writePrimaryFrame(JSON.stringify(envelope));
    return;
  }
  if (envelope.diagnostic !== undefined) {
    console.error(formatDiagnosticSpanCore(envelope.diagnostic, (s) => Bun.stringWidth(s)));
    writeStderrError({ code: envelope.diagnostic.code, retryable: false, trace_id: envelope.diagnostic.domain });
    return;
  }
  const nextCmd = envelope.affordances[0]?.command ?? "capcli status";
  writePrimaryFrame(formatCliFooterCore(envelope.exit_code, nextCmd, (s) => Bun.stringWidth(s)));
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  if (argv[0] === "query" || argv[0] === "inspect" || argv[0] === "emit") {
    const app = createCapcliTransportApp(ctx.storePath, ctx.outputFormat);
    return mapDyffrOutcomeExitCore(await serveCli(app, { argv }));
  }
  const envelope = await dispatchVerb(ctx, argv);
  emitCliEnvelope(envelope, ctx.outputFormat, ctx.isTty);
  return envelope.exit_code;
}

if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
  const defaultCtx: SurfaceContext = {
    workspaceDir: ".",
    storePath: ".capcli/private/capcli.db",
    outputFormat: "compact",
    isTty: false,
  };
  void runCliMain(process.argv.slice(2), defaultCtx).then((code) => process.exit(code));
}
