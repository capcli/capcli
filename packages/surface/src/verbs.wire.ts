import {
  DATA_SUBCOMMANDS,
  DiagCode,
  PERMIT_SUBCOMMANDS,
  type SourceArchive,
  createCapcliError,
  pickOneOf,
  suggestionSuffix,
} from "@capcli/protocol";
import { runDataVerb } from "./data.wire.js";
import { runEmitVerb } from "./emit.wire.js";
import { runPermitVerb } from "./permit.wire.js";
import { runStatusVerb } from "./status-verb.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import { runApplyVerb } from "./surface-apply.wire.js";
import { runVerifyVerb } from "./surface-verify.wire.js";
import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types.js";

function assertPositionalLimit(parsed: ParsedCommand): void {
  const maxByVerb: Readonly<Record<string, number>> = { status: 0, permit: 2, data: 2, emit: 2 };
  const maxPositional = maxByVerb[parsed.verb] ?? 1;
  if (parsed.positional.length > maxPositional)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unexpected positional argument ${JSON.stringify(parsed.positional[maxPositional])} for ${parsed.verb}`,
      culprit: "caller",
    });
}

function dispatchPermitVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  parsed: Extract<ParsedCommand, { verb: "permit" }>,
  target: string,
  arg2: string,
): Promise<VerbResult> | VerbResult {
  const sub = pickOneOf(PERMIT_SUBCOMMANDS, target);
  if (sub === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown permit subcommand ${JSON.stringify(target)}${suggestionSuffix(target, PERMIT_SUBCOMMANDS)}; valid subcommands: ${PERMIT_SUBCOMMANDS.join(", ")}`,
    });
  return runPermitVerb(store, ctx, sub, arg2, parsed.options);
}

function dispatchDataVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  parsed: Extract<ParsedCommand, { verb: "data" }>,
  target: string,
  arg2: string,
): Promise<VerbResult> | VerbResult {
  const sub = pickOneOf(DATA_SUBCOMMANDS, target);
  if (sub === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown data subcommand ${JSON.stringify(target)}${suggestionSuffix(target, DATA_SUBCOMMANDS)}; valid subcommands: ${DATA_SUBCOMMANDS.join(", ")}`,
    });
  return runDataVerb(store, ctx, sub, arg2, parsed.options);
}

export function dispatchControlVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  parsed: ParsedCommand,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> | VerbResult {
  assertPositionalLimit(parsed);
  const target = parsed.positional[0] ?? "";
  const arg2 = parsed.positional[1] ?? "";
  switch (parsed.verb) {
    case "status":
      return runStatusVerb(store, ctx, parsed.options);
    case "emit":
      return runEmitVerb(store, target, arg2, ctx, parsed.options);
    case "verify":
      return runVerifyVerb(
        store,
        ctx,
        { ...parsed.options, sliceCell: parsed.options.sliceCell ?? (target.length > 0 ? target : undefined) },
        remoteArchive,
      );
    case "apply":
      return runApplyVerb(store, ctx, parsed.options, target);
    case "permit":
      return dispatchPermitVerb(store, ctx, parsed, target, arg2);
    case "data":
      return dispatchDataVerb(store, ctx, parsed, target, arg2);
    default:
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} is not a control verb` });
  }
}
