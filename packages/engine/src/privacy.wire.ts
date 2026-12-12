import type { JcsValue, SchemaNode } from "@capcli/protocol";
import { assertNoVaultLeakCore, redactSecretsCore, synthesizePiiCore } from "./privacy.core";

export function assertNoVaultLeak(payloadText: string, vaultLiterals: readonly string[]): void {
  assertNoVaultLeakCore(payloadText, vaultLiterals);
}

export function redactSecrets(value: JcsValue, schema: SchemaNode | null): JcsValue {
  return redactSecretsCore(value, schema);
}

export function synthesizePii(value: JcsValue, schema: SchemaNode | null, seed: string): JcsValue {
  return synthesizePiiCore(value, schema, seed);
}
