import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

process.env.TZ = "UTC";
const baseCwd = process.cwd();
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
  if (code !== 0) return;
  if (process.cwd() !== baseCwd) {
    console.error(`test-residual: cwd mutated from ${baseCwd} to ${process.cwd()}`);
    process.exitCode = 1;
  }
  if (snapEnv() !== baseEnv) {
    console.error("test-residual: process.env leaked across test run");
    process.exitCode = 1;
  }
  const leaked = readdirSync(tmpdir()).filter((name) => name.startsWith("capcli-test-"));
  if (leaked.length > 0) {
    console.error(`test-residual: leaked temp dirs: ${leaked.join(", ")}`);
    process.exitCode = 1;
  }
});
