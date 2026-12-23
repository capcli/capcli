import { DiagCode, createCapcliError, findCliFlagSpec, parseBindAddr, validateCliFlagValue } from "@capcli/protocol";

const RPC_ADDR_HINT =
  "expected host:port[/path], http://host:port[/path], https://host:port[/path], unix://<socket-path>, or <dir>/<name>.sock; port 1..65535; no query, fragment, or credentials";

const bindAddrHint = (flag: "--webhook-addr" | "--mcp-addr"): string =>
  `expected host:port with port 0..65535 (0 = ephemeral) for ${flag}; no scheme, path, query, fragment, or credentials`;

function parseHostPort(
  flag: string,
  raw: string,
  allowZeroPort: boolean,
  hint: string,
): { readonly hostname: string; readonly port: number; readonly path: string } {
  try {
    return parseBindAddr(raw, { allowZeroPort });
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`,
      culprit: "caller",
    });
  }
}

const formatHost = (hostname: string): string => (hostname.includes(":") ? `[${hostname}]` : hostname);

const hasQueryOrFragment = (raw: string): boolean => raw.includes("?") || raw.includes("#");

const isBareSocketPath = (raw: string): boolean =>
  raw.length <= 107 && !/[\s\0?#]/.test(raw) && !raw.startsWith("//") && !raw.includes("://") && /^.+\/[^/]+\.sock$/.test(raw);

const isUnixSocketPath = (path: string): boolean =>
  path.length > 0 &&
  path.length <= 107 &&
  !/[\s\0?#]/.test(path) &&
  !path.startsWith("//") &&
  (path.startsWith("/") || isBareSocketPath(path));

const invalidRpcAddr = (raw: string): Error =>
  createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`,
    culprit: "caller",
  });

function unsupportedSshAddrError(raw: string): Error {
  return createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unsupported ssh:// rpc endpoint ${JSON.stringify(raw)}; ssh transport is not supported; use unix://<socket-path>, <dir>/<name>.sock, host:port[/path], http://host:port[/path], or https://host:port[/path]`,
    culprit: "caller",
  });
}

function normalizeHttpsRpcAddr(raw: string, verb: "init" | "up"): string {
  if (verb === "up")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      culprit: "caller",
    });
  const parsed = parseHostPort("--rpc-addr", raw.replace("https://", "http://"), false, RPC_ADDR_HINT);
  return `https://${formatHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
}

const isHostPortAddr = (raw: string): boolean =>
  raw.startsWith("http://") ||
  /^[^/:\s?#]+:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^\[[^\]]+\]:\d+(\/[^\s?#]*)?$/.test(raw);

export function normalizeRpcAddr(raw: string, verb: "init" | "up"): string {
  if (raw.startsWith("ssh://")) throw unsupportedSshAddrError(raw);
  if (hasQueryOrFragment(raw) || /[\s\0]/.test(raw)) throw invalidRpcAddr(raw);
  if (raw.startsWith("unix://")) {
    const path = raw.slice("unix://".length);
    if (!isUnixSocketPath(path)) throw invalidRpcAddr(raw);
    return raw;
  }
  if (raw.startsWith("https://")) return normalizeHttpsRpcAddr(raw, verb);
  if (isHostPortAddr(raw)) {
    const parsed = parseHostPort("--rpc-addr", raw, false, RPC_ADDR_HINT);
    return `http://${formatHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
  }
  if (isBareSocketPath(raw)) return raw;
  throw invalidRpcAddr(raw);
}

export function normalizeBindAddr(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
  const hint = bindAddrHint(flag);
  const invalid = (): Error =>
    createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`,
      culprit: "caller",
    });
  if (!/^([^/:\s?#]+:\d+|:\d+|\[[^\]]+\]:\d+)$/.test(raw)) throw invalid();
  const parsed = parseHostPort(flag, raw, true, hint);
  if (parsed.path !== "/") throw invalid();
  return `${formatHost(parsed.hostname)}:${parsed.port}`;
}

export function assertMirrorUri(raw: string): string {
  const spec = findCliFlagSpec("init", "--mirror");
  if (spec === undefined || raw.length === 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid --mirror ${JSON.stringify(raw)}; expected s3://<bucket>[/<prefix>] or none`,
      culprit: "caller",
    });
  const validated = validateCliFlagValue(spec, raw);
  return typeof validated === "string" ? validated : raw;
}
