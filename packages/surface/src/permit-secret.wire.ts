import { readActiveRegistryJson, reloadVaultCacheDetailed, syncVaultBackendFromInstanceFile, writeVaultSecret } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  DiagCode,
  type EngineStoreHandle,
  type VaultRef,
  createCapcliError,
  fromEntries,
  objectValues,
} from "@capcli/protocol";
import { readPipedStdinSyncAdapter } from "./runtime.adapter.js";
import type { SurfaceContext } from "./surface.types.js";

export function runPermitSecretReloadVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret reload requires root scope" });
  const config = syncVaultBackendFromInstanceFile(store, ctx.stateDir);
  const registry = readActiveRegistryJson(store);
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : objectValues(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded = reloadVaultCacheDetailed(refs, ctx.stateDir, { backend: config.vault.backend });
  return {
    verb: "permit",
    stateModified: false,
    data: {
      reloaded_count: reloaded.reloadedCount,
      vault_backend: reloaded.backend,
      env_sourced_refs: [...reloaded.envSourcedRefs],
      sources: fromEntries(refs.map((ref) => [ref, reloaded.envSourcedRefs.includes(ref) ? "env" : "vault_file"])),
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
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret set requires root scope" });
  if (ctx.remoteMode)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "permit secret set cannot read daemon stdin over remote RPC; run locally",
      culprit: "caller",
    });
  if (target.length === 0) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "vault_ref required" });
  const secretValue = readPipedStdinSyncAdapter();
  if (secretValue === null) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `pipe secret via stdin for ${target}` });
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
