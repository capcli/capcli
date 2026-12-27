import { readRuntimeMeta, startServerSupervisor, syncInstanceConfigFromFile } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsObject,
  type VaultRef,
  createCapcliError,
  fromEntries,
  objectValues,
  unknownArrayOf,
} from "@capcli/protocol";
import { join, sleepMs } from "@capcli/runtime";
import { busSocketPath, createBusClient, ipcErrorCode, readBusToken } from "./bus-client.wire.js";
import { readPipedStdin } from "./dispatch-timer.wire.js";
import { type SurfaceStore, readActiveRegistryJson } from "./store.wire.js";
import type { SurfaceContext, VerbResult } from "./surface.types.js";

interface VaultOps {
  readonly vaultReload: (refs: readonly VaultRef[]) => Promise<JcsObject>;
  readonly vaultSecretSet: (ref: VaultRef, secret: string) => Promise<JcsObject>;
}

async function daemonVaultOps(ctx: SurfaceContext): Promise<VaultOps | undefined> {
  const client = createBusClient({
    socketPath: busSocketPath(ctx.stateDir),
    dataDir: join(ctx.stateDir, "private", "servers", "surface"),
    ...(readBusToken(ctx.stateDir) !== undefined ? { token: readBusToken(ctx.stateDir) } : {}),
    timeoutMs: 500,
  });
  try {
    await client.health({});
  } catch {
    return undefined;
  }
  return {
    vaultReload: async (refs) => ({ ...(await client.vaultReload({ vault_refs: refs })) }),
    vaultSecretSet: async (ref, secret) => ({ ...(await client.vaultSecretSet({ vault_ref: ref, secret })) }),
  };
}

async function withIoServer<T>(store: SurfaceStore, ctx: SurfaceContext, fn: (ops: VaultOps) => Promise<T>): Promise<T> {
  if (ctx.supervisor !== undefined) return fn(ctx.supervisor);
  const daemonOps = await daemonVaultOps(ctx);
  if (daemonOps !== undefined) return fn(daemonOps);
  const config = syncInstanceConfigFromFile(store, ctx.stateDir);
  const supervisor = await startServerSupervisor({
    stateDir: ctx.stateDir,
    workspaceDir: ctx.workspaceDir,
    profile: config.profile,
    servers: [],
    spawnDefaults: true,
    spawnDefaultKinds: ["io"],
    store,
    commitSeq: () => readRuntimeMeta(store).commit_seq,
    ...(ctx.selfExe !== undefined ? { selfExe: ctx.selfExe } : {}),
  });
  try {
    let lastError: unknown;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        return await fn(supervisor);
      } catch (err) {
        lastError = err;
        if (ipcErrorCode(err) !== DiagCode.E_IO_UPSTREAM) throw err;
        await sleepMs(100);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("io-server unavailable");
  } finally {
    await supervisor.stop();
  }
}

export async function runPermitSecretReloadVerb(
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  ctx: SurfaceContext,
  target: string,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret reload requires root scope" });
  syncInstanceConfigFromFile(store, ctx.stateDir);
  const registry = readActiveRegistryJson(store);
  const refs: readonly VaultRef[] =
    target.length > 0
      ? [target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`]
      : objectValues(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  const reloaded: JcsObject = await withIoServer(store, ctx, (supervisor) => supervisor.vaultReload(refs));
  const rawEnvSourced: unknown = reloaded["env_sourced_refs"];
  const envSourced = unknownArrayOf(rawEnvSourced).filter((ref: unknown): ref is string => typeof ref === "string");
  return {
    ok: true,
    verb: "permit",
    stateModified: false,
    data: {
      reloaded_count: typeof reloaded["reloaded_count"] === "number" ? reloaded["reloaded_count"] : refs.length,
      vault_backend: typeof reloaded["vault_backend"] === "string" ? reloaded["vault_backend"] : "aes256gcm",
      env_sourced_refs: envSourced,
      sources: fromEntries(refs.map((ref) => [ref, envSourced.includes(ref) ? "env" : "vault_file"])),
    },
    nextCommand: "capcli status",
  };
}

export async function runPermitSecretSetVerb(
  store: SurfaceStore,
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
  const config = syncInstanceConfigFromFile(store, ctx.stateDir);
  const result: JcsObject =
    ctx.supervisor !== undefined
      ? await ctx.supervisor.vaultSecretSet(ref, secretValue)
      : await withIoServer(store, ctx, (supervisor) => supervisor.vaultSecretSet(ref, secretValue));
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
