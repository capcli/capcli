import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const bin = process.env["CAPCLI_BIN"] ?? join(rootDir, "dist", process.platform === "win32" ? "capcli.exe" : "capcli");
const minimalSrc = join(rootDir, "packages", "surface", "assets-src", "sdk", "examples", "minimal.cell.ts");
const guideSrc = join(rootDir, "packages", "surface", "assets-src", "sdk", "GUIDE.md");

function fail(message: string): never {
  console.error(`ci-minimal-verify: ${message}`);
  process.exit(1);
}

if (!existsSync(bin)) fail(`capcli binary not found at ${bin}; build+compile first (or set CAPCLI_BIN)`);
if (!existsSync(minimalSrc)) fail(`minimal.cell.ts missing at ${minimalSrc}`);
if (!existsSync(guideSrc)) fail(`GUIDE.md missing at ${guideSrc}`);

const work = mkdtempSync(join(tmpdir(), "capcli-minimal-"));
try {
  const run = (args: readonly string[]): { status: number; stdout: string; stderr: string } => {
    const env = { ...process.env };
    env["CAPCLI_ENDPOINT"] = undefined;
    const result = spawnSync(bin, [...args], { cwd: work, encoding: "utf8", env });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  const init = run(["init"]);
  if (init.status !== 0) fail(`capcli init failed (${init.status}): ${init.stderr || init.stdout}`);
  mkdirSync(join(work, "cells"), { recursive: true });
  mkdirSync(join(work, "views"), { recursive: true });
  copyFileSync(minimalSrc, join(work, "cells", "minimal.ts"));
  writeFileSync(
    join(work, "views", "minimal_peers.sql"),
    [
      "-- @cell minimal",
      "-- @key id",
      "-- @optional id",
      "SELECT partition_key AS id, json_extract(json_state, '$.status') AS status, state_epoch AS row_epoch",
      "FROM cells",
      "WHERE cell_type = 'minimal' AND deleted_at IS NULL",
      "  AND (:scope_key = '*' OR scope_key = :scope_key)",
      "  AND (:id IS NULL OR partition_key = :id)",
      "  AND (:cursor IS NULL OR partition_key > :cursor)",
      "ORDER BY id ASC",
      "LIMIT :limit;",
      "",
    ].join("\n"),
  );
  const skillBytes = readFileSync(join(work, "SKILL.md")).length;
  if (skillBytes > 2000) fail(`SKILL.md is ${skillBytes} bytes, cage is 2000`);
  process.env["CAPCLI_PERMIT"] = readFileSync(join(work, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  const verify = run(["verify"]);
  process.env["CAPCLI_PERMIT"] = undefined;
  if (verify.status !== 0) fail(`capcli verify failed on minimal.cell (${verify.status}): ${verify.stderr || verify.stdout}`);
  console.log(`ci-minimal-verify: capcli verify passed on minimal.cell (SKILL.md ${skillBytes} bytes)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

for (const profile of ["minimal", "knowledge-graph", "observability"]) {
  const profileWork = mkdtempSync(join(tmpdir(), `capcli-profile-${profile}-`));
  try {
    const runProfile = (args: readonly string[], permit?: string): { status: number; stdout: string; stderr: string } => {
      const env = { ...process.env };
      env["CAPCLI_ENDPOINT"] = undefined;
      env["CAPCLI_PERMIT"] = permit;
      const result = spawnSync(bin, [...args], { cwd: profileWork, encoding: "utf8", env });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    const dryRun = runProfile(["init", "--profile", profile, "--dry-run"]);
    if (dryRun.status !== 0)
      fail(`capcli init --profile ${profile} --dry-run failed (${dryRun.status}): ${dryRun.stderr || dryRun.stdout}`);
    if (existsSync(join(profileWork, ".capcli-root")) || existsSync(join(profileWork, "system.manifest")))
      fail(`capcli init --profile ${profile} --dry-run wrote workspace files`);
    const init = runProfile(["init", "--profile", profile]);
    if (init.status !== 0) fail(`capcli init --profile ${profile} failed (${init.status}): ${init.stderr || init.stdout}`);
    const rootToken = readFileSync(join(profileWork, ".capcli", "private", "keys", "root.key"), "utf8").trim();
    const verify = runProfile(["verify"], rootToken);
    if (verify.status !== 0) fail(`capcli verify failed on profile ${profile} (${verify.status}): ${verify.stderr || verify.stdout}`);
    console.log(`ci-minimal-verify: init --profile ${profile} scaffold + verify passed`);
  } finally {
    rmSync(profileWork, { recursive: true, force: true });
  }
}
