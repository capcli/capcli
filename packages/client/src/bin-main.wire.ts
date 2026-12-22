import { CAPCLI_VERSION } from "@capcli/protocol";
import { binArgv, binBunBeBun, binEnv, binIsTty, exitBin, writeBinStderr, writeBinStdout } from "./bin-io.adapter.js";
import { buildRemoteCliHelpText, scanBinMetaCore } from "./bin-meta.core.js";

const missingDepSpec = (error: Error | null): string | null => {
  const match = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(error?.message ?? "");
  return match?.[1] ?? null;
};

async function runRemoteBinAdapter(argv: readonly string[]): Promise<number> {
  const meta = scanBinMetaCore(argv);
  if (meta.kind === "version") {
    writeBinStdout(meta.format === "json" ? `${JSON.stringify({ version: CAPCLI_VERSION })}\n` : `capcli ${CAPCLI_VERSION}\n`);
    return 0;
  }
  if (meta.kind === "help") {
    const text = buildRemoteCliHelpText(meta.verb);
    writeBinStdout(meta.format === "json" ? `${JSON.stringify({ verb: meta.verb ?? null, help: text })}\n` : `${text.trimEnd()}\n`);
    return 0;
  }
  try {
    const [{ runRemoteMain }, { resolveWorkspaceDir }] = await Promise.all([import("./remote-main.wire.js"), import("./stdio.adapter.js")]);
    return await runRemoteMain(argv, { workspaceDir: resolveWorkspaceDir(), isTty: binIsTty(), env: binEnv() });
  } catch (error) {
    const spec = missingDepSpec(error instanceof Error ? error : null);
    if (spec === null) throw error;
    const message = `missing dependency ${spec}; reinstall @capcli/client with its dependencies`;
    if (argv.includes("json") || argv.includes("--format=json")) writeBinStdout(`${JSON.stringify({ code: "E_IO_UPSTREAM", message })}\n`);
    else writeBinStderr(`! err=E_IO_UPSTREAM msg=${JSON.stringify(message)}\n`);
    return 1;
  }
}

export function startRemoteBinAdapter(isMain: boolean): void {
  if (!isMain || binBunBeBun()) return;
  void runRemoteBinAdapter(binArgv()).then((code) => exitBin(code));
}
