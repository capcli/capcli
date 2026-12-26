import type { EngineHandleOptions } from "@capcli/engine";
import { executeSqlViewQueryInput } from "@capcli/sql-view-server";
import { createKernelBusClient, readBusToken } from "./bus-client.wire.js";
import { getActiveSupervisor } from "./server-supervisor.wire.js";
import type { SurfaceStore } from "./store.wire.js";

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
