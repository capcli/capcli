import { type CapcliVerb, createCapcliError } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";

export const usageError = (message: string, usage: string): Error =>
  createCapcliError("E_NEEDS_INPUT", `${message}; usage: ${usage}`, "caller", undefined, undefined, usage);
export const contractError = (message: string, usage?: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", message, "caller", undefined, undefined, usage);

export function assertNoExtraPositional(verb: CapcliVerb, positional: readonly string[], max: number, usage: string): void {
  if (positional.length > max)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[max])} for ${verb}; usage: ${usage}`, usage);
}

export const has = (wire: JsonObject, key: string): boolean => wire[key] !== undefined && wire[key] !== false;
export const flagName = (key: string): string => `--${key.replaceAll("_", "-")}`;

export function rejectFlagsForContext(context: string, wire: JsonObject, keys: readonly string[], usage: string): void {
  for (const key of keys) {
    if (has(wire, key)) throw contractError(`flag ${flagName(key)} is invalid for ${context}; usage: ${usage}`, usage);
  }
}

export function requireArg(context: string, arg: string | undefined, label: string, usage: string): void {
  if (arg === undefined || arg.length === 0) throw usageError(`missing ${label} for ${context}`, usage);
}
