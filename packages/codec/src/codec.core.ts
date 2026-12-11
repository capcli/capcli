import { UnimplementedError } from "@capcli/protocol";
import type { JcsObject } from "@capcli/protocol";
import type {
  DyffrCodec,
  DyffrCodecOptions,
  DyffrCryptoProvider,
  DyffrEntityPolicy,
  DyffrEntityPolicySpec,
  DyffrSyncProjection,
} from "./codec.types";

export function bindEntityPolicyCore(_viewId: string, _spec: DyffrEntityPolicySpec): DyffrEntityPolicy {
  throw new UnimplementedError("dyffrCodec.bindEntityPolicy");
}

export function createCodecCore(_policy: DyffrEntityPolicy, _options?: DyffrCodecOptions): DyffrCodec {
  throw new UnimplementedError("dyffrCodec.createCodec");
}

export function projectSyncCore(_policy: DyffrEntityPolicy, _row: JcsObject, _crypto: DyffrCryptoProvider): DyffrSyncProjection {
  throw new UnimplementedError("dyffrCodec.projectSync");
}
