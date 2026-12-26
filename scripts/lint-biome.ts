import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const exeName = process.platform === "win32" ? "biome.exe" : "biome";
const candidates = [
  join(rootDir, "node_modules", "@biomejs", `cli-${process.platform}-${process.arch}`, exeName),
  join(rootDir, "node_modules", ".bin", exeName),
];
const biome = candidates.find((candidate) => existsSync(candidate));
if (!biome) {
  console.error(`lint:biome: no biome executable found (looked in ${candidates.join(", ")}); run bun install --force`);
  process.exit(1);
}

const args = process.argv.slice(2);
const proc = Bun.spawnSync([biome, ...(args.length > 0 ? args : ["check", "."])], {
  cwd: rootDir,
  stdout: "pipe",
  stderr: "pipe",
  stdin: "inherit",
});
const stdout = proc.stdout.toString();
const stderr = proc.stderr.toString();
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);

if (proc.exitCode !== 0 && stdout.trim() === "" && stderr.trim() === "") {
  // Silent death before main: on Windows this is the loader failing to resolve
  // a DLL import. biome.exe imports VCRUNTIME140.dll (VC++ 2015-2022
  // redistributable); without it Windows kills the process with exit 53 and
  // no output. That is a broken toolchain install, not a lint finding.
  console.error(`lint:biome: biome exited ${proc.exitCode} with no output; the native executable died before printing.`);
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
process.exit(proc.exitCode);
