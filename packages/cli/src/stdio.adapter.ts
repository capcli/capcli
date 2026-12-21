import { existsSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { writeFileAtomic } from "@capcli/engine";
import { type ExitCode, type JcsObject, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/protocol";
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
import {
  type McpHttpOptions,
  type McpHttpServerHandle,
  type ServeMcpOptions,
  buildMcpTools,
  extractSyncArgs,
  mapOutcomeToMcp,
  serveMcp,
  serveMcpHttp,
} from "@dyffr/mcp";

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

function printTransportResult(result: TransportInvocationResult, format: string | undefined, fields?: readonly string[]): void {
  const out = selectPrimaryOutput(format, result, fields);
  if (out !== undefined) writePrimaryFrame(out);
  if (result.error === undefined) return;
  if (format === "json") {
    if (result.frame === undefined) writePrimaryFrame(JSON.stringify(result.error));
    return;
  }
  writeStderrError(result.error);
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
    printTransportResult(result, sync.format, sync.fields);
    return result.exitCode;
  } catch (error) {
    const mapped = mapSurfaceFailure(error instanceof Error ? error : null, newTraceId());
    printTransportResult(mapped, wantsJsonFormat(argv) ? "json" : undefined);
    return mapped.exitCode;
  }
}

const mcpErrorLine = (id: string | number | null, code: number, message: string): string =>
  canonicalizeJcs({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMcpToolCall(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  params: JcsObject,
  reply: (resultJson: string) => string,
): Promise<string> {
  const name = typeof params["name"] === "string" ? params["name"] : "";
  const rawArgs: JsonObject = isJcsObject(params["arguments"]) ? params["arguments"] : {};
  const cmd = app.commands.find((c) => c.name === name);
  if (cmd === undefined) {
    return reply(
      canonicalizeJcs({
        isError: true,
        content: [{ type: "text", text: `unknown tool ${name}` }],
        _meta: { outcome: "ERROR", retryable: false },
      }),
    );
  }
  try {
    const { args, sync } = extractSyncArgs(rawArgs, app.capabilities, cmd.kind);
    const result = await app.invoke({
      command: name,
      args,
      sync,
      traceId: "",
      ...(options?.authHeader !== undefined ? { authHeader: options.authHeader } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
    });
    const mapped = mapOutcomeToMcp(result);
    return reply(
      JSON.stringify({
        ...mapped,
        _meta: { outcome: result.outcome, retryable: result.error?.retryable ?? false, trace_id: result.error?.trace_id },
      }),
    );
  } catch (err) {
    return reply(
      canonicalizeJcs({
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        _meta: { outcome: "ERROR", retryable: false },
      }),
    );
  }
}

async function dispatchMcpMethod(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  method: string,
  params: JcsObject,
  id: string | number | null,
  reply: (resultJson: string) => string,
): Promise<string> {
  if (method === "initialize") {
    return reply(
      canonicalizeJcs({
        protocolVersion: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: app.name, version: String(app.version) },
      }),
    );
  }
  if (method === "ping") return reply("{}");
  if (method === "tools/list") return reply(JSON.stringify({ tools: buildMcpTools(app) }));
  if (method === "tools/call") return handleMcpToolCall(app, options, params, reply);
  return mcpErrorLine(id, -32601, `method not found ${method}`);
}

async function handleMcpLine(app: TransportApp, options: ServeMcpOptions | undefined, line: string): Promise<string | null> {
  let raw: ReturnType<typeof parseJcs>;
  try {
    raw = parseJcs(line);
  } catch {
    return mcpErrorLine(null, -32700, "parse error");
  }
  if (!isJcsObject(raw) || typeof raw["method"] !== "string") return mcpErrorLine(null, -32600, "invalid request");
  const method = raw["method"];
  if (raw["id"] === undefined) return null;
  const id = typeof raw["id"] === "string" || typeof raw["id"] === "number" ? raw["id"] : null;
  const params: JcsObject = isJcsObject(raw["params"]) ? raw["params"] : {};
  const reply = (resultJson: string): string => `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultJson}}`;
  return dispatchMcpMethod(app, options, method, params, id, reply);
}

export async function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  if (options?.transport === "http") return serveMcp(app, options);
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk, { stream: true });
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const out = await handleMcpLine(app, options, line);
        if (out !== null) process.stdout.write(`${out}\n`);
      }
      idx = buf.indexOf("\n");
    }
  }
  const tail = buf.trim();
  if (tail.length > 0) {
    const out = await handleMcpLine(app, options, tail);
    if (out !== null) process.stdout.write(`${out}\n`);
  }
  return undefined;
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
