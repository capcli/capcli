import {
  type ChangeClass,
  DiagCode,
  type Diagnostic,
  type ModuleManifestEntry,
  type RegistryJson,
  type RiskCard,
  canonicalizeJcs,
  cmpLex,
  createDiagnostic,
  hasOwn,
  objectEntries,
} from "@capcli/protocol";
import { analyzeDeltaCore, diffGoldenNamesCore } from "./diff-delta.core.js";

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNamesCore(prevRegistry, nextRegistry).map((name) =>
    createDiagnostic({
      code: DiagCode.E_APPROVAL_REQUIRED,
      remedy: `golden fixture ${name} modified or removed`,
      culprit: "caller",
      nextCommand: "capcli apply",
    }),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    objectEntries(prevRegistry.cells).some(
      ([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || canonicalizeJcs(p) !== canonicalizeJcs(n);
  });
};

type ModuleStampKind = "cells" | "views" | "external_views";

interface ModuleStampCore {
  readonly kind: ModuleStampKind;
  readonly id: string;
  readonly module: string;
  readonly visibility: string | undefined;
}

interface ModuleGroupingCore {
  readonly declared: boolean;
  readonly ids: ReadonlySet<string>;
  readonly entries: ReadonlyMap<string, ModuleManifestEntry>;
  readonly inconsistent: ReadonlySet<string>;
}

const moduleStampsOfRegistry = (registry: RegistryJson): readonly ModuleStampCore[] => {
  const collect = (
    kind: ModuleStampKind,
    entries: Readonly<Record<string, { readonly module?: string | undefined; readonly visibility?: string | undefined }>>,
  ): readonly ModuleStampCore[] =>
    objectEntries(entries).flatMap(([id, entry]) =>
      entry.module === undefined ? [] : [{ kind, id, module: entry.module, visibility: entry.visibility }],
    );
  return [
    ...collect("cells", registry.cells),
    ...collect("views", registry.views),
    ...collect("external_views", registry.external_views ?? {}),
  ];
};

const moduleGroupingOfRegistry = (registry: RegistryJson | null): ModuleGroupingCore => {
  if (registry === null) return { declared: false, ids: new Set(), entries: new Map(), inconsistent: new Set() };
  const stamps = moduleStampsOfRegistry(registry);
  if (registry.modules === undefined)
    return { declared: false, ids: new Set(stamps.map((stamp) => stamp.module)), entries: new Map(), inconsistent: new Set() };
  const entries = new Map(registry.modules.map((entry) => [entry.id, entry]));
  const inconsistent = new Set(
    stamps
      .filter((stamp) => {
        const declared = entries.get(stamp.module);
        return declared === undefined || (stamp.visibility === "public") !== declared.exports[stamp.kind].includes(stamp.id);
      })
      .map((stamp) => stamp.module),
  );
  return { declared: true, ids: new Set([...entries.keys(), ...inconsistent]), entries, inconsistent };
};

const moduleSliceOfRegistry = (registry: RegistryJson | null, moduleId: string): string => {
  if (registry === null) return "null";
  const pick = <T extends { readonly module?: string | undefined }>(record: Readonly<Record<string, T>>) =>
    objectEntries(record).filter(([, entry]) => entry.module === moduleId);
  return canonicalizeJcs({
    cells: pick(registry.cells),
    views: pick(registry.views),
    external_views: pick(registry.external_views ?? {}),
    resources: objectEntries(registry.resources).filter(([id]) => id.startsWith(`${moduleId}__`)),
  });
};

const moduleEntryUnchangedCore = (prev: ModuleGroupingCore, next: ModuleGroupingCore, moduleId: string): boolean => {
  if (!prev.declared && !next.declared) return true;
  const prevEntry = prev.entries.get(moduleId);
  const nextEntry = next.entries.get(moduleId);
  return prevEntry !== undefined && nextEntry !== undefined && canonicalizeJcs(prevEntry) === canonicalizeJcs(nextEntry);
};

export const buildSemanticRiskCardCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  affectedCells: number,
): RiskCard => {
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  const prevGrouping = moduleGroupingOfRegistry(prevRegistry);
  const nextGrouping = moduleGroupingOfRegistry(nextRegistry);
  const moduleIds = [...new Set([...prevGrouping.ids, ...nextGrouping.ids])].sort(cmpLex);
  const unchanged = moduleIds.filter(
    (id) =>
      prevGrouping.ids.has(id) &&
      nextGrouping.ids.has(id) &&
      !prevGrouping.inconsistent.has(id) &&
      !nextGrouping.inconsistent.has(id) &&
      moduleEntryUnchangedCore(prevGrouping, nextGrouping, id) &&
      moduleSliceOfRegistry(prevRegistry, id) === moduleSliceOfRegistry(nextRegistry, id),
  );
  const changed = moduleIds.filter((id) => !unchanged.includes(id));
  return {
    authority_delta: delta.authority,
    egress_delta: delta.egress,
    golden_changed: [...diffGoldenNamesCore(prevRegistry, nextRegistry)],
    affected_cells: affectedCells,
    ...(moduleIds.length > 0 ? { unchanged_modules: unchanged, changed_modules: changed } : {}),
  };
};
