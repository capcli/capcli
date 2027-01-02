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
  recordDenialAndCheckThrash,
  revokePermit,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import { createVaultCacheCore, writeVaultSecret } from "@capcli/io-server";
import {
  type AuthenticatedPermit,
  DiagCode,
  type DiagnosticCode,
  MAX_TURN_BUDGET,
  type PermitCommandOptions,
  type PermitGrantInput,
  type PermitSubcommand,
  type RegistryJson,
  type TransportInvocationResult,
  type VaultRef,
  type VaultReloadResponse,
  type VaultSecretSetResponse,
  type VerbResult,
  classifyErrorInstance,
  createCapcliError,
  fromEntries,
  mapTransportFailure,
  objectEntries,
  objectValues,
  rankApprovalGateMessage,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { shipMirrorWriteVerbResult } from "./daemon-runtime.wire.js";
import { admitOptionsOf, runAdmitVerb } from "./emit.wire.js";
import { projectInspectPermit } from "./inspect.core.js";
import {
  assertExternalCellCallableCore,
  assertGrantableModuleRightCore,
  assertRightGrammarCore,
  fail,
  isPrivateCellCore,
  isPrivateResourceCore,
  isPrivateViewCore,
  toJcsObjectCore,
  verbOk,
} from "./policy.core.js";
import {
  authorizePermitInspect,
  createSurfaceBusClient,
  listPendingAppliesForSurface,
  readPipedStdin,
  resolveRequestPermit,
} from "./rpc.wire.js";
import type { CapcliTransportDeps, SurfaceContext } from "./surface.types.js";

function runPermitListVerb(store: EngineStore, auth: AuthenticatedPermit, opts: PermitCommandOptions): VerbResult {
  let scoped: string | undefined = auth.scope_key;
  if (opts.scope_key !== undefined) scoped = narrowScopeKey(auth.scope_key, opts.scope_key);
  else if (auth.scope_key === "*") scoped = undefined;
  const permits = listPermitsRows(store, scoped);
  return verbOk("permit", { count: permits.length, ids: permits.map((p) => p.id) }, "capcli permit inspect <id>");
}

function runPermitInspectVerb(store: EngineStore, auth: AuthenticatedPermit, target: string): VerbResult {
  const found = authorizePermitInspect(store, auth, target);
  return verbOk("permit", toJcsObjectCore(projectInspectPermit(found)), "capcli status");
}

async function runPermitRevokeVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  target: string,
  opts: PermitCommandOptions,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "permit revoke requires root scope");
  if (opts.dry_run) return verbOk("permit", { permit_id: target, dry_run: true }, `capcli permit revoke ${target} --confirm`);
  if (!opts.confirm) fail(DiagCode.E_NEEDS_INPUT, "permit revoke requires --dry-run or --confirm");
  const revoked = await revokePermit(store, target, nowMs(), ctx.mirror);
  return verbOk("permit", { permit_id: target, revoked }, "capcli permit list", { state_modified: revoked });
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
    fail(DiagCode.E_NEEDS_INPUT, "no active bundle for permit approve; run capcli verify && capcli apply", { culprit: "caller" });
  const ranked = findApprovalGateCandidates(store, scopeKey, gateId, reg, opts.note)
    .map((candidate) => ({ candidate, rank: rankApprovalGateMessage(candidate.messageName, candidate.messageSpec, candidate.transitions) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => b.rank - a.rank);
  const match = ranked[0]?.candidate;
  if (match === undefined) fail(DiagCode.E_HIDDEN_TARGET, `approval gate ${gateId} not found or already decided`);
  if (!matchPermitRightCore(auth.rights, match.requireRight)) fail(DiagCode.E_PERMISSION_DENIED, `missing right ${match.requireRight}`);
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
    { verb: "permit", extra: { gate_id: gateId }, next_command: "capcli status" },
  );
}

function resolveGrantTurnBudget(auth: AuthenticatedPermit, opts: PermitCommandOptions): number {
  const turnBudget = opts.turn_budget ?? 100;
  if (!Number.isInteger(turnBudget) || turnBudget < 1 || turnBudget > MAX_TURN_BUDGET)
    fail(DiagCode.E_CONTRACT_VIOLATION, `--turn-budget must be an integer 1..${MAX_TURN_BUDGET}`, { culprit: "caller" });
  if (auth.scope_key !== "*" && turnBudget > auth.turn_budget) {
    fail(DiagCode.E_SCOPE_DENIED, `turn_budget ${turnBudget} exceeds grantor budget ${auth.turn_budget}`, {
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
    fail(DiagCode.E_TAINT_REJECTED, "untrusted permit cannot mint clean permit", { culprit: "caller" });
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
    return verbOk(
      "permit",
      {
        dry_run: true,
        principal: grantSpec.principal,
        taint: grantSpec.taint,
        scope_key: grantSpec.scope_key,
        rights: [...rights],
        turn_budget: grantSpec.turn_budget,
        ...(grantSpec.webhook_resource !== undefined ? { webhook_resource: grantSpec.webhook_resource } : {}),
      },
      "capcli permit grant --rights <a,b>",
    );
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
    next_command: "capcli status",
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
  if (auth.principal !== "human") fail(DiagCode.E_SCOPE_DENIED, `permit ${sub} requires human principal`);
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
    fail(
      DiagCode.E_NEEDS_INPUT,
      "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100); usage: capcli permit grant --rights <a,b>",
      { culprit: "caller", next_command: "capcli permit grant --rights <a,b>" },
    );
  const known = knownRights(registry);
  for (const right of rights) {
    assertGrantableModuleRightCore(registry, right);
    assertRightGrammarCore(right);
    if (!known.has(right))
      fail(
        DiagCode.E_CONTRACT_VIOLATION,
        `unknown right ${JSON.stringify(right)}; not present in active registry, a pending staged apply, or the latest verified staged bundle; pre-apply, run capcli verify before granting cell/view/resource/approve rights`,
        { culprit: "caller" },
      );
    if (!authorize(authRights, right)) fail(DiagCode.E_PERMISSION_DENIED, `cannot delegate unheld right ${right}`, { culprit: "caller" });
  }
}

interface VaultOps {
  readonly vaultReload: (refs: readonly VaultRef[]) => Promise<VaultReloadResponse>;
  readonly vaultSecretSet: (ref: VaultRef, secret: string) => Promise<VaultSecretSetResponse>;
}

async function daemonVaultOps(ctx: SurfaceContext): Promise<VaultOps | undefined> {
  let client: ReturnType<typeof createSurfaceBusClient>;
  try {
    client = createSurfaceBusClient(ctx.stateDir, 500);
    await client.health({});
  } catch {
    return undefined;
  }
  return {
    vaultReload: (refs) => client.vaultReload({ vault_refs: refs }),
    vaultSecretSet: (ref, secret) => client.vaultSecretSet({ vault_ref: ref, secret }),
  };
}

const vaultOpsOf = async (ctx: SurfaceContext): Promise<VaultOps | undefined> => ctx.supervisor ?? (await daemonVaultOps(ctx));

export async function runPermitSecretReloadVerb(
  store: EngineStore,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "secret reload requires root scope");
  const ops = await vaultOpsOf(ctx);
  if (ops === undefined)
    fail(DiagCode.E_IO_UPSTREAM, "vault.reload requires a running daemon io peer; run capcli up, then retry permit secret reload", {
      culprit: "caller",
      next_command: "capcli up",
    });
  const registry = readActiveRegistry(store);
  const refs: readonly VaultRef[] =
    target.length > 0
      ? [target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`]
      : objectValues(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded = await ops.vaultReload(refs);
  const envSourced = reloaded.env_sourced_refs;
  return verbOk(
    "permit",
    {
      reloaded_count: reloaded.reloaded_count,
      vault_backend: reloaded.vault_backend,
      env_sourced_refs: envSourced,
      sources: fromEntries(refs.map((ref) => [ref, envSourced.includes(ref) ? "env" : "vault_file"])),
    },
    "capcli status",
  );
}

export async function runPermitSecretSetVerb(
  store: EngineStore,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
  carriedSecret?: string,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "secret set requires root scope");
  if (target.length === 0) fail(DiagCode.E_NEEDS_INPUT, "vault_ref required");
  let secretValue: string | null;
  if (carriedSecret !== undefined && carriedSecret.length > 0) secretValue = carriedSecret;
  else if (ctx.mode === "remote") secretValue = null;
  else secretValue = readPipedStdin();
  if (secretValue === null)
    fail(
      DiagCode.E_NEEDS_INPUT,
      `pipe secret via stdin for ${target}; the client reads stdin and carries the secret in the RPC payload to the io peer vault.secret_set, never argv`,
    );
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  const config = readInstanceConfig(store);
  const lease = await assertMirrorFreshForWrite(store, ctx.mirror, nowMs());
  const result: VaultSecretSetResponse =
    ctx.supervisor !== undefined
      ? await ctx.supervisor.vaultSecretSet(ref, secretValue)
      : await (async (): Promise<VaultSecretSetResponse> => {
          const ops = await daemonVaultOps(ctx);
          if (ops !== undefined) return ops.vaultSecretSet(ref, secretValue);
          writeVaultSecret(ctx.stateDir, ref, secretValue, { backend: config.vault.backend }, createVaultCacheCore());
          return { vault_ref: ref, set: true, vault_backend: config.vault.backend, source: "vault_file" };
        })();
  return shipMirrorWriteVerbResult({
    store,
    mirror: ctx.mirror,
    lease,
    verb: "permit",
    data: { vault_ref: ref, set: true, vault_backend: result.vault_backend, source: "vault_file" },
    next_command: "capcli status",
  });
}

export const DENIAL_CODES: readonly DiagnosticCode[] = [DiagCode.E_PERMISSION_DENIED, DiagCode.E_SCOPE_DENIED, DiagCode.E_TAINT_REJECTED];

export function recordDenialForFailure(
  deps: CapcliTransportDeps,
  permitId: string,
  code: DiagnosticCode,
  input: TransportInvocationInput,
  traceId: string,
): TransportInvocationResult | undefined {
  if (!DENIAL_CODES.includes(code) || deps.readonlyStore === true) return undefined;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMs());
  if (!thrash.blocked) return undefined;
  const cooldown = createCapcliError({
    code: DiagCode.E_THRASH_COOLDOWN,
    remedy: `permit ${permitId} paused after repeated denials`,
    culprit: "caller",
  });
  return mapTransportFailure(classifyErrorInstance(cooldown, cooldown.message), traceId);
}
