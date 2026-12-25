/** Which serialized worker job the host spawned this process for. */
export type WorkerMode = "turn" | "upcast";

/**
 * Host-injected worker IO. The SDK owns no process globals: the generated
 * worker entry shim (governance bundler) supplies stdin/stdout/env access,
 * keeping `packages/runtime` adapters the sole IO owners in the monorepo
 * and the worker bundle free of Bun/Node globals.
 */
export interface WorkerIo {
  readonly readStdin: () => Promise<string>;
  readonly readMode: () => WorkerMode;
  readonly writeLine: (line: string) => Promise<void>;
}
