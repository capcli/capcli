import { existsSync } from "node:fs";
import { createCapcliError } from "@capcli/protocol";
import type { ReadCappedStreamFn } from "./engine-registry.types";

const MAX_STDERR_BYTES = 8_192;
const WORKER_ENV: Readonly<Record<string, string>> = { BUN_BE_BUN: "1" };
const cmdOf = (workerFile: string, mode: "turn" | "upcast"): string[] =>
  mode === "upcast" ? [process.execPath, "run", workerFile, "--upcast"] : [process.execPath, "run", workerFile];
const assertWorkerExists = (workerFile: string): void => {
  if (!existsSync(workerFile)) throw createCapcliError("E_WORKER_CRASH", `missing worker ${workerFile}`, "engine");
};

export async function spawnBunWorkerAdapter(
  workerFile: string,
  mode: "turn" | "upcast",
  stdinJson: string,
  timeoutMs: number,
  maxEgressBytes: number,
  readCappedStream: ReadCappedStreamFn,
): Promise<string> {
  assertWorkerExists(workerFile);
  const proc = Bun.spawn(cmdOf(workerFile, mode), {
    stdin: new TextEncoder().encode(stdinJson),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...WORKER_ENV },
  });
  let timedOut = false;
  let stdoutOverflow = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill(9);
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      readCappedStream(proc.stdout, maxEgressBytes, "worker stdout", () => {
        stdoutOverflow = true;
        proc.kill(9);
      }),
      readCappedStream(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
      proc.exited,
    ]);
    if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
    if (stdoutOverflow)
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `worker stdout exceeded ${maxEgressBytes} bytes`,
        "cell",
        maxEgressBytes + 1,
        maxEgressBytes,
      );
    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(err).trim() || `worker exit ${code}`, "cell");
    return new TextDecoder().decode(out).trim();
  } finally {
    clearTimeout(timer);
  }
}

export function spawnBunWorkerSyncAdapter(
  workerFile: string,
  mode: "turn" | "upcast",
  stdinJson: string,
  timeoutMs: number,
  maxEgressBytes: number,
): string {
  assertWorkerExists(workerFile);
  const res = Bun.spawnSync(cmdOf(workerFile, mode), {
    stdin: new TextEncoder().encode(stdinJson),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...WORKER_ENV },
    timeout: timeoutMs,
    maxBuffer: maxEgressBytes,
    killSignal: "SIGKILL",
  });
  if (res.exitedDueToTimeout) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
  if (res.signalCode === "SIGKILL" && !res.exitedDueToTimeout) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `worker stdout exceeded ${maxEgressBytes} bytes (maxBuffer kill)`,
      "cell",
      maxEgressBytes + 1,
      maxEgressBytes,
    );
  }
  if (res.exitCode !== 0)
    throw createCapcliError(
      "E_WORKER_CRASH",
      res.stderr.toString().slice(0, MAX_STDERR_BYTES).trim() || `worker exit ${res.exitCode}`,
      "cell",
    );
  return res.stdout.toString().trim();
}
