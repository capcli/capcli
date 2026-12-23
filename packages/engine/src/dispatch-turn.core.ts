import {
  type CellMode,
  DiagCode,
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
import { deriveRequiredRightCore, messageOfTarget } from "@capcli/protocol";
import { type PreTurnPolicyInput, assertPreTurnPolicyCore } from "./admission-policy.core.js";
import { parseSignalPayloadRefCore } from "./dispatch-turn-context.core.js";
import type { ClaimedTurnContext } from "./driver.types.js";
import { matchPermitRightCore } from "./permit.core.js";
import { redactSecrets } from "./privacy-leak.core.js";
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
  if (!ok)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`,
      culprit: "cell",
    });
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
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `cell missing declared right ${req}`, culprit: "cell" });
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
      if (cellMode === "stateless")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stateless cell cannot mutate state", culprit: "cell" });
      mutates += 1;
      if (mutates > 1)
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "at most one Mutate effect per turn", culprit: "cell" });
      continue;
    }
    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
  }
}

export function preTurnPolicyInputCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): PreTurnPolicyInput {
  return {
    permitRevoked: ctx.permitRevoked,
    rootRevoked: ctx.rootRevoked,
    permitExpiresAt: ctx.permitExpiresAt,
    permitPausedUntil: ctx.permitPausedUntil,
    permitBudget: ctx.permitBudget,
    rootBudget: ctx.rootBudget,
    continuation: signal.causation_id !== null && signal.permit_id !== signal.root_id,
    permitScopeKey: ctx.permitScopeKey,
    scopeKey: signal.scope_key,
    requiredRight: ctx.inboundRequireRight,
    permitRights: ctx.permitRights,
    taint: ctx.signalTaint,
    requireClean: ctx.requireClean,
    target: signal.target,
    cellQuarantined: ctx.cellQuarantined,
    expectedEpoch: ctx.expectedEpoch,
    liveEpoch: ctx.liveEpoch,
    fenceViewId: ctx.fence?.view_id,
    nowMs,
  };
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  assertPreTurnPolicyCore(preTurnPolicyInputCore(ctx, signal, nowMs), "permit");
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
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `io.${e.resource_id}.${e.op}: unknown io operation`,
          culprit: "cell",
        });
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
