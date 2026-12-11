import {
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  UnimplementedError,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
} from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { validateWorkerEgressCore } from "./errors.core";
import { assertNoVaultLeakCore } from "./privacy.core";

export function runColdCellWorker(
  _bundlePath: string,
  input: TurnInputEnvelope,
  _timeoutMs: number,
  maxEgressBytes: number,
): Promise<TurnOutputEnvelope> {
  const encoded = canonicalizeJcs(input.payload);
  validateWorkerEgressCore(encoded.length, maxEgressBytes);
  assertNoVaultLeakCore(encoded, []);
  parseJcs(encoded);
  return Promise.reject(new UnimplementedError("worker.spawnCellTurn"));
}

export function runColdUpcastWorker(_bundlePath: string, input: UpcastInputEnvelope, _timeoutMs: number): Promise<UpcastOutputEnvelope> {
  canonicalizeJcs(input.value);
  return Promise.reject(new UnimplementedError("worker.spawnUpcastTurn"));
}
