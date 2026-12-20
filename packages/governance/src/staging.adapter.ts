import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOptionalFileText, walkSafeDir, writeFileAtomic } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  type SourceArchive,
  assertEntityId,
  assertSafeRelativePath,
  createCapcliError,
  parseSystemManifestCore,
} from "@capcli/protocol";
import type { StagedSourceTexts } from "./verify.types";

const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;

export const resolveRepoPackagesDirAdapter = (): string => join(import.meta.dir, "../../..", "packages");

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

export function stageSourceArchiveAdapter(archive: SourceArchive, repoPackagesDir: string): string {
  const dir = mkdtempSync(STAGE_PREFIX);
  for (const entry of archive.entries) {
    const clean = assertSafeRelativePath(entry.path);
    const dest = join(dir, clean);
    writeFileAtomic(dest, entry.bytes, { mode: 0o600 });
  }
  const nmDir = join(dir, "node_modules", "@capcli");
  mkdirSync(nmDir, { recursive: true });
  for (const pkg of ["sdk", "protocol", "contracts", "engine"]) {
    symlinkSync(join(repoPackagesDir, pkg), join(nmDir, pkg), "dir");
  }
  return dir;
}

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

interface StageAcc {
  readonly stagingDir: string;
  readonly sliceCell: string | undefined;
  readonly cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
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
      const id = assertEntityId(r.slice(6, -3), "cell id");
      if (a.sliceCell === undefined || a.sliceCell.length === 0 || id === a.sliceCell)
        a.cellSources[id] = { filePath: join(a.stagingDir, r), sourceText: t };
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
    resourceSources: acc.resourceSources,
    scenarioSources: acc.scenarioSources,
    views: acc.views,
  };
}
