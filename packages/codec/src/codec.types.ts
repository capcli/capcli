import type { JcsObject } from "@capcli/protocol";

export interface DyffrEntityPolicySpec {
  readonly key: string;
  readonly fenceFields?: readonly string[] | undefined;
}

export interface DyffrEntityPolicy {
  readonly viewId: string;
  readonly keyColumn: string;
  readonly fenceFields: readonly string[];
}

export type DyffrCryptoAlgorithm = "hmac-sha256";

export interface DyffrCryptoProvider {
  readonly algorithm?: DyffrCryptoAlgorithm | undefined;
  readonly hmac: (value: string) => string;
}

export interface DyffrCodecOptions {
  readonly crypto?: DyffrCryptoProvider | undefined;
  readonly maxRowTokens?: number | undefined;
}

export type DyffrFrameOp = "=" | "=:" | "+" | "~" | "-" | ">" | "<" | "..." | "!big";

export interface DyffrFrameHeader {
  readonly scope: string;
  readonly state: string;
  readonly cas: string;
  readonly viewSig?: string | undefined;
}

export interface DyffrSyncProjection {
  readonly viewId: string;
  readonly key: string;
  readonly row: JcsObject;
  readonly op: DyffrFrameOp;
}

export interface DyffrCodec {
  readonly policy: DyffrEntityPolicy;
  readonly formatHeader: (header: DyffrFrameHeader) => string;
  readonly parseHeader: (header: string) => DyffrFrameHeader;
  readonly encodeFrame: (op: DyffrFrameOp, row: JcsObject) => string;
  readonly decodeFrame: (frame: string) => JcsObject;
}
