import {
  type CapcliVerb,
  type CliCommandSpec,
  DiagCode,
  FROZEN_LIMITS,
  createCapcliError,
  parseRootConfig,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject } from "@dyffr/contracts";
import { assertLimitCore } from "./args.core.js";
import type { InspectTargetResolution } from "./projection.types.js";
import type { InspectCommandOptions, ParsedCommand, VerbResult } from "./surface.types.js";
import type { CommandRunOutcome } from "./transport.types.js";

export function normalizeTurnsLimitCore(raw: number | undefined): number {
  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
  assertLimitCore(raw);
  return raw;
}

const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = [
  "turn",
  "corr",
  "session",
  "view",
  "resource_meta",
  "view_meta",
];

export function assertSyncFlagsAllowedCore(
  verb: CapcliVerb,
  wireArgs: JsonObject,
  sync: AxisFlags,
  inspectKind?: InspectTargetResolution["kind"],
): void {
  if (sync.ifState !== undefined) {
    if (verb !== "emit")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `--if-state is invalid for ${verb}; valid on: emit` });
  }
  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
  if (!hasViewSync) return;
  if (verb === "query") return;
  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `sync flags are invalid for ${verb}; valid on query, status --caps/--attention, view-backed inspect, inspect --turns`,
  });
}

export function assertInspectFlagApplicabilityCore(
  kind: InspectTargetResolution["kind"],
  opts: InspectCommandOptions,
  sync?: AxisFlags,
): void {
  if (opts.forPermit !== undefined && kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--for is only valid on inspect <cell>" });
  if (opts.forPermit !== undefined && opts.turns)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "--for is invalid with --turns; --for applies to inspect <cell>",
    });
  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `--turns is invalid for inspect ${kind} target` });
  }
  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--within, --outcome, and --limit require --turns" });
  }
  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
}

export function resolveMirrorUriCore(
  explicitMirror: string | undefined,
  envMirror: string | undefined,
  rootConfigJson: string | null,
): string | undefined {
  const fromFlag = explicitMirror !== undefined && explicitMirror.length > 0 ? explicitMirror : undefined;
  if (fromFlag === undefined && envMirror !== undefined && envMirror.length === 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "CAPCLI_MIRROR is empty; set s3://<bucket>[/<prefix>], none, or unset it",
      culprit: "caller",
    });
  const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
  const fromRoot = parseRootConfig(rootConfigJson)?.mirror;
  const chosen = fromFlag ?? fromEnv ?? fromRoot;
  return chosen === "none" ? undefined : chosen;
}

export function resolveTransportAuthTokenCore(
  remote: boolean | undefined,
  authHeader: string | undefined,
  optionsPermit: string | undefined,
  depsPermitToken: string | undefined,
): string | undefined {
  return stripBearerPrefix(authHeader) ?? optionsPermit ?? (remote === true ? undefined : depsPermitToken);
}

export function resolveTransportCommandSpecCore(command: string): CliCommandSpec {
  const cmdSpec = resolveCommandSpec(command);
  if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate")) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsupported transport command ${command}` });
  }
  return cmdSpec;
}

export const okTransportOutcomeCore = (result: VerbResult, parsed: ParsedCommand, effectiveTty: boolean): CommandRunOutcome => ({
  kind: "ok",
  result,
  opts: parsed.options,
  effectiveTty,
});

/** Single slice validator; callers gather their known-cell set inline. */
export function assertKnownSlice(known: ReadonlySet<string>, sliceCell: string): void {
  if (sliceCell.length === 0 || known.has(sliceCell)) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
    culprit: "caller",
  });
}
