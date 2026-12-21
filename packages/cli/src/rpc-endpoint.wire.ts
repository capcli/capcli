import { parseRootConfigCore } from "@capcli/protocol";
import { readEnvVar, readOptionalTextFile } from "@capcli/surface";

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const cfg = parseRootConfigCore(readOptionalTextFile(`${workspaceDir}/.capcli-root`));
  if (cfg === null) return undefined;
  if (envName !== undefined && cfg.profiles?.[envName] !== undefined) return cfg.profiles[envName];
  return cfg.endpoint;
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  return (
    nonEmpty(explicitEndpoint) ??
    nonEmpty(readEnvVar("CAPCLI_ENDPOINT")) ??
    readWorkspaceEndpoint(workspaceDir, envName) ??
    `${stateDir}/public/capcli.sock`
  );
}
