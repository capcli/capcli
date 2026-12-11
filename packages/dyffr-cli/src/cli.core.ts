import { UnimplementedError } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import type { DyffrStderrError, DyffrTransportApp, ParsedCliInvocation, ServeCliOptions } from "./cli.types";

export function parseCliArgsCore(_app: DyffrTransportApp, _argv: ServeCliOptions["argv"], _isTty: boolean): ParsedCliInvocation {
  throw new UnimplementedError("dyffrCli.parseCliArgs");
}

export function renderHumanTableCore(_rows: readonly JcsObject[], _columns?: readonly string[]): string {
  throw new UnimplementedError("dyffrCli.renderHumanTable");
}

export function formatPrimaryFrameCore(_text: string): string {
  throw new UnimplementedError("dyffrCli.formatPrimaryFrame");
}

export function formatStderrErrorCore(_error: DyffrStderrError): string {
  throw new UnimplementedError("dyffrCli.formatStderrError");
}
