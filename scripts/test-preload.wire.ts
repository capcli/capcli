import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TZ = "UTC";
const baseCwd = process.cwd();
const runRoot = join(tmpdir(), `capcli-test-run-${process.pid}-${Date.now().toString(36)}`);
mkdirSync(runRoot, { recursive: true });
process.env["CAPCLI_TEST_TMP_ROOT"] = runRoot;
const baselineTmp = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("capcli-test-")));
const snapEnv = (): string =>
  Object.keys(process.env)
    .toSorted()
    .map((k) => `${k}=${process.env[k] ?? ""}`)
    .join("\0");
const baseEnv = snapEnv();

process.on("uncaughtException", (error: Error, origin: NodeJS.UncaughtExceptionOrigin): void => {
  console.error(`[fatal:${origin}]`, error);
  process.exit(1);
});

process.on("exit", (code: number): void => {
  rmSync(runRoot, { recursive: true, force: true });
  if (code !== 0) return;
  if (process.cwd() !== baseCwd) {
    console.error(`test-residual: cwd mutated from ${baseCwd} to ${process.cwd()}`);
    process.exitCode = 1;
  }
  if (snapEnv() !== baseEnv) {
    console.error("test-residual: process.env leaked across test run");
    process.exitCode = 1;
  }
  const leaked = readdirSync(tmpdir()).filter(
    (name) => name.startsWith("capcli-test-") && !baselineTmp.has(name) && !name.startsWith("capcli-test-run-"),
  );
  if (leaked.length > 0) {
    console.error(`test-residual: leaked temp dirs created by this run: ${leaked.join(", ")}`);
    process.exitCode = 1;
  }
});
