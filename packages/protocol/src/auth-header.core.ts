import { createCapcliError } from "./diagnostics.types.js";
import { hasCtrlChar } from "./primitives.core.js";

const AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/;

export function stripBearerPrefix(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (hasCtrlChar(header)) throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: "invalid authorization header" });
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  const match = AUTH_SCHEME_RE.exec(trimmed);
  if (match === null) return trimmed;
  const scheme = match[1] ?? "";
  const rest = match[2];
  if (scheme.toLowerCase() === "bearer") {
    if (rest === undefined || rest.length === 0 || /\s/.test(rest))
      throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: "invalid bearer <redacted> header" });
    return rest;
  }
  if (rest !== undefined)
    throw createCapcliError({ code: "E_PERMIT_INVALID", remedy: `unsupported authorization scheme ${JSON.stringify(scheme)}` });
  return trimmed;
}

export function strictBearerToken(headers: Readonly<Record<string, string>>): string | null {
  const header = headers["authorization"];
  if (header === undefined) return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1] ?? null;
}

export type BearerAuthResult =
  | { readonly kind: "ok"; readonly token: string | null }
  | { readonly kind: "malformed" }
  | { readonly kind: "required" }
  | { readonly kind: "mismatch" };
