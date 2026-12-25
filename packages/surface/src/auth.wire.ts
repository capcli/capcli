import { authenticatePermit, inspectPermitRow } from "@capcli/engine";
import { type AuthenticatedPermit, DiagCode, type PermitSummary, createCapcliError } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { SurfaceStore } from "./store.wire.js";
import type { SharedCommandOptions, SurfaceContext } from "./surface.types.js";

export function resolveRequestPermit(store: SurfaceStore, ctx: SurfaceContext, opts: SharedCommandOptions): AuthenticatedPermit {
  if (ctx.preAuth !== undefined) return ctx.preAuth;
  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, hostUid: ctx.hostUid }, nowMs());
}

export function authorizePermitInspect(store: SurfaceStore, auth: AuthenticatedPermit, permitId: string): PermitSummary {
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
