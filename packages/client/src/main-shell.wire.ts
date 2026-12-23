import {
  CAPCLI_VERSION,
  type CapcliVerb,
  EXIT_CODES,
  type ExitCode,
  type OutputFormat,
  TRANSPORT_HEADERS,
  parseMetaAction,
  pickJsonField,
  rejectBannedFlags,
  scanOutputFormat,
} from "@capcli/protocol";
import { utf8Bytes } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { newTraceId, registerShutdownHook, writeConfinedClientFile } from "@capcli/runtime";
import { stringWidth } from "@capcli/runtime";
import type { FramePayload, TransportApp } from "@dyffr/contracts";
import { extractCapcliShellArgs, parseMcpHttpAddr } from "./flag-values.core.js";
import { formatControlResult } from "./format.core.js";
import { serveMcpHttpAdapter } from "./mcp-http.wire.js";
import { serveMcpAdapter } from "./mcp-stdio.wire.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { resolveSessionId } from "./session-policy.core.js";
import type { ExtractedShellArgs } from "./shell.types.js";
import { writePrimaryFrame, writeStderrError } from "./stdio.adapter.js";

import { assertTokenCage } from "./token-cage.core.js";

export const wireString = (shell: ExtractedShellArgs, key: string): string | undefined =>
  typeof shell.wireArgs[key] === "string" && shell.wireArgs[key].length > 0 ? shell.wireArgs[key] : undefined;

function emitVersion(format: OutputFormat | undefined): ExitCode {
  writePrimaryFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

function emitHelp(
  helpText: (verb: CapcliVerb | undefined) => string,
  verb: CapcliVerb | undefined,
  format: OutputFormat | undefined,
): ExitCode {
  const text = helpText(verb);
  writePrimaryFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
  return EXIT_CODES.OK;
}

function handleShellFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writePrimaryFrame(mapped.frame.json);
    return mapped.exitCode;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writePrimaryFrame(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrError(mapped.error);
  return mapped.exitCode;
}

export function resolveShellHeaders(
  shell: ExtractedShellArgs,
  effectiveTty: boolean,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const rawSession = shell.headers[TRANSPORT_HEADERS.SESSION] ?? wireString(shell, "session");
  const sessionId = resolveSessionId(rawSession, env);
  return {
    ...shell.headers,
    [TRANSPORT_HEADERS.TTY]: effectiveTty ? "1" : "0",
    ...(sessionId !== undefined && shell.headers[TRANSPORT_HEADERS.SESSION] === undefined
      ? { [TRANSPORT_HEADERS.SESSION]: sessionId }
      : {}),
  };
}

export interface ControlEmitSpec {
  readonly shell: ExtractedShellArgs;
  readonly workspaceDir: string;
  readonly effectiveTty: boolean;
  readonly pick: string | undefined;
  readonly out: string | undefined;
  readonly quiet: boolean;
  readonly noColor: boolean;
  readonly suppress: boolean;
}

export function emitControlResult(result: VerbResult<FramePayload> | VerbResult, spec: ControlEmitSpec): ExitCode {
  const picked = spec.pick !== undefined ? { picked: pickJsonField(result.data, spec.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (spec.out !== undefined) writeConfinedClientFile(spec.out, utf8Bytes(jsonText), spec.workspaceDir);
  if (!spec.quiet && !spec.suppress) {
    const isJson = spec.shell.format === "json";
    if (spec.out !== undefined) {
      writePrimaryFrame(isJson ? JSON.stringify({ out: spec.out }) : `out=${JSON.stringify(spec.out)}`);
    } else {
      if (isJson) assertTokenCage("json", utf8Bytes(jsonText).byteLength);
      writePrimaryFrame(
        isJson
          ? jsonText
          : formatControlResult(
              { ...result, data: picked },
              spec.effectiveTty && spec.shell.format !== "compact" && !spec.noColor,
              stringWidth,
            ),
      );
    }
  }
  return EXIT_CODES.OK;
}

export const runMcpServer: typeof serveMcpAdapter = serveMcpAdapter;

async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string, permitToken: string | undefined): Promise<void> {
  const handle = await serveMcpHttpAdapter(app, { ...parseMcpHttpAddr(mcpAddr), permitToken });
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const detach = registerShutdownHook(async () => {
    try {
      await handle.stop();
    } finally {
      resolveStopped();
    }
  });
  try {
    await stopped;
  } finally {
    detach();
  }
}

export async function runMcpWithApp(app: TransportApp, mcpAddr: string | undefined, permitToken: string | undefined): Promise<void> {
  if (mcpAddr !== undefined) parseMcpHttpAddr(mcpAddr);
  if (mcpAddr !== undefined) await serveMcpHttpUntilStopped(app, mcpAddr, permitToken);
  else await runMcpServer(app, { transport: "stdio" });
}

export interface ShellMainSpec {
  readonly helpText: (verb: CapcliVerb | undefined) => string;
  readonly dispatch: (shell: ExtractedShellArgs, argv: readonly string[]) => Promise<ExitCode>;
}

export async function runShellMain(argv: readonly string[], spec: ShellMainSpec): Promise<ExitCode> {
  try {
    rejectBannedFlags(argv);
    const meta = parseMetaAction(argv);
    if (meta.kind === "help") return emitHelp(spec.helpText, meta.verb, meta.format);
    if (meta.kind === "version") return emitVersion(meta.format);
    const lenient = extractCapcliShellArgs(meta.argv, { allowMissingRequired: true });
    if (lenient.wireArgs["help"] === true) return emitHelp(spec.helpText, lenient.verb, lenient.format);
    return await spec.dispatch(extractCapcliShellArgs(meta.argv), meta.argv);
  } catch (error) {
    return handleShellFailure(error instanceof Error ? error : null, scanOutputFormat(argv));
  }
}
