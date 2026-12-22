import { assertTokenCage, buildTransportCommands, isAgentHarnessEnv, resolveEffectiveTty, resolveSessionId } from "@capcli/client";
import {
  type CapcliVerb,
  type CliCommandSpec,
  DAY_MS,
  FROZEN_LIMITS,
  createCapcliError,
  findCliFlagSpec,
  parseRootConfigCore,
  resolveCommandSpec,
  stripBearerPrefix,
  validateCliFlagValue,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject } from "@dyffr/contracts";
import { assertAfterCursorCore, assertBudgetCore, assertLimitCore, assertSyncTokenCore } from "./args.core.js";
import type { CommandRunOutcome } from "./dyffr.types.js";
import type { InspectTargetResolution } from "./projection.types.js";
import type { ParsedCommand, VerbCommandOptions, VerbResult } from "./surface.types.js";

export const buildTransportCommandsCore = (...args: Parameters<typeof buildTransportCommands>): ReturnType<typeof buildTransportCommands> =>
  buildTransportCommands(...args);
export const isAgentHarnessEnvCore = (...args: Parameters<typeof isAgentHarnessEnv>): ReturnType<typeof isAgentHarnessEnv> =>
  isAgentHarnessEnv(...args);
export const resolveEffectiveTtyCore = (...args: Parameters<typeof resolveEffectiveTty>): ReturnType<typeof resolveEffectiveTty> =>
  resolveEffectiveTty(...args);
export const resolveSessionIdCore = (...args: Parameters<typeof resolveSessionId>): ReturnType<typeof resolveSessionId> =>
  resolveSessionId(...args);
export const assertTokenCageCore = (...args: Parameters<typeof assertTokenCage>): ReturnType<typeof assertTokenCage> =>
  assertTokenCage(...args);

const DURATION_UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS };

export function parseWithinDurationMsCore(raw: string): number {
  const spec = findCliFlagSpec("inspect", "--within");
  if (spec !== undefined) validateCliFlagValue(spec, raw, "inspect");
  const match = /^([1-9]\d*)(ms|s|m|h|d)$/.exec(raw);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
  const value = Number(match[1]) * (DURATION_UNIT_MS[match[2] ?? ""] ?? 0);
  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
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
    assertSyncTokenCore("--if-state", sync.ifState);
    if (verb !== "emit") throw createCapcliError("E_CONTRACT_VIOLATION", `--if-state is invalid for ${verb}; valid on: emit`);
  }
  assertSyncValues(sync);
  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
  if (!hasViewSync) return;
  if (verb === "query") return;
  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
  throw createCapcliError(
    "E_CONTRACT_VIOLATION",
    `sync flags are invalid for ${verb}; valid on query, status --caps/--attention, view-backed inspect, inspect --turns`,
  );
}

function assertSyncValues(sync: AxisFlags): void {
  if (sync.since !== undefined) assertSyncTokenCore("--since", sync.since);
  if (sync.have !== undefined) assertSyncTokenCore("--have", sync.have);
  if (sync.repair !== undefined) assertSyncTokenCore("--repair", sync.repair);
  if (sync.after !== undefined) assertAfterCursorCore(sync.after);
  if (sync.budget !== undefined) assertBudgetCore(sync.budget);
  if (sync.fields !== undefined) {
    const spec = findCliFlagSpec("query", "--fields");
    if (spec !== undefined) validateCliFlagValue(spec, [...sync.fields]);
  }
}

export function assertInspectFlagApplicabilityCore(
  kind: InspectTargetResolution["kind"],
  opts: VerbCommandOptions,
  sync?: AxisFlags,
): void {
  if (opts.forPermit !== undefined && kind !== "cell")
    throw createCapcliError("E_CONTRACT_VIOLATION", "--for is only valid on inspect <cell>");
  if (opts.forPermit !== undefined && opts.turns)
    throw createCapcliError("E_CONTRACT_VIOLATION", "--for is invalid with --turns; --for applies to inspect <cell>");
  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `--turns is invalid for inspect ${kind} target`);
  }
  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "--within, --outcome, and --limit require --turns");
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
    throw createCapcliError("E_CONTRACT_VIOLATION", "CAPCLI_MIRROR is empty; set s3://<bucket>[/<prefix>], none, or unset it", "caller");
  const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
  const fromRoot = parseRootConfigCore(rootConfigJson)?.mirror;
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
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported transport command ${command}`);
  }
  return cmdSpec;
}

export const okTransportOutcomeCore = (result: VerbResult, parsed: ParsedCommand, effectiveTty: boolean): CommandRunOutcome => ({
  kind: "ok",
  result,
  opts: parsed.options,
  effectiveTty,
});
