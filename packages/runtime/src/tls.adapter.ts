import { DiagCode, type TlsLabels, type TlsOptions, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import type { ReadFileBytesFn } from "./runtime.types.js";

export interface TlsMaterialOptions {
  readonly label?: string | undefined;
  readonly noFollow?: boolean | undefined;
  readonly errorDetail?: boolean | undefined;
  readonly rejectEmpty?: boolean | undefined;
}

const MAX_TLS_MATERIAL_BYTES = 64 * 1024 * 1024;

export function loadTlsMaterialWithDeps(readFileBytes: ReadFileBytesFn, value: string, opts?: TlsMaterialOptions): string {
  if (value.includes("-----BEGIN")) return value;
  if (opts?.label === undefined) return decodeUtf8(readFileBytes(value, { noFollow: false, maxBytes: MAX_TLS_MATERIAL_BYTES }));
  let read: string;
  try {
    read = decodeUtf8(readFileBytes(value, { noFollow: opts.noFollow === true, maxBytes: MAX_TLS_MATERIAL_BYTES }));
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

export function materializeTlsOptionsWithDeps(readFileBytes: ReadFileBytesFn, tls: TlsOptions, opts?: MaterializeTlsOptions): TlsOptions {
  const material = (value: string, label: string | undefined): string =>
    loadTlsMaterialWithDeps(readFileBytes, value, {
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
