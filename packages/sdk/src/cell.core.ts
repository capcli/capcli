import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/protocol";
import type { CellBuilder, EmptyViews } from "./builder.types";

export function createCellBuilderCore(_id: string): CellBuilder<"partitioned", null, Readonly<Record<never, never>>, EmptyViews, "clean"> {
  throw new UnimplementedError("cell.builder");
}

export function executeWorkerTurnCore(_cellModule: BuiltCellModule, _input: JcsValue): JcsValue {
  throw new UnimplementedError("cell.executeWorkerTurn");
}

export function executeWorkerUpcastCore(_cellModule: BuiltCellModule, _input: JcsValue): JcsValue {
  throw new UnimplementedError("cell.executeWorkerUpcast");
}
