import type { JcsValue } from "./wire.types.js";

export type SchemaPrimitiveKind = "string" | "int" | "number" | "boolean";

/** Phantom brand: only the SDK `int()` constructor mints an `Int`. */
export type Int = number & { readonly __capcliIntBrand: "int" };

export type SchemaLiteral = string | number | boolean;

/** Static passthrough tags (`.meta(k, v)`): written verbatim into registry data, zero kernel semantics. */
export type SchemaMetaMap = Readonly<Record<string, string | number | boolean>>;

export interface SchemaMeta {
  readonly pii?: boolean | undefined;
  readonly secret?: boolean | undefined;
  readonly volatile?: boolean | undefined;
  readonly noise?: boolean | undefined;
  readonly indexed?: boolean | undefined;
  readonly refCell?: string | undefined;
  readonly doc?: string | undefined;
  readonly tags?: SchemaMetaMap | undefined;
}

export type SchemaNode =
  | { readonly kind: "primitive"; readonly primitive: SchemaPrimitiveKind; readonly meta: SchemaMeta }
  | { readonly kind: "enum"; readonly values: readonly [SchemaLiteral, ...SchemaLiteral[]]; readonly meta: SchemaMeta }
  | { readonly kind: "literal"; readonly value: SchemaLiteral; readonly meta: SchemaMeta }
  | { readonly kind: "array"; readonly items: SchemaNode; readonly meta: SchemaMeta }
  | {
      readonly kind: "object";
      readonly properties: Readonly<Record<string, SchemaNode>>;
      readonly required: readonly string[];
      readonly additionalProperties: false;
      readonly meta: SchemaMeta;
    }
  | { readonly kind: "optional"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
  | { readonly kind: "nullable"; readonly inner: SchemaNode; readonly meta: SchemaMeta }
  | { readonly kind: "io_reply"; readonly resource: string; readonly op: string; readonly meta: SchemaMeta }
  /** Bounded JCS object blob (`s.opaque()`): data-defined shape, banned from SQL projection and view_fence. */
  | { readonly kind: "opaque"; readonly meta: SchemaMeta };

export interface SchemaDef<TOutput = JcsValue> {
  readonly node: SchemaNode;
  readonly _infer?: (() => TOutput) | undefined;
  readonly optional: () => SchemaDef<TOutput | undefined>;
  readonly nullable: () => SchemaDef<TOutput | null>;
  readonly index: () => SchemaDef<TOutput>;
  readonly pii: () => SchemaDef<TOutput>;
  readonly secret: () => SchemaDef<TOutput>;
  readonly volatile: () => SchemaDef<TOutput>;
  readonly noise: () => SchemaDef<TOutput>;
  readonly doc: (text: string) => SchemaDef<TOutput>;
  readonly meta: (key: string, value: string | number | boolean) => SchemaDef<TOutput>;
}

export type InferSchema<TSchema> = TSchema extends SchemaDef<infer TOutput> ? TOutput : never;
