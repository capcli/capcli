import {
  DiagCode,
  type SourceArchive,
  assertEntityId,
  assertSafeRelativePath,
  createCapcliError,
  decodeUtf8Lossy,
  normPosix,
  parseSystemManifest,
} from "@capcli/protocol";
import {
  copyFile,
  cpTree,
  currentExecPath,
  ensureDir,
  fileUrlToPath,
  isBunfsPath,
  joinPath,
  makeTempDir,
  parentDir,
  pathExists,
  readOptionalTextFile,
  removeTree,
  resolveEntryPath,
  resolvePkgRoot,
  tempDir,
  walkWorktreeEntries,
  writeAtomicBytes,
} from "@capcli/runtime";
import { countCodeLoc, externalViewSourceId, isExternalViewSourcePath, parseCellPath } from "./staging.core.js";
import type { StagedSourceTexts } from "./verify.types.js";

const stagePrefix = (): string => joinPath(tempDir(), "capcli-verify-");
const moduleDir = (): string => parentDir(fileUrlToPath(import.meta.url));

export const resolveInstalledPkgRoot = (pkgName: string): string | null => resolvePkgRoot(resolveEntryPath(pkgName), pkgName);

export const resolveRepoPackagesDir = (): string => {
  const sdkRoot = resolveInstalledPkgRoot("@capcli/sdk");
  if (sdkRoot !== null) return parentDir(sdkRoot);
  if (isBunfsPath(moduleDir())) return joinPath(parentDir(currentExecPath()), "assets", "packages");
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
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `cannot resolve installed @capcli/${pkg} for staging`,
        culprit: "engine",
      });
    copyPackageParts(srcRoot, joinPath(nmDir, pkg));
  }
  stageTypescript(dir);
  return dir;
}

const stageTypescript = (stagingDir: string): void => {
  const exeRoot = joinPath(parentDir(currentExecPath()), "assets", "packages", "typescript");
  const srcRoot = resolveInstalledPkgRoot("typescript") ?? (pathExists(joinPath(exeRoot, "package.json")) ? exeRoot : null);
  if (srcRoot === null || !pathExists(joinPath(srcRoot, "package.json")) || !pathExists(joinPath(srcRoot, "lib", "typescript.js")))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "cannot resolve installed typescript for staging", culprit: "engine" });
  const destRoot = joinPath(stagingDir, "node_modules", "typescript");
  ensureDir(joinPath(destRoot, "lib"));
  copyFile(joinPath(srcRoot, "package.json"), joinPath(destRoot, "package.json"));
  copyFile(joinPath(srcRoot, "lib", "typescript.js"), joinPath(destRoot, "lib", "typescript.js"));
};

export function cleanupStagingDir(stagingDir: string): void {
  if (!stagingDir.startsWith(stagePrefix()))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `refusing cleanup outside staging root: ${stagingDir}`,
      culprit: "engine",
    });
  removeTree(stagingDir);
}

export const readDirectoryTsFiles = (dirPath: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of walkWorktreeEntries(dirPath)) {
    if (!entry.path.endsWith(".ts")) continue;
    out[entry.path] = decodeUtf8Lossy(entry.bytes);
  }
  return out;
};

interface StageAcc {
  readonly stagingDir: string;
  readonly sliceCell: string | undefined;
  readonly cellSources: Record<string, { readonly file_path: string; readonly source_text: string }>;
  readonly cellSupportSources: { readonly cell_id: string; readonly file_path: string; readonly source_text: string }[];
  readonly resourceSources: Record<string, { readonly file_path: string; readonly source_text: string }>;
  readonly externalViewSources: Record<string, { readonly file_path: string; readonly source_text: string }>;
  readonly scenarioSources: Record<string, { readonly file_path: string; readonly source_text: string }>;
  readonly views: { readonly id: string; readonly sql: string }[];
  readonly libFileLocs: number[];
  readonly libSources: Record<string, { readonly file_path: string; readonly source_text: string }>;
}

type StagedSourceRecord = { readonly file_path: string; readonly source_text: string };

const stagedSource = (acc: StageAcc, rel: string, text: string): StagedSourceRecord => ({
  file_path: joinPath(acc.stagingDir, rel),
  source_text: text,
});

const recordStageHandler = (
  match: (rel: string) => boolean,
  target: (acc: StageAcc) => Record<string, StagedSourceRecord>,
  idOf: (rel: string) => string,
): { readonly match: (rel: string) => boolean; readonly apply: (acc: StageAcc, rel: string, text: string) => void } => ({
  match,
  apply: (acc, rel, text) => {
    target(acc)[idOf(rel)] = stagedSource(acc, rel, text);
  },
});

const STAGE_HANDLERS: readonly {
  readonly match: (rel: string) => boolean;
  readonly apply: (acc: StageAcc, rel: string, text: string) => void;
}[] = [
  {
    match: (r) => r.startsWith("lib/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      a.libFileLocs.push(countCodeLoc(t));
      a.libSources[r] = stagedSource(a, r, t);
    },
  },
  {
    match: (r) => r.startsWith("cells/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      const { cellId, isEntry } = parseCellPath(r);
      if (a.sliceCell !== undefined && a.sliceCell.length > 0 && cellId !== a.sliceCell) return;
      if (!isEntry) {
        a.cellSupportSources.push({ cell_id: cellId, ...stagedSource(a, r, t) });
        return;
      }
      if (Object.hasOwn(a.cellSources, cellId))
        throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: `duplicate entrypoint for cell ${cellId}`, culprit: "cell" });
      a.cellSources[cellId] = stagedSource(a, r, t);
    },
  },
  recordStageHandler(
    (r) => r.startsWith("resources/") && r.endsWith(".ts"),
    (a) => a.resourceSources,
    (r) => assertEntityId(r.slice(10, -3), "resource id"),
  ),
  recordStageHandler(
    (r) => isExternalViewSourcePath(r),
    (a) => a.externalViewSources,
    (r) => externalViewSourceId(r),
  ),
  recordStageHandler(
    (r) => r.startsWith("scenarios/") && r.endsWith(".ts"),
    (a) => a.scenarioSources,
    (r) => assertEntityId(r.slice(10, -3), "scenario id"),
  ),
  {
    match: (r) => r.startsWith("views/") && r.endsWith(".sql"),
    apply: (a, r, t) => {
      a.views.push({ id: assertEntityId(r.slice(6, -4), "view id"), sql: t });
    },
  },
];

export function readStagedSourceTexts(stagingDir: string, sliceCell?: string): StagedSourceTexts {
  const manifestRaw = readOptionalTextFile(joinPath(stagingDir, "system.manifest"));
  const systemManifest = parseSystemManifest(manifestRaw);
  const acc: StageAcc = {
    stagingDir,
    sliceCell,
    cellSources: {},
    resourceSources: {},
    externalViewSources: {},
    scenarioSources: {},
    views: [],
    libFileLocs: [],
    libSources: {},
    cellSupportSources: [],
  };
  for (const entry of walkWorktreeEntries(stagingDir)) {
    const handler = STAGE_HANDLERS.find((h) => h.match(entry.path));
    if (handler !== undefined) handler.apply(acc, entry.path, decodeUtf8Lossy(entry.bytes));
  }
  return {
    systemManifest,
    libFileLocs: acc.libFileLocs,
    libSources: acc.libSources,
    cellSources: acc.cellSources,
    cellSupportSources: acc.cellSupportSources,
    resourceSources: acc.resourceSources,
    externalViewSources: acc.externalViewSources,
    scenarioSources: acc.scenarioSources,
    views: acc.views,
  };
}

export function collectTypecheckSupportFiles(stagingDir: string, sources: StagedSourceTexts): Readonly<Record<string, string>> {
  const extra: Record<string, string> = {};
  const contractsDts = readOptionalTextFile(joinPath(stagingDir, ".capcli", "worktree", "contracts.d.ts"));
  if (contractsDts !== null) extra[".capcli/worktree/contracts.d.ts"] = contractsDts;
  const pkgDir = resolveRepoPackagesDir();
  let needsSdkAmbient = false;
  for (const pkg of ["sdk", "protocol", "wire", "ext-sdk"] as const) {
    const sub = pathExists(joinPath(pkgDir, pkg, "dist")) ? "dist" : "src";
    if (sub === "src" && pkg === "sdk") needsSdkAmbient = true;
    const dir = joinPath(pkgDir, pkg, sub);
    if (!pathExists(dir)) continue;
    for (const entry of walkWorktreeEntries(dir)) {
      if (entry.path.endsWith(".ts")) extra[`node_modules/@capcli/${pkg}/${sub}/${entry.path}`] = decodeUtf8Lossy(entry.bytes);
    }
  }
  if (needsSdkAmbient) {
    extra[".capcli/worktree/sdk-ambient.d.ts"] =
      'declare const Bun: { readonly stdin: { readonly text: () => Promise<string> }; readonly stdout: object; readonly write: (dest: object, data: Uint8Array) => Promise<number>; readonly CryptoHasher: new (alg: "sha256") => { update(data: string, enc: string): { digest(fmt: "hex"): string } } };\ndeclare const process: { readonly argv: readonly string[] };\n';
  }
  for (const sup of sources.cellSupportSources) extra[normPosix(sup.file_path.slice(stagingDir.length + 1))] = sup.source_text;
  return extra;
}
