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
if (failMatch === null || passMatch === null) {
  console.error(
    `test: bun test output missing pass/fail summary (exit ${exitCode}); treating as failure, not guessing from partial output`,
  );
  process.exit(exitCode === 0 ? 1 : exitCode);
}
const failCount = Number(failMatch[1]);
if (failCount > 0) {
  console.error(`test: ${failCount} failing test(s), ${passMatch[1]} passing; see failures above`);
  process.exit(1);
}
const aggregate = output.match(/All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/);
if (aggregate === null) {
  console.error("test: coverage aggregate row 'All files' missing from bun test output; aggregate coverage gate cannot be verified");
  process.exit(1);
}
const funcsPct = Number(aggregate[1]);
const linesPct = Number(aggregate[2]);

const bunfig = readFileSync(join(rootDir, "bunfig.toml"), "utf8");
const thresholdMatch = bunfig.match(/^coverageThreshold = ([\d.]+)$/m);
if (thresholdMatch === null) {
  console.error("test: bunfig.toml coverageThreshold missing or malformed; aggregate coverage gate cannot be verified");
  process.exit(1);
}
const thresholdPct = Number(thresholdMatch[1]) * 100;

console.log(
  `coverage aggregate: funcs ${funcsPct.toFixed(2)}% lines ${linesPct.toFixed(2)}% threshold ${thresholdPct.toFixed(2)}% aggregate`,
);
const unhandled = /unhandled|\(fail\)/i.test(output);
if (exitCode !== 0 && (unhandled || funcsPct < thresholdPct || linesPct < thresholdPct)) {
  console.error(`test: bun test exited ${exitCode} with zero reported failures and aggregate coverage below threshold`);
  process.exit(exitCode);
}
if (funcsPct < thresholdPct || linesPct < thresholdPct)
  console.error(`test: aggregate coverage below ${thresholdPct.toFixed(2)}% threshold (funcs ${funcsPct}%, lines ${linesPct}%)`);
process.exit(funcsPct >= thresholdPct && linesPct >= thresholdPct ? 0 : 1);
