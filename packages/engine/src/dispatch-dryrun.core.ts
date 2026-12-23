import {
  DiagCode,
  type DiagnosticCode,
  type JcsValue,
  type SchemaNode,
  type SimulateTurnInput,
  type ViewDefinition,
  canonicalizeJcs,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { collectPreTurnDenialsCore } from "./admission-policy.core.js";
import { statusOfJson } from "./dispatch-target.core.js";
import { buildClaimedTurnContextCore } from "./dispatch-turn-context.core.js";
import { preTurnPolicyInputCore } from "./dispatch-turn.core.js";
import type { AdmissionContext, ClaimedTurnContext, RawTurnRows } from "./driver.types.js";
import type { EngineRegistry } from "./driver.types.js";
import { fenceDenialsCore } from "./fence.core.js";
import type { CellRow, SignalRow } from "./store.types.js";

export function resolveDryRunMessageMetaCore(
  registry: EngineRegistry | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  return { schema: msg.schema, cellSchemaVer: cell.schemaVer, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
  const pre =
    input.expectedEpoch !== undefined || input.viewFence !== undefined
      ? canonicalizeJcs({
          ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
          ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
        })
      : null;
  return {
    id: "dry_run",
    target: input.target,
    target_cell: null,
    partition_key: null,
    payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permitId,
    root_id: input.permitId,
    scope_key: input.scopeKey,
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
  readonly registry: EngineRegistry | null;
  readonly raw: RawTurnRows;
  readonly preStateOverride: JcsValue | null | undefined;
  readonly limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number };
  readonly resolveViewDef?: (viewId: string) => ViewDefinition | null | undefined;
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
    scopeKey: deny.input.scopeKey,
    requiredRight: deny.adm.requiredRight,
    taint: deny.input.taint,
    target: deny.input.target,
    cellQuarantined: deny.rawCell?.status === "quarantined",
    expectedEpoch: deny.input.expectedEpoch,
    fenceViewId: deny.input.viewFence?.view_id,
    fenceMatch: deny.fenceMatch,
  };
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenialsCore(policyInput).flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
