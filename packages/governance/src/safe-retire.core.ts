import { DiagCode, type Diagnostic, type RegistryJson, type SafeRetireMetrics, createDiagnostic } from "@capcli/protocol";

export const checkSafeRetireCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  liveMetrics: SafeRetireMetrics,
  liveCellsByCell: Readonly<Record<string, number>>,
): readonly Diagnostic[] =>
  prevRegistry === null
    ? []
    : Object.keys(prevRegistry.cells)
        .filter((id) => {
          const next = nextRegistry.cells[id];
          return next === undefined || next.retired === true;
        })
        .flatMap((id) => {
          const queued = liveMetrics.queued_signals_by_cell[id] ?? 0;
          const pendingIo = liveMetrics.pending_io_by_cell[id] ?? 0;
          const liveCells = liveCellsByCell[id] ?? 0;
          return [
            ...(liveCells > 0
              ? [
                  createDiagnostic({
                    code: DiagCode.E_VERIFY_SCOPE,
                    remedy: `cannot retire ${id}: ${liveCells} live cells`,
                    culprit: "caller",
                    measured: liveCells,
                    ceiling: 0,
                  }),
                ]
              : []),
            ...(queued > 0
              ? [
                  createDiagnostic({
                    code: DiagCode.E_VERIFY_SCOPE,
                    remedy: `cannot retire ${id}: ${queued} queued signals`,
                    culprit: "caller",
                    measured: queued,
                    ceiling: 0,
                  }),
                ]
              : []),
            ...(pendingIo > 0
              ? [
                  createDiagnostic({
                    code: DiagCode.E_VERIFY_SCOPE,
                    remedy: `cannot retire ${id}: ${pendingIo} pending io`,
                    culprit: "caller",
                    measured: pendingIo,
                    ceiling: 0,
                  }),
                ]
              : []),
          ];
        });
