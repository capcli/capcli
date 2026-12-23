import { describe, expect, test } from "bun:test";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type RegistryJson } from "@capcli/protocol";
import { assertGrantableRightsCore } from "../src/rights.core.js";

const registry: RegistryJson = {
  bundle_sha256: "a".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: {},
  views: {},
  resources: {},
};

describe("permit grant rights law", () => {
  const allow = (): boolean => true;

  test("bare wildcard is root-only and rejected at grant", () => {
    expect(() => assertGrantableRightsCore(registry, ["*"], ["*"], allow)).toThrow(/bare \* is root-only/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["*"], allow)).toThrow(/bare \* is root-only/);
    expect(() => assertGrantableRightsCore(registry, ["*"], ["verify", "*"], allow)).toThrow(/bare \* is root-only/);
  });

  test("scoped wildcards remain grantable", () => {
    expect(() => assertGrantableRightsCore(registry, ["*"], ["emit:*", "view:*", "approve:*"], allow)).not.toThrow();
  });

  test("unknown and empty rights are rejected against the active registry", () => {
    expect(() => assertGrantableRightsCore(registry, ["*"], ["emit:nosuch.msg"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(registry, ["*"], ["approve:nosuch.gate"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(registry, ["*"], [""], allow)).toThrow(/invalid right/);
    expect(() => assertGrantableRightsCore(registry, ["*"], [], allow)).toThrow(/missing --rights/);
  });

  test("unknown rights are rejected pre-apply with no active or staged registry", () => {
    expect(() => assertGrantableRightsCore(null, ["*"], ["emit:nosuch.msg"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["emit:escrow_order.*"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["view:escrow_queue"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["io:stripe.create_intent"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["approve:escrow.policy"], allow)).toThrow(/unknown right/);
    expect(() => assertGrantableRightsCore(null, ["*"], ["view:resource:stripe"], allow)).toThrow(/unknown right/);
  });

  test("static bootstrap rights remain grantable pre-apply", () => {
    expect(() =>
      assertGrantableRightsCore(
        null,
        ["*"],
        ["verify", "apply", "blob:put", "emit:*", "io:*", "view:*", "approve:*", "view:inbox", "view:drift"],
        allow,
      ),
    ).not.toThrow();
  });

  test("unheld rights cannot be delegated", () => {
    const deny = (): boolean => false;
    expect(() => assertGrantableRightsCore(registry, ["view:inbox"], ["verify"], deny)).toThrow(/cannot delegate unheld right/);
  });
});
