import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeResourceSpecCore } from "@capcli/engine";
import type { RegistryJson, VerifyStageName, VerifyStageResult } from "@capcli/protocol";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODES,
  DiagCode,
  parseSystemManifest,
} from "@capcli/protocol";
import { loadAndBundleArtifacts } from "../src/bundle.wire.js";
import { assembleVerifyReportCore } from "../src/verify-report.core.js";
import type { StagedSourceTexts } from "../src/verify.types.js";
import { assertViewTenantIsolationCore } from "../src/view-isolation.core.js";

// Directory symlink creation needs privilege on Windows; a junction needs
// none and resolves identically for module loading. Copy is the fallback
// if even the junction is refused. Returns an unlink for the link itself
// so recursive cleanup can never traverse into the real protocol package.
const linkProtocolPackage = (stagingDir: string): (() => void) => {
  const target = join(import.meta.dir, "..", "..", "protocol");
  const dest = join(stagingDir, "node_modules", "@capcli", "protocol");
  mkdirSync(dirname(dest), { recursive: true });
  if (process.platform !== "win32") {
    symlinkSync(target, dest, "dir");
    return () => unlinkSync(dest);
  }
  try {
    symlinkSync(target, dest, "junction");
    return () => unlinkSync(dest);
  } catch {
    mkdirSync(dest, { recursive: true });
    for (const part of ["package.json", "src", "dist"]) {
      const partSrc = join(target, part);
      if (existsSync(partSrc)) cpSync(partSrc, join(dest, part), { recursive: true });
    }
    return () => undefined;
  }
};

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
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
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
    expect(DIAGNOSTIC_CODES.some((c) => c === DiagCode.E_VERIFY_SCENARIO)).toBeTrue();
  });
});

describe("duplicate cell definitions", () => {
  test("verify load rejects two entrypoints declaring the same cell id, naming both paths", async () => {
    const stagingDir = mkdtempSync(join(tmpdir(), "capcli-dup-cell-"));
    let unlinkProtocol: () => void = () => undefined;
    try {
      const cellSource = 'export default { manifest: { id: "escrow_order" }, fixtures: [], handle: () => [] };\n';
      const entryPaths = ["cells/escrow_order/index.ts", "cells/escrow_order_copy/index.ts"].map((rel) => {
        const file_path = join(stagingDir, rel);
        mkdirSync(dirname(file_path), { recursive: true });
        writeFileSync(file_path, cellSource);
        return file_path;
      });
      unlinkProtocol = linkProtocolPackage(stagingDir);
      const sources: StagedSourceTexts = {
        systemManifest: parseSystemManifest(null),
        libFileLocs: [],
        libSources: {},
        cellSources: {
          escrow_order: { file_path: entryPaths[0] ?? "", source_text: cellSource },
          escrow_order_copy: { file_path: entryPaths[1] ?? "", source_text: cellSource },
        },
        cellSupportSources: [],
        resourceSources: {},
        externalViewSources: {},
        scenarioSources: {},
        views: [],
      };
      let caught: CapcliDomainError | undefined;
      try {
        await loadAndBundleArtifacts(stagingDir, sources, undefined, decodeResourceSpecCore);
      } catch (err) {
        if (err instanceof CapcliDomainError) caught = err;
      }
      expect(caught?.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
      expect(caught?.diagnostic.remedy).toBe(
        "duplicate cell definition for escrow_order: cells/escrow_order/index.ts and cells/escrow_order_copy/index.ts",
      );
    } finally {
      expect(() => unlinkProtocol()).not.toThrow();
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("duplicate resource definitions", () => {
  test("verify load rejects two entrypoints declaring the same resource id, naming both paths", async () => {
    const stagingDir = mkdtempSync(join(tmpdir(), "capcli-dup-resource-"));
    let unlinkProtocol: () => void = () => undefined;
    try {
      const resourceSource =
        'export default { id: "stripe", http: { base_url_ref: "endpoint://stripe", auth: { type: "bearer", vault_ref: "vault://stripe_sk" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } }, operations: { charge: { method: "POST", path: "/charge", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} }, res: { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} } } }, vault_refs: ["vault://stripe_sk"] };\n';
      const entryPaths = ["resources/stripe.ts", "resources/stripe_copy.ts"].map((rel) => {
        const file_path = join(stagingDir, rel);
        mkdirSync(dirname(file_path), { recursive: true });
        writeFileSync(file_path, resourceSource);
        return file_path;
      });
      unlinkProtocol = linkProtocolPackage(stagingDir);
      const sources: StagedSourceTexts = {
        systemManifest: parseSystemManifest(null),
        libFileLocs: [],
        libSources: {},
        cellSources: {},
        cellSupportSources: [],
        resourceSources: {
          stripe: { file_path: entryPaths[0] ?? "", source_text: resourceSource },
          stripe_copy: { file_path: entryPaths[1] ?? "", source_text: resourceSource },
        },
        externalViewSources: {},
        scenarioSources: {},
        views: [],
      };
      let caught: CapcliDomainError | undefined;
      try {
        await loadAndBundleArtifacts(stagingDir, sources, undefined, decodeResourceSpecCore);
      } catch (err) {
        if (err instanceof CapcliDomainError) caught = err;
      }
      expect(caught?.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
      expect(caught?.diagnostic.remedy).toBe("duplicate resource definition for stripe: resources/stripe.ts and resources/stripe_copy.ts");
    } finally {
      expect(() => unlinkProtocol()).not.toThrow();
      rmSync(stagingDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
