import type { EngineStore } from "@capcli/engine";
import { type EngineHandleOptions, type MirrorBinding, type ServerSupervisor, readInstanceConfig } from "@capcli/engine";
import { executeSqlViewQueryInput } from "@capcli/sql-view-server";
import { createSurfaceBusClient, sqlViewQueryViaBus } from "./bus-client.wire.js";

export function engineOptionsFor(
  store: EngineStore,
  stateDir: string,
  supervisor?: ServerSupervisor,
  mirror?: MirrorBinding,
): EngineHandleOptions {
  const profile = supervisor?.profile ?? readInstanceConfig(store).profile;
  return {
    ...(mirror !== undefined ? { mirror } : {}),
    vaultScan: async (text) => {
      if (supervisor !== undefined) return supervisor.vaultScan(text);
      return createSurfaceBusClient(stateDir).vaultScan({ text });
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
