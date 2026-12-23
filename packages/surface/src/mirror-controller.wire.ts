import type { CaughtFailure } from "@capcli/client";
import { DiagCode } from "@capcli/protocol";
import type { MirrorConfig, MirrorLease } from "@capcli/protocol";

export interface MirrorController {
  readonly lease: () => MirrorLease | undefined;
  readonly failure: () => CaughtFailure | undefined;
  readonly setLease: (lease: MirrorLease) => void;
  readonly adoptLease: (lease: MirrorLease | undefined) => void;
  readonly recordFailure: (failure: CaughtFailure) => void;
  readonly activeMirror: (mirrorUri: string | undefined) => { readonly config: MirrorConfig; readonly lease: MirrorLease } | undefined;
  readonly hasFatalFailure: () => boolean;
}

export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
  if (failure === undefined || failure.kind !== "capcli") return false;
  return failure.diagnostic.code === DiagCode.E_MIRROR_FENCED || failure.diagnostic.code === DiagCode.E_MIRROR_IO;
}

export function createMirrorController(initialLease: MirrorLease | undefined): MirrorController {
  const state: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
    lease: initialLease,
    failure: undefined,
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
    activeMirror: (mirrorUri) =>
      mirrorUri !== undefined && state.lease !== undefined ? { config: { uri: mirrorUri }, lease: state.lease } : undefined,
    hasFatalFailure: () => isFatalMirrorFailure(state.failure),
  };
}
