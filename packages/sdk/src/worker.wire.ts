import { type BuiltCellModule } from "@capcli/protocol";
import { cell as cellDsl, int as intDsl, s as sDsl } from "./dsl.wire.js";
import { fail } from "./fail.core.js";
import { readStdinText, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter.js";
import { createWorkerRunnerCore } from "./turn-runner.core.js";

// Worker-condition export contract: `@capcli/sdk` resolves here under `--conditions=worker`,
// so every DSL symbol user code imports must be re-exported (or stubbed) in this exact shape.
export const s: typeof sDsl = sDsl;
export const int: typeof intDsl = intDsl;
export const cell: typeof cellDsl = cellDsl;

// Required by the worker export contract: resources/scenarios are build-time-only DSL; a stray
// import inside a worker bundle must fail loudly with the contract message below.
export const resource = (id: string): never => fail(`resource ${id} not available in worker bundle`);

export const scenario = (id: string): never => fail(`scenario ${id} not available in worker bundle`);

const [runSerializedTurnCore, runWorkerProcessCore, runWorkerEntrypointCore] = createWorkerRunnerCore({
  trusted: true,
  readStdin: readStdinText,
  readMode: readWorkerModeArgAdapter,
  writeLine: writeStdoutLineAdapter,
});

export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
  return runSerializedTurnCore(cellModule, mode, rawInput);
}

export async function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): Promise<number> {
  return runWorkerProcessCore(cellModule, mode, rawStdin);
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
  return runWorkerEntrypointCore(cellModule);
}
