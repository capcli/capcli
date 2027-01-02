import { DiagCode, type TlsConfig, type TlsLabels, type TlsOptions, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import { readFileBytes } from "./fs.adapter.js";

interface TlsMaterialOptions {
  readonly label?: string | undefined;
  readonly noFollow?: boolean | undefined;
  readonly errorDetail?: boolean | undefined;
  readonly rejectEmpty?: boolean | undefined;
}

const MAX_TLS_MATERIAL_BYTES = 64 * 1024 * 1024;

export function loadTlsMaterial(value: string, opts?: TlsMaterialOptions): string {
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

interface MaterializeTlsOptions {
  readonly labels?: TlsLabels | undefined;
  readonly noFollow?: boolean | undefined;
  readonly request_cert_when_ca?: boolean | undefined;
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
      ? { ca: material(tls.ca, opts?.labels?.ca), ...(opts?.request_cert_when_ca === true ? { request_cert: true } : {}) }
      : {}),
    ...(tls.reject_unauthorized !== undefined ? { reject_unauthorized: tls.reject_unauthorized } : {}),
    ...(tls.request_cert !== undefined && opts?.request_cert_when_ca !== true ? { request_cert: tls.request_cert } : {}),
  };
}

interface TlsEnvNames {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

interface LoadTlsEnvOptions {
  readonly pairMessage: string;
  readonly allowCaOnly: boolean;
  readonly materialize?: boolean | undefined;
  readonly errorDetail?: boolean | undefined;
  readonly noFollow?: boolean | undefined;
}

export function loadTlsEnv(
  env: Readonly<Record<string, string | undefined>>,
  names: TlsEnvNames,
  opts: LoadTlsEnvOptions,
): TlsConfig | undefined {
  const cert = env[names.cert];
  const key = env[names.key];
  const ca = env[names.ca];
  const hasCert = cert !== undefined && cert.length > 0;
  const hasKey = key !== undefined && key.length > 0;
  if (hasCert !== hasKey) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: opts.pairMessage, culprit: "caller" });
  const hasCa = ca !== undefined && ca.length > 0;
  if (!hasCert && !(opts.allowCaOnly && hasCa)) return undefined;
  const value = (raw: string, name: string): string =>
    opts.materialize === true
      ? loadTlsMaterial(raw, {
          label: name,
          ...(opts.errorDetail === true ? { errorDetail: true } : {}),
          ...(opts.noFollow === true ? { noFollow: true } : {}),
        })
      : raw;
  return {
    ...(hasCert && cert !== undefined ? { cert: value(cert, names.cert) } : {}),
    ...(hasKey && key !== undefined ? { key: value(key, names.key) } : {}),
    ...(hasCa && ca !== undefined ? { ca: value(ca, names.ca) } : {}),
  };
}
