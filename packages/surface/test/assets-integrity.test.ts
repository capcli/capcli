import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SURFACE_ASSETS_MANIFEST_SHA256 } from "../src/assets-anchor.types.js";
import { assertSurfaceAssetsIntegrityAdapter } from "../src/assets-integrity.adapter.js";
import { materializeEmbeddedSdkAdapter } from "../src/materialize.wire.js";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

describe("surface asset integrity", () => {
  test("bundled assets verify against manifest and embedded anchor", () => {
    assertSurfaceAssetsIntegrityAdapter();
    const manifestPath = join(import.meta.dir, "..", "assets", "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifestSha = new Bun.CryptoHasher("sha256").update(readFileSync(manifestPath)).digest("hex");
    expect(manifestSha).toBe(SURFACE_ASSETS_MANIFEST_SHA256);
  });

  test("materialize writes sdk, protocol, and contracts from verified assets", () => {
    const worktree = mkdtempSync(join(tmpdir(), "capcli-assets-"));
    tmpRoots.push(worktree);
    materializeEmbeddedSdkAdapter(worktree);
    expect(existsSync(join(worktree, "sdk", "index.ts"))).toBe(true);
    expect(existsSync(join(worktree, "protocol", "index.ts"))).toBe(true);
    expect(existsSync(join(worktree, "contracts.d.ts"))).toBe(true);
  });
});
