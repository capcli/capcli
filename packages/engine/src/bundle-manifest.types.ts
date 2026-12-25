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

/** Pure manifest input; signing/trust orchestration lives in governance (A5). */
export interface BundleFilesInput {
  readonly bundleSha256: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}
