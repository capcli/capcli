import { parseRootConfigCore } from "@capcli/protocol";
import { readOptionalTextFileValue } from "./fs.adapter.js";
import { readEnvValue } from "./runtime.adapter.js";

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const cfg = parseRootConfigCore(readOptionalTextFileValue(`${workspaceDir}/.capcli-root`));
  if (cfg === null) return undefined;
  if (envName !== undefined && cfg.profiles?.[envName] !== undefined) return cfg.profiles[envName];
  return cfg.endpoint;
}

const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);

export function resolveRemoteEndpoint(
  explicitEndpoint?: string,
  workspaceDir?: string,
  envName?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return (
    nonEmpty(explicitEndpoint) ??
    nonEmpty(env !== undefined ? env["CAPCLI_ENDPOINT"] : readEnvValue("CAPCLI_ENDPOINT")) ??
    readWorkspaceEndpoint(workspaceDir, envName)
  );
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  return resolveRemoteEndpoint(explicitEndpoint, workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
}
