import { hexOfBytesCore, utf8Bytes } from "./bytes.core.js";
import { assertSha256Hex } from "./constants.core.js";
import { createCapcliError } from "./diagnostics.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import type { HmacFn } from "./wire.types.js";

const K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

type State = readonly [number, number, number, number, number, number, number, number];

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
const at = (arr: readonly number[], i: number): number => arr[i] ?? 0;

function paddedBlocks(data: Uint8Array): Uint8Array {
  const bitLen = data.byteLength * 8;
  const total = Math.ceil((data.byteLength + 9) / 64) * 64;
  const out = new Uint8Array(total);
  out.set(data);
  out[data.byteLength] = 0x80;
  const view = new DataView(out.buffer);
  view.setUint32(total - 4, bitLen >>> 0);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
  return out;
}

function schedule(block: Uint8Array, offset: number): readonly number[] {
  const view = new DataView(block.buffer, block.byteOffset + offset, 64);
  const w: number[] = Array.from({ length: 64 }, (_, i) => (i < 16 ? view.getUint32(i * 4) : 0));
  for (let i = 16; i < 64; i++) {
    const x = at(w, i - 15);
    const y = at(w, i - 2);
    const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
    const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
    w[i] = (at(w, i - 16) + s0 + at(w, i - 7) + s1) >>> 0;
  }
  return w;
}

function round(state: State, w: readonly number[], i: number): State {
  const [a, b, c, d, e, f, g, hh] = state;
  const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
  const ch = (e & f) ^ (~e & g);
  const t1 = (hh + s1 + ch + at(K, i) + at(w, i)) >>> 0;
  const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
  const maj = (a & b) ^ (a & c) ^ (b & c);
  const t2 = (s0 + maj) >>> 0;
  return [(t1 + t2) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g];
}

function compress(h: State, block: Uint8Array, offset: number): State {
  const w = schedule(block, offset);
  const end = K.reduce<State>((state, _k, i) => round(state, w, i), h);
  return [
    (h[0] + end[0]) >>> 0,
    (h[1] + end[1]) >>> 0,
    (h[2] + end[2]) >>> 0,
    (h[3] + end[3]) >>> 0,
    (h[4] + end[4]) >>> 0,
    (h[5] + end[5]) >>> 0,
    (h[6] + end[6]) >>> 0,
    (h[7] + end[7]) >>> 0,
  ];
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const blocks = paddedBlocks(data);
  const initial: State = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const offsets = Array.from({ length: blocks.byteLength / 64 }, (_, i) => i * 64);
  const h = offsets.reduce<State>((state, off) => compress(state, blocks, off), initial);
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  h.forEach((word, i) => view.setUint32(i * 4, word));
  return out;
}

export function sha256BytesHexPure(data: Uint8Array): string {
  return hexOfBytesCore(sha256Bytes(data));
}

export function sha256HexPure(data: string): string {
  return hexOfBytesCore(sha256Bytes(utf8Bytes(data)));
}

export function hmacSha256HexPure(key: string, message: string): string {
  const keyBytes = utf8Bytes(key);
  const blockKey = keyBytes.byteLength > 64 ? sha256Bytes(keyBytes) : keyBytes;
  const inner = new Uint8Array(64);
  const outer = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const b = blockKey[i] ?? 0;
    inner[i] = b ^ 0x36;
    outer[i] = b ^ 0x5c;
  }
  const messageBytes = utf8Bytes(message);
  const innerData = new Uint8Array(64 + messageBytes.byteLength);
  innerData.set(inner);
  innerData.set(messageBytes, 64);
  const outerData = new Uint8Array(64 + 32);
  outerData.set(outer);
  outerData.set(sha256Bytes(innerData), 64);
  return hexOfBytesCore(sha256Bytes(outerData));
}

export const deriveTurnUuid = (permit_id: string, signal_id: string, op_seq: number, hmacSha256Hex: HmacFn): string => {
  if (permit_id.length === 0 || signal_id.length === 0 || !Number.isInteger(op_seq) || op_seq < 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid turn uuid inputs" });
  const hex = assertSha256Hex(hmacSha256Hex(permit_id, canonicalizeJcs(["turn", signal_id, op_seq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};

export const deriveIoIdempotencyKey = (permit_id: string, invocation_uuid: string, hmacSha256Hex: HmacFn): string => {
  if (permit_id.length === 0 || invocation_uuid.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid io idempotency key inputs" });
  return assertSha256Hex(hmacSha256Hex(permit_id, canonicalizeJcs(["io", invocation_uuid])), "engine");
};
