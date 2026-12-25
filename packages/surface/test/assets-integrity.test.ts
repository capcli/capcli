import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "../src/assets-anchor.core.js";
import { assertSurfaceAssetsIntegrity } from "../src/assets-integrity.wire.js";
import { materializeEmbeddedSdk } from "../src/materialize.wire.js";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

describe("surface asset integrity", () => {
  test("bundled assets verify against manifest and embedded anchor", () => {
    assertSurfaceAssetsIntegrity();
    const manifestPath = join(import.meta.dir, "..", "assets", "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifestSha = new Bun.CryptoHasher("sha256").update(readFileSync(manifestPath)).digest("hex");
    expect(manifestSha).toBe(SURFACE_ASSETS_MANIFEST_SHA256);
  });

  test("materialize writes sdk, protocol, and sdk-augmenting contracts.d.ts from verified assets", () => {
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
