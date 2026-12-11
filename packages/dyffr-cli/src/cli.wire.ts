import type { JcsObject } from "@capcli/protocol";
import { parseCliArgsCore, renderHumanTableCore, serveCliCore, writePrimaryFrameCore, writeStderrErrorCore } from "./cli.core";
import type { DyffrStderrError, DyffrTransportApp, ParsedCliInvocation, ServeCliOptions } from "./cli.types";

export function serveCli(app: DyffrTransportApp, options: ServeCliOptions): Promise<number> {
  return serveCliCore(app, options);
}

export function parseCliArgs(app: DyffrTransportApp, argv: readonly string[], isTty: boolean): ParsedCliInvocation {
  return parseCliArgsCore(app, argv, isTty);
}

export function renderHumanTable(rows: readonly JcsObject[], columns?: readonly string[]): string {
  return renderHumanTableCore(rows, columns);
}

export function writePrimaryFrame(text: string): void {
  writePrimaryFrameCore(text);
}

export function writeStderrError(error: DyffrStderrError): void {
  writeStderrErrorCore(error);
}
