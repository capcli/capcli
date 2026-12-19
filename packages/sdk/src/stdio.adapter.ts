const encoder = new TextEncoder();

export const readStdinTextAdapter = (): Promise<string> => Bun.stdin.text();
export const readWorkerModeArgAdapter = (): "turn" | "upcast" => (process.argv.includes("--upcast") ? "upcast" : "turn");

export async function writeStdoutLineAdapter(line: string): Promise<void> {
  const buf = encoder.encode(`${line}\n`);
  await Bun.write(Bun.stdout, buf);
}
