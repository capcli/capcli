import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const daemonDiscoveryPathAdapter = (stateDir: string): string => `${stateDir}/public/daemon.json`;

export function writeDaemonDiscoveryAdapter(stateDir: string, endpoint: string): void {
  const path = daemonDiscoveryPathAdapter(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ endpoint, pid: process.pid, started_at: Date.now() })}\n`, { mode: 0o644 });
  renameSync(tmp, path);
}

export function removeDaemonDiscoveryAdapter(stateDir: string): void {
  try {
    unlinkSync(daemonDiscoveryPathAdapter(stateDir));
  } catch {
    void 0;
  }
}
