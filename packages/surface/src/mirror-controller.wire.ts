import { type MirrorBinding, type MirrorTarget, type S3Deps, readS3CredentialsFromEnv } from "@capcli/engine";
import { type CaughtFailure, DiagCode, type MirrorLease } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";

export interface MirrorController {
  readonly lease: () => MirrorLease | undefined;
  readonly failure: () => CaughtFailure | undefined;
  readonly setLease: (lease: MirrorLease) => void;
  readonly adoptLease: (lease: MirrorLease | undefined) => void;
  readonly recordFailure: (failure: CaughtFailure) => void;
  readonly s3Deps: () => S3Deps;
  readonly target: (mirrorUri: string) => MirrorTarget;
  readonly activeMirror: (mirrorUri: string | undefined) => MirrorBinding | undefined;
  readonly hasFatalFailure: () => boolean;
}

export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
  if (failure === undefined || failure.kind !== "capcli") return false;
  return failure.diagnostic.code === DiagCode.E_MIRROR_FENCED || failure.diagnostic.code === DiagCode.E_MIRROR_IO;
}

/** Standalone S3 deps for one-shot mirror calls (init seed, restore push, boot claim). */
export function createS3Deps(): S3Deps {
  return { credentials: readS3CredentialsFromEnv(), nowMs };
}

export function createMirrorController(initialLease: MirrorLease | undefined): MirrorController {
  const state: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined; s3: S3Deps | undefined } = {
    lease: initialLease,
    failure: undefined,
    s3: undefined,
  };
  const s3Deps = (): S3Deps => {
    if (state.s3 === undefined) state.s3 = createS3Deps();
    return state.s3;
  };
  return {
    lease: () => state.lease,
    failure: () => state.failure,
    setLease: (lease) => {
      state.lease = lease;
    },
    adoptLease: (lease) => {
      if (lease !== undefined) state.lease = lease;
    },
    recordFailure: (failure) => {
      state.failure = failure;
    },
    s3Deps,
    target: (mirrorUri) => ({ config: { uri: mirrorUri }, s3: s3Deps() }),
    activeMirror: (mirrorUri) =>
      mirrorUri !== undefined && state.lease !== undefined ? { config: { uri: mirrorUri }, lease: state.lease, s3: s3Deps() } : undefined,
    hasFatalFailure: () => isFatalMirrorFailure(state.failure),
  };
}
