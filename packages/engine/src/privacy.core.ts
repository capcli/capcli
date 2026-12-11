import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/protocol";
import type { BlobRow } from "./store.types";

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

export function putBlobCore(_bytesLength: number, _mime: string, _allowedMime: readonly string[], _maxBytes: number): string {
  throw new UnimplementedError("blobs.put");
}

export function getBlobCore(_scopeKey: string, _sha256: string, _strictIsolation: boolean): BlobRow | null {
  throw new UnimplementedError("blobs.get");
}
