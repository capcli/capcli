export function readStdinTextAdapter(): Promise<string> {
  return Bun.stdin.text();
}

export function readWorkerModeArgAdapter(): "turn" | "upcast" {
  return process.argv.includes("--upcast") ? "upcast" : "turn";
}

export function writeStdoutLineAdapter(line: string): void {
  console.log(line);
}
