import { createRemoteTransportAppCore, invokeRpcControlVerbCore } from "@capcli/client";

export const createRemoteTransportApp = (
  ...args: Parameters<typeof createRemoteTransportAppCore>
): ReturnType<typeof createRemoteTransportAppCore> => createRemoteTransportAppCore(...args);
export const invokeRpcControlVerb = (...args: Parameters<typeof invokeRpcControlVerbCore>): ReturnType<typeof invokeRpcControlVerbCore> =>
  invokeRpcControlVerbCore(...args);
