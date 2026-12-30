import { DiagCode, type ServerConfig, contractError, createCapcliError, isExtensionBinPathCore } from "@capcli/protocol";
import {
  currentExecPath,
  currentPlatform,
  isAbsolutePath,
  joinPath,
  lstat,
  readEnvVar,
  readFileBytes,
  sha256Bytes,
  timingSafeTokenEq,
} from "@capcli/runtime";
import { type ServerBinCmdInput, type ServerBinStat, serverBinCmdCore } from "./server-launch.core.js";

export interface ServerLaunchInput {
  readonly stateDir: string;
  readonly profile: "embedded" | "isolated";
  readonly selfExe?: string | undefined;
}

function verifyServerBinSha(server: ServerConfig, binPath: string): void {
  if (server.bin_sha256 === undefined) return;
  const actual = sha256Bytes(readFileBytes(binPath, { noFollow: false }));
  if (!timingSafeTokenEq(actual, server.bin_sha256.toLowerCase()))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `server ${server.id} bin_sha256 mismatch: configured ${server.bin_sha256}, actual ${actual}`,
      culprit: "caller",
    });
}

function resolveServerBinCmd(
  binPath: string,
  selfExe?: string,
  opts?: Partial<Pick<ServerBinCmdInput, "platform" | "serverId" | "stat">>,
): readonly string[] {
  return serverBinCmdCore({
    binPath,
    selfExe: selfExe ?? currentExecPath(),
    platform: opts?.platform ?? currentPlatform(),
    comspec: readEnvVar("COMSPEC"),
    ...(opts?.serverId !== undefined ? { serverId: opts.serverId } : {}),
    ...(opts?.stat !== undefined ? { stat: opts.stat } : {}),
  });
}

const SVC_BY_KIND: Readonly<Record<ServerConfig["kind"], string | undefined>> = {
  io: "io",
  sql_view: "view",
  view: undefined,
  sink: undefined,
};

function assertBinFile(config: ServerConfig, binPath: string): ServerBinStat {
  let stat: ReturnType<typeof lstat>;
  try {
    stat = lstat(binPath);
  } catch {
    throw contractError(`server ${config.id} bin not found: ${binPath}`);
  }
  if (stat.isSymbolicLink || !stat.isFile) throw contractError(`server ${config.id} bin must be a regular non-symlink file: ${binPath}`);
  return stat;
}

function assertExtensionBinConfined(
  input: ServerLaunchInput,
  config: ServerConfig,
  bin: string,
): { readonly binPath: string; readonly stat: ServerBinStat } {
  const segments = bin.split("/");
  let cursor = input.stateDir;
  let stat: ReturnType<typeof lstat> | undefined;
  for (const [index, segment] of segments.entries()) {
    cursor = joinPath(cursor, segment);
    try {
      stat = lstat(cursor);
    } catch {
      throw contractError(`server ${config.id} bin not found: ${joinPath(input.stateDir, bin)}`);
    }
    if (stat.isSymbolicLink) throw contractError(`server ${config.id} bin path component is a symlink: ${cursor}`);
    const last = index === segments.length - 1;
    if (last ? !stat.isFile : !stat.isDirectory)
      throw contractError(`server ${config.id} bin path component is not a ${last ? "regular file" : "directory"}: ${cursor}`);
  }
  if (stat === undefined) throw contractError(`server ${config.id} bin not found: ${joinPath(input.stateDir, bin)}`);
  return { binPath: cursor, stat };
}

function resolveBinCmd(input: ServerLaunchInput, config: ServerConfig, bin: string): readonly string[] {
  if ((input.profile === "isolated" || config.kind === "view" || config.kind === "sink") && !config.bin_sha256)
    throw contractError(`server ${config.id} bin requires bin_sha256 under profile isolated and for kind view|sink`);
  let binPath: string;
  let stat: ServerBinStat;
  if (isAbsolutePath(bin)) {
    binPath = bin;
    stat = assertBinFile(config, binPath);
  } else if (isExtensionBinPathCore(config.id, bin)) {
    ({ binPath, stat } = assertExtensionBinConfined(input, config, bin));
  } else {
    throw contractError(
      `server ${config.id} bin ${JSON.stringify(bin)} must be an absolute path or strictly inside private/extensions/${config.id}/; bare package specifiers are rejected`,
    );
  }
  verifyServerBinSha(config, binPath);
  return resolveServerBinCmd(binPath, input.selfExe, { serverId: config.id, stat });
}

export function resolveServerCmd(input: ServerLaunchInput, config: ServerConfig): readonly string[] {
  if (config.bin !== undefined && config.bin.length > 0) return resolveBinCmd(input, config, config.bin);
  const svc = SVC_BY_KIND[config.kind];
  if (svc === undefined) throw contractError(`server ${config.id} kind ${config.kind} requires an external bin`);
  const selfExe = input.selfExe ?? currentExecPath();
  const cmd = resolveServerBinCmd(selfExe, currentExecPath());
  return [...cmd, "__svc", svc];
}
