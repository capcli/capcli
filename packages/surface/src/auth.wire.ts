import { authenticatePermit, inspectPermit } from "@capcli/engine";
import type { AuthenticatedPermit, EngineStoreHandle, PermitSummary } from "@capcli/protocol";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";

export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
  if (ctx.preAuth !== undefined) return ctx.preAuth;
  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, hostUid: ctx.hostUid });
}

export function authorizePermitInspect(store: EngineStoreHandle, auth: AuthenticatedPermit, permitId: string): PermitSummary {
  if (permitId !== auth.id && auth.principal !== "human") {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `permit ${permitId} inspection requires human principal` });
  }
  const found = inspectPermit(store, permitId);
  if (found === null) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `permit ${permitId} not found` });
  if (permitId !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `permit ${permitId} outside scope` });
  }
  return found;
}
