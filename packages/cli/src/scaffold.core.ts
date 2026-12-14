import {
  DEFAULT_SYSTEM_BLOBS,
  FROZEN_LIMITS,
  type JcsValue,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  UnimplementedError,
} from "@capcli/protocol";

export function renderRootConfigCore(_instanceId: string, _mirrorUri?: string, _endpoint?: string): string {
  throw new UnimplementedError("scaffold.rootConfig");
}

export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: string): string {
  throw new UnimplementedError("scaffold.workspaceManifest");
}

export function renderWorktreeTsconfigCore(): string {
  throw new UnimplementedError("scaffold.tsconfig");
}

export function renderScaffoldFromCorrCore(_scrubbedPayload: JcsValue, _targetKind: ScaffoldTargetKind, _name: string): string {
  throw new UnimplementedError("scaffold.fromCorr");
}

export function renderScaffoldTargetCore(_kind: "cell" | "view" | "scenario", _name: string): string {
  throw new UnimplementedError("scaffold.target");
}

export function renderInstanceConfigCore(env: RuntimeEnv): string {
  return JSON.stringify(
    {
      env,
      mirror_sync: false,
      topology_mode: "standalone",
      journal_archive_mode: "disabled",
      sim: { mode: "mock" },
      endpoints: {},
      vault: { backend: "env_or_host_store" },
      max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
    },
    null,
    2,
  );
}

export function parseSystemBlobPolicyCore(_manifestJson: string | null): {
  readonly maxUploadBytes: number;
  readonly allowedMime: readonly string[];
  readonly strictBlobIsolation: boolean;
} {
  if (_manifestJson === null)
    return {
      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
      allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime,
      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
    };
  throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
}
