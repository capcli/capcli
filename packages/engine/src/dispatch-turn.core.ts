import {
  type CellMode,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type Effect,
  type JcsValue,
  type SchemaNode,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnViewData,
  createCapcliError,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { deriveRequiredRightCore, messageOfTarget } from "./dispatch-admission.core.js";
import { parseSignalPayloadRefCore } from "./dispatch-turn-context.core.js";
import type { ClaimedTurnContext } from "./driver.types.js";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core.js";
import { redactSecrets } from "./privacy.core.js";
import type { SignalRow } from "./store.types.js";

export function buildTurnInputCore(
  signal: SignalRow,
  nowMs: number,
  ctx: ClaimedTurnContext,
  prefetchedViews: Readonly<Record<string, TurnViewData>>,
): TurnInputEnvelope {
  return {
    state: ctx.preStateJson !== null ? parseJcs(ctx.preStateJson) : null,
    message: messageOfTarget(signal.target),
    payload: parseSignalPayloadRefCore(signal.payload_ref),
    prefetched_views: prefetchedViews,
    ctx: {
      ts: nowMs,
      scope_key: signal.scope_key,
      taint: ctx.signalTaint,
      corr_id: signal.corr_id,
      epoch: ctx.liveEpoch,
      partition_key: ctx.partitionKey,
      permit_id: signal.permit_id,
      signal_id: signal.id,
    },
  };
}

export function validateDeclaredTransitionsCore(
  preStatus: string | null,
  nextStatus: string | null,
  allowed: readonly TransitionPair[],
): void {
  if (nextStatus === null || allowed.length === 0 || preStatus === nextStatus) return;
  const ok = allowed.some(
    ([from, to]) =>
      to === nextStatus &&
      (from === "*" ||
        from === preStatus ||
        (preStatus === null && (from === "init" || from === "none" || from === "null" || from === ""))),
  );
  if (!ok) throw createCapcliError("E_CONTRACT_VIOLATION", `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`, "cell");
}

export function extractMutatedStatusCore(effects: readonly Effect[]): string | null {
  for (let i = effects.length - 1; i >= 0; i -= 1) {
    const e = effects[i];
    if (e?.kind === "Mutate" && e.mode === "set" && isJcsObject(e.next_state) && typeof e.next_state["status"] === "string") {
      return e.next_state["status"];
    }
  }
  return null;
}

const isSelfTarget = (target: string, selfCellId: string, selfPartitionKey: string): boolean => {
  if (selfCellId.length === 0) return false;
  const p = parseSignalTarget(target);
  if (p.kind !== "cell" || p.cellId !== selfCellId) return false;
  const targetPk = p.partitionKey ?? (selfPartitionKey === "_singleton" ? "_singleton" : "");
  return targetPk === selfPartitionKey;
};

const assertRightForEffect = (e: Effect, requiredRights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
  let req: string | null = null;
  if (e.kind === "Send") {
    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
    req = deriveRequiredRightCore(e.target);
  } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(requiredRights, req)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `cell missing declared right ${req}`, "cell");
  }
};

export function assertSignalEffectsAllowedCore(
  effects: readonly Effect[],
  cellMode: CellMode,
  requiredRights: readonly string[],
  selfCellId: string,
  selfPartitionKey: string,
): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
      continue;
    }
    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
  }
}

const assertPermitBudgetCore = (ctx: ClaimedTurnContext, continuation: boolean, nowMs: number): void => {
  if (!continuation && ctx.permitExpiresAt !== null && ctx.permitExpiresAt <= nowMs)
    throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "permit expired", "caller");
  if (ctx.permitPausedUntil !== null && ctx.permitPausedUntil > nowMs)
    throw createCapcliError("E_THRASH_COOLDOWN", "permit paused", "caller");
  if ((!continuation && ctx.permitBudget <= 0) || ctx.rootBudget <= 0)
    throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
};

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  if (ctx.permitRevoked || ctx.rootRevoked) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  assertPermitBudgetCore(ctx, signal.causation_id !== null && signal.permit_id !== signal.root_id, nowMs);
  narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
  if (ctx.inboundRequireRight !== undefined && !matchPermitRightCore(ctx.permitRights, ctx.inboundRequireRight)) {
    throw createCapcliError("E_PERMISSION_DENIED", `permit missing required right ${ctx.inboundRequireRight}`, "caller");
  }
  if (!canSatisfyTaintCore(ctx.signalTaint, ctx.requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${signal.target}`, "caller");
  }
}

export function extractEffectOutputChecksCore(
  effects: readonly Effect[],
  stateSchema: SchemaNode | null,
  outboundSchemas: Readonly<Record<string, SchemaNode>>,
  ioRequestSchemas: Readonly<Record<string, SchemaNode>> = {},
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  return effects.flatMap((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && stateSchema !== null)
      return [{ schema: stateSchema, value: e.next_state, label: "mutate.state" }];
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = outboundSchemas[e.target] ?? (p.kind === "cell" ? outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    if (e.kind === "Io") {
      const schema = ioRequestSchemas[`${e.resource_id}.${e.op}`];
      if (schema === undefined)
        throw createCapcliError("E_CONTRACT_VIOLATION", `io.${e.resource_id}.${e.op}: unknown io operation`, "cell");
      return [{ schema, value: e.request, label: `io.${e.resource_id}.${e.op}` }];
    }
    return [];
  });
}

const redactEffect = (e: Effect, ctx: ClaimedTurnContext): Effect => {
  if (e.kind === "Mutate" && e.mode === "set" && ctx.stateSchema !== null) {
    return { kind: "Mutate", mode: "set", next_state: redactSecrets(e.next_state, ctx.stateSchema) };
  }
  if (e.kind === "Send") {
    const p = parseSignalTarget(e.target);
    const schema = ctx.outboundSchemas[e.target] ?? (p.kind === "cell" ? ctx.outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
    return schema !== undefined ? { ...e, payload: redactSecrets(e.payload, schema) } : e;
  }
  if (e.kind === "Io") {
    const schema = ctx.ioRequestSchemas[`${e.resource_id}.${e.op}`];
    return schema !== undefined ? { ...e, request: redactSecrets(e.request, schema) } : e;
  }
  return e;
};

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => redactEffect(e, ctx));
}
