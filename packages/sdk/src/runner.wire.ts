import type { BuiltCellModule } from "@capcli/protocol";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
import { canonicalizeEnvelopeCore, parseJcsCore } from "./jcs.core";
import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter";

export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
  const parsed = parseJcsCore(rawInput);
  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
  return canonicalizeEnvelopeCore(result);
}

export function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): number {
  writeStdoutLineAdapter(runSerializedTurn(cellModule, mode, rawStdin));
  return 0;
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
  const rawStdin = await readStdinTextAdapter();
  return runWorkerProcess(cellModule, readWorkerModeArgAdapter(), rawStdin);
}
