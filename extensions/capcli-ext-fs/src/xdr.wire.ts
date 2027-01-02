import { DiagCode, decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { FsDiagError, NFS3ERR_INVAL } from "./errno.core.js";

const fail = (message: string): never => {
  throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, message, { nfs_status: NFS3ERR_INVAL, exit_code: 1, garbage_args: true });
};

const padLength = (length: number): number => (4 - (length % 4)) % 4;

const MAX_OPAQUE = 16 * 1024 * 1024;

export class XdrWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;

  private push(bytes: Uint8Array): this {
    this.chunks.push(bytes);
    this.length += bytes.length;
    return this;
  }

  uint32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) fail(`uint32 out of range: ${value}`);
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    return this.push(bytes);
  }

  int32(value: number): this {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) fail(`int32 out of range: ${value}`);
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, value, false);
    return this.push(bytes);
  }

  enum(value: number): this {
    return this.int32(value);
  }

  bool(value: boolean): this {
    return this.uint32(value ? 1 : 0);
  }

  uint64(value: bigint): this {
    if (value < 0n || value > 0xffffffffffffffffn) fail(`uint64 out of range: ${value}`);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, value, false);
    return this.push(bytes);
  }

  int64(value: bigint): this {
    if (value < -0x8000000000000000n || value > 0x7fffffffffffffffn) fail(`int64 out of range: ${value}`);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigInt64(0, value, false);
    return this.push(bytes);
  }

  hyper(value: bigint): this {
    return this.int64(value);
  }

  opaqueFixed(bytes: Uint8Array): this {
    this.push(bytes.slice());
    const pad = padLength(bytes.length);
    if (pad > 0) this.push(new Uint8Array(pad));
    return this;
  }

  opaqueVariable(bytes: Uint8Array): this {
    this.uint32(bytes.length);
    return this.opaqueFixed(bytes);
  }

  string(value: string): this {
    return this.opaqueVariable(utf8Bytes(value));
  }

  array<T>(items: readonly T[], writeItem: (writer: XdrWriter, item: T) => void): this {
    this.uint32(items.length);
    for (const item of items) writeItem(this, item);
    return this;
  }

  raw(bytes: Uint8Array): this {
    return this.push(bytes.slice());
  }

  get byteLength(): number {
    return this.length;
  }

  build(): Uint8Array {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

export class XdrReader {
  private readonly bytes: Uint8Array;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  get position(): number {
    return this.offset;
  }

  private take(count: number, what: string): Uint8Array {
    if (!Number.isInteger(count) || count < 0 || count > this.remaining) fail(`truncated ${what}: need ${count}, have ${this.remaining}`);
    const slice = this.bytes.slice(this.offset, this.offset + count);
    this.offset += count;
    return slice;
  }

  uint32(): number {
    const bytes = this.take(4, "uint32");
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  }

  int32(): number {
    const bytes = this.take(4, "int32");
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, false);
  }

  enum(): number {
    return this.int32();
  }

  bool(): boolean {
    const value = this.uint32();
    if (value !== 0 && value !== 1) fail(`invalid bool value: ${value}`);
    return value === 1;
  }

  uint64(): bigint {
    const bytes = this.take(8, "uint64");
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false);
  }

  int64(): bigint {
    const bytes = this.take(8, "int64");
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, false);
  }

  hyper(): bigint {
    return this.int64();
  }

  opaqueFixed(count: number): Uint8Array {
    if (count > MAX_OPAQUE) fail(`fixed opaque too large: ${count}`);
    const bytes = this.take(count, "fixed opaque");
    const pad = padLength(count);
    if (pad > 0) this.take(pad, "opaque padding");
    return bytes;
  }

  opaqueVariable(maxLength: number = MAX_OPAQUE): Uint8Array {
    const count = this.uint32();
    if (count > maxLength) fail(`variable opaque too large: ${count} > ${maxLength}`);
    return this.opaqueFixed(count);
  }

  string(maxLength: number = MAX_OPAQUE): string {
    const bytes = this.opaqueVariable(maxLength);
    try {
      return decodeUtf8(bytes);
    } catch {
      return fail("string is not valid UTF-8");
    }
  }

  array<T>(readItem: (reader: XdrReader) => T, maxItems = 1_000_000): T[] {
    const count = this.uint32();
    if (count > maxItems) fail(`array too large: ${count}`);
    const items: T[] = [];
    for (let index = 0; index < count; index += 1) items.push(readItem(this));
    return items;
  }

  skip(count: number): void {
    this.take(count, "skip");
  }

  rest(): Uint8Array {
    return this.take(this.remaining, "rest");
  }

  expectEnd(): void {
    if (this.remaining !== 0) fail(`trailing bytes: ${this.remaining}`);
  }
}

const DEFAULT_MAX_RECORD: number = 4 * 1024 * 1024;

export function encodeRecord(payload: Uint8Array, fragmentSize: number = DEFAULT_MAX_RECORD): Uint8Array {
  if (!Number.isInteger(fragmentSize) || fragmentSize < 1) fail(`fragment size out of range: ${fragmentSize}`);
  const fragments: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const chunk = payload.slice(offset, offset + fragmentSize);
    const last = offset + chunk.length >= payload.length;
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, (last ? 0x80000000 : 0) + chunk.length, false);
    fragments.push(header, chunk);
    offset += chunk.length;
    if (last) break;
  }
  const total = fragments.reduce((sum, fragment) => sum + fragment.length, 0);
  const out = new Uint8Array(total);
  let position = 0;
  for (const fragment of fragments) {
    out.set(fragment, position);
    position += fragment.length;
  }
  return out;
}

export class RecordReassembler {
  private readonly max_record_size: number;
  private buffered: Uint8Array = new Uint8Array(0);
  private fragments: Uint8Array[] = [];
  private recordLength = 0;

  constructor(max_record_size: number = DEFAULT_MAX_RECORD) {
    if (!Number.isInteger(max_record_size) || max_record_size < 1) fail(`max record size out of range: ${max_record_size}`);
    this.max_record_size = max_record_size;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buffered.length + chunk.length);
    merged.set(this.buffered, 0);
    merged.set(chunk, this.buffered.length);
    this.buffered = merged;
    const records: Uint8Array[] = [];
    for (;;) {
      if (this.buffered.length < 4) break;
      const header = new DataView(this.buffered.buffer, this.buffered.byteOffset, 4).getUint32(0, false);
      const last = (header & 0x80000000) !== 0;
      const fragmentLength = header & 0x7fffffff;
      if (this.recordLength + fragmentLength > this.max_record_size) {
        this.buffered = new Uint8Array(0);
        this.fragments = [];
        this.recordLength = 0;
        fail(`record exceeds max size ${this.max_record_size}`);
      }
      if (this.buffered.length < 4 + fragmentLength) break;
      const fragment = this.buffered.slice(4, 4 + fragmentLength);
      this.buffered = this.buffered.slice(4 + fragmentLength);
      this.fragments.push(fragment);
      this.recordLength += fragmentLength;
      if (last) {
        const record = new Uint8Array(this.recordLength);
        let position = 0;
        for (const part of this.fragments) {
          record.set(part, position);
          position += part.length;
        }
        records.push(record);
        this.fragments = [];
        this.recordLength = 0;
      }
    }
    return records;
  }
}

export const RPC_VERSION = 2;
export const MSG_CALL = 0;
const MSG_REPLY = 1;
const REPLY_ACCEPTED = 0;
const REPLY_DENIED = 1;
export const AUTH_NULL = 0;
export const AUTH_UNIX = 1;
export const ACCEPT_SUCCESS = 0;
export const ACCEPT_PROG_UNAVAIL = 1;
export const ACCEPT_PROG_MISMATCH = 2;
export const ACCEPT_PROC_UNAVAIL = 3;
export const ACCEPT_GARBAGE_ARGS = 4;
export const ACCEPT_SYSTEM_ERR = 5;
const REJECT_RPC_MISMATCH = 0;
const REJECT_AUTH_ERROR = 1;
const AUTH_BADCRED = 1;

export const PROG_MOUNT = 100005;
export const PROG_NFS = 100003;
export const MOUNT_VERSION = 3;
export const NFS_VERSION = 3;

export interface RpcCall {
  readonly uid: number;
  readonly xid: number;
  readonly prog: number;
  readonly vers: number;
  readonly proc: number;
  readonly args: XdrReader;
}

export class RpcReply {
  readonly writer: XdrWriter = new XdrWriter();

  constructor(xid: number) {
    this.writer.uint32(xid).uint32(MSG_REPLY);
  }

  accepted(acceptStat: number): XdrWriter {
    this.writer.uint32(REPLY_ACCEPTED).uint32(AUTH_NULL).opaqueVariable(new Uint8Array(0)).uint32(acceptStat);
    return this.writer;
  }

  deniedRpcMismatch(): Uint8Array {
    this.writer.uint32(REPLY_DENIED).uint32(REJECT_RPC_MISMATCH).uint32(RPC_VERSION).uint32(RPC_VERSION);
    return this.writer.build();
  }

  deniedAuth(): Uint8Array {
    this.writer.uint32(REPLY_DENIED).uint32(REJECT_AUTH_ERROR).uint32(AUTH_BADCRED);
    return this.writer.build();
  }
}
