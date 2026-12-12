import { type AuthenticatedPermit, type EngineStoreHandle, authenticatePermit, executeViewQuery } from "@capcli/engine";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { assertTokenCageCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { utf8ByteLenAdapter } from "./stdio.adapter";
import type { CapcliVerb, VerbCommandOptions, VerbResult } from "./surface.types";

export function runStatusVerb(store: EngineStoreHandle, permitToken: string | undefined, opts: VerbCommandOptions): VerbResult {
  const auth: AuthenticatedPermit = authenticatePermit(store, { bearerToken: permitToken });
  const view = {
    principal: auth.principal,
    taint: auth.taint,
    scope_key: auth.scope_key,
    turn_budget: auth.turn_budget,
    caps: opts.caps ?? false,
    attention: opts.attention ?? false,
    drift: opts.drift ?? false,
    receipt: opts.receipt ?? false,
    watch: opts.watch ?? false,
  };
  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenAdapter(JSON.stringify(view)));
  return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
}

export function runViewVerb(
  store: EngineStoreHandle,
  verb: CapcliVerb,
  target: string,
  opts: VerbCommandOptions,
  workspaceDir = ".",
): VerbResult {
  const sql = isDefaultViewIdCore(target)
    ? getDefaultViewsSqlCore()[target]
    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${target}.sql`) ?? "");
  const res = executeViewQuery(
    store,
    { id: target, sql, keyCol: "id", optionalParams: [], fenceCols: [] },
    { scopeKey: opts.scopeKey ?? "*", params: {} },
  );
  return {
    verb,
    stateModified: false,
    data: { view: target },
    entities: res.items,
    keyField: "id",
    readEpoch: res.read_epoch,
    nextCommand: "capcli status",
  };
}
