import { type SchemaNode, UnimplementedError } from "@capcli/contracts";

export function validateSchemaNodeCore(_node: SchemaNode, _value: unknown): readonly string[] {
  throw new UnimplementedError("jsonSchema.validateNode");
}
