import { canonicalizeJcs, decodeUtf8, decodeUtf8Lossy, utf8Bytes } from "@capcli/protocol";
import type { JcsObject, SchemaNode } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { jsonCodec } from "./codec-json.core.js";
import { jsonlCodec } from "./codec-jsonl.core.js";
import { toonCodec } from "./codec-toon.core.js";
import { yamlCodec } from "./codec-yaml.core.js";
import type { FsStateIndex, IndexRow } from "./index-state.core.js";
import { validateMountConfig } from "./mount-config.core.js";
import type { MountConfig } from "./mount-config.core.js";
import type { BundleCellSchema, BundleSchema, BundleViewSchema } from "./schema.core.js";
import { asTransportError } from "./transport.core.js";

export const NFS3_OK = 0;
export const NFS3ERR_PERM = 1;
export const NFS3ERR_NOENT = 2;
export const NFS3ERR_IO = 5;
export const NFS3ERR_ACCES = 13;
export const NFS3ERR_NOTDIR = 20;
export const NFS3ERR_ISDIR = 21;
export const NFS3ERR_INVAL = 22;
export const NFS3ERR_ROFS = 30;
export const NFS3ERR_NAMETOOLONG = 63;
export const NFS3ERR_STALE = 70;
export const NFS3ERR_BADHANDLE = 10001;
export const NFS3ERR_BAD_COOKIE = 10003;
export const NFS3ERR_NOTSUPP = 10004;
export const NFS3ERR_TOOSMALL = 10005;

export class FsNamespaceError extends Error {
  readonly nfsStatus: number;

  constructor(nfsStatus: number, message: string) {
    super(message);
    this.name = "FsNamespaceError";
    this.nfsStatus = nfsStatus;
  }
}

export interface LastError {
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
const HANDLE_MAGIC = utf8Bytes("CFS1");
const HANDLE_HASH_MAGIC = utf8Bytes("CFS1H");
const MAX_HANDLE = 64;

const compareText = (a: string, b: string): number => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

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

const fnv1a32 = (bytes: Uint8Array): number => {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
};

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

const checksumBytes = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, fnv1a32(bytes), false);
  return out;
};

export const encodePk = (pk: string): string => {
  let out = "";
  for (const byte of utf8Bytes(pk)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9._-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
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
  additionalProperties: false,
  meta: {},
});

const primitiveSchema = (primitive: "string" | "int" | "number" | "boolean"): SchemaNode => ({ kind: "primitive", primitive, meta: {} });

function cellSchemaNode(cell: BundleCellSchema, rows: readonly IndexRow[]): SchemaNode {
  if (cell.state_schema !== null && cell.state_schema.kind === "object") return cell.state_schema;
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.doc === "object" && row.doc !== null && !Array.isArray(row.doc)) for (const key of Object.keys(row.doc)) keys.add(key);
  }
  const properties: Record<string, SchemaNode> = {};
  for (const key of [...keys].sort()) properties[key] = { kind: "opaque", meta: {} };
  return objectSchema(properties);
}

function viewSchemaNode(view: BundleViewSchema): SchemaNode {
  const properties: Record<string, SchemaNode> = {};
  for (const column of view.columns) {
    if (column.field_class === "secret" || column.field_class === "noise" || column.field_class === "volatile") continue;
    properties[column.name] = column.type === "json" ? { kind: "opaque", meta: {} } : primitiveSchema(column.type);
  }
  return objectSchema(properties);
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
  private lastErrorChange = 1n;
  private readonly contentCache = new Map<string, CachedContent>();
  private readonly viewCache = new Map<string, CachedViewContent>();
  private readonly hashHandles = new Map<string, string>();
  private hashHandleGeneration = 0;
  readonly mounts: MountConfig;
  private writeStore: WriteBufferStore | null = null;

  constructor(index: FsStateIndex, options: FsNamespaceOptions = {}) {
    this.index = index;
    this.cellFormats = options.cellFormats ?? {};
    this.mounts = options.mounts ?? {};
    validateMountConfig(this.mounts, index.schema);
    this.startSec = Math.floor((options.startTimeMs ?? nowMs()) / 1000);
  }

  setLastError(error: LastError): void {
    this.lastErrorValue = error;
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
    return cellType !== undefined && this.mounts[cellType]?.mode === "rw";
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

  handleForPath(path: string): Uint8Array {
    if (this.hashHandleGeneration !== this.index.generation) {
      this.hashHandles.clear();
      this.hashHandleGeneration = this.index.generation;
    }
    const body = concat([HANDLE_MAGIC, this.generationBytes(), utf8Bytes(path)]);
    const handle = concat([body, checksumBytes(body)]);
    if (handle.length <= MAX_HANDLE) return handle;
    const digest = fnv1a64(path).toString(16).padStart(16, "0");
    this.hashHandles.set(digest, path);
    const hashBody = concat([HANDLE_HASH_MAGIC, this.generationBytes(), utf8Bytes(digest)]);
    return concat([hashBody, checksumBytes(hashBody)]);
  }

  pathForHandle(handle: Uint8Array): string {
    const stale = (): never => {
      throw new FsNamespaceError(NFS3ERR_STALE, "stale or tampered file handle");
    };
    if (handle.length < HANDLE_MAGIC.length + 9 || handle.length > MAX_HANDLE) return stale();
    const body = handle.slice(0, handle.length - 4);
    const checksum = new DataView(handle.buffer, handle.byteOffset + handle.length - 4, 4).getUint32(0, false);
    if (fnv1a32(body) !== checksum) return stale();
    const isHash = HANDLE_HASH_MAGIC.every((byte, index) => body[index] === byte);
    const magicLength = isHash ? HANDLE_HASH_MAGIC.length : HANDLE_MAGIC.length;
    if (!isHash && !HANDLE_MAGIC.every((byte, index) => body[index] === byte)) return stale();
    const generation = new DataView(body.buffer, body.byteOffset + magicLength, 4).getUint32(0, false);
    if (generation !== this.index.generation >>> 0) return stale();
    const payload = body.slice(magicLength + 4);
    if (isHash) {
      const digest = decodeUtf8Lossy(payload);
      const path = this.hashHandles.get(digest);
      if (path === undefined || this.hashHandleGeneration !== this.index.generation) return stale();
      return path;
    }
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
    return [...this.index.list(cellType)].sort((a, b) => compareText(a.partitionKey, b.partitionKey));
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
    return entries.sort((a, b) => compareText(a.name, b.name));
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
    return entries.sort((a, b) => compareText(a.name, b.name));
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

  private rowFileChange(node: FsNode): bigint {
    const row = this.index.get(
      requireField(node.cellType, "cellType", node.path),
      requireField(node.partitionKey, "partitionKey", node.path),
    );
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
      const row = this.index.get(
        requireField(node.cellType, "cellType", node.path),
        requireField(node.partitionKey, "partitionKey", node.path),
      );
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
      const row = this.index.get(cellType, requireField(node.partitionKey, "partitionKey", node.path));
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
