import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "../src/assets-anchor.core.js";
import { assertSurfaceAssetsIntegrity } from "../src/assets-integrity.wire.js";
import { materializeEmbeddedSdk } from "../src/materialize.wire.js";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const requireBuiltAssets = (): string => {
  const manifestPath = join(import.meta.dir, "..", "assets", "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`surface assets missing at ${manifestPath}: run \`bun run build\` before \`bun test\``);
  return manifestPath;
};

describe("surface asset integrity", () => {
  test("bundled assets verify against manifest and embedded anchor", () => {
    const manifestPath = requireBuiltAssets();
    assertSurfaceAssetsIntegrity();
    const manifestBytes = readFileSync(manifestPath);
    const manifestSha = new Bun.CryptoHasher("sha256").update(manifestBytes).digest("hex");
    expect(manifestSha).toBe(SURFACE_ASSETS_MANIFEST_SHA256);
    const crlfSha = new Bun.CryptoHasher("sha256")
      .update(Buffer.from(manifestBytes.toString("utf8").replaceAll("\n", "\r\n"), "utf8"))
      .digest("hex");
    expect(crlfSha).not.toBe(SURFACE_ASSETS_MANIFEST_SHA256);
  });

  test("materialize writes sdk, protocol, and sdk-augmenting contracts.d.ts from verified assets", () => {
    requireBuiltAssets();
    const worktree = mkdtempSync(join(tmpdir(), "capcli-assets-"));
    tmpRoots.push(worktree);
    materializeEmbeddedSdk(worktree);
    expect(existsSync(join(worktree, "sdk", "index.ts"))).toBe(true);
    expect(existsSync(join(worktree, "protocol", "index.ts"))).toBe(true);
    expect(existsSync(join(worktree, "contracts.d.ts"))).toBe(true);
    expect(existsSync(join(worktree, "contracts"))).toBe(false);
    expect(readFileSync(join(worktree, "contracts.d.ts"), "utf8")).toContain('declare module "@capcli/sdk"');
  });
});
