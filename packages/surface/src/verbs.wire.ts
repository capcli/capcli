import type { VerbResult } from "@capcli/protocol";
import { suggestionSuffix } from "@capcli/protocol";
import {
  DATA_SUBCOMMANDS,
  DiagCode,
  type EngineStoreHandle,
  PERMIT_SUBCOMMANDS,
  type SourceArchive,
  createCapcliError,
  pickOneOf,
} from "@capcli/protocol";
import { runEmitVerb } from "./actions.wire.js";
import { runDataVerb } from "./data.wire.js";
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
