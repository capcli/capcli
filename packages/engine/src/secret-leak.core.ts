import {
  type JcsValue,
  type SchemaNode,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  objectFields,
  unwrapSchema,
} from "@capcli/protocol";

/**
 * Schema-based secret redaction for the kernel. The kernel holds no vault
 * material: literal vault-secret scanning lives in io-server behind the
 * vault.scan RPC (injected into dispatch as a callback seam).
 */

export type SecretLeakConfidence = "high" | "low";

export function secretLeakConfidenceOfReasonCore(reason: string): SecretLeakConfidence | null {
  if (reason.includes("confidence=high")) return "high";
  if (reason.includes("confidence=low")) return "low";
  return null;
}

function redactSecretsInner(value: JcsValue, schema: SchemaNode | null): JcsValue {
  if (schema === null || value === null) return value;
  const unwrapped = unwrapSchema(schema);
  if (schema.meta.secret || unwrapped.meta.secret) return "[REDACTED]";
  if (unwrapped.kind === "array" && isArrayOf(value)) return value.map((item) => redactSecretsInner(item, unwrapped.items));
  if (unwrapped.kind === "object" && isJcsObject(value)) {
    const fields = objectFields(schema);
    return fromEntries(
      objectEntries(value).map(([k, v]) => [k, redactSecretsInner(v, Object.hasOwn(fields, k) ? (fields[k] ?? null) : null)]),
    );
  }
  return value;
}

export function redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue {
  return redactSecretsInner(value, schema);
}
