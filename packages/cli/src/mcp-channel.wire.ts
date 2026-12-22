import { registerShutdownHook } from "@capcli/client";
import { serveMcpAdapter, serveMcpHttpAdapter } from "@capcli/client";
import { openEngineStore } from "@capcli/engine";
import { EXIT_CODES, type ExitCode } from "@capcli/protocol";
import {
  type SurfaceContext,
  type VerbResult,
  buildSyncDbConfig,
  buildTransportDeps,
  createCapcliTransportApp,
  openSyncCacheDb,
} from "@capcli/surface";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
import { parseMcpHttpAddrCore } from "./flags.core.js";
import { formatSurfaceResultCore } from "./format.core.js";
import { createRemoteTransportApp } from "./rpc-client.wire.js";
import { stringWidthAdapter } from "./stdio.adapter.js";

const renderCliText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);

export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpAdapter(app, options);
}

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
        createCapcliTransportApp(buildTransportDeps(store, syncDbHandle, { ...ctx, permitToken }, headers, isTty, false, renderCliText)),
      );
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
}

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string, permitToken: string | undefined): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, { ...parseMcpHttpAddrCore(mcpAddr), permitToken });
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = registerShutdownHook(async () => {
    try {
      await handle.stop();
    } finally {
      resolveStopped();
    }
  });
  try {
    await stopped;
  } finally {
    detach();
  }
}

export async function runMcpVerb(
  ctx: SurfaceContext,
  endpoint: string | undefined,
  permitToken: string | undefined,
  mcpAddr?: string,
): Promise<ExitCode> {
  if (mcpAddr !== undefined) parseMcpHttpAddrCore(mcpAddr);
  const serve = (app: TransportApp): Promise<McpHttpServerHandle | undefined> =>
    mcpAddr !== undefined
      ? serveMcpHttpUntilStopped(app, mcpAddr, permitToken).then(() => undefined)
      : runCapcliMcpServer(app, { transport: "stdio" });
  if (endpoint !== undefined) await serve(createRemoteTransportApp(endpoint, permitToken, ctx.workspaceDir));
  else
    await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (local) => {
      await serve(local);
    });
  return EXIT_CODES.OK;
}
