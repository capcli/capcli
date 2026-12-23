import { CLI_COMMAND_SPECS, type CapcliVerb } from "@capcli/protocol";
import { buildCliHelpText } from "./help.core.js";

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
