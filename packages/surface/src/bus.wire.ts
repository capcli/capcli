import {
  type EngineExecDeps,
  type EngineStore,
  type MirrorBinding,
  type ServerSupervisor,
  type SqlViewQueryInput,
  authenticatePermit,
  busSocketPath,
  busTokenPath,
  inspectPermitRow,
  narrowScopeKey,
  openEngineStore,
  readBusToken,
  readInstanceConfig,
  withReadonlyViewDb,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  DiagCode,
  type PermitSummary,
  type QueryRouteResult,
  type RuntimeEnv,
  type SharedCommandOptions,
  type VaultRef,
  type ViewEnvelope,
  extractErrCode,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { afterMs, createIpcSocketTransport, joinPath, nowMs, readFdText, stdinIsTty, writeStderrText } from "@capcli/runtime";
import { executeViewQuery } from "@capcli/sql-view-server";
import { type WireClient, createIpcFrameCodec, createWireClient } from "@capcli/wire";
import { fail } from "./policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

function throwPeerUnavailable(err: unknown, remedy: string, rethrowDomain = false): never {
  const code = extractErrCode(err);
  if (err instanceof CapcliDomainError && (rethrowDomain || (code !== undefined && code !== DiagCode.E_IO_UPSTREAM))) throw err;
  fail(DiagCode.E_IO_UPSTREAM, `${remedy}: ${err instanceof Error ? err.message : String(err)}; run capcli up`, {
    culprit: "engine",
    retryable: true,
  });
}

export function createSurfaceBusClient(state_dir: string, timeoutMs?: number): WireClient {
  let token: string | undefined;
  try {
    token = readBusToken(state_dir);
  } catch (err) {
    throwPeerUnavailable(err, `bus token unreadable at ${busTokenPath(state_dir)}`, true);
  }
  return createWireClient(
    createIpcSocketTransport({
      codec: createIpcFrameCodec(),
      kernelSocketPath: busSocketPath(state_dir),
      dataDir: joinPath(state_dir, "private", "servers", "surface"),
      ...(token !== undefined ? { token } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  );
}

export function createBusVaultCheck(state_dir: string): (refs: readonly VaultRef[]) => Promise<void> {
  return async (refs) => {
    try {
      await createSurfaceBusClient(state_dir).vault_check({ vault_refs: refs });
    } catch (err) {
      throwPeerUnavailable(err, "vault.check via the io peer is unavailable");
    }
  };
}

export async function sqlViewQueryViaBus(state_dir: string, input: SqlViewQueryInput): Promise<ViewEnvelope> {
  let result: QueryRouteResult;
  try {
    const { def, ...rest } = input;
    result = await createSurfaceBusClient(state_dir).query_route({ provider: "sql_view", view: def.id, def, ...rest });
  } catch (err) {
    throwPeerUnavailable(err, `sql_view peer unavailable for view ${input.def.id} under profile isolated`);
  }
  return viewEnvelopeOfQueryResultCore(
    result,
    `sql_view peer returned a view envelope without view_sha256/result_sha256 for view ${input.def.id}; run capcli up`,
  );
}

export function resolveRequestPermit(store: EngineStore, ctx: SurfaceContext, opts: SharedCommandOptions): AuthenticatedPermit {
  if (ctx.pre_auth !== undefined) return ctx.pre_auth;
  return authenticatePermit(store, { bearer_token: opts.permit ?? ctx.permit_token, host_uid: ctx.host_uid }, nowMs());
}

export function resolveScopedPermit(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: SharedCommandOptions,
): { readonly auth: AuthenticatedPermit; readonly scope_key: string } {
  const auth = resolveRequestPermit(store, ctx, opts);
  return { auth, scope_key: narrowScopeKey(auth.scope_key, opts.scope_key) };
}

export function authorizePermitInspect(store: EngineStore, auth: AuthenticatedPermit, permitId: string): PermitSummary {
  if (permitId !== auth.id && auth.principal !== "human") {
    fail(DiagCode.E_PERMISSION_DENIED, `permit ${permitId} inspection requires human principal`);
  }
  const found = inspectPermitRow(store, permitId);
  if (found === null) fail(DiagCode.E_CONTRACT_VIOLATION, `permit ${permitId} not found`);
  if (permitId !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) {
    fail(DiagCode.E_SCOPE_DENIED, `permit ${permitId} outside scope`);
  }
  return found;
}

export function readPipedStdin(): string | null {
  if (stdinIsTty()) return null;
  return readFdText(0).trimEnd() || null;
}

export function scheduleAfterReply(fn: () => Promise<void> | void): void {
  afterMs(0, () => {
    void Promise.resolve()
      .then(fn)
      .catch((err: unknown) => {
        writeStderrText(`${err instanceof Error ? err.message : String(err)}\n`);
      });
  });
}

export const openExistingStore = (ctx: SurfaceContext, env?: RuntimeEnv): EngineStore =>
  openEngineStore(ctx.store_path, {
    kind: "existing",
    workspace_dir: ctx.workspace_dir,
    state_dir: ctx.state_dir,
    ...(env !== undefined ? { requested_env: env } : {}),
  });

export const openReadonlyStore = (ctx: SurfaceContext, allowDrift = false): EngineStore =>
  openEngineStore(ctx.store_path, {
    kind: "readonly",
    workspace_dir: ctx.workspace_dir,
    state_dir: ctx.state_dir,
    ...(allowDrift ? { allow_drift: true } : {}),
  });

export function engineOptionsFor(
  store: EngineStore,
  state_dir: string,
  supervisor?: ServerSupervisor,
  mirror?: MirrorBinding,
): EngineExecDeps {
  const profile = supervisor?.profile ?? readInstanceConfig(store).profile;
  const vault_scan = async (text: string) => {
    if (supervisor !== undefined) return supervisor.vault_scan(text);
    return createSurfaceBusClient(state_dir).vault_scan({ text });
  };
  const sqlViewQuery = async (input: SqlViewQueryInput) => {
    if (profile === "isolated") {
      if (supervisor !== undefined) return supervisor.sql_view_query(input);
      return sqlViewQueryViaBus(state_dir, input);
    }
    return withReadonlyViewDb(store, (db) => executeViewQuery(db, input.def, input));
  };
  if (profile === "isolated")
    return { mode: "isolated", mirror: mirror ?? null, vault_scan, sql_view_query: sqlViewQuery, require_vault_scan: false };
  return { mode: "embedded", mirror: mirror ?? null, vault_scan, sql_view_query: sqlViewQuery, require_vault_scan: false };
}
