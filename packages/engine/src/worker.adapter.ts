import { UnimplementedError } from "@capcli/contracts";

export function spawnBunWorkerAdapter(
  _bundlePath: string,
  _mode: "turn" | "upcast",
  _stdinJson: string,
  _timeoutMs: number,
  _maxEgressBytes: number,
): Promise<string> {
  throw new UnimplementedError("worker.spawnBun");
}
