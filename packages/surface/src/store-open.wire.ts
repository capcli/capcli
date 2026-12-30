import { type EngineStore, openEngineStore } from "@capcli/engine";
import type { RuntimeEnv } from "@capcli/protocol";
import type { SurfaceContext } from "./surface.types.js";

export const openExistingStore = (ctx: SurfaceContext, env?: RuntimeEnv): EngineStore =>
  openEngineStore(ctx.storePath, {
    kind: "existing",
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    ...(env !== undefined ? { requestedEnv: env } : {}),
  });

export const openReadonlyStore = (ctx: SurfaceContext, allowDrift = false): EngineStore =>
  openEngineStore(ctx.storePath, {
    kind: "readonly",
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    ...(allowDrift ? { allowDrift: true } : {}),
  });
