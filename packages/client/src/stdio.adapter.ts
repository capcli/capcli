import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExitCode } from "@capcli/protocol";
import { writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import type { TransportErrorPayload } from "@dyffr/contracts";

export const relativePathValue = (from: string, to: string): string => relative(from, to);

export const removePathValue = (targetPath: string): void => rmSync(targetPath, { recursive: true, force: true });

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    const rel = relative(realpathSync(rootDir), realpathSync(candidatePath));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function resolveWorkspaceDir(startDir: string = process.cwd()): string {
  const base = resolve(startDir);
  for (let cur = base; ; ) {
    if (existsSync(resolve(cur, ".capcli-root"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}

export function stringWidth(text: string): number {
  return Bun.stringWidth(text);
}

export const writeStdoutFrame = (text: string): void => writePrimaryFrame(text);

export const writeStderrPayload = (payload: TransportErrorPayload): void => writeStderrError(payload);

export function registerCliEntrypoint(
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
  force = false,
): void {
  if ((force || import.meta.path.includes("$bunfs")) && process.env["BUN_BE_BUN"] !== "1") {
    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}

export function readStdinText(): string | null {
  if (process.stdin.isTTY) return null;
  const text = readFileSync(0, "utf8").trim();
  return text.length > 0 ? text : null;
}

export const resolvePathValue = (base: string, raw: string): string => (isAbsolute(raw) ? raw : resolve(base, raw));

export const listDirValue = (path: string): readonly string[] => (existsSync(path) ? readdirSync(path) : []);

export async function* readStdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk, { stream: true });
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) yield line;
      idx = buf.indexOf("\n");
    }
  }
  const tail = buf.trim();
  if (tail.length > 0) yield tail;
}

export const readProcessArgv = (): readonly string[] => process.argv.slice(2);

export const isStdoutTty = (): boolean => Boolean(process.stdout.isTTY);

export const writeStderrLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};
