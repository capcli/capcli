import {
  DiagCode,
  type DiagnosticCode,
  type EngineStoreHandle,
  type SchemaNode,
  type SimulateTurnInput,
  type SimulateTurnResult,
  createCapcliError,
  deriveRequiredRightCore,
  parseSignalTarget,
  validateSchemaNode,
} from "@capcli/protocol";
import { collectPreTurnDenialsCore } from "./admission-policy.core.js";
import { buildAdmissionContextCore } from "./dispatch-admission.core.js";
import type { EngineRegistry } from "./driver.types.js";
import type { ExecutionContext } from "./execution-context.wire.js";
import type { readInstanceConfig } from "./instance-sync.wire.js";
import { withEngineDb } from "./sqlite-pool.adapter.js";
import { readAdmissionRowsInTxn } from "./sqlite-signals-claim.wire.js";

const ioDryRunWouldDeny = (args: {
  readonly config: ReturnType<typeof readInstanceConfig>;
  readonly adm: ReturnType<typeof buildAdmissionContextCore>;
  readonly rawAdm: ReturnType<typeof readAdmissionRowsInTxn>;
  readonly input: SimulateTurnInput;
  readonly opSpec: { readonly req: SchemaNode };
  readonly now: number;
}): DiagnosticCode[] => {
  const { config, adm, rawAdm, input, opSpec, now } = args;
  const permit = rawAdm.permit;
  const policyCodes =
    permit === null
      ? []
      : collectPreTurnDenialsCore({
          permitRevoked: permit.revoked_at !== null,
          rootRevoked: false,
          permitExpiresAt: permit.expires_at,
          permitPausedUntil: permit.paused_until,
          permitBudget: permit.turn_budget,
          rootBudget: permit.turn_budget,
          continuation: false,
          permitScopeKey: adm.permitScopeKey,
          scopeKey: input.scopeKey,
          requiredRight: deriveRequiredRightCore(adm.resolvedTarget),
          permitRights: adm.permitRights,
          taint: input.taint,
          requireClean: true,
          target: adm.resolvedTarget,
          liveEpoch: adm.liveEpoch,
          nowMs: now,
        }).map((d) => d.code);
  return [
    ...(config.sim.mode === "prod-only" && config.env !== "prod" ? [DiagCode.E_ENV_MISMATCH] : []),
    ...policyCodes,
    ...(validateSchemaNode(opSpec.req, input.payload).length > 0 ? [DiagCode.E_CONTRACT_VIOLATION] : []),
  ];
};

export function simulateIoDryRun(
  store: EngineStoreHandle,
  input: SimulateTurnInput,
  registry: EngineRegistry | null,
  now: number,
  exec: ExecutionContext,
): SimulateTurnResult {
  const parsed = parseSignalTarget(input.target);
  const opSpec = parsed.kind === "io" ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
  if (parsed.kind !== "io" || opSpec === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown io target ${input.target}`, culprit: "caller" });
  const config = exec.config();
  const rawAdm = withEngineDb(store, "ro", (db) =>
    readAdmissionRowsInTxn({ db, cell: "", pk: "", scope: input.scopeKey, permit: input.permitId }),
  );
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
  const wouldDeny = ioDryRunWouldDeny({ config, adm, rawAdm, input, opSpec, now });
  return {
    pre_state: null,
    pre_state_source: "live",
    pre_status: null,
    next_status: null,
    effects: [{ kind: "Io", resource_id: parsed.resourceId, op: parsed.op, request: input.payload, reply_to: "" }],
    logs: [],
    would_deny: wouldDeny,
    state_modified: false,
  };
}
