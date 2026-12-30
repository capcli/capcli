import { existsSync, readFileSync, statSync } from "node:fs";
import { type IsolationLevel, extractErrCode } from "@capcli/protocol";

export interface StoreIsolationDeps {
  readonly platform?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exists?: ((path: string) => boolean) | undefined;
  readonly readText?: ((path: string) => string) | undefined;
  readonly statUid?: ((path: string) => number) | undefined;
  readonly getuid?: (() => number) | undefined;
}

export function detectStoreIsolation(dbPath: string, deps: StoreIsolationDeps = {}): IsolationLevel {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (env["CAPCLI_CONFINED"] === "1") return "host-confined";
  const exists = deps.exists ?? ((path: string): boolean => existsSync(path));
  const readText = deps.readText ?? ((path: string): string => readFileSync(path, "utf8"));
  const statUid = deps.statUid ?? ((path: string): number => statSync(path).uid);
  const processGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : undefined;
  const getuid = platform === "win32" ? undefined : (deps.getuid ?? processGetuid);
  try {
    const linuxContainer =
      platform === "linux" &&
      (exists("/.dockerenv") || (exists("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readText("/proc/1/cgroup"))));
    const foreignOwned = getuid !== undefined && exists(dbPath) && statUid(dbPath) !== getuid();
    if (linuxContainer || foreignOwned) return "host-confined";
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}
