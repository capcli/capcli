import {
  FROZEN_LIMITS,
  type JcsValue,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
} from "@capcli/protocol";
import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
import { utf8ByteLengthAdapter } from "./fs-vault.adapter";
import { assertNoVaultLeakCore } from "./privacy.core";
import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";

function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
  const encoded = canonicalizeEnvelope(input);
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), maxEgressBytes);
  assertNoVaultLeakCore(encoded, vaultLiterals);
  return encoded;
}

function decodeTurnWorkerOutput(rawOut: string, vaultLiterals: readonly string[]): TurnOutputEnvelope {
  assertNoVaultLeakCore(rawOut, vaultLiterals);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

export async function runColdCellWorker(
  bundlePath: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
): Promise<TurnOutputEnvelope> {
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = await spawnBunWorkerAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export function runColdCellWorkerSync(
  bundlePath: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
): TurnOutputEnvelope {
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = spawnBunWorkerSyncAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export async function runColdUpcastWorker(
  bundlePath: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeEnvelope(input);
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  return decodeUpcastOutputCore(parseJcs(rawOut));
}

export async function upcastFixtureInput(
  bundlePath: string,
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
      ? (await runColdUpcastWorker(bundlePath, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs)).value
      : null;
  const nextPayload = (
    await runColdUpcastWorker(bundlePath, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs)
  ).value;
  return { state: nextState, payload: nextPayload };
}
