import { type SchemaDef, type SchemaPrimitiveKind, UnimplementedError } from "@capcli/contracts";
import type { SchemaCompositeArg } from "./builder.types";

export function createSchemaNodeCore<TOutput>(_primitive: SchemaPrimitiveKind): SchemaDef<TOutput> {
  throw new UnimplementedError("schema.primitive");
}

export function createSchemaCompositeCore<TOutput>(_kind: string, _arg: SchemaCompositeArg): SchemaDef<TOutput> {
  throw new UnimplementedError("schema.composite");
}
