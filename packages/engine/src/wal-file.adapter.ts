import { constants, appendFileSync, closeSync, existsSync, fsyncSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { createCapcliError } from "@capcli/protocol";

export function readWalDeltaAdapter(dbPath: string, offsetBytes: number): Uint8Array {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return new Uint8Array();
  const size = statSync(walPath).size;
  if (size < offsetBytes) throw createCapcliError("E_MIRROR_IO", `wal truncated ${size} < ${offsetBytes}`, "engine");
  if (size === offsetBytes) return new Uint8Array();
  const len = size - offsetBytes;
  const buf = new Uint8Array(len);
  const fd = openSync(walPath, constants.O_RDONLY);
  try {
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, offsetBytes + read);
      if (n === 0) break;
      read += n;
    }
    return read === len ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function applyWalChunkAdapter(dbPath: string, chunkBytes: Uint8Array): void {
  if (chunkBytes.byteLength === 0) return;
  appendFileSync(`${dbPath}-wal`, chunkBytes, { mode: 0o600 });
}

export interface WalSegmentAdapter {
  readonly header: Uint8Array;
  readonly delta: Uint8Array;
  readonly size: number;
}

const readRange = (walPath: string, offset: number, len: number): Uint8Array => {
  const buf = new Uint8Array(len);
  const fd = openSync(walPath, constants.O_RDONLY);
  try {
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    return read === len ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
};

export function readWalSegmentAdapter(dbPath: string, offsetBytes: number): WalSegmentAdapter {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return { header: new Uint8Array(), delta: new Uint8Array(), size: 0 };
  const size = statSync(walPath).size;
  const header = readRange(walPath, 0, Math.min(32, size));
  const delta = size > offsetBytes ? readRange(walPath, offsetBytes, size - offsetBytes) : new Uint8Array();
  return { header, delta, size };
}

export function writeWalFileAdapter(dbPath: string, bytes: Uint8Array): void {
  if (bytes.byteLength === 0) return;
  const fd = openSync(`${dbPath}-wal`, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    let written = 0;
    while (written < bytes.byteLength) written += writeSync(fd, bytes, written, bytes.byteLength - written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
