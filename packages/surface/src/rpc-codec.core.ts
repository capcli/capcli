import { buildWireTransportEnvelope, decodeTransportResult, encodeTransportResult } from "@capcli/client";

export const decodeTransportResultCore = (...args: Parameters<typeof decodeTransportResult>): ReturnType<typeof decodeTransportResult> =>
  decodeTransportResult(...args);
export const buildWireTransportEnvelopeCore = (
  ...args: Parameters<typeof buildWireTransportEnvelope>
): ReturnType<typeof buildWireTransportEnvelope> => buildWireTransportEnvelope(...args);
export const encodeTransportResultCore = (...args: Parameters<typeof encodeTransportResult>): ReturnType<typeof encodeTransportResult> =>
  encodeTransportResult(...args);
