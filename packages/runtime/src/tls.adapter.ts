import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { DiagCode, type TlsLabels, type TlsOptions, createCapcliError, decodeUtf8 } from "@capcli/protocol";

export interface TlsMaterialOptions {
  readonly label?: string | undefined;
  readonly noFollow?: boolean | undefined;
  readonly errorDetail?: boolean | undefined;
  readonly rejectEmpty?: boolean | undefined;
}

const MAX_TLS_MATERIAL_BYTES = 64 * 1024 * 1024;

function readTlsFileCapped(path: string, noFollow: boolean): string {
  // Explicit lstat check: O_NOFOLLOW is a no-op on Windows.
  if (noFollow && lstatSync(path).isSymbolicLink())
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `symlink forbidden: ${path}`, culprit: "caller" });
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0);
  const fd = openSync(path, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `not a regular file: ${path}`, culprit: "caller" });
    if (st.size > MAX_TLS_MATERIAL_BYTES)
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `file ${path} exceeds ${MAX_TLS_MATERIAL_BYTES} bytes`,
        culprit: "engine",
        measured: st.size,
        ceiling: MAX_TLS_MATERIAL_BYTES,
      });
    const buf = new Uint8Array(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return decodeUtf8(read === st.size ? buf : buf.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

export function loadTlsMaterial(value: string, opts?: TlsMaterialOptions): string {
  if (value.includes("-----BEGIN")) return value;
  if (opts?.label === undefined) return readFileSync(value, "utf8");
  let read: string;
  try {
    read = readTlsFileCapped(value, opts.noFollow === true);
  } catch (err) {
    const detail = opts.errorDetail === true ? `: ${err instanceof Error ? err.message : String(err)}` : "";
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `${opts.label} file ${value} is unreadable${detail}`,
      culprit: "caller",
    });
  }
  if (opts.rejectEmpty === true && read.length === 0)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `${opts.label} file ${value} is unreadable`, culprit: "caller" });
  return read;
}

export interface MaterializeTlsOptions {
  readonly labels?: TlsLabels | undefined;
  readonly noFollow?: boolean | undefined;
  readonly requestCertWhenCa?: boolean | undefined;
}

export function materializeTlsOptions(tls: TlsOptions, opts?: MaterializeTlsOptions): TlsOptions {
  const material = (value: string, label: string | undefined): string =>
    loadTlsMaterial(value, {
      ...(label !== undefined ? { label, rejectEmpty: true } : {}),
      ...(opts?.noFollow === true ? { noFollow: true } : {}),
    });
  return {
    cert: material(tls.cert, opts?.labels?.cert),
    key: material(tls.key, opts?.labels?.key),
    ...(tls.ca !== undefined
      ? { ca: material(tls.ca, opts?.labels?.ca), ...(opts?.requestCertWhenCa === true ? { requestCert: true } : {}) }
      : {}),
  };
}

export interface TlsEnvValues {
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly ca?: string | undefined;
}

export function readTlsEnvValues(
  env: Readonly<Record<string, string | undefined>>,
  names: { readonly cert: string; readonly key: string; readonly ca: string },
  opts: { readonly pairMessage: string; readonly allowCaOnly: boolean },
): TlsEnvValues | undefined {
  const cert = env[names.cert];
  const key = env[names.key];
  const ca = env[names.ca];
  const hasCert = cert !== undefined && cert.length > 0;
  const hasKey = key !== undefined && key.length > 0;
  if (hasCert !== hasKey) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: opts.pairMessage, culprit: "caller" });
  const hasCa = ca !== undefined && ca.length > 0;
  if (!hasCert && !(opts.allowCaOnly && hasCa)) return undefined;
  return {
    ...(hasCert ? { cert } : {}),
    ...(hasKey ? { key } : {}),
    ...(hasCa ? { ca } : {}),
  };
}
