import {
  type CapcliVerb,
  type CliCommandSpec,
  DiagCode,
  type EntityVisibility,
  FROZEN_LIMITS,
  type InspectCommandOptions,
  type ModuleManifestEntry,
  type ParsedCommand,
  type RegistryJson,
  type VerbResult,
  cmpLex,
  createCapcliError,
  isModuleIdQualifiedCore,
  parseRootConfig,
  resolveCommandSpec,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject } from "@dyffr/contracts";
import { assertLimitCore } from "./args.core.js";
import type { InspectTargetResolution } from "./projection.types.js";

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
  if (opts.for_permit !== undefined && kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--for is only valid on inspect <cell>" });
  if (opts.for_permit !== undefined && opts.turns)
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

export function assertKnownSlice(known: ReadonlySet<string>, sliceCell: string): void {
  if (sliceCell.length === 0 || known.has(sliceCell)) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
    culprit: "caller",
  });
}

type ModuleEntityKind = "cells" | "views" | "external_views" | "resources";

export function moduleIdsOfRegistryCore(registry: RegistryJson | null): readonly string[] {
  return (registry?.modules ?? []).map((entry) => entry.id).sort(cmpLex);
}

function moduleEntryOfCore(registry: RegistryJson | null, moduleId: string): ModuleManifestEntry | undefined {
  return registry?.modules?.find((entry) => entry.id === moduleId);
}

export function qualifiedModuleOwnerCore(registry: RegistryJson | null, entityId: string): string | undefined {
  if (!isModuleIdQualifiedCore(entityId)) return undefined;
  const owner = entityId.slice(0, entityId.indexOf("__"));
  return moduleEntryOfCore(registry, owner) === undefined ? undefined : owner;
}

export function entityModuleOwnerCore(
  registry: RegistryJson | null,
  entityId: string,
  stampedModule: string | undefined,
): string | undefined {
  if (stampedModule !== undefined && moduleEntryOfCore(registry, stampedModule) !== undefined) return stampedModule;
  return qualifiedModuleOwnerCore(registry, entityId);
}

function isPrivateModuleEntityCore(
  registry: RegistryJson | null,
  kind: ModuleEntityKind,
  entityId: string,
  stampedModule: string | undefined,
  stampedVisibility: EntityVisibility | undefined,
): boolean {
  if (stampedVisibility === "private") return true;
  const owner = entityModuleOwnerCore(registry, entityId, stampedModule);
  if (owner === undefined) return false;
  const entry = moduleEntryOfCore(registry, owner);
  if (entry === undefined) return false;
  return !entry.exports[kind].includes(entityId);
}

export function isPrivateCellCore(registry: RegistryJson | null, cellId: string): boolean {
  const cell = registry?.cells[cellId];
  if (cell === undefined) return false;
  return isPrivateModuleEntityCore(registry, "cells", cellId, cell.module, cell.visibility);
}

export function isPrivateViewCore(registry: RegistryJson | null, viewId: string): boolean {
  const view = registry?.views[viewId];
  if (view !== undefined) return isPrivateModuleEntityCore(registry, "views", viewId, view.module, view.visibility);
  const external = registry?.external_views?.[viewId];
  if (external !== undefined) return isPrivateModuleEntityCore(registry, "external_views", viewId, external.module, external.visibility);
  return false;
}

export function isPrivateResourceCore(registry: RegistryJson | null, resourceId: string): boolean {
  if (registry?.resources[resourceId] === undefined) return false;
  return isPrivateModuleEntityCore(registry, "resources", resourceId, undefined, undefined);
}

const privateTargetRemedy = (kind: string, entityId: string): string =>
  `private module ${kind} ${JSON.stringify(entityId)} is not callable from external or cross-module callers; emit/query a public export instead`;

export function assertExternalCellCallableCore(registry: RegistryJson | null, cellId: string): void {
  if (isPrivateCellCore(registry, cellId))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: privateTargetRemedy("cell", cellId), culprit: "caller" });
}

export function assertExternalViewQueryableCore(registry: RegistryJson | null, viewId: string): void {
  if (isPrivateViewCore(registry, viewId))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: privateTargetRemedy("view", viewId), culprit: "caller" });
}

export function assertExternalResourceCallableCore(registry: RegistryJson | null, resourceId: string): void {
  if (isPrivateResourceCore(registry, resourceId))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: privateTargetRemedy("resource", resourceId),
      culprit: "caller",
    });
}

export function assertKnownModuleCore(registry: RegistryJson | null, moduleId: string): void {
  if (moduleEntryOfCore(registry, moduleId) !== undefined) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --module ${JSON.stringify(moduleId)}; known modules: ${moduleIdsOfRegistryCore(registry).join(", ") || "(none)"}`,
    culprit: "caller",
  });
}

export function assertKnownSliceOrModuleCore(knownCells: ReadonlySet<string>, knownModules: ReadonlySet<string>, slice: string): void {
  if (slice.length === 0 || knownCells.has(slice) || knownModules.has(slice)) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --slice ${JSON.stringify(slice)}; known cells: ${[...knownCells].sort(cmpLex).join(", ") || "(none)"}; known modules: ${[...knownModules].sort(cmpLex).join(", ") || "(none)"}`,
    culprit: "caller",
  });
}

const NAMESPACE_WILDCARD_RE = /^(emit|view|io|approve):([a-z][a-z0-9_]*)__(\*.*|\*\..*)$/;

function namespaceWildcardModuleCore(right: string): string | undefined {
  const match = NAMESPACE_WILDCARD_RE.exec(right);
  return match?.[2];
}

export function assertGrantableModuleRightCore(registry: RegistryJson | null, right: string): void {
  const wildcardModule = namespaceWildcardModuleCore(right);
  if (wildcardModule !== undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `module namespace wildcard right ${JSON.stringify(right)} is not grantable; grant explicit public exports only, never ${JSON.stringify(`${right.split(":")[0]}:${wildcardModule}__*`)}`,
      culprit: "caller",
    });
  if (registry === null) return;
  const tokens = right.split(/[:.]/).filter((token) => token.length > 0 && token !== "*");
  const privateToken = tokens.some(
    (token) => isPrivateCellCore(registry, token) || isPrivateViewCore(registry, token) || isPrivateResourceCore(registry, token),
  );
  const externalHit = Object.keys(registry.external_views ?? {}).some(
    (externalId) => right === `view:${externalId}` && isPrivateViewCore(registry, externalId),
  );
  if (privateToken || externalHit)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `private module target in right ${JSON.stringify(right)} is not grantable; grant explicit public exports only`,
      culprit: "caller",
    });
}

export function assertStatusModuleSliceCore(
  registry: RegistryJson | null,
  opts: { readonly module?: string | undefined; readonly slice?: string | undefined },
): void {
  if (opts.module !== undefined) assertKnownModuleCore(registry, opts.module);
  if (opts.slice !== undefined)
    assertKnownSliceOrModuleCore(new Set(Object.keys(registry?.cells ?? {})), new Set(moduleIdsOfRegistryCore(registry)), opts.slice);
}
