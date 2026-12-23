#!/usr/bin/env bun
import { binIsTty, buildCliHelpText, readHostUid, resolveStateDir, resolveWorkspaceDir, startBinAdapter } from "@capcli/client";
import { readEnvVar } from "@capcli/runtime";
import { readProcessArgv } from "./argv.adapter.js";
import { loadRunCliMain } from "./channel-loader.adapter.js";

startBinAdapter(import.meta.main, readProcessArgv(), {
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
