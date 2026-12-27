import { type EngineHandleOptions, type ServerSupervisor, readInstanceConfig, readInstanceFileConfig } from "@capcli/engine";
import { executeSqlViewQueryInput } from "@capcli/sql-view-server";
import { createKernelBusClient, readBusToken, sqlViewQueryViaBus } from "./bus-client.wire.js";
import type { SurfaceStore } from "./store.wire.js";

export function engineOptionsFor(store: SurfaceStore, stateDir: string, supervisor?: ServerSupervisor): EngineHandleOptions {
  const profile = supervisor?.profile ?? readInstanceFileConfig(stateDir)?.profile ?? readInstanceConfig(store).profile;
  return {
    vaultScan: async (text) => {
      if (supervisor !== undefined) return supervisor.vaultScan(text);
      const token = readBusToken(stateDir);
      return createKernelBusClient(stateDir, token).vaultScan({ text });
    },
    sqlViewQuery: async (input) => {
      if (profile === "isolated") {
        if (supervisor !== undefined) return supervisor.sqlViewQuery(input);
        return sqlViewQueryViaBus(stateDir, input);
      }
      return executeSqlViewQueryInput(store.session.ro, input);
    },
  };
}
