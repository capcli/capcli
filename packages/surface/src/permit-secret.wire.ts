import { readActiveRegistryJson, reloadVaultCacheDetailed, syncVaultBackendFromInstanceFile, writeVaultSecret } from "@capcli/engine";
import { type AuthenticatedPermit, type EngineStoreHandle, type VaultRef, createCapcliError } from "@capcli/protocol";
import { readPipedStdinSyncAdapter } from "./runtime.adapter.js";
import type { SurfaceContext, VerbResult } from "./surface.types.js";

export function runPermitSecretReloadVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret reload requires root scope");
  const config = syncVaultBackendFromInstanceFile(store, ctx.stateDir);
  const registry = readActiveRegistryJson(store);
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded = reloadVaultCacheDetailed(refs, ctx.stateDir, { backend: config.vault.backend });
  return {
    verb: "permit",
    stateModified: false,
    data: {
      reloaded_count: reloaded.reloadedCount,
      vault_backend: reloaded.backend,
      env_sourced_refs: [...reloaded.envSourcedRefs],
      sources: Object.fromEntries(refs.map((ref) => [ref, reloaded.envSourcedRefs.includes(ref) ? "env" : "vault_file"])),
    },
    nextCommand: "capcli status",
  };
}

export function runPermitSecretSetVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret set requires root scope");
  if (ctx.remoteMode)
    throw createCapcliError("E_CONTRACT_VIOLATION", "permit secret set cannot read daemon stdin over remote RPC; run locally", "caller");
  if (target.length === 0) throw createCapcliError("E_NEEDS_INPUT", "vault_ref required");
  const secretValue = readPipedStdinSyncAdapter();
  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  const config = syncVaultBackendFromInstanceFile(store, ctx.stateDir);
  writeVaultSecret(ctx.stateDir, ref, secretValue, { backend: config.vault.backend });
  return {
    verb: "permit",
    stateModified: true,
    data: { vault_ref: ref, set: true, vault_backend: config.vault.backend, source: "vault_file" },
    nextCommand: "capcli status",
  };
}
