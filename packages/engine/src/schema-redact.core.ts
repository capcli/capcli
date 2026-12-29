import { type JcsValue, type SchemaNode, type SecretLeakConfidence, mapValueWithSchemaCore } from "@capcli/protocol";

export function secretLeakConfidenceOfReasonCore(reason: string): SecretLeakConfidence | null {
  if (reason.includes("confidence=high")) return "high";
  if (reason.includes("confidence=low")) return "low";
  return null;
}

export function redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue {
  return mapValueWithSchemaCore(value, schema, (_value, node, unwrapped) =>
    node.meta.secret || unwrapped.meta.secret ? "[REDACTED]" : undefined,
  );
}
