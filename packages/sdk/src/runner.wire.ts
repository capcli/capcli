import type { BuiltCellModule } from "@capcli/protocol";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";

export function runCellTurn(cellModule: BuiltCellModule, rawInput: string): string {
  return executeWorkerTurnCore(cellModule, rawInput);
}

export function runUpcastTurn(cellModule: BuiltCellModule, rawInput: string): string {
  return executeWorkerUpcastCore(cellModule, rawInput);
}

export function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): number {
  const output = mode === "upcast" ? executeWorkerUpcastCore(cellModule, rawStdin) : executeWorkerTurnCore(cellModule, rawStdin);
  console.log(output);
  return 0;
}
