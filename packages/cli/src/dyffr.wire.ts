import type { JcsObject, OutputFormat, ViewFenceSpec } from "@capcli/protocol";
import { type ParsedCliInvocation, parseCliArgs, renderHumanTable } from "@dyffr/cli";
import { formatHumanTableCore } from "./envelope.core";
import { lowerIfStateToViewFenceCore } from "./fence-map.core";
import { createTransportAppCore, parseSyncCliArgsCore } from "./flags.core";
import type { DyffrTransportApp } from "./surface.types";

export function createCapcliTransportApp(storePath: string, defaultFormat: OutputFormat): DyffrTransportApp {
  return createTransportAppCore(storePath, defaultFormat);
}

export function parseCapcliSyncInvocation(app: DyffrTransportApp, argv: readonly string[], isTty: boolean): ParsedCliInvocation {
  parseSyncCliArgsCore(argv, isTty);
  return parseCliArgs(app, argv, isTty);
}

export function renderCapcliHumanTable(rows: readonly JcsObject[], columns?: readonly string[]): string {
  formatHumanTableCore(rows, columns);
  return renderHumanTable(rows, columns);
}

export function lowerIfStateFence(
  ifStateToken: string,
  viewId: string,
  scopeKey: string,
  requestedFields?: readonly string[],
): ViewFenceSpec {
  return lowerIfStateToViewFenceCore(ifStateToken, viewId, scopeKey, requestedFields);
}
