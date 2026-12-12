import { serveCliAdapter, writePrimaryFrameAdapter, writeStderrErrorAdapter } from "./cli.adapter";
import type { CliExitCode, ServeCliOptions } from "./cli.types";

export function writePrimaryFrame(text: string): void {
  writePrimaryFrameAdapter(text);
}

export function writeStderrError(payload: Parameters<typeof writeStderrErrorAdapter>[0]): void {
  writeStderrErrorAdapter(payload);
}

export function serveCli(app: Parameters<typeof serveCliAdapter>[0], opts: ServeCliOptions): Promise<CliExitCode> {
  return serveCliAdapter(app, opts);
}
