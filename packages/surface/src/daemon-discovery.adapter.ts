import { utf8Bytes } from "@capcli/protocol";
import { nowMs, unlinkFile, writeAtomicBytes } from "@capcli/runtime";

const daemonDiscoveryPathAdapter = (stateDir: string): string => `${stateDir}/public/daemon.json`;

export function writeDaemonDiscoveryAdapter(stateDir: string, endpoint: string): void {
  const path = daemonDiscoveryPathAdapter(stateDir);
  writeAtomicBytes(path, utf8Bytes(`${JSON.stringify({ endpoint, pid: process.pid, started_at: nowMs() })}\n`), {
    mode: 0o644,
    dirMode: 0o755,
  });
}

export function removeDaemonDiscoveryAdapter(stateDir: string): void {
  try {
    unlinkFile(daemonDiscoveryPathAdapter(stateDir));
  } catch {
    void 0;
  }
}
