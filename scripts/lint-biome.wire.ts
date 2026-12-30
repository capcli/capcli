import { existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT_DIR, runSync } from "./shared.wire.js";

const rootDir = ROOT_DIR;
const exeName = process.platform === "win32" ? "biome.exe" : "biome";
const candidates = [
  join(rootDir, "node_modules", "@biomejs", `cli-${process.platform}-${process.arch}`, exeName),
  join(rootDir, "node_modules", ".bin", exeName),
];
const biome = candidates.find((candidate) => existsSync(candidate)) ?? Bun.which(exeName) ?? Bun.which("biome") ?? undefined;
if (!biome) {
  console.error(`lint:biome: no biome executable found (looked in ${candidates.join(", ")} and PATH); run bun install --force`);
  process.exit(1);
}

const args = process.argv.slice(2);
const proc = runSync([biome, ...(args.length > 0 ? args : ["check", "."])], rootDir, undefined, true);
const { stdout, stderr } = proc;
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);

if (proc.code !== 0 && stdout.trim() === "" && stderr.trim() === "") {
  console.error(`lint:biome: biome exited ${proc.code} with no output; the native executable died before printing.`);
  if (process.platform === "win32") {
    console.error("lint:biome: biome.exe imports VCRUNTIME140.dll. Check for it:");
    console.error("  Test-Path C:\\Windows\\System32\\VCRUNTIME140.dll");
    console.error("lint:biome: if absent, install the Microsoft Visual C++ 2015-2022 x64 redistributable:");
    console.error("  winget install Microsoft.VCRedist.2015+.x64");
    console.error("  or https://aka.ms/vs/17/release/vc_redist.x64.exe");
    console.error(
      "lint:biome: if present, the install is corrupt or quarantined: bun install --force, then check antivirus history for biome.exe.",
    );
  } else {
    console.error("lint:biome: run bun install --force and retry; if it persists the native binary is corrupt or quarantined.");
  }
}
process.exit(proc.code);
