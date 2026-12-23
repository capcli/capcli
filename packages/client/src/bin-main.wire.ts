import { CAPCLI_VERSION, type CapcliVerb, DiagCode, scanBinMetaCore, wantsJsonFormat } from "@capcli/protocol";
import { buildRemoteCliHelpText } from "./bin-meta.core.js";
import { loadResolveWorkspaceDir, loadRunRemoteMain } from "./remote-loader.adapter.js";

export interface BinSpec {
  readonly packageName: string;
  readonly helpText: (verb: CapcliVerb | undefined) => string;
  readonly run: (argv: readonly string[]) => Promise<number>;
}

const writeBinStdout = (text: string): void => {
  process.stdout.write(text);
};
const writeBinStderr = (text: string): void => {
  process.stderr.write(text);
};
export const binEnv = (): Readonly<Record<string, string | undefined>> => process.env;
export const binIsTty = (): boolean => Boolean(process.stdout.isTTY);
const binBunBeBun = (): boolean => process.env["BUN_BE_BUN"] === "1";
const exitBin = (code: number): void => {
  process.exit(code);
};

const missingDepSpec = (error: Error | null): string | null => {
  const match = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(error?.message ?? "");
  return match?.[1] ?? null;
};

export async function runBinMain(argv: readonly string[], spec: BinSpec): Promise<number> {
  const meta = scanBinMetaCore(argv);
  if (meta.kind === "version") {
    writeBinStdout(meta.format === "json" ? `${JSON.stringify({ version: CAPCLI_VERSION })}\n` : `capcli ${CAPCLI_VERSION}\n`);
    return 0;
  }
  if (meta.kind === "help") {
    const text = spec.helpText(meta.verb);
    writeBinStdout(meta.format === "json" ? `${JSON.stringify({ verb: meta.verb ?? null, help: text })}\n` : `${text.trimEnd()}\n`);
    return 0;
  }
  try {
    return await spec.run(argv);
  } catch (error) {
    const missing = missingDepSpec(error instanceof Error ? error : null);
    if (missing === null) throw error;
    const message = `missing dependency ${missing}; reinstall ${spec.packageName} with its dependencies`;
    if (wantsJsonFormat(argv)) writeBinStdout(`${JSON.stringify({ code: DiagCode.E_IO_UPSTREAM, message })}\n`);
    else writeBinStderr(`! err=E_IO_UPSTREAM msg=${JSON.stringify(message)}\n`);
    return 1;
  }
}

export function startBinAdapter(isMain: boolean, argv: readonly string[], spec: BinSpec): void {
  if (!isMain || binBunBeBun()) return;
  void runBinMain(argv, spec).then((code) => exitBin(code));
}

export function startRemoteBinAdapter(isMain: boolean, argv: readonly string[]): void {
  startBinAdapter(isMain, argv, {
    packageName: "@capcli/client",
    helpText: buildRemoteCliHelpText,
    run: async (argv) => {
      const runRemoteMain = loadRunRemoteMain();
      const resolveWorkspaceDir = loadResolveWorkspaceDir();
      return runRemoteMain(argv, { workspaceDir: resolveWorkspaceDir(), isTty: binIsTty(), env: binEnv() });
    },
  });
}
