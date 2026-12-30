import { resolve } from "node:path";
import { foldCmdLine, spawnable } from "./shared.wire.js";

const rootDir = resolve(import.meta.dir, "..");
const isWindows = process.platform === "win32";
const git = Bun.which(isWindows ? "git.exe" : "git") ?? Bun.which("git");

if (git !== null) {
  try {
    const proc = Bun.spawnSync(foldCmdLine([...spawnable(git, isWindows), "config", "core.hooksPath", ".githooks"]), {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) console.error(`prepare: git config core.hooksPath failed: ${proc.stderr.toString().trim()}`);
  } catch (error) {
    console.error(`prepare: git config core.hooksPath failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
