import { DIAGNOSTIC_CODE_SECRET_LEAK, type JcsValue, type SchemaNode, createCapcliError } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/sdk";
import { encodeBase64PureCore } from "./sqlite-row.core";

const MIN_SECRET_SCAN_LEN = 8;

const secretForms = (sec: string): readonly string[] => {
  const escaped = JSON.stringify(sec).slice(1, -1);
  const b64 = encodeBase64PureCore(new TextEncoder().encode(sec)).replace(/=+$/, "");
  return [sec, escaped, b64];
};

export function assertNoVaultLeakCore(payloadText: string, vaultLiterals: readonly string[]): void {
  for (const sec of vaultLiterals) {
    if (sec.length < MIN_SECRET_SCAN_LEN) continue;
    if (secretForms(sec).some((form) => form.length >= MIN_SECRET_SCAN_LEN && payloadText.includes(form))) {
      throw createCapcliError(DIAGNOSTIC_CODE_SECRET_LEAK, "vault secret detected in payload", "cell");
    }
  }
}

function redactSecretsInner(value: JcsValue, schema: SchemaNode | null): JcsValue {
  if (schema === null || value === null) return value;
  if (schema.meta.secret) return "[REDACTED]";
  if (schema.kind === "optional" || schema.kind === "nullable") return redactSecretsInner(value, schema.inner);
  if (schema.kind === "array" && Array.isArray(value)) return value.map((item) => redactSecretsInner(item, schema.items));
  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        redactSecretsInner(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null),
      ]),
    );
  }
  return value;
}

const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string): JcsValue => {
  if (schema === null || value === null) return value;
  if (schema.meta.pii) {
    const h = hmacSha256Hex(seed, `${path}\0${JSON.stringify(value)}`);
    if (typeof value === "string") return `pii_${h.slice(0, 12)}`;
    if (typeof value === "number") return Number.parseInt(h.slice(0, 8), 16) % 1_000_000;
    if (typeof value === "boolean") return (Number.parseInt(h.slice(0, 2), 16) & 1) === 1;
    return value;
  }
  if (schema.kind === "optional" || schema.kind === "nullable") return synthAt(value, schema.inner, seed, path);
  if (schema.kind === "array" && Array.isArray(value)) return value.map((item, i) => synthAt(item, schema.items, seed, `${path}[${i}]`));
  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        synthAt(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null, seed, `${path}.${k}`),
      ]),
    );
  }
  return value;
};

export const synthesizePii = (value: JcsValue, schema: SchemaNode, seed: string): JcsValue => synthAt(value, schema, seed, "$");

export function assertBlobUploadPolicyCore(bytesLength: number, mime: string, allowedMime: readonly string[], maxBytes: number): void {
  if (!Number.isInteger(bytesLength) || bytesLength < 0 || bytesLength > maxBytes) {
    throw createCapcliError("E_EGRESS_OVERFLOW", `blob ${bytesLength} bytes exceeds ${maxBytes}`, "caller", bytesLength, maxBytes);
  }
  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowedMime.some((m) => m.toLowerCase() === norm))
    throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed blob mime ${mime}`, "caller");
}

export function assertBlobScopeAccessCore(blobScopes: readonly string[], requestedScope: string, strictIsolation: boolean): void {
  if (!strictIsolation || requestedScope === "*") return;
  if (!blobScopes.includes(requestedScope)) throw createCapcliError("E_SCOPE_DENIED", `blob denied for scope ${requestedScope}`, "caller");
}

export function redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue {
  return redactSecretsInner(value, schema);
}
