import type { TurnInputEnvelope, TurnOutputEnvelope, UpcastInputEnvelope, UpcastOutputEnvelope } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { spawnCellTurnCore, spawnUpcastTurnCore, validateWorkerEgressCore } from "./errors.core";

export async function runColdCellWorker(
  bundlePath: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
): Promise<TurnOutputEnvelope> {
  const encoded = canonicalizeJcs(input.payload);
  validateWorkerEgressCore(encoded.length, maxEgressBytes);
  parseJcs(encoded);
  return spawnCellTurnCore(bundlePath, encoded, timeoutMs, maxEgressBytes);
}

export async function runColdUpcastWorker(
  bundlePath: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
): Promise<UpcastOutputEnvelope> {
  return spawnUpcastTurnCore(bundlePath, canonicalizeJcs(input.value), timeoutMs);
}
