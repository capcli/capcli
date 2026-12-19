import { decodeUpcastOutputCore, readCappedStreamAdapter, utf8ByteLengthAdapter, validateWorkerEgressCore } from "@capcli/engine";
import { type UpcastInputEnvelope, type UpcastOutputEnvelope, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { existsSync } from "node:fs";

const MAX_STDERR_BYTES = 8_192;
const WORKER_ENV: Readonly<Record<string, string>> = { BUN_BE_BUN: "1" };
const cmdOf = (workerFile: string): readonly string[] => [process.execPath, "run", workerFile, "--upcast"];

/**
 * Governance-side cold upcast subprocess runner.
 *
 * Mirrors the engine worker protocol ("upcast" mode: JSON envelope on stdin,
 * strict-JCS JSON envelope on stdout) but lives here because the engine index
 * only exports the turn-worker entry points. Reuses the engine's egress
 * validator and output decoder so the wire format stays single-sourced.
 */
export async function runColdUpcastWorkerAdapter(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
): Promise<UpcastOutputEnvelope> {
  if (!existsSync(workerFile)) throw createCapcliError("E_WORKER_CRASH", `missing worker ${workerFile}`, "engine");
  const encoded = canonicalizeJcs(assertStrictJcs(input));
  validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const proc = Bun.spawn([...cmdOf(workerFile)], {
    stdin: new TextEncoder().encode(encoded),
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
      readCappedStreamAdapter(proc.stdout, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES, "worker stdout", () => {
        stdoutOverflow = true;
        proc.kill(9);
      }),
      readCappedStreamAdapter(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
      proc.exited,
    ]);
    if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
    if (stdoutOverflow)
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `worker stdout exceeded ${FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES} bytes`,
        "cell",
        FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES + 1,
        FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES,
      );
    if (code !== 0)
      throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(err).trim() || `worker exit ${code}`, "cell");
    return decodeUpcastOutputCore(parseJcs(new TextDecoder().decode(out).trim()));
  } finally {
    clearTimeout(timer);
  }
}
