export function stringWidth(text: string): number {
  return Bun.stringWidth(text);
}

export function stdinIsTty(): boolean {
  return process.stdin.isTTY === true;
}

export function stdoutIsTty(): boolean {
  return process.stdout.isTTY === true;
}

export function stderrIsTty(): boolean {
  return process.stderr.isTTY === true;
}

export function writeStdoutText(text: string): void {
  process.stdout.write(text);
}

export function writeStderrText(text: string): void {
  process.stderr.write(text);
}
