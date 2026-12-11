import { type JcsObject, type OutputFormat, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
import { DYFFR_REJECTED_FLAGS, type DyffrTransportApp, type ParsedCliInvocation, parseCliArgs, renderHumanTable } from "@dyffr/cli";
import { buildCliEnvelopeCore, mapDyffrOutcomeExitCore } from "./envelope.core";
import { injectFenceColsCore, lowerIfStateToViewFenceCore } from "./fence-map.core";
import { parseSyncCliArgsCore } from "./flags.core";
import { projectHumanTableRowsCore } from "./format.core";

export function createCapcliTransportApp(_storePath: string, _defaultFormat: OutputFormat): DyffrTransportApp {
  return {
    name: "capcli",
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    rejectedFlags: DYFFR_REJECTED_FLAGS,
    invoke: () => Promise.reject(new UnimplementedError("dyffr.invoke")),
    formatJsonEnvelope: (data, sync) => {
      buildCliEnvelopeCore(0, false, { data, sync: sync.token ?? null });
      return { data, sync: sync.token ?? null };
    },
    mapOutcomeExit: (outcome) => mapDyffrOutcomeExitCore(outcome),
  };
}

export function parseCapcliSyncInvocation(app: DyffrTransportApp, argv: readonly string[], isTty: boolean): ParsedCliInvocation {
  parseSyncCliArgsCore(argv, isTty);
  return parseCliArgs(app, argv, isTty);
}

export function renderCapcliHumanTable(rows: readonly JcsObject[], columns?: readonly string[]): string {
  return renderHumanTable(projectHumanTableRowsCore(rows, columns), columns);
}

export function lowerIfStateFence(
  ifStateToken: string,
  viewId: string,
  scopeKey: string,
  requestedFields?: readonly string[],
): ViewFenceSpec {
  const fields = injectFenceColsCore(requestedFields, []);
  return lowerIfStateToViewFenceCore(ifStateToken, viewId, scopeKey, "", "", null, fields);
}
