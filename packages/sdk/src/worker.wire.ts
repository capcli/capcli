import { type BuiltCellModule, canonicalizeJcs, contractFail, parseJcsTrusted } from "@capcli/protocol";
import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell-runtime.core.js";

export type WorkerMode = "turn" | "upcast";
export interface WorkerIo {
  readonly readStdin: () => Promise<string>;
  readonly readMode: () => WorkerMode;
  readonly writeLine: (line: string) => Promise<void>;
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

export function runSerializedTurn(cellModule: BuiltCellModule, mode: WorkerMode, rawInput: string): string {
  const parsed = parseJcsTrusted(rawInput);
  return canonicalizeJcs(mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed));
}

export async function runWorkerProcess(
  cellModule: BuiltCellModule,
  mode: WorkerMode,
  rawStdin: string,
  io: Pick<WorkerIo, "writeLine">,
): Promise<number> {
  await io.writeLine(runSerializedTurn(cellModule, mode, rawStdin));
  return 0;
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule, io: WorkerIo): Promise<number> {
  const rawStdin = await io.readStdin();
  return runWorkerProcess(cellModule, io.readMode(), rawStdin, io);
}
