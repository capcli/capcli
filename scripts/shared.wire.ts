import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import ts from "typescript";

export const IS_WINDOWS: boolean = process.platform === "win32";

type Which = (name: string) => string | null;
type Exists = (path: string) => boolean;

const defaultWhich: Which = (name) => Bun.which(name);

export function loadBaseTsConfig(rootDir: string): ts.ParsedCommandLine {
  const configSf = ts.readJsonConfigFile(resolve(rootDir, "tsconfig.base.json"), ts.sys.readFile);
  return ts.parseJsonSourceFileConfigFileContent(configSf, ts.sys, rootDir);
}

export function spawnable(file: string, isWindows: boolean): string[] {
  if (!isWindows || !/\.(?:cmd|bat)$/i.test(file)) return [file];
  return ["cmd.exe", "/d", "/s", "/c", file];
}

const quoteCmdToken = (token: string): string =>
  token.length === 0 || /[\s"&^%()<>|]/.test(token) ? `"${token.replaceAll('"', '""')}"` : token;

export function foldCmdLine(cmd: readonly string[]): string[] {
  const [exe, d, sFlag, cFlag, file, ...args] = cmd;
  if (exe === undefined || !/(^|[\\/])cmd\.exe$/i.test(exe) || d !== "/d" || sFlag !== "/s" || cFlag !== "/c" || file === undefined)
    return [...cmd];
  const inner = [file, ...args].map(quoteCmdToken).join(" ");
  return [exe, "/d", "/s", "/c", `"${inner}"`];
}

export function binCommand(dir: string, name: string, isWindows: boolean = IS_WINDOWS, exists: Exists = existsSync): string[] {
  const path = isWindows ? win32 : posix;
  const candidates = isWindows ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name];
  const found = candidates.map((candidate) => path.join(dir, candidate)).find((file) => exists(file));
  return spawnable(found ?? path.join(dir, candidates[0] ?? name), isWindows);
}

export function npmCommand(isWindows: boolean = IS_WINDOWS, which: Which = defaultWhich, exists: Exists = existsSync): string[] {
  if (!isWindows) return ["npm"];
  const npmShim = which("npm.cmd") ?? which("npm");
  if (npmShim !== null) {
    const dir = win32.dirname(npmShim);
    const npmCli = win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    const nodeExe = win32.join(dir, "node.exe");
    if (exists(npmCli)) return [...(exists(nodeExe) ? [nodeExe] : nodeCommand(true, which)), npmCli];
    if (/\.exe$/i.test(npmShim)) return [npmShim];
    if (/\.(?:cmd|bat)$/i.test(npmShim)) return spawnable(npmShim, true);
  }
  return ["cmd.exe", "/d", "/s", "/c", "npm.cmd"];
}

export function nodeCommand(isWindows: boolean = IS_WINDOWS, which: Which = defaultWhich): string[] {
  if (!isWindows) return ["node"];
  const nodeExe = which("node.exe") ?? which("node");
  if (nodeExe !== null && /\.exe$/i.test(nodeExe)) return [nodeExe];
  const nodeShim = which("node.cmd") ?? (nodeExe !== null && /\.(?:cmd|bat)$/i.test(nodeExe) ? nodeExe : null);
  if (nodeShim !== null) return spawnable(nodeShim, true);
  return ["node.exe"];
}

export function tarFileCommand(
  tgz: string,
  flags: string,
  extra: readonly string[] = [],
  isWindows: boolean = IS_WINDOWS,
): { cmd: string[]; cwd: string } {
  const path = isWindows ? win32 : posix;
  return { cmd: [isWindows ? "tar.exe" : "tar", flags, path.basename(tgz), ...extra], cwd: path.dirname(tgz) };
}

export function removeTree(path: string): void {
  if (!existsSync(path)) return;
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function copyTree(src: string, dest: string, dereference = true): void {
  cpSync(src, dest, { recursive: true, dereference });
}

export function collectManifestStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectManifestStrings(item, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collectManifestStrings(item, out);
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export const ROOT_DIR: string = resolve(import.meta.dir, "..");

export function packageBuildOrder(rootDir: string = ROOT_DIR): string[] {
  const names = listPackageNames(rootDir);
  const nameSet = new Set(names);
  const depsOf = new Map<string, string[]>();
  for (const name of names) {
    const manifest: { dependencies?: Record<string, string> } = JSON.parse(
      readFileSync(join(rootDir, "packages", name, "package.json"), "utf8"),
    );
    depsOf.set(
      name,
      Object.keys(manifest.dependencies ?? {})
        .filter((dep) => dep.startsWith("@capcli/"))
        .map((dep) => dep.slice("@capcli/".length))
        .filter((dep) => nameSet.has(dep)),
    );
  }
  const order: string[] = [];
  const done = new Set<string>();
  const pending = [...names].sort();
  while (pending.length > 0) {
    const ready = pending.filter((name) => (depsOf.get(name) ?? []).every((dep) => done.has(dep)));
    if (ready.length === 0) throw new Error(`package dependency cycle among: ${pending.join(", ")}`);
    for (const name of ready) {
      order.push(name);
      done.add(name);
      pending.splice(pending.indexOf(name), 1);
    }
  }
  return order;
}

export function listProfileNames(rootDir: string = ROOT_DIR): string[] {
  const profilesSrc = join(rootDir, "packages", "surface", "assets-src", "profiles");
  if (!existsSync(profilesSrc)) return [];
  return readdirSync(profilesSrc, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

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
  let proc: { readonly exitCode: number; readonly stdout: Buffer; readonly stderr: Buffer };
  try {
    proc = Bun.spawnSync(foldCmdLine(cmd), {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      ...(stdinInherit ? { stdin: "inherit" as const } : {}),
      ...(env !== undefined ? { env } : {}),
    });
  } catch (error) {
    const message = `spawn failed: ${cmd.join(" ")} (cwd ${cwd}): ${error instanceof Error ? error.message : String(error)}`;
    return { code: 127, stdout: "", stderr: message, out: message };
  }
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  return { code: proc.exitCode, stdout, stderr, out: `${stdout}${stderr}` };
}
