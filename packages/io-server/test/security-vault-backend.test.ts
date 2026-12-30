import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, type VaultBackend, type VaultRef } from "@capcli/protocol";
import { encodeBase64 } from "@capcli/runtime";
import { assertNoVaultLeak, findVaultLeak, redactVaultLiteralsCore } from "../src/secret-leak.core.js";
import { createVaultCacheCore } from "../src/vault-policy.core.js";
import { assertVaultBackendReady, reloadVaultCache, rotateVaultSecrets } from "../src/vault.wire.js";
import { resolveVaultSecrets, resolveVaultSecretsWithSources, writeVaultSecret } from "../src/vault.wire.js";

const vaultCache = createVaultCacheCore();
const isWin32 = process.platform === "win32";

const roots: string[] = [];
const ref = (path: string): VaultRef => `vault://${path}`;
const makeStateDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-vault-backend-"));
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

describe("vault backend enforcement", () => {
  test("aes256gcm with no key or empty key never stores plaintext", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(
        syncErrorCode(() => writeVaultSecret(stateDir, ref("api/key"), "probe-secret-value", { backend: "aes256gcm" }, vaultCache)),
      ).toBe(DiagCode.E_MISSING_SECRET);
      expect(existsSync(join(stateDir, "private/vault/api/key"))).toBe(false);
      expect(syncErrorCode(() => assertVaultBackendReady(stateDir, "aes256gcm"))).toBe(DiagCode.E_MISSING_SECRET);
      expect(syncErrorCode(() => reloadVaultCache([ref("api/key")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_MISSING_SECRET,
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: "", CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(
        syncErrorCode(() => writeVaultSecret(stateDir, ref("api/key"), "probe-secret-value", { backend: "aes256gcm" }, vaultCache)),
      ).toBe(DiagCode.E_CONTRACT_VIOLATION);
      expect(existsSync(join(stateDir, "private/vault/api/key"))).toBe(false);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(7), CAPCLI_VAULT_KEY_PREVIOUS: "", CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(
        syncErrorCode(() => writeVaultSecret(stateDir, ref("api/key"), "probe-secret-value", { backend: "aes256gcm" }, vaultCache)),
      ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    });
  });

  test("unknown backend is rejected typed with and without a key", () => {
    const stateDir = makeStateDir();
    const bogus: VaultBackend = JSON.parse('"bogus-backend"');
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "probe-secret-value", { backend: bogus }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(7), CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "probe-secret-value", { backend: bogus }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
      expect(existsSync(join(stateDir, "private/vault/k"))).toBe(false);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(7), CAPCLI_VAULT_BACKEND: "bogus" }, () => {
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "probe-secret-value", { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(7), CAPCLI_VAULT_BACKEND: "plaintext" }, () => {
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "probe-secret-value", { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
    withEnv({ CAPCLI_VAULT_BACKEND: "" }, () => {
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "probe-secret-value", { backend: "plaintext" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
  });

  test("explicit plaintext backend stores plaintext; env_or_host_store alias is rejected", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("plain"), "plaintext-secret-value", { backend: "plaintext" }, vaultCache);
      expect(readFileSync(join(stateDir, "private/vault/plain"), "utf8")).toBe("plaintext-secret-value");
      const alias: VaultBackend = JSON.parse('"env_or_host_store"');
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("alias"), "alias-secret-value", { backend: alias }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
      expect(existsSync(join(stateDir, "private/vault/alias"))).toBe(false);
    });
  });

  test("rotation reload re-encrypts under current key, then current key alone works", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(1), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("rot"), "rotation-secret-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: keyB64(1), CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(reloadVaultCache([ref("rot")], stateDir, { backend: "aes256gcm" }, vaultCache).reloadedCount).toBe(1);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(resolveVaultSecrets([ref("rot")], stateDir, { backend: "aes256gcm" }, vaultCache)["vault://rot"]).toBe(
        "rotation-secret-value",
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(1), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("rot")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_MISSING_SECRET,
      );
    });
  });

  test("rotateVaultSecrets re-encrypts previous-key files and skips missing refs", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(1), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("rot"), "rotation-secret-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: keyB64(1), CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(rotateVaultSecrets([ref("rot"), ref("missing")], stateDir, { backend: "aes256gcm" }, vaultCache).rotatedCount).toBe(1);
      expect(rotateVaultSecrets([ref("rot")], stateDir, { backend: "aes256gcm" }, vaultCache).rotatedCount).toBe(0);
    });
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(syncErrorCode(() => rotateVaultSecrets([], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(DiagCode.E_MISSING_SECRET);
    });
  });

  test("plaintext substitution under aes256gcm is an integrity error", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(3), CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("tok"), "real-encrypted-secret", { backend: "aes256gcm" }, vaultCache);
      writeFileSync(join(stateDir, "private/vault/tok"), "attacker-plaintext-value");
      expect(syncErrorCode(() => resolveVaultSecrets([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_SCHEMA_DRIFT,
      );
      expect(readFileSync(join(stateDir, "private/vault/tok"), "utf8")).toBe("attacker-plaintext-value");
    });
  });

  test("env secret under aes256gcm requires a vault key, env+vault_file collision is explicit, env-only reports source=env", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(4), CAPCLI_VAULT_BACKEND: undefined, CAPCLI_SECRET_V2_746F6B: undefined }, () => {
      writeVaultSecret(stateDir, ref("tok"), "vault-secret-value-1", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: undefined, CAPCLI_SECRET_V2_746F6B: "env-override-value" }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_MISSING_SECRET,
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(4), CAPCLI_VAULT_BACKEND: undefined, CAPCLI_SECRET_V2_746F6B: "env-override-value" }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
      expect(syncErrorCode(() => reloadVaultCache([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
      expect(syncErrorCode(() => writeVaultSecret(stateDir, ref("tok"), "replacement-value", { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
    const envOnlyDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(4), CAPCLI_VAULT_BACKEND: undefined, CAPCLI_SECRET_V2_746F6B: "env-only-value" }, () => {
      const resolved = resolveVaultSecretsWithSources([ref("tok")], envOnlyDir, { backend: "aes256gcm" }, vaultCache);
      expect(resolved.values["vault://tok"]).toBe("env-only-value");
      expect(resolved.sources["vault://tok"]).toBe("env");
      const reloaded = reloadVaultCache([ref("tok")], envOnlyDir, { backend: "aes256gcm" }, vaultCache);
      expect(reloaded.envSourcedRefs).toEqual(["vault://tok"]);
      expect(reloaded.backend).toBe("aes256gcm");
      expect(syncErrorCode(() => writeVaultSecret(envOnlyDir, ref("tok"), "file-value", { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(4), CAPCLI_VAULT_BACKEND: undefined, CAPCLI_SECRET_V2_746F6B: "" }, () => {
      expect(syncErrorCode(() => resolveVaultSecrets([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache))).toBe(
        DiagCode.E_MISSING_SECRET,
      );
    });
  });

  test("missing vault secret is E_MISSING_SECRET exit 6 naming the ref", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(4), CAPCLI_VAULT_BACKEND: undefined }, () => {
      let code = "NO_ERROR";
      let exitCode = 0;
      let remedy = "";
      try {
        resolveVaultSecrets([ref("nope/missing")], stateDir, { backend: "aes256gcm" }, vaultCache);
      } catch (err) {
        if (err instanceof CapcliDomainError) {
          code = err.diagnostic.code;
          exitCode = err.exitCode;
          remedy = err.diagnostic.remedy;
        }
      }
      expect(code).toBe(DiagCode.E_MISSING_SECRET);
      expect(exitCode).toBe(6);
      expect(remedy.includes("vault://nope/missing")).toBe(true);
      expect(remedy.includes("ENOENT")).toBe(false);
    });
  });

  test("vault key file formats: base64 and base64+newline accepted, hex and raw32 rejected, loose POSIX modes rejected", () => {
    const cases: readonly (readonly [string, string | Uint8Array, number, boolean])[] = [
      ["base64", keyB64(11), 0o600, true],
      ["base64 newline", `${keyB64(11)}\n`, 0o400, true],
      ["hex", Buffer.from(new Uint8Array(32).fill(11)).toString("hex"), 0o600, false],
      ["raw32", new Uint8Array(32).fill(11), 0o600, false],
      ["base64 0644", keyB64(11), 0o644, isWin32],
      ["base64 0666", keyB64(11), 0o666, isWin32],
    ];
    for (const [label, content, mode, ok] of cases) {
      const stateDir = makeStateDir();
      mkdirSync(join(stateDir, "private/keys"), { recursive: true });
      const keyPath = join(stateDir, "private/keys/vault.key");
      writeFileSync(keyPath, content);
      chmodSync(keyPath, mode);
      withEnv({ CAPCLI_VAULT_KEY: undefined, CAPCLI_VAULT_BACKEND: "aes256gcm" }, () => {
        const code = syncErrorCode(() => writeVaultSecret(stateDir, ref("k"), "key-file-secret-value", {}, vaultCache));
        expect(`${label}:${code === "NO_ERROR"}`).toBe(`${label}:${ok}`);
      });
    }
  });

  test("wrong-key remedy carries no key fingerprint", () => {
    const stateDir = makeStateDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(3), CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(stateDir, ref("tok"), "encrypted-token-value", { backend: "aes256gcm" }, vaultCache);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(9), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      let remedy = "";
      try {
        resolveVaultSecrets([ref("tok")], stateDir, { backend: "aes256gcm" }, vaultCache);
      } catch (err) {
        remedy = err instanceof CapcliDomainError ? err.diagnostic.remedy : String(err);
      }
      expect(remedy.includes("CAPCLI_VAULT_KEY_PREVIOUS")).toBe(true);
      expect(/[0-9a-f]{16}/.test(remedy)).toBe(false);
    });
  });
});

describe("privacy leak split and reversed forms", () => {
  const secret = "s3cr3t+/= value&<>\"'éXYZ-9876-long";
  const forms: readonly (readonly [string, string])[] = [
    ["reversed", [...secret].reverse().join("")],
    ["split space", `${secret.slice(0, 10)} ${secret.slice(10)}`],
    ["split json array", JSON.stringify([secret.slice(0, 12), secret.slice(12)])],
    ["zero width", [...secret].join("​")],
    ["dotted", [...secret].join(".")],
    [
      "wrapped base64",
      Buffer.from(new TextEncoder().encode(secret))
        .toString("base64")
        .replace(/(.{8})/g, "$1\n"),
    ],
    ["error message", `Error: upstream rejected token ${secret} at step 3`],
  ];

  test("reversed, split, wrapped, and error-message forms are high-confidence and revoke", () => {
    for (const [label, form] of forms) {
      const match = findVaultLeak(`prefix ${form} suffix`, [secret], { encodeBase64 });
      expect(`${label}:${match?.confidence ?? "none"}`).toBe(`${label}:high`);
      expect(syncErrorCode(() => assertNoVaultLeak(`prefix ${form} suffix`, [secret], encodeBase64))).toBe(DiagCode.E_SECRET_LEAK);
    }
  });

  test("benign substrings and partial secrets do not match", () => {
    expect(findVaultLeak("the value of things is s3cr3t-ish but not the secret", [secret], { encodeBase64 })).toBe(null);
    expect(findVaultLeak(`partial ${secret.slice(0, 16)} only`, [secret], { encodeBase64 })).toBe(null);
    expect(findVaultLeak("password1234 is a common choice", ["hunter2passphrase"], { encodeBase64 })).toBe(null);
    expect(findVaultLeak("stripe secret key rotation is scheduled", ["stripe-secret-key-123456"], { encodeBase64 })).toBe(null);
  });

  test("redaction removes reversed and split forms", () => {
    const reversed = [...secret].reverse().join("");
    const split = `${secret.slice(0, 10)} ${secret.slice(10)}`;
    const redacted = redactVaultLiteralsCore(`a ${reversed} b ${split} c`, [secret], encodeBase64);
    expect(redacted.text.includes(reversed)).toBe(false);
    expect(redacted.text.includes(secret.slice(10))).toBe(false);
    expect(redacted.match?.confidence).toBe("high");
  });
});
