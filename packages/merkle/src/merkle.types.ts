import type { JcsObject } from "@capcli/protocol";

export interface MerkleTrie {
  readonly epoch: number;
  readonly keyColumn: string;
  readonly rootSha256: string;
  readonly leafCount: number;
  readonly leaves: readonly MerkleLeaf[];
}

export interface MerkleLeaf {
  readonly key: string;
  readonly rowSha256: string;
}

export interface MerkleAttestation {
  readonly epoch: number;
  readonly keyColumn: string;
  readonly rootSha256: string;
  readonly leafCount: number;
  readonly scopeKey?: string | undefined;
}

export interface MerkleHaveAttestation {
  readonly epoch: number;
  readonly rootSha256: string;
  readonly keys: readonly string[];
}

export type MerkleRows = readonly JcsObject[];
