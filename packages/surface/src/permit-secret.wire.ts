import { readRuntimeMeta, syncInstanceConfigFromFile } from "@capcli/engine";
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
import { sleepMs } from "@capcli/runtime";
import { ipcErrorCode } from "./bus-client.wire.js";
import { readPipedStdin } from "./dispatch-timer.wire.js";
import { type ServerSupervisor, getActiveSupervisor, startServerSupervisor } from "./server-supervisor.wire.js";
import { type SurfaceStore, readActiveRegistryJson } from "./store.wire.js";
import type { SurfaceContext, VerbResult } from "./surface.types.js";

/**
 * Secret provisioning forwards to io-server over capability IPC
 * (`vault.secret_set` / `vault.reload`); surface never reads the vault key
 * or decrypts vault files. Offline (no daemon), a one-shot supervisor
 * spawns the default `__svc io` child for the single RPC.
 */
async function withIoServer<T>(store: SurfaceStore, ctx: SurfaceContext, fn: (supervisor: ServerSupervisor) => Promise<T>): Promise<T> {
  const active = getActiveSupervisor(ctx.stateDir);
  if (active !== undefined) return fn(active);
  const config = syncInstanceConfigFromFile(store, ctx.stateDir);
  const supervisor = await startServerSupervisor({
    stateDir: ctx.stateDir,
    workspaceDir: ctx.workspaceDir,
    profile: config.profile,
    servers: [],
    spawnDefaults: true,
    store,
    commitSeq: () => readRuntimeMeta(store).commit_seq,
  });
  try {
    // Wait for the io channel to accept vault RPCs.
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
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "secret set requires root scope" });
  if (ctx.mode === "remote")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "permit secret set cannot read daemon stdin over remote RPC; run locally",
      culprit: "caller",
    });
  if (target.length === 0) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "vault_ref required" });
  const secretValue = readPipedStdin();
  if (secretValue === null) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `pipe secret via stdin for ${target}` });
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  const config = syncInstanceConfigFromFile(store, ctx.stateDir);
  const active = getActiveSupervisor(ctx.stateDir);
  const result: JcsObject =
    active !== undefined
      ? await active.vaultSecretSet(ref, secretValue)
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
