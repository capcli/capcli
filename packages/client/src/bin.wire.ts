#!/usr/bin/env bun
import { runRemoteMain } from "./remote-main.wire.js";
import { registerCliEntrypoint, resolveWorkspaceDir } from "./stdio.adapter.js";

registerCliEntrypoint((argv, env, isTty) => runRemoteMain(argv, { workspaceDir: resolveWorkspaceDir(), isTty, env }), true);
