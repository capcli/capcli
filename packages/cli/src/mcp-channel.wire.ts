import { formatSurfaceResult, parseMcpHttpAddr, runMcpServer, runMcpWithApp } from "@capcli/client";
import { createRemoteTransportApp } from "@capcli/client";
import { openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode } from "@capcli/protocol";
import { stringWidth } from "@capcli/runtime";
import {
  type SurfaceContext,
  type VerbResult,
  buildSyncDbConfig,
  buildTransportDeps,
  createCapcliTransportApp,
  openSyncCacheDb,
} from "@capcli/surface";
import type { TransportApp } from "@dyffr/contracts";

const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResult(result, isTty, stringWidth);

export const runCapcliMcpServer: typeof runMcpServer = runMcpServer;

export async function withLocalTransportApp<T>(
  ctx: SurfaceContext,
  permitToken: string | undefined,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
  fn: (app: TransportApp) => Promise<T>,
): Promise<T> {
  const store = openEngineStore(ctx.storePath, { lazy: true, mustExist: true });
  try {
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await fn(
        createCapcliTransportApp(
          buildTransportDeps({
            store,
            syncDbHandle,
            ctx: { ...ctx, permitToken },
            headers,
            isTty,
            remoteMode: false,
            renderText: renderCliText,
          }),
        ),
      );
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
}

export async function runMcpVerb(
  ctx: SurfaceContext,
  endpoint: string | undefined,
  permitToken: string | undefined,
  mcpAddr?: string,
): Promise<ExitCode> {
  if (mcpAddr !== undefined) parseMcpHttpAddr(mcpAddr);
  if (endpoint !== undefined) await runMcpWithApp(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir), mcpAddr, permitToken);
  else
    await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => {
      await runMcpWithApp(local, mcpAddr, permitToken);
    });
  return EXIT_CODES.OK;
}
