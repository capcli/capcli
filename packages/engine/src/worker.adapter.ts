import { DIAGNOSTIC_CODE_SECRET_LEAK, DiagCode, createCapcliError, decodeUtf8Lossy, utf8Bytes } from "@capcli/protocol";
import { afterMs, existsSync, spawnProcess } from "@capcli/runtime";
import type { ReadCappedStreamFn } from "./driver.types.js";

const MAX_STDERR_BYTES = 8_192;

interface WorkerStderrRedaction {
  readonly text: string;
  readonly match: { readonly confidence: "high" | "low"; readonly kind: string } | null;
}

interface SpawnWorkerOptions {
  readonly cmd?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly redactStderr?: ((text: string) => WorkerStderrRedaction) | undefined;
}

const defaultCmd = (workerFile: string, mode: "turn" | "upcast"): string[] => [
  process.execPath,
  "--smol",
  "--no-install",
  "run",
  workerFile,
  ...(mode === "upcast" ? ["--upcast"] : []),
];

export async function spawnBunWorkerAdapter(input: {
  readonly workerFile: string;
  readonly mode: "turn" | "upcast";
  readonly stdinJson: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly readCappedStream: ReadCappedStreamFn;
  readonly opts?: SpawnWorkerOptions | undefined;
}): Promise<string> {
  const { workerFile, mode, stdinJson, timeoutMs, maxEgressBytes, readCappedStream, opts = {} } = input;
  if (!existsSync(workerFile))
    throw createCapcliError({ code: DiagCode.E_WORKER_CRASH, remedy: `missing worker ${workerFile}`, culprit: "engine" });
  const proc = spawnProcess({
    cmd: [...(opts.cmd ?? defaultCmd(workerFile, mode))],
    stdin: utf8Bytes(stdinJson),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: { ...(opts.env ?? { BUN_BE_BUN: "1" }), CAPCLI_WORKER_MODE: mode },
  });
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
    const redacted = opts.redactStderr !== undefined ? opts.redactStderr(stderrText) : { text: stderrText, match: null };
    if (redacted.match !== null) {
      throw createCapcliError({
        code: DIAGNOSTIC_CODE_SECRET_LEAK,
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
