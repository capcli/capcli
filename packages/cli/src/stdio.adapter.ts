import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { writeFileAtomic } from "@capcli/engine";
import { type ExitCode, TRANSPORT_HEADERS } from "@capcli/protocol";
import { mapSurfaceFailure, newTraceId } from "@capcli/surface";
import {
  type ServeCliOptions,
  parseCliArgs,
  renderHumanTable,
  resolveProgressFd,
  writePrimaryFrame,
  writeProgressHeartbeat,
  writeStderrError,
} from "@dyffr/cli";
import type { JsonObject, TransportApp, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";

export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
  writeFileAtomic(filePath, bytes, { mode: fileMode, dirMode });
}

export const relativePathAdapter = (from: string, to: string): string => relative(from, to);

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

export const writeStdoutFrameAdapter = (text: string): void => writePrimaryFrame(text);

export const writeStderrPayloadAdapter = (payload: TransportErrorPayload): void => writeStderrError(payload);

const wantsJsonFormat = (argv: readonly string[]): boolean => {
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  return scanned.reduce((json, token, idx) => {
    if (token === "--format") return scanned[idx + 1] === "json";
    if (token.startsWith("--format=")) return token === "--format=json";
    return json;
  }, false);
};

function selectPrimaryOutput(
  format: string | undefined,
  result: TransportInvocationResult,
  fields: readonly string[] | undefined,
): string | undefined {
  const frame = result.frame;
  if (frame === undefined) return undefined;
  if (format === "json") return frame.json;
  if (format === "human" && frame.kind === "snapshot" && result.renderEntities !== undefined) {
    const table = renderHumanTable(result.renderEntities, fields);
    const lines = frame.text.split("\n");
    const boundary = lines[lines.length - 1];
    return boundary?.startsWith("... ") ? `${table}\n${boundary}` : table;
  }
  return frame.text;
}

function printTransportResult(
  result: TransportInvocationResult,
  format: string | undefined,
  fields?: readonly string[],
  output?: { readonly quiet: boolean; readonly outFile: string | undefined },
): void {
  if (result.error === undefined && output?.quiet) return;
  if (result.error === undefined && output?.outFile !== undefined) {
    writePrimaryFrame(format === "json" ? JSON.stringify({ out: output.outFile }) : `out=${JSON.stringify(output.outFile)}`);
    return;
  }
  const out = selectPrimaryOutput(format, result, fields);
  if (out !== undefined && out.length > 0) writePrimaryFrame(out);
  if (result.error === undefined) return;
  if (format === "json") {
    if (result.frame === undefined) writePrimaryFrame(JSON.stringify(result.error));
    return;
  }
  writeStderrError(result.error);
}

function transportPrintOpts(opts: ServeCliOptions, args: JsonObject): { readonly quiet: boolean; readonly outFile: string | undefined } {
  const outArg = args["out"];
  return {
    quiet: opts.headers?.[TRANSPORT_HEADERS.QUIET] === "true" || args["quiet"] === true,
    outFile: typeof outArg === "string" && outArg.length > 0 ? outArg : opts.headers?.[TRANSPORT_HEADERS.OUT],
  };
}

export async function serveDyffrCliAdapter(app: TransportApp, opts: ServeCliOptions): Promise<ExitCode> {
  const argv = opts.argv ?? process.argv.slice(2);
  const isTty = opts.isTty ?? Boolean(process.stdout.isTTY);
  try {
    const { command, args, sync } = parseCliArgs(app, argv, isTty);
    const progressFd = resolveProgressFd(sync.progressFd) ?? undefined;
    const traceParent = opts.traceParent ?? process.env["TRACEPARENT"];
    const traceId = newTraceId();
    if (traceParent !== undefined && traceParent.length > 0 && sync.format !== "json")
      process.stderr.write(`${JSON.stringify({ traceparent: traceParent, trace_id: traceId, command: command.name })}\n`);
    const result = await app.invoke(
      { command: command.name, args, sync, traceId, authHeader: opts.authHeader, headers: opts.headers },
      (event) => writeProgressHeartbeat(event, { progressFd, traceParent }),
    );
    printTransportResult(result, sync.format, sync.fields, transportPrintOpts(opts, args));
    return result.exitCode;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceId());
    printTransportResult(mapped, wantsJsonFormat(argv) ? "json" : undefined);
    return mapped.exitCode;
  }
}

export function registerCliEntrypointAdapter(
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
  force: boolean = false,
): void {
  if ((force || import.meta.path.includes("$bunfs")) && process.env["BUN_BE_BUN"] !== "1") {
    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}

export function readStdinTextAdapter(): string | null {
  if (process.stdin.isTTY) return null;
  const text = readFileSync(0, "utf8").trim();
  return text.length > 0 ? text : null;
}

export const resolvePathAdapter = (base: string, raw: string): string => (isAbsolute(raw) ? raw : resolve(base, raw));
export const pathExistsAdapter = (path: string): boolean => existsSync(path);
export const listDirAdapter = (path: string): readonly string[] => (existsSync(path) ? readdirSync(path) : []);

export async function* readStdinLinesAdapter(): AsyncGenerator<string> {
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
