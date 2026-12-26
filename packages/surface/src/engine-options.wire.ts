import type { EngineHandleOptions } from "@capcli/engine";
import { executeSqlViewQueryInput } from "@capcli/sql-view-server";
import { createKernelBusClient, readBusToken } from "./bus-client.wire.js";
import { getActiveSupervisor } from "./server-supervisor.wire.js";
import type { SurfaceStore } from "./store.wire.js";

/**
 * Kernel peer seams injected by surface (the embedding process):
 * - vaultScan forwards to io-server `vault.scan` over capability IPC
 *   (active supervisor in the daemon, kernel bus socket otherwise);
 *   plaintext vault literals never leave io-server.
 * - sqlViewQuery executes on the sql-view-server RO session only,
 *   never the kernel RW handle.
 */
export function engineOptionsFor(store: SurfaceStore, stateDir: string): EngineHandleOptions {
  return {
    vaultScan: async (text) => {
      const supervisor = getActiveSupervisor(stateDir);
      if (supervisor !== undefined) return supervisor.vaultScan(text);
      const token = readBusToken(stateDir);
      return createKernelBusClient(stateDir, token).vaultScan({ text });
    },
    sqlViewQuery: async (input) => executeSqlViewQueryInput(store.session.ro, input),
  };
}
