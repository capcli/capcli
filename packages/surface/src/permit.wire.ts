import {
  type EngineStore,
  assertMirrorFreshForWrite,
  findApprovalGateCandidates,
  grantPermit,
  grantPermitFromGrantor,
  listPermitsRows,
  matchPermitRightCore,
  narrowScopeKey,
  readActiveRegistry,
  readInstanceConfig,
  readRuntimeMeta,
  revokePermit,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DiagCode,
  MAX_TURN_BUDGET,
  type PermitCommandOptions,
  type PermitGrantInput,
  type PermitSubcommand,
  type RegistryJson,
  type VerbResult,
  createCapcliError,
  objectEntries,
  rankApprovalGateMessage,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { assertRightGrammarCore } from "./args.core.js";
import { authorizePermitInspect, resolveRequestPermit } from "./auth.wire.js";
import { admitOptionsOf, runAdmitVerb } from "./emit.wire.js";
import { projectInspectPermit } from "./inspect.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { shipMirrorWriteVerbResult } from "./mirror-sync.wire.js";
import { runPermitSecretReloadVerb, runPermitSecretSetVerb } from "./permit-secret.wire.js";
import { listPendingAppliesForSurface } from "./store.wire.js";

import {
  assertExternalCellCallableCore,
  assertGrantableModuleRightCore,
  isPrivateCellCore,
  isPrivateResourceCore,
  isPrivateViewCore,
} from "./surface-policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

function runPermitListVerb(store: EngineStore, auth: AuthenticatedPermit, opts: PermitCommandOptions): VerbResult {
  let scoped: string | undefined = auth.scope_key;
  if (opts.scope_key !== undefined) scoped = narrowScopeKey(auth.scope_key, opts.scope_key);
  else if (auth.scope_key === "*") scoped = undefined;
  const permits = listPermitsRows(store, scoped);
  return {
    ok: true,
    verb: "permit",
    stateModified: false,
    data: { count: permits.length, ids: permits.map((p) => p.id) },
    nextCommand: "capcli permit inspect <id>",
  };
}

function runPermitInspectVerb(store: EngineStore, auth: AuthenticatedPermit, target: string): VerbResult {
  const found = authorizePermitInspect(store, auth, target);
  return {
    ok: true,
    verb: "permit",
    stateModified: false,
    data: toJcsObjectCore(projectInspectPermit(found)),
    nextCommand: "capcli status",
  };
}

async function runPermitRevokeVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  target: string,
  opts: PermitCommandOptions,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "permit revoke requires root scope" });
  if (opts.dry_run)
    return {
      ok: true,
      verb: "permit",
      stateModified: false,
      data: { permit_id: target, dry_run: true },
      nextCommand: `capcli permit revoke ${target} --confirm`,
    };
  if (!opts.confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "permit revoke requires --dry-run or --confirm" });
  const revoked = await revokePermit(store, target, nowMs(), ctx.mirror);
  return { ok: true, verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
}

async function runPermitApproveVerb(input: {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly scopeKey: string;
  readonly gateId: string;
  readonly opts: PermitCommandOptions;
}): Promise<VerbResult> {
  const { store, ctx, auth, scopeKey, gateId, opts } = input;
  const reg = readActiveRegistry(store);
  if (reg === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "no active bundle for permit approve; run capcli verify && capcli apply",
      culprit: "caller",
    });
  const ranked = findApprovalGateCandidates(store, scopeKey, gateId, reg, opts.note)
    .map((candidate) => ({ candidate, rank: rankApprovalGateMessage(candidate.messageName, candidate.messageSpec, candidate.transitions) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => b.rank - a.rank);
  const match = ranked[0]?.candidate;
  if (match === undefined)
    throw createCapcliError({ code: DiagCode.E_HIDDEN_TARGET, remedy: `approval gate ${gateId} not found or already decided` });
  if (!matchPermitRightCore(auth.rights, match.requireRight))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right ${match.requireRight}` });
  const msgSpec = match.messageSpec;
  assertExternalCellCallableCore(reg, match.target.split(/[:.]/)[0] ?? match.target);
  return runAdmitVerb(
    store,
    ctx,
    admitOptionsOf(opts),
    {
      target: match.target,
      payload: match.payload,
      schema: msgSpec.schema,
      permitId: auth.id,
      taint: auth.taint,
      requireClean: msgSpec.require_clean,
      scopeKey: match.scopeKey,
      expectedEpoch: match.expectedEpoch,
      dedupKey: opts.dedup_key,
      note: opts.note,
      offlineMsg: "daemon offline; start capcli up before permit approve --wait",
      timeoutMs: reg.limits.timeout_ms,
    },
    { verb: "permit", extra: { gate_id: gateId }, nextCommand: "capcli status" },
  );
}

function resolveGrantTurnBudget(auth: AuthenticatedPermit, opts: PermitCommandOptions): number {
  const turnBudget = opts.turn_budget ?? 100;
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

function resolveGrantRegistry(store: EngineStore, ctx: SurfaceContext): RegistryJson | null {
  const active = readActiveRegistry(store);
  if (active !== null) return active;
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const stagedSha = listPendingAppliesForSurface(store)[0]?.bundle_sha256 ?? readRuntimeMeta(store).verified_bundle_sha;
  if (stagedSha === null) return null;
  return loadStagedBundle(bundlesDir, stagedSha, readInstanceConfig(store).env).registry;
}

async function runPermitGrantVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  opts: PermitCommandOptions,
): Promise<VerbResult> {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scope_key);
  const rights = opts.rights ?? [];
  assertGrantableRightsCore(
    grantableWithoutRegistryCore(rights) ? null : resolveGrantRegistry(store, ctx),
    auth.rights,
    rights,
    matchPermitRightCore,
  );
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
  if (opts.dry_run) {
    return {
      ok: true,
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
  const lease = await assertMirrorFreshForWrite(store, ctx.mirror, nowMs());
  const granted = auth.scope_key === "*" ? grantPermit(store, grantSpec) : grantPermitFromGrantor(store, auth.id, grantSpec);
  return shipMirrorWriteVerbResult({
    store,
    mirror: ctx.mirror,
    lease,
    verb: "permit",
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
  });
}

export async function runPermitVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: PermitCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, auth, target);
  if (auth.principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `permit ${sub} requires human principal` });
  const handlers: Readonly<Record<PermitSubcommand, () => Promise<VerbResult> | VerbResult>> = {
    list: () => runPermitListVerb(store, auth, opts),
    inspect: () => runPermitInspectVerb(store, auth, target),
    grant: () => runPermitGrantVerb(store, ctx, auth, opts),
    revoke: () => runPermitRevokeVerb(store, ctx, auth, target, opts),
    "secret-reload": () => runPermitSecretReloadVerb(store, auth, ctx, target),
    "secret-set": () => runPermitSecretSetVerb(store, auth, ctx, target, opts.secret_value),
    approve: () =>
      runPermitApproveVerb({ store, ctx, auth, scopeKey: narrowScopeKey(auth.scope_key, opts.scope_key), gateId: target, opts }),
  };
  return handlers[sub]();
}

const DEFAULT_VIEW_RIGHTS: readonly string[] = [
  "view:inbox",
  "view:dlq",
  "view:quarantined",
  "view:ambiguous",
  "view:pending_applies",
  "view:cell_state",
  "view:turns",
  "view:subsequences",
  "view:drift",
];

function knownRights(registry: RegistryJson | null): ReadonlySet<string> {
  const known = new Set<string>([
    "verify",
    "apply",
    "blob:put",
    "bundle:swap",
    "view:journal",
    "emit:*",
    "io:*",
    "view:*",
    "approve:*",
    ...DEFAULT_VIEW_RIGHTS,
  ]);
  if (registry === null) return known;
  for (const [cellId, cell] of objectEntries(registry.cells)) {
    if (isPrivateCellCore(registry, cellId)) continue;
    known.add(`view:${cellId}`);
    known.add(`emit:${cellId}.*`);
    for (const right of cell.required_rights) known.add(right);
    for (const [msg, spec] of objectEntries(cell.messages)) {
      known.add(`emit:${cellId}.${msg}`);
      if (spec.require_right !== undefined) known.add(spec.require_right);
    }
  }
  for (const viewId of Object.keys(registry.views)) {
    if (!isPrivateViewCore(registry, viewId)) known.add(`view:${viewId}`);
  }
  for (const externalId of Object.keys(registry.external_views ?? {})) {
    if (!isPrivateViewCore(registry, externalId)) known.add(`view:${externalId}`);
  }
  for (const [resourceId, resource] of objectEntries(registry.resources)) {
    if (isPrivateResourceCore(registry, resourceId)) continue;
    known.add(`view:resource:${resourceId}`);
    known.add(`outbox:claim:${resourceId}`);
    for (const op of Object.keys(resource.operations)) known.add(`io:${resourceId}.${op}`);
  }
  return known;
}

function grantableWithoutRegistryCore(rights: readonly string[]): boolean {
  const known = knownRights(null);
  return rights.every((right) => known.has(right));
}

export function assertGrantableRightsCore(
  registry: RegistryJson | null,
  authRights: readonly string[],
  rights: readonly string[],
  authorize: (granted: readonly string[], required: string) => boolean,
): void {
  if (rights.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy:
        "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100); usage: capcli permit grant --rights <a,b>",
      culprit: "caller",
      nextCommand: "capcli permit grant --rights <a,b>",
    });
  const known = knownRights(registry);
  for (const right of rights) {
    assertGrantableModuleRightCore(registry, right);
    assertRightGrammarCore(right);
    if (!known.has(right))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown right ${JSON.stringify(right)}; not present in active registry, a pending staged apply, or the latest verified staged bundle; pre-apply, run capcli verify before granting cell/view/resource/approve rights`,
        culprit: "caller",
      });
    if (!authorize(authRights, right))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `cannot delegate unheld right ${right}`, culprit: "caller" });
  }
}
