import { existsSync } from "node:fs";
import { concatBytes, createCapcliError } from "@capcli/protocol";

const MAX_STDERR_BYTES = 8_192;
const WORKER_ENV: Readonly<Record<string, string>> = { BUN_BE_BUN: "1" };
const cmdOf = (workerFile: string, mode: "turn" | "upcast"): string[] =>
  mode === "upcast" ? [process.execPath, "run", workerFile, "--upcast"] : [process.execPath, "run", workerFile];
const assertWorkerExists = (workerFile: string): void => {
  if (!existsSync(workerFile)) throw createCapcliError("E_WORKER_CRASH", `missing worker ${workerFile}`, "engine");
};
const readCapped = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onOverflow: () => void,
): Promise<{ readonly bytes: Uint8Array; readonly overflow: boolean }> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      onOverflow();
      await reader.cancel().catch(() => undefined);
      return { bytes: new Uint8Array(), overflow: true };
    }
    chunks.push(value);
  }
  return { bytes: concatBytes(chunks), overflow: false };
};

export async function spawnBunWorkerAdapter(
  workerFile: string,
  mode: "turn" | "upcast",
  stdinJson: string,
  timeoutMs: number,
  maxEgressBytes: number,
): Promise<string> {
  assertWorkerExists(workerFile);
  const proc = Bun.spawn(cmdOf(workerFile, mode), {
    stdin: new TextEncoder().encode(stdinJson),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...WORKER_ENV },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill(9);
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      readCapped(proc.stdout, maxEgressBytes, () => proc.kill(9)),
      readCapped(proc.stderr, MAX_STDERR_BYTES, () => undefined),
      proc.exited,
    ]);
    if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
    if (out.overflow)
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `worker stdout exceeded ${maxEgressBytes} bytes`,
        "cell",
        maxEgressBytes + 1,
        maxEgressBytes,
      );
    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(err.bytes).trim() || `worker exit ${code}`, "cell");
    return new TextDecoder().decode(out.bytes).trim();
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
  const started = Date.now();
  const res = Bun.spawnSync(cmdOf(workerFile, mode), {
    stdin: new TextEncoder().encode(stdinJson),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...WORKER_ENV },
    timeout: timeoutMs,
    maxBuffer: maxEgressBytes,
    killSignal: "SIGKILL",
  });
  if (res.exitedDueToTimeout || (res.signalCode === "SIGKILL" && Date.now() - started >= timeoutMs)) {
    throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
  }
  if (res.stdout.byteLength > maxEgressBytes) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `worker stdout exceeded ${maxEgressBytes} bytes`,
      "cell",
      res.stdout.byteLength,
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
