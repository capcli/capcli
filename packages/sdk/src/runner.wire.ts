import type { BuiltCellModule } from "@capcli/protocol";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core";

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
  console.log(output);
  return 0;
}
