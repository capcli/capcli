import { assertMirrorUriCore } from "./args.core.js";
import { readOptionalTextFileAdapter } from "./fs.adapter.js";
import {
  newTraceIdAdapter,
  nowMsCliAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerShutdownHookAdapter,
} from "./runtime.adapter.js";
import { resolveMirrorUriCore } from "./surface-policy.core.js";

export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
  const chosen = resolveMirrorUriCore(
    explicitMirror,
    readEnvVarAdapter("CAPCLI_MIRROR"),
    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
  );
  return chosen === undefined ? undefined : assertMirrorUriCore(chosen);
}

export const newTraceId = (): string => newTraceIdAdapter();
export const nowMsCli = (): number => nowMsCliAdapter();
export const readEnvMap = (): Readonly<Record<string, string | undefined>> => readEnvMapAdapter();
export const readEnvVar = (name: string): string | undefined => readEnvVarAdapter(name);
export const readHostUid = (): number | undefined => readHostUidAdapter();
export const registerShutdownHook = (onSignal: () => Promise<void>): (() => void) => registerShutdownHookAdapter(onSignal);
