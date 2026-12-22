import { CAPCLI_VERSION, CLI_COMMAND_SPECS, type CapcliVerb } from "@capcli/protocol";
import { binIoAdapter } from "./bin-io.adapter.js";

type BinMeta =
  | { readonly kind: "help"; readonly verb: CapcliVerb | undefined; readonly format: string | undefined }
  | { readonly kind: "version"; readonly format: string | undefined }
  | { readonly kind: "run" };

const scanBinMeta = (argv: readonly string[]): BinMeta => {
  const joined = argv.join(" ");
  if (joined.length === 0) return { kind: "help", verb: undefined, format: undefined };
  const version = /^(?:--format[= ](compact|json|human) )?(?:--version|-V)(?: --format[= ](compact|json|human))?$/.exec(joined);
  if (version !== null) return { kind: "version", format: version[1] ?? version[2] };
  const globalHelp = /^(?:--format[= ](compact|json|human) )?(?:--help|-h|help)(?: --format[= ](compact|json|human))?$/.exec(joined);
  if (globalHelp !== null) return { kind: "help", verb: undefined, format: globalHelp[1] ?? globalHelp[2] };
  const verbHelp =
    /^(?:--format[= ](compact|json|human) )?help ([a-z]+)(?: --format[= ](compact|json|human))?$/.exec(joined) ??
    /^(?:--format[= ](compact|json|human) )?([a-z]+) (?:--help|-h)(?: --format[= ](compact|json|human))?$/.exec(joined);
  const verb = CLI_COMMAND_SPECS.find((spec) => spec.verb === verbHelp?.[2])?.verb;
  return verb === undefined ? { kind: "run" } : { kind: "help", verb, format: verbHelp?.[1] ?? verbHelp?.[3] };
};

const missingDepSpec = (error: Error | null): string | null => {
  const match = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(error?.message ?? "");
  return match?.[1] ?? null;
};

const wantsJson = (argv: readonly string[]): boolean => argv.includes("json") || argv.includes("--format=json");

const emitMissingDep = (argv: readonly string[], spec: string): number => {
  const message = `missing dependency ${spec}; reinstall @capcli/cli with its dependencies`;
  if (wantsJson(argv)) binIoAdapter.writeOut(`${JSON.stringify({ code: "E_IO_UPSTREAM", message })}\n`);
  else binIoAdapter.writeErr(`! err=E_IO_UPSTREAM msg=${JSON.stringify(message)}\n`);
  return 1;
};

const emitVersion = (format: string | undefined): number => {
  binIoAdapter.writeOut(format === "json" ? `${JSON.stringify({ version: CAPCLI_VERSION })}\n` : `capcli ${CAPCLI_VERSION}\n`);
  return 0;
};

async function emitHelp(meta: { readonly verb: CapcliVerb | undefined; readonly format: string | undefined }): Promise<number> {
  const { buildCliHelpText } = await import("@capcli/client");
  const text = buildCliHelpText(meta.verb);
  binIoAdapter.writeOut(meta.format === "json" ? `${JSON.stringify({ verb: meta.verb ?? null, help: text })}\n` : `${text.trimEnd()}\n`);
  return 0;
}

async function runFullCli(argv: readonly string[]): Promise<number> {
  const [{ runCliMain }, client, { resolveWorkspaceDirAdapter }] = await Promise.all([
    import("./channel.wire.js"),
    import("@capcli/client"),
    import("./stdio.adapter.js"),
  ]);
  const workspaceDir = resolveWorkspaceDirAdapter();
  const stateDir = client.resolveStateDir(binIoAdapter.envValue("CAPCLI_STATE_DIR"), workspaceDir);
  return runCliMain(argv, {
    workspaceDir,
    stateDir,
    storePath: `${stateDir}/private/capcli.db`,
    isTty: binIoAdapter.isTty(),
    hostUid: client.readHostUid(),
  });
}

async function runCapcliBinAdapter(argv: readonly string[]): Promise<number> {
  const meta = scanBinMeta(argv);
  if (meta.kind === "version") return emitVersion(meta.format);
  try {
    return meta.kind === "help" ? await emitHelp(meta) : await runFullCli(argv);
  } catch (error) {
    const spec = missingDepSpec(error instanceof Error ? error : null);
    if (spec === null) throw error;
    return emitMissingDep(argv, spec);
  }
}

export function startCapcliBinAdapter(isMain: boolean): void {
  if (!isMain || binIoAdapter.bunBeBun()) return;
  void runCapcliBinAdapter(binIoAdapter.argv()).then((code) => binIoAdapter.exit(code));
}
