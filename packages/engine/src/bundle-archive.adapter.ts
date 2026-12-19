import { resolve } from "node:path";
import { assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";
import { writeFileAtomicAdapter } from "./fs-safe.adapter";

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
};

const readU32 = (buf: Uint8Array, off: number): number => {
  if (off + 4 > buf.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "truncated bundle archive", "engine");
  return new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, false);
};

export function compressBytesMapZstAdapter(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const name of Object.keys(files).sort()) {
    const nameBytes = enc.encode(assertSafeRelativePath(name));
    const body = files[name] ?? new Uint8Array();
    chunks.push(u32(nameBytes.byteLength), nameBytes, u32(body.byteLength), body);
  }
  return compressBytesZstAdapter(concatBytes(chunks));
}

export function extractBundleZstAdapter(artifactsZst: Uint8Array, destDir: string): string {
  const raw = new Uint8Array(Bun.zstdDecompressSync(artifactsZst));
  const dec = new TextDecoder("utf-8", { fatal: true });
  const root = resolve(destDir);
  let off = 0;
  while (off < raw.byteLength) {
    const nameLen = readU32(raw, off);
    off += 4;
    if (off + nameLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry name", "engine");
    const safeName = assertSafeRelativePath(dec.decode(raw.subarray(off, off + nameLen)));
    off += nameLen;
    const bodyLen = readU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry body", "engine");
    writeFileAtomicAdapter(`${root}/${safeName}`, raw.subarray(off, off + bodyLen), { mode: 0o600 });
    off += bodyLen;
  }
  return root;
}

export function compressBytesZstAdapter(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function decompressZstAdapter(zstBytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdDecompressSync(zstBytes));
}

export function writeCompressedArchiveFileAdapter(archiveDir: string, filename: string, payloadJson: string): Uint8Array {
  const compressed = compressBytesZstAdapter(new TextEncoder().encode(payloadJson));
  writeFileAtomicAdapter(`${archiveDir}/${assertSafeRelativePath(filename)}`, compressed, { mode: 0o600 });
  return compressed;
}
