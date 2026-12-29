import type { JcsValue, SchemaNode } from "@capcli/protocol";

export type CodecMode = "ro" | "rw";
export type CodecErrno = "EINVAL" | "EPERM";

export interface CodecErrorOptions {
  readonly fieldPath?: string | undefined;
  readonly line?: number | undefined;
}

export type SchemaValidator = (schema: SchemaNode, value: JcsValue) => readonly string[];

export interface CodecOptions {
  readonly validate?: SchemaValidator | undefined;
  readonly strictCanonical?: boolean | undefined;
}

export interface FsCodec<Doc = unknown> {
  readonly id: string;
  readonly ext: string;
  readonly mode: CodecMode;
  encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array;
  decode?(bytes: Uint8Array, schema: SchemaNode): Doc | readonly Doc[];
  diffKey?(row: Doc): string;
}
