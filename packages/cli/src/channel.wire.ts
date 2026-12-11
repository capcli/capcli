import { CapcliDomainError, type ExitCode, type Principal } from "@capcli/protocol";
import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
import type { TransportErrorPayload } from "@dyffr/contracts";
import { createCapcliTransportApp } from "./dyffr.wire";
import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
import { formatControlResultCore } from "./format.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { runCapcliMcpServer } from "./mcp.wire";
import type { CapcliVerb, SurfaceContext, VerbResult } from "./surface.types";
import { dispatchVerb } from "./verbs.wire";

const LIFECYCLE_VERBS: ReadonlySet<CapcliVerb> = new Set(["init", "up", "down"]);

export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  try {
    rejectBannedFlagsCore(argv);
    const shell = extractCapcliShellArgsCore(argv);
    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, principalOf(shell.permitToken), process.env);
    if (shell.verb === "mcp") return await runMcpVerb();
    if (LIFECYCLE_VERBS.has(shell.verb)) {
      const result = await dispatchVerb(ctx, parseVerbCommandCore(argv));
      writePrimaryFrame(formatControlResultCore(result, (text) => Bun.stringWidth(text)));
      return 0;
    }
    return await serveCli(createCapcliTransportApp(transportDeps(ctx, shell)), {
      argv: shell.passthroughArgv,
      isTty: effectiveTty,
      authHeader: shell.permitToken,
      headers: shell.headers,
    });
  } catch (error) {
    return handleCliError(error);
  }
}

function principalOf(permitToken: string | undefined): Principal {
  return permitToken !== undefined && permitToken.length > 0 ? "human" : "agent";
}

function transportDeps(ctx: SurfaceContext, shell: ReturnType<typeof extractCapcliShellArgsCore>): CapcliTransportDeps {
  return {
    store: { dbPath: ctx.storePath, close: () => undefined },
    workspaceDir: ctx.workspaceDir,
    principal: principalOf(shell.permitToken),
    permitToken: shell.permitToken,
    headers: shell.headers,
    syncDb: {
      dbPath: `${ctx.workspaceDir}/.capcli/private/surface_sync.db`,
      hmacKeyPath: `${ctx.workspaceDir}/.capcli/private/keys/dyffr_hmac.key`,
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
  };
}

async function runMcpVerb(): Promise<ExitCode> {
  const app = createCapcliTransportApp(mcpDeps());
  await runCapcliMcpServer(app, { transport: "stdio" });
  return 0;
}

function mcpDeps(): CapcliTransportDeps {
  return {
    store: { dbPath: ".capcli/private/capcli.db", close: () => undefined },
    workspaceDir: ".",
    principal: "agent",
    permitToken: undefined,
    headers: {},
    syncDb: {
      dbPath: ".capcli/private/surface_sync.db",
      hmacKeyPath: ".capcli/private/keys/dyffr_hmac.key",
      protocolVer: 1,
      maxBaselinesPerScope: 8,
    },
  };
}

function handleCliError(error: unknown): ExitCode {
  if (error instanceof CapcliDomainError) {
    writeStderrError(buildPayload(error.diagnostic.code, error.diagnostic.remedy));
    return error.exitCode;
  }
  if (error instanceof Error && error.name === "CliFlagError") {
    writeStderrError(buildPayload("E_BANNED_FLAG", error.message));
    return 1;
  }
  if (error instanceof Error && error.name === "ViewSigError") {
    writeStderrError(buildPayload(error.message, error.message));
    return 4;
  }
  if (error instanceof Error) {
    writeStderrError(buildPayload("E_IO_UPSTREAM", error.message));
    return 1;
  }
  return 1;
}

function buildPayload(code: string, hint: string): TransportErrorPayload {
  return { code, retryable: false, trace_id: crypto.randomUUID(), hint };
}

if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
  const defaultCtx: SurfaceContext = {
    workspaceDir: ".",
    storePath: ".capcli/private/capcli.db",
    outputFormat: "compact",
    isTty: false,
  };
  void runCliMain(process.argv.slice(2), defaultCtx).then((code) => process.exit(code));
}
