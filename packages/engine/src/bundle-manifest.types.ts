export interface BundleManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BundleManifestV2 {
  readonly version: 2;
  readonly bundle_sha256: string;
  readonly registry_sha256: string;
  readonly contracts_sha256: string;
  readonly files: readonly BundleManifestFile[];
}

export interface BundleSigFile {
  readonly version: 2;
  readonly manifest: BundleManifestV2;
  readonly signature: string;
  readonly public_key: string;
}

export interface BundleTrustDeps {
  readonly sha256Bytes: (bytes: Uint8Array) => string;
  readonly sign: (privateKeyPem: string, payload: string) => string;
  readonly verify: (publicKey: string, payload: string, signatureBase64: string) => boolean;
  readonly derivePublicKey: (privateKeyPem: string) => string;
  readonly normalizePublicKey: (publicKey: string) => string;
  readonly generateKeyPair: () => { readonly privateKeyPem: string; readonly publicKeyBase64: string };
  readonly readKey: (keyPath: string) => string | null;
  readonly writeKey: (keyPath: string, privateKeyPem: string) => void;
  readonly assertKeyMode: (keyPath: string) => void;
  readonly audit: (event: string, bundleSha256: string) => void;
  readonly pinnedPublicKey: string | undefined;
  readonly signingKeyPath: string | undefined;
  readonly allowUnsigned: boolean;
  readonly runtimeEnv?: string | undefined;
  readonly unsignedContext?: "apply" | "hydrate" | undefined;
}

export interface BundleFilesInput {
  readonly bundleSha256: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly localKeyPath: string | null;
  readonly expectedRegistrySha256?: string | undefined;
  readonly expectedContractsSha256?: string | undefined;
}
