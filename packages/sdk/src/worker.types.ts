export type WorkerMode = "turn" | "upcast";

export interface WorkerIo {
  readonly readStdin: () => Promise<string>;
  readonly readMode: () => WorkerMode;
  readonly writeLine: (line: string) => Promise<void>;
}
