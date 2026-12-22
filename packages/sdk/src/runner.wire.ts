import { type BuiltCellModule, parseJcs } from "@capcli/protocol";
import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter.js";
import { createWorkerRunnerCore } from "./turn-runner.core.js";

const [runSerializedTurnCore, runWorkerProcessCore, runWorkerEntrypointCore] = createWorkerRunnerCore({
  parse: parseJcs,
  readStdin: readStdinTextAdapter,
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
