import { CAPCLI_VERSION, DiagCode, renderHelpTextCore } from "@capcli/protocol";
import { exitProcess, readEnvMap, readEnvVar, resolveWorkspaceDir, stdoutIsTty, writeStderrText, writeStdoutText } from "@capcli/runtime";
import { scanBinMeta, wantsJsonFormat } from "./cli-parse.core.js";
import { HELP_ENV_LINES } from "./control-emit.wire.js";
import { runRemoteMain } from "./remote-main.wire.js";

export interface BinSpec {
  readonly packageName: string;
  readonly remote?: boolean | undefined;
  readonly run: (argv: readonly string[]) => Promise<number>;
}

export async function runBinMain(argv: readonly string[], spec: BinSpec): Promise<number> {
  const meta = scanBinMeta(argv);
  if (meta.kind === "version") {
    writeStdoutText(meta.format === "json" ? `${JSON.stringify({ version: CAPCLI_VERSION })}\n` : `capcli ${CAPCLI_VERSION}\n`);
    return 0;
  }
  if (meta.kind === "help") {
    const text = renderHelpTextCore({ verb: meta.verb, remote: spec.remote === true, envLines: HELP_ENV_LINES });
    writeStdoutText(meta.format === "json" ? `${JSON.stringify({ verb: meta.verb ?? null, help: text })}\n` : `${text.trimEnd()}\n`);
    return 0;
  }
  try {
    return await spec.run(argv);
  } catch (error) {
    const missing = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(error instanceof Error ? error.message : "")?.[1];
    if (missing === undefined) throw error;
    const message = `missing dependency ${missing}; reinstall ${spec.packageName} with its dependencies`;
    if (wantsJsonFormat(argv)) writeStdoutText(`${JSON.stringify({ code: DiagCode.E_IO_UPSTREAM, message })}\n`);
    else writeStderrText(`! err=E_IO_UPSTREAM msg=${JSON.stringify(message)}\n`);
    return 1;
  }
}

export function startBin(isMain: boolean, argv: readonly string[], spec: BinSpec): void {
  if (!isMain || readEnvVar("BUN_BE_BUN") === "1") return;
  void runBinMain(argv, spec).then((code) => exitProcess(code));
}

export function startRemoteBin(isMain: boolean, argv: readonly string[]): void {
  startBin(isMain, argv, {
    packageName: "@capcli/client",
    remote: true,
    run: (runArgv) => runRemoteMain(runArgv, { workspaceDir: resolveWorkspaceDir(), isTty: stdoutIsTty(), env: readEnvMap() }),
  });
}
