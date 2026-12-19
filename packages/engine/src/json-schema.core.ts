import { type SchemaNode, UnimplementedError } from "@capcli/protocol";

export function validateSchemaNodeCore(_node: SchemaNode, _value: unknown): readonly string[] {
  throw new UnimplementedError("jsonSchema.validateNode");
}
