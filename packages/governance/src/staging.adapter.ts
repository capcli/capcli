import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOptionalFileText, walkSafeDir, writeFileAtomic } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  type SourceArchive,
  assertEntityId,
  assertSafeRelativePath,
  createCapcliError,
  parseSystemManifestCore,
} from "@capcli/protocol";
import type { StagedSourceTexts } from "./verify.types.js";

const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;

const pkgRootFromEntry = (entryPath: string, pkgName: string): string | null => {
  let dir = dirname(entryPath);
  for (;;) {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      const match = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(manifestPath, "utf8"));
      if (match?.[1] === pkgName) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

export const resolveInstalledPkgRootAdapter = (pkgName: string): string | null => {
  try {
    const resolved = import.meta.resolve(pkgName);
    const entry = resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
    if (entry.includes("$bunfs")) return null;
    return pkgRootFromEntry(entry, pkgName);
  } catch {
    return null;
  }
};

export const resolveRepoPackagesDirAdapter = (): string => {
  const sdkRoot = resolveInstalledPkgRootAdapter("@capcli/sdk");
  if (sdkRoot !== null) return dirname(sdkRoot);
  if (import.meta.dir.includes("$bunfs")) return join(dirname(process.execPath), "assets", "packages");
  return join(import.meta.dir, "..", "..");
};

function countCodeLoc(text: string): number {
  let inBlock = false;
  return text.split("\n").filter((line) => {
    const t = line.trim();
    if (inBlock) {
      if (t.includes("*/")) inBlock = false;
      return false;
    }
    if (t.length === 0 || t.startsWith("//")) return false;
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlock = true;
      return false;
    }
    return true;
  }).length;
}

const copyPackageParts = (srcRoot: string, destRoot: string): void => {
  mkdirSync(destRoot, { recursive: true });
  for (const part of ["package.json", "dist", "src"]) {
    const partSrc = join(srcRoot, part);
    if (existsSync(partSrc)) cpSync(partSrc, join(destRoot, part), { recursive: true, dereference: true });
  }
};

export function stageSourceArchiveAdapter(archive: SourceArchive, repoPackagesDir: string): string {
  const dir = mkdtempSync(STAGE_PREFIX);
  for (const entry of archive.entries) {
    const clean = assertSafeRelativePath(entry.path);
    const dest = join(dir, clean);
    writeFileAtomic(dest, entry.bytes, { mode: 0o600 });
  }
  const nmDir = join(dir, "node_modules", "@capcli");
  mkdirSync(nmDir, { recursive: true });
  for (const pkg of ["sdk", "protocol", "contracts", "client", "engine", "governance"]) {
    const scoped = join(repoPackagesDir, pkg);
    const srcRoot = existsSync(join(scoped, "package.json")) ? scoped : resolveInstalledPkgRootAdapter(`@capcli/${pkg}`);
    if (srcRoot === null || !existsSync(join(srcRoot, "package.json")))
      throw createCapcliError("E_IO_UPSTREAM", `cannot resolve installed @capcli/${pkg} for staging`, "engine");
    copyPackageParts(srcRoot, join(nmDir, pkg));
  }
  stageTypescript(dir);
  for (const pkg of ["cli", "contracts", "mcp"]) stageDyffr(dir, pkg);
  return dir;
}

const stageTypescript = (stagingDir: string): void => {
  const exeRoot = join(dirname(process.execPath), "assets", "packages", "typescript");
  const srcRoot = resolveInstalledPkgRootAdapter("typescript") ?? (existsSync(join(exeRoot, "package.json")) ? exeRoot : null);
  if (srcRoot === null || !existsSync(join(srcRoot, "package.json")) || !existsSync(join(srcRoot, "lib", "typescript.js")))
    throw createCapcliError("E_IO_UPSTREAM", "cannot resolve installed typescript for staging", "engine");
  const destRoot = join(stagingDir, "node_modules", "typescript");
  mkdirSync(join(destRoot, "lib"), { recursive: true });
  cpSync(join(srcRoot, "package.json"), join(destRoot, "package.json"), { dereference: true });
  cpSync(join(srcRoot, "lib", "typescript.js"), join(destRoot, "lib", "typescript.js"), { dereference: true });
};

const stageDyffr = (stagingDir: string, pkg: string): void => {
  const exeRoot = join(dirname(process.execPath), "assets", "packages", `dyffr-${pkg}`);
  const srcRoot = resolveInstalledPkgRootAdapter(`@dyffr/${pkg}`) ?? (existsSync(join(exeRoot, "package.json")) ? exeRoot : null);
  if (srcRoot === null || !existsSync(join(srcRoot, "package.json")))
    throw createCapcliError("E_IO_UPSTREAM", `cannot resolve installed @dyffr/${pkg} for staging`, "engine");
  copyPackageParts(srcRoot, join(stagingDir, "node_modules", "@dyffr", pkg));
};

export function cleanupStagingDirAdapter(stagingDir: string): void {
  if (!stagingDir.startsWith(STAGE_PREFIX))
    throw createCapcliError("E_CONTRACT_VIOLATION", `refusing cleanup outside staging root: ${stagingDir}`, "engine");
  rmSync(stagingDir, { recursive: true, force: true });
}

export const readDirectoryTsFilesAdapter = (dirPath: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of walkSafeDir(dirPath, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
    if (!entry.path.endsWith(".ts")) continue;
    out[entry.path] = new TextDecoder().decode(entry.bytes);
  }
  return out;
};

const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
  const sub = rel.slice(6);
  const slash = sub.indexOf("/");
  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
};

interface StageAcc {
  readonly stagingDir: string;
  readonly sliceCell: string | undefined;
  readonly cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
  readonly cellSupportSources: { readonly cellId: string; readonly filePath: string; readonly sourceText: string }[];
  readonly resourceSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
  readonly scenarioSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
  readonly views: { readonly id: string; readonly sql: string }[];
  readonly libFileLocs: number[];
  readonly libSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
}

const STAGE_HANDLERS: readonly {
  readonly match: (rel: string) => boolean;
  readonly apply: (acc: StageAcc, rel: string, text: string) => void;
}[] = [
  {
    match: (r) => r.startsWith("lib/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      a.libFileLocs.push(countCodeLoc(t));
      a.libSources[r] = { filePath: join(a.stagingDir, r), sourceText: t };
    },
  },
  {
    match: (r) => r.startsWith("cells/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      const { cellId, isEntry } = parseCellPath(r);
      if (a.sliceCell !== undefined && a.sliceCell.length > 0 && cellId !== a.sliceCell) return;
      if (!isEntry) {
        a.cellSupportSources.push({ cellId, filePath: join(a.stagingDir, r), sourceText: t });
        return;
      }
      if (Object.hasOwn(a.cellSources, cellId))
        throw createCapcliError("E_VERIFY_COMPILE", `duplicate entrypoint for cell ${cellId}`, "cell");
      a.cellSources[cellId] = { filePath: join(a.stagingDir, r), sourceText: t };
    },
  },
  {
    match: (r) => r.startsWith("resources/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      a.resourceSources[assertEntityId(r.slice(10, -3), "resource id")] = { filePath: join(a.stagingDir, r), sourceText: t };
    },
  },
  {
    match: (r) => r.startsWith("scenarios/") && r.endsWith(".ts"),
    apply: (a, r, t) => {
      a.scenarioSources[assertEntityId(r.slice(10, -3), "scenario id")] = { filePath: join(a.stagingDir, r), sourceText: t };
    },
  },
  {
    match: (r) => r.startsWith("views/") && r.endsWith(".sql"),
    apply: (a, r, t) => {
      a.views.push({ id: assertEntityId(r.slice(6, -4), "view id"), sql: t });
    },
  },
];

export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
  const manifestRaw = readOptionalFileText(join(stagingDir, "system.manifest"));
  const systemManifest = parseSystemManifestCore(manifestRaw);
  const acc: StageAcc = {
    stagingDir,
    sliceCell,
    cellSources: {},
    resourceSources: {},
    scenarioSources: {},
    views: [],
    libFileLocs: [],
    libSources: {},
    cellSupportSources: [],
  };
  for (const entry of walkSafeDir(stagingDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
    const handler = STAGE_HANDLERS.find((h) => h.match(entry.path));
    if (handler !== undefined) handler.apply(acc, entry.path, new TextDecoder().decode(entry.bytes));
  }
  return {
    systemManifest,
    libFileLocs: acc.libFileLocs,
    libSources: acc.libSources,
    cellSources: acc.cellSources,
    cellSupportSources: acc.cellSupportSources,
    resourceSources: acc.resourceSources,
    scenarioSources: acc.scenarioSources,
    views: acc.views,
  };
}

export function collectTypecheckSupportFiles(stagingDir: string, sources: StagedSourceTexts): Readonly<Record<string, string>> {
  const extra: Record<string, string> = {};
  const contractsDts = readOptionalFileText(join(stagingDir, ".capcli/worktree/contracts.d.ts"));
  if (contractsDts !== null) extra[".capcli/worktree/contracts.d.ts"] = contractsDts;
  const pkgDir = resolveRepoPackagesDirAdapter();
  let needsSdkAmbient = false;
  for (const pkg of ["sdk", "protocol", "contracts"] as const) {
    const sub = existsSync(join(pkgDir, pkg, "dist")) ? "dist" : "src";
    if (sub === "src" && pkg === "sdk") needsSdkAmbient = true;
    const dir = join(pkgDir, pkg, sub);
    if (!existsSync(dir)) continue;
    for (const entry of walkSafeDir(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
      if (entry.path.endsWith(".ts")) extra[`node_modules/@capcli/${pkg}/${sub}/${entry.path}`] = new TextDecoder().decode(entry.bytes);
    }
  }
  if (needsSdkAmbient) {
    extra[".capcli/worktree/sdk-ambient.d.ts"] =
      'declare const Bun: { readonly stdin: { readonly text: () => Promise<string> }; readonly stdout: object; readonly write: (dest: object, data: Uint8Array) => Promise<number>; readonly CryptoHasher: new (alg: "sha256") => { update(data: string, enc: string): { digest(fmt: "hex"): string } } };\ndeclare const process: { readonly argv: readonly string[] };\n';
  }
  for (const sup of sources.cellSupportSources) extra[sup.filePath.slice(stagingDir.length + 1)] = sup.sourceText;
  return extra;
}
