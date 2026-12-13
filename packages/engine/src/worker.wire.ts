import {
  FROZEN_LIMITS,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
} from "@capcli/contracts";
import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
import { assertNoVaultLeakCore } from "./privacy.core";
import { spawnBunWorkerAdapter } from "./worker.adapter";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";

export async function runColdCellWorker(
  bundlePath: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
): Promise<TurnOutputEnvelope> {
  const encoded = canonicalizeEnvelope(input);
  validateWorkerEgressCore(encoded.length, maxEgressBytes);
  assertNoVaultLeakCore(encoded, vaultLiterals);
  const rawOut = await spawnBunWorkerAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
  assertNoVaultLeakCore(rawOut, vaultLiterals);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

export async function runColdUpcastWorker(
  bundlePath: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeEnvelope(input);
  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  return decodeUpcastOutputCore(parseJcs(rawOut));
}
