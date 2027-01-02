import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretLeakError, hexOfBytesCore, leakConfidenceOfErrorCore, leakKindOfErrorCore, utf8Bytes } from "@capcli/protocol";
import { createIoVaultContext, handleVaultMethod, vaultScanText } from "../src/server.wire.js";
import { assertNoVaultLeak, findVaultLeak, redactVaultFormsCore } from "../src/vault.core.js";
import { createVaultCacheCore } from "../src/vault.core.js";
import {
  buildSecretLeakForms,
  leakFormsListOf,
  leakFormsOf,
  reloadVaultCache,
  resolveVaultSecrets,
  writeVaultSecret,
} from "../src/vault.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-leak-cache-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const formsOf = (...secrets: readonly string[]) => secrets.map(buildSecretLeakForms);
const hexOf = (secret: string): string => hexOfBytesCore(utf8Bytes(secret));

describe("secret leak form cache", () => {
  test("leakFormsOf builds once per secret value and returns the identical bundle", () => {
    const cache = new Map();
    const first = leakFormsOf(cache, "cache-secret-value-1");
    const second = leakFormsOf(cache, "cache-secret-value-1");
    expect(second).toBe(first);
    expect(second.forms).toBe(first.forms);
    expect(cache.size).toBe(1);
    const other = leakFormsOf(cache, "cache-secret-value-2");
    expect(other).not.toBe(first);
    expect(cache.size).toBe(2);
    const listed = leakFormsListOf(cache, ["cache-secret-value-1", "cache-secret-value-1", "cache-secret-value-2"]);
    expect(listed).toEqual([first, other]);
    expect(cache.size).toBe(2);
  });

  test("form set is the known encoding kinds only, deduped", () => {
    const bundle = buildSecretLeakForms('Ab3+/= xY9<>"&é漢字zz!!');
    expect(bundle.forms).toHaveLength(21);
    expect([...new Set(bundle.forms.map((form) => form.kind))].sort()).toEqual([
      "base64",
      "base64_offset",
      "base64url",
      "form_encoded",
      "hex",
      "html_entity",
      "json_escaped",
      "raw",
      "reversed",
      "unicode_escaped",
      "url_encoded",
      "utf16le_base64",
      "utf16le_hex",
    ]);
    expect(new Set(bundle.forms.map((form) => form.text)).size).toBe(bundle.forms.length);
  });

  test("VaultCache precomputes on resolve, scan reuses identity, reload rebuilds, secret_set evicts stale forms", async () => {
    const dir = makeDir();
    const cache = createVaultCacheCore();
    writeVaultSecret(dir, "vault://probe/key", "first-secret-value-123", { backend: "plaintext" }, cache);
    expect(cache.leakForms.size).toBe(0);
    resolveVaultSecrets(["vault://probe/key"], dir, { backend: "plaintext" }, cache);
    expect(cache.leakForms.size).toBe(1);
    const resolved = [...cache.leakForms.values()][0];
    const ctx = createIoVaultContext({ state_dir: dir, backend: "plaintext", vaultRefs: () => ["vault://probe/key"], cache });
    expect(vaultScanText(ctx, "echo first-secret-value-123 done").leaked).toBe(true);
    expect(vaultScanText(ctx, "clean").leaked).toBe(false);
    expect(cache.leakForms.size).toBe(1);
    expect([...cache.leakForms.values()][0]).toBe(resolved);
    reloadVaultCache(["vault://probe/key"], dir, { backend: "plaintext" }, cache);
    expect(cache.leakForms.size).toBe(1);
    expect([...cache.leakForms.values()][0]).not.toBe(resolved);
    await handleVaultMethod(ctx, "vault.secret_set", { vault_ref: "vault://probe/key", secret: "second-secret-value-456" });
    expect(cache.leakForms.size).toBe(0);
    expect(vaultScanText(ctx, "echo first-secret-value-123 done").leaked).toBe(false);
    expect(vaultScanText(ctx, "echo second-secret-value-456 done").leaked).toBe(true);
    expect([...cache.leakForms.values()].map((bundle) => bundle.secret)).toEqual(["second-secret-value-456"]);
  });
});

describe("secret leak length and confidence boundaries", () => {
  test("empty secret never matches; one-char secret matches raw anywhere outside contextual mode", () => {
    expect(buildSecretLeakForms("").forms).toEqual([]);
    expect(findVaultLeak("anything", formsOf(""))).toBe(null);
    expect(() => assertNoVaultLeak("anything", formsOf(""))).not.toThrow();
    expect(redactVaultFormsCore("anything", formsOf(""))).toEqual({ text: "anything", match: null });
    expect(findVaultLeak("xyz", formsOf("x"))).toEqual({ kind: "raw", confidence: "low" });
    expect(findVaultLeak("xyz", formsOf("x"), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak("x", formsOf("x"), { shortSecrets: "contextual" })).toEqual({ kind: "raw", confidence: "low" });
  });

  test("short-secret boundary at 8: encoded forms scan anywhere only from 8 chars, contextual below", () => {
    const seven = "abcdefg";
    const eight = "abcdefgh";
    expect(findVaultLeak(`x${hexOf(seven)}y`, formsOf(seven))).toEqual({ kind: "hex", confidence: "low" });
    expect(findVaultLeak(`x${hexOf(eight)}y`, formsOf(eight))).toEqual({ kind: "hex", confidence: "high" });
    expect(findVaultLeak(`x ${hexOf(seven)} y`, formsOf(seven), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak(`{"id":"${seven}"}`, formsOf(seven), { shortSecrets: "contextual" })).toBe(null);
    expect(findVaultLeak(`{"id":"${eight}"}`, formsOf(eight), { shortSecrets: "contextual" })).toEqual({
      kind: "raw",
      confidence: "low",
    });
    expect(findVaultLeak(`x ${eight} y`, formsOf(eight))).toEqual({ kind: "raw", confidence: "low" });
    expect(findVaultLeak(`x ${[...eight].reverse().join("")} y`, formsOf(eight))).toEqual({ kind: "reversed", confidence: "low" });
  });

  test("high-confidence boundary at 16 for raw, reversed, and split", () => {
    const fifteen = "abcdefghijklmno";
    const sixteen = "abcdefghijklmnop";
    expect(findVaultLeak(`x ${fifteen} y`, formsOf(fifteen))).toEqual({ kind: "raw", confidence: "low" });
    expect(findVaultLeak(`x ${sixteen} y`, formsOf(sixteen))).toEqual({ kind: "raw", confidence: "high" });
    expect(findVaultLeak(`x ${[...fifteen].reverse().join("")} y`, formsOf(fifteen))).toEqual({
      kind: "reversed",
      confidence: "low",
    });
    expect(findVaultLeak(`x ${[...sixteen].reverse().join("")} y`, formsOf(sixteen))).toEqual({
      kind: "reversed",
      confidence: "high",
    });
    expect(findVaultLeak([...fifteen].join("-"), formsOf(fifteen))).toEqual({ kind: "split", confidence: "low" });
    expect(findVaultLeak([...sixteen].join("-"), formsOf(sixteen))).toEqual({ kind: "split", confidence: "high" });
  });

  test("whitespace-wrapped encoded form is high confidence even below 8 chars", () => {
    const seven = "abcdefg";
    const hex = hexOf(seven);
    const wrapped = `${hex.slice(0, 6)} ${hex.slice(6)}`;
    expect(findVaultLeak(wrapped, formsOf(seven))).toEqual({ kind: "hex", confidence: "high" });
  });
});

describe("assertNoVaultLeak typed carrier", () => {
  test("low and high matches carry typed confidence and kind, prose carries neither", () => {
    const lowSecret = "hunter2pass";
    let low: unknown;
    try {
      assertNoVaultLeak(`echo ${lowSecret} done`, formsOf(lowSecret));
    } catch (err) {
      low = err;
    }
    expect(low).toBeInstanceOf(SecretLeakError);
    expect(leakConfidenceOfErrorCore(low)).toBe("low");
    expect(leakKindOfErrorCore(low)).toBe("raw");
    expect(low instanceof Error ? low.message : "").not.toContain("confidence=");
    const highSecret = "high-confidence-secret-123456";
    let high: unknown;
    try {
      assertNoVaultLeak(`echo ${highSecret} done`, formsOf(highSecret));
    } catch (err) {
      high = err;
    }
    expect(high).toBeInstanceOf(SecretLeakError);
    expect(leakConfidenceOfErrorCore(high)).toBe("high");
    expect(leakKindOfErrorCore(high)).toBe("raw");
  });
});
