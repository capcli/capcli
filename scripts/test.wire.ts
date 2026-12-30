import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT_DIR } from "./shared.wire.js";

const rootDir = ROOT_DIR;
const REQUIRED: readonly string[] = [
  join("packages", "surface", "assets", "manifest.json"),
  join("packages", "governance", "assets", "ts-lib", "manifest.json"),
];

const missing = REQUIRED.filter((rel) => !existsSync(join(rootDir, rel)));
if (missing.length > 0) {
  console.error(`test preflight: missing built assets (${missing.join(", ")}); run bun run build first`);
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const coverageBypass = extraArgs.find((arg) => arg.startsWith("--coverage") || arg === "--pass-with-no-tests");
if (coverageBypass !== undefined) {
  console.error(`test: '${coverageBypass}' forbidden; coverage aggregate gate cannot be bypassed via extra args`);
  process.exit(1);
}
const proc = Bun.spawn(
  [process.execPath, "test", "--concurrent", "--pass-with-no-tests", "packages", "examples", "extensions", ...extraArgs],
  {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "inherit",
  },
);

const collect = async (stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const part = decoder.decode(chunk.value, { stream: true });
    text += part;
    sink.write(part);
  }
  const tail = decoder.decode();
  text += tail;
  sink.write(tail);
  return text;
};

const [stdout, stderr, exitCode] = await Promise.all([
  collect(proc.stdout, process.stdout),
  collect(proc.stderr, process.stderr),
  proc.exited,
]);
const output = `${stdout}\n${stderr}`;

const failMatch = output.match(/^\s*(\d+) fail\s*$/m);
const passMatch = output.match(/^\s*(\d+) pass\s*$/m);
if (failMatch === null || passMatch === null) process.exit(exitCode === 0 ? 1 : exitCode);
const failCount = Number(failMatch[1]);
if (failCount > 0) process.exit(1);

const aggregate = output.match(/All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/);
if (aggregate === null) process.exit(1);
const funcsPct = Number(aggregate[1]);
const linesPct = Number(aggregate[2]);

const bunfig = readFileSync(join(rootDir, "bunfig.toml"), "utf8");
const thresholdMatch = bunfig.match(/^coverageThreshold = ([\d.]+)$/m);
if (thresholdMatch === null) process.exit(1);
const thresholdPct = Number(thresholdMatch[1]) * 100;

const underThreshold = output
  .split("\n")
  .filter((line) => line.includes(".ts") && line.includes("|"))
  .filter((line) => {
    const cells = line.split("|");
    const funcs = Number(cells[1]);
    const lines = Number(cells[2]);
    return Number.isFinite(funcs) && Number.isFinite(lines) && (funcs < thresholdPct || lines < thresholdPct);
  }).length;

console.log(
  `coverage aggregate: funcs ${funcsPct.toFixed(2)}% lines ${linesPct.toFixed(2)}% threshold ${thresholdPct.toFixed(2)}% aggregate; ${underThreshold} files under threshold per-file (table above)`,
);
process.exit(funcsPct >= thresholdPct && linesPct >= thresholdPct ? 0 : 1);
