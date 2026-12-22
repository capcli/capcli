import {
  buildDivergenceConflict,
  buildTransportOkResult,
  classifyErrorInstance,
  mapTransportFailure,
  mapViewSigCode,
  mapWaitFailure,
  toRpcErrorLineCore,
} from "@capcli/client";
import type { VerbResult } from "./surface.types.js";

export const mapViewSigCodeCore = (...args: Parameters<typeof mapViewSigCode>): ReturnType<typeof mapViewSigCode> =>
  mapViewSigCode(...args);
export const classifyErrorInstanceCore = (...args: Parameters<typeof classifyErrorInstance>): ReturnType<typeof classifyErrorInstance> =>
  classifyErrorInstance(...args);
export const buildDivergenceConflictCore = (
  ...args: Parameters<typeof buildDivergenceConflict>
): ReturnType<typeof buildDivergenceConflict> => buildDivergenceConflict(...args);
export const mapTransportFailureCore = (...args: Parameters<typeof mapTransportFailure>): ReturnType<typeof mapTransportFailure> =>
  mapTransportFailure(...args);
export const buildTransportOkResultCore = (...args: Parameters<typeof buildTransportOkResult>): ReturnType<typeof buildTransportOkResult> =>
  buildTransportOkResult(...args);
interface WaitFailureProjection {
  readonly failure?: VerbResult["failure"];
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
}
export const mapWaitFailureCore = (...args: Parameters<typeof mapWaitFailure>): WaitFailureProjection => mapWaitFailure(...args);
export const toRpcErrorLine = (...args: Parameters<typeof toRpcErrorLineCore>): ReturnType<typeof toRpcErrorLineCore> =>
  toRpcErrorLineCore(...args);
