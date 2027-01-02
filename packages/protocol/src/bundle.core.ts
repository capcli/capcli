import { decodeBase64Pure, encodeBase64Pure } from "./bytes.core.js";
import { decodeCellConcurrencyCore, decodeTransitionsCore } from "./cell-manifest.core.js";
import { ARCHIVE_LIMITS, FROZEN_LIMITS, SHA256_HEX_RE, assertEntityId } from "./constants.core.js";
import type { DecodeOpts } from "./decode.core.js";
import { assertClosedKeys, decodeStruct } from "./decode.core.js";
import { DiagCode, createCapcliError, failCore } from "./diagnostics.core.js";
import { parseJcs } from "./jcs.core.js";
import { isModuleIdCore, isModuleSourcePath, isSnakeNameCore } from "./module.core.js";
import { assertSafeRelativePath, isPortableRelativePathCore, pathFoldKeyCore } from "./path.core.js";
import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
import { cmpLex, fromEntries, isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./record.core.js";
import { decodeSchemaNodeCore } from "./schema.core.js";
import type { BundleCellSchema, BundleMessageSchema, BundleSchema, BundleViewSchema } from "./system.types.js";
import type { RegistryFieldClass } from "./system.types.js";
import { VIEW_FIELD_CLASSES, decodeViewColumnCore } from "./view.core.js";
import type { JcsObject, JcsValue, SchemaMetaMap, SchemaNode } from "./wire.types.js";

export const BUNDLE_FILE_RE: RegExp =
  /^(?:registry\.json|contracts\.d\.ts|bundle\.sig\.json|vault_refs\.json|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;

const assertArchiveEntryPath = (entry: SourceArchiveEntry, seen: ReadonlySet<string>): string => {
  const path = assertSafeRelativePath(entry.path);
  if (path.split("/").some((seg) => ARCHIVE_LIMITS.SKIP_DIRS.includes(seg))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `forbidden archive path ${path}`, culprit: "caller" });
  }
  if (seen.has(path))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `duplicate archive path ${path}`, culprit: "caller" });
  return path;
};

export function assertArchiveFileCount(fileCount: number): void {
  if (fileCount > ARCHIVE_LIMITS.MAX_FILES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`, "caller", {
      measured: fileCount,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
}

export function assertPortableArchiveEntries(entries: readonly SourceArchiveEntry[]): void {
  const folded = new Set<string>();
  for (const entry of entries) {
    if (!isPortableRelativePathCore(entry.path)) failCore(DiagCode.E_CONTRACT_VIOLATION, `forbidden archive path ${entry.path}`, "caller");
    const key = pathFoldKeyCore(entry.path);
    if (folded.has(key)) failCore(DiagCode.E_CONTRACT_VIOLATION, `duplicate archive path ${entry.path}`, "caller");
    folded.add(key);
  }
}

export function normalizeArchiveEntries(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertEntityId(sliceCell, "slice cell") : undefined;
  assertArchiveFileCount(entries.length);
  const seen = new Set<string>();
  const out: SourceArchiveEntry[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const path = assertArchiveEntryPath(entry, seen);
    if (path === ".capcli-root" || path === "instance.json") continue;
    seen.add(path);
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > ARCHIVE_LIMITS.MAX_BYTES)
      failCore(DiagCode.E_EGRESS_OVERFLOW, `archive exceeds ${ARCHIVE_LIMITS.MAX_BYTES} bytes`, "caller", {
        measured: totalBytes,
        ceiling: ARCHIVE_LIMITS.MAX_BYTES,
      });
    out.push({ path, bytes: entry.bytes.slice() });
  }
  out.sort((a, b) => cmpLex(a.path, b.path));
  return { entries: out, ...(slice !== undefined ? { slice } : {}) };
}

export function archivePathModule(path: string): string | undefined {
  const segments = path.split("/");
  if (!isPortableRelativePathCore(path)) failCore(DiagCode.E_CONTRACT_VIOLATION, `forbidden archive path ${path}`, "caller");
  if (segments.some((segment) => segment.toLowerCase() === "private"))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `forbidden private archive path ${path}`, "caller");
  if (segments[0] !== "modules") {
    if (segments[0]?.toLowerCase() === "modules")
      failCore(DiagCode.E_CONTRACT_VIOLATION, `malformed module archive path ${path}`, "caller");
    return undefined;
  }
  const module_id = segments[1];
  if (module_id === undefined || segments.length < 3 || !isModuleIdCore(module_id))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `malformed module archive path ${path}`, "caller");
  return module_id;
}

export function filterArchiveEntries(entries: readonly SourceArchiveEntry[], slice?: string): readonly SourceArchiveEntry[] {
  assertPortableArchiveEntries(entries);
  const classified = entries.map((entry) => ({ entry, module_id: archivePathModule(entry.path) }));
  const slice_module = slice !== undefined && slice.length > 0 && classified.some((item) => item.module_id === slice) ? slice : undefined;
  return classified
    .filter((item) =>
      slice_module !== undefined
        ? item.entry.path === "system.manifest" || (item.module_id === slice_module && isModuleSourcePath(item.entry.path))
        : item.module_id === undefined || isModuleSourcePath(item.entry.path),
    )
    .map((item) => item.entry);
}

export type ArchiveEntryFilter = (entries: readonly SourceArchiveEntry[], slice: string | undefined) => readonly SourceArchiveEntry[];

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return { slice_cell: archive.slice ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Pure(e.bytes) })) };
}

function assertArchiveShape(rawArchive: JcsValue): asserts rawArchive is JcsObject & { readonly entries: readonly JcsValue[] } {
  if (!isJcsObject(rawArchive) || !isArrayOf(rawArchive["entries"]))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "invalid transport archive", "caller");
  assertClosedKeys(rawArchive, ["slice_cell", "entries"], "archive");
  const rawSlice = rawArchive["slice_cell"];
  if (rawSlice !== undefined && rawSlice !== null && typeof rawSlice !== "string")
    failCore(DiagCode.E_CONTRACT_VIOLATION, "invalid transport archive slice_cell", "caller");
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined, filter?: ArchiveEntryFilter): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (rawArchive === null) failCore(DiagCode.E_CONTRACT_VIOLATION, "archive must not be null; omit it instead", "caller");
  assertArchiveShape(rawArchive);
  const rawSlice = rawArchive["slice_cell"];
  assertArchiveFileCount(rawArchive["entries"].length);
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || e["path"].length === 0 || typeof e["b64"] !== "string")
      failCore(DiagCode.E_CONTRACT_VIOLATION, "corrupt transport archive entry", "caller");
    assertClosedKeys(e, ["path", "b64"], "archive entry");
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      failCore(DiagCode.E_EGRESS_OVERFLOW, "archive exceeds RPC ceiling", "caller", {
        measured: totalB64,
        ceiling: FROZEN_LIMITS.MAX_RPC_BYTES,
      });
    return { path: e["path"], bytes: decodeBase64Pure(e["b64"]) };
  });
  assertPortableArchiveEntries(entries);
  const slice = typeof rawSlice === "string" && rawSlice.length > 0 ? rawSlice : undefined;
  const filtered = filter === undefined ? entries : filter(entries, slice);
  const normalized = normalizeArchiveEntries(filtered, slice);
  return { entries: normalized.entries, ...(slice !== undefined ? { slice } : {}) };
}

export function mapBlobRefs(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (isArrayOf(value)) return value.map((item) => mapBlobRefs(item, resolve));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, mapBlobRefs(v, resolve)]));
  return value;
}

export function assertResolvedPayload(value: JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:"))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "unresolved @blob: reference in remote payload", culprit: "caller" });
  if (isArrayOf(value)) return value.map((item) => assertResolvedPayload(item));
  if (isJcsObject(value)) return fromEntries(objectEntries(value).map(([k, v]) => [k, assertResolvedPayload(v)]));
  return value;
}

export interface ManifestAnchor {
  readonly version: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface ManifestAnchorParseOptions {
  readonly label: string;
  readonly file_pattern?: RegExp | undefined;
  readonly expected_version?: string | undefined;
}

const validEntryPath = (rel: string, pattern: RegExp | undefined): boolean => {
  if (rel.length === 0 || rel.includes("..")) return false;
  return pattern === undefined ? !rel.startsWith("/") : pattern.test(rel);
};

const parseManifestObject = (text: string, label: string): JcsObject => {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(text);
  } catch {
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${label} manifest.json is corrupt`, culprit: "engine" });
  }
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${label} manifest must be an object`, culprit: "engine" });
  return parsed;
};

const manifestVersionOf = (parsed: JcsObject, opts: ManifestAnchorParseOptions): string => {
  const rawVersion = parsed["version"];
  if ((typeof rawVersion !== "string" && typeof rawVersion !== "number") || rawVersion === null)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest missing version`, culprit: "engine" });
  const version = String(rawVersion);
  if (version.length === 0)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest version is empty`, culprit: "engine" });
  if (opts.expected_version !== undefined && version !== opts.expected_version)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `${opts.label} manifest version ${version} != expected ${opts.expected_version}`,
      culprit: "engine",
    });
  return version;
};

const manifestFilesOf = (parsed: JcsObject, opts: ManifestAnchorParseOptions): Readonly<Record<string, string>> => {
  const filesRaw = parsed["files"];
  if (!isJcsObject(filesRaw))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest missing files`, culprit: "engine" });
  const entries = objectEntries(filesRaw);
  if (entries.length === 0)
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest has no files`, culprit: "engine" });
  const files: Record<string, string> = {};
  for (const [name, hash] of entries) {
    if (!validEntryPath(name, opts.file_pattern) || typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: `${opts.label} manifest corrupt entry ${name}`, culprit: "engine" });
    }
    files[name] = hash;
  }
  return Object.freeze(files);
};

export function parseManifestAnchorCore(text: string, opts: ManifestAnchorParseOptions): ManifestAnchor {
  const parsed = parseManifestObject(text, opts.label);
  return { version: manifestVersionOf(parsed, opts), files: manifestFilesOf(parsed, opts) };
}

export function assertManifestHashesCore(
  manifest: ManifestAnchor,
  actualHashes: Readonly<Record<string, string>>,
  expected_version?: string,
): void {
  if (expected_version !== undefined && manifest.version !== expected_version)
    throw createCapcliError({
      code: "E_SCHEMA_DRIFT",
      remedy: `manifest version ${manifest.version} != expected ${expected_version}`,
      culprit: "engine",
    });
  const manifestNames = Object.keys(manifest.files).sort(cmpLex);
  const actualNames = Object.keys(actualHashes).sort(cmpLex);
  if (manifestNames.join("\n") !== actualNames.join("\n"))
    throw createCapcliError({ code: "E_SCHEMA_DRIFT", remedy: "files differ from manifest file list", culprit: "engine" });
  for (const name of manifestNames) {
    if (actualHashes[name] !== manifest.files[name])
      throw createCapcliError({
        code: "E_SCHEMA_DRIFT",
        remedy: `file ${name} sha256 mismatch with manifest`,
        culprit: "engine",
      });
  }
}

type BundleFail = (message: string) => never;

const FORBIDDEN_META_NAMES: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype", "con", "prn", "aux", "nul"]);

const nullRecord = <Value>(): Record<string, Value> => {
  const out: Record<string, Value> = {};
  Reflect.setPrototypeOf(out, null);
  return out;
};

function bundleDecoder(fail: BundleFail) {
  const reqSnakeName = (name: string, path: string): string =>
    isSnakeNameCore(name) ? name : fail(`${path} name ${JSON.stringify(name)} must be snake_case and not a reserved name`);
  const assertUniqueSnakeNames = (names: readonly string[], path: string): void => {
    const seen = new Set<string>();
    for (const name of names) {
      reqSnakeName(name, path);
      if (seen.has(name)) fail(`${path} duplicates ${JSON.stringify(name)}`);
      seen.add(name);
    }
  };
  const scalarOf = (value: unknown, label: string): string | number | boolean =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : fail(`${label} must be a scalar`);
  const metaMap = (value: unknown, path: string): SchemaMetaMap => {
    if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
    const out = nullRecord<string | number | boolean>();
    for (const [entryKey, item] of objectEntries(value)) {
      if (FORBIDDEN_META_NAMES.includes(entryKey)) fail(`${path}.${entryKey} is a reserved name`);
      out[entryKey] = scalarOf(item, `${path}.${entryKey}`);
    }
    return out;
  };
  const schemaNode = (value: unknown, path: string): SchemaNode => {
    if (!isJcsObject(value)) return fail(`${path} must be a schema node object`);
    return decodeSchemaNodeCore(value, path, (remedy) => fail(`${path}: ${remedy}`), 0);
  };
  const fieldClasses = (value: unknown, path: string): Readonly<Record<string, RegistryFieldClass>> => {
    if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
    const out = nullRecord<RegistryFieldClass>();
    for (const key of Object.keys(value)) {
      for (const segment of key.split(".")) reqSnakeName(segment, `${path}.${key}`);
      const raw = value[key];
      const hit = typeof raw === "string" ? pickOneOf(VIEW_FIELD_CLASSES, raw) : undefined;
      if (hit === undefined) return fail(`${path}.${key} must be one of: ${VIEW_FIELD_CLASSES.join(", ")}`);
      out[key] = hit;
    }
    return out;
  };
  const messageSchema = (value: unknown, path: string): BundleMessageSchema => {
    const spec = decodeStruct(
      value,
      {
        require_clean: { kind: "boolean", label: `${path}.require_clean` },
        require_right: { kind: "string", optional: true, non_empty: true, label: `${path}.require_right` },
        transitions: {
          kind: "custom",
          optional: true,
          decode: (raw) => (raw === undefined ? undefined : decodeTransitionsCore(raw, `${path}.transitions`, fail)),
        },
        schema: {
          kind: "custom",
          required_message: `${path}.schema must be a schema node object`,
          decode: (raw) => schemaNode(raw, `${path}.schema`),
        },
      },
      { label: path, fail },
    );
    return {
      require_clean: spec.require_clean,
      ...(spec.require_right !== undefined ? { require_right: spec.require_right } : {}),
      ...(spec.transitions !== undefined ? { transitions: spec.transitions } : {}),
      schema: spec.schema,
    };
  };
  const recordOf = <Value>(
    value: unknown,
    path: string,
    decodeEntry: (item: unknown, path: string, key: string) => Value,
  ): Record<string, Value> => {
    if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
    const out = nullRecord<Value>();
    for (const [key, item] of objectEntries(value)) {
      reqSnakeName(key, path);
      out[key] = decodeEntry(item, `${path}.${key}`, key);
    }
    return out;
  };
  const cellSchema = (value: unknown, path: string): BundleCellSchema => {
    const spec = decodeStruct(
      value,
      {
        schema_ver: { kind: "int", min: 0, label: `${path}.schema_ver` },
        concurrency: {
          kind: "custom",
          required_message: `${path}.concurrency must be an object`,
          decode: (raw) => decodeCellConcurrencyCore(raw, `${path}.concurrency`, fail),
        },
        state_schema: {
          kind: "custom",
          nullable: true,
          required_message: `${path}.state_schema must be a schema node object`,
          decode: (raw) => schemaNode(raw, `${path}.state_schema`),
        },
        meta: { kind: "custom", optional: true, decode: (raw) => metaMap(raw, `${path}.meta`) },
        retired: { kind: "boolean", label: `${path}.retired` },
        field_classes: {
          kind: "custom",
          required_message: `${path}.field_classes must be a plain object`,
          decode: (raw) => fieldClasses(raw, `${path}.field_classes`),
        },
        messages: {
          kind: "custom",
          required_message: `${path}.messages must be a plain object`,
          decode: (raw) => recordOf(raw, `${path}.messages`, messageSchema),
        },
      },
      { label: path, fail },
    );
    return {
      schema_ver: spec.schema_ver,
      concurrency: spec.concurrency,
      state_schema: spec.state_schema,
      ...(spec.meta !== undefined ? { meta: spec.meta } : {}),
      retired: spec.retired,
      field_classes: spec.field_classes,
      messages: spec.messages,
    };
  };
  const viewSchema = (value: unknown, path: string): BundleViewSchema => {
    const spec = decodeStruct(
      value,
      {
        key_col: { kind: "string", non_empty: true, label: `${path}.key_col` },
        key_cell: { kind: "string", optional: true, non_empty: true, label: `${path}.key_cell` },
        optional_params: { kind: "array", items: { kind: "string" }, label: `${path}.optional_params` },
        columns: {
          kind: "array",
          label: `${path}.columns`,
          items: { kind: "custom", decode: (raw, label) => decodeViewColumnCore(raw, label, fail) },
        },
      },
      { label: path, fail },
    );
    assertUniqueSnakeNames(spec.optional_params, `${path}.optional_params`);
    assertUniqueSnakeNames(
      spec.columns.map((column) => column.name),
      `${path}.columns`,
    );
    return {
      key_col: reqSnakeName(spec.key_col, `${path}.key_col`),
      ...(spec.key_cell !== undefined ? { key_cell: reqSnakeName(spec.key_cell, `${path}.key_cell`) } : {}),
      optional_params: spec.optional_params,
      columns: spec.columns,
    };
  };
  return { recordOf, cellSchema, viewSchema };
}

export function decodeBundleSchema(value: unknown, opts: DecodeOpts = {}): BundleSchema {
  const fail: BundleFail =
    opts.fail ??
    ((message) => {
      throw createCapcliError({
        code: opts.code ?? DiagCode.E_CONTRACT_VIOLATION,
        remedy: message,
        culprit: opts.culprit ?? "caller",
      });
    });
  const decoder = bundleDecoder(fail);
  const spec = decodeStruct(
    value,
    {
      bundle_sha256: {
        kind: "custom",
        nullable: true,
        required_message: "$.bundle_sha256 must be a string or null",
        decode: (raw) => (typeof raw === "string" ? raw : fail("$.bundle_sha256 must be a string or null")),
      },
      cells: { kind: "object", label: "$.cells" },
      views: { kind: "object", label: "$.views" },
    },
    { label: "$", fail },
  );
  const rootEntries: readonly (readonly [string, string])[] = [
    ...Object.keys(spec.cells).map((key): readonly [string, string] => [key, "$.cells"]),
    ...Object.keys(spec.views).map((key): readonly [string, string] => [`${key}.toon`, "$.views"]),
  ];
  const foldedSeen: string[] = [".last_error"];
  for (const [entry, path] of rootEntries) {
    const folded = entry.toLowerCase();
    if (foldedSeen.includes(folded)) fail(`${path} entry ${JSON.stringify(entry)} collides with another root entry`);
    foldedSeen.push(folded);
  }
  return {
    bundle_sha256: spec.bundle_sha256,
    cells: decoder.recordOf(spec.cells, "$.cells", decoder.cellSchema),
    views: decoder.recordOf(spec.views, "$.views", decoder.viewSchema),
  };
}
