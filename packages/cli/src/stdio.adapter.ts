import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExitCode } from "@capcli/protocol";
import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
import { type McpHttpOptions, type McpHttpServerHandle, type ServeMcpOptions, serveMcp, serveMcpHttp } from "@dyffr/mcp";

export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: fileMode });
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export const writeSecretFileAdapter = (filePath: string, content: string): void =>
  writeAtomicBytesAdapter(filePath, new TextEncoder().encode(content), 0o600, 0o700);

export const removePathAdapter = (targetPath: string): void => rmSync(targetPath, { recursive: true, force: true });

export function isPathInsideDirAdapter(candidatePath: string, rootDir: string): boolean {
  try {
    const rel = relative(realpathSync(rootDir), realpathSync(candidatePath));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function resolveWorkspaceDirAdapter(startDir: string = process.cwd()): string {
  const base = resolve(startDir);
  for (let cur = base; ; ) {
    if (existsSync(resolve(cur, ".capcli-root"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}

export function stringWidthAdapter(text: string): number {
  return Bun.stringWidth(text);
}

export function writeStdoutFrameAdapter(text: string): void {
  writePrimaryFrame(text);
}

export function writeStderrPayloadAdapter(payload: TransportErrorPayload): void {
  writeStderrError(payload);
}

export function serveDyffrCliAdapter(app: TransportApp, opts: ServeCliOptions): Promise<ExitCode> {
  return serveCli(app, opts);
}

export function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcp(app, options);
}

export function serveMcpHttpAdapter(app: TransportApp, options: McpHttpOptions): Promise<McpHttpServerHandle> {
  return serveMcpHttp(app, options);
}

export function registerCliEntrypointAdapter(
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
): void {
  if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}
