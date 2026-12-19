import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type SourceArchive,
  assertEntityId,
  assertSafeRelativePath,
  createCapcliError,
  parseSystemManifestCore,
} from "@capcli/protocol";
import { walkSafeDirAdapter } from "@capcli/engine";
import type { StagedSourceTexts } from "./verify.types";

const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;
const WALK_SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);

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
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.bytes, { flag: "wx" });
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
  for (const entry of walkSafeDirAdapter(dirPath, { skipDirs: WALK_SKIP_DIRS })) {
    if (!entry.path.endsWith(".ts")) continue;
    out[entry.path] = new TextDecoder().decode(entry.bytes);
  }
  return out;
};

export function readStagedSourceTextsAdapter(stagingDir: string, sliceCell?: string): StagedSourceTexts {
  const manifestPath = join(stagingDir, "system.manifest");
  const manifestRaw = readFileSyncSafe(manifestPath);
  const systemManifest = parseSystemManifestCore(manifestRaw);
  const files = walkSafeDirAdapter(stagingDir, { skipDirs: WALK_SKIP_DIRS });
  const cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const resourceSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const scenarioSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  const views: { readonly id: string; readonly sql: string }[] = [];
  const libFileLocs: number[] = [];
  const libSources: Record<string, { readonly filePath: string; readonly sourceText: string }> = {};
  for (const entry of files) {
    const rel = entry.path;
    const text = new TextDecoder().decode(entry.bytes);
    if (rel.startsWith("lib/") && rel.endsWith(".ts")) {
      libFileLocs.push(countCodeLoc(text));
      libSources[rel] = { filePath: join(stagingDir, rel), sourceText: text };
    } else if (rel.startsWith("cells/") && rel.endsWith(".ts")) {
      const id = assertEntityId(rel.slice(6, -3), "cell id");
      if (sliceCell === undefined || sliceCell.length === 0 || id === sliceCell)
        cellSources[id] = { filePath: join(stagingDir, rel), sourceText: text };
    } else if (rel.startsWith("resources/") && rel.endsWith(".ts"))
      resourceSources[assertEntityId(rel.slice(10, -3), "resource id")] = { filePath: join(stagingDir, rel), sourceText: text };
    else if (rel.startsWith("scenarios/") && rel.endsWith(".ts"))
      scenarioSources[assertEntityId(rel.slice(10, -3), "scenario id")] = { filePath: join(stagingDir, rel), sourceText: text };
    else if (rel.startsWith("views/") && rel.endsWith(".sql")) views.push({ id: assertEntityId(rel.slice(6, -4), "view id"), sql: text });
  }
  return { systemManifest, libFileLocs, libSources, cellSources, resourceSources, scenarioSources, views };
}

function readFileSyncSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
