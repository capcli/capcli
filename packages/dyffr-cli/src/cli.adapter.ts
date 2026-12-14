import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
import type { CliExitCode, ServeCliOptions } from "./cli.types";

export function writePrimaryFrameAdapter(text: string): void {
  process.stdout.write(`${text}\n`);
}

export function writeStderrErrorAdapter(payload: TransportErrorPayload): void {
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

export async function serveCliAdapter(app: TransportApp, opts: ServeCliOptions): Promise<CliExitCode> {
  const command = opts.argv.find((arg) => !arg.startsWith("-")) ?? "";
  const spec = app.commands.find((entry) => entry.name === command);
  if (spec === undefined) return 1;
  const result = await app.invoke({
    command: spec.name,
    args: {},
    headers: opts.headers ?? {},
    authHeader: opts.authHeader,
    sync: { format: opts.isTty ? "human" : "compact" },
  });
  return result.exitCode;
}
