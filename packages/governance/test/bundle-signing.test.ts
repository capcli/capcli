import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStagedBundle, signStagedBundle, verifyHydratedBundleDir, verifyStagedBundleSignature } from "@capcli/engine";
import {
  DiagCode,
  type JcsObject,
  type RuntimeEnv,
  type StagedBundleArtifact,
  canonicalizeJcs,
  isJcsObject,
  parseJcs,
  parseSystemManifest,
} from "@capcli/protocol";
import { generateEd25519KeyPairSync } from "@capcli/runtime";
import { buildBundleMetadata, materializeStagedBundle } from "../src/bundle.wire.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";

const enc = new TextEncoder();
const IS_WIN32 = process.platform === "win32";
const expectSigningKeyMode = (keyPath: string): void => {
  const mode = statSync(keyPath).mode & 0o777;
  if (IS_WIN32) expect(mode & 0o200).not.toBe(0);
  else expect(mode).toBe(0o600);
};

const writeSigningKey = (stateDir: string): void => {
  const keyPath = join(stateDir, "private", "keys", "bundle-signing.key");
  mkdirSync(join(stateDir, "private", "keys"), { recursive: true });
  writeFileSync(keyPath, generateEd25519KeyPairSync().privateKeyPem, { mode: 0o600 });
};

const loadBundle = (bundlesDir: string, sha: string, env: RuntimeEnv = "dev") => loadStagedBundle(bundlesDir, sha, env);
const VIEW_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

interface Fixture {
  readonly state_dir: string;
  readonly bundles_dir: string;
  readonly staged: StagedBundleArtifact;
  readonly bundle_dir: string;
}

const makeFixture = (cellJs: string): Fixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "capcli-bundle-sign-"));
  writeSigningKey(stateDir);
  const bundlesDir = join(stateDir, "public", "bundles");
  const views = { v_signals: proveViewEntryWithRefsCore("v_signals", VIEW_SQL, {}).entry };
  const staged = buildBundleMetadata({
    archive: { entries: [{ path: "cells/order.ts", bytes: enc.encode(cellJs) }] },
    bundle_dir: bundlesDir,
    system_manifest: parseSystemManifest(null),
    cells: {},
    views: views,
    resources: {},
    external_views: {},
    cell_js_files: { "cells/order.js": enc.encode(cellJs), "views/v_signals.sql": enc.encode(VIEW_SQL) },
    vault_refs: [],
  });
  materializeStagedBundle(bundlesDir, staged, "dev");
  return { state_dir: stateDir, bundles_dir: bundlesDir, staged, bundle_dir: join(bundlesDir, staged.bundle_sha256) };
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

const errorInfo = <T>(fn: () => T): { readonly code: string; readonly remedy: string } => {
  try {
    fn();
    return { code: "NO_ERROR", remedy: "" };
  } catch (err) {
    const diagnostic: object | undefined = err instanceof Error ? Object.getOwnPropertyDescriptor(err, "diagnostic")?.value : undefined;
    if (typeof diagnostic === "object" && diagnostic !== null) {
      return {
        code: String(Object.getOwnPropertyDescriptor(diagnostic, "code")?.value ?? "UNKNOWN"),
        remedy: String(Object.getOwnPropertyDescriptor(diagnostic, "remedy")?.value ?? ""),
      };
    }
    return { code: "RAW", remedy: err instanceof Error ? err.message : String(err) };
  }
};

describe("bundle signing", () => {
  test("materialize signs with a local key (0600 on POSIX) and staged load verifies", () => {
    const fx = makeFixture("export const order = 1;\n");
    try {
      expect(existsSync(join(fx.bundle_dir, "bundle.sig.json"))).toBe(true);
      const keyPath = join(fx.state_dir, "private", "keys", "bundle-signing.key");
      expectSigningKeyMode(keyPath);
      const loaded = loadBundle(fx.bundles_dir, fx.staged.bundle_sha256);
      expect(loaded.bundle_sha256).toBe(fx.staged.bundle_sha256);
      expect(Object.getOwnPropertyDescriptor(loaded, "bundle_unsigned")?.value).toBe(false);
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("flipping a cell JS byte is rejected and the tampered cell never executes", () => {
    const markerDir = mkdtempSync(join(tmpdir(), "capcli-bundle-marker-"));
    const marker = join(markerDir, "executed.txt");
    const fx = makeFixture(`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`);
    try {
      flipByte(join(fx.bundle_dir, "cells", "order.js"));
      expect(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).toThrow("bundle signature");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(markerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("flipping registry, contracts, manifest, or signature bytes is rejected", () => {
    const cases: readonly { readonly label: string; readonly mutate: (fx: Fixture) => void }[] = [
      {
        label: "registry",
        mutate: (fx) => {
          const path = join(fx.bundle_dir, "registry.json");
          writeFileSync(path, readFileSync(path, "utf8").replace('"timeout_ms":10000', '"timeout_ms":10001'));
        },
      },
      { label: "contracts", mutate: (fx) => flipByte(join(fx.bundle_dir, "contracts.d.ts")) },
      { label: "view sql", mutate: (fx) => flipByte(join(fx.bundle_dir, "views", "v_signals.sql")) },
      {
        label: "manifest",
        mutate: (fx) => {
          const path = join(fx.bundle_dir, "bundle.sig.json");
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
          const path = join(fx.bundle_dir, "bundle.sig.json");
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
        expect(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).toThrow("bundle signature");
      } finally {
        rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  test("swapping cell files between bundles is rejected", () => {
    const a = makeFixture("export const order = 'a';\n");
    const b = makeFixture("export const order = 'b';\n");
    try {
      const aCell = readFileSync(join(a.bundle_dir, "cells", "order.js"));
      const bCell = readFileSync(join(b.bundle_dir, "cells", "order.js"));
      writeFileSync(join(a.bundle_dir, "cells", "order.js"), bCell);
      writeFileSync(join(b.bundle_dir, "cells", "order.js"), aCell);
      expect(() => loadBundle(a.bundles_dir, a.staged.bundle_sha256)).toThrow("bundle signature");
      expect(() => loadBundle(b.bundles_dir, b.staged.bundle_sha256)).toThrow("bundle signature");
    } finally {
      rmSync(a.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(b.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unsigned bundle is rejected by default and accepted only with explicit opt-in", () => {
    const fx = makeFixture("export const order = 2;\n");
    try {
      unlinkSync(join(fx.bundle_dir, "bundle.sig.json"));
      expect(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).toThrow("unsigned bundle rejected");
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "1", () => {
        const loaded = loadBundle(fx.bundles_dir, fx.staged.bundle_sha256);
        expect(Object.getOwnPropertyDescriptor(loaded, "bundle_unsigned")?.value).toBe(true);
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("wrong pinned public key is rejected even with a valid signature", () => {
    const fx = makeFixture("export const order = 3;\n");
    try {
      const other = generateEd25519KeyPairSync();
      withEnv("CAPCLI_BUNDLE_PUBKEY", other.publicKeyBase64, () => {
        expect(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).toThrow("unpinned key");
      });
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "1", () => {
        withEnv("CAPCLI_BUNDLE_PUBKEY", other.publicKeyBase64, () => {
          expect(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).toThrow("unpinned key");
        });
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("bundle signing key custody and closed schema", () => {
  test("signing key mode 0600 or stricter is enforced on POSIX; synthetic 0666 never bricks Windows", () => {
    if (IS_WIN32) {
      const fx = makeFixture("export const order = 4;\n");
      try {
        const keyPath = join(fx.state_dir, "private", "keys", "bundle-signing.key");
        chmodSync(keyPath, 0o666);
        expectSigningKeyMode(keyPath);
        expect(loadBundle(fx.bundles_dir, fx.staged.bundle_sha256).bundle_sha256).toBe(fx.staged.bundle_sha256);
        expect(signStagedBundle(fx.state_dir, fx.staged, "dev").length).toBeGreaterThan(0);
        const alt = join(fx.state_dir, "alt-signing.key");
        writeFileSync(alt, readFileSync(keyPath));
        chmodSync(alt, 0o666);
        withEnv("CAPCLI_BUNDLE_SIGNING_KEY", alt, () => {
          expect(loadBundle(fx.bundles_dir, fx.staged.bundle_sha256).bundle_sha256).toBe(fx.staged.bundle_sha256);
          expect(signStagedBundle(fx.state_dir, fx.staged, "dev").length).toBeGreaterThan(0);
        });
      } finally {
        rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
      return;
    }
    for (const mode of [0o644, 0o666, 0o640]) {
      const fx = makeFixture("export const order = 4;\n");
      try {
        const keyPath = join(fx.state_dir, "private", "keys", "bundle-signing.key");
        chmodSync(keyPath, mode);
        expect(errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).code).toBe(DiagCode.E_PERMISSION_DENIED);
        expect(errorInfo(() => signStagedBundle(fx.state_dir, fx.staged, "dev")).code).toBe(DiagCode.E_PERMISSION_DENIED);
        chmodSync(keyPath, 0o400);
        expect(loadBundle(fx.bundles_dir, fx.staged.bundle_sha256).bundle_sha256).toBe(fx.staged.bundle_sha256);
        expect(signStagedBundle(fx.state_dir, fx.staged, "dev").length).toBeGreaterThan(0);
      } finally {
        rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
    const fx = makeFixture("export const order = 5;\n");
    try {
      const alt = join(fx.state_dir, "alt-signing.key");
      writeFileSync(alt, readFileSync(join(fx.state_dir, "private", "keys", "bundle-signing.key")));
      chmodSync(alt, 0o666);
      withEnv("CAPCLI_BUNDLE_SIGNING_KEY", alt, () => {
        expect(errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).code).toBe(DiagCode.E_PERMISSION_DENIED);
        expect(errorInfo(() => signStagedBundle(fx.state_dir, fx.staged, "dev")).code).toBe(DiagCode.E_PERMISSION_DENIED);
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unknown fields in bundle.sig.json, manifest, and file entries are rejected", () => {
    const mutateSig = (label: string, sig: JcsObject): JcsObject => {
      if (label === "top") return { ...sig, evil: 1 };
      const manifest = sig["manifest"];
      if (!isJcsObject(manifest)) return sig;
      if (label === "manifest") return { ...sig, manifest: { ...manifest, evil: 1 } };
      const files = manifest["files"];
      if (!Array.isArray(files)) return sig;
      return {
        ...sig,
        manifest: {
          ...manifest,
          files: files.map((f, i) => (i === 0 && isJcsObject(f) ? { ...f, evil: 1 } : f)),
        },
      };
    };
    for (const label of ["top", "manifest", "file entry"]) {
      const fx = makeFixture("export const order = 6;\n");
      try {
        const path = join(fx.bundle_dir, "bundle.sig.json");
        const sig = parseJcs(readFileSync(path, "utf8"));
        if (!isJcsObject(sig)) throw new Error("sig fixture must be object");
        writeFileSync(path, JSON.stringify(mutateSig(label, sig)));
        const info = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
        expect(`${label}:${info.code}`).toBe(`${label}:E_CONTRACT_VIOLATION`);
        expect(info.remedy.includes("unknown")).toBe(true);
        expect(info.remedy.includes('"evil"')).toBe(true);
      } finally {
        rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  test("empty bundle env vars are typed errors, never unset", () => {
    const fx = makeFixture("export const order = 7;\n");
    try {
      for (const name of ["CAPCLI_BUNDLE_PUBKEY", "CAPCLI_BUNDLE_SIGNING_KEY", "CAPCLI_ALLOW_UNSIGNED_BUNDLE"]) {
        withEnv(name, "", () => {
          const info = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
          expect(`${name}:${info.code}`).toBe(`${name}:E_CONTRACT_VIOLATION`);
          expect(info.remedy.includes(name)).toBe(true);
        });
      }
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "yes", () => {
        expect(errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("malformed pinned pubkey and corrupt or missing signing key are typed without library internals", () => {
    const fx = makeFixture("export const order = 8;\n");
    try {
      withEnv("CAPCLI_BUNDLE_PUBKEY", "!!!not-a-key!!!", () => {
        const info = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
        expect(info.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
        expect(info.remedy.includes("CAPCLI_BUNDLE_PUBKEY")).toBe(true);
        expect(info.remedy.includes("OPENSSL")).toBe(false);
      });
      const keyPath = join(fx.state_dir, "private", "keys", "bundle-signing.key");
      writeFileSync(keyPath, "garbage pem\n");
      chmodSync(keyPath, 0o600);
      const corrupt = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
      expect(corrupt.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(corrupt.remedy.includes("OPENSSL")).toBe(false);
      expect(errorInfo(() => signStagedBundle(fx.state_dir, fx.staged, "dev")).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      unlinkSync(keyPath);
      expect(errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256)).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      withEnv("CAPCLI_BUNDLE_SIGNING_KEY", join(fx.state_dir, "missing.key"), () => {
        const missing = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
        expect(missing.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
        expect(missing.remedy.includes("missing.key")).toBe(true);
        expect(errorInfo(() => signStagedBundle(fx.state_dir, fx.staged, "dev")).code).toBe(DiagCode.E_CONTRACT_VIOLATION);
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("unsigned bundle is refused in prod even with CAPCLI_ALLOW_UNSIGNED_BUNDLE=1", () => {
    const fx = makeFixture("export const order = 9;\n");
    try {
      mkdirSync(join(fx.state_dir, "private"), { recursive: true });
      writeFileSync(join(fx.state_dir, "private", "instance.json"), JSON.stringify({ env: "dev" }));
      unlinkSync(join(fx.bundle_dir, "bundle.sig.json"));
      withEnv("CAPCLI_ALLOW_UNSIGNED_BUNDLE", "1", () => {
        const info = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256, "prod"));
        expect(info.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
        expect(info.remedy.includes("prod")).toBe(true);
      });
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("deleted staged contracts.d.ts and registry.json name the missing file", () => {
    for (const name of ["contracts.d.ts", "registry.json"]) {
      const fx = makeFixture("export const order = 10;\n");
      try {
        unlinkSync(join(fx.bundle_dir, name));
        const info = errorInfo(() => loadBundle(fx.bundles_dir, fx.staged.bundle_sha256));
        expect(info.code).toBe(DiagCode.E_NEEDS_INPUT);
        expect(info.remedy.includes(name)).toBe(true);
      } finally {
        rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });
});

describe("canonical staged bytes are the only verified bytes", () => {
  test("disk bundle-dir files cannot override in-memory staged bytes, either direction", () => {
    const fx = makeFixture("export const order = 11;\n");
    try {
      const sigText = readFileSync(join(fx.bundle_dir, "bundle.sig.json"), "utf8");
      const signed = { ...fx.staged, bundle_sig_json: sigText };
      const registryPath = join(fx.bundle_dir, "registry.json");
      const originalRegistry = readFileSync(registryPath, "utf8");
      writeFileSync(registryPath, originalRegistry.replace('"timeout_ms":10000', '"timeout_ms":10001'));
      expect(verifyStagedBundleSignature(signed, fx.state_dir, "dev").unsigned).toBe(false);
      writeFileSync(registryPath, originalRegistry);
      const tamperedStaged = {
        ...signed,
        registry: { ...fx.staged.registry, limits: { ...fx.staged.registry.limits, timeout_ms: 10001 } },
      };
      expect(errorInfo(() => verifyStagedBundleSignature(tamperedStaged, fx.state_dir, "dev")).code).toBe(DiagCode.E_SCHEMA_DRIFT);
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("hydrated verify uses DB registry/contracts/vault_refs bytes over disk overrides", () => {
    const fx = makeFixture("export const order = 12;\n");
    try {
      const registryText = canonicalizeJcs(fx.staged.registry);
      writeFileSync(join(fx.bundle_dir, "registry.json"), registryText.replace('"timeout_ms":10000', '"timeout_ms":10001'));
      writeFileSync(join(fx.bundle_dir, "contracts.d.ts"), "export type Tampered = 1;\n");
      writeFileSync(join(fx.bundle_dir, "vault_refs.json"), '["vault://tampered"]');
      verifyHydratedBundleDir(fx.bundles_dir, fx.staged.bundle_sha256, registryText, fx.staged.contracts_dts, fx.staged.vault_refs, "dev");
      const info = errorInfo(() =>
        verifyHydratedBundleDir(
          fx.bundles_dir,
          fx.staged.bundle_sha256,
          registryText.replace('"timeout_ms":10000', '"timeout_ms":10001'),
          fx.staged.contracts_dts,
          fx.staged.vault_refs,
          "dev",
        ),
      );
      expect(info.code).toBe(DiagCode.E_SCHEMA_DRIFT);
    } finally {
      rmSync(fx.state_dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
