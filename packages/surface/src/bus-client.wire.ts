import { type SqlViewQueryInput, busSocketPath, busTokenPath, readBusToken } from "@capcli/engine";
import {
  CapcliDomainError,
  DiagCode,
  type VaultRef,
  type ViewEnvelope,
  createCapcliError,
  extractErrCode,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { createIpcSocketTransport, joinPath } from "@capcli/runtime";
import { type WireClient, createWireClient } from "@capcli/wire";

function throwPeerUnavailable(err: unknown, remedy: string, rethrowDomain = false): never {
  const code = extractErrCode(err);
  if (err instanceof CapcliDomainError && (rethrowDomain || (code !== undefined && code !== DiagCode.E_IO_UPSTREAM))) throw err;
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `${remedy}: ${err instanceof Error ? err.message : String(err)}; run capcli up`,
    culprit: "engine",
    retryable: true,
  });
}

export function createSurfaceBusClient(stateDir: string, timeoutMs?: number): WireClient {
  let token: string | undefined;
  try {
    token = readBusToken(stateDir);
  } catch (err) {
    throwPeerUnavailable(err, `bus token unreadable at ${busTokenPath(stateDir)}`, true);
  }
  return createWireClient(
    createIpcSocketTransport({
      kernelSocketPath: busSocketPath(stateDir),
      dataDir: joinPath(stateDir, "private", "servers", "surface"),
      ...(token !== undefined ? { token } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  );
}

export function createBusVaultCheck(stateDir: string): (refs: readonly VaultRef[]) => Promise<void> {
  return async (refs) => {
    try {
      await createSurfaceBusClient(stateDir).vaultCheck({ vault_refs: refs });
    } catch (err) {
      throwPeerUnavailable(err, "vault.check via the io peer is unavailable");
    }
  };
}

export async function sqlViewQueryViaBus(stateDir: string, input: SqlViewQueryInput): Promise<ViewEnvelope> {
  let result: Awaited<ReturnType<WireClient["queryRoute"]>>;
  try {
    const { def, ...rest } = input;
    result = await createSurfaceBusClient(stateDir).queryRoute({
      provider: "sql_view",
      view: def.id,
      def,
      ...rest,
    });
  } catch (err) {
    throwPeerUnavailable(err, `sql_view peer unavailable for view ${input.def.id} under profile isolated`);
  }
  return viewEnvelopeOfQueryResultCore(
    result,
    `sql_view peer returned a view envelope without view_sha256/result_sha256 for view ${input.def.id}; run capcli up`,
  );
}
