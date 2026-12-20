export function nowMsAdapter(): number {
  return Date.now();
}

export function parseDateMsAdapter(raw: string): number {
  return Date.parse(raw);
}

export function newUuidAdapter(): string {
  return crypto.randomUUID();
}

export function sleepMsAdapter(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export function utf8ByteLengthAdapter(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function stderrLogAdapter(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
}
