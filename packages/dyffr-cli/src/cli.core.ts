import { UnimplementedError } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import type { DyffrStderrError, DyffrTransportApp, ParsedCliInvocation, ServeCliOptions } from "./cli.types";

export function serveCliCore(_app: DyffrTransportApp, _options: ServeCliOptions): Promise<number> {
  throw new UnimplementedError("dyffrCli.serveCli");
}

export function parseCliArgsCore(_app: DyffrTransportApp, _argv: readonly string[], _isTty: boolean): ParsedCliInvocation {
  throw new UnimplementedError("dyffrCli.parseCliArgs");
}

export function renderHumanTableCore(_rows: readonly JcsObject[], _columns?: readonly string[]): string {
  throw new UnimplementedError("dyffrCli.renderHumanTable");
}

export function writePrimaryFrameCore(_text: string): void {
  throw new UnimplementedError("dyffrCli.writePrimaryFrame");
}

export function writeStderrErrorCore(_error: DyffrStderrError): void {
  throw new UnimplementedError("dyffrCli.writeStderrError");
}
