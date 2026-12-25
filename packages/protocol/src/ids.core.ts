import { createCapcliError } from "./diagnostics.core.js";
import type { EndpointRef, VaultRef } from "./resource.types.js";
import type { Culprit } from "./wire.types.js";

export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;
export const CRLF_RE: RegExp = /[\r\n\0]/;
export const TOPIC_RE: RegExp = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

const SAFE_SEGMENT_RE: RegExp = /^[A-Za-z0-9._-]+$/;

export function assertSafeId(value: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(value) || value === "." || value === "..") {
    throw createCapcliError({ code: "E_IO_UPSTREAM", remedy: `Unsafe ${label} path component "${value}"`, culprit: "caller" });
  }
  return value;
}

export function isPartitionKeyCore(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(value);
}

export function assertEntityId(value: string, label: string): string {
  if (!ENTITY_ID_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid ${label} ${JSON.stringify(value)}` });
  return value;
}

export function assertFieldPath(value: string, label: string): string {
  if (!FIELD_PATH_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid ${label} ${JSON.stringify(value)}` });
  return value;
}

export function assertSha256Hex(digest: string, culprit: Culprit = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid sha256 hex digest", culprit });
  return digest;
}

export function assertBundleSha64(digest: string, culprit: Culprit = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) {
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "bundle sha256 must be the full 64-char lowercase hex digest",
      culprit,
    });
  }
  return digest;
}

export function assertSnapshotId(value: string): string {
  if (!SNAPSHOT_ID_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsafe snapshot id ${value}`, culprit: "engine" });
  return value;
}

export const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;

export function assertVaultRef(value: string): VaultRef {
  if (!isVaultRef(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid vault_ref ${JSON.stringify(value)}`, culprit: "caller" });
  return value;
}

export const isEndpointRef = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;

export function hasCtrlChar(value: string, allowedChars = ""): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x202a && code <= 0x202e) return true;
    if (code >= 0x2066 && code <= 0x2069) return true;
    if (code === 0x7f) return true;
    if (code <= 0x1f && !allowedChars.includes(value.charAt(i))) return true;
  }
  return false;
}
