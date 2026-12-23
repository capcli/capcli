import { createCapcliError } from "./diagnostics.types.js";
import { getDotPath } from "./dot-path.core.js";
import { TRANSPORT_HEADERS } from "./enums.types.js";
import type { SyncFrameShape } from "./presentation.types.js";
import { isPlainObject } from "./primitives.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  if (!dot.found) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `pick path not found: ${pickPath}` });
  return dot.value;
}

export function assertJcsObject(value: JcsValue | null): JcsObject {
  if (!isPlainObject(value)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "expected JCS object payload" });
  return value;
}

export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

export interface OutFileRequestShape {
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export function hasRequestedOutFile<T extends OutFileRequestShape>(input: T): boolean {
  const outArg = input.args["out"];
  const headerOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
}

export type ReceiptOutFrame = Omit<SyncFrameShape, "kind"> & { readonly kind: "snapshot" };

export function receiptOutFrame(outFile: string, token: string | null): ReceiptOutFrame {
  return {
    kind: "snapshot",
    token,
    text: `out=${JSON.stringify(outFile)}`,
    json: JSON.stringify(token === null ? { out: outFile } : { out: outFile, token }),
  };
}
