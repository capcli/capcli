import { ROOT_DIR, runSync, spawnable } from "./shared.wire.js";

const rootDir = ROOT_DIR;
const isWindows = process.platform === "win32";
const git = Bun.which(isWindows ? "git.exe" : "git") ?? Bun.which("git");

if (git !== null) {
  try {
    const proc = runSync([...spawnable(git, isWindows), "config", "core.hooksPath", ".githooks"], rootDir);
    if (proc.code !== 0) console.error(`prepare: git config core.hooksPath failed: ${proc.stderr.trim()}`);
  } catch (error) {
    console.error(`prepare: git config core.hooksPath failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
