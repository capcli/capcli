#!/usr/bin/env bun
import { binIsTty, startBin } from "@capcli/client";
import { buildCliHelpText, resolveStateDir } from "@capcli/protocol";
import { readEnvVar, readHostUid, resolveWorkspaceDir } from "@capcli/runtime";
import { readProcessArgv } from "./argv.adapter.js";
import { loadRunCliMain } from "./channel-loader.adapter.js";

startBin(import.meta.main, readProcessArgv(), {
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
