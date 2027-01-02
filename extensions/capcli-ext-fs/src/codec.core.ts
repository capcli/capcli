import { assertStrictJcs, decodeUtf8, fromEntries, utf8Bytes, validateSchemaNode } from "@capcli/protocol";
import type { JcsValue, SchemaNode } from "@capcli/protocol";
import { DiagCode } from "@capcli/protocol";
import { FsDiagError, NFS3ERR_INVAL, NFS3ERR_PERM } from "./errno.core.js";

export type CodecMode = "ro" | "rw";
export interface CodecInvalidOptions {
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

export const lenientCodecOptions: CodecOptions = { validate: (): readonly string[] => [] };

export function invalid(message: string, options: CodecInvalidOptions = {}): never {
  throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, message, { nfsStatus: NFS3ERR_INVAL, exitCode: 1, ...options });
}

export function notPermitted(message: string): never {
  throw new FsDiagError(DiagCode.E_PERMISSION_DENIED, message, { nfsStatus: NFS3ERR_PERM, exitCode: 1 });
}

export function checkedDoc<Doc>(value: unknown): Doc;
export function checkedDoc(value: unknown): unknown {
  return value;
}

export function assertValidValue(schema: SchemaNode, value: unknown, validate: SchemaValidator = validateSchemaNode): JcsValue {
  let strict: JcsValue;
  try {
    strict = assertStrictJcs(value);
  } catch (error) {
    return invalid(`value is not strict JCS: ${error instanceof Error ? error.message : String(error)}`);
  }
  const errors = validate(schema, strict);
  const first = errors[0];
  if (first !== undefined) {
    const separator = first.indexOf(": ");
    const fieldPath = separator > 0 ? first.slice(0, separator) : undefined;
    return invalid(`schema validation failed: ${errors.join("; ")}`, fieldPath === undefined ? {} : { fieldPath });
  }
  return strict;
}

type PartialHandler<K extends SchemaNode["kind"]> = (schema: Extract<SchemaNode, { readonly kind: K }>) => SchemaNode;

const partialHandlers: { readonly [K in SchemaNode["kind"]]: PartialHandler<K> } = {
  primitive: (schema) => schema,
  enum: (schema) => schema,
  literal: (schema) => schema,
  io_reply: (schema) => schema,
  opaque: (schema) => schema,
  array: (schema) => ({ ...schema, items: partialSchemaNode(schema.items) }),
  optional: (schema) => ({ ...schema, inner: partialSchemaNode(schema.inner) }),
  nullable: (schema) => ({ ...schema, inner: partialSchemaNode(schema.inner) }),
  object: (schema) => ({
    ...schema,
    properties: fromEntries(
      Object.entries(schema.properties).map(([key, property]): readonly [string, SchemaNode] => [key, partialSchemaNode(property)]),
    ),
    required: [],
  }),
};

function applyPartial<K extends SchemaNode["kind"]>(schema: Extract<SchemaNode, { readonly kind: K }>): SchemaNode {
  return partialHandlers[schema.kind](schema);
}

export function partialSchemaNode(schema: SchemaNode): SchemaNode {
  return applyPartial(schema);
}

export function decodeUtf8OrInvalid(bytes: Uint8Array): string {
  try {
    return decodeUtf8(bytes);
  } catch {
    return invalid("bytes are not valid UTF-8");
  }
}

interface CodecSpec<Doc> {
  readonly id: string;
  readonly mode: CodecMode;
  readonly encode: (input: Doc | readonly Doc[], schema: SchemaNode, validate: SchemaValidator | undefined) => Uint8Array;
  readonly decode: (bytes: Uint8Array, schema: SchemaNode, validate: SchemaValidator | undefined) => Doc;
}

export function defineCodec<Doc>(options: CodecOptions, spec: CodecSpec<Doc>): FsCodec<Doc> {
  const validate = options.validate;
  return {
    id: spec.id,
    ext: spec.id,
    mode: spec.mode,
    encode: (input, schema) => spec.encode(input, schema, validate),
    decode: (bytes, schema) => spec.decode(bytes, schema, validate),
  };
}

interface TextCodecSpec {
  readonly id: string;
  readonly render: (value: JcsValue) => string;
  readonly parse: (text: string) => unknown;
}

export function defineTextCodec<Doc>(options: CodecOptions, spec: TextCodecSpec): FsCodec<Doc> {
  return defineCodec<Doc>(options, {
    id: spec.id,
    mode: "rw",
    encode: (input, schema, validate) => {
      const text = spec.render(assertValidValue(schema, input, validate));
      return utf8Bytes(text.endsWith("\n") ? text : `${text}\n`);
    },
    decode: (bytes, schema, validate) => checkedDoc<Doc>(assertValidValue(schema, spec.parse(decodeUtf8OrInvalid(bytes)), validate)),
  });
}
