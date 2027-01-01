#!/usr/bin/env bun
import {
  assertClosedKeys,
  fromEntries,
  isArrayOf,
  isJcsObject,
  optBool,
  optEnum,
  optInt,
  optStr,
  parseJcs,
  reqEnum,
} from "@capcli/protocol";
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
import { asTransportError, decodeOpts, failTransport } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export interface FsCliConfig {
  readonly endpoint: string;
  readonly permit_env?: string | undefined;
  readonly mount_token_env?: string | undefined;
  readonly port?: number | undefined;
  readonly scope_key: string;
  readonly max_taint?: "clean" | "untrusted" | undefined;
  readonly poll_interval_ms?: number | undefined;
  readonly mountpoint?: string | undefined;
  readonly owner_uid?: number | undefined;
  readonly owner_gid?: number | undefined;
  readonly allowed_uids?: readonly number[] | undefined;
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
  "mount_token_env",
  "port",
  "scope_key",
  "max_taint",
  "poll_interval_ms",
  "mountpoint",
  "owner_uid",
  "owner_gid",
  "allowed_uids",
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
    "(default CAPCLI_FS_PERMIT) and is never read from the config file. scope_key is",
    "required: the mount serves exactly one scope. The mount path carries a token",
    "read from mount_token_env (default CAPCLI_FS_MOUNT_TOKEN) or generated per boot",
    "and printed in the mount command; AUTH_UNIX uid must be in allowed_uids",
    "(default: the server process uid).",
    "",
    "config shape:",
    '  { "endpoint": "<state>/public/capcli.sock", "port": 0, "scope_key": "tenant_a",',
    '    "mounts": { "buyer": { "mode": "rw", "create": "register", "update": "rename" } } }',
    "",
    "mounts values carry the mount-config shape; mapper values are message names.",
    "Cells absent from mounts are read-only. The server binds 127.0.0.1 only, rejects",
    "AUTH_NULL, and issues file handles only under the token mount path, and",
    "prints the mount command for the host platform and bound port; a Windows",
    "kernel NFS mount is unproven and no mount command is printed there.",
    "",
  ].join("\n");

function decodeCellMount(cellType: string, value: JcsValue): CellMountConfig {
  if (!isJcsObject(value)) failTransport(`config mounts.${cellType} must be an object`);
  assertClosedKeys(value, CELL_KEYS, `config mounts.${cellType}`, { fail: failTransport });
  return {
    mode: reqEnum(value, "mode", ["ro", "rw"], decodeOpts(`config mounts.${cellType}.mode`)),
    format: optEnum(value, "format", ["json", "yaml"], decodeOpts(`config mounts.${cellType}.format`)),
    create: optStr(value, "create", { ...decodeOpts(`config mounts.${cellType}.create`), nonEmpty: true }),
    update: optStr(value, "update", { ...decodeOpts(`config mounts.${cellType}.update`), nonEmpty: true }),
    delete: optStr(value, "delete", { ...decodeOpts(`config mounts.${cellType}.delete`), nonEmpty: true }),
    partial: optBool(value, "partial", decodeOpts(`config mounts.${cellType}.partial`)),
    recreate: optBool(value, "recreate", decodeOpts(`config mounts.${cellType}.recreate`)),
  };
}

function decodeMounts(value: JcsValue | undefined): MountConfig | undefined {
  if (value === undefined) return undefined;
  if (!isJcsObject(value)) failTransport("config mounts must be an object keyed by cell type");
  return fromEntries(
    Object.entries(value).map(([cellType, cellConfig]): readonly [string, CellMountConfig] => [
      cellType,
      decodeCellMount(cellType, cellConfig),
    ]),
  );
}

function decodeConfig(value: JcsValue): FsCliConfig {
  if (!isJcsObject(value)) failTransport("config must be a JSON object");
  assertClosedKeys(value, CONFIG_KEYS, "config", { fail: failTransport });
  const allowedUidsRaw: JcsValue | undefined = value["allowed_uids"];
  const allowedUids: readonly number[] | undefined = isArrayOf<JcsValue>(allowedUidsRaw)
    ? allowedUidsRaw.filter((uid): uid is number => typeof uid === "number")
    : undefined;
  if (
    allowedUidsRaw !== undefined &&
    (allowedUids === undefined ||
      !isArrayOf<JcsValue>(allowedUidsRaw) ||
      allowedUids.length !== allowedUidsRaw.length ||
      allowedUids.length === 0 ||
      allowedUids.some((uid) => !Number.isInteger(uid) || uid < 0 || uid > 4294967295))
  )
    failTransport("config allowed_uids must be a non-empty array of integers 0..4294967295");
  return {
    endpoint: optStr(value, "endpoint", { ...decodeOpts("config endpoint"), nonEmpty: true }) ?? "",
    permit_env: optStr(value, "permit_env", { ...decodeOpts("config permit_env"), nonEmpty: true }),
    mount_token_env: optStr(value, "mount_token_env", { ...decodeOpts("config mount_token_env"), nonEmpty: true }),
    port: optInt(value, "port", { ...decodeOpts("config port"), min: 0, max: 65535 }),
    scope_key: optStr(value, "scope_key", { ...decodeOpts("config scope_key"), nonEmpty: true }) ?? "",
    max_taint: optEnum(value, "max_taint", ["clean", "untrusted"], decodeOpts("config max_taint")),
    poll_interval_ms: optInt(value, "poll_interval_ms", { ...decodeOpts("config poll_interval_ms"), min: 10, max: 86400000 }),
    mountpoint: optStr(value, "mountpoint", { ...decodeOpts("config mountpoint"), nonEmpty: true }),
    owner_uid: optInt(value, "owner_uid", { ...decodeOpts("config owner_uid"), min: 0, max: 4294967295 }),
    owner_gid: optInt(value, "owner_gid", { ...decodeOpts("config owner_gid"), min: 0, max: 4294967295 }),
    allowed_uids: allowedUids,
    mounts: decodeMounts(value["mounts"]),
  };
}

const parsePort = (raw: string, where: string): number => {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) failTransport(`${where} must be an integer 0..65535`);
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
    const key = Object.hasOwn(VALUE_FLAGS, flag) ? VALUE_FLAGS[flag] : undefined;
    if (key === undefined) failTransport(`unknown argument ${JSON.stringify(flag)}; run with --help`);
    const value = argv[index + 1];
    if (value === undefined || value.length === 0) failTransport(`${flag} requires a value`);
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
  if (configPath === undefined || configPath.length === 0) return { endpoint: "", scope_key: "" };
  let parsed: JcsValue;
  try {
    parsed = parseJcs(readConfigText(configPath));
  } catch (error) {
    failTransport(`cannot load config ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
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
    failTransport(
      "rpc endpoint is required: set config endpoint, CAPCLI_FS_ENDPOINT, or --endpoint to the daemon public/capcli.sock or --rpc-addr address",
    );
  if (file.scope_key.length === 0)
    failTransport("config scope_key is required: the mount serves exactly one scope; set scope_key in the config file");
  return {
    ...file,
    endpoint,
    port: args.port ?? (envPort === undefined ? file.port : parsePort(envPort, "CAPCLI_FS_PORT")),
    mountpoint: args.mountpoint ?? env["CAPCLI_FS_MOUNTPOINT"] ?? file.mountpoint,
  };
}

const mountLines = (platform: string, port: number, mountpoint: string, rw: boolean, mountPath: string): string => {
  const options = `vers=3,proto=tcp,port=${port},mountport=${port},${rw ? "rw" : "ro"},actimeo=0,noac,nolock`;
  const listening = `capcli-ext-fs listening on 127.0.0.1:${port}`;
  if (platform === "linux") return [listening, `mount -t nfs -o ${options} 127.0.0.1:${mountPath} ${mountpoint}`, ""].join("\n");
  if (platform === "darwin") return [listening, `mount_nfs -o ${options} 127.0.0.1:${mountPath} ${mountpoint}`, ""].join("\n");
  return [listening, `no kernel NFS mount command for platform ${platform}; the NFSv3 listener serves loopback TCP clients`, ""].join("\n");
};

async function serve(config: FsCliConfig, env: Readonly<Record<string, string | undefined>>, deps: FsCliDeps): Promise<number> {
  const createInvoker = deps.createInvoker ?? createRpcInvoker;
  const invoker = createInvoker({ endpoint: config.endpoint, permitEnv: config.permit_env, env });
  const index = new FsStateIndex(invoker, {
    scopeKey: config.scope_key,
    maxTaint: config.max_taint,
    pollIntervalMs: config.poll_interval_ms,
  });
  await index.bootstrap();
  const mountToken = env[config.mount_token_env ?? "CAPCLI_FS_MOUNT_TOKEN"];
  const server = new FsNfsServer(index, {
    port: config.port ?? 0,
    invoker,
    mounts: config.mounts,
    ownerUid: config.owner_uid,
    ownerGid: config.owner_gid,
    allowedUids: config.allowed_uids,
    mountToken: mountToken !== undefined && mountToken.length > 0 ? mountToken : undefined,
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
  writeStdout(mountLines(deps.platform ?? currentPlatform(), address.port, config.mountpoint ?? "<mountpoint>", rw, server.mountPath));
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
