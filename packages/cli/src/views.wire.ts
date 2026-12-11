import { type AuthenticatedPermit, type EngineStoreHandle, authenticatePermit, executeViewQuery } from "@capcli/engine";
import type { CliEnvelope } from "@capcli/protocol";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { okEnvelope } from "./envelope.core";
import type { CapcliVerb, VerbCommandOptions } from "./surface.types";

export function runStatusVerb(store: EngineStoreHandle, permitToken: string | undefined, opts: VerbCommandOptions): CliEnvelope {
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
  return okEnvelope("status", false, view, opts);
}

export function runViewVerb(store: EngineStoreHandle, verb: CapcliVerb, target: string, opts: VerbCommandOptions): CliEnvelope {
  const sql = isDefaultViewIdCore(target) ? getDefaultViewsSqlCore()[target] : "";
  const res = executeViewQuery(
    store,
    { id: target, sql, keyCol: "id", optionalParams: [], fenceCols: [] },
    { scopeKey: opts.scopeKey ?? "*", params: {} },
  );
  return okEnvelope(verb, false, { items: res.items, read_epoch: res.read_epoch }, opts);
}
