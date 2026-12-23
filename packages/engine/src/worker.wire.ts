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

import { utf8Bytes } from "@capcli/protocol";
import { readCappedStream } from "@capcli/runtime";
import { assertNoVaultLeak, redactVaultLiteralsCore } from "./privacy-leak.core.js";
import { resolveWorkerSandboxModeAdapter } from "./runtime.adapter.js";
import { spawnBunWorkerAdapter } from "./worker.adapter.js";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core.js";

export interface WorkerRunOptions {
  readonly sandbox?: "required" | "cooperative" | undefined;
  readonly env?: RuntimeEnv | undefined;
}

export function cellWorkerPath(bundleDir: string, cellId: string): string {
  return `${bundleDir}/cells/${assertEntityId(cellId, "cell id")}.js`;
}

function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, maxEgressBytes);
  assertNoVaultLeak(encoded, vaultLiterals);
  return encoded;
}

function decodeTurnWorkerOutput(rawOut: string, vaultLiterals: readonly string[]): TurnOutputEnvelope {
  assertNoVaultLeak(rawOut, vaultLiterals);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

const spawnWorker = async (input: {
  readonly workerFile: string;
  readonly mode: "turn" | "upcast";
  readonly encoded: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vaultLiterals: readonly string[];
  readonly opts: WorkerRunOptions;
}): Promise<string> => {
  const { workerFile, mode, encoded, timeoutMs, maxEgressBytes, vaultLiterals, opts } = input;
  const sandboxMode = resolveWorkerSandboxModeAdapter(opts.sandbox, opts.env);
  const plan = await prepareWorkerSpawnAdapter(workerFile, mode, timeoutMs, sandboxMode);
  try {
    return await spawnBunWorkerAdapter({
      workerFile,
      mode,
      stdinJson: encoded,
      timeoutMs,
      maxEgressBytes,
      readCappedStream,
      opts: {
        cmd: plan.cmd,
        cwd: plan.cwd,
        env: plan.env,
        redactStderr: (text) => redactVaultLiteralsCore(text, vaultLiterals),
      },
    });
  } finally {
    plan.cleanup();
  }
};

export async function runColdCellWorker(args: {
  readonly workerFile: string;
  readonly input: TurnInputEnvelope;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vaultLiterals: readonly string[];
  readonly opts?: WorkerRunOptions | undefined;
}): Promise<TurnOutputEnvelope> {
  const { workerFile, input, timeoutMs, maxEgressBytes, vaultLiterals, opts = {} } = args;
  const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
  const rawOut = await spawnWorker({ workerFile, mode: "turn", encoded, timeoutMs, maxEgressBytes, vaultLiterals, opts });
  return decodeTurnWorkerOutput(rawOut, vaultLiterals);
}

export async function runColdUpcastWorker(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
  opts: WorkerRunOptions = {},
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnWorker({
    workerFile,
    mode: "upcast",
    encoded,
    timeoutMs,
    maxEgressBytes: FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES,
    vaultLiterals: [],
    opts,
  });
  return decodeUpcastOutputCore(parseJcs(rawOut));
}

export interface UpcastFixtureInput {
  readonly workerFile: string;
  readonly fromVer: number;
  readonly toVer: number;
  readonly message: string;
  readonly state: JcsValue | null;
  readonly payload: JcsValue;
  readonly timeoutMs: number;
  readonly opts?: WorkerRunOptions | undefined;
}

export async function upcastFixtureInput(
  input: UpcastFixtureInput,
): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
  const { workerFile, fromVer, toVer, message, state, payload, timeoutMs } = input;
  const opts = input.opts ?? {};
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
