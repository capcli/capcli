import { canonicalizeJcs, createCapcliError, parseJcs } from "@capcli/protocol";
import { resolveClientPayloadInput } from "./archive.wire.js";
import type { ExtractedShellArgs } from "./shell.types.js";
import { readStdinText } from "./stdio.adapter.js";

export function resolveInlineJsonArg(shell: ExtractedShellArgs, workspaceDir: string): ExtractedShellArgs {
  const keyByVerb: Readonly<Record<string, string>> = { query: "params", emit: "payload" };
  const key = keyByVerb[shell.verb];
  if (key === undefined) return shell;
  const raw = shell.wireArgs[key];
  if (typeof raw === "string" && (raw.startsWith("{") || raw.startsWith("["))) {
    try {
      parseJcs(raw);
    } catch {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${key} JSON for ${shell.verb}: not valid JSON`, "caller");
    }
  }
  if (typeof raw !== "string" || (raw !== "-" && !(key === "params" && raw.startsWith("@")))) return shell;
  const resolved = raw === "-" ? readStdinText() : canonicalizeJcs(resolveClientPayloadInput(raw, workspaceDir));
  if (resolved === null) throw createCapcliError("E_NEEDS_INPUT", `pipe JSON via stdin for ${shell.verb} ${key} -`, "caller");
  return {
    ...shell,
    wireArgs: { ...shell.wireArgs, [key]: resolved },
    passthroughArgv: shell.passthroughArgv.map((token) => (token.startsWith(`--${key}=`) ? `--${key}=${resolved}` : token)),
  };
}
