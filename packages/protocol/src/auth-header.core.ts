import { createCapcliError } from "./errors.core.js";

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char filter
const CTRL_RE = /[\x00-\x1f\x7f]/;
const AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9!#$&^_.+-]*)(?:\s+(.*))?$/;

export function stripBearerPrefix(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (CTRL_RE.test(header)) throw createCapcliError("E_PERMIT_INVALID", "invalid authorization header");
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  const match = AUTH_SCHEME_RE.exec(trimmed);
  if (match === null) return trimmed;
  const scheme = match[1] ?? "";
  const rest = match[2];
  if (scheme.toLowerCase() === "bearer") {
    if (rest === undefined || rest.length === 0 || /\s/.test(rest))
      throw createCapcliError("E_PERMIT_INVALID", "invalid bearer authorization header");
    return rest;
  }
  if (rest !== undefined) throw createCapcliError("E_PERMIT_INVALID", `unsupported authorization scheme ${JSON.stringify(scheme)}`);
  return trimmed;
}
