import { type JcsValue, UnimplementedError } from "@capcli/protocol";
import type { ScaffoldTargetKind } from "./surface.types";

export function renderRootConfigCore(_instanceId: string, _mirrorUri?: string, _endpoint?: string): string {
  throw new UnimplementedError("scaffold.rootConfig");
}

export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: string): string {
  throw new UnimplementedError("scaffold.workspaceManifest");
}

export function renderWorktreeTsconfigCore(_hasWorktree: boolean): string {
  throw new UnimplementedError("scaffold.tsconfig");
}

export function renderScaffoldFromCorrCore(_scrubbedPayload: JcsValue, _targetKind: ScaffoldTargetKind, _name: string): string {
  throw new UnimplementedError("scaffold.fromCorr");
}

export function renderScaffoldTargetCore(_kind: "cell" | "view" | "scenario", _name: string): string {
  throw new UnimplementedError("scaffold.target");
}
