import { overwriteFileBytes, pathExists, readFileRange, stat } from "@capcli/runtime";

interface WalSegment {
  readonly header: Uint8Array;
  readonly delta: Uint8Array;
  readonly size: number;
}

export function readWalSegment(dbPath: string, offsetBytes: number): WalSegment {
  const walPath = `${dbPath}-wal`;
  if (!pathExists(walPath)) return { header: new Uint8Array(), delta: new Uint8Array(), size: 0 };
  const size = stat(walPath).size;
  const header = readFileRange(walPath, 0, Math.min(32, size));
  const delta = size > offsetBytes ? readFileRange(walPath, offsetBytes, size - offsetBytes) : new Uint8Array();
  return { header, delta, size };
}

export function writeWalFile(dbPath: string, bytes: Uint8Array): void {
  if (bytes.byteLength === 0) return;
  overwriteFileBytes(`${dbPath}-wal`, bytes, { mode: 0o600 });
}
