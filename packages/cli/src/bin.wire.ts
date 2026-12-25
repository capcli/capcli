#!/usr/bin/env bun
import { buildCliHelpText, startBin } from "@capcli/client";
import { resolveStateDir } from "@capcli/protocol";
import { readEnvVar, readHostUid, resolveWorkspaceDir, stdoutIsTty } from "@capcli/runtime";
import { readProcessArgv } from "./argv.adapter.js";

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
