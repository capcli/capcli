#!/usr/bin/env bun
import { binIsTty, startBinAdapter } from "@capcli/client";
import { buildCliHelpText, resolveStateDir } from "@capcli/protocol";
import { readHostUid, resolveWorkspaceDir } from "@capcli/runtime";
import { readEnvVar } from "@capcli/runtime";
import { loadRunCliMain } from "./channel-loader.adapter.js";

startBinAdapter(import.meta.main, process.argv.slice(2), {
  packageName: "@capcli/cli",
  helpText: buildCliHelpText,
  run: async (argv) => {
    const runCliMain = loadRunCliMain();
    const workspaceDir = resolveWorkspaceDir();
    const stateDir = resolveStateDir(readEnvVar("CAPCLI_STATE_DIR"), workspaceDir);
    return runCliMain(argv, {
      workspaceDir,
      stateDir,
      storePath: `${stateDir}/private/capcli.db`,
      isTty: binIsTty(),
      hostUid: readHostUid(),
    });
  },
});

export function registerCliEntrypoint(
  argv: readonly string[],
  runner: (
    argv: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    isTty: boolean,
  ) => Promise<import("@capcli/protocol").ExitCode>,
  force = false,
): void {
  if ((force || import.meta.path.includes("$bunfs")) && process.env["BUN_BE_BUN"] !== "1") {
    void runner(argv, process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}
