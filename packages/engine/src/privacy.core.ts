import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/contracts";

export function assertNoVaultLeakCore(_payloadText: string, _vaultLiterals: readonly string[]): void {
  throw new UnimplementedError("privacy.assertNoVaultLeak");
}

export function redactSecretsCore(_value: JcsValue, _schema: SchemaNode | null): JcsValue {
  throw new UnimplementedError("privacy.redactSecrets");
}

export function synthesizePiiCore(_value: JcsValue, _schema: SchemaNode | null, _seed: string): JcsValue {
  throw new UnimplementedError("privacy.synthesizePii");
}

export function assertBlobUploadPolicyCore(_bytesLength: number, _mime: string, _allowedMime: readonly string[], _maxBytes: number): void {
  throw new UnimplementedError("blobs.assertPolicy");
}

export function assertBlobScopeAccessCore(_blobScopes: readonly string[], _requestedScope: string, _strictIsolation: boolean): void {
  throw new UnimplementedError("blobs.assertScopeAccess");
}
