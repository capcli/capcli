import { createRequire } from "node:module";
import type { ExitCode } from "@capcli/protocol";
import type { RemoteClientContext } from "./shell.types.js";

type RunRemoteMain = (argv: readonly string[], ctx: RemoteClientContext) => Promise<ExitCode>;

const requireRemote: (spec: string) => { readonly runRemoteMain: RunRemoteMain } = createRequire(import.meta.url);
const requireRuntime: (spec: string) => { readonly resolveWorkspaceDir: (startDir?: string) => string } = createRequire(import.meta.url);

export function loadRunRemoteMain(): RunRemoteMain {
  return requireRemote("./remote-main.wire.js").runRemoteMain;
}

export function loadResolveWorkspaceDir(): (startDir?: string) => string {
  return requireRuntime("@capcli/runtime").resolveWorkspaceDir;
}
