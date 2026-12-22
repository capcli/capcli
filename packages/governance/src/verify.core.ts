import {
  CapcliDomainError,
  type CellFixtureTurn,
  type Diagnostic,
  type DiagnosticCode,
  type Effect,
  type JcsObject,
  type RegistryJson,
  type RegistryViewEntry,
  type SafeRetireMetrics,
  type StagedBundleArtifact,
  type TurnOutputEnvelope,
  type VerifyReport,
  type VerifyStageResult,
  createDiagnostic,
  hasOwn,
} from "@capcli/protocol";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./graph-checks.core.js";
import { checkFixturesCore, checkPartitionAndIndexesCore } from "./graph-fixtures.core.js";
import { checkInternalSendersCore, checkPrefetchParamsCore, checkRightsVsSendsCore } from "./graph-verify.core.js";

const effectTarget = (eff: Effect): string | undefined => {
  if (eff.kind === "Send") return eff.target;
  if (eff.kind === "Io") return `${eff.resource_id}.${eff.op}`;
  return eff.kind === "Cancel" ? eff.match_value : undefined;
};

export function toStageDiagnosticCore(err: Error | string, fallbackCode: DiagnosticCode): Diagnostic {
  return err instanceof CapcliDomainError ? err.diagnostic : createDiagnostic(fallbackCode, String(err), "cell");
}

export const assembleVerifyReportCore = (
  staged: StagedBundleArtifact,
  stages: readonly VerifyStageResult[],
  inferredRights?: Readonly<Record<string, readonly string[]>>,
): VerifyReport => {
  const ok = stages.every((s) => s.ok);
  return {
    ok,
    bundle_sha256: staged.bundle_sha256,
    registry: staged.registry,
    contracts_dts: staged.contracts_dts,
    stages,
    ...(ok ? { staged_bundle: staged } : {}),
    ...(inferredRights !== undefined ? { inferred_rights: inferredRights } : {}),
  };
};

export const checkSafeRetireCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  liveMetrics: SafeRetireMetrics,
  liveCellsByCell: Readonly<Record<string, number>>,
): readonly Diagnostic[] =>
  prevRegistry === null
    ? []
    : Object.keys(prevRegistry.cells)
        .filter((id) => {
          const next = nextRegistry.cells[id];
          return next === undefined || next.retired === true;
        })
        .flatMap((id) => {
          const queued = liveMetrics.queuedSignalsByCell[id] ?? 0;
          const pendingIo = liveMetrics.pendingIoByCell[id] ?? 0;
          const liveCells = liveCellsByCell[id] ?? 0;
          return [
            ...(liveCells > 0
              ? [createDiagnostic("E_VERIFY_SCOPE", `cannot retire ${id}: ${liveCells} live cells`, "caller", liveCells, 0)]
              : []),
            ...(queued > 0
              ? [createDiagnostic("E_VERIFY_SCOPE", `cannot retire ${id}: ${queued} queued signals`, "caller", queued, 0)]
              : []),
            ...(pendingIo > 0
              ? [createDiagnostic("E_VERIFY_SCOPE", `cannot retire ${id}: ${pendingIo} pending io`, "caller", pendingIo, 0)]
              : []),
          ];
        });

export const buildViewTestParamsCore = (entry: RegistryViewEntry): JcsObject =>
  Object.fromEntries(entry.optional_params.map((p) => [p, null]));

const scopeKeyOf = (row: JcsObject): string | null => {
  if (!hasOwn(row, "scope_key")) return null;
  const v = row["scope_key"];
  return typeof v === "string" ? v : null;
};

export function assertViewTenantIsolationCore(
  viewId: string,
  tenantARows: readonly JcsObject[],
  tenantBRows: readonly JcsObject[],
): readonly Diagnostic[] {
  if (tenantARows.length === 0 && tenantBRows.length === 0) {
    return [];
  }
  const leakOf = (rows: readonly JcsObject[], expected: "tenant_a" | "tenant_b"): number =>
    rows.filter((r) => {
      const scope = scopeKeyOf(r);
      return scope !== expected;
    }).length;
  const unscoped = tenantARows.filter((r) => scopeKeyOf(r) === null).length + tenantBRows.filter((r) => scopeKeyOf(r) === null).length;
  const aLeak = leakOf(tenantARows, "tenant_a");
  const bLeak = leakOf(tenantBRows, "tenant_b");
  const total = aLeak + bLeak;
  return [
    ...(unscoped > 0
      ? [
          createDiagnostic(
            "E_VERIFY_VIEW",
            `view ${viewId} does not expose a usable scope_key column for ${unscoped} rows; tenant isolation unprovable`,
            "cell",
            unscoped,
            0,
          ),
        ]
      : []),
    ...(total > 0 ? [createDiagnostic("E_VERIFY_VIEW", `view ${viewId} leaked ${total} rows across tenant scopes`, "cell", total, 0)] : []),
  ];
}

export function assertFixtureExpectEffectsCore(
  cellId: string,
  fixture: CellFixtureTurn,
  output: TurnOutputEnvelope,
): readonly Diagnostic[] {
  if (fixture.expectEffects.length !== output.effects.length) {
    return [
      createDiagnostic(
        "E_VERIFY_DETERMINISM",
        `fixture ${cellId}.${fixture.name} expected ${fixture.expectEffects.length} effects, got ${output.effects.length}`,
        "cell",
        output.effects.length,
        fixture.expectEffects.length,
      ),
    ];
  }
  return fixture.expectEffects.flatMap((want, i) => {
    const got = output.effects[i];
    if (got === undefined || got.kind !== want.kind) {
      return [
        createDiagnostic(
          "E_VERIFY_DETERMINISM",
          `fixture ${cellId}.${fixture.name} effect[${i}] expected ${want.kind}, got ${got?.kind ?? "none"}`,
          "cell",
        ),
      ];
    }
    const tgt = effectTarget(got);
    return want.target !== undefined && tgt !== want.target
      ? [
          createDiagnostic(
            "E_VERIFY_DETERMINISM",
            `fixture ${cellId}.${fixture.name} effect[${i}] expected target ${want.target}, got ${tgt ?? "none"}`,
            "cell",
          ),
        ]
      : [];
  });
}

export const checkRegistryGraphDiagsCore = (
  staged: StagedBundleArtifact,
  sliceCell?: string,
  inferredRights: Readonly<Record<string, readonly string[]>> = {},
): readonly Diagnostic[] => [
  ...checkRefReachabilityCore(staged.registry, sliceCell !== undefined),
  ...detectNearDuplicateCellsCore(staged.registry),
  ...checkInternalSendersCore(staged.registry),
  ...checkPrefetchParamsCore(staged.registry),
  ...checkRightsVsSendsCore(staged.registry, inferredRights),
  ...checkFixturesCore(staged.registry),
  ...checkPartitionAndIndexesCore(staged.registry),
];
