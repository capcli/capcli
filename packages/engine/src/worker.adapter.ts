import { existsSync } from "node:fs";
import { DIAGNOSTIC_CODE_SECRET_LEAK, createCapcliError } from "@capcli/protocol";
import type { ReadCappedStreamFn } from "./engine-registry.types.js";

const MAX_STDERR_BYTES = 8_192;

export interface WorkerStderrRedaction {
  readonly text: string;
  readonly match: { readonly confidence: "high" | "low"; readonly kind: string } | null;
}

export interface SpawnWorkerOptions {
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

export async function spawnBunWorkerAdapter(
  workerFile: string,
  mode: "turn" | "upcast",
  stdinJson: string,
  timeoutMs: number,
  maxEgressBytes: number,
  readCappedStream: ReadCappedStreamFn,
  opts: SpawnWorkerOptions = {},
): Promise<string> {
  if (!existsSync(workerFile)) throw createCapcliError("E_WORKER_CRASH", `missing worker ${workerFile}`, "engine");
  const proc = Bun.spawn([...(opts.cmd ?? defaultCmd(workerFile, mode))], {
    stdin: new TextEncoder().encode(stdinJson),
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: { ...(opts.env ?? { BUN_BE_BUN: "1" }) },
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
    const stderrText = new TextDecoder().decode(err).trim();
    const redacted = opts.redactStderr !== undefined ? opts.redactStderr(stderrText) : { text: stderrText, match: null };
    if (redacted.match !== null) {
      throw createCapcliError(
        DIAGNOSTIC_CODE_SECRET_LEAK,
        `vault secret detected in worker stderr (confidence=${redacted.match.confidence} kind=${redacted.match.kind}): ${redacted.text.slice(0, 512)}`,
        "cell",
      );
    }
    if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
    if (stdoutOverflow) {
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `worker stdout exceeded ${maxEgressBytes} bytes`,
        "cell",
        maxEgressBytes + 1,
        maxEgressBytes,
      );
    }
    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", redacted.text || `worker exit ${code}`, "cell");
    return new TextDecoder().decode(out).trim();
  } finally {
    clearTimeout(timer);
  }
}
