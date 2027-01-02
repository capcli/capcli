import { type BuiltCellModule, canonicalizeJcs, contractFail, parseJcsTrusted } from "@capcli/protocol";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell-runtime.core.js";

export type WorkerMode = "turn" | "upcast";
export interface WorkerIo {
  readonly read_stdin: () => Promise<string>;
  readonly read_mode: () => WorkerMode;
  readonly write_line: (line: string) => Promise<void>;
}

export { partitionedUpsert } from "./builder.core.js";
export { cell } from "./cell-builder.core.js";
export { bind, int, s } from "./schema.core.js";

const unavailableInWorker =
  (label: string) =>
  (...parts: readonly string[]): never =>
    contractFail(`${label} ${parts.join(".")} not available in worker bundle`);
export const resource: (id: string) => never = unavailableInWorker("resource");
export const scenario: (id: string) => never = unavailableInWorker("scenario");
export const externalView: (provider: string, view: string) => never = unavailableInWorker("externalView");

export function runSerializedTurn(cell_module: BuiltCellModule, mode: WorkerMode, rawInput: string): string {
  const parsed = parseJcsTrusted(rawInput);
  return canonicalizeJcs(mode === "upcast" ? executeWorkerUpcastCore(cell_module, parsed) : executeWorkerTurnCore(cell_module, parsed));
}

export async function runWorkerProcess(
  cell_module: BuiltCellModule,
  mode: WorkerMode,
  rawStdin: string,
  io: Pick<WorkerIo, "write_line">,
): Promise<number> {
  await io.write_line(runSerializedTurn(cell_module, mode, rawStdin));
  return 0;
}

export async function runWorkerEntrypoint(cell_module: BuiltCellModule, io: WorkerIo): Promise<number> {
  const rawStdin = await io.read_stdin();
  return runWorkerProcess(cell_module, io.read_mode(), rawStdin, io);
}
