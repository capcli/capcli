import type { JsonObject } from "@dyffr/contracts";
import type { CompiledEntityPolicy, CryptoProvider, EntityPolicyConfig, EntityRecord, ParsedToken } from "@dyffr/contracts";
import type { CodecInstance, SyncViewOptions } from "./codec.types";

export function bindEntityPolicy<E extends EntityRecord = EntityRecord>(
  viewId: string,
  config: EntityPolicyConfig<E>,
): CompiledEntityPolicy<E> {
  return { viewId, config };
}

export function createCodec<E extends EntityRecord = EntityRecord>(
  policy: CompiledEntityPolicy<E>,
  _opts?: { readonly crypto?: CryptoProvider },
): CodecInstance<E> {
  return {
    policy,
    schemaHash: "scaffold-schema-hash",
    hashState: (_version, entities) => `scaffold:${entities.length}`,
    frame: (input) => ({
      kind: input.forceSnapshot ? "snapshot" : "delta",
      token: null,
      text: "",
      json: "{}",
      envelope: { scope: input.scope, state: input.curr.state, cas: input.curr.cas },
      sliceEntities: [],
      renderEntities: [...input.curr.entities],
    }),
    tryFrameUnchanged: (input: {
      readonly scope: string;
      readonly since: ParsedToken;
      readonly currState: string;
      readonly currCas: string;
      readonly view: SyncViewOptions;
    }) => ({
      kind: "unchanged",
      token: input.since.state,
      text: "",
      json: "{}",
      envelope: { scope: input.scope, state: input.currState, cas: input.currCas },
      sliceEntities: [],
      renderEntities: [],
    }),
  };
}

export function computeScope(
  version: number,
  viewId: string,
  _filters: JsonObject,
  authz: { readonly principal: string; readonly scope: string },
  schemaHash: string,
): string {
  return `v${version}:${viewId}:${authz.scope}:${schemaHash}`;
}
