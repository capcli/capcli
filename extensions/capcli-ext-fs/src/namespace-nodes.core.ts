import { cmpLex, decodeUtf8, fromEntries, utf8Bytes } from "@capcli/protocol";
import type { BundleCellSchema, BundleViewSchema, SchemaNode } from "@capcli/protocol";
import { NFS3ERR_STALE, fsStatusError } from "./errno.core.js";
import type { FsDiagCode } from "./errno.core.js";
import type { IndexRow } from "./index-state.wire.js";
import type { MountConfig } from "./mount-config.core.js";

export interface LastError {
  readonly seq: number;
  readonly code: FsDiagCode;
  readonly exit_code: number;
  readonly path: string;
  readonly remedy: string;
  readonly next_command: string;
}

export type CellFormat = "json" | "yaml";

export interface FsNamespaceOptions {
  readonly cell_formats?: Readonly<Record<string, CellFormat>> | undefined;
  readonly start_time_ms?: number | undefined;
  readonly mounts?: MountConfig | undefined;
  readonly handle_secret?: string | undefined;
}

export interface WriteBufferStore {
  bufferBytes(path: string): Uint8Array | undefined;
  bufferNames(cell_type: string): readonly string[];
  onBaseline(node: FsNode): void;
}

export type NodeKind = "root" | "cell_dir" | "row_file" | "buffer_file" | "all_jsonl" | "all_toon" | "view_file" | "last_error";

export interface FsNode {
  readonly path: string;
  readonly name: string;
  readonly kind: NodeKind;
  readonly is_dir: boolean;
  readonly cell_type: string | undefined;
  readonly partition_key: string | undefined;
  readonly view_id: string | undefined;
  readonly format: CellFormat | undefined;
}

export interface FsNodeStat {
  readonly node: FsNode;
  readonly size: number;
  readonly mode: number;
  readonly nlink: number;
  readonly fileid: bigint;
  readonly fsid: bigint;
  readonly mtime_sec: number;
  readonly mtime_nsec: number;
  readonly change: bigint;
  readonly handle: Uint8Array;
}

export const sortedNodes = (entries: FsNode[]): readonly FsNode[] => entries.sort((a, b) => cmpLex(a.name, b.name));

export const requireField = <T>(value: T | undefined, message: string): T => {
  if (value === undefined) throw fsStatusError(NFS3ERR_STALE, message);
  return value;
};
export const nodeField = (value: string | undefined, field: string, path: string): string =>
  requireField(value, `stale node ${path}: missing ${field}`);

export const lastErrorNode = (): FsNode => ({
  path: "/.last_error",
  name: ".last_error",
  kind: "last_error",
  is_dir: false,
  cell_type: undefined,
  partition_key: undefined,
  view_id: undefined,
  format: undefined,
});

export const viewFileNode = (path: string, name: string, view_id: string): FsNode => ({
  path,
  name,
  kind: "view_file",
  is_dir: false,
  cell_type: undefined,
  partition_key: undefined,
  view_id,
  format: undefined,
});

export const cellFileNode = (path: string, name: string, kind: "buffer_file" | "all_jsonl" | "all_toon", cell_type: string): FsNode => ({
  path,
  name,
  kind,
  is_dir: false,
  cell_type,
  partition_key: undefined,
  view_id: undefined,
  format: undefined,
});

export const fnv1a64 = (text: string): bigint => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of utf8Bytes(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash === 0n ? 1n : hash;
};

const WINDOWS_RESERVED_STEMS: readonly string[] = Object.freeze([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CLOCK$",
  ...Array.from({ length: 9 }, (_unused, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_unused, index) => `LPT${index + 1}`),
]);

export const isWindowsReservedStem = (stem: string): boolean => WINDOWS_RESERVED_STEMS.includes(stem.toUpperCase());

export const encodePk = (pk: string): string => {
  const escapeFirst = isWindowsReservedStem(pk);
  let out = "";
  let first = true;
  for (const byte of utf8Bytes(pk)) {
    const char = String.fromCharCode(byte);
    const plain = /[a-z0-9_-]/.test(char) && !(first && escapeFirst);
    out += plain ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    first = false;
  }
  return out;
};

export const decodePk = (encoded: string): string | null => {
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; index += 1) {
    const char = encoded.charAt(index);
    if (char === "%") {
      const hex = encoded.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(char.charCodeAt(0));
    }
  }
  try {
    return decodeUtf8(new Uint8Array(bytes));
  } catch {
    return null;
  }
};

const objectSchema = (properties: Readonly<Record<string, SchemaNode>>): SchemaNode => ({
  kind: "object",
  properties,
  required: [],
  additional_properties: false,
  meta: {},
});

const primitiveSchema = (primitive: "string" | "int" | "number" | "boolean"): SchemaNode => ({ kind: "primitive", primitive, meta: {} });

export function cellSchemaNode(cell: BundleCellSchema, rows: readonly IndexRow[]): SchemaNode {
  if (cell.state_schema !== null && cell.state_schema.kind === "object") return cell.state_schema;
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.doc === "object" && row.doc !== null && !Array.isArray(row.doc)) for (const key of Object.keys(row.doc)) keys.add(key);
  }
  return objectSchema(fromEntries([...keys].sort().map((key): readonly [string, SchemaNode] => [key, { kind: "opaque", meta: {} }])));
}

export function viewSchemaNode(view: BundleViewSchema): SchemaNode {
  const visible = view.columns.filter(
    (column) => column.field_class !== "secret" && column.field_class !== "noise" && column.field_class !== "volatile",
  );
  return objectSchema(
    fromEntries(
      visible.map((column): readonly [string, SchemaNode] => [
        column.name,
        column.type === "json" ? { kind: "opaque", meta: {} } : primitiveSchema(column.type),
      ]),
    ),
  );
}

export function evictOldest<Key, Value>(map: Map<Key, Value>, key: Key, cap: number): void {
  if (map.has(key) || map.size < cap) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}
