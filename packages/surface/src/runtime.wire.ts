import { assertMirrorUri } from "@capcli/protocol";
import { readEnvVar, readOptionalTextFile } from "@capcli/runtime";
import { resolveMirrorUriCore } from "./surface-policy.core.js";

export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
  const chosen = resolveMirrorUriCore(explicitMirror, readEnvVar("CAPCLI_MIRROR"), readOptionalTextFile(`${workspaceDir}/.capcli-root`));
  return chosen === undefined ? undefined : assertMirrorUri(chosen);
}
