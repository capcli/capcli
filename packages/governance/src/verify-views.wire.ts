import {
  type EngineStore,
  type WorkerRunOptions,
  cellWorkerPath,
  runColdCellWorker,
  upcastFixtureInput,
  withReadonlyViewDb,
} from "@capcli/engine";
import {
  type CellFixtureTurn,
  DiagCode,
  type Diagnostic,
  EXTERNAL_VIEW_TAINT_POLICIES,
  type Effect,
  type ExternalViewSpec,
  type JcsObject,
  type SchemaNode,
  type SystemLimits,
  type TurnOutputEnvelope,
  type VerifyStageResult,
  type ViewSpec,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
  fromEntries,
  hasOwn,
  objectEntries,
  objectValues,
  registeredViewKeyCore,
  resolvePartition,
  secretPathsCore,
  toPrefetchedViewsMap,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";
import { nowMs, sha256Hex } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import {
  buildModuleIndexCore,
  checkEntityPrefixCore,
  diagCore,
  isPrivateModuleEntityCore,
  scopeDiagCore,
  toStageDiagnosticCore,
} from "./modules.core.js";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";
import type { ExtractedBundleArtifacts, ProvenViewEntry, StagedCellModuleEntry } from "./verify.types.js";

export const buildViewTestParamsCore = (entry: ViewSpec): JcsObject => fromEntries(entry.optional_params.map((p) => [p, null]));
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
          diagCore(
            DiagCode.E_VERIFY_VIEW,
            `view ${viewId} does not expose a usable scope_key column for ${unscoped} rows; tenant isolation unprovable`,
            { measured: unscoped, ceiling: 0 },
          ),
        ]
      : []),
    ...(total > 0
      ? [diagCore(DiagCode.E_VERIFY_VIEW, `view ${viewId} leaked ${total} rows across tenant scopes`, { measured: total, ceiling: 0 })]
      : []),
  ];
}

export function validateExternalViewSpecCore(spec: ExternalViewSpec, viewProviders?: readonly string[] | undefined): readonly Diagnostic[] {
  const label = `external view ${registeredViewKeyCore(spec.provider, spec.view)}`;
  const diags: Diagnostic[] = [];
  if (!EXTERNAL_VIEW_TAINT_POLICIES.includes(spec.taint_policy))
    diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} taint_policy must be aggregate or clean_only`));
  if (spec.doc.length === 0) diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} doc must be non-empty`));
  for (const [field, schema] of [
    ["params", spec.params],
    ["row", spec.row],
  ] as const) {
    if (unwrapSchema(schema).kind !== "object") diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} ${field} must be an object schema`));
    for (const path of secretPathsCore(schema, field))
      diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} ${path} is @secret; external views must not carry secret fields`));
  }
  for (const [index, row] of spec.sim_mock.entries()) {
    const errs = validateSchemaNode(spec.row, row);
    if (errs.length > 0)
      diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} sim_mock[${index}] does not match row schema: ${errs.join("; ")}`));
  }
  if (viewProviders !== undefined && !viewProviders.includes(spec.provider))
    diags.push(diagCore(DiagCode.E_VERIFY_VIEW, `${label} provider ${spec.provider} is not listed in system.manifest.view_providers[]`));
  return diags;
}

const effectTarget = (eff: Effect): string | undefined => {
  if (eff.kind === "Send") return eff.target;
  if (eff.kind === "Io") return `${eff.resource_id}.${eff.op}`;
  return eff.kind === "Cancel" ? eff.match_value : undefined;
};

const determinismDiag = (remedy: string, measured?: number, ceiling?: number): readonly Diagnostic[] => [
  createDiagnostic({
    code: DiagCode.E_VERIFY_DETERMINISM,
    remedy,
    culprit: "cell",
    ...(measured !== undefined ? { measured } : {}),
    ...(ceiling !== undefined ? { ceiling } : {}),
  }),
];

export function assertFixtureExpectEffectsCore(
  cellId: string,
  fixture: CellFixtureTurn,
  output: TurnOutputEnvelope,
): readonly Diagnostic[] {
  if (fixture.expect_effects.length !== output.effects.length) {
    return determinismDiag(
      `fixture ${cellId}.${fixture.name} expected ${fixture.expect_effects.length} effects, got ${output.effects.length}`,
      output.effects.length,
      fixture.expect_effects.length,
    );
  }
  return fixture.expect_effects.flatMap((want, i) => {
    const got = output.effects[i];
    if (got === undefined || got.kind !== want.kind) {
      return determinismDiag(`fixture ${cellId}.${fixture.name} effect[${i}] expected ${want.kind}, got ${got?.kind ?? "none"}`);
    }
    const tgt = effectTarget(got);
    return want.target !== undefined && tgt !== want.target
      ? determinismDiag(`fixture ${cellId}.${fixture.name} effect[${i}] expected target ${want.target}, got ${tgt ?? "none"}`)
      : [];
  });
}

async function runFixtureDeterminism(
  stagingDir: string,
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  limits: SystemLimits,
  workerOpts: WorkerRunOptions,
): Promise<readonly Diagnostic[]> {
  const ver = fix.schema_ver ?? mod.manifest.schema_ver;
  try {
    const workerFile = cellWorkerPath(stagingDir, mod.manifest.id);
    const upcasted = await upcastFixtureInput({
      workerFile,
      fromVer: ver,
      toVer: mod.manifest.schema_ver,
      message: fix.message,
      state: fix.state,
      payload: fix.payload,
      timeoutMs: limits.timeout_ms,
      opts: workerOpts,
    });
    const prefetchBindings = { ...(mod.manifest.prefetch ?? {}), ...(mod.manifest.messages[fix.message]?.prefetch ?? {}) };
    const viewIds = fromEntries(objectEntries(prefetchBindings).map(([slot, binding]) => [slot, binding.view_id]));
    const input = {
      state: upcasted.state,
      message: fix.message,
      payload: upcasted.payload,
      prefetched_views: toPrefetchedViewsMap(fix.prefetched, sha256Hex, viewIds),
      ctx: {
        ts: fix.ts ?? 0,
        scope_key: "*",
        taint: fix.taint ?? "clean",
        corr_id: fix.name,
        epoch: 1,
        partition_key:
          resolvePartition(
            {
              target_cell: mod.manifest.id,
              concurrency: mod.manifest.concurrency,
              payload: upcasted.payload,
              state: upcasted.state,
              strict_payload: fix.payload,
              fallback_name: fix.name,
            },
            "fixture",
          ).partition_key ?? fix.name,
        permit_id: "verify",
        signal_id: fix.name,
      },
    };
    const runCold = () =>
      runColdCellWorker({
        workerFile,
        input,
        timeoutMs: limits.timeout_ms,
        maxEgressBytes: limits.max_call_egress_bytes,
        opts: workerOpts,
      });
    const runA = await runCold();
    const runB = await runCold();
    if (canonicalizeJcs(runA) !== canonicalizeJcs(runB)) {
      return [
        createCapcliError({
          code: DiagCode.E_VERIFY_DETERMINISM,
          remedy: `non-deterministic fixture ${mod.manifest.id}.${fix.name}`,
          culprit: "cell",
        }).diagnostic,
      ];
    }
    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
  } catch (err) {
    return [toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_DETERMINISM)];
  }
}

export async function runDeterminismStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
  opts?: WorkerRunOptions,
): Promise<VerifyStageResult> {
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of objectValues(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits, opts ?? {})));
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics };
}

const viewStageResult = (stage: VerifyStageResult["stage"], durationMs: number, diagnostics: readonly Diagnostic[]): VerifyStageResult => ({
  stage,
  ok: diagnostics.length === 0,
  duration_ms: durationMs,
  diagnostics,
});

const pushViewDiagnostic = (diagnostics: Diagnostic[], err: unknown): void => {
  diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
};

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  return fromEntries(
    objectEntries(artifacts.registryCells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
}

export function proveWorkspaceViews(
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): {
  readonly provenViews: Readonly<Record<string, ProvenViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const stateSchemas = buildStateSchemas(artifacts);
  const index = buildModuleIndexCore(artifacts.systemManifest.modules);
  const provenViews: Record<string, ProvenViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of objectEntries(artifacts.views)) {
    try {
      const { entry, cell_type_refs } = proveViewEntryWithRefsCore(viewId, viewSpec.sql, stateSchemas);
      const owner = viewSpec.module_id;
      diagnostics.push(...checkEntityPrefixCore(index, "view", viewId, owner));
      for (const ref of cell_type_refs) {
        const target = artifacts.registryCells[ref];
        const stampedPrivate = target !== undefined && target.visibility === "private" && target.module !== owner;
        if (stampedPrivate || isPrivateModuleEntityCore(index, "cells", ref, owner))
          diagnostics.push(scopeDiagCore(`view ${viewId} references private module cell_type ${ref}`));
      }
      if (owner !== undefined && !entry.canonical_sql.includes(":scope_key"))
        diagnostics.push(diagCore(DiagCode.E_VERIFY_SCOPE, `module view ${viewId} must bind :scope_key`));
      provenViews[viewId] = entry;
    } catch (err) {
      pushViewDiagnostic(diagnostics, err);
    }
  }
  return { provenViews, stage: viewStageResult("view_proof", nowMs() - startMs, diagnostics) };
}

export function runViewsIsolationStage(
  snapStore: EngineStore,
  provenViews: Readonly<Record<string, ProvenViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): VerifyStageResult {
  const diagnostics = [...viewProofStage.diagnostics];
  for (const [viewId, entry] of objectEntries(provenViews)) {
    const viewSpec = artifacts.views[viewId];
    if (viewSpec === undefined) continue;
    try {
      const def = buildViewDefinition(viewId, entry.canonical_sql, entry);
      const params = buildViewTestParamsCore(entry);
      const scopeKey = entry.root_only ? "*" : null;
      const resA = withReadonlyViewDb(snapStore, (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_a", params }));
      const resB = withReadonlyViewDb(snapStore, (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_b", params }));
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      pushViewDiagnostic(diagnostics, err);
    }
  }
  return viewStageResult("view_isolation", viewProofStage.duration_ms + (nowMs() - startMs), diagnostics);
}
