import type { JsonValue } from "@dyffr/contracts";

export interface MerkleAttestation {
  readonly root: string;
  readonly count: number;
}

function fnv1aHex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash *= 0x100000001b3n;
    hash &= 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function attestationRoot(version: number, entities: readonly JsonValue[], keyCol: string): string {
  return fnv1aHex(`${version}:${keyCol}:${entities.length}`);
}

export function computeAttestation(version: number, entities: readonly JsonValue[], keyCol: string): MerkleAttestation {
  return { root: attestationRoot(version, entities, keyCol), count: entities.length };
}

export function parseHaveAttestation(token: string): MerkleAttestation {
  const parts = token.split(":");
  return { root: parts[0] ?? "", count: Number(parts[1] ?? "0") };
}

export function verifyHaveAttestation(expected: MerkleAttestation, actual: MerkleAttestation): boolean {
  return expected.root === actual.root && expected.count === actual.count;
}
