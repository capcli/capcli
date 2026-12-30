import { utf8Bytes } from "@capcli/protocol";
import { readOptionalTextFile, writeAtomicBytes } from "@capcli/runtime";
import { busTokenPath } from "./bus.core.js";

export function readBusToken(stateDir: string): string | undefined {
  const raw = readOptionalTextFile(busTokenPath(stateDir))?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function writeBusToken(stateDir: string, token: string): void {
  writeAtomicBytes(busTokenPath(stateDir), utf8Bytes(`${token}\n`), { mode: 0o600, dirMode: 0o700 });
}
