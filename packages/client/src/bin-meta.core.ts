import { CLI_COMMAND_SPECS, type CapcliVerb } from "@capcli/protocol";
import { buildCliHelpText } from "./help.core.js";

type BinMetaAction =
  | { readonly kind: "help"; readonly verb: CapcliVerb | undefined; readonly format: string | undefined }
  | { readonly kind: "version"; readonly format: string | undefined }
  | { readonly kind: "run" };

const extractFormat = (argv: readonly string[]): { readonly rest: readonly string[]; readonly format: string | undefined } | null => {
  const formatIdx = argv.findIndex((token) => token === "--format" || token.startsWith("--format="));
  if (formatIdx === -1) return { rest: argv, format: undefined };
  const isFormatToken = (token: string): boolean => token === "--format" || token.startsWith("--format=");
  if (argv.some((token, idx) => idx !== formatIdx && isFormatToken(token))) return null;
  const token = argv[formatIdx] ?? "";
  const format = token === "--format" ? argv[formatIdx + 1] : token.slice("--format=".length);
  if (format === undefined || !["compact", "json", "human"].includes(format)) return null;
  const rest = argv.filter((_, idx) => idx !== formatIdx && !(token === "--format" && idx === formatIdx + 1));
  return { rest, format };
};

const knownVerb = (token: string | undefined): CapcliVerb | undefined => CLI_COMMAND_SPECS.find((spec) => spec.verb === token)?.verb;

const verbTokenOf = (rest: readonly string[]): string | undefined => {
  if (rest[0] === "help") return rest[1];
  return ["--help", "-h"].includes(rest[1] ?? "") ? rest[0] : undefined;
};

export function scanBinMetaCore(argv: readonly string[]): BinMetaAction {
  const extracted = extractFormat(argv);
  if (extracted === null) return { kind: "run" };
  const { rest, format } = extracted;
  const single = rest.length === 1 ? rest[0] : undefined;
  if (rest.length === 0 || ["--help", "-h", "help"].includes(single ?? "")) return { kind: "help", verb: undefined, format };
  if (["--version", "-V"].includes(single ?? "")) return { kind: "version", format };
  const verb = rest.length === 2 ? knownVerb(verbTokenOf(rest)) : undefined;
  return verb === undefined ? { kind: "run" } : { kind: "help", verb, format };
}

export function buildRemoteCliHelpText(verb?: CapcliVerb): string {
  if (verb === "init" || verb === "up") {
    const remoteVerbs = CLI_COMMAND_SPECS.filter((spec) => spec.verb !== "init" && spec.verb !== "up")
      .map((spec) => spec.verb)
      .join(", ");
    return [
      `capcli-remote ${verb} — unavailable`,
      "",
      `${verb} is a local lifecycle verb; capcli-remote cannot run it. Use the full capcli client: capcli ${verb}`,
      "",
      `Remote verbs: ${remoteVerbs}`,
      "",
    ].join("\n");
  }
  return buildCliHelpText(verb)
    .split("\n")
    .filter((line) => !/^ {2}(init|up)\s/.test(line))
    .map((line) =>
      line
        .replace(/^capcli —/, "capcli-remote —")
        .replace(/^capcli /, "capcli-remote ")
        .replace(/^Usage: capcli /, "Usage: capcli-remote ")
        .replace(/^ {7}capcli /, "       capcli-remote ")
        .replaceAll("capcli verify", "capcli-remote verify"),
    )
    .join("\n")
    .replace(
      "Universal flags apply only where listed in verb help;",
      "init and up are unavailable in capcli-remote; use the full capcli client for local lifecycle verbs.\nUniversal flags apply only where listed in verb help;",
    );
}
