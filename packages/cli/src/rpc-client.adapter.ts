import { invokeRpcSocket, probeUnixSocket, relativizeWorkspacePath, writeConfinedClientFile } from "@capcli/client";

export const probeUnixSocketAdapter = (...args: Parameters<typeof probeUnixSocket>): ReturnType<typeof probeUnixSocket> =>
  probeUnixSocket(...args);
export const writeConfinedClientFileAdapter = (
  ...args: Parameters<typeof writeConfinedClientFile>
): ReturnType<typeof writeConfinedClientFile> => writeConfinedClientFile(...args);
export const invokeRpcSocketAdapter = (...args: Parameters<typeof invokeRpcSocket>): ReturnType<typeof invokeRpcSocket> =>
  invokeRpcSocket(...args);
export const relativizeWorkspacePathAdapter = (
  ...args: Parameters<typeof relativizeWorkspacePath>
): ReturnType<typeof relativizeWorkspacePath> => relativizeWorkspacePath(...args);
