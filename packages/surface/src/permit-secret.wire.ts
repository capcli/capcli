import type { EngineStore } from "@capcli/engine";
import { assertMirrorFreshForWrite, readActiveRegistry, readInstanceConfig } from "@capcli/engine";
import { createVaultCacheCore, writeVaultSecret } from "@capcli/io-server";
import type { AuthenticatedPermit, JcsObject, VaultRef, VerbResult } from "@capcli/protocol";
import { DiagCode, createCapcliError, fromEntries, objectValues, unknownArrayOf } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { createSurfaceBusClient } from "./bus-client.wire.js";
import { readPipedStdin } from "./dispatch-timer.wire.js";
import type { SurfaceContext } from "./surface.types.js";

interface VaultOps {
  readonly vaultReload: (refs: readonly VaultRef[]) => Promise<JcsObject>;
  readonly vaultSecretSet: (ref: VaultRef, secret: string) => Promise<JcsObject>;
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
    vaultReload: async (refs) => ({ ...(await client.vaultReload({ vault_refs: refs })) }),
    vaultSecretSet: async (ref, secret) => ({ ...(await client.vaultSecretSet({ vault_ref: ref, secret })) }),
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
  const reloaded: JcsObject = await ops.vaultReload(refs);
  const rawEnvSourced: unknown = reloaded["env_sourced_refs"];
  const envSourced = unknownArrayOf(rawEnvSourced).filter((ref: unknown): ref is string => typeof ref === "string");
  return {
    ok: true,
    verb: "permit",
    stateModified: false,
    data: {
      reloaded_count: typeof reloaded["reloaded_count"] === "number" ? reloaded["reloaded_count"] : refs.length,
      vault_backend: typeof reloaded["vault_backend"] === "string" ? reloaded["vault_backend"] : readInstanceConfig(store).vault.backend,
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
  await assertMirrorFreshForWrite(store, ctx.mirror, nowMs());
  const result: JcsObject =
    ctx.supervisor !== undefined
      ? { ...(await ctx.supervisor.vaultSecretSet(ref, secretValue)) }
      : await (async (): Promise<JcsObject> => {
          const ops = await daemonVaultOps(ctx);
          if (ops !== undefined) return ops.vaultSecretSet(ref, secretValue);
          writeVaultSecret(ctx.stateDir, ref, secretValue, { backend: config.vault.backend }, createVaultCacheCore());
          return {};
        })();
  return {
    ok: true,
    verb: "permit",
    stateModified: true,
    data: {
      vault_ref: ref,
      set: true,
      vault_backend: typeof result["vault_backend"] === "string" ? result["vault_backend"] : config.vault.backend,
      source: "vault_file",
    },
    nextCommand: "capcli status",
  };
}
