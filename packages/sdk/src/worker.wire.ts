import { type BuiltCellModule, canonicalizeJcs, parseJcsTrusted } from "@capcli/protocol";
import { cell as cellDsl } from "./cell-builder.core.js";
import { executeWorkerTurnCore } from "./cell-runtime.core.js";
import { fail } from "./fail.core.js";
import { bind as bindDsl } from "./prefetch-bind.core.js";
import { int as intDsl, s as sDsl } from "./schema.core.js";
import { executeWorkerUpcastCore } from "./upcast.core.js";
import type { WorkerIo, WorkerMode } from "./worker.types.js";

export type { WorkerIo, WorkerMode } from "./worker.types.js";

/**
 * Worker-bundle surface: only what a guest cell module may import.
 * Resource/scenario builders are host-side and fail loudly here.
 * Zero Bun/Node globals — IO is injected by the generated entry shim.
 */
export const s: typeof sDsl = sDsl;
export const int: typeof intDsl = intDsl;
export const cell: typeof cellDsl = cellDsl;
export const bind: typeof bindDsl = bindDsl;

export const resource = (id: string): never => fail(`resource ${id} not available in worker bundle`);
export const scenario = (id: string): never => fail(`scenario ${id} not available in worker bundle`);
export const externalView = (provider: string, view: string): never =>
  fail(`externalView ${provider}.${view} not available in worker bundle`);

/**
 * Serialized worker job. Input arrives from the trusted host over the
 * worker pipe (already size/frame checked), so the trusted JCS parse is
 * correct here; untrusted text goes through parseJcs at the host edge.
 */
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

/** Entrypoint with host-injected IO: the SDK itself touches no process globals. */
export async function runWorkerEntrypoint(cellModule: BuiltCellModule, io: WorkerIo): Promise<number> {
  const rawStdin = await io.readStdin();
  return runWorkerProcess(cellModule, io.readMode(), rawStdin, io);
}
