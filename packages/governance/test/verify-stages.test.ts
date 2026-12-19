import { describe, expect, test } from "bun:test";
import type { RegistryJson, VerifyStageName, VerifyStageResult } from "@capcli/protocol";
import { DIAGNOSTIC_CODES } from "@capcli/protocol";
import { assembleVerifyReportCore, assertViewTenantIsolationCore } from "../src/verify.core";

// Type-level fact: this annotation only compiles when every canonical stage
// name is a member of the VerifyStageName union. Renames or union drift break
// the build instead of silently duplicating stages.
const CANONICAL_STAGES: readonly VerifyStageName[] = [
  "ast_purity",
  "compile",
  "determinism",
  "resources",
  "view_proof",
  "view_isolation",
  "snapshot",
  "scenarios",
  "surface_golden",
];

const stageResult = (stage: VerifyStageName, i: number): VerifyStageResult => ({
  stage,
  ok: true,
  duration_ms: i,
  diagnostics: [],
});

const staged = {
  bundle_sha256: "ab".repeat(32),
  bundle_dir: "/tmp/bundle",
  registry: {
    bundle_sha256: "ab".repeat(32),
    cells: {},
    views: {},
    resources: {},
  } satisfies RegistryJson,
  contracts_dts: "",
  cell_js_files: {},
  vault_refs: [],
};

describe("verify stage names", () => {
  test("canonical stage list has exactly 9 unique names", () => {
    expect(CANONICAL_STAGES.length).toBe(9);
    expect(new Set(CANONICAL_STAGES).size).toBe(9);
  });

  test("no legacy duplicate stage names remain", () => {
    const names: readonly string[] = CANONICAL_STAGES;
    for (const legacy of ["compile_ast", "views"]) {
      expect(names.includes(legacy)).toBeFalse();
    }
  });

  test("report assembly preserves the canonical stage order", () => {
    const report = assembleVerifyReportCore(staged, CANONICAL_STAGES.map(stageResult));
    expect(report.stages.map((s) => s.stage)).toEqual([...CANONICAL_STAGES]);
    expect(report.ok).toBeTrue();
  });

  test("failed stages flip the report verdict", () => {
    const failing = CANONICAL_STAGES.map(stageResult).map((s) => (s.stage === "compile" ? { ...s, ok: false } : s));
    expect(assembleVerifyReportCore(staged, failing).ok).toBeFalse();
  });

  test("empty DB view isolation does not emit a bogus failure diagnostic", () => {
    expect(assertViewTenantIsolationCore("empty_v", [], [])).toEqual([]);
  });

  test("DIAGNOSTIC_CODES lookup matches array values, not object keys", () => {
    expect(DIAGNOSTIC_CODES.some((c) => c === "E_VERIFY_SCENARIO")).toBeTrue();
  });
});
