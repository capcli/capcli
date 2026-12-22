import { canonicalizeJcs, createCapcliError } from "@capcli/protocol";
import { resolveClientPayloadInput } from "@capcli/surface";
import type { ExtractedShellArgs } from "./cli.types.js";
import { readStdinTextAdapter } from "./stdio.adapter.js";

export function resolveInlineJsonArg(shell: ExtractedShellArgs, workspaceDir: string): ExtractedShellArgs {
  const keyByVerb: Readonly<Record<string, string>> = { query: "params", emit: "payload" };
  const key = keyByVerb[shell.verb];
  if (key === undefined) return shell;
  const raw = shell.wireArgs[key];
  if (typeof raw !== "string" || (raw !== "-" && !(key === "params" && raw.startsWith("@")))) return shell;
  const resolved = raw === "-" ? readStdinTextAdapter() : canonicalizeJcs(resolveClientPayloadInput(raw, workspaceDir));
  if (resolved === null) throw createCapcliError("E_NEEDS_INPUT", `pipe JSON via stdin for ${shell.verb} ${key} -`, "caller");
  return {
    ...shell,
    wireArgs: { ...shell.wireArgs, [key]: resolved },
    passthroughArgv: shell.passthroughArgv.map((token) => (token.startsWith(`--${key}=`) ? `--${key}=${resolved}` : token)),
  };
}
