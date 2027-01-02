#!/usr/bin/env bun
import { decodeStruct, fromEntries, isArrayOf, isJcsObject, parseJcs, parsePort } from "@capcli/protocol";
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
import { asFsDiagError, failDiag } from "./transport.core.js";
import type { RpcInvoker } from "./transport.core.js";

export interface FsCliConfig {
  readonly endpoint: string;
  readonly permit_env?: string | undefined;
  readonly mount_token_env?: string | undefined;
  readonly port?: number | undefined;
  readonly scope_key: string;
  readonly max_taint?: "clean" | undefined;
  readonly poll_interval_ms?: number | undefined;
  readonly mountpoint?: string | undefined;
  readonly owner_uid?: number | undefined;
  readonly owner_gid?: number | undefined;
  readonly allowed_uids?: readonly number[] | undefined;
  readonly mounts?: MountConfig | undefined;
}

export interface FsCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly read_config_text?: ((path: string) => string) | undefined;
  readonly create_invoker?: ((config: RpcClientConfig) => RpcInvoker) | undefined;
  readonly write_stdout?: ((text: string) => void) | undefined;
  readonly write_stderr?: ((text: string) => void) | undefined;
  readonly register_shutdown?: ((onSignal: () => Promise<void>) => () => void) | undefined;
  readonly platform?: string | undefined;
}

interface CliArgs {
  readonly config_path: string | undefined;
  readonly endpoint: string | undefined;
  readonly port: number | undefined;
  readonly mountpoint: string | undefined;
  readonly help: boolean;
}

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

function decodeCellMount(cell_type: string, value: JcsValue): CellMountConfig {
  const label = `config mounts.${cell_type}`;
  return decodeStruct(
    value,
    {
      mode: { kind: "enum", values: ["ro", "rw"] as const, label: `${label}.mode` },
      format: { kind: "enum", optional: true, values: ["json", "yaml"] as const, label: `${label}.format` },
      create: { kind: "string", optional: true, non_empty: true, label: `${label}.create` },
      update: { kind: "string", optional: true, non_empty: true, label: `${label}.update` },
      delete: { kind: "string", optional: true, non_empty: true, label: `${label}.delete` },
      partial: { kind: "boolean", optional: true, label: `${label}.partial` },
      recreate: { kind: "boolean", optional: true, label: `${label}.recreate` },
    },
    { label, fail: failDiag },
  );
}

function decodeMounts(value: unknown): MountConfig {
  if (!isJcsObject(value)) return failDiag("config mounts must be an object keyed by cell type");
  return fromEntries(
    Object.entries(value).map(([cell_type, cellConfig]): readonly [string, CellMountConfig] => [
      cell_type,
      decodeCellMount(cell_type, cellConfig),
    ]),
  );
}

const allowedUidsOf = (value: unknown): readonly number[] => {
  if (
    !isArrayOf<unknown>(value) ||
    value.length === 0 ||
    value.some((uid) => typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid > 4294967295)
  )
    return failDiag("config allowed_uids must be a non-empty array of integers 0..4294967295");
  return value.filter((uid): uid is number => typeof uid === "number");
};

function decodeConfig(value: JcsValue): FsCliConfig {
  if (!isJcsObject(value)) failDiag("config must be a JSON object");
  const spec = decodeStruct(
    value,
    {
      endpoint: { kind: "string", optional: true, non_empty: true, label: "config endpoint" },
      permit_env: { kind: "string", optional: true, non_empty: true, label: "config permit_env" },
      mount_token_env: { kind: "string", optional: true, non_empty: true, label: "config mount_token_env" },
      port: { kind: "int", optional: true, min: 0, max: 65535, label: "config port" },
      scope_key: { kind: "string", optional: true, non_empty: true, label: "config scope_key" },
      max_taint: {
        kind: "enum",
        optional: true,
        values: ["clean"] as const,
        label: "config max_taint (v1 is clean_only; untrusted rows are never exposed)",
      },
      poll_interval_ms: { kind: "int", optional: true, min: 10, max: 86400000, label: "config poll_interval_ms" },
      mountpoint: { kind: "string", optional: true, non_empty: true, label: "config mountpoint" },
      owner_uid: { kind: "int", optional: true, min: 0, max: 4294967295, label: "config owner_uid" },
      owner_gid: { kind: "int", optional: true, min: 0, max: 4294967295, label: "config owner_gid" },
      allowed_uids: { kind: "custom", optional: true, decode: allowedUidsOf },
      mounts: { kind: "custom", optional: true, decode: decodeMounts },
    },
    { label: "config", fail: failDiag },
  );
  return { ...spec, endpoint: spec.endpoint ?? "", scope_key: spec.scope_key ?? "" };
}

const parseCliPort = (raw: string, where: string): number => {
  try {
    return parsePort(raw, { allow_zero_port: true });
  } catch {
    return failDiag(`${where} must be an integer 0..65535`);
  }
};

const VALUE_FLAGS: Readonly<Record<string, "config_path" | "endpoint" | "port" | "mountpoint">> = {
  "--config": "config_path",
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
    if (key === undefined) failDiag(`unknown argument ${JSON.stringify(flag)}; run with --help`);
    const value = argv[index + 1];
    if (value === undefined || value.length === 0) failDiag(`${flag} requires a value`);
    values[key] = value;
    index += 1;
  }
  return {
    config_path: values["config_path"],
    endpoint: values["endpoint"],
    port: values["port"] === undefined ? undefined : parseCliPort(values["port"], "--port"),
    mountpoint: values["mountpoint"],
    help,
  };
}

function readFileConfig(config_path: string | undefined, read_config_text: (path: string) => string): FsCliConfig {
  if (config_path === undefined || config_path.length === 0) return { endpoint: "", scope_key: "" };
  let parsed: JcsValue;
  try {
    parsed = parseJcs(read_config_text(config_path));
  } catch (error) {
    failDiag(`cannot load config ${config_path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return decodeConfig(parsed);
}

function loadConfig(
  args: CliArgs,
  env: Readonly<Record<string, string | undefined>>,
  read_config_text: (path: string) => string,
): FsCliConfig {
  const file = readFileConfig(args.config_path ?? env["CAPCLI_FS_CONFIG"], read_config_text);
  const envPort = env["CAPCLI_FS_PORT"];
  const endpoint = args.endpoint ?? env["CAPCLI_FS_ENDPOINT"] ?? file.endpoint;
  if (endpoint.length === 0)
    failDiag(
      "rpc endpoint is required: set config endpoint, CAPCLI_FS_ENDPOINT, or --endpoint to the daemon public/capcli.sock or --rpc-addr address",
    );
  if (file.scope_key.length === 0)
    failDiag("config scope_key is required: the mount serves exactly one scope; set scope_key in the config file");
  return {
    ...file,
    endpoint,
    port: args.port ?? (envPort === undefined ? file.port : parseCliPort(envPort, "CAPCLI_FS_PORT")),
    mountpoint: args.mountpoint ?? env["CAPCLI_FS_MOUNTPOINT"] ?? file.mountpoint,
  };
}

const mountLines = (platform: string, port: number, mountpoint: string, rw: boolean, mount_path: string): string => {
  const options = `vers=3,proto=tcp,port=${port},mountport=${port},${rw ? "rw" : "ro"},actimeo=0,noac,nolock`;
  const listening = `capcli-ext-fs listening on 127.0.0.1:${port}`;
  if (platform === "linux") return [listening, `mount -t nfs -o ${options} 127.0.0.1:${mount_path} ${mountpoint}`, ""].join("\n");
  if (platform === "darwin") return [listening, `mount_nfs -o ${options} 127.0.0.1:${mount_path} ${mountpoint}`, ""].join("\n");
  return [listening, `no kernel NFS mount command for platform ${platform}; the NFSv3 listener serves loopback TCP clients`, ""].join("\n");
};

async function serve(config: FsCliConfig, env: Readonly<Record<string, string | undefined>>, deps: FsCliDeps): Promise<number> {
  const create_invoker = deps.create_invoker ?? createRpcInvoker;
  const invoker = create_invoker({ endpoint: config.endpoint, permit_env: config.permit_env, env });
  const index = new FsStateIndex(invoker, {
    scope_key: config.scope_key,
    poll_interval_ms: config.poll_interval_ms,
  });
  await index.bootstrap();
  const mount_token = env[config.mount_token_env ?? "CAPCLI_FS_MOUNT_TOKEN"];
  const server = new FsNfsServer(index, {
    port: config.port ?? 0,
    invoker,
    mounts: config.mounts,
    owner_uid: config.owner_uid,
    owner_gid: config.owner_gid,
    allowed_uids: config.allowed_uids,
    mount_token: mount_token !== undefined && mount_token.length > 0 ? mount_token : undefined,
  });
  index.start();
  let address: { readonly hostname: string; readonly port: number };
  try {
    address = server.start();
  } catch (error) {
    index.stop();
    throw error;
  }
  const write_stdout = deps.write_stdout ?? writeStdoutText;
  const rw = Object.values(config.mounts ?? {}).some((cell) => cell.mode === "rw");
  write_stdout(mountLines(deps.platform ?? currentPlatform(), address.port, config.mountpoint ?? "<mountpoint>", rw, server.mount_path));
  const register_shutdown = deps.register_shutdown ?? registerShutdownHook;
  await new Promise<void>((resolve) => {
    const unregister = register_shutdown(async () => {
      unregister();
      resolve();
    });
  });
  server.stop();
  index.stop();
  return 0;
}

export async function runFsCli(argv: readonly string[], deps: FsCliDeps = {}): Promise<number> {
  const write_stdout = deps.write_stdout ?? writeStdoutText;
  const write_stderr = deps.write_stderr ?? writeStderrText;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      write_stdout(usage());
      return 0;
    }
    const env = deps.env ?? readEnvMap();
    const config = loadConfig(args, env, deps.read_config_text ?? readTextFile);
    return await serve(config, env, deps);
  } catch (error) {
    const transport = asFsDiagError(error);
    write_stderr(`capcli-ext-fs: ${transport.code} ${transport.message}\n`);
    return transport.exit_code;
  }
}

if (import.meta.main) void runFsCli(readProcessArgv()).then((code) => exitProcess(code));
