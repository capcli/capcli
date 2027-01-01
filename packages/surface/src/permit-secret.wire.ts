import { type EngineStore, assertMirrorFreshForWrite, readActiveRegistry, readInstanceConfig } from "@capcli/engine";
import { createVaultCacheCore, writeVaultSecret } from "@capcli/io-server";
import {
  type AuthenticatedPermit,
  DiagCode,
  type VaultRef,
  type VaultReloadResponse,
  type VaultSecretSetResponse,
  type VerbResult,
  createCapcliError,
  fromEntries,
  objectValues,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { createSurfaceBusClient } from "./bus-client.wire.js";
import { readPipedStdin } from "./dispatch-timer.wire.js";
import { shipMirrorWriteVerbResult } from "./mirror-sync.wire.js";
import type { SurfaceContext } from "./surface.types.js";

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
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret reload requires root scope" });
  const ops = await vaultOpsOf(ctx);
  if (ops === undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "vault.reload requires a running daemon io peer; run capcli up, then retry permit secret reload",
      culprit: "caller",
      nextCommand: "capcli up",
    });
  const registry = readActiveRegistry(store);
  const refs: readonly VaultRef[] =
    target.length > 0
      ? [target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`]
      : objectValues(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded = await ops.vaultReload(refs);
  const envSourced = reloaded.env_sourced_refs;
  return {
    ok: true,
    verb: "permit",
    stateModified: false,
    data: {
      reloaded_count: reloaded.reloaded_count,
      vault_backend: reloaded.vault_backend,
      env_sourced_refs: envSourced,
      sources: fromEntries(refs.map((ref) => [ref, envSourced.includes(ref) ? "env" : "vault_file"])),
    },
    nextCommand: "capcli status",
  };
}

export async function runPermitSecretSetVerb(
  store: EngineStore,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
  carriedSecret?: string,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret set requires root scope" });
  if (target.length === 0) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "vault_ref required" });
  let secretValue: string | null;
  if (carriedSecret !== undefined && carriedSecret.length > 0) secretValue = carriedSecret;
  else if (ctx.mode === "remote") secretValue = null;
  else secretValue = readPipedStdin();
  if (secretValue === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `pipe secret via stdin for ${target}; the client reads stdin and carries the secret in the RPC payload to the io peer vault.secret_set, never argv`,
    });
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
    data: {
      vault_ref: ref,
      set: true,
      vault_backend: result.vault_backend,
      source: "vault_file",
    },
    nextCommand: "capcli status",
  });
}
