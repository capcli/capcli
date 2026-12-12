import type { TurnInputEnvelope, TurnOutputEnvelope, UpcastInputEnvelope, UpcastOutputEnvelope } from "@capcli/protocol";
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
  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, 1_048_576);
  return decodeUpcastOutputCore(parseJcs(rawOut));
}
