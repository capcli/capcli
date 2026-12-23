import { matchPermitRightCore, narrowScopeKey, readActiveRegistryJson } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import { suggestionSuffix } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  type CliCommandSpec,
  DATA_SUBCOMMANDS,
  DiagCode,
  type EngineStoreHandle,
  PERMIT_SUBCOMMANDS,
  type SourceArchive,
  createCapcliError,
  ownPropValue,
  pickOneOf,
} from "@capcli/protocol";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { runEmitVerb } from "./actions.wire.js";
import { runDataVerb } from "./data.wire.js";
import { runCapsSyncCycle, runQueryCycle } from "./dyffr-sync.wire.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { runInspectTargetProjection } from "./inspect-dispatch.wire.js";
import { runPermitVerb } from "./permit.wire.js";
import { runStatusVerb } from "./status-verb.wire.js";
import { runApplyVerb } from "./surface-apply.wire.js";
import { runVerifyVerb } from "./surface-verify.wire.js";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions } from "./surface.types.js";

type ControlRouteVerb = "status" | "emit" | "verify" | "apply" | "permit" | "data";

function localVerbRoutes(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  positional: readonly string[],
  remoteArchive?: SourceArchive,
): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
  const target = positional[0] ?? "";
  const arg2 = positional[1] ?? "";
  const emitPayload = positional[1] ?? "";
  return {
    status: () => runStatusVerb(store, ctx, opts),
    emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
    verify: () =>
      runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }, remoteArchive),
    apply: () => runApplyVerb(store, ctx, opts, target),
    permit: () => {
      const sub = pickOneOf(PERMIT_SUBCOMMANDS, target);
      if (sub === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `unknown permit subcommand ${JSON.stringify(target)}${suggestionSuffix(target, PERMIT_SUBCOMMANDS)}; valid subcommands: ${PERMIT_SUBCOMMANDS.join(", ")}`,
        });
      return runPermitVerb(store, ctx, sub, arg2, opts);
    },
    data: () => {
      const sub = pickOneOf(DATA_SUBCOMMANDS, target);
      if (sub === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `unknown data subcommand ${JSON.stringify(target)}${suggestionSuffix(target, DATA_SUBCOMMANDS)}; valid subcommands: ${DATA_SUBCOMMANDS.join(", ")}`,
        });
      return runDataVerb(store, ctx, sub, arg2, opts);
    },
  };
}

export function dispatchControlVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> | VerbResult {
  const routeVerb = parsed.verb;
  if (
    routeVerb === "init" ||
    routeVerb === "up" ||
    routeVerb === "down" ||
    routeVerb === "mcp" ||
    routeVerb === "query" ||
    routeVerb === "inspect"
  ) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${routeVerb} is not a control verb` });
  }
  const maxByVerb: Readonly<Record<string, number>> = { status: 0, permit: 2, data: 2, emit: 2 };
  const maxPositional = maxByVerb[routeVerb] ?? 1;
  if (parsed.positional.length > maxPositional)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unexpected positional argument ${JSON.stringify(parsed.positional[maxPositional])} for ${routeVerb}`,
      culprit: "caller",
    });
  return localVerbRoutes(store, ctx, parsed.options, parsed.positional, remoteArchive)[routeVerb]();
}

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
