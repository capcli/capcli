import { readFileSync } from "node:fs";
import { type ExitCode, UnimplementedError } from "@capcli/protocol";
import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";

export function extractErrorInfoAdapter(error: unknown): {
  readonly err: Error | null;
  readonly message: string;
  readonly isViewSig: boolean;
  readonly viewSigCode?: string | undefined;
} {
  const message = error instanceof Error ? error.message : String(error);
  return {
    err: error instanceof Error ? error : null,
    message,
    isViewSig: error instanceof ViewSigError,
    viewSigCode: error instanceof ViewSigError ? error.code : undefined,
  };
}

export function startDispatchIntervalAdapter<T>(
  tick: (nowMs: number) => Promise<T>,
  intervalMs: number,
  onError: (err: Error | null, message: string, isViewSig: boolean, viewSigCode?: string) => void,
): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void tick(Date.now())
      .catch((err) => {
        const info = extractErrorInfoAdapter(err);
        onError(info.err, info.message, info.isViewSig, info.viewSigCode);
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  return () => clearInterval(timer);
}

export function stringWidthAdapter(text: string): number {
  return Bun.stringWidth(text);
}

export function newTraceIdAdapter(): string {
  return crypto.randomUUID();
}

export function nowMsCliAdapter(): number {
  return Date.now();
}

export function readEnvVarAdapter(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMapAdapter(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readHostUidAdapter(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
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

export function serveMcpHttpAdapter(_app: TransportApp, _addr: string): Promise<McpHttpServerHandle | undefined> {
  throw new UnimplementedError("mcp.httpTransport");
}

export function readPipedStdinSyncAdapter(): string | null {
  if (process.stdin.isTTY) return null;
  return new TextDecoder().decode(readFileSync(0)).trimEnd() || null;
}

export function registerShutdownHookAdapter(onSignal: () => Promise<void>): () => void {
  const handler = (): void => {
    void onSignal().then(
      () => undefined,
      () => undefined,
    );
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

export function registerCliEntrypointAdapter(
  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
): void {
  if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
  }
}
