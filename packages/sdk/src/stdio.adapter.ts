import { writeSync } from "node:fs";

const encoder = new TextEncoder();
const BACKOFF = new Int32Array(new SharedArrayBuffer(4));

export const readStdinTextAdapter = (): Promise<string> => Bun.stdin.text();
export const readWorkerModeArgAdapter = (): "turn" | "upcast" => (process.argv.includes("--upcast") ? "upcast" : "turn");

export function writeStdoutLineAdapter(line: string): void {
  const buf = encoder.encode(`${line}\n`);
  for (let offset = 0; offset < buf.byteLength; ) {
    try {
      const written = writeSync(1, buf.subarray(offset));
      if (written <= 0) throw new Error("stdout short write");
      offset += written;
    } catch (err) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (code === "EAGAIN") {
        Atomics.wait(BACKOFF, 0, 0, 1);
        continue;
      }
      if (code === "EINTR") continue;
      throw err;
    }
  }
}
