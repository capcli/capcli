import {
  DiagCode,
  type SourceArchive,
  assertEntityId,
  assertSafeRelativePath,
  cmpLex,
  concatBytes,
  decodeUtf8Lossy,
  failCore,
  normPosix,
  optField,
  parseSystemManifest,
  utf8Bytes,
} from "@capcli/protocol";
import {
  bunExecutableOrThrow,
  copyFile,
  cpTree,
  ensureDir,
  fileUrlToPath,
  isBunfsPath,
  joinPath,
  lstat,
  makeTempDir,
  parentDir,
  pathExists,
  readOptionalTextFile,
  removeTree,
  resolveEntryPath,
  resolvePkgRoot,
  sha256Bytes,
  tempDir,
  walkArchiveEntries,
  walkDir,
  writeAtomicBytes,
} from "@capcli/runtime";
import { countCodeLoc, externalViewSourceId, isExternalViewSourcePath, parseCellPath } from "./bundle.core.js";
import {
  type ModuleIndexCore,
  assertNoDiagsCore,
  buildModuleIndexCore,
  checkEntityPrefixCore,
  classifyModulePathCore,
} from "./modules.core.js";
import type { StagedCellSupportSource, StagedExtractedView, StagedSourceRecord, StagedSourceTexts } from "./verify.types.js";

const stagePrefix = (): string => joinPath(tempDir(), "capcli-verify-");
const moduleDir = (): string => parentDir(fileUrlToPath(import.meta.url));

export const resolveInstalledPkgRoot = (pkgName: string): string | null => resolvePkgRoot(resolveEntryPath(pkgName), pkgName);

export const resolveRepoPackagesDir = (): string => {
  const sdkRoot = resolveInstalledPkgRoot("@capcli/sdk");
  if (sdkRoot !== null) return parentDir(sdkRoot);
  if (isBunfsPath(moduleDir())) return joinPath(parentDir(bunExecutableOrThrow()), "assets", "packages");
  return joinPath(moduleDir(), "..", "..");
};

const copyPackageParts = (srcRoot: string, destRoot: string): void => {
  ensureDir(destRoot);
  for (const part of ["package.json", "dist", "src"]) {
    const partSrc = joinPath(srcRoot, part);
    if (!pathExists(partSrc)) continue;
    if (part === "package.json") copyFile(partSrc, joinPath(destRoot, part));
    else cpTree(partSrc, joinPath(destRoot, part), { dereference: true });
  }
};

export function stageSourceArchive(archive: SourceArchive, repoPackagesDir: string): string {
  const dir = makeTempDir(stagePrefix());
  for (const entry of archive.entries) {
    const clean = assertSafeRelativePath(entry.path);
    writeAtomicBytes(joinPath(dir, clean), entry.bytes, { mode: 0o600 });
  }
  const nmDir = joinPath(dir, "node_modules", "@capcli");
  ensureDir(nmDir);
  for (const pkg of ["sdk", "protocol", "runtime", "wire", "client", "engine", "io-server", "sql-view-server", "governance"]) {
    const scoped = joinPath(repoPackagesDir, pkg);
    const srcRoot = pathExists(joinPath(scoped, "package.json")) ? scoped : resolveInstalledPkgRoot(`@capcli/${pkg}`);
    if (srcRoot === null || !pathExists(joinPath(srcRoot, "package.json")))
      failCore(DiagCode.E_IO_UPSTREAM, `cannot resolve installed @capcli/${pkg} for staging`, "engine");
    copyPackageParts(srcRoot, joinPath(nmDir, pkg));
  }
  stageTypescript(dir);
  return dir;
}

const stageTypescript = (stagingDir: string): void => {
  const exeRoot = joinPath(parentDir(bunExecutableOrThrow()), "assets", "packages", "typescript");
  const srcRoot = resolveInstalledPkgRoot("typescript") ?? (pathExists(joinPath(exeRoot, "package.json")) ? exeRoot : null);
  if (srcRoot === null || !pathExists(joinPath(srcRoot, "package.json")) || !pathExists(joinPath(srcRoot, "lib", "typescript.js")))
    failCore(DiagCode.E_IO_UPSTREAM, "cannot resolve installed typescript for staging", "engine");
  const destRoot = joinPath(stagingDir, "node_modules", "typescript");
  ensureDir(joinPath(destRoot, "lib"));
  copyFile(joinPath(srcRoot, "package.json"), joinPath(destRoot, "package.json"));
  copyFile(joinPath(srcRoot, "lib", "typescript.js"), joinPath(destRoot, "lib", "typescript.js"));
};

export function cleanupStagingDir(stagingDir: string): void {
  if (!stagingDir.startsWith(stagePrefix()))
    failCore(DiagCode.E_CONTRACT_VIOLATION, `refusing cleanup outside staging root: ${stagingDir}`, "engine");
  removeTree(stagingDir);
}

export const readDirectoryTsFiles = (dirPath: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of walkArchiveEntries(dirPath)) {
    if (!entry.path.endsWith(".ts")) continue;
    out[entry.path] = decodeUtf8Lossy(entry.bytes);
  }
  return out;
};

interface StageAcc {
  readonly stagingDir: string;
  readonly slice: string | undefined;
  readonly sliceModule: string | undefined;
  readonly collectAll: boolean;
  readonly index: ModuleIndexCore;
  readonly cell_sources: Record<string, StagedSourceRecord>;
  readonly cell_support_sources: StagedCellSupportSource[];
  readonly resource_sources: Record<string, StagedSourceRecord>;
  readonly external_view_sources: Record<string, StagedSourceRecord>;
  readonly scenario_sources: Record<string, StagedSourceRecord>;
  readonly views: StagedExtractedView[];
  readonly lib_file_locs: number[];
  readonly module_lib_file_locs: Record<string, number[]>;
  readonly lib_sources: Record<string, StagedSourceRecord>;
}

const stagedSource = (acc: StageAcc, rel: string, text: string, owner: string | undefined): StagedSourceRecord => ({
  file_path: joinPath(acc.stagingDir, rel),
  source_text: text,
  ...optField("module_id", owner),
});

const collectsOwner = (acc: StageAcc, owner: string | undefined): boolean =>
  acc.collectAll || acc.sliceModule === undefined || owner === acc.sliceModule;

const assertPrefix = (acc: StageAcc, kindLabel: string, entityId: string, owner: string | undefined): void =>
  assertNoDiagsCore(checkEntityPrefixCore(acc.index, kindLabel, entityId, owner));

const recordSource = (
  acc: StageAcc,
  target: Record<string, StagedSourceRecord>,
  kindLabel: string,
  id: string,
  rel: string,
  text: string,
  owner: string | undefined,
): void => {
  assertPrefix(acc, kindLabel, id, owner);
  if (!collectsOwner(acc, owner)) return;
  if (Object.hasOwn(target, id)) failCore(DiagCode.E_VERIFY_COMPILE, `duplicate entrypoint for ${kindLabel} ${id}`, "cell");
  target[id] = stagedSource(acc, rel, text, owner);
};

const applyLibSource = (acc: StageAcc, rel: string, text: string, owner: string | undefined): void => {
  if (!collectsOwner(acc, owner)) return;
  if (owner === undefined) acc.lib_file_locs.push(countCodeLoc(text));
  else {
    const locs = acc.module_lib_file_locs[owner] ?? [];
    locs.push(countCodeLoc(text));
    acc.module_lib_file_locs[owner] = locs;
  }
  acc.lib_sources[rel] = stagedSource(acc, rel, text, owner);
};

const applyCellSource = (acc: StageAcc, rel: string, inner: string, text: string, owner: string | undefined): void => {
  const { cellId, isEntry } = parseCellPath(inner);
  assertPrefix(acc, "cell", cellId, owner);
  if (!acc.collectAll && acc.sliceModule !== undefined && owner !== acc.sliceModule) return;
  if (!acc.collectAll && acc.sliceModule === undefined && acc.slice !== undefined && acc.slice.length > 0 && cellId !== acc.slice) return;
  if (!isEntry) {
    acc.cell_support_sources.push({ cell_id: cellId, ...stagedSource(acc, rel, text, owner) });
    return;
  }
  if (Object.hasOwn(acc.cell_sources, cellId)) failCore(DiagCode.E_VERIFY_COMPILE, `duplicate entrypoint for cell ${cellId}`, "cell");
  acc.cell_sources[cellId] = stagedSource(acc, rel, text, owner);
};

const applyViewSource = (acc: StageAcc, inner: string, text: string, owner: string | undefined): void => {
  const id = assertEntityId(inner.slice(6, -4), "view id");
  assertPrefix(acc, "view", id, owner);
  if (!collectsOwner(acc, owner)) return;
  if (acc.views.some((view) => view.id === id)) failCore(DiagCode.E_VERIFY_COMPILE, `duplicate entrypoint for view ${id}`, "cell");
  acc.views.push({ id, sql: text, ...optField("module_id", owner) });
};

const applyScenarioSource = (acc: StageAcc, rel: string, inner: string, text: string, owner: string | undefined): void => {
  assertEntityId(inner.slice(10, -3), "scenario id");
  if (!collectsOwner(acc, owner)) return;
  acc.scenario_sources[rel] = stagedSource(acc, rel, text, owner);
};

type SourceApplier = (acc: StageAcc, rel: string, inner: string, text: string, owner: string | undefined) => void;

const SOURCE_APPLIERS: Readonly<Record<string, SourceApplier>> = {
  "lib/.ts": (acc, rel, _inner, text, owner) => applyLibSource(acc, rel, text, owner),
  "cells/.ts": (acc, rel, inner, text, owner) => applyCellSource(acc, rel, inner, text, owner),
  "resources/.ts": (acc, rel, inner, text, owner) =>
    recordSource(acc, acc.resource_sources, "resource", assertEntityId(inner.slice(10, -3), "resource id"), rel, text, owner),
  "scenarios/.ts": (acc, rel, inner, text, owner) => applyScenarioSource(acc, rel, inner, text, owner),
  "views/.sql": (acc, _rel, inner, text, owner) => applyViewSource(acc, inner, text, owner),
};

const applySource = (acc: StageAcc, rel: string, inner: string, text: string, owner: string | undefined): void => {
  if (isExternalViewSourcePath(inner)) {
    recordSource(acc, acc.external_view_sources, "external view", externalViewSourceId(inner), rel, text, owner);
    return;
  }
  const head = inner.split("/")[0] ?? "";
  const ext = [".ts", ".sql"].find((candidate) => inner.endsWith(candidate)) ?? "";
  SOURCE_APPLIERS[`${head}/${ext}`]?.(acc, rel, inner, text, owner);
};

const assertNoModuleSymlinks = (stagingDir: string): void => {
  const modulesDir = joinPath(stagingDir, "modules");
  if (!pathExists(modulesDir)) return;
  if (lstat(modulesDir).isSymbolicLink) failCore(DiagCode.E_VERIFY_COMPILE, "symlink forbidden: modules", "cell");
  walkDir(modulesDir, (entry) => {
    if (entry.kind === "symlink") failCore(DiagCode.E_VERIFY_COMPILE, `symlink forbidden: modules/${entry.relPath}`, "cell");
    return undefined;
  });
};

const ROOT_SOURCE_HEADS: readonly string[] = Object.freeze(["cells", "views", "resources", "lib", "scenarios", "contracts"]);

const validateModuleStructure = (
  stagingDir: string,
  index: ModuleIndexCore,
  sliceModule: string | undefined,
  entries: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): void => {
  assertNoModuleSymlinks(stagingDir);
  const digestEntries = new Map<string, ModuleDigestEntry[]>();
  for (const entry of entries) {
    const segments = entry.path.split("/");
    const head = segments[0] ?? "";
    if (head.toLowerCase() !== "modules") {
      if (ROOT_SOURCE_HEADS.includes(head) && segments.some((segment) => segment.toLowerCase() === "private"))
        failCore(DiagCode.E_VERIFY_COMPILE, `private path forbidden: ${entry.path}`, "cell");
      continue;
    }
    if (head !== "modules") failCore(DiagCode.E_VERIFY_COMPILE, `malformed module path ${entry.path}`, "cell");
    const classified = classifyModulePathCore(entry.path);
    if (classified === null)
      failCore(DiagCode.E_VERIFY_COMPILE, `malformed module path ${entry.path}; expected modules/<id>/<source-dir>/<file>`, "cell");
    const moduleId = classified.module_id;
    if (!index.by_id.has(moduleId))
      failCore(DiagCode.E_VERIFY_COMPILE, `module ${moduleId} at ${entry.path} is not declared in system.manifest modules[]`, "cell");
    const innerSegments = classified.inner_path.split("/");
    if (innerSegments.includes("modules")) failCore(DiagCode.E_VERIFY_COMPILE, `nested module path forbidden: ${entry.path}`, "cell");
    if (innerSegments.some((segment) => segment.toLowerCase() === "private"))
      failCore(DiagCode.E_VERIFY_COMPILE, `private path forbidden: ${entry.path}`, "cell");
    if (classified.excluded) continue;
    if (!classified.source)
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `unexpected module file ${entry.path}; module sources live under cells/, views/, resources/, contracts/views/, lib/, scenarios/`,
        "cell",
      );
    const list = digestEntries.get(moduleId) ?? [];
    list.push({ rel_path: classified.inner_path, bytes: entry.bytes });
    digestEntries.set(moduleId, list);
  }
  for (const moduleEntry of index.by_id.values()) {
    const present = digestEntries.get(moduleEntry.id) ?? [];
    if (present.length === 0) {
      if (sliceModule !== undefined && moduleEntry.id !== sliceModule) continue;
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `module ${moduleEntry.id} declared in system.manifest has no sources at modules/${moduleEntry.id}/`,
        "cell",
      );
    }
    const digest = computeModuleDigestCore(present);
    if (digest !== moduleEntry.sha256)
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `module ${moduleEntry.id} sha256 mismatch: system.manifest declares ${moduleEntry.sha256}, staged sources digest to ${digest}`,
        "cell",
      );
  }
};

export function readStagedSourceTexts(
  stagingDir: string,
  slice?: string,
  opts?: { readonly collect_all?: boolean | undefined },
): StagedSourceTexts {
  const manifestRaw = readOptionalTextFile(joinPath(stagingDir, "system.manifest"));
  const system_manifest = parseSystemManifest(manifestRaw);
  const index = buildModuleIndexCore(system_manifest.modules);
  const sliceModule = slice !== undefined && index.by_id.has(slice) ? slice : undefined;
  const entries = walkArchiveEntries(stagingDir);
  validateModuleStructure(stagingDir, index, sliceModule, entries);
  const acc: StageAcc = {
    stagingDir,
    slice,
    sliceModule,
    collectAll: opts?.collect_all === true,
    index,
    cell_sources: {},
    resource_sources: {},
    external_view_sources: {},
    scenario_sources: {},
    views: [],
    lib_file_locs: [],
    module_lib_file_locs: {},
    lib_sources: {},
    cell_support_sources: [],
  };
  for (const entry of entries) {
    const classified = classifyModulePathCore(entry.path);
    if (classified !== null) {
      if (classified.source) applySource(acc, entry.path, classified.inner_path, decodeUtf8Lossy(entry.bytes), classified.module_id);
      continue;
    }
    applySource(acc, entry.path, entry.path, decodeUtf8Lossy(entry.bytes), undefined);
  }
  return {
    system_manifest,
    lib_file_locs: acc.lib_file_locs,
    module_lib_file_locs: acc.module_lib_file_locs,
    lib_sources: acc.lib_sources,
    cell_sources: acc.cell_sources,
    cell_support_sources: acc.cell_support_sources,
    resource_sources: acc.resource_sources,
    external_view_sources: acc.external_view_sources,
    scenario_sources: acc.scenario_sources,
    views: acc.views,
  };
}

export function collectTypecheckSupportFiles(stagingDir: string, sources: StagedSourceTexts): Readonly<Record<string, string>> {
  const extra: Record<string, string> = {};
  const contracts_dts = readOptionalTextFile(joinPath(stagingDir, ".capcli", "worktree", "contracts.d.ts"));
  if (contracts_dts !== null) extra[".capcli/worktree/contracts.d.ts"] = contracts_dts;
  const pkgDir = resolveRepoPackagesDir();
  let needsSdkAmbient = false;
  for (const pkg of ["sdk", "protocol", "wire", "ext-sdk"] as const) {
    const sub = pathExists(joinPath(pkgDir, pkg, "dist")) ? "dist" : "src";
    if (sub === "src" && pkg === "sdk") needsSdkAmbient = true;
    const dir = joinPath(pkgDir, pkg, sub);
    if (!pathExists(dir)) continue;
    for (const entry of walkArchiveEntries(dir)) {
      if (entry.path.endsWith(".ts")) extra[`node_modules/@capcli/${pkg}/${sub}/${entry.path}`] = decodeUtf8Lossy(entry.bytes);
    }
  }
  if (needsSdkAmbient) {
    extra[".capcli/worktree/sdk-ambient.d.ts"] =
      'declare const Bun: { readonly stdin: { readonly text: () => Promise<string> }; readonly stdout: object; readonly write: (dest: object, data: Uint8Array) => Promise<number>; readonly CryptoHasher: new (alg: "sha256") => { update(data: string, enc: string): { digest(fmt: "hex"): string } } };\ndeclare const process: { readonly argv: readonly string[] };\n';
  }
  for (const sup of sources.cell_support_sources) extra[normPosix(sup.file_path.slice(stagingDir.length + 1))] = sup.source_text;
  return extra;
}

export interface ModuleDigestEntry {
  readonly rel_path: string;
  readonly bytes: Uint8Array;
}

const normalizeLfBytes = (bytes: Uint8Array): Uint8Array => {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    if (byte === 0x0d) {
      out.push(0x0a);
      if (bytes[i + 1] === 0x0a) i += 1;
    } else out.push(byte);
  }
  return Uint8Array.from(out);
};

export function computeModuleDigestCore(entries: readonly ModuleDigestEntry[]): string {
  const sorted = [...entries].sort((a, b) => cmpLex(a.rel_path, b.rel_path));
  const chunks = sorted.flatMap((entry) => {
    const body = normalizeLfBytes(entry.bytes);
    return [utf8Bytes(`${entry.rel_path}\n${body.byteLength}\n`), body, utf8Bytes("\n")];
  });
  return sha256Bytes(concatBytes(chunks));
}
