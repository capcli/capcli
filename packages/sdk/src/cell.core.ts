import { type BuiltCellModule, UnimplementedError } from "@capcli/protocol";
import type { CellBuilder } from "./builder.types";

export function createCellBuilderCore(_id: string): CellBuilder<"partitioned", null, Readonly<Record<string, never>>> {
  throw new UnimplementedError("cell.builder");
}

export function executeWorkerTurnCore(_cellModule: BuiltCellModule, _rawInput: string): string {
  throw new UnimplementedError("cell.executeWorkerTurn");
}

export function executeWorkerUpcastCore(_cellModule: BuiltCellModule, _rawInput: string): string {
  throw new UnimplementedError("cell.executeWorkerUpcast");
}
