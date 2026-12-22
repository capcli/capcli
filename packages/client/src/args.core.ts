import { type CapcliVerb, validateVerbArgs } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";

export function validateShellArgs(verb: CapcliVerb, positional: readonly string[], wire: JsonObject): void {
  validateVerbArgs(verb, positional, wire);
}
