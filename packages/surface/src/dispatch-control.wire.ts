import type { EngineStore } from "@capcli/engine";
import type { ParsedCommand, SourceArchive, VerbResult } from "@capcli/protocol";
import { DATA_SUBCOMMANDS, DiagCode, PERMIT_SUBCOMMANDS, createCapcliError, pickOneOf, suggestionSuffix } from "@capcli/protocol";
import { runDataVerb } from "./data.wire.js";
import { runEmitVerb } from "./emit.wire.js";
import { runPermitVerb } from "./permit.wire.js";
import { runStatusVerb } from "./status-verb.wire.js";
import { runApplyVerb } from "./surface-apply.wire.js";
import { runVerifyVerb } from "./surface-verify.wire.js";
import type { SurfaceContext } from "./surface.types.js";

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

function dispatchSubVerb<S extends string>(input: {
  readonly subcommands: readonly S[];
  readonly label: string;
  readonly target: string;
  readonly run: (sub: S) => Promise<VerbResult> | VerbResult;
}): Promise<VerbResult> | VerbResult {
  const sub = pickOneOf(input.subcommands, input.target);
  if (sub === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown ${input.label} subcommand ${JSON.stringify(input.target)}${suggestionSuffix(input.target, input.subcommands)}; valid subcommands: ${input.subcommands.join(", ")}`,
    });
  return input.run(sub);
}

export function dispatchControlVerb(
  store: EngineStore,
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
      return dispatchSubVerb({
        subcommands: PERMIT_SUBCOMMANDS,
        label: "permit",
        target,
        run: (sub) => runPermitVerb(store, ctx, sub, arg2, parsed.options),
      });
    case "data":
      return dispatchSubVerb({
        subcommands: DATA_SUBCOMMANDS,
        label: "data",
        target,
        run: (sub) => runDataVerb(store, ctx, sub, arg2, parsed.options),
      });
    default:
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${parsed.verb} is not a control verb` });
  }
}
