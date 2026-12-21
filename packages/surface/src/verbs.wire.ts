import {
  DATA_SUBCOMMANDS,
  type EngineStoreHandle,
  PERMIT_SUBCOMMANDS,
  type SourceArchive,
  createCapcliError,
  pickOneOf,
} from "@capcli/protocol";
import { runEmitVerb } from "./actions.wire";
import { runDataVerb } from "./data.wire";
import { runPermitVerb } from "./permit.wire";
import { runApplyVerb } from "./surface-apply.wire";
import { runVerifyVerb } from "./surface-verify.wire";
import type { ParsedCommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { runStatusVerb } from "./views.wire";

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
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown permit subcommand ${target}`);
      return runPermitVerb(store, ctx, sub, arg2, opts);
    },
    data: () => {
      const sub = pickOneOf(DATA_SUBCOMMANDS, target);
      if (sub === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown data subcommand ${target}`);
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
    throw createCapcliError("E_CONTRACT_VIOLATION", `${routeVerb} is not a control verb`);
  }
  return localVerbRoutes(store, ctx, parsed.options, parsed.positional, remoteArchive)[routeVerb]();
}
