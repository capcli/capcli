import { DiagCode, createCapcliError, utf8Bytes } from "@capcli/protocol";

export const busSocketPath = (stateDir: string): string => `${stateDir}/private/bus.sock`;

export const busTokenPath = (stateDir: string): string => `${stateDir}/private/bus.token`;

export const chanSocketPath = (stateDir: string, serverId: string): string => `${stateDir}/private/servers/${serverId}/chan.sock`;

export const assertSocketPathFitsCore = (path: string, capBytes: number): void => {
  const bytes = utf8Bytes(path).byteLength;
  if (bytes > capBytes)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unix socket path is ${bytes} bytes, over the ${capBytes}-byte cap: ${path}; use a shorter state dir (long macOS /var/folders tmp state dirs exceed the cap; place state under a short path such as /tmp)`,
      culprit: "caller",
    });
};
