import type { CaughtFailure, VerbResult } from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload } from "@dyffr/contracts";

export type ClientVerbResult = VerbResult<FramePayload>;

export type ClientCaughtFailure = CaughtFailure<DyffrErrorDetails>;
