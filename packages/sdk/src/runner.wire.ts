import type { BuiltCellModule } from "@capcli/contracts";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core";
import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter";

export function runCellTurn(cellModule: BuiltCellModule, rawInput: string): string {
  return canonicalizeJcsCore(executeWorkerTurnCore(cellModule, parseJcsCore(rawInput)));
}

export function runUpcastTurn(cellModule: BuiltCellModule, rawInput: string): string {
  return canonicalizeJcsCore(executeWorkerUpcastCore(cellModule, parseJcsCore(rawInput)));
}

export function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): number {
  const parsed = parseJcsCore(rawStdin);
  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
  const output = canonicalizeJcsCore(result);
  writeStdoutLineAdapter(output);
  return 0;
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
  const rawStdin = await readStdinTextAdapter();
  return runWorkerProcess(cellModule, readWorkerModeArgAdapter(), rawStdin);
}
