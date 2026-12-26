import { existsSync } from "node:fs";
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
