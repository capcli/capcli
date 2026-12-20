import { resolve } from "node:path";
import { assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";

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

export function unpackBundleZstAdapter(
  artifactsZst: Uint8Array,
  destDir: string,
): { readonly root: string; readonly files: readonly { readonly filePath: string; readonly bytes: Uint8Array }[] } {
  const raw = new Uint8Array(Bun.zstdDecompressSync(artifactsZst));
  const dec = new TextDecoder("utf-8", { fatal: true });
  const root = resolve(destDir);
  const files: { readonly filePath: string; readonly bytes: Uint8Array }[] = [];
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
    files.push({ filePath: `${root}/${safeName}`, bytes: raw.subarray(off, off + bodyLen) });
    off += bodyLen;
  }
  return { root, files };
}

export function compressBytesZstAdapter(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function decompressZstAdapter(zstBytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdDecompressSync(zstBytes));
}
