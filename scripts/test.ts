import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const REQUIRED: readonly string[] = [
  join("packages", "surface", "assets", "manifest.json"),
  join("packages", "governance", "assets", "ts-lib", "manifest.json"),
];

const missing = REQUIRED.filter((rel) => !existsSync(join(rootDir, rel)));
if (missing.length > 0) {
  console.error(`test preflight: missing built assets (${missing.join(", ")}); run bun run build first`);
  process.exit(1);
}

const proc = Bun.spawnSync(
  [process.execPath, "test", "--concurrent", "--pass-with-no-tests", "packages", "examples", ...process.argv.slice(2)],
  { cwd: rootDir, stdout: "inherit", stderr: "inherit", stdin: "inherit" },
);
process.exit(proc.exitCode);
