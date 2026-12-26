import { DiagCode, createCapcliError, normalizeRpcAddrCore, parseBindAddr } from "@capcli/protocol";

const bindAddrHint = (flag: "--webhook-addr" | "--mcp-addr"): string =>
  `expected host:port with port 0..65535 (0 = ephemeral) for ${flag}; no scheme, path, query, fragment, or credentials`;

const parseBindAddrOrThrow = (
  flag: string,
  raw: string,
  allowZeroPort: boolean,
  hint: string,
): { readonly hostname: string; readonly port: number; readonly path: string } => {
  try {
    return parseBindAddr(raw, { allowZeroPort });
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`,
      culprit: "caller",
    });
  }
};

const formatHost = (hostname: string): string => (hostname.includes(":") ? `[${hostname}]` : hostname);

/** Rpc addr grammar is protocol-owned; the verb only gates https bind without TLS material. */
export function normalizeRpcAddr(raw: string, verb: "init" | "up"): string {
  if (verb === "up" && raw.startsWith("https://"))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      culprit: "caller",
    });
  return normalizeRpcAddrCore(raw, { allowHttps: verb === "init" });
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
  const parsed = parseBindAddrOrThrow(flag, raw, true, hint);
  if (parsed.path !== "/") throw invalid();
  return `${formatHost(parsed.hostname)}:${parsed.port}`;
}
