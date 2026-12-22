import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type DiagnosticCode,
  type JcsValue,
  type SchemaNode,
  type SimulateTurnInput,
  type ViewDefinition,
  canonicalizeJcs,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { deriveRequiredRightCore, statusOfJson } from "./dispatch-admission.core.js";
import { buildClaimedTurnContextCore } from "./dispatch-turn-context.core.js";
import type { AdmissionContext, ClaimedTurnContext, RawTurnRows } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core.js";
import type { CellRow, SignalRow } from "./store.types.js";

export function resolveDryRunMessageMetaCore(
  registry: EngineRegistry | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell") throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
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

export function buildDryRunTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  preStateOverride: JcsValue | null | undefined,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, resolveViewDef);
  if (preStateOverride === undefined) return base;
  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
}

const collectPermitDenials = (turnCtx: ClaimedTurnContext, nowMs: number): readonly DiagnosticCode[] => {
  const out: DiagnosticCode[] = [];
  if (turnCtx.permitRevoked || turnCtx.rootRevoked) out.push("E_PERMIT_REVOKED");
  if (turnCtx.permitExpiresAt !== null && turnCtx.permitExpiresAt <= nowMs) out.push(DIAGNOSTIC_CODE_PERMIT_INVALID);
  if (turnCtx.permitPausedUntil !== null && turnCtx.permitPausedUntil > nowMs) out.push("E_THRASH_COOLDOWN");
  if (turnCtx.permitBudget <= 0 || turnCtx.rootBudget <= 0) out.push("E_BUDGET_EXHAUSTED");
  return out;
};

const collectContextDenials = (
  input: SimulateTurnInput,
  adm: AdmissionContext,
  turnCtx: ClaimedTurnContext,
  rawCell: CellRow | null,
  fenceMatch: boolean,
): readonly DiagnosticCode[] => {
  const out: DiagnosticCode[] = [];
  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) out.push("E_SCOPE_DENIED");
  if (!canSatisfyTaintCore(input.taint, turnCtx.requireClean)) out.push("E_TAINT_REJECTED");
  const reqRight = turnCtx.inboundRequireRight ?? deriveRequiredRightCore(adm.resolvedTarget);
  if (!matchPermitRightCore(adm.permitRights, reqRight)) out.push("E_PERMISSION_DENIED");
  if (rawCell?.status === "quarantined") out.push("E_CONTRACT_VIOLATION");
  if (input.expectedEpoch !== undefined && input.expectedEpoch !== turnCtx.liveEpoch) out.push("E_STALE_FENCE");
  if (!fenceMatch) out.push("E_CAS_DRIFT");
  return out;
};

export const evaluateDryRunWouldDenyCore = (
  input: SimulateTurnInput,
  adm: AdmissionContext,
  turnCtx: ClaimedTurnContext,
  rawCell: CellRow | null,
  fenceMatch: boolean,
  nowMs: number,
): readonly DiagnosticCode[] => [
  ...new Set([...collectPermitDenials(turnCtx, nowMs), ...collectContextDenials(input, adm, turnCtx, rawCell, fenceMatch)]),
];
