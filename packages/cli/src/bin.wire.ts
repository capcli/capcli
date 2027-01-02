#!/usr/bin/env bun
import { startBin } from "@capcli/client";
import { resolveStateDir } from "@capcli/protocol";
import { currentCwd, readEnvVar, readHostUid, readProcessArgv, resolveAncestorDir, stdoutIsTty } from "@capcli/runtime";

startBin(import.meta.main, readProcessArgv(), {
  package_name: "@capcli/cli",
  run: async (argv) => {
    const { runCliMain } = await import("./channel.wire.js");
    const workspaceDir = resolveAncestorDir(currentCwd(), ".capcli-root");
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
