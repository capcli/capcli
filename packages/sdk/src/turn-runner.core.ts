import { type BuiltCellModule, type JcsValue, canonicalizeJcs, parseJcs, parseJcsTrusted } from "@capcli/protocol";
import { executeWorkerTurnCore } from "./cell-runtime.core.js";
import { executeWorkerUpcastCore } from "./upcast.core.js";

interface WorkerRunnerDeps {
  readonly trusted: boolean;
  readonly readStdin: () => Promise<string>;
  readonly readMode: () => "turn" | "upcast";
  readonly writeLine: (line: string) => Promise<void>;
}

type WorkerRunner = readonly [
  runSerializedTurn: (cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string) => string,
  runWorkerProcess: (cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string) => Promise<number>,
  runWorkerEntrypoint: (cellModule: BuiltCellModule) => Promise<number>,
];

export function createWorkerRunnerCore(deps: WorkerRunnerDeps): WorkerRunner {
  const parse = (rawInput: string): JcsValue => (deps.trusted ? parseJcsTrusted(rawInput) : parseJcs(rawInput));
  const runSerializedTurn: WorkerRunner[0] = (cellModule, mode, rawInput) => {
    const parsed = parse(rawInput);
    return canonicalizeJcs(mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed));
  };
  const runWorkerProcess: WorkerRunner[1] = async (cellModule, mode, rawStdin) => {
    await deps.writeLine(runSerializedTurn(cellModule, mode, rawStdin));
    return 0;
  };
  const runWorkerEntrypoint: WorkerRunner[2] = async (cellModule) => {
    const rawStdin = await deps.readStdin();
    return runWorkerProcess(cellModule, deps.readMode(), rawStdin);
  };
  return [runSerializedTurn, runWorkerProcess, runWorkerEntrypoint];
}
