import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, type VaultRef } from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import { planTurnFaultCore } from "../src/dispatch-commit.core.js";
import { assertNoVaultLeak, findVaultLeakCore, redactVaultLiteralsCore } from "../src/secret-leak.core.js";
import type { SignalRow } from "../src/store.types.js";
import { createVaultCacheCore } from "../src/vault-policy.core.js";
import { resolveVaultSecrets, writeVaultSecret } from "../src/vault.wire.js";

const vaultCache = createVaultCacheCore();
const isWin32 = process.platform === "win32";

const roots: string[] = [];
const ref = (path: string): VaultRef => `vault://${path}`;
const makeStateDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-vault-"));
  roots.push(dir);
  return dir;
};
const keyB64 = (fill: number): string => Buffer.from(new Uint8Array(32).fill(fill)).toString("base64");

const withEnv = (values: Readonly<Record<string, string | undefined>>, fn: () => void): void => {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const syncErrorCode = <T>(fn: () => T): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("vault encryption at rest", () => {
  test("aes256gcm write is encrypted, resolves, and tamper or swap fails closed", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(7), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("api/key"), "super-secret-value-123", { backend: "aes256gcm" }, vaultCache);
      writeVaultSecret(stateDir, ref("api/other"), "other-secret-value-456", { backend: "aes256gcm" }, vaultCache);
      const raw = readFileSync(join(stateDir, "private/vault/api/key"));
      expect(new TextDecoder().decode(raw).includes("super-secret-value-123")).toBe(false);
      expect(new TextDecoder().decode(raw.subarray(0, 8))).toBe("CAPVLT01");
      expect(resolveVaultSecrets([ref("api/key")], stateDir, {}, vaultCache)["vault://api/key"]).toBe("super-secret-value-123");
      const other = readFileSync(join(stateDir, "private/vault/api/other"));
      writeFileSync(join(stateDir, "private/vault/api/key"), other);
      expect(syncErrorCode(() => resolveVaultSecrets([ref("api/key")], stateDir, {}, vaultCache))).toBe(DiagCode.E_SCHEMA_DRIFT);
      const tampered = new Uint8Array(other);
      tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 1;
      writeFileSync(join(stateDir, "private/vault/api/other"), tampered);
      expect(syncErrorCode(() => resolveVaultSecrets([ref("api/other")], stateDir, {}, vaultCache))).toBe(DiagCode.E_SCHEMA_DRIFT);
    });
  });

  test("encrypted secret with no key or wrong key is a hard error with no plaintext fallback", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(3), CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("token"), "encrypted-token-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("token")], stateDir, {}, vaultCache))).toBe(DiagCode.E_MISSING_SECRET);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(9), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("token")], stateDir, {}, vaultCache))).toBe(DiagCode.E_MISSING_SECRET);
    });
  });

  test("plaintext backend reads plaintext; aes256gcm rejects a plaintext file without rewriting it", () => {
    const stateDir = makeStateDir();
    mkdirSync(join(stateDir, "private/vault"), { recursive: true });
    writeFileSync(join(stateDir, "private/vault/plain"), "plaintext-secret\n", { mode: 0o600 });
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(resolveVaultSecrets([ref("plain")], stateDir, { backend: "plaintext" }, vaultCache)["vault://plain"]).toBe("plaintext-secret");
      expect(existsSync(join(stateDir, "private/vault/.legacy-plaintext"))).toBe(false);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(5), CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("plain")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_SCHEMA_DRIFT,
      );
      expect(readFileSync(join(stateDir, "private/vault/plain"), "utf8")).toBe("plaintext-secret\n");
    });
  });

  test("previous key decrypts during rotation and new writes use the current key", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(1), CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("rot"), "rotation-secret-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: keyB64(1), CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(resolveVaultSecrets([ref("rot")], stateDir, {}, vaultCache)["vault://rot"]).toBe("rotation-secret-value");
      writeVaultSecret(stateDir, ref("rot"), "rotated-secret-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(resolveVaultSecrets([ref("rot")], stateDir, {}, vaultCache)["vault://rot"]).toBe("rotated-secret-value");
    });
  });

  test("key file POSIX mode 0600 is enforced and cache revalidates changed files", () => {
    const stateDir = makeStateDir();
    mkdirSync(join(stateDir, "private/keys"), { recursive: true });
    const keyPath = join(stateDir, "private/keys/vault.key");
    writeFileSync(keyPath, keyB64(11), { mode: 0o644 });
    chmodSync(keyPath, 0o644);
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: "aes256gcm" }, () => {
      if (!isWin32) {
        expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "key-file-secret-value", {}, vaultCache))).toBe(
          DiagCode.E_PERMISSION_DENIED,
        );
        chmodSync(keyPath, 0o600);
      }
      writeVaultSecret(stateDir, ref("k"), "key-file-secret-value", {}, vaultCache);
      expect(resolveVaultSecrets([ref("k")], stateDir, {}, vaultCache)["vault://k"]).toBe("key-file-secret-value");
      writeVaultSecret(stateDir, ref("k"), "key-file-secret-v2", {}, vaultCache);
      expect(resolveVaultSecrets([ref("k")], stateDir, {}, vaultCache)["vault://k"]).toBe("key-file-secret-v2");
    });
  });

  test("only the injective env key resolves; non-injective env names are ignored", () => {
    const stateDir = makeStateDir();
    const primary = `CAPCLI_SECRET_V2_${Buffer.from("api/key", "utf8").toString("hex").toUpperCase()}`;
    const primaryDash = `CAPCLI_SECRET_V2_${Buffer.from("api-key", "utf8").toString("hex").toUpperCase()}`;
    withEnv(
      {
        [primary]: "primary-env-secret",
        [primaryDash]: "dash-env-secret",
        CAPCLI_SECRET_API_KEY: "ignored-env-secret",
        CAPCLI_VAULT_KEY: undefined,
      },
      () => {
        expect(resolveVaultSecrets([ref("api/key")], stateDir, {}, vaultCache)["vault://api/key"]).toBe("primary-env-secret");
        expect(resolveVaultSecrets([ref("api-key")], stateDir, {}, vaultCache)["vault://api-key"]).toBe("dash-env-secret");
      },
    );
    withEnv({ [primary]: undefined, CAPCLI_SECRET_API_KEY: "ignored-env-secret", CAPCLI_VAULT_KEY: undefined }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("api/key")], stateDir, {}, vaultCache))).toBe(DiagCode.E_MISSING_SECRET);
    });
  });
});

describe("privacy leak forms", () => {
  const secret = "s3cr3t+/= value&<>\"'é";
  const bytes = new TextEncoder().encode(secret);
  const utf16 = new Uint8Array(secret.length * 2);
  for (let i = 0; i < secret.length; i += 1) {
    utf16[i * 2] = secret.charCodeAt(i) & 0xff;
    utf16[i * 2 + 1] = secret.charCodeAt(i) >> 8;
  }
  const forms: readonly (readonly [string, string])[] = [
    ["raw", secret],
    ["hex", Buffer.from(bytes).toString("hex")],
    ["hex upper", Buffer.from(bytes).toString("hex").toUpperCase()],
    ["base64", Buffer.from(bytes).toString("base64")],
    ["base64url", Buffer.from(bytes).toString("base64url")],
    ["url", encodeURIComponent(secret)],
    ["form", new URLSearchParams([["x", secret]]).toString().slice(2)],
    ["unicode", [...secret].map((char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`).join("")],
    ["unicode upper", [...secret].map((char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0").toUpperCase()}`).join("")],
    ["html decimal", [...secret].map((char) => `&#${char.codePointAt(0) ?? 0};`).join("")],
    ["html hex", [...secret].map((char) => `&#x${(char.codePointAt(0) ?? 0).toString(16)};`).join("")],
    ["utf16 hex", Buffer.from(utf16).toString("hex")],
    ["utf16 base64", Buffer.from(utf16).toString("base64")],
  ];

  test("encoded leak matrix is detected high-confidence", () => {
    for (const [label, form] of forms) {
      const match = findVaultLeakCore(`prefix ${form} suffix`, [secret]);
      expect(`${label}:${match?.confidence ?? "none"}`).toBe(`${label}:high`);
    }
  });

  test("offset base64 alignments are detected inside a larger blob", () => {
    for (const prefix of ["A", "AB"]) {
      const blob = Buffer.from(new TextEncoder().encode(`${prefix}${secret}tail`)).toString("base64");
      expect(findVaultLeakCore(blob, [secret])?.kind).toBe("base64_offset");
    }
  });

  test("common short secret echo is low-confidence, fails, and does not revoke", () => {
    const common = "password123";
    expect(findVaultLeakCore(`echo ${common}`, [common])).toEqual({ kind: "raw", confidence: "low" });
    expect(syncErrorCode(() => assertNoVaultLeak(`echo ${common}`, [common]))).toBe(DiagCode.E_SECRET_LEAK);
    const signal: SignalRow = {
      id: "sig_1",
      target: "cell.go",
      partition_key: null,
      target_cell: "cell",
      payload_ref: "payload://p",
      permit_id: "perm_1",
      root_id: "perm_root",
      scope_key: "s1",
      corr_id: "corr_1",
      causation_id: null,
      cancel_key: null,
      deliver_at: 1_000,
      idempotency_key: "idem_1",
      priority: "WORK",
      schema_ver: 1,
      precondition_json: null,
      taint: "clean",
      status: "leased",
      leased_until: null,
      attempts: 1,
      audit_meta_json: null,
    };
    const lowPlan = planTurnFaultCore({
      signal,
      errorCode: DiagCode.E_SECRET_LEAK,
      culprit: "cell",
      reason: "vault secret detected in payload (confidence=low kind=raw)",
      nowMs: 2_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      hmac: hmacSha256Hex,
    });
    expect(lowPlan.revokePermitId).toBe(null);
    expect(lowPlan.pauseEngineDispatch).toBe(false);
    const highPlan = planTurnFaultCore({
      signal,
      errorCode: DiagCode.E_SECRET_LEAK,
      culprit: "cell",
      reason: "vault secret detected in payload (confidence=high kind=hex)",
      nowMs: 2_000,
      durationMs: 1,
      maxAttempts: 3,
      budgetDebited: true,
      hmac: hmacSha256Hex,
    });
    expect(highPlan.revokePermitId).toBe("perm_1");
    expect(highPlan.pauseEngineDispatch).toBe(true);
  });

  test("redaction removes raw and encoded forms", () => {
    const encoded = Buffer.from(bytes).toString("base64");
    const redacted = redactVaultLiteralsCore(`a ${secret} b ${encoded} c`, [secret]);
    expect(redacted.text).toBe("a [REDACTED] b [REDACTED] c");
    expect(redacted.match?.confidence).toBe("high");
  });
});
