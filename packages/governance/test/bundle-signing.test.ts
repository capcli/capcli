import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519KeyPairSync } from "@capcli/engine";
import { type StagedBundleArtifact, parseSystemManifestCore } from "@capcli/protocol";
import { buildBundleMetadata, loadStagedBundle, materializeStagedBundle } from "../src/bundle.wire.js";
import { parseAndProveViewSqlCore } from "../src/sql-proof.core.js";

const enc = new TextEncoder();
const VIEW_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

interface Fixture {
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly staged: StagedBundleArtifact;
  readonly bundleDir: string;
}

const makeFixture = (cellJs: string): Fixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-sign-"));
  const bundlesDir = join(stateDir, "public", "bundles");
  const views = { v_signals: parseAndProveViewSqlCore("v_signals", VIEW_SQL, {}) };
  const staged = buildBundleMetadata(
    { entries: [{ path: "cells/order.ts", bytes: enc.encode(cellJs) }] },
    bundlesDir,
    parseSystemManifestCore(null),
    {},
    views,
    {},
    { "cells/order.js": enc.encode(cellJs), "views/v_signals.sql": enc.encode(VIEW_SQL) },
    [],
  );
  materializeStagedBundle(bundlesDir, staged);
  return { stateDir, bundlesDir, staged, bundleDir: join(bundlesDir, staged.bundle_sha256) };
};

const flipByte = (path: string): void => {
  const bytes = readFileSync(path);
  const at = Math.min(10, bytes.length - 1);
  bytes[at] = (bytes[at] ?? 0) ^ 0x01;
  writeFileSync(path, bytes);
};

const withEnv = (key: string, value: string, fn: () => void): void => {
  const prev = process.env[key];
  process.env[key] = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
};

describe("bundle signing", () => {
  test("materialize signs with a 0600 local key and staged load verifies", () => {
    const fx = makeFixture("export const order = 1;\n");
    try {
      expect(existsSync(join(fx.bundleDir, "bundle.sig.json"))).toBe(true);
      const keyPath = join(fx.stateDir, "private", "keys", "bundle-signing.key");
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      const loaded = loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256);
      expect(loaded.bundle_sha256).toBe(fx.staged.bundle_sha256);
      expect(Object.getOwnPropertyDescriptor(loaded, "bundle_unsigned")?.value).toBe(false);
    } finally {
      rmSync(fx.stateDir, { recursive: true, force: true });
    }
  });

  test("flipping a cell JS byte is rejected and the tampered cell never executes", () => {
    const markerDir = mkdtempSync(join(tmpdir(), "capcli-bundle-marker-"));
    const marker = join(markerDir, "executed.txt");
    const fx = makeFixture(`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`);
    try {
      flipByte(join(fx.bundleDir, "cells", "order.js"));
      expect(() => loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256)).toThrow("bundle signature");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(fx.stateDir, { recursive: true, force: true });
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  test("flipping registry, contracts, manifest, or signature bytes is rejected", () => {
    const cases: readonly { readonly label: string; readonly mutate: (fx: Fixture) => void }[] = [
      {
        label: "registry",
        mutate: (fx) => {
          const path = join(fx.bundleDir, "registry.json");
          writeFileSync(path, readFileSync(path, "utf8").replace('"timeout_ms":10000', '"timeout_ms":10001'));
        },
      },
      { label: "contracts", mutate: (fx) => flipByte(join(fx.bundleDir, "contracts.d.ts")) },
      { label: "view sql", mutate: (fx) => flipByte(join(fx.bundleDir, "views", "v_signals.sql")) },
      {
        label: "manifest",
        mutate: (fx) => {
          const path = join(fx.bundleDir, "bundle.sig.json");
          const text = readFileSync(path, "utf8");
          writeFileSync(
            path,
            text.replace(/"sha256":"([0-9a-f])/, (_m, c: string) => `"sha256":"${c === "0" ? "1" : "0"}`),
          );
        },
      },
      {
        label: "signature",
        mutate: (fx) => {
          const path = join(fx.bundleDir, "bundle.sig.json");
          const text = readFileSync(path, "utf8");
          writeFileSync(
            path,
            text.replace(/"signature":"([A-Za-z0-9+/])/, (_m, c: string) => `"signature":"${c === "A" ? "B" : "A"}`),
          );
        },
      },
    ];
    for (const { label, mutate } of cases) {
      const fx = makeFixture(`export const order = ${label.length};\n`);
      try {
        mutate(fx);
        expect(() => loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256)).toThrow("bundle signature");
      } finally {
        rmSync(fx.stateDir, { recursive: true, force: true });
      }
    }
  });

  test("swapping cell files between bundles is rejected", () => {
    const a = makeFixture("export const order = 'a';\n");
    const b = makeFixture("export const order = 'b';\n");
    try {
      const aCell = readFileSync(join(a.bundleDir, "cells", "order.js"));
      const bCell = readFileSync(join(b.bundleDir, "cells", "order.js"));
      writeFileSync(join(a.bundleDir, "cells", "order.js"), bCell);
      writeFileSync(join(b.bundleDir, "cells", "order.js"), aCell);
      expect(() => loadStagedBundle(a.bundlesDir, a.staged.bundle_sha256)).toThrow("bundle signature");
      expect(() => loadStagedBundle(b.bundlesDir, b.staged.bundle_sha256)).toThrow("bundle signature");
    } finally {
      rmSync(a.stateDir, { recursive: true, force: true });
      rmSync(b.stateDir, { recursive: true, force: true });
    }
  });

  test("unsigned bundle is rejected by default and accepted only with explicit opt-in", () => {
    const fx = makeFixture("export const order = 2;\n");
    try {
      unlinkSync(join(fx.bundleDir, "bundle.sig.json"));
      expect(() => loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256)).toThrow("unsigned bundle rejected");
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "1", () => {
        const loaded = loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256);
        expect(Object.getOwnPropertyDescriptor(loaded, "bundle_unsigned")?.value).toBe(true);
      });
    } finally {
      rmSync(fx.stateDir, { recursive: true, force: true });
    }
  });

  test("wrong pinned public key is rejected even with a valid signature", () => {
    const fx = makeFixture("export const order = 3;\n");
    try {
      const other = generateEd25519KeyPairSync();
      withEnv("CAPCLI_BUNDLE_PUBKEY", other.publicKeyBase64, () => {
        expect(() => loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256)).toThrow("unpinned key");
      });
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "1", () => {
        withEnv("CAPCLI_BUNDLE_PUBKEY", other.publicKeyBase64, () => {
          expect(() => loadStagedBundle(fx.bundlesDir, fx.staged.bundle_sha256)).toThrow("unpinned key");
        });
      });
    } finally {
      rmSync(fx.stateDir, { recursive: true, force: true });
    }
  });
});
