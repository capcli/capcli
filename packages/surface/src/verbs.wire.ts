import { DATA_SUBCOMMANDS, type EngineStoreHandle, PERMIT_SUBCOMMANDS, createCapcliError } from "@capcli/protocol";
import { runEmitVerb } from "./actions.wire";
import { runDataVerb, runPermitVerb } from "./permit-data.wire";
import { runApplyVerb, runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { runStatusVerb } from "./views.wire";

type ControlRouteVerb = "status" | "emit" | "verify" | "apply" | "permit" | "data";

function localVerbRoutes(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  positional: readonly string[],
): Readonly<Record<ControlRouteVerb, () => Promise<VerbResult> | VerbResult>> {
  const target = positional[0] ?? "";
  const arg2 = positional[1] ?? "";
  const emitPayload = positional[1] ?? "";
  return {
    status: () => runStatusVerb(store, ctx, opts),
    emit: () => runEmitVerb(store, target, emitPayload, ctx, opts),
    verify: () => runVerifyVerb(store, ctx, { ...opts, sliceCell: opts.sliceCell ?? (target.length > 0 ? target : undefined) }),
    apply: () => runApplyVerb(store, ctx, opts, target),
    permit: () => {
      const sub = Object.hasOwn(PERMIT_SUBCOMMANDS, target) ? PERMIT_SUBCOMMANDS[target] : undefined;
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
      return runPermitVerb(store, ctx, sub, arg2, opts);
    },
    data: () => {
      const sub = Object.hasOwn(DATA_SUBCOMMANDS, target) ? DATA_SUBCOMMANDS[target] : undefined;
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
      return runDataVerb(store, ctx, sub, arg2, opts);
    },
  };
}

export function dispatchControlVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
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
    throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
  }
  return localVerbRoutes(store, ctx, parsed.options, parsed.positional)[routeVerb]();
}
