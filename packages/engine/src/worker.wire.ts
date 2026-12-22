import {
  FROZEN_LIMITS,
  type JcsValue,
  type RuntimeEnv,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  assertEntityId,
  canonicalizeJcs,
  parseJcs,
} from "@capcli/protocol";
import { prepareWorkerSpawnAdapter } from "./isolation.adapter.js";

import { assertNoVaultLeakCore, redactVaultLiteralsCore } from "./privacy-leak.core.js";
import { assertRuntimeEnvConfigAdapter, resolveWorkerSandboxModeAdapter, utf8ByteLengthAdapter } from "./runtime.adapter.js";
import { readCappedStreamAdapter } from "./stream.adapter.js";
import { spawnBunWorkerAdapter } from "./worker.adapter.js";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core.js";

export function assertRuntimeEnvConfig(): void {
  assertRuntimeEnvConfigAdapter();
}

export interface WorkerRunOptions {
  readonly sandbox?: "required" | "cooperative" | undefined;
  readonly env?: RuntimeEnv | undefined;
}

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

const spawnWorker = async (
  workerFile: string,
  mode: "turn" | "upcast",
  encoded: string,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
  opts: WorkerRunOptions,
): Promise<string> => {
  const sandboxMode = resolveWorkerSandboxModeAdapter(opts.sandbox, opts.env);
  const plan = await prepareWorkerSpawnAdapter(workerFile, mode, timeoutMs, sandboxMode);
  try {
    return await spawnBunWorkerAdapter(workerFile, mode, encoded, timeoutMs, maxEgressBytes, readCappedStreamAdapter, {
      cmd: plan.cmd,
      cwd: plan.cwd,
      env: plan.env,
      redactStderr: (text) => redactVaultLiteralsCore(text, vaultLiterals),
    });
  } finally {
    plan.cleanup();
  }
};

export async function runColdCellWorker(
  workerFile: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  maxEgressBytes: number,
  vaultLiterals: readonly string[],
  opts: WorkerRunOptions = {},
): Promise<TurnOutputEnvelope> {
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = await spawnWorker(workerFile, "turn", encoded, timeoutMs, maxEgressBytes, vaultLiterals, opts);
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export async function runColdUpcastWorker(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
  opts: WorkerRunOptions = {},
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnWorker(workerFile, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES, [], opts);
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
  opts: WorkerRunOptions = {},
): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
  if (fromVer >= toVer) return { state, payload };
  const nextState =
    state !== null
      ? (await runColdUpcastWorker(workerFile, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs, opts)).value
      : null;
  const nextPayload = (
    await runColdUpcastWorker(workerFile, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs, opts)
  ).value;
  return { state: nextState, payload: nextPayload };
}
