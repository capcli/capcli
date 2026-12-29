import { matchPermitRightCore, narrowScopeKey, readActiveRegistry } from "@capcli/engine";
import type { AuthenticatedPermit, CapcliTransportVerb, CliCommandSpec, VerbResult } from "@capcli/protocol";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import { runCapsSyncCycle } from "./caps-sync.wire.js";
import { dispatchControlVerb } from "./dispatch-control.wire.js";
import { runInspectTargetProjection } from "./inspect-dispatch.wire.js";
import { runQueryCycle } from "./query-sync.wire.js";
import type { CapcliTransportDeps, VerbRouteEnv } from "./transport.types.js";

function assertRootOnlyViewScope(deps: CapcliTransportDeps, viewId: string, auth: AuthenticatedPermit): void {
  const entry = auth.scope_key === "*" ? undefined : readActiveRegistry(deps.store)?.views[viewId];
  const rootOnly = viewId === "pending_applies" || entry?.root_only === true;
  if (auth.scope_key !== "*" && rootOnly)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `view ${viewId} is root-only and requires root scope` });
}

async function runQueryInspectVerb(
  env: VerbRouteEnv,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  targetArg: string,
): Promise<VerbResult> {
  const { deps, input, parsed, auth, effectiveTty } = env;
  if (targetArg.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <target>; usage: capcli ${verb} <target>`,
      culprit: "caller",
      nextCommand: `capcli ${verb} <target>`,
    });
  const readScope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
  if (verb === "query") {
    assertRootOnlyViewScope(deps, targetArg, auth);
    if (!matchPermitRightCore(auth.rights, `view:${targetArg}`))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${targetArg}` });
    return runQueryCycle({
      deps,
      input,
      verb,
      viewId: targetArg,
      inspectParams: {},
      principal: auth.principal,
      scopeKey: readScope,
      effectiveTty,
    });
  }
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.verb === "inspect" ? parsed.options : {}, input.sync);
  if (dispatched.kind === "result") return dispatched.result;
  assertRootOnlyViewScope(deps, dispatched.viewId, auth);
  return runQueryCycle({
    deps,
    input,
    verb,
    viewId: dispatched.viewId,
    inspectParams: dispatched.params,
    principal: auth.principal,
    scopeKey: readScope,
    effectiveTty,
    limit: dispatched.limit,
  });
}

export async function dispatchVerbRoute(env: VerbRouteEnv, verb: CliCommandSpec["verb"]): Promise<VerbResult> {
  const { deps, input, ctx, parsed, auth, effectiveTty, remoteArchive } = env;
  if (verb === "query" || verb === "inspect") return runQueryInspectVerb(env, verb, parsed.positional[0] ?? "");
  if (parsed.verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    const scope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
    return runCapsSyncCycle({ deps, input, auth, scopeKey: scope, opts: parsed.options, effectiveTty });
  }
  return dispatchControlVerb(deps.store, ctx, parsed, remoteArchive);
}
