import { canonicalizeJcs, cmpLex, decodeUtf8, fromEntries, hmacSha256HexPure, utf8Bytes } from "@capcli/protocol";
import type { JcsObject, SchemaNode } from "@capcli/protocol";
import { nowMs, randomBytes } from "@capcli/runtime";
import { jsonCodec } from "./codec-json.core.js";
import { jsonlCodec } from "./codec-jsonl.core.js";
import { toonCodec } from "./codec-toon.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import { NFS3ERR_IO, NFS3ERR_ISDIR, NFS3ERR_NOENT, NFS3ERR_NOTDIR, NFS3ERR_STALE } from "./errno.core.js";
import type { FsStateIndex, IndexRow } from "./index-state.wire.js";
import { isRwMount, validateMountConfig } from "./mount-config.core.js";
import type { MountConfig } from "./mount-config.core.js";
import type { BundleCellSchema, BundleSchema, BundleViewSchema } from "./schema.core.js";
import { asTransportError } from "./transport.core.js";

export class FsNamespaceError extends Error {
  readonly nfsStatus: number;

  constructor(nfsStatus: number, message: string) {
    super(message);
    this.name = "FsNamespaceError";
    this.nfsStatus = nfsStatus;
  }
}

export interface LastError {
  readonly seq: number;
  readonly code: string;
  readonly exit_code: number;
  readonly path: string;
  readonly remedy: string;
  readonly next_command: string;
}

export type CellFormat = "json" | "yaml";

export interface FsNamespaceOptions {
  readonly cellFormats?: Readonly<Record<string, CellFormat>> | undefined;
  readonly startTimeMs?: number | undefined;
  readonly mounts?: MountConfig | undefined;
  readonly handleSecret?: string | undefined;
}

export interface WriteBufferStore {
  bufferBytes(path: string): Uint8Array | undefined;
  bufferNames(cellType: string): readonly string[];
  onBaseline(node: FsNode): void;
}

export type NodeKind = "root" | "cell_dir" | "row_file" | "buffer_file" | "all_jsonl" | "all_toon" | "view_file" | "last_error";

export interface FsNode {
  readonly path: string;
  readonly name: string;
  readonly kind: NodeKind;
  readonly isDir: boolean;
  readonly cellType: string | undefined;
  readonly partitionKey: string | undefined;
  readonly viewId: string | undefined;
  readonly format: CellFormat | undefined;
}

export interface FsNodeStat {
  readonly node: FsNode;
  readonly size: number;
  readonly mode: number;
  readonly nlink: number;
  readonly fileid: bigint;
  readonly fsid: bigint;
  readonly mtimeSec: number;
  readonly mtimeNsec: number;
  readonly change: bigint;
  readonly handle: Uint8Array;
}

const FSID = 0x63617066n;
const HANDLE_MAGIC = utf8Bytes("CFS2");
const HANDLE_HASH_MAGIC = utf8Bytes("CFS2H");
const HANDLE_MAC_BYTES = 16;
const MAX_CONTENT_CACHE_ENTRIES = 512;
const MAX_VIEW_CACHE_ENTRIES = 128;
const MAX_HASH_HANDLES = 4096;
const MAX_HANDLE = 64;

const sortedNodes = (entries: FsNode[]): readonly FsNode[] => entries.sort((a, b) => cmpLex(a.name, b.name));

const requireField = (value: string | undefined, field: string, path: string): string => {
  if (value === undefined) throw new FsNamespaceError(NFS3ERR_STALE, `stale node ${path}: missing ${field}`);
  return value;
};

const lastErrorNode = (): FsNode => ({
  path: "/.last_error",
  name: ".last_error",
  kind: "last_error",
  isDir: false,
  cellType: undefined,
  partitionKey: undefined,
  viewId: undefined,
  format: undefined,
});

const viewFileNode = (path: string, name: string, viewId: string): FsNode => ({
  path,
  name,
  kind: "view_file",
  isDir: false,
  cellType: undefined,
  partitionKey: undefined,
  viewId,
  format: undefined,
});

const cellFileNode = (path: string, name: string, kind: "buffer_file" | "all_jsonl" | "all_toon", cellType: string): FsNode => ({
  path,
  name,
  kind,
  isDir: false,
  cellType,
  partitionKey: undefined,
  viewId: undefined,
  format: undefined,
});

const fnv1a64 = (text: string): bigint => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of utf8Bytes(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash === 0n ? 1n : hash;
};

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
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

const lenient = { validate: (): readonly string[] => [] };
const json = jsonCodec(lenient);
const yaml = yamlCodec(lenient);
const jsonl = jsonlCodec(lenient);
const toon = toonCodec(lenient);

const objectSchema = (properties: Readonly<Record<string, SchemaNode>>): SchemaNode => ({
  kind: "object",
  properties,
  required: [],
  additional_properties: false,
  meta: {},
});

const primitiveSchema = (primitive: "string" | "int" | "number" | "boolean"): SchemaNode => ({ kind: "primitive", primitive, meta: {} });

function cellSchemaNode(cell: BundleCellSchema, rows: readonly IndexRow[]): SchemaNode {
  if (cell.state_schema !== null && cell.state_schema.kind === "object") return cell.state_schema;
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.doc === "object" && row.doc !== null && !Array.isArray(row.doc)) for (const key of Object.keys(row.doc)) keys.add(key);
  }
  return objectSchema(fromEntries([...keys].sort().map((key): readonly [string, SchemaNode] => [key, { kind: "opaque", meta: {} }])));
}

function viewSchemaNode(view: BundleViewSchema): SchemaNode {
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

interface CachedContent {
  readonly change: bigint;
  readonly generation: number;
  readonly bytes: Uint8Array;
}

interface CachedViewContent extends CachedContent {
  readonly bundleSha: string | null;
  readonly cursor: number;
}

export class FsNamespace {
  private readonly index: FsStateIndex;
  private readonly cellFormats: Readonly<Record<string, CellFormat>>;
  private readonly startSec: number;
  private lastErrorValue: LastError | null = null;
  private lastErrorSeq = 0;
  private lastErrorChange = 1n;
  private readonly contentCache = new Map<string, CachedContent>();
  private readonly viewCache = new Map<string, CachedViewContent>();
  private readonly hashHandles = new Map<string, string>();
  private hashHandleGeneration = 0;
  private readonly handleSecret: string;
  readonly mounts: MountConfig;
  private writeStore: WriteBufferStore | null = null;

  constructor(index: FsStateIndex, options: FsNamespaceOptions = {}) {
    this.index = index;
    this.cellFormats = options.cellFormats ?? {};
    this.mounts = options.mounts ?? {};
    validateMountConfig(this.mounts, index.schema);
    if (options.handleSecret !== undefined && options.handleSecret.length < 32)
      throw new FsNamespaceError(NFS3ERR_IO, "handleSecret must be at least 32 characters");
    this.handleSecret = options.handleSecret ?? [...randomBytes(32)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    this.startSec = Math.floor((options.startTimeMs ?? nowMs()) / 1000);
  }

  setLastError(error: Omit<LastError, "seq">): void {
    this.lastErrorSeq += 1;
    this.lastErrorValue = { seq: this.lastErrorSeq, ...error };
    this.lastErrorChange += 1n;
  }

  clearLastError(): void {
    if (this.lastErrorValue === null) return;
    this.lastErrorValue = null;
    this.lastErrorChange += 1n;
  }

  get lastError(): LastError | null {
    return this.lastErrorValue;
  }

  attachWriteStore(store: WriteBufferStore): void {
    this.writeStore = store;
  }

  isRwCell(cellType: string | undefined): boolean {
    return isRwMount(this.mounts, cellType);
  }

  hasRwMounts(): boolean {
    return Object.values(this.mounts).some((config) => config.mode === "rw");
  }

  formatFor(cellType: string): CellFormat {
    const mountFormat = this.mounts[cellType]?.format;
    if (mountFormat !== undefined) return mountFormat;
    const override = this.cellFormats[cellType];
    if (override !== undefined) return override;
    const meta = this.index.schema?.cells[cellType]?.meta;
    const hint = meta?.["fs.format"] ?? meta?.["fs"];
    return hint === "yaml" ? "yaml" : "json";
  }

  private generationBytes(): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, this.index.generation >>> 0, false);
    return out;
  }

  private handleMac(body: Uint8Array): Uint8Array {
    const hexBody = [...body].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const macHex = hmacSha256HexPure(this.handleSecret, hexBody).slice(0, HANDLE_MAC_BYTES * 2);
    const out = new Uint8Array(HANDLE_MAC_BYTES);
    for (let index = 0; index < HANDLE_MAC_BYTES; index += 1) out[index] = Number.parseInt(macHex.slice(index * 2, index * 2 + 2), 16);
    return out;
  }

  private signedHandle(body: Uint8Array): Uint8Array {
    return concat([body, this.handleMac(body)]);
  }

  handleForPath(path: string): Uint8Array {
    if (this.hashHandleGeneration !== this.index.generation) {
      this.hashHandles.clear();
      this.hashHandleGeneration = this.index.generation;
    }
    const body = concat([HANDLE_MAGIC, this.generationBytes(), utf8Bytes(path)]);
    const handle = this.signedHandle(body);
    if (handle.length <= MAX_HANDLE) return handle;
    const digestHex = hmacSha256HexPure(this.handleSecret, `path:${path}`).slice(0, 32);
    if (!this.hashHandles.has(digestHex) && this.hashHandles.size >= MAX_HASH_HANDLES) {
      const oldest = this.hashHandles.keys().next().value;
      if (oldest !== undefined) this.hashHandles.delete(oldest);
    }
    this.hashHandles.set(digestHex, path);
    const digest = new Uint8Array(16);
    for (let index = 0; index < 16; index += 1) digest[index] = Number.parseInt(digestHex.slice(index * 2, index * 2 + 2), 16);
    return this.signedHandle(concat([HANDLE_HASH_MAGIC, this.generationBytes(), digest]));
  }

  private handleMagicOf(body: Uint8Array): { readonly isHash: boolean; readonly magicLength: number } | null {
    const isHash = HANDLE_HASH_MAGIC.every((byte, index) => body[index] === byte);
    if (!isHash && !HANDLE_MAGIC.every((byte, index) => body[index] === byte)) return null;
    return { isHash, magicLength: isHash ? HANDLE_HASH_MAGIC.length : HANDLE_MAGIC.length };
  }

  private handleMacValid(handle: Uint8Array, body: Uint8Array): boolean {
    const mac = handle.slice(handle.length - HANDLE_MAC_BYTES);
    const expected = this.handleMac(body);
    let diff = 0;
    for (let index = 0; index < HANDLE_MAC_BYTES; index += 1) diff |= (mac[index] ?? 0) ^ (expected[index] ?? 0);
    return diff === 0;
  }

  private hashHandlePath(payload: Uint8Array): string | null {
    if (payload.length !== 16) return null;
    const digestHex = [...payload].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const path = this.hashHandles.get(digestHex);
    if (path === undefined || this.hashHandleGeneration !== this.index.generation) return null;
    return path;
  }

  pathForHandle(handle: Uint8Array): string {
    const stale = (): never => {
      throw new FsNamespaceError(NFS3ERR_STALE, "stale or tampered file handle");
    };
    if (handle.length < HANDLE_MAGIC.length + 4 + HANDLE_MAC_BYTES + 1 || handle.length > MAX_HANDLE) return stale();
    const body = handle.slice(0, handle.length - HANDLE_MAC_BYTES);
    if (!this.handleMacValid(handle, body)) return stale();
    const magic = this.handleMagicOf(body);
    if (magic === null) return stale();
    const { isHash, magicLength } = magic;
    const generation = new DataView(body.buffer, body.byteOffset + magicLength, 4).getUint32(0, false);
    if (generation !== this.index.generation >>> 0) return stale();
    const payload = body.slice(magicLength + 4);
    if (isHash) return this.hashHandlePath(payload) ?? stale();
    try {
      return decodeUtf8(payload);
    } catch {
      return stale();
    }
  }

  rootNode(): FsNode {
    return {
      path: "/",
      name: "/",
      kind: "root",
      isDir: true,
      cellType: undefined,
      partitionKey: undefined,
      viewId: undefined,
      format: undefined,
    };
  }

  private liveRows(cellType: string): readonly IndexRow[] {
    return [...this.index.list(cellType)].sort((a, b) => cmpLex(a.partitionKey, b.partitionKey));
  }

  private cellNode(cellType: string): FsNode {
    return {
      path: `/${cellType}`,
      name: cellType,
      kind: "cell_dir",
      isDir: true,
      cellType,
      partitionKey: undefined,
      viewId: undefined,
      format: undefined,
    };
  }

  private rowNode(cellType: string, pk: string): FsNode {
    const format = this.formatFor(cellType);
    const name = `${encodePk(pk)}.${format}`;
    return {
      path: `/${cellType}/${name}`,
      name,
      kind: "row_file",
      isDir: false,
      cellType,
      partitionKey: pk,
      viewId: undefined,
      format,
    };
  }

  resolvePath(path: string): FsNode | null {
    if (path === "/") return this.rootNode();
    if (path === "/.last_error") return lastErrorNode();
    const schema = this.index.schema;
    if (schema === null) return null;
    const parts = path.split("/").filter((part) => part.length > 0);
    if (parts.length === 1) return this.resolveRootEntry(path, parts[0], schema);
    if (parts.length === 2) return this.resolveCellEntry(path, parts[0], parts[1], schema);
    return null;
  }

  private resolveRootEntry(path: string, name: string | undefined, schema: BundleSchema): FsNode | null {
    if (name === undefined) return null;
    if (schema.cells[name] !== undefined) return this.cellNode(name);
    if (!name.endsWith(".toon")) return null;
    const viewId = name.slice(0, -".toon".length);
    if (schema.views[viewId] === undefined) return null;
    return viewFileNode(path, name, viewId);
  }

  private resolveCellEntry(path: string, cellType: string | undefined, name: string | undefined, schema: BundleSchema): FsNode | null {
    if (cellType === undefined || name === undefined) return null;
    if (schema.cells[cellType] === undefined) return null;
    if (name === "_all.jsonl") return cellFileNode(path, name, "all_jsonl", cellType);
    if (name === "_all.toon") return cellFileNode(path, name, "all_toon", cellType);
    if (this.writeStore?.bufferBytes(path) !== undefined) return cellFileNode(path, name, "buffer_file", cellType);
    return this.resolveRowEntry(cellType, name);
  }

  private resolveRowEntry(cellType: string, name: string): FsNode | null {
    const suffix = `.${this.formatFor(cellType)}`;
    if (!name.endsWith(suffix)) return null;
    const stem = name.slice(0, -suffix.length);
    const pk = decodePk(stem);
    if (pk === null || pk.length === 0 || encodePk(pk) !== stem) return null;
    const row = this.index.get(cellType, pk);
    if (row === undefined || row.doc === null || row.deletedAt !== null || row.evicted || row.orphan) return null;
    if (this.index.list(cellType).every((candidate) => candidate.partitionKey !== pk)) return null;
    return this.rowNode(cellType, pk);
  }

  resolveHandle(handle: Uint8Array): FsNode {
    const path = this.pathForHandle(handle);
    const node = this.resolvePath(path);
    if (node === null) throw new FsNamespaceError(NFS3ERR_STALE, `stale file handle for ${path}`);
    return node;
  }

  lookup(dir: FsNode, name: string): FsNode {
    if (!dir.isDir) throw new FsNamespaceError(NFS3ERR_NOTDIR, `${dir.path} is not a directory`);
    if (name === ".") return dir;
    if (name === "..") {
      if (dir.kind === "root") return dir;
      return this.rootNode();
    }
    const path = dir.path === "/" ? `/${name}` : `${dir.path}/${name}`;
    const node = this.resolvePath(path);
    if (node === null) throw new FsNamespaceError(NFS3ERR_NOENT, `no such entry: ${path}`);
    return node;
  }

  list(dir: FsNode): readonly FsNode[] {
    if (!dir.isDir) throw new FsNamespaceError(NFS3ERR_NOTDIR, `${dir.path} is not a directory`);
    if (dir.kind === "root") return this.listRoot();
    if (dir.kind === "cell_dir" && dir.cellType !== undefined) return this.listCellDir(dir, dir.cellType);
    return [];
  }

  private listRoot(): readonly FsNode[] {
    const entries: FsNode[] = [];
    const schema = this.index.schema;
    if (schema !== null) {
      for (const cellType of Object.keys(schema.cells).sort()) entries.push(this.cellNode(cellType));
      for (const viewId of Object.keys(schema.views).sort()) entries.push(viewFileNode(`/${viewId}.toon`, `${viewId}.toon`, viewId));
    }
    entries.push(lastErrorNode());
    return sortedNodes(entries);
  }

  private listCellDir(dir: FsNode, cellType: string): readonly FsNode[] {
    const entries: FsNode[] = [];
    const liveNames = new Set<string>();
    for (const row of this.liveRows(cellType)) {
      const node = this.rowNode(cellType, row.partitionKey);
      liveNames.add(node.name);
      entries.push(node);
    }
    for (const name of this.writeStore?.bufferNames(cellType) ?? []) {
      if (liveNames.has(name)) continue;
      entries.push(cellFileNode(`${dir.path}/${name}`, name, "buffer_file", cellType));
    }
    entries.push(
      cellFileNode(`${dir.path}/_all.jsonl`, "_all.jsonl", "all_jsonl", cellType),
      cellFileNode(`${dir.path}/_all.toon`, "_all.toon", "all_toon", cellType),
    );
    return sortedNodes(entries);
  }

  private rowChange(row: IndexRow): bigint {
    return BigInt(row.commitSeq) * 4294967296n + BigInt(row.stateEpoch);
  }

  private dirChange(cellType: string): bigint {
    let change = BigInt(this.index.cursor);
    for (const row of this.liveRows(cellType)) change += this.rowChange(row) + 1n;
    return change;
  }

  private rootChange(): bigint {
    return BigInt(this.index.cursor) + (fnv1a64(this.index.bundleSha256 ?? "") % 1000003n);
  }

  private rowForNode(node: FsNode): IndexRow | undefined {
    return this.index.get(requireField(node.cellType, "cellType", node.path), requireField(node.partitionKey, "partitionKey", node.path));
  }

  private rowFileChange(node: FsNode): bigint {
    const row = this.rowForNode(node);
    return row === undefined ? 0n : this.rowChange(row);
  }

  private bufferChange(node: FsNode): bigint {
    return BigInt(this.writeStore?.bufferBytes(node.path)?.length ?? 0) + BigInt(this.index.cursor);
  }

  private changeFor(node: FsNode): bigint {
    switch (node.kind) {
      case "root":
        return this.rootChange();
      case "cell_dir":
        return this.dirChange(requireField(node.cellType, "cellType", node.path));
      case "row_file":
        return this.rowFileChange(node);
      case "all_jsonl":
      case "all_toon":
        return this.dirChange(requireField(node.cellType, "cellType", node.path));
      case "view_file":
        return BigInt(this.index.cursor) + (fnv1a64(requireField(node.viewId, "viewId", node.path)) % 1000003n);
      case "buffer_file":
        return this.bufferChange(node);
      case "last_error":
        return this.lastErrorChange;
    }
  }

  private mtimeFor(node: FsNode): number {
    if (node.kind === "row_file") {
      const row = this.rowForNode(node);
      if (row !== undefined) return this.startSec + row.commitSeq;
    }
    if (node.kind === "cell_dir" || node.kind === "all_jsonl" || node.kind === "all_toon") {
      const rows = this.liveRows(requireField(node.cellType, "cellType", node.path));
      const maxCommit = rows.reduce((max, row) => Math.max(max, row.commitSeq), 0);
      return this.startSec + maxCommit;
    }
    return this.startSec + this.index.cursor;
  }

  private cellSchemaFor(cellType: string): BundleCellSchema {
    const cell = this.index.schema?.cells[cellType];
    if (cell === undefined) throw new FsNamespaceError(NFS3ERR_STALE, `stale cell ${cellType}`);
    return cell;
  }

  private viewSchemaFor(viewId: string): BundleViewSchema {
    const view = this.index.schema?.views[viewId];
    if (view === undefined) throw new FsNamespaceError(NFS3ERR_STALE, `stale view ${viewId}`);
    return view;
  }

  private encodeRow(cellType: string, row: IndexRow): Uint8Array {
    const schema = cellSchemaNode(this.cellSchemaFor(cellType), [row]);
    return this.formatFor(cellType) === "yaml" ? yaml.encode(row.doc, schema) : json.encode(row.doc, schema);
  }

  private encodeAll(cellType: string, kind: "all_jsonl" | "all_toon"): Uint8Array {
    const rows = this.liveRows(cellType);
    const schema = cellSchemaNode(this.cellSchemaFor(cellType), rows);
    const docs = rows.map((row) => row.doc);
    return kind === "all_jsonl" ? jsonl.encode(docs, schema) : toon.encode(docs, schema);
  }

  private lastErrorBytes(): Uint8Array {
    const value: JcsObject = this.lastErrorValue === null ? {} : { ...this.lastErrorValue };
    return utf8Bytes(`${canonicalizeJcs(value)}\n`);
  }

  async readContent(node: FsNode): Promise<Uint8Array> {
    const buffered = this.writeStore?.bufferBytes(node.path);
    const bytes = await this.contentBytes(node);
    if (node.kind === "row_file" && buffered === undefined) this.writeStore?.onBaseline(node);
    return bytes;
  }

  private async contentBytes(node: FsNode): Promise<Uint8Array> {
    if (node.isDir) throw new FsNamespaceError(NFS3ERR_ISDIR, `${node.path} is a directory`);
    if (node.kind === "buffer_file") return this.writeStore?.bufferBytes(node.path) ?? new Uint8Array(0);
    const buffered = this.writeStore?.bufferBytes(node.path);
    if (buffered !== undefined) return buffered;
    if (node.kind === "last_error") return this.lastErrorBytes();
    if (node.kind === "view_file") return this.readViewContent(node);
    return this.readCachedContent(node);
  }

  private async queryViewRows(node: FsNode, viewId: string): Promise<readonly JcsObject[]> {
    try {
      return await this.index.queryView(viewId);
    } catch (error) {
      const transport = asTransportError(error);
      this.setLastError({
        code: transport.code,
        exit_code: 5,
        path: node.path,
        remedy: transport.remedy ?? transport.message,
        next_command: `capcli query ${viewId}`,
      });
      throw new FsNamespaceError(NFS3ERR_IO, `view query failed for ${viewId}: ${transport.message}`);
    }
  }

  private async readViewContent(node: FsNode): Promise<Uint8Array> {
    const viewId = requireField(node.viewId, "viewId", node.path);
    const cached = this.viewCache.get(viewId);
    if (
      cached !== undefined &&
      cached.bundleSha === this.index.bundleSha256 &&
      cached.cursor === this.index.cursor &&
      cached.generation === this.index.generation
    )
      return cached.bytes;
    const cursorAtQuery = this.index.cursor;
    const generationAtQuery = this.index.generation;
    const rows = await this.queryViewRows(node, viewId);
    const bytes = toon.encode(rows, viewSchemaNode(this.viewSchemaFor(viewId)));
    if (!this.viewCache.has(viewId) && this.viewCache.size >= MAX_VIEW_CACHE_ENTRIES) {
      const oldest = this.viewCache.keys().next().value;
      if (oldest !== undefined) this.viewCache.delete(oldest);
    }
    this.viewCache.set(viewId, {
      change: this.changeFor(node),
      generation: generationAtQuery,
      bytes,
      bundleSha: this.index.bundleSha256,
      cursor: cursorAtQuery,
    });
    return bytes;
  }

  private encodeNodeContent(node: FsNode): Uint8Array {
    if (node.kind === "row_file") {
      const cellType = requireField(node.cellType, "cellType", node.path);
      const row = this.rowForNode(node);
      if (row === undefined || row.doc === null) throw new FsNamespaceError(NFS3ERR_STALE, `stale row file ${node.path}`);
      return this.encodeRow(cellType, row);
    }
    if (node.kind === "all_jsonl" || node.kind === "all_toon")
      return this.encodeAll(requireField(node.cellType, "cellType", node.path), node.kind);
    throw new FsNamespaceError(NFS3ERR_STALE, `stale node ${node.path}`);
  }

  private readCachedContent(node: FsNode): Uint8Array {
    const change = this.changeFor(node);
    const cached = this.contentCache.get(node.path);
    if (cached !== undefined && cached.change === change && cached.generation === this.index.generation) return cached.bytes;
    const bytes = this.encodeNodeContent(node);
    if (!this.contentCache.has(node.path) && this.contentCache.size >= MAX_CONTENT_CACHE_ENTRIES) {
      const oldest = this.contentCache.keys().next().value;
      if (oldest !== undefined) this.contentCache.delete(oldest);
    }
    this.contentCache.set(node.path, { change, generation: this.index.generation, bytes });
    return bytes;
  }

  private modeFor(node: FsNode, rw: boolean): number {
    if (node.isDir) return rw ? 0o755 : 0o555;
    if (rw && (node.kind === "row_file" || node.kind === "buffer_file")) return 0o644;
    return 0o444;
  }

  async stat(node: FsNode): Promise<FsNodeStat> {
    let size = 0;
    if (!node.isDir) size = (await this.contentBytes(node)).length;
    const rw = this.isRwCell(node.cellType);
    return this.statOf(node, size, this.modeFor(node, rw), node.isDir ? 2 : 1);
  }

  private statOf(node: FsNode, size: number, mode: number, nlink: number): FsNodeStat {
    return {
      node,
      size,
      mode,
      nlink,
      fileid: fnv1a64(node.path),
      fsid: FSID,
      mtimeSec: this.mtimeFor(node),
      mtimeNsec: 0,
      change: this.changeFor(node),
      handle: this.handleForPath(node.path),
    };
  }

  private cachedViewSize(node: FsNode): number {
    if (node.viewId === undefined) return 0;
    const cached = this.viewCache.get(node.viewId);
    if (cached === undefined || cached.cursor !== this.index.cursor || cached.generation !== this.index.generation) return 0;
    return cached.bytes.length;
  }

  async statLenient(node: FsNode): Promise<FsNodeStat> {
    try {
      return await this.stat(node);
    } catch (error) {
      if (node.kind !== "view_file") throw error;
      return this.statOf(node, this.cachedViewSize(node), this.isRwCell(node.cellType) ? 0o644 : 0o444, 1);
    }
  }

  directoryVerifier(dir: FsNode, entries: readonly FsNode[]): Uint8Array {
    const fingerprint = entries.map((entry) => `${entry.name}:${this.changeFor(entry).toString()}`).join("\n");
    const hash = fnv1a64(`${dir.path}\0${this.index.bundleSha256 ?? ""}\0${this.index.generation}\0${fingerprint}`);
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, hash, false);
    return out;
  }

  totalBytesAndFiles(): { readonly bytes: number; readonly files: number } {
    let files = 1;
    const schema = this.index.schema;
    if (schema !== null) {
      files += Object.keys(schema.cells).length + Object.keys(schema.views).length;
      for (const cellType of Object.keys(schema.cells)) files += this.liveRows(cellType).length + 2;
    }
    let bytes = 0;
    for (const cached of this.contentCache.values()) bytes += cached.bytes.length;
    return { bytes, files };
  }
}
