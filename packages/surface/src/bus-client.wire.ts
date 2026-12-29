import type { SqlViewQueryInput } from "@capcli/engine";
import { busSocketPath, busTokenPath, readBusToken } from "@capcli/engine";
import type { VaultRef, ViewEnvelope } from "@capcli/protocol";
import { CapcliDomainError, DiagCode, createCapcliError, extractErrCode, viewEnvelopeOfQueryResultCore } from "@capcli/protocol";
import { createIpcSocketTransport, join } from "@capcli/runtime";
import type { WireClient } from "@capcli/wire";
import { createWireClient } from "@capcli/wire";

function throwIoUpstream(err: unknown, remedy: string): never {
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
    if (err instanceof CapcliDomainError) throw err;
    throwIoUpstream(err, `bus token unreadable at ${busTokenPath(stateDir)}`);
  }
  return createWireClient(
    createIpcSocketTransport({
      kernelSocketPath: busSocketPath(stateDir),
      dataDir: join(stateDir, "private", "servers", "surface"),
      ...(token !== undefined ? { token } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  );
}

function throwPeerUnavailable(err: unknown, remedy: string): never {
  const code = extractErrCode(err);
  if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM && err instanceof CapcliDomainError) throw err;
  throwIoUpstream(err, remedy);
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
