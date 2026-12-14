import { UnimplementedError } from "@capcli/protocol";

export function spawnBunWorkerAdapter(
  _bundlePath: string,
  _mode: "turn" | "upcast",
  _stdinJson: string,
  _timeoutMs: number,
  _maxEgressBytes: number,
): Promise<string> {
  throw new UnimplementedError("worker.spawnBun");
}

export function spawnBunWorkerSyncAdapter(
  _bundlePath: string,
  _mode: "turn" | "upcast",
  _stdinJson: string,
  _timeoutMs: number,
  _maxEgressBytes: number,
): string {
  throw new UnimplementedError("worker.spawnBunSync");
}
