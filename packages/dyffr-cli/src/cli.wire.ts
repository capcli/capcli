import { type JcsObject, UnimplementedError } from "@capcli/protocol";
import { formatPrimaryFrameCore, formatStderrErrorCore, parseCliArgsCore, renderHumanTableCore } from "./cli.core";
import type { DyffrRejectedFlag, DyffrStderrError, DyffrTransportApp, ParsedCliInvocation, ServeCliOptions } from "./cli.types";

export const DYFFR_REJECTED_FLAGS: readonly DyffrRejectedFlag[] = ["--op-id", "--until", "--timeout", "--allow-racy-cas"];

export function serveCli(app: DyffrTransportApp, options: ServeCliOptions): Promise<number> {
  parseCliArgsCore(app, options.argv, false);
  return Promise.reject(new UnimplementedError("dyffrCli.serveCli"));
}

export function parseCliArgs(app: DyffrTransportApp, argv: readonly string[], isTty: boolean): ParsedCliInvocation {
  return parseCliArgsCore(app, argv, isTty);
}

export function renderHumanTable(rows: readonly JcsObject[], columns?: readonly string[]): string {
  return renderHumanTableCore(rows, columns);
}

export function writePrimaryFrame(text: string): void {
  formatPrimaryFrameCore(text);
}

export function writeStderrError(error: DyffrStderrError): void {
  formatStderrErrorCore(error);
}
