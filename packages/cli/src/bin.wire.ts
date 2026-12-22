#!/usr/bin/env bun
import { readHostUid, resolveStateDir } from "@capcli/surface";
import { runCliMain } from "./channel.wire.js";
import { registerCliEntrypointAdapter, resolveWorkspaceDirAdapter } from "./stdio.adapter.js";

registerCliEntrypointAdapter((argv, env, isTty) => {
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
  return runCliMain(argv, { workspaceDir, stateDir, storePath: `${stateDir}/private/capcli.db`, isTty, hostUid: readHostUid() });
}, true);
