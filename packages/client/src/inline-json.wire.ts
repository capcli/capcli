import { DiagCode, canonicalizeJcs, createCapcliError, parseJcs, parsedCommandOfWireCore } from "@capcli/protocol";
import { readFdText, resolveClientPayloadInput, stdinIsTty } from "@capcli/runtime";
import type { ShellInvocation } from "./cli-parse.core.js";
import { readStdinText } from "./stdio.wire.js";

function withSecretFromStdin(shell: ShellInvocation): ShellInvocation {
  const isSecretSet = shell.positional[0] === "secret-set" || (shell.positional[0] === "secret" && shell.positional[1] === "set");
  if (shell.verb !== "permit" || !isSecretSet || shell.wireArgs["secret_value"] !== undefined) return shell;
  if (stdinIsTty()) return shell;
  const secret = readFdText(0).trimEnd();
  if (secret.length === 0) return shell;
  const wireArgs = { ...shell.wireArgs, secret_value: secret };
  return { ...shell, wireArgs, command: parsedCommandOfWireCore(shell.verb, shell.positional, wireArgs) };
}

function assertInlineJsonValid(shell: ShellInvocation, key: string, raw: unknown): void {
  if (typeof raw !== "string" || !(raw.startsWith("{") || raw.startsWith("["))) return;
  try {
    parseJcs(raw);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid ${key} JSON for ${shell.verb}: not valid JSON`,
      culprit: "caller",
    });
  }
}

export function resolveInlineJsonArg(input: ShellInvocation, workspaceDir: string): ShellInvocation {
  const shell = withSecretFromStdin(input);
  if (shell.verb === "permit") return shell;
  const keyByVerb: Readonly<Record<string, string>> = { query: "params", emit: "payload" };
  const key = keyByVerb[shell.verb];
  if (key === undefined) return shell;
  const raw = shell.wireArgs[key];
  assertInlineJsonValid(shell, key, raw);
  if (typeof raw !== "string" || (raw !== "-" && !(key === "params" && raw.startsWith("@")))) return shell;
  const resolved = raw === "-" ? readStdinText() : canonicalizeJcs(resolveClientPayloadInput(raw, workspaceDir));
  if (resolved === null)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `pipe JSON via stdin for ${shell.verb} ${key} -`, culprit: "caller" });
  const wireArgs = { ...shell.wireArgs, [key]: resolved };
  return {
    ...shell,
    wireArgs,
    command: parsedCommandOfWireCore(shell.verb, shell.positional, wireArgs),
    passthroughArgv: shell.passthroughArgv.map((token) => (token.startsWith(`--${key}=`) ? `--${key}=${resolved}` : token)),
  };
}
