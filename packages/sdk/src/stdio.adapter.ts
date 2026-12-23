import { concatBytes, decodeUtf8Lossy, utf8Bytes } from "@capcli/protocol";

export async function readStdinText(): Promise<string> {
  const chunks: Uint8Array[] = [];
  const stdinChunks: AsyncIterable<Uint8Array> = process.stdin;
  for await (const chunk of stdinChunks) chunks.push(new Uint8Array(chunk));
  return decodeUtf8Lossy(concatBytes(chunks));
}

export const readWorkerModeArgAdapter = (): "turn" | "upcast" => (process.env["CAPCLI_WORKER_MODE"] === "upcast" ? "upcast" : "turn");

export async function writeStdoutLineAdapter(line: string): Promise<void> {
  const buf = utf8Bytes(`${line}\n`);
  await new Promise<void>((resolveWrite, rejectWrite) => {
    process.stdout.write(buf, (err) => (err === undefined || err === null ? resolveWrite() : rejectWrite(err)));
  });
}
