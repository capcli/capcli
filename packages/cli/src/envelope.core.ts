import { type CliEnvelope, type ExitCode, type JcsObject, type OutputFormat, UnimplementedError } from "@capcli/protocol";

export function assertEnvelopeStableCore(_envelope: CliEnvelope, _format: OutputFormat): void {
  throw new UnimplementedError("envelope.assertStable");
}

export function mapDyffrOutcomeExitCore(_dyffrExit: number): ExitCode {
  throw new UnimplementedError("envelope.mapExit");
}

export function formatHumanTableCore(_rows: readonly JcsObject[], _columns?: readonly string[]): string {
  throw new UnimplementedError("envelope.formatHumanTable");
}

export function assertMcpTransportReadyCore(_appName: string, _transport: "stdio" | "http"): void {
  throw new UnimplementedError("mcp.assertReady");
}
