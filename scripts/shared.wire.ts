import { chmodSync, existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import ts from "typescript";

export const IS_WINDOWS: boolean = process.platform === "win32";

export function loadBaseTsConfig(rootDir: string): ts.ParsedCommandLine {
  const configSf = ts.readJsonConfigFile(resolve(rootDir, "tsconfig.base.json"), ts.sys.readFile);
  return ts.parseJsonSourceFileConfigFileContent(configSf, ts.sys, rootDir);
}

function spawnable(file: string): string[] {
  return IS_WINDOWS && /\.(?:cmd|bat)$/i.test(file) ? ["cmd.exe", "/d", "/s", "/c", file] : [file];
}

export function binCommand(dir: string, name: string): string[] {
  const candidates = IS_WINDOWS ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  const found = candidates.map((candidate) => join(dir, candidate)).find((file) => existsSync(file));
  return spawnable(found ?? join(dir, candidates[0] ?? name));
}

export function npmCommand(): string[] {
  if (!IS_WINDOWS) return ["npm"];
  return spawnable(Bun.which("npm.cmd") ?? Bun.which("npm") ?? "npm.cmd");
}

export function tarFileCommand(tgz: string, flags: string, extra: readonly string[] = []): { cmd: string[]; cwd: string } {
  return { cmd: ["tar", flags, basename(tgz), ...extra], cwd: dirname(tgz) };
}

export const ROOT_DIR: string = resolve(import.meta.dir, "..");

export const PACKAGE_BUILD_ORDER: readonly string[] = [
  "protocol",
  "runtime",
  "sdk",
  "wire",
  "ext-sdk",
  "engine",
  "io-server",
  "sql-view-server",
  "governance",
  "surface",
  "client",
  "cli",
];

const EXECUTABLE_FILE_NAMES: ReadonlySet<string> = new Set(["bin.wire.js", "bin.wire.ts", "remote-bin.wire.js", "remote-bin.wire.ts"]);

export function listPackageNames(rootDir: string = ROOT_DIR): string[] {
  return readdirSync(join(rootDir, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(rootDir, "packages", entry.name, "package.json")))
    .map((entry) => entry.name)
    .sort();
}

export function walkEntries(dir: string, visit: (fullPath: string, isDirectory: boolean, name: string) => void): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory() || entry.isFile()) visit(fullPath, entry.isDirectory(), entry.name);
    if (entry.isDirectory()) walkEntries(fullPath, visit);
  }
}

export function normalizeModes(dir: string): void {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o755);
  walkEntries(dir, (fullPath, isDirectory, name) => {
    if (isDirectory) chmodSync(fullPath, 0o755);
    else chmodSync(fullPath, EXECUTABLE_FILE_NAMES.has(name) ? 0o755 : 0o644);
  });
}

export function walkRelativeFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkRelativeFiles(join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface RunSyncResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly out: string;
}

export function runSync(
  cmd: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  stdinInherit = false,
): RunSyncResult {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(stdinInherit ? { stdin: "inherit" as const } : {}),
    ...(env !== undefined ? { env } : {}),
  });
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  return { code: proc.exitCode, stdout, stderr, out: `${stdout}${stderr}` };
}
