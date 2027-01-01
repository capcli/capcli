import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsValue,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  assertEntityId,
  canonicalizeJcs,
  createCapcliError,
  decodeUtf8Lossy,
  errorMessageOfCore,
  parseJcs,
  rethrowDomainOrError,
  utf8Bytes,
  vaultLeakDetectedError,
} from "@capcli/protocol";
import type { VaultScanResponse } from "@capcli/protocol";
import { type WorkerSpawnPlan, afterMs, fileExists, prepareWorkerSpawn, readCappedStream, spawnProcess } from "@capcli/runtime";
import type { ClaimedTurnContext, VaultScanFn, WorkerMode, WorkerRunOptions } from "./driver.types.js";
import { resolveWorkerSandboxMode } from "./env-policy.wire.js";
import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core.js";

export type { WorkerRunOptions } from "./driver.types.js";

const MAX_STDERR_BYTES = 8_192;

export function cellWorkerPath(bundleDir: string, cellId: string): string {
  return `${bundleDir}/cells/${assertEntityId(cellId, "cell id")}.js`;
}

const assertScanClean = async (vaultScan: VaultScanFn | null | undefined, text: string): Promise<void> => {
  if (vaultScan === undefined || vaultScan === null) return;
  const result = await vaultScan(text);
  if (result.leaked) throw vaultLeakDetectedError(result.confidence, result.kind);
};

async function encodeTurnWorkerInput(
  input: TurnInputEnvelope,
  maxEgressBytes: number,
  vaultScan: VaultScanFn | null | undefined,
): Promise<string> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, maxEgressBytes);
  await assertScanClean(vaultScan, encoded);
  return encoded;
}

async function decodeTurnWorkerOutput(rawOut: string, vaultScan: VaultScanFn | null | undefined): Promise<TurnOutputEnvelope> {
  await assertScanClean(vaultScan, rawOut);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

interface SpawnBunWorkerInput {
  readonly workerFile: string;
  readonly mode: WorkerMode;
  readonly stdinJson: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly plan: WorkerSpawnPlan;
  readonly redactStderr: (text: string) => Promise<{
    readonly text: string;
    readonly match: Required<Pick<VaultScanResponse, "confidence" | "kind">> | null;
  }>;
}

async function spawnBunWorker(input: SpawnBunWorkerInput): Promise<string> {
  const { workerFile, mode, stdinJson, timeoutMs, maxEgressBytes, plan, redactStderr } = input;
  if (!fileExists(workerFile))
    throw createCapcliError({ code: DiagCode.E_WORKER_CRASH, remedy: `missing worker ${workerFile}`, culprit: "engine" });
  let proc: ReturnType<typeof spawnProcess>;
  try {
    proc = spawnProcess({
      cmd: [...plan.cmd],
      stdin: utf8Bytes(stdinJson),
      cwd: plan.cwd,
      env: { ...plan.env, CAPCLI_WORKER_MODE: mode },
    });
  } catch (err) {
    rethrowDomainOrError(
      err,
      createCapcliError({
        code: DiagCode.E_WORKER_CRASH,
        remedy: `worker spawn failed for ${workerFile}: ${errorMessageOfCore(err)}`,
        culprit: "engine",
      }),
    );
  }
  let timedOut = false;
  let stdoutOverflow = false;
  const timer = afterMs(timeoutMs, () => {
    timedOut = true;
    proc.kill(9);
  });
  try {
    const [out, err, code] = await Promise.all([
      readCappedStream(proc.stdout, maxEgressBytes, "worker stdout", () => {
        stdoutOverflow = true;
        proc.kill(9);
      }),
      readCappedStream(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
      proc.exited,
    ]);
    const stderrText = decodeUtf8Lossy(err).trim();
    const redacted = await redactStderr(stderrText);
    if (redacted.match !== null) {
      throw createCapcliError({
        code: DiagCode.E_SECRET_LEAK,
        remedy: `vault secret detected in worker stderr (confidence=${redacted.match.confidence} kind=${redacted.match.kind}): ${redacted.text.slice(0, 512)}`,
        culprit: "cell",
      });
    }
    if (timedOut)
      throw createCapcliError({
        code: DiagCode.E_WORKER_TIMEOUT,
        remedy: `worker exceeded ${timeoutMs}ms`,
        culprit: "cell",
        measured: timeoutMs,
        ceiling: timeoutMs,
      });
    if (stdoutOverflow) {
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `worker stdout exceeded ${maxEgressBytes} bytes`,
        culprit: "cell",
        measured: maxEgressBytes + 1,
        ceiling: maxEgressBytes,
      });
    }
    if (code !== 0)
      throw createCapcliError({ code: DiagCode.E_WORKER_CRASH, remedy: redacted.text || `worker exit ${code}`, culprit: "cell" });
    return decodeUtf8Lossy(out).trim();
  } finally {
    timer.cancel();
  }
}

type PrepareWorkerSpawnFn = typeof prepareWorkerSpawn;

interface SpawnWorkerInput {
  readonly workerFile: string;
  readonly mode: WorkerMode;
  readonly encoded: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vaultScan?: VaultScanFn | null | undefined;
  readonly opts: WorkerRunOptions;
}

export async function spawnPreparedWorker(
  input: SpawnWorkerInput,
  prepareSpawn: PrepareWorkerSpawnFn = prepareWorkerSpawn,
): Promise<string> {
  const { workerFile, mode, encoded, timeoutMs, maxEgressBytes, vaultScan, opts } = input;
  const sandboxMode = resolveWorkerSandboxMode(opts.sandbox, opts.env);
  const plan = await prepareSpawn(workerFile, mode, timeoutMs, sandboxMode);
  try {
    return await spawnBunWorker({
      workerFile,
      mode,
      stdinJson: encoded,
      timeoutMs,
      maxEgressBytes,
      plan,
      redactStderr: async (text) => {
        if (vaultScan === undefined || vaultScan === null) return { text, match: null };
        const result = await vaultScan(text);
        return result.leaked
          ? {
              text: result.redacted ?? "[REDACTED]",
              match: { confidence: result.confidence ?? "high", kind: result.kind ?? "raw" },
            }
          : { text, match: null };
      },
    });
  } finally {
    plan.cleanup();
  }
}

interface ColdCellWorkerArgs {
  readonly workerFile: string;
  readonly input: TurnInputEnvelope;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vaultScan?: VaultScanFn | null | undefined;
  readonly opts?: WorkerRunOptions | undefined;
}

export const coldWorkerArgs = (
  prep: { readonly turnCtx: ClaimedTurnContext; readonly workerOpts: WorkerRunOptions },
  workerFile: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  vaultScan: VaultScanFn | null | undefined,
): ColdCellWorkerArgs => ({
  workerFile,
  input,
  timeoutMs,
  maxEgressBytes: prep.turnCtx.budget.wireBytesCeiling,
  vaultScan,
  opts: prep.workerOpts,
});

export async function runColdCellWorker(args: ColdCellWorkerArgs): Promise<TurnOutputEnvelope> {
  const { workerFile, input, timeoutMs, maxEgressBytes, vaultScan, opts = {} } = args;
  const encoded = await encodeTurnWorkerInput(input, maxEgressBytes, vaultScan);
  const rawOut = await spawnPreparedWorker({ workerFile, mode: "turn", encoded, timeoutMs, maxEgressBytes, vaultScan, opts });
  return decodeTurnWorkerOutput(rawOut, vaultScan);
}

export async function runColdUpcastWorker(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
  opts: WorkerRunOptions = {},
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnPreparedWorker({
    workerFile,
    mode: "upcast",
    encoded,
    timeoutMs,
    maxEgressBytes: FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES,
    opts,
  });
  return decodeUpcastOutputCore(parseJcs(rawOut));
}

interface UpcastFixtureInput {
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
