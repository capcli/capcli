import { type ExitCode, UnimplementedError } from "@capcli/protocol";
import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";

export function stringWidthAdapter(text: string): number {
  return Bun.stringWidth(text);
}

export function writeStdoutFrameAdapter(text: string): void {
  writePrimaryFrame(text);
}

export function writeStderrPayloadAdapter(payload: TransportErrorPayload): void {
  writeStderrError(payload);
}

export function serveDyffrCliAdapter(app: TransportApp, opts: ServeCliOptions): Promise<ExitCode> {
  return serveCli(app, opts);
}

export function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcp(app, options);
}

export function serveMcpHttpAdapter(_app: TransportApp, _addr: string): Promise<McpHttpServerHandle | undefined> {
  throw new UnimplementedError("mcp.httpTransport");
}

export function registerCliEntrypointAdapter(
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
): void {
  if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}
