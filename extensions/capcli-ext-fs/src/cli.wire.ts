#!/usr/bin/env bun
import { DiagCode, isJcsObject, parseJcs } from "@capcli/protocol";
import type { JcsObject, JcsValue } from "@capcli/protocol";
import {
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
import { FsTransportError, asTransportError } from "./transport.core.js";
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
  "permitEnv",
  "port",
  "scopeKey",
  "maxTaint",
  "pollIntervalMs",
  "mountpoint",
  "ownerUid",
  "ownerGid",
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
    "The permit token is read from the environment variable named by permitEnv",
    "(default CAPCLI_FS_PERMIT) and is never read from the config file.",
    "",
    "config shape:",
    '  { "endpoint": "<state>/public/capcli.sock", "port": 0, "scopeKey": "tenant_a",',
    '    "mounts": { "buyer": { "mode": "rw", "create": "register", "update": "rename" } } }',
    "",
    "mounts values carry the mount-config shape; mapper values are message names.",
    "Cells absent from mounts are read-only. The server binds 127.0.0.1 only and",
    "prints the Linux mount and macOS mount_nfs commands for the bound port.",
    "",
  ].join("\n");

function fail(detail: string): never {
  throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, detail);
}

const optField = <Value extends JcsValue>(
  record: JcsObject,
  key: string,
  check: (value: JcsValue) => value is Value,
  detail: string,
): Value | undefined => {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!check(value)) fail(`config ${key} ${detail}`);
  return value;
};

const optString = (record: JcsObject, key: string): string | undefined =>
  optField(record, key, (value): value is string => typeof value === "string" && value.length > 0, "must be a non-empty string");

const optInt = (record: JcsObject, key: string, max: number): number | undefined =>
  optField(
    record,
    key,
    (value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max,
    `must be an integer 0..${max}`,
  );

const optBool = (record: JcsObject, key: string): boolean | undefined =>
  optField(record, key, (value): value is boolean => typeof value === "boolean", "must be a boolean");

function rejectUnknownKeys(record: JcsObject, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) fail(`${where} has unknown key ${JSON.stringify(key)}`);
}

function decodeCellMount(cellType: string, value: JcsValue): CellMountConfig {
  if (!isJcsObject(value)) fail(`config mounts.${cellType} must be an object`);
  rejectUnknownKeys(value, CELL_KEYS, `config mounts.${cellType}`);
  const mode = value["mode"];
  if (mode !== "ro" && mode !== "rw") fail(`config mounts.${cellType}.mode must be "ro" or "rw"`);
  const format = value["format"];
  if (format !== undefined && format !== "json" && format !== "yaml") fail(`config mounts.${cellType}.format must be "json" or "yaml"`);
  return {
    mode,
    format,
    create: optString(value, "create"),
    update: optString(value, "update"),
    delete: optString(value, "delete"),
    partial: optBool(value, "partial"),
    recreate: optBool(value, "recreate"),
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
  rejectUnknownKeys(value, CONFIG_KEYS, "config");
  const maxTaint = value["maxTaint"];
  if (maxTaint !== undefined && maxTaint !== "clean" && maxTaint !== "untrusted") fail('config maxTaint must be "clean" or "untrusted"');
  return {
    endpoint: optString(value, "endpoint") ?? "",
    permitEnv: optString(value, "permitEnv"),
    port: optInt(value, "port", 65535),
    scopeKey: optString(value, "scopeKey"),
    maxTaint,
    pollIntervalMs: optInt(value, "pollIntervalMs", 86400000),
    mountpoint: optString(value, "mountpoint"),
    ownerUid: optInt(value, "ownerUid", 4294967295),
    ownerGid: optInt(value, "ownerGid", 4294967295),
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

const mountLines = (port: number, mountpoint: string, rw: boolean): string => {
  const options = `vers=3,proto=tcp,port=${port},mountport=${port},${rw ? "rw" : "ro"},actimeo=0,noac,nolock`;
  return [
    `capcli-ext-fs listening on 127.0.0.1:${port}`,
    `mount -t nfs -o ${options} 127.0.0.1:/ ${mountpoint}`,
    `mount_nfs -o ${options} 127.0.0.1:/ ${mountpoint}`,
    "",
  ].join("\n");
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
  writeStdout(mountLines(address.port, config.mountpoint ?? "<mountpoint>", rw));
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
