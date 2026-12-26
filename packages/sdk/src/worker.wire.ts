import { type BuiltCellModule, canonicalizeJcs, parseJcsTrusted } from "@capcli/protocol";
import { cell as cellDsl } from "./cell-builder.core.js";
import { executeWorkerTurnCore } from "./cell-runtime.core.js";
import { fail } from "./fail.core.js";
import { bind as bindDsl } from "./prefetch-bind.core.js";
import { int as intDsl, s as sDsl } from "./schema.core.js";
import { executeWorkerUpcastCore } from "./upcast.core.js";
import type { WorkerIo, WorkerMode } from "./worker.types.js";

export type { WorkerIo, WorkerMode } from "./worker.types.js";

export const s: typeof sDsl = sDsl;
export const int: typeof intDsl = intDsl;
export const cell: typeof cellDsl = cellDsl;
export const bind: typeof bindDsl = bindDsl;

export const resource = (id: string): never => fail(`resource ${id} not available in worker bundle`);
export const scenario = (id: string): never => fail(`scenario ${id} not available in worker bundle`);
export const externalView = (provider: string, view: string): never =>
  fail(`externalView ${provider}.${view} not available in worker bundle`);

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
