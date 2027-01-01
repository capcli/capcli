import {
  type EngineExecDeps,
  type EngineStore,
  type MirrorBinding,
  type ServerSupervisor,
  type SqlViewQueryInput,
  readInstanceConfig,
  withReadonlyViewDb,
} from "@capcli/engine";
import { executeSqlViewQueryInput } from "@capcli/sql-view-server";
import { createSurfaceBusClient, sqlViewQueryViaBus } from "./bus-client.wire.js";

export function engineOptionsFor(
  store: EngineStore,
  stateDir: string,
  supervisor?: ServerSupervisor,
  mirror?: MirrorBinding,
): EngineExecDeps {
  const profile = supervisor?.profile ?? readInstanceConfig(store).profile;
  const vaultScan = async (text: string) => {
    if (supervisor !== undefined) return supervisor.vaultScan(text);
    return createSurfaceBusClient(stateDir).vaultScan({ text });
  };
  const sqlViewQuery = async (input: SqlViewQueryInput) => {
    if (profile === "isolated") {
      if (supervisor !== undefined) return supervisor.sqlViewQuery(input);
      return sqlViewQueryViaBus(stateDir, input);
    }
    return withReadonlyViewDb(store, (db) => executeSqlViewQueryInput(db, input));
  };
  if (profile === "isolated") return { mode: "isolated", mirror: mirror ?? null, vaultScan, sqlViewQuery, requireVaultScan: false };
  return { mode: "embedded", mirror: mirror ?? null, vaultScan, sqlViewQuery, requireVaultScan: false };
}
