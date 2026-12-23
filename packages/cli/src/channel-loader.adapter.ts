import { createRequire } from "node:module";
import type { ExitCode } from "@capcli/protocol";
import type { SurfaceContext } from "@capcli/surface";

type RunCliMain = (argv: readonly string[], ctx: SurfaceContext) => Promise<ExitCode>;

const requireChannel: (spec: string) => { readonly runCliMain: RunCliMain } = createRequire(import.meta.url);

export function loadRunCliMain(): RunCliMain {
  return requireChannel("./channel.wire.js").runCliMain;
}
