import type { BuiltCellModule } from "@capcli/protocol";
import { executeWorkerTurnCore } from "./cell-runtime.core.js";
import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core.js";
import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter.js";
import { executeWorkerUpcastCore } from "./upcast.core.js";

export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
  const parsed = parseJcsCore(rawInput);
  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
  return canonicalizeJcsCore(result);
}

export async function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): Promise<number> {
  await writeStdoutLineAdapter(runSerializedTurn(cellModule, mode, rawStdin));
  return 0;
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
  const rawStdin = await readStdinTextAdapter();
  return runWorkerProcess(cellModule, readWorkerModeArgAdapter(), rawStdin);
}
