import { CapcliDomainError, type CliEnvelope, type ExitCode, type OutputFormat, type Principal } from "@capcli/protocol";
import { type DyffrOutcomeStatus, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import { createCapcliTransportApp } from "./dyffr.wire";
import { assertEnvelopeStableCore, buildCliEnvelopeCore, mapDyffrOutcomeExitCore } from "./envelope.core";
import { parseVerbCommandCore, rejectBannedFlagsCore, resolveOutputModeCore } from "./flags.core";
import { formatCliFooterCore, formatDiagnosticSpanCore, formatStatusReportCore } from "./format.core";
import type { SurfaceContext } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

const DYFFR_EXITS: Readonly<Record<number, DyffrOutcomeStatus>> = { 0: "ok", 2: "conflict" };

export function emitCliEnvelope(envelope: CliEnvelope, format: OutputFormat, isTty: boolean, principal: Principal = "human"): void {
  const mode = resolveOutputModeCore(format, principal, isTty, process.env);
  assertEnvelopeStableCore(envelope, mode);
  if (mode === "json") {
    writePrimaryFrame(JSON.stringify(envelope));
    return;
  }
  const nextCmd = envelope.affordances[0]?.command ?? "capcli status";
  if (envelope.diagnostic !== undefined) {
    const spanText = formatDiagnosticSpanCore(envelope.diagnostic, (s) => Bun.stringWidth(s));
    const footer = formatCliFooterCore(envelope.exit_code, nextCmd, (s) => Bun.stringWidth(s), envelope.diagnostic);
    writePrimaryFrame(`${spanText}\n${footer}`);
    writeStderrError({ code: envelope.diagnostic.code, retryable: false, trace_id: envelope.diagnostic.domain });
    return;
  }
  const body = formatStatusReportCore(envelope.data, (s) => Bun.stringWidth(s));
  const footer = formatCliFooterCore(envelope.exit_code, nextCmd, (s) => Bun.stringWidth(s));
  writePrimaryFrame(`${body}\n${footer}`);
}

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const parsed = parseVerbCommandCore(argv);
    const fmt: OutputFormat = parsed.options.json ? "json" : ctx.outputFormat;
    if (parsed.verb === "query" || parsed.verb === "inspect" || parsed.verb === "emit") {
      const app = createCapcliTransportApp(ctx.storePath, fmt);
      const dyffrExit = await serveCli(app, { argv });
      return mapDyffrOutcomeExitCore({ status: DYFFR_EXITS[dyffrExit] ?? "error" });
    }
    const envelope = await dispatchVerb(ctx, argv);
    emitCliEnvelope(envelope, fmt, ctx.isTty);
    return envelope.exit_code;
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      emitCliEnvelope(buildCliEnvelopeCore(err.exitCode, false, null, err.diagnostic, []), ctx.outputFormat, ctx.isTty);
      return err.exitCode;
    }
    throw err;
  }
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
