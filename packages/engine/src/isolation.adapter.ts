import { existsSync, readFileSync, statSync } from "node:fs";
import { type IsolationLevel, extractErrCode } from "@capcli/protocol";

export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
  if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
  try {
    if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
      return "host-confined";
    }
    if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
      return "host-confined";
    }
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}
