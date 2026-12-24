import type { VerbResult } from "@capcli/protocol";
import {
  type CapcliVerb,
  type CliCommandSpec,
  DAY_MS,
  DiagCode,
  FROZEN_LIMITS,
  createCapcliError,
  parseRootConfig,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject } from "@dyffr/contracts";
import { assertLimitCore } from "./args.core.js";
import type { CommandRunOutcome } from "./dyffr.types.js";
import type { InspectTargetResolution } from "./projection.types.js";
import type { ParsedCommand, VerbCommandOptions } from "./surface.types.js";

const DURATION_UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS };

export function parseWithinDurationMsCore(raw: string): number {
  const match = /^([1-9]\d*)(ms|s|m|h|d)$/.exec(raw);
  if (match === null)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)` });
  const value = Number(match[1]) * (DURATION_UNIT_MS[match[2] ?? ""] ?? 0);
  if (!Number.isFinite(value) || value <= 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid --within duration ${raw}` });
  return value;
}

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
  opts: VerbCommandOptions,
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
  remoteMode: boolean | undefined,
  authHeader: string | undefined,
  optionsPermit: string | undefined,
  depsPermitToken: string | undefined,
): string | undefined {
  return stripBearerPrefix(authHeader) ?? optionsPermit ?? (remoteMode === true ? undefined : depsPermitToken);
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
