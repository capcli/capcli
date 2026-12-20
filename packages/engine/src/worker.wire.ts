import {
  FROZEN_LIMITS,
  type JcsValue,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  assertEntityId,
  canonicalizeJcs,
  parseJcs,
} from "@capcli/protocol";
import { assertNoVaultLeakCore } from "./privacy.core";
import { utf8ByteLengthAdapter } from "./runtime.adapter";
import { readCappedStreamAdapter } from "./stream.adapter";
import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";

export function cellWorkerPath(bundleDir: string, cellId: string): string {
  return `${bundleDir}/cells/${assertEntityId(cellId, "cell id")}.js`;
}

function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), maxEgressBytes);
  assertNoVaultLeakCore(encoded, vaultLiterals);
  return encoded;
}

function decodeTurnWorkerOutput(rawOut: string, vaultLiterals: readonly string[]): TurnOutputEnvelope {
  assertNoVaultLeakCore(rawOut, vaultLiterals);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

export async function runColdCellWorker(
  workerFile: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
): Promise<TurnOutputEnvelope> {
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = await spawnBunWorkerAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes, readCappedStreamAdapter);
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export function runColdCellWorkerSync(
  workerFile: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
): TurnOutputEnvelope {
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = spawnBunWorkerSyncAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes);
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export async function runColdUpcastWorker(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnBunWorkerAdapter(
    workerFile,
    "upcast",
    encoded,
    timeoutMs,
    FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES,
    readCappedStreamAdapter,
  );
  return decodeUpcastOutputCore(parseJcs(rawOut));
}

export async function upcastFixtureInput(
  workerFile: string,
  fromVer: number,
  toVer: number,
  message: string,
  state: JcsValue | null,
  payload: JcsValue,
  timeoutMs: number,
): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
  if (fromVer >= toVer) return { state, payload };
  const nextState =
    state !== null
      ? (await runColdUpcastWorker(workerFile, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs)).value
      : null;
  const nextPayload = (
    await runColdUpcastWorker(workerFile, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs)
  ).value;
  return { state: nextState, payload: nextPayload };
}
