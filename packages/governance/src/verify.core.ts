import {
  CapcliDomainError,
  type CellFixtureTurn,
  type CellManifest,
  type Diagnostic,
  type DiagnosticCode,
  type Effect,
  type JcsObject,
  type RegistryJson,
  type RegistryViewEntry,
  type StagedBundleArtifact,
  type TurnOutputEnvelope,
  type TurnViewData,
  type VerifyReport,
  type VerifyStageResult,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import { jcsStr } from "./contracts.core";
import type { SafeRetireMetrics } from "./verify.types";

const effectTarget = (eff: Effect): string | undefined =>
  eff.kind === "Send"
    ? eff.target
    : eff.kind === "Io"
      ? `${eff.resource_id}.${eff.op}`
      : eff.kind === "Cancel"
        ? eff.match_value
        : undefined;

export function toStageDiagnosticCore(err: unknown, fallbackCode: DiagnosticCode): Diagnostic {
  return err instanceof CapcliDomainError ? err.diagnostic : createCapcliError(fallbackCode, String(err), "cell").diagnostic;
}

export const buildFixturePrefetchedViewsCore = (
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
): Readonly<Record<string, TurnViewData>> =>
  prefetched === undefined
    ? {}
    : Object.fromEntries(
        Object.entries(prefetched).map(([slot, v]) => [slot, { items: v.items, result_sha256: "", view_id: slot, params: {} }]),
      );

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
          return [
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

export function assertViewTenantIsolationCore(
  viewId: string,
  tenantARows: readonly JcsObject[],
  tenantBRows: readonly JcsObject[],
): readonly Diagnostic[] {
  const aRows = new Set(tenantARows.map((r) => jcsStr(r)));
  const aLeak = tenantARows.filter((r) => typeof r["scope_key"] === "string" && r["scope_key"] !== "tenant_a").length;
  const bLeak = tenantBRows.filter(
    (r) => (typeof r["scope_key"] === "string" && r["scope_key"] !== "tenant_b") || aRows.has(jcsStr(r)),
  ).length;
  const total = aLeak + bLeak;
  return total === 0
    ? []
    : [createDiagnostic("E_VERIFY_VIEW", `view ${viewId} leaked ${total} rows across tenant scopes`, "cell", total, 0)];
}

export function resolveFixturePartitionKeyCore(manifest: CellManifest, fixture: CellFixtureTurn): string {
  if (manifest.concurrency.mode === "stateless") return "_stateless";
  if (manifest.concurrency.mode === "singleton") return "_singleton";
  const key = isJcsObject(fixture.payload) ? fixture.payload[manifest.concurrency.partition_by] : undefined;
  if (typeof key === "string" && key.length > 0) return key;
  if (typeof key === "number" && Number.isFinite(key)) return String(key);
  throw createCapcliError(
    "E_VERIFY_DETERMINISM",
    `fixture ${manifest.id}.${fixture.name} missing partition key ${manifest.concurrency.partition_by}`,
    "cell",
  );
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
