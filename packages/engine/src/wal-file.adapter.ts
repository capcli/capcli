import { appendFileSync, closeSync, existsSync, constants as fsConstants, openSync, readSync, statSync } from "node:fs";
import { createCapcliError } from "@capcli/protocol";
import { unlinkFileAdapter } from "./fs-safe.adapter";

export function readWalDeltaAdapter(dbPath: string, offsetBytes: number): Uint8Array {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return new Uint8Array();
  const size = statSync(walPath).size;
  if (size < offsetBytes) throw createCapcliError("E_MIRROR_IO", `wal truncated ${size} < ${offsetBytes}`, "engine");
  if (size === offsetBytes) return new Uint8Array();
  const len = size - offsetBytes;
  const buf = new Uint8Array(len);
  const fd = openSync(walPath, fsConstants.O_RDONLY);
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

export function unlinkStaleWalSidecarsAdapter(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    unlinkFileAdapter(`${dbPath}${suffix}`);
  }
}
