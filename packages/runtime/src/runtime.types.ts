export interface TimerHandle {
  readonly cancel: () => void;
}

export type AfterMsFn = (ms: number, fn: () => void) => TimerHandle;

export type SleepSyncFn = (ms: number) => void;

export interface CappedByteReader {
  readonly read: () => Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
  readonly cancel: () => Promise<unknown>;
}

export type CollectCappedBytesFn = (
  reader: CappedByteReader,
  maxBytes: number,
  overflowMessage: string,
  onOverflow?: () => void,
) => Promise<Uint8Array>;

export type ReadFileBytesFn = (
  filePath: string,
  opts?: { readonly noFollow?: boolean | undefined; readonly maxBytes?: number | undefined },
) => Uint8Array;

export type WriteAtomicBytesFn = (
  filePath: string,
  bytes: Uint8Array,
  opts: { readonly mode: number; readonly dirMode?: number | undefined },
) => void;

export type EnsureDirFn = (path: string, opts?: { readonly mode?: number | undefined }) => void;

export type RemoveTreeFn = (path: string) => void;
