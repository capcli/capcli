export interface TimerHandle {
  readonly cancel: () => void;
}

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
