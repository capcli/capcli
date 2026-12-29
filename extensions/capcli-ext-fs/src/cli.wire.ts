#!/usr/bin/env bun
import { assertClosedKeys, isJcsObject, optBool, optEnum, optInt, optStr, parseJcs, reqEnum } from "@capcli/protocol";
import type { JcsValue } from "@capcli/protocol";
import {
  currentPlatform,
  exitProcess,
  readEnvMap,
  readProcessArgv,
  readTextFile,
  registerShutdownHook,
  writeStderrText,
  writeStdoutText,
} from "@capcli/runtime";
import { FsStateIndex } from "./index-state.wire.js";
import type { CellMountConfig, MountConfig } from "./mount-config.core.js";
import { FsNfsServer } from "./nfs-server.wire.js";
import { createRpcInvoker } from "./rpc-client.wire.js";
import type { RpcClientConfig } from "./rpc-client.wire.js";
import { asTransportError, failTransport as fail, decodeOpts as opts } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export interface FsCliConfig {
  readonly endpoint: string;
  readonly permitEnv?: string | undefined;
  readonly port?: number | undefined;
  readonly scopeKey?: string | undefined;
  readonly maxTaint?: "clean" | "untrusted" | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly mountpoint?: string | undefined;
  readonly ownerUid?: number | undefined;
  readonly ownerGid?: number | undefined;
  readonly mounts?: MountConfig | undefined;
}

export interface FsCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly readConfigText?: ((path: string) => string) | undefined;
  readonly createInvoker?: ((config: RpcClientConfig) => RpcInvoker) | undefined;
  readonly writeStdout?: ((text: string) => void) | undefined;
  readonly writeStderr?: ((text: string) => void) | undefined;
  readonly registerShutdown?: ((onSignal: () => Promise<void>) => () => void) | undefined;
  readonly platform?: string | undefined;
}

interface CliArgs {
  readonly configPath: string | undefined;
  readonly endpoint: string | undefined;
  readonly port: number | undefined;
  readonly mountpoint: string | undefined;
  readonly help: boolean;
}

const CONFIG_KEYS: readonly string[] = [
  "endpoint",
  "permit_env",
  "port",
  "scope_key",
  "max_taint",
  "poll_interval_ms",
  "mountpoint",
  "owner_uid",
  "owner_gid",
  "mounts",
];
const CELL_KEYS: readonly string[] = ["mode", "format", "create", "update", "delete", "partial", "recreate"];

const usage = (): string =>
  [
    "usage: capcli-ext-fs [--config <path>] [--endpoint <addr>] [--port <n>] [--mountpoint <path>]",
    "",
    "Serves capcli state as a loopback NFSv3 mount. Config is a JSON file named by",
    "--config or CAPCLI_FS_CONFIG; CAPCLI_FS_ENDPOINT, CAPCLI_FS_PORT, and",
    "CAPCLI_FS_MOUNTPOINT override file values, and flags override the environment.",
    "The permit token is read from the environment variable named by permit_env",
    "(default CAPCLI_FS_PERMIT) and is never read from the config file.",
    "",
    "config shape:",
    '  { "endpoint": "<state>/public/capcli.sock", "port": 0, "scope_key": "tenant_a",',
    '    "mounts": { "buyer": { "mode": "rw", "create": "register", "update": "rename" } } }',
    "",
    "mounts values carry the mount-config shape; mapper values are message names.",
    "Cells absent from mounts are read-only. The server binds 127.0.0.1 only and",
    "prints the mount command for the host platform and bound port; a Windows",
    "kernel NFS mount is unproven and no mount command is printed there.",
    "",
  ].join("\n");

function decodeCellMount(cellType: string, value: JcsValue): CellMountConfig {
  if (!isJcsObject(value)) fail(`config mounts.${cellType} must be an object`);
  assertClosedKeys(value, CELL_KEYS, `config mounts.${cellType}`, { fail });
  return {
    mode: reqEnum(value, "mode", ["ro", "rw"], opts(`config mounts.${cellType}.mode`)),
    format: optEnum(value, "format", ["json", "yaml"], opts(`config mounts.${cellType}.format`)),
    create: optStr(value, "create", { ...opts(`config mounts.${cellType}.create`), nonEmpty: true }),
    update: optStr(value, "update", { ...opts(`config mounts.${cellType}.update`), nonEmpty: true }),
    delete: optStr(value, "delete", { ...opts(`config mounts.${cellType}.delete`), nonEmpty: true }),
    partial: optBool(value, "partial", opts(`config mounts.${cellType}.partial`)),
    recreate: optBool(value, "recreate", opts(`config mounts.${cellType}.recreate`)),
  };
}

function decodeMounts(value: JcsValue | undefined): MountConfig | undefined {
  if (value === undefined) return undefined;
  if (!isJcsObject(value)) fail("config mounts must be an object keyed by cell type");
  const mounts: Record<string, CellMountConfig> = {};
  for (const [cellType, cellConfig] of Object.entries(value)) mounts[cellType] = decodeCellMount(cellType, cellConfig);
  return mounts;
}

function decodeConfig(value: JcsValue): FsCliConfig {
  if (!isJcsObject(value)) fail("config must be a JSON object");
  assertClosedKeys(value, CONFIG_KEYS, "config", { fail });
  return {
    endpoint: optStr(value, "endpoint", { ...opts("config endpoint"), nonEmpty: true }) ?? "",
    permitEnv: optStr(value, "permit_env", { ...opts("config permit_env"), nonEmpty: true }),
    port: optInt(value, "port", { ...opts("config port"), min: 0, max: 65535 }),
    scopeKey: optStr(value, "scope_key", { ...opts("config scope_key"), nonEmpty: true }),
    maxTaint: optEnum(value, "max_taint", ["clean", "untrusted"], opts("config max_taint")),
    pollIntervalMs: optInt(value, "poll_interval_ms", { ...opts("config poll_interval_ms"), min: 0, max: 86400000 }),
    mountpoint: optStr(value, "mountpoint", { ...opts("config mountpoint"), nonEmpty: true }),
    ownerUid: optInt(value, "owner_uid", { ...opts("config owner_uid"), min: 0, max: 4294967295 }),
    ownerGid: optInt(value, "owner_gid", { ...opts("config owner_gid"), min: 0, max: 4294967295 }),
    mounts: decodeMounts(value["mounts"]),
  };
}

const parsePort = (raw: string, where: string): number => {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`${where} must be an integer 0..65535`);
  return port;
};

const VALUE_FLAGS: Readonly<Record<string, "configPath" | "endpoint" | "port" | "mountpoint">> = {
  "--config": "configPath",
  "--endpoint": "endpoint",
  "--port": "port",
  "--mountpoint": "mountpoint",
};

function parseArgs(argv: readonly string[]): CliArgs {
  const values: Record<string, string> = {};
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (flag === "--help" || flag === "-h") {
      help = true;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (key === undefined) fail(`unknown argument ${JSON.stringify(flag)}; run with --help`);
    const value = argv[index + 1];
    if (value === undefined || value.length === 0) fail(`${flag} requires a value`);
    values[key] = value;
    index += 1;
  }
  return {
    configPath: values["configPath"],
    endpoint: values["endpoint"],
    port: values["port"] === undefined ? undefined : parsePort(values["port"], "--port"),
    mountpoint: values["mountpoint"],
    help,
  };
}

function readFileConfig(configPath: string | undefined, readConfigText: (path: string) => string): FsCliConfig {
  if (configPath === undefined || configPath.length === 0) return { endpoint: "" };
  let parsed: JcsValue;
  try {
    parsed = parseJcs(readConfigText(configPath));
  } catch (error) {
    fail(`cannot load config ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return decodeConfig(parsed);
}

function loadConfig(
  args: CliArgs,
  env: Readonly<Record<string, string | undefined>>,
  readConfigText: (path: string) => string,
): FsCliConfig {
  const file = readFileConfig(args.configPath ?? env["CAPCLI_FS_CONFIG"], readConfigText);
  const envPort = env["CAPCLI_FS_PORT"];
  const endpoint = args.endpoint ?? env["CAPCLI_FS_ENDPOINT"] ?? file.endpoint;
  if (endpoint.length === 0)
    fail(
      "rpc endpoint is required: set config endpoint, CAPCLI_FS_ENDPOINT, or --endpoint to the daemon public/capcli.sock or --rpc-addr address",
    );
  return {
    ...file,
    endpoint,
    port: args.port ?? (envPort === undefined ? file.port : parsePort(envPort, "CAPCLI_FS_PORT")),
    mountpoint: args.mountpoint ?? env["CAPCLI_FS_MOUNTPOINT"] ?? file.mountpoint,
  };
}

const mountLines = (platform: string, port: number, mountpoint: string, rw: boolean): string => {
  const options = `vers=3,proto=tcp,port=${port},mountport=${port},${rw ? "rw" : "ro"},actimeo=0,noac,nolock`;
  const listening = `capcli-ext-fs listening on 127.0.0.1:${port}`;
  if (platform === "linux") return [listening, `mount -t nfs -o ${options} 127.0.0.1:/ ${mountpoint}`, ""].join("\n");
  if (platform === "darwin") return [listening, `mount_nfs -o ${options} 127.0.0.1:/ ${mountpoint}`, ""].join("\n");
  return [listening, `no kernel NFS mount command for platform ${platform}; the NFSv3 listener serves loopback TCP clients`, ""].join("\n");
};

async function serve(config: FsCliConfig, env: Readonly<Record<string, string | undefined>>, deps: FsCliDeps): Promise<number> {
  const createInvoker = deps.createInvoker ?? createRpcInvoker;
  const invoker = createInvoker({ endpoint: config.endpoint, permitEnv: config.permitEnv, env });
  const index = new FsStateIndex(invoker, {
    scopeKey: config.scopeKey,
    maxTaint: config.maxTaint,
    pollIntervalMs: config.pollIntervalMs,
  });
  await index.bootstrap();
  const server = new FsNfsServer(index, {
    port: config.port ?? 0,
    invoker,
    mounts: config.mounts,
    ownerUid: config.ownerUid,
    ownerGid: config.ownerGid,
  });
  index.start();
  let address: { readonly hostname: string; readonly port: number };
  try {
    address = server.start();
  } catch (error) {
    index.stop();
    throw error;
  }
  const writeStdout = deps.writeStdout ?? writeStdoutText;
  const rw = Object.values(config.mounts ?? {}).some((cell) => cell.mode === "rw");
  writeStdout(mountLines(deps.platform ?? currentPlatform(), address.port, config.mountpoint ?? "<mountpoint>", rw));
  const registerShutdown = deps.registerShutdown ?? registerShutdownHook;
  await new Promise<void>((resolve) => {
    const unregister = registerShutdown(async () => {
      unregister();
      resolve();
    });
  });
  server.stop();
  index.stop();
  return 0;
}

export async function runFsCli(argv: readonly string[], deps: FsCliDeps = {}): Promise<number> {
  const writeStdout = deps.writeStdout ?? writeStdoutText;
  const writeStderr = deps.writeStderr ?? writeStderrText;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      writeStdout(usage());
      return 0;
    }
    const env = deps.env ?? readEnvMap();
    const config = loadConfig(args, env, deps.readConfigText ?? readTextFile);
    return await serve(config, env, deps);
  } catch (error) {
    const transport = asTransportError(error);
    writeStderr(`capcli-ext-fs: ${transport.code} ${transport.message}\n`);
    return transport.exitCode ?? 1;
  }
}

if (import.meta.main) void runFsCli(readProcessArgv()).then((code) => exitProcess(code));
