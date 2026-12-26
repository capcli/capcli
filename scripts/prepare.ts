import { resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");

if (Bun.which("git") !== null) {
  Bun.spawnSync(["git", "config", "core.hooksPath", ".githooks"], { cwd: rootDir, stdout: "ignore", stderr: "ignore" });
}
