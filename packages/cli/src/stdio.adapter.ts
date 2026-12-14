import { CapcliDomainError, type ExitCode } from "@capcli/protocol";
import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
import type { CaughtFailure } from "./surface.types";

export function toCaughtFailureAdapter(error: unknown): CaughtFailure {
  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
}

export function startDispatchIntervalAdapter<T>(
  tick: (nowMs: number) => Promise<T>,
  intervalMs: number,
  onError: (err: CaughtFailure) => void,
): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void tick(Date.now())
      .catch((err) => onError(toCaughtFailureAdapter(err)))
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

export function serveDyffrCliAdapter(
  app: TransportApp,
  opts: {
    readonly argv: readonly string[];
    readonly isTty: boolean;
    readonly authHeader?: string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
  },
): Promise<ExitCode> {
  return serveCli(app, opts);
}

export function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcp(app, options);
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
