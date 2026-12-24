import { matchPermitRightCore, narrowScopeKey, readActiveRegistryJson } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  type CliCommandSpec,
  DiagCode,
  type SourceArchive,
  createCapcliError,
  ownPropValue,
} from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { runCapsSyncCycle } from "./caps-sync.wire.js";
import { runQueryCycle } from "./dyffr-sync.wire.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { runInspectTargetProjection } from "./inspect-dispatch.wire.js";
import type { ParsedCommand, SurfaceContext } from "./surface.types.js";
import { dispatchControlVerb } from "./verbs.wire.js";

interface VerbRouteEnv {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly ctx: SurfaceContext;
  readonly parsed: ParsedCommand;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly remoteArchive?: SourceArchive | undefined;
}

function assertRootOnlyViewScope(deps: CapcliTransportDeps, viewId: string, auth: AuthenticatedPermit): void {
  const entry = auth.scope_key === "*" ? undefined : readActiveRegistryJson(deps.store)?.views[viewId];
  const rootOnly = viewId === "pending_applies" || ownPropValue(entry ?? {}, "root_only") === true;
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
  const dispatched = runInspectTargetProjection(deps.store, auth, targetArg, parsed.options, input.sync);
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
  if (verb === "status" && (parsed.options.caps || parsed.options.attention)) {
    const scope = narrowScopeKey(auth.scope_key, parsed.options.scopeKey);
    return runCapsSyncCycle({ deps, input, auth, scopeKey: scope, opts: parsed.options, effectiveTty });
  }
  return dispatchControlVerb(deps.store, ctx, parsed, remoteArchive);
}
