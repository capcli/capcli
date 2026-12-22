import { resolveRpcEndpointCore } from "@capcli/client";

export const resolveRpcEndpoint = (...args: Parameters<typeof resolveRpcEndpointCore>): ReturnType<typeof resolveRpcEndpointCore> =>
  resolveRpcEndpointCore(...args);
