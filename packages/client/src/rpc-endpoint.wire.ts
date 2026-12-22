import { CapcliDomainError, createCapcliError, isJcsObject, parseJcs, parseRootConfigCore } from "@capcli/protocol";
import { normalizeRpcAddr } from "./addr.core.js";
import { readOptionalTextFileValue } from "./fs.adapter.js";
import { readEnvValue } from "./runtime.adapter.js";

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const cfg = parseRootConfigCore(readOptionalTextFileValue(`${workspaceDir}/.capcli-root`));
  if (cfg === null) return undefined;
  if (envName !== undefined && cfg.profiles?.[envName] !== undefined) return cfg.profiles[envName];
  return cfg.endpoint;
}

const validatedEndpoint = (raw: string, source: string): string => {
  try {
    return normalizeRpcAddr(raw, "init");
  } catch (err) {
    if (raw.startsWith("ssh://")) throw err;
    const detail = err instanceof CapcliDomainError ? err.diagnostic.remedy : String(err);
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${source}: ${detail}`, "caller");
  }
};

export function resolveRemoteEndpoint(
  explicitEndpoint?: string,
  workspaceDir?: string,
  envName?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (explicitEndpoint !== undefined && explicitEndpoint.length > 0) return validatedEndpoint(explicitEndpoint, "--rpc-addr");
  const fromEnv = env !== undefined ? env["CAPCLI_ENDPOINT"] : readEnvValue("CAPCLI_ENDPOINT");
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", "CAPCLI_ENDPOINT is empty; set a valid endpoint or unset it", "caller");
    return validatedEndpoint(fromEnv, "CAPCLI_ENDPOINT");
  }
  const fromRoot = readWorkspaceEndpoint(workspaceDir, envName);
  return fromRoot === undefined ? undefined : validatedEndpoint(fromRoot, ".capcli-root endpoint");
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const remote = resolveRemoteEndpoint(explicitEndpoint, workspaceDir, envName);
  if (remote !== undefined) return remote;
  const discovery = readOptionalTextFileValue(`${stateDir}/public/daemon.json`);
  if (discovery !== null) {
    try {
      const parsed = parseJcs(discovery);
      if (isJcsObject(parsed) && typeof parsed["endpoint"] === "string" && parsed["endpoint"].length > 0)
        return validatedEndpoint(parsed["endpoint"], "daemon discovery endpoint");
    } catch {
      void 0;
    }
  }
  return `${stateDir}/public/capcli.sock`;
}
