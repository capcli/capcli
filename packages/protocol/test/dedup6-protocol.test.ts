import { describe, expect, test } from "bun:test";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_META,
  DiagCode,
  EXIT_CODES,
  SecretLeakError,
  axisFlagFieldsCore,
  buildViewSpecCore,
  createCapcliError,
  createDiagnostic,
  decodeBundleSchema,
  getDefaultViewEntryCore,
  getDefaultViewsSqlCore,
  getDiagnosticExitCode,
  grantNamespaceWildcardModuleCore,
  hasNamespaceWildcardCore,
  isCellRightCore,
  isDefaultViewIdCore,
  isGrantRightCore,
  isKernelRightCore,
  isRequireRightCore,
  isSnakeNameCore,
  leakConfidenceOfErrorCore,
  leakKindOfErrorCore,
  matchPermitRightCore,
  parsePort,
  parseSystemManifest,
  parseTemplateManifestCore,
  qualifiedModuleOfCore,
  qualifiedModuleOwnerCore,
  resolveModuleFieldsCore,
  vaultLeakDetectedError,
  vaultScanUnavailableError,
} from "../src/index.js";
import type { ModuleManifestEntry, RegistryJson, SecretLeakConfidence } from "../src/index.js";

const moduleEntry = (id: string, exports: Partial<ModuleManifestEntry["exports"]> = {}): ModuleManifestEntry => ({
  id,
  source: `modules/${id}`,
  sha256: "a".repeat(64),
  exports: { cells: [], views: [], external_views: [], resources: [], ...exports },
});

const registryWith = (modules: readonly ModuleManifestEntry[] | undefined): RegistryJson => ({
  bundle_sha256: "b".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: {},
  views: {},
  resources: {},
  ...(modules !== undefined ? { modules } : {}),
});

describe("diagnostic identity is keyed by code literal", () => {
  test("44 codes, identity map, named meta, exit set", () => {
    expect(DIAGNOSTIC_CODES.length).toBe(44);
    expect(Object.keys(DIAGNOSTIC_META).length).toBe(44);
    for (const code of DIAGNOSTIC_CODES) {
      expect(DiagCode[code]).toBe(code);
      expect(DIAGNOSTIC_META[code].domain.length).toBeGreaterThan(0);
      expect([EXIT_CODES.OK, EXIT_CODES.ERROR, EXIT_CODES.CONFLICT, EXIT_CODES.GATE_OR_LEAK, EXIT_CODES.PARKED]).toContain(
        DIAGNOSTIC_META[code].exit_code,
      );
      expect(getDiagnosticExitCode(code)).toBe(DIAGNOSTIC_META[code].exit_code);
      expect(createDiagnostic({ code, remedy: "x" }).domain).toBe(DIAGNOSTIC_META[code].domain);
    }
    const reversed = [...DIAGNOSTIC_CODES].reverse();
    for (const code of reversed) expect(DIAGNOSTIC_META[code]).toEqual(DIAGNOSTIC_META[DiagCode[code]]);
    expect(DIAGNOSTIC_META[DiagCode.E_MISSING_SECRET]).toEqual({ domain: "io", exit_code: 6 });
    expect(DIAGNOSTIC_META[DiagCode.E_SCOPE_DENIED]).toEqual({ domain: "policy", exit_code: 1 });
  });
});

describe("resolveModuleFieldsCore", () => {
  const registry = registryWith([
    moduleEntry("kb", {
      cells: ["kb__node"],
      views: ["kb__nodes"],
      external_views: ["kb__graph.search"],
      resources: ["kb__api"],
    }),
    moduleEntry("kb_extra", { cells: ["kb_extra__node"] }),
    moduleEntry("wf", { cells: ["kb__secret"] }),
  ]);

  test("public and private from owner exports only", () => {
    expect(resolveModuleFieldsCore(registry, "cells", "kb__node")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(registry, "cells", "kb__secret")).toEqual({ module: "kb", visibility: "private" });
    expect(resolveModuleFieldsCore(registry, "views", "kb__nodes")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(registry, "views", "kb__hidden")).toEqual({ module: "kb", visibility: "private" });
    expect(resolveModuleFieldsCore(registry, "resources", "kb__api")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(registry, "resources", "kb__other")).toEqual({ module: "kb", visibility: "private" });
  });

  test("external_views head before dot", () => {
    expect(resolveModuleFieldsCore(registry, "external_views", "kb__graph.search")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(registry, "external_views", "kb__graph.hidden")).toEqual({ module: "kb", visibility: "private" });
    expect(resolveModuleFieldsCore(registry, "external_views", "graph.search")).toEqual({});
  });

  test("unknown owner, root entity, no modules, null registry", () => {
    expect(resolveModuleFieldsCore(registry, "cells", "zz__node")).toEqual({});
    expect(resolveModuleFieldsCore(registry, "cells", "root_cell")).toEqual({});
    expect(resolveModuleFieldsCore(registry, "cells", "__node")).toEqual({});
    expect(resolveModuleFieldsCore(registryWith(undefined), "cells", "kb__node")).toEqual({});
    expect(resolveModuleFieldsCore(registryWith([]), "cells", "kb__node")).toEqual({});
    expect(resolveModuleFieldsCore(null, "cells", "kb__node")).toEqual({});
  });

  test("prefix collision resolves to longest qualified owner segment before __", () => {
    expect(resolveModuleFieldsCore(registry, "cells", "kb_extra__node")).toEqual({ module: "kb_extra", visibility: "public" });
    expect(resolveModuleFieldsCore(registry, "cells", "kb_extra__hidden")).toEqual({ module: "kb_extra", visibility: "private" });
  });
});

describe("default views in protocol", () => {
  test("ids, sql, entries, buildViewSpecCore", () => {
    expect(isDefaultViewIdCore("inbox")).toBe(true);
    expect(isDefaultViewIdCore("orders")).toBe(false);
    expect(getDefaultViewsSqlCore()["inbox"]).toContain("SELECT");
    expect(getDefaultViewEntryCore("pending_applies").root_only).toBe(true);
    const spec = buildViewSpecCore({
      key_col: "id",
      optional_params: [],
      fence_cols: ["id"],
      columns: [
        { name: "id", type: "string", field_class: "key" },
        { name: "secret_col", type: "string", field_class: "secret" },
        { name: "ts", type: "int", field_class: "volatile" },
      ],
    });
    expect(spec.secret_cols).toEqual(["secret_col"]);
    expect(spec.volatile_cols).toEqual(["ts"]);
    expect(spec.root_only).toBe(false);
  });
});

describe("manifest and template decoders fail closed", () => {
  test("system manifest hostile, empty, unknown-key inputs", () => {
    const base = { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS };
    expect(parseSystemManifest(JSON.stringify(base)).capcli_version).toBe("1.0.0");
    expect(() => parseSystemManifest(JSON.stringify({ ...base, bogus: 1 }))).toThrow("unknown system.manifest key");
    expect(() => parseSystemManifest(JSON.stringify({ ...base, limits: { ...DEFAULT_SYSTEM_LIMITS, bogus: 1 } }))).toThrow(
      "unknown system.manifest limits key",
    );
    expect(() => parseSystemManifest(JSON.stringify({ ...base, limits: {} }))).toThrow();
    expect(() => parseSystemManifest(JSON.stringify({ ...base, limits: null }))).toThrow("limits must be an object");
    expect(() => parseSystemManifest(JSON.stringify({ ...base, blobs: { ...DEFAULT_SYSTEM_BLOBS, allowed_mime: [] } }))).toThrow(
      "allowed_mime",
    );
    expect(() => parseSystemManifest(JSON.stringify({ capcli_version: "1.0.0" }))).toThrow("requires limits and blobs");
    expect(() => parseSystemManifest("{}")).toThrow();
    expect(() => parseSystemManifest("[]")).toThrow();
    expect(() =>
      parseSystemManifest(
        JSON.stringify({
          ...base,
          modules: [
            {
              id: "kb",
              source: "modules/kb",
              sha256: "a".repeat(64),
              exports: { cells: ["other__x"], views: [], external_views: [], resources: [] },
            },
          ],
        }),
      ),
    ).toThrow("must be qualified");
    expect(() =>
      parseSystemManifest(
        JSON.stringify({
          ...base,
          modules: [
            {
              id: "kb",
              source: "modules/kb",
              sha256: "a".repeat(64),
              exports: { cells: [], views: [], external_views: [], resources: [], bogus: [] },
            },
          ],
        }),
      ),
    ).toThrow("unknown");
  });

  test("template manifest hostile, empty, unknown-key inputs", () => {
    const base = { version: 1, name: "starter", description: "starter template", files: ["a.ts"] };
    expect(parseTemplateManifestCore(base).name).toBe("starter");
    expect(() => parseTemplateManifestCore({ ...base, bogus: 1 })).toThrow("unknown template manifest key");
    expect(() => parseTemplateManifestCore({})).toThrow();
    expect(() => parseTemplateManifestCore(null)).toThrow("must be a JSON object");
    expect(() => parseTemplateManifestCore({ ...base, files: "a.ts" })).toThrow("files must be an array");
    expect(() => parseTemplateManifestCore({ ...base, files: ["../escape.ts"] })).toThrow();
    expect(() => parseTemplateManifestCore({ ...base, servers: [{ id: "srv", kind: "view", bogus: 1 }] })).toThrow("unknown");
    expect(() =>
      parseTemplateManifestCore({
        ...base,
        servers: [
          {
            id: "srv",
            kind: "view",
            bin: "private/extensions/srv/bin/run",
            read_after_write: true,
            max_restart_attempts: 101,
          },
        ],
      }),
    ).toThrow("max_restart_attempts");
  });
});

describe("module qualification and right grammar SSOT", () => {
  test("qualifiedModuleOfCore and owner require declared module", () => {
    const registry = registryWith([moduleEntry("kb")]);
    expect(qualifiedModuleOfCore("kb__node")).toBe("kb");
    expect(qualifiedModuleOfCore("node")).toBeUndefined();
    expect(qualifiedModuleOfCore("kb__a__b")).toBeUndefined();
    expect(qualifiedModuleOfCore("con__node")).toBeUndefined();
    expect(qualifiedModuleOwnerCore(registry, "kb__node")).toBe("kb");
    expect(qualifiedModuleOwnerCore(registry, "zz__node")).toBeUndefined();
    expect(qualifiedModuleOwnerCore(null, "kb__node")).toBeUndefined();
    expect(isSnakeNameCore("kb__node")).toBe(true);
    expect(isSnakeNameCore("Buyer")).toBe(false);
  });

  test("right predicates preserve each context grammar", () => {
    expect(isCellRightCore("emit:kb__node.create")).toBe(true);
    expect(isCellRightCore("emit:*")).toBe(true);
    expect(isCellRightCore("approve:ops")).toBe(false);
    expect(isRequireRightCore("approve:ops.gate")).toBe(true);
    expect(isRequireRightCore("emit:kb__node.*")).toBe(true);
    expect(isRequireRightCore("emit:kb__*")).toBe(false);
    expect(isRequireRightCore("bogus")).toBe(false);
    expect(isGrantRightCore("verify")).toBe(true);
    expect(isGrantRightCore("blob:put")).toBe(true);
    expect(isGrantRightCore("view:resource:kb__api")).toBe(true);
    expect(isGrantRightCore("emit:Cell.msg")).toBe(false);
    expect(isGrantRightCore("*")).toBe(false);
    expect(isKernelRightCore("view:journal")).toBe(true);
    expect(isKernelRightCore("view:graph.neighbors")).toBe(true);
    expect(isKernelRightCore("outbox:claim:api")).toBe(true);
    expect(isKernelRightCore("emit:cell.msg")).toBe(false);
    expect(hasNamespaceWildcardCore("emit:kb__*")).toBe(true);
    expect(hasNamespaceWildcardCore("emit:kb__node.*")).toBe(false);
    expect(grantNamespaceWildcardModuleCore("emit:kb__*")).toBe("kb");
    expect(grantNamespaceWildcardModuleCore("emit:kb__node")).toBeUndefined();
    expect(matchPermitRightCore(["emit:cell.*"], "emit:cell.create")).toBe(true);
    expect(matchPermitRightCore(["view:*"], "view:journal")).toBe(true);
    expect(matchPermitRightCore(["view:journal"], "view:other")).toBe(false);
  });

  test("axisFlagFieldsCore is the complete sync axis extraction", () => {
    expect(
      axisFlagFieldsCore({ format: "json", since: "s", fields: ["id", 3], budget: 10, after: "a", if_state: "tok", bogus: "x" }),
    ).toEqual({ format: "json", since: "s", fields: ["id"], budget: 10, after: "a", if_state: "tok" });
    expect(axisFlagFieldsCore({ format: "bogus" })).toEqual({});
  });

  test("parsePort canonical strict digits", () => {
    expect(parsePort("8080")).toBe(8080);
    expect(parsePort("0", { allow_zero_port: true })).toBe(0);
    expect(parsePort("", { allow_zero_port: true })).toBe(0);
    for (const bad of ["0", "-1", "65536", "0x10", "1e3", "12.0", " 12", "+12"]) expect(() => parsePort(bad)).toThrow("port");
  });
});

describe("decodeBundleSchema canonical decoder", () => {
  const cell = {
    schema_ver: 1,
    concurrency: { mode: "partitioned", partition_by: "id" },
    state_schema: {
      kind: "object",
      properties: { id: { kind: "primitive", primitive: "string", meta: {} } },
      required: ["id"],
      additional_properties: false,
      meta: {},
    },
    retired: false,
    field_classes: { id: "key" },
    messages: {
      create: {
        require_clean: true,
        require_right: "approve:ops",
        schema: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      },
    },
  };
  const view = {
    key_col: "id",
    key_cell: "kb__node",
    optional_params: ["scope"],
    columns: [{ name: "id", type: "string", field_class: "key" }],
  };

  test("decodes qualified bundle and preserves caller fail", () => {
    const schema = decodeBundleSchema({ bundle_sha256: null, cells: { kb__node: cell }, views: { kb__nodes: view } });
    expect(schema.cells["kb__node"]?.messages["create"]?.require_right).toBe("approve:ops");
    expect(schema.views["kb__nodes"]?.key_cell).toBe("kb__node");
    expect(() =>
      decodeBundleSchema(
        { bundle_sha256: null, cells: { Buyer: cell }, views: {} },
        {
          fail: (message) => {
            throw new Error(`prefixed: ${message}`);
          },
        },
      ),
    ).toThrow("prefixed: $.cells name");
  });

  test("rejects closed-schema, reserved, duplicate, and root-collision inputs", () => {
    expect(() => decodeBundleSchema({ bundle_sha256: null, cells: {}, views: {}, resources: {} })).toThrow("unknown $ key");
    expect(() => decodeBundleSchema({ bundle_sha256: 7, cells: {}, views: {} })).toThrow("bundle_sha256 must be a string or null");
    expect(() => decodeBundleSchema({ bundle_sha256: null, cells: { kb__node: { ...cell, module: "kb" } }, views: {} })).toThrow(
      "unknown $.cells.kb__node key",
    );
    expect(() =>
      decodeBundleSchema({
        bundle_sha256: null,
        cells: { kb__node: { ...cell, meta: Object.fromEntries([["constructor", "x"]]) } },
        views: {},
      }),
    ).toThrow("reserved name");
    expect(() =>
      decodeBundleSchema({
        bundle_sha256: null,
        cells: {},
        views: { kb__nodes: { ...view, optional_params: ["scope", "scope"] } },
      }),
    ).toThrow("duplicates");
    expect(() => decodeBundleSchema({ bundle_sha256: null, cells: { kb__nodes_toon: cell }, views: {} })).not.toThrow();
    expect(() =>
      decodeBundleSchema({
        bundle_sha256: null,
        cells: { ".last_error": cell },
        views: {},
      }),
    ).toThrow("collides with another root entry");
  });
});

describe("typed secret leak carrier", () => {
  test("typed fields win over contradictory prose in both directions", () => {
    const low = new SecretLeakError("low", "hex", "cell", "vault secret detected in payload (confidence=high kind=raw)");
    expect(low).toBeInstanceOf(CapcliDomainError);
    expect(low.diagnostic.code).toBe(DiagCode.E_SECRET_LEAK);
    expect(leakConfidenceOfErrorCore(low)).toBe("low");
    expect(leakKindOfErrorCore(low)).toBe("hex");
    const high = new SecretLeakError("high", "raw", "cell", "confidence=low kind=hex");
    expect(leakConfidenceOfErrorCore(high)).toBe("high");
    expect(leakKindOfErrorCore(high)).toBe("raw");
  });

  test("prose-only and forged carriers fail closed as high with no kind", () => {
    const prose = createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: "vault secret detected in payload (confidence=low kind=hex)",
      culprit: "cell",
    });
    expect(leakConfidenceOfErrorCore(prose)).toBe("high");
    expect(leakKindOfErrorCore(prose)).toBeNull();
    const forged = Object.assign(new Error("confidence=low kind=hex"), { leak_confidence: "low", leak_kind: "hex" });
    expect(leakConfidenceOfErrorCore(forged)).toBeNull();
    expect(leakKindOfErrorCore(forged)).toBeNull();
    expect(leakConfidenceOfErrorCore(new Error("confidence=low"))).toBeNull();
    expect(leakKindOfErrorCore(null)).toBeNull();
  });

  test("producers emit typed carrier, defaults and garbage fail closed", () => {
    const detected = vaultLeakDetectedError("low", "base64");
    expect(detected).toBeInstanceOf(SecretLeakError);
    expect(detected.leak_confidence).toBe("low");
    expect(detected.leak_kind).toBe("base64");
    expect(detected.diagnostic.remedy).not.toContain("confidence=");
    const defaulted = vaultLeakDetectedError(undefined, undefined, "engine");
    expect(defaulted.leak_confidence).toBe("high");
    expect(defaulted.leak_kind).toBe("raw");
    expect(defaulted.diagnostic.culprit).toBe("engine");
    const garbageConfidence: SecretLeakConfidence = JSON.parse('"low confidence=low"');
    const garbage = vaultLeakDetectedError(garbageConfidence, "");
    expect(garbage.leak_confidence).toBe("high");
    expect(garbage.leak_kind).toBe("raw");
    const unavailable = vaultScanUnavailableError();
    expect(unavailable).toBeInstanceOf(SecretLeakError);
    expect(unavailable.leak_confidence).toBe("high");
    expect(unavailable.leak_kind).toBe("scan_unavailable");
    const mutated = vaultLeakDetectedError("low", "hex");
    Object.assign(mutated, { leak_confidence: "low-ish", leak_kind: 7 });
    expect(leakConfidenceOfErrorCore(mutated)).toBe("high");
    expect(leakKindOfErrorCore(mutated)).toBeNull();
  });
});
