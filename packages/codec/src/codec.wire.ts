import type { JcsObject } from "@capcli/protocol";
import { bindEntityPolicyCore, createCodecCore, projectSyncCore } from "./codec.core";
import type {
  DyffrCodec,
  DyffrCodecOptions,
  DyffrCryptoProvider,
  DyffrEntityPolicy,
  DyffrEntityPolicySpec,
  DyffrSyncProjection,
} from "./codec.types";

export function bindEntityPolicy(viewId: string, spec: DyffrEntityPolicySpec): DyffrEntityPolicy {
  return bindEntityPolicyCore(viewId, spec);
}

export function createCodec(policy: DyffrEntityPolicy, options?: DyffrCodecOptions): DyffrCodec {
  return createCodecCore(policy, options);
}

export function projectSync(policy: DyffrEntityPolicy, row: JcsObject, crypto: DyffrCryptoProvider): DyffrSyncProjection {
  return projectSyncCore(policy, row, crypto);
}
