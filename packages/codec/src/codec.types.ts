import type { CompiledEntityPolicy, EntityRecord, FieldsRegistry, FramePayload, ParsedToken } from "@dyffr/contracts";

export interface SyncViewOptions {
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly format?: "compact" | "json" | "human" | undefined;
  readonly repairPrefix?: string | undefined;
}

export interface CodecInstance<E extends EntityRecord = EntityRecord> {
  readonly policy: CompiledEntityPolicy<E>;
  readonly schemaHash: string;
  hashState(version: number, entities: readonly E[]): string;
  frame(input: {
    readonly scope: string;
    readonly prev: {
      readonly state: string;
      readonly cas: string;
      readonly entities: readonly E[];
      readonly viewSig: string | null;
      readonly fieldsRegistry: FieldsRegistry;
    } | null;
    readonly curr: { readonly state: string; readonly cas: string; readonly entities: readonly E[] };
    readonly view: SyncViewOptions;
    readonly forceSnapshot: boolean;
    readonly hasAttestation: boolean;
  }): FramePayload;
  tryFrameUnchanged(input: {
    readonly scope: string;
    readonly since: ParsedToken;
    readonly currState: string;
    readonly currCas: string;
    readonly view: SyncViewOptions;
  }): FramePayload | null;
}
