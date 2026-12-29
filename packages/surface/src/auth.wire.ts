import type { EngineStore } from "@capcli/engine";
import { authenticatePermit, inspectPermitRow, narrowScopeKey } from "@capcli/engine";
import type { SharedCommandOptions } from "@capcli/protocol";
import { type AuthenticatedPermit, DiagCode, type PermitSummary, createCapcliError } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";

import type { SurfaceContext } from "./surface.types.js";

export function resolveRequestPermit(store: EngineStore, ctx: SurfaceContext, opts: SharedCommandOptions): AuthenticatedPermit {
  if (ctx.preAuth !== undefined) return ctx.preAuth;
  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, hostUid: ctx.hostUid }, nowMs());
}

export function resolveScopedPermit(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: SharedCommandOptions,
): { readonly auth: AuthenticatedPermit; readonly scopeKey: string } {
  const auth = resolveRequestPermit(store, ctx, opts);
  return { auth, scopeKey: narrowScopeKey(auth.scope_key, opts.scopeKey) };
}

export function authorizePermitInspect(store: EngineStore, auth: AuthenticatedPermit, permitId: string): PermitSummary {
  if (permitId !== auth.id && auth.principal !== "human") {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `permit ${permitId} inspection requires human principal` });
  }
  const found = inspectPermitRow(store, permitId);
  if (found === null) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `permit ${permitId} not found` });
  if (permitId !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `permit ${permitId} outside scope` });
  }
  return found;
}
