import { type BuiltCellModule, type JcsValue, UnimplementedError } from "@capcli/protocol";
import type { EmptyViews, InitialCellPhase } from "./builder.phase.types";
import type { CellBuilder } from "./builder.types";

export function createCellBuilderCore<const TId extends string>(
  _id: TId,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
  throw new UnimplementedError("cell.builder");
}

export function executeWorkerTurnCore(_cellModule: BuiltCellModule, _input: JcsValue): JcsValue {
  throw new UnimplementedError("cell.executeWorkerTurn");
}

export function executeWorkerUpcastCore(_cellModule: BuiltCellModule, _input: JcsValue): JcsValue {
  throw new UnimplementedError("cell.executeWorkerUpcast");
}
