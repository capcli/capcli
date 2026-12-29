import { assertStrictJcs, decodeUtf8, utf8Bytes, validateSchemaNode } from "@capcli/protocol";
import type { JcsValue, SchemaNode } from "@capcli/protocol";
import type { CodecErrno, CodecErrorOptions, CodecMode, CodecOptions, FsCodec, SchemaValidator } from "./codec.types.js";

export class CodecError extends Error {
  readonly code: CodecErrno;
  readonly fieldPath: string | undefined;
  readonly line: number | undefined;

  constructor(code: CodecErrno, message: string, options: CodecErrorOptions = {}) {
    super(message);
    this.name = "CodecError";
    this.code = code;
    this.fieldPath = options.fieldPath;
    this.line = options.line;
  }
}

export const defaultSchemaValidator: SchemaValidator = validateSchemaNode;

export function invalid(message: string, options: CodecErrorOptions = {}): never {
  throw new CodecError("EINVAL", message, options);
}

export function notPermitted(message: string): never {
  throw new CodecError("EPERM", message);
}

export function checkedDoc<Doc>(value: unknown): Doc;
export function checkedDoc(value: unknown): unknown {
  return value;
}

export function assertValidValue(schema: SchemaNode, value: unknown, validate: SchemaValidator = defaultSchemaValidator): JcsValue {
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
  object: (schema) => {
    const properties: Record<string, SchemaNode> = {};
    for (const [key, property] of Object.entries(schema.properties)) properties[key] = partialSchemaNode(property);
    return { ...schema, properties, required: [] };
  },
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
