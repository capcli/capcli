import type { DiagnosticCode, ExitCode, JcsObject } from "@capcli/protocol";

export type DyffrFramePayload = string;

export type DyffrSyncVerb = "query" | "inspect" | "emit";

export type DyffrSyncFormat = "compact" | "json" | "human";

export type DyffrSyncKind = "baseline" | "view" | "intent" | "divergence";

export type DyffrOutcomeStatus = "ok" | "conflict" | "error";

export type DyffrRejectedFlag = "--op-id" | "--until" | "--timeout" | "--allow-racy-cas";

export const DYFFR_REJECTED_FLAGS: readonly DyffrRejectedFlag[] = ["--op-id", "--until", "--timeout", "--allow-racy-cas"];

export interface DyffrTransportCapabilities {
  readonly baseline: boolean;
  readonly merkle: boolean;
  readonly wal: boolean;
  readonly gate: boolean;
}

export interface DyffrSyncSection {
  readonly token?: string | undefined;
  readonly kind?: DyffrSyncKind | undefined;
  readonly entities?: readonly string[] | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly precond?: JcsObject | undefined;
  readonly boundary?: JcsObject | undefined;
}

export interface DyffrOutcome {
  readonly status: DyffrOutcomeStatus;
  readonly diagnosticCode?: DiagnosticCode | undefined;
}

export interface DyffrSyncAxis {
  readonly viewId?: string | undefined;
  readonly since?: string | undefined;
  readonly have?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly after?: string | undefined;
  readonly budget?: number | undefined;
  readonly repair?: boolean | undefined;
  readonly ifState?: string | undefined;
  readonly format?: DyffrSyncFormat | undefined;
}

export interface DyffrInvocationInput {
  readonly verb: DyffrSyncVerb;
  readonly argv: readonly string[];
  readonly payload?: JcsObject | undefined;
  readonly isTty?: boolean | undefined;
}

export interface DyffrInvocationResult {
  readonly exit: number;
  readonly frame?: DyffrFramePayload | undefined;
  readonly payload?: JcsObject | undefined;
  readonly sync?: DyffrSyncSection | undefined;
  readonly outcome?: DyffrOutcome | undefined;
  readonly stateModified?: boolean | undefined;
  readonly affordances?: readonly string[] | undefined;
}

export interface DyffrTransportApp {
  readonly name: string;
  readonly capabilities: DyffrTransportCapabilities;
  readonly rejectedFlags: readonly DyffrRejectedFlag[];
  readonly invoke: (input: DyffrInvocationInput) => Promise<DyffrInvocationResult>;
  readonly formatJsonEnvelope: (data: JcsObject, sync: DyffrSyncSection) => JcsObject;
  readonly mapOutcomeExit: (outcome: DyffrOutcome) => ExitCode;
}

export interface ParsedCliInvocation {
  readonly verb: DyffrSyncVerb;
  readonly positional: readonly string[];
  readonly sync: DyffrSyncAxis;
  readonly rejected: readonly DyffrRejectedFlag[];
  readonly isTty: boolean;
}

export interface ServeCliOptions {
  readonly argv: readonly string[];
}

export interface DyffrStderrError {
  readonly code: string;
  readonly retryable: boolean;
  readonly trace_id: string;
}
