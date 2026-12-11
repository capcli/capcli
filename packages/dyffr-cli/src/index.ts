export { parseCliArgs, renderHumanTable, serveCli, writePrimaryFrame, writeStderrError } from "./cli.wire";
export { DYFFR_REJECTED_FLAGS } from "./cli.types";
export type {
  DyffrFramePayload,
  DyffrInvocationInput,
  DyffrInvocationResult,
  DyffrOutcome,
  DyffrOutcomeStatus,
  DyffrRejectedFlag,
  DyffrStderrError,
  DyffrSyncAxis,
  DyffrSyncFormat,
  DyffrSyncKind,
  DyffrSyncSection,
  DyffrSyncVerb,
  DyffrTransportApp,
  DyffrTransportCapabilities,
  ParsedCliInvocation,
  ServeCliOptions,
} from "./cli.types";
