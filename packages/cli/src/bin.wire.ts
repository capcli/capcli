#!/usr/bin/env bun
import { buildCliHelpText, startBin } from "@capcli/client";
import { resolveStateDir } from "@capcli/protocol";
import { readEnvVar, readHostUid, readProcessArgv, resolveWorkspaceDir, stdoutIsTty } from "@capcli/runtime";

startBin(import.meta.main, readProcessArgv(), {
  packageName: "@capcli/cli",
  helpText: buildCliHelpText,
  run: async (argv) => {
    const { runCliMain } = await import("./channel.wire.js");
    const workspaceDir = resolveWorkspaceDir();
    const stateDir = resolveStateDir(readEnvVar("CAPCLI_STATE_DIR"), workspaceDir);
    return runCliMain(argv, {
      mode: "local",
      workspaceDir,
      stateDir,
      storePath: `${stateDir}/private/capcli.db`,
      isTty: stdoutIsTty(),
      hostUid: readHostUid(),
    });
  },
});
