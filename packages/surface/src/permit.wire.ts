import {
  findApprovalGate,
  grantPermit,
  grantPermitFromGrantor,
  listPermitsRows,
  matchPermitRightCore,
  narrowScopeKey,
  readActiveRegistryJson,
  revokePermit,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import type { VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  DiagCode,
  type EngineStoreHandle,
  MAX_TURN_BUDGET,
  type PermitGrantInput,
  type PermitSubcommand,
  type RegistryJson,
  assertSubcommandFlagRulesCore,
  createCapcliError,
  createNoActiveBundleError,
  parseSignalTarget,
} from "@capcli/protocol";
import { authorizePermitInspect, resolveRequestPermit } from "./auth.wire.js";
import { admitAndMaybeWait, waitFieldsOf } from "./emit-admit.wire.js";
import { readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import { projectInspectPermit } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { runPermitSecretReloadVerb, runPermitSecretSetVerb } from "./permit-secret.wire.js";
import { assertGrantableRightsCore } from "./rights.core.js";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";

function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
  let scoped: string | undefined = auth.scope_key;
  if (opts.scopeKey !== undefined) scoped = narrowScopeKey(auth.scope_key, opts.scopeKey);
  else if (auth.scope_key === "*") scoped = undefined;
  const permits = listPermitsRows(store, scoped);
  return {
    verb: "permit",
    stateModified: false,
    data: { count: permits.length, ids: permits.map((p) => p.id) },
    nextCommand: "capcli permit inspect <id>",
  };
}

function runPermitInspectVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, target: string): VerbResult {
  const found = authorizePermitInspect(store, auth, target);
  return {
    verb: "permit",
    stateModified: false,
    data: toJcsObjectCore(projectInspectPermit(found)),
    nextCommand: "capcli status",
  };
}

async function runPermitRevokeVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "permit revoke requires root scope" });
  if (opts.dryRun)
    return {
      verb: "permit",
      stateModified: false,
      data: { permit_id: target, dry_run: true },
      nextCommand: `capcli permit revoke ${target} --confirm`,
    };
  if (!opts.confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "permit revoke requires --dry-run or --confirm" });
  const revoked = await revokePermit(store, target);
  return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
}

async function runPermitApproveVerb(input: {
  readonly store: EngineStoreHandle;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly scopeKey: string;
  readonly gateId: string;
  readonly opts: VerbCommandOptions;
}): Promise<VerbResult> {
  const { store, ctx, auth, scopeKey, gateId, opts } = input;
  const reg = readActiveRegistryJson(store);
  if (reg === null) throw createNoActiveBundleError("permit approve");
  const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
  if (match === null)
    throw createCapcliError({ code: DiagCode.E_HIDDEN_TARGET, remedy: `approval gate ${gateId} not found or already decided` });
  if (!matchPermitRightCore(auth.rights, match.requireRight))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right ${match.requireRight}` });
  const parsedTarget = parseSignalTarget(match.target);
  const msgSpec = parsedTarget.kind === "cell" ? reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown target ${match.target}` });
  const res = await admitAndMaybeWait(store, ctx, opts, {
    target: match.target,
    payload: match.payload,
    schema: msgSpec.schema,
    permitId: auth.id,
    taint: auth.taint,
    requireClean: msgSpec.require_clean,
    scopeKey: match.scopeKey,
    expectedEpoch: match.expectedEpoch,
    dedupKey: opts.dedupKey,
    note: opts.note,
    offlineMsg: "daemon offline; start capcli up before permit approve --wait",
  });
  return {
    verb: "permit",
    stateModified: res.state_modified,
    data: {
      signal_id: res.signal_id,
      corr_id: res.corr_id,
      gate_id: gateId,
      deduplicated: res.deduplicated,
      ...waitFieldsOf(res),
      ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
    },
    ...(res.failure !== undefined ? { failure: res.failure } : {}),
    nextCommand: res.failure?.nextCommand ?? "capcli status",
  };
}

function resolveGrantTurnBudget(auth: AuthenticatedPermit, opts: VerbCommandOptions): number {
  const turnBudget = opts.turnBudget ?? 100;
  if (!Number.isInteger(turnBudget) || turnBudget < 1 || turnBudget > MAX_TURN_BUDGET)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `--turn-budget must be an integer 1..${MAX_TURN_BUDGET}`,
      culprit: "caller",
    });
  if (auth.scope_key !== "*" && turnBudget > auth.turn_budget) {
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `turn_budget ${turnBudget} exceeds grantor budget ${auth.turn_budget}`,
      culprit: "caller",
      measured: turnBudget,
      ceiling: auth.turn_budget,
    });
  }
  return turnBudget;
}

function resolveGrantRegistry(store: EngineStoreHandle, ctx: SurfaceContext): RegistryJson | null {
  const active = readActiveRegistryJson(store);
  if (active !== null) return active;
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const latestSha = readLatestBundleDirAdapter(bundlesDir);
  return latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
}

function runPermitGrantVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  opts: VerbCommandOptions,
): VerbResult {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const rights = opts.rights ?? [];
  assertGrantableRightsCore(resolveGrantRegistry(store, ctx), auth.rights, rights, matchPermitRightCore);
  const turnBudget = resolveGrantTurnBudget(auth, opts);
  const taint = opts.taint ?? auth.taint;
  if (auth.taint === "untrusted" && taint === "clean")
    throw createCapcliError({ code: DiagCode.E_TAINT_REJECTED, remedy: "untrusted permit cannot mint clean permit", culprit: "caller" });
  const grantSpec: PermitGrantInput = {
    root_id: auth.root_id,
    principal: opts.principal ?? "agent",
    taint,
    scope_key: scopeKey,
    rights,
    turn_budget: turnBudget,
    webhook_resource: opts.webhook,
  };
  if (opts.dryRun) {
    return {
      verb: "permit",
      stateModified: false,
      data: {
        dry_run: true,
        principal: grantSpec.principal,
        taint: grantSpec.taint,
        scope_key: grantSpec.scope_key,
        rights: [...rights],
        turn_budget: grantSpec.turn_budget,
        ...(grantSpec.webhook_resource !== undefined ? { webhook_resource: grantSpec.webhook_resource } : {}),
      },
      nextCommand: "capcli permit grant --rights <a,b>",
    };
  }
  const granted = auth.scope_key === "*" ? grantPermit(store, grantSpec) : grantPermitFromGrantor(store, auth.id, grantSpec);
  return {
    verb: "permit",
    stateModified: true,
    data: {
      permit_id: granted.permit_id,
      token: granted.token,
      root_id: granted.root_id,
      principal: granted.principal,
      taint: granted.taint,
      scope_key: granted.scope_key,
      turn_budget: granted.turn_budget,
      rights: [...rights],
    },
    nextCommand: "capcli status",
  };
}

export async function runPermitVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  assertPermitArgShapeCore(sub, target, opts);
  const auth = resolveRequestPermit(store, ctx, opts);
  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, auth, target);
  if (auth.principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `permit ${sub} requires human principal` });
  const handlers: Readonly<Record<PermitSubcommand, () => Promise<VerbResult> | VerbResult>> = {
    list: () => runPermitListVerb(store, auth, opts),
    inspect: () => runPermitInspectVerb(store, auth, target),
    grant: () => runPermitGrantVerb(store, ctx, auth, opts),
    revoke: () => runPermitRevokeVerb(store, auth, target, opts),
    "secret-reload": () => runPermitSecretReloadVerb(store, auth, ctx, target),
    "secret-set": () => runPermitSecretSetVerb(store, auth, ctx, target),
    approve: () =>
      runPermitApproveVerb({ store, ctx, auth, scopeKey: narrowScopeKey(auth.scope_key, opts.scopeKey), gateId: target, opts }),
  };
  return handlers[sub]();
}

const grantFlagPresent = (opts: VerbCommandOptions): boolean =>
  [opts.principal, opts.taint, opts.rights, opts.turnBudget, opts.webhook].some((value) => value !== undefined);

export function assertPermitArgShapeCore(sub: PermitSubcommand, target: string, opts: VerbCommandOptions): void {
  const required: readonly PermitSubcommand[] = ["inspect", "revoke", "secret-set", "approve"];
  if (required.includes(sub) && target.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <arg> for permit ${sub}; usage: capcli permit ${sub} <arg>`,
      culprit: "caller",
      nextCommand: `capcli permit ${sub} <arg>`,
    });
  if (["list", "grant"].includes(sub) && target.length > 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unexpected positional argument ${JSON.stringify(target)} for permit ${sub}`,
      culprit: "caller",
    });
  const rules: readonly (readonly [readonly string[], boolean, string])[] = [
    [["grant"], grantFlagPresent(opts), `grant flags are invalid for permit ${sub}`],
    [["approve"], opts.note !== undefined || opts.wait === true, `--note/--wait are invalid for permit ${sub}; valid on permit approve`],
    [["grant", "revoke"], opts.dryRun === true, `--dry-run is invalid for permit ${sub}`],
    [["revoke"], opts.confirm === true, `--confirm is invalid for permit ${sub}; valid on permit revoke`],
  ];
  assertSubcommandFlagRulesCore(sub, rules);
}
