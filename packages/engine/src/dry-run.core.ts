import type {
  DiagnosticCode,
  JcsValue,
  RegistryJson,
  ResolvedViewSpec,
  SchemaNode,
  SimulateTurnInput,
  SystemLimits,
} from "@capcli/protocol";
import { DiagCode, canonicalizeJcs, createCapcliError, parseSignalTarget } from "@capcli/protocol";
import { collectPreTurnDenialsCore, fenceDenialsCore } from "./dispatch-admit.core.js";
import { buildClaimedTurnContextCore, preTurnPolicyInputCore } from "./dispatch-exec.core.js";
import { statusOfJson } from "./dispatch-shared.core.js";
import type { AdmissionContext, ClaimedTurnContext, RawTurnRows } from "./driver.types.js";
import type { CellRow, SignalRow } from "./store.types.js";

export function resolveDryRunMessageMetaCore(
  registry: RegistryJson | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  return { schema: msg.schema, cellSchemaVer: cell.schema_ver, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
  const pre =
    input.expected_epoch !== undefined || input.view_fence !== undefined
      ? canonicalizeJcs({
          ...(input.expected_epoch !== undefined ? { expected_epoch: input.expected_epoch } : {}),
          ...(input.view_fence !== undefined ? { view_fence: input.view_fence } : {}),
        })
      : null;
  return {
    id: "dry_run",
    target: input.target,
    target_cell: null,
    partition_key: null,
    payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permit_id,
    root_id: input.permit_id,
    scope_key: input.scope_key,
    corr_id: "dry_run",
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: "dry_run",
    priority: "WORK",
    schema_ver: cellSchemaVer,
    precondition_json: pre,
    taint: input.taint,
    attempts: 1,
    leased_until: null,
    status: "leased",
    audit_meta_json: null,
  };
}

export function buildDryRunTurnContextCore(input: {
  readonly signal: SignalRow;
  readonly registry: RegistryJson | null;
  readonly raw: RawTurnRows;
  readonly preStateOverride: JcsValue | null | undefined;
  readonly limits: Pick<SystemLimits, "max_attempts" | "max_call_egress_bytes">;
  readonly resolveViewDef?: (viewId: string) => ResolvedViewSpec | null | undefined;
}): ClaimedTurnContext {
  const { signal, registry, raw, preStateOverride, limits, resolveViewDef = () => null } = input;
  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, (viewId) => resolveViewDef(viewId) ?? null);
  if (preStateOverride === undefined) return base;
  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
}

interface DryRunDenyInput {
  readonly input: SimulateTurnInput;
  readonly adm: AdmissionContext;
  readonly turnCtx: ClaimedTurnContext;
  readonly signal: SignalRow;
  readonly rawCell: CellRow | null;
  readonly fenceMatch: boolean;
  readonly nowMs: number;
}

export const evaluateDryRunWouldDenyCore = (deny: DryRunDenyInput): readonly DiagnosticCode[] => {
  const policyInput = {
    ...preTurnPolicyInputCore(deny.turnCtx, deny.signal, deny.nowMs),
    permitScopeKey: deny.adm.permitScopeKey,
    scopeKey: deny.input.scope_key,
    requiredRight: deny.adm.requiredRight,
    taint: deny.input.taint,
    target: deny.input.target,
    cellQuarantined: deny.rawCell?.status === "quarantined",
    expectedEpoch: deny.input.expected_epoch,
    fenceViewId: deny.input.view_fence?.view_id,
    fenceMatch: deny.fenceMatch,
  };
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenialsCore(policyInput).flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
