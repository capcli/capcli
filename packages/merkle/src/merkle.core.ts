import { UnimplementedError } from "@capcli/protocol";
import type { MerkleAttestation, MerkleHaveAttestation, MerkleRows, MerkleTrie } from "./merkle.types";

export function buildMerkleTrieCore(_epoch: number, _rows: MerkleRows, _keyColumn: string): MerkleTrie {
  throw new UnimplementedError("dyffrMerkle.buildMerkleTrie");
}

export function computeAttestationCore(_epoch: number, _rows: MerkleRows, _keyColumn: string): MerkleAttestation {
  throw new UnimplementedError("dyffrMerkle.computeAttestation");
}

export function parseHaveAttestationCore(_token: string): MerkleHaveAttestation {
  throw new UnimplementedError("dyffrMerkle.parseHaveAttestation");
}

export function verifyHaveAttestationCore(_have: MerkleHaveAttestation, _attestation: MerkleAttestation): void {
  throw new UnimplementedError("dyffrMerkle.verifyHaveAttestation");
}
