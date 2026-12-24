import type { CaughtFailure, VerbResult } from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload } from "@dyffr/contracts";

export type ClientFrameResult = VerbResult<FramePayload> | VerbResult;

export type ClientCaughtFailure = CaughtFailure<DyffrErrorDetails>;
