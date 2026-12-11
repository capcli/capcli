import { buildMerkleTrieCore, computeAttestationCore, parseHaveAttestationCore, verifyHaveAttestationCore } from "./merkle.core";
import type { MerkleAttestation, MerkleHaveAttestation, MerkleRows, MerkleTrie } from "./merkle.types";

export function buildMerkleTrie(epoch: number, rows: MerkleRows, keyColumn: string): MerkleTrie {
  return buildMerkleTrieCore(epoch, rows, keyColumn);
}

export function computeAttestation(epoch: number, rows: MerkleRows, keyColumn: string): MerkleAttestation {
  return computeAttestationCore(epoch, rows, keyColumn);
}

export function parseHaveAttestation(token: string): MerkleHaveAttestation {
  return parseHaveAttestationCore(token);
}

export function verifyHaveAttestation(have: MerkleHaveAttestation, attestation: MerkleAttestation): void {
  verifyHaveAttestationCore(have, attestation);
}
