import {
  fileExistsAdapter,
  materializeEmbeddedSdkAdapter,
  readFileBytesAdapter,
  readOptionalTextFileAdapter,
  readWorktreeBlobSafeAdapter,
  writeTextFileAdapter,
} from "./fs.adapter";
import {
  newTraceIdAdapter,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readHostUidAdapter,
  registerShutdownHookAdapter,
} from "./runtime.adapter";

export function fileExists(filePath: string): boolean {
  return fileExistsAdapter(filePath);
}

export function readOptionalTextFile(filePath: string): string | null {
  return readOptionalTextFileAdapter(filePath);
}

export function writeTextFile(filePath: string, content: string): void {
  writeTextFileAdapter(filePath, content);
}

export function readFileBytes(filePath: string): Uint8Array {
  return readFileBytesAdapter(filePath);
}

export function materializeEmbeddedSdk(publicDir: string): void {
  materializeEmbeddedSdkAdapter(publicDir);
}

export function readWorktreeBlobSafe(rawPath: string, worktreeDir: string): Uint8Array {
  return readWorktreeBlobSafeAdapter(rawPath, worktreeDir);
}

export function newTraceId(): string {
  return newTraceIdAdapter();
}

export function readEnvVar(name: string): string | undefined {
  return readEnvVarAdapter(name);
}

export function readEnvMap(): Readonly<Record<string, string | undefined>> {
  return readEnvMapAdapter();
}

export function readHostUid(): number | undefined {
  return readHostUidAdapter();
}

export function registerShutdownHook(onSignal: () => Promise<void>): () => void {
  return registerShutdownHookAdapter(onSignal);
}
