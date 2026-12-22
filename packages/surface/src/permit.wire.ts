import {
  authorizeRight,
  findApprovalGate,
  grantPermit,
  grantPermitFromGrantor,
  listPermits,
  narrowScopeKey,
  readActiveRegistryJson,
  reloadVaultCache,
  revokePermit,
  writeVaultSecret,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  type PermitGrantInput,
  type PermitSubcommand,
  type RegistryJson,
  type VaultRef,
  createCapcliError,
  createNoActiveBundleError,
  parseSignalTarget,
} from "@capcli/protocol";
import { MAX_TURN_BUDGET } from "./args.core.js";
import { authorizePermitInspect, resolveRequestPermit } from "./auth.wire.js";
import { admitAndMaybeWait } from "./emit-admit.wire.js";
import { readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import { projectInspectPermit } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { assertPermitArgShapeCore } from "./permit-args.core.js";
import { assertGrantableRightsCore } from "./rights.core.js";
import { readPipedStdinSyncAdapter } from "./runtime.adapter.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";

function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
  let scoped: string | undefined = auth.scope_key;
  if (opts.scopeKey !== undefined) scoped = narrowScopeKey(auth.scope_key, opts.scopeKey);
  else if (auth.scope_key === "*") scoped = undefined;
  const permits = listPermits(store, scoped);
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
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "permit revoke requires root scope");
  if (opts.dryRun)
    return {
      verb: "permit",
      stateModified: false,
      data: { permit_id: target, dry_run: true },
      nextCommand: `capcli permit revoke ${target} --confirm`,
    };
  if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "permit revoke requires --dry-run or --confirm");
  const revoked = await revokePermit(store, target);
  return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
}

function runPermitSecretReloadVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, ctx: SurfaceContext, target: string): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret reload requires root scope");
  const registry = readActiveRegistryJson(store);
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded = reloadVaultCache(refs, ctx.stateDir);
  return { verb: "permit", stateModified: false, data: { reloaded_count: reloaded }, nextCommand: "capcli status" };
}

function runPermitSecretSetVerb(auth: AuthenticatedPermit, ctx: SurfaceContext, target: string): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret set requires root scope");
  if (ctx.remoteMode)
    throw createCapcliError("E_CONTRACT_VIOLATION", "permit secret set cannot read daemon stdin over remote RPC; run locally", "caller");
  if (target.length === 0) throw createCapcliError("E_NEEDS_INPUT", "vault_ref required");
  const secretValue = readPipedStdinSyncAdapter();
  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  writeVaultSecret(ctx.stateDir, ref, secretValue);
  return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
}

async function runPermitApproveVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  scopeKey: string,
  gateId: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const reg = readActiveRegistryJson(store);
  if (reg === null) throw createNoActiveBundleError("permit approve");
  const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
  if (!authorizeRight(auth.rights, match.requireRight))
    throw createCapcliError("E_PERMISSION_DENIED", `missing right ${match.requireRight}`);
  const parsedTarget = parseSignalTarget(match.target);
  const msgSpec = parsedTarget.kind === "cell" ? reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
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
      ...(res.wait_status !== undefined ? { wait_status: res.wait_status } : {}),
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
    throw createCapcliError("E_CONTRACT_VIOLATION", `--turn-budget must be an integer 1..${MAX_TURN_BUDGET}`, "caller");
  if (auth.scope_key !== "*" && turnBudget > auth.turn_budget) {
    throw createCapcliError(
      "E_SCOPE_DENIED",
      `turn_budget ${turnBudget} exceeds grantor budget ${auth.turn_budget}`,
      "caller",
      turnBudget,
      auth.turn_budget,
    );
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
  assertGrantableRightsCore(resolveGrantRegistry(store, ctx), auth.rights, rights, authorizeRight);
  const turnBudget = resolveGrantTurnBudget(auth, opts);
  const taint = opts.taint ?? auth.taint;
  if (auth.taint === "untrusted" && taint === "clean")
    throw createCapcliError("E_TAINT_REJECTED", "untrusted permit cannot mint clean permit", "caller");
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
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
  const handlers: Readonly<Record<PermitSubcommand, () => Promise<VerbResult> | VerbResult>> = {
    list: () => runPermitListVerb(store, auth, opts),
    inspect: () => runPermitInspectVerb(store, auth, target),
    grant: () => runPermitGrantVerb(store, ctx, auth, opts),
    revoke: () => runPermitRevokeVerb(store, auth, target, opts),
    "secret-reload": () => runPermitSecretReloadVerb(store, auth, ctx, target),
    "secret-set": () => runPermitSecretSetVerb(auth, ctx, target),
    approve: () => runPermitApproveVerb(store, ctx, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts),
  };
  return handlers[sub]();
}
