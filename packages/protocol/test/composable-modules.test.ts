import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  ENTITY_VISIBILITIES,
  acceptedFlagsForVerb,
  assertModulePrefixCore,
  buildTransportCommands,
  decodeCellManifestCore,
  decodeExternalViewSpecCore,
  decodeModuleFieldsCore,
  findCliFlagSpec,
  isModuleIdCore,
  isModuleIdQualifiedCore,
  isPrivateModuleTargetCore,
  parseJcs,
  parseSystemManifest,
  parseSystemModulesCore,
  parsedCommandOfWireCore,
  renderHelpTextCore,
  resolvedViewSpecOfJcsCore,
  validateCliFlagValueCore,
  validateMcpArgsCore,
  validateTransportArgs,
} from "../src/index.js";
import type {
  BundleCellSchema,
  BundleViewSchema,
  CapsModuleEntry,
  CapsResult,
  ModuleManifestEntry,
  RegistryCellEntry,
  RegistryJson,
  RiskCard,
} from "../src/index.js";

const SHA = "a".repeat(64);

const moduleEntry = (id: string): ModuleManifestEntry => ({
  id,
  source: `modules/${id}`,
  sha256: SHA,
  exports: {
    cells: [`${id}__node`],
    views: [`${id}__item_list`],
    external_views: [`${id}__graph.impact`],
    resources: [`${id}__api`],
  },
});

const manifestWith = (modules: unknown): string =>
  JSON.stringify({
    capcli_version: "1.0.0",
    modules,
    limits: {
      timeout_ms: 10000,
      lease_ttl_ms: 30000,
      max_attempts: 3,
      max_prefetch_bytes: 1048576,
      max_call_egress_bytes: 5242880,
      max_indexes: 8,
      max_webhook_payload_bytes: 1048576,
      dedup_ttl_ms: 604800000,
      max_pending_applies: 3,
      max_journal_hot_days: 30,
    },
    blobs: { max_upload_bytes: 10485760, allowed_mime: ["application/json"], strict_blob_isolation: true },
  });

describe("module id grammar", () => {
  test("module ids are single snake_case segments without __", () => {
    for (const ok of ["kb", "wf", "knowledge_base", "a1", "kb2"]) expect(isModuleIdCore(ok)).toBe(true);
    for (const bad of ["", "kb__x", "KB", "kb-node", "kb.node", "_kb", "kb_", "kb__", "__kb", "1kb", "kb/x", "kb x"])
      expect(isModuleIdCore(bad)).toBe(false);
    for (const reserved of ["constructor", "prototype", "con", "prn", "aux", "nul", "com1", "lpt9", "private", "modules"])
      expect(isModuleIdCore(reserved)).toBe(false);
  });

  test("qualified ids have exact single __ split with valid segments", () => {
    for (const ok of ["kb__node", "kb__item_list", "a__b", "kb2__node_1"]) expect(isModuleIdQualifiedCore(ok)).toBe(true);
    expect(isModuleIdQualifiedCore("kb__node", "kb")).toBe(true);
    expect(isModuleIdQualifiedCore("kb__node", "wf")).toBe(false);
    expect(isModuleIdQualifiedCore("kb__node", "kb__x")).toBe(false);
    for (const bad of [
      "node",
      "a__b__c",
      "a___b",
      "__bad",
      "bad__",
      "Bad__x",
      "kb__Bad",
      "kb___node",
      "_kb__node",
      "kb__node_",
      "kb__node.extra",
      "kb__*",
      "kb__node/x",
      "constructor__x",
      "kb__constructor",
      "con__x",
      "kb__con",
      "private__x",
      "kb__private",
      "",
      "__",
    ])
      expect(isModuleIdQualifiedCore(bad)).toBe(false);
  });

  test("assertModulePrefixCore returns qualified id and rejects mismatch", () => {
    expect(assertModulePrefixCore("kb", "kb__node")).toBe("kb__node");
    expect(() => assertModulePrefixCore("kb", "wf__node")).toThrow("must be qualified");
    expect(() => assertModulePrefixCore("kb", "node")).toThrow("must be qualified");
    expect(() => assertModulePrefixCore("kb__x", "kb__node")).toThrow("must be qualified");
  });

  test("isPrivateModuleTargetCore denies external and cross-module callers only", () => {
    expect(isPrivateModuleTargetCore({ target_module: "kb", visibility: "private" })).toBe(true);
    expect(isPrivateModuleTargetCore({ target_module: "kb", visibility: "private", caller_module: "wf" })).toBe(true);
    expect(isPrivateModuleTargetCore({ target_module: "kb", visibility: "private", caller_module: "kb" })).toBe(false);
    expect(isPrivateModuleTargetCore({ target_module: "kb", visibility: "public" })).toBe(false);
    expect(isPrivateModuleTargetCore({ target_module: "kb", visibility: "public", caller_module: "wf" })).toBe(false);
    expect(isPrivateModuleTargetCore({ visibility: "private" })).toBe(true);
    expect(isPrivateModuleTargetCore({ visibility: "private", caller_module: "kb" })).toBe(true);
    expect(isPrivateModuleTargetCore({})).toBe(false);
    expect(ENTITY_VISIBILITIES).toEqual(["public", "private"]);
  });

  test("decodeModuleFieldsCore requires the module/visibility pair and prefix", () => {
    expect(decodeModuleFieldsCore({}, "node", "cell")).toEqual({});
    expect(decodeModuleFieldsCore({ module: "kb", visibility: "private" }, "kb__node", "cell")).toEqual({
      module: "kb",
      visibility: "private",
    });
    expect(() => decodeModuleFieldsCore({ visibility: "private" }, "kb__node", "cell")).toThrow("visibility requires module");
    expect(() => decodeModuleFieldsCore({ module: "kb" }, "kb__node", "cell")).toThrow("module requires visibility");
    expect(() => decodeModuleFieldsCore({ module: "kb", visibility: "isolated" }, "kb__node", "cell")).toThrow("visibility");
    expect(() => decodeModuleFieldsCore({ module: "kb__x", visibility: "public" }, "kb__node", "cell")).toThrow("module id");
    expect(() => decodeModuleFieldsCore({ module: "kb", visibility: "public" }, "wf__node", "cell")).toThrow("must be qualified");
    expect(() => decodeModuleFieldsCore({ module: null, visibility: "public" }, "kb__node", "cell")).toThrow("module");
  });
});

describe("parseSystemManifest modules", () => {
  test("accepts two modules, freezes entries and export lists", () => {
    const parsed = parseSystemManifest(manifestWith([moduleEntry("kb"), moduleEntry("wf")]));
    expect(parsed.modules).toEqual([moduleEntry("kb"), moduleEntry("wf")]);
    expect(Object.isFrozen(parsed.modules)).toBe(true);
    expect(Object.isFrozen(parsed.modules?.[0])).toBe(true);
    expect(Object.isFrozen(parsed.modules?.[0]?.exports.cells)).toBe(true);
    expect(parseSystemManifest(manifestWith([])).modules).toEqual([]);
    expect(parseSystemModulesCore(undefined)).toBeUndefined();
  });

  test("rejects malformed module containers and entries", () => {
    expect(() => parseSystemManifest(manifestWith("kb"))).toThrow("modules must be an array");
    expect(() => parseSystemManifest(manifestWith(null))).toThrow("modules must be an array");
    expect(() => parseSystemManifest(manifestWith([null]))).toThrow("must be an object");
    expect(() => parseSystemManifest(manifestWith([moduleEntry("kb"), moduleEntry("kb")]))).toThrow("ids must be unique");
    const { exports: _exports, ...noExports } = moduleEntry("kb");
    expect(() => parseSystemManifest(manifestWith([noExports]))).toThrow("exports must be an object");
  });

  test("rejects closed-key violations including visibility, namespace and proto keys", () => {
    for (const extra of [{ visibility: "private" }, { namespace: "kb" }, { private: true }, { bogus: 1 }])
      expect(() => parseSystemManifest(manifestWith([{ ...moduleEntry("kb"), ...extra }]))).toThrow(
        "unknown system.manifest modules[0] key",
      );
    const raw = manifestWith([moduleEntry("kb")]).replace('"id":"kb"', '"id":"kb","__proto__":{"polluted":true}');
    expect(() => parseSystemManifest(raw)).toThrow("unknown system.manifest modules[0] key");
    const exportsExtra = { ...moduleEntry("kb"), exports: { ...moduleEntry("kb").exports, topics: [] } };
    expect(() => parseSystemManifest(manifestWith([exportsExtra]))).toThrow("unknown system.manifest modules.kb.exports key");
  });

  test("rejects bad id, source and sha256", () => {
    for (const id of ["kb__x", "KB", "kb_", "_kb", "constructor", "private", "modules", ""])
      expect(() => parseSystemManifest(manifestWith([{ ...moduleEntry("kb"), id, source: `modules/${id}` }]))).toThrow("module id");
    for (const source of ["modules/wf", "private/kb", "../kb", "modules/kb/extra", "modules//kb", "./modules/kb", "kb"])
      expect(() => parseSystemManifest(manifestWith([{ ...moduleEntry("kb"), source }]))).toThrow("source must be");
    for (const sha256 of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), "", 7])
      expect(() => parseSystemManifest(manifestWith([{ ...moduleEntry("kb"), sha256 }]))).toThrow("sha256");
  });

  test("rejects unqualified, wildcard, duplicate and malformed exports", () => {
    const withExports = (exports: unknown): string => manifestWith([{ ...moduleEntry("kb"), exports }]);
    const base = moduleEntry("kb").exports;
    expect(() => parseSystemManifest(withExports({ ...base, cells: ["node"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ ...base, cells: ["wf__node"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ ...base, cells: ["kb__*"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ ...base, cells: ["kb__node", "kb__node"] }))).toThrow("must be unique");
    expect(() => parseSystemManifest(withExports({ ...base, views: "kb__item_list" }))).toThrow("array of entity id strings");
    expect(() => parseSystemManifest(withExports({ ...base, resources: [7] }))).toThrow("array of entity id strings");
    expect(() => parseSystemManifest(withExports({ ...base, external_views: ["kb__graph"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ ...base, external_views: ["kb__graph.impact.deep"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ ...base, external_views: ["graph.impact"] }))).toThrow("must be qualified");
    expect(() => parseSystemManifest(withExports({ cells: [], views: [], external_views: [] }))).toThrow("array of entity id strings");
  });
});

describe("registry modules contract", () => {
  test("RegistryJson carries optional modules entries verbatim", () => {
    const registry: RegistryJson = {
      bundle_sha256: SHA,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      cells: {},
      views: {},
      resources: {},
      modules: [moduleEntry("kb")],
    };
    expect(registry.modules).toEqual([moduleEntry("kb")]);
    const bare: RegistryJson = { ...registry, modules: undefined };
    expect(bare.modules).toBeUndefined();
  });

  test("registry-owner module parse rejects dup, bad sha, private source, visibility key", () => {
    const kb = moduleEntry("kb");
    expect(parseSystemModulesCore(parseJcs(JSON.stringify([kb])), "registry")).toEqual([kb]);
    expect(parseSystemModulesCore(undefined, "registry")).toBeUndefined();
    expect(() => parseSystemModulesCore(parseJcs(JSON.stringify([kb, kb])), "registry")).toThrow("registry modules ids must be unique");
    expect(() => parseSystemModulesCore(parseJcs(JSON.stringify([{ ...kb, sha256: "A".repeat(64) }])), "registry")).toThrow(
      "registry modules[0].sha256",
    );
    expect(() => parseSystemModulesCore(parseJcs(JSON.stringify([{ ...kb, source: "private/kb" }])), "registry")).toThrow(
      "registry modules[0].source must be",
    );
    expect(() => parseSystemModulesCore(parseJcs(JSON.stringify([{ ...kb, visibility: "private" }])), "registry")).toThrow(
      "unknown registry modules[0] key",
    );
    expect(() => parseSystemModulesCore("kb", "registry")).toThrow("registry modules must be an array");
    expect(() =>
      parseSystemModulesCore(parseJcs(JSON.stringify([{ ...kb, exports: { ...kb.exports, cells: ["node"] } }])), "registry"),
    ).toThrow("must be qualified");
  });
});

describe("entity decoders carry module and visibility", () => {
  const cellManifest = {
    id: "kb__node",
    module: "kb",
    visibility: "private",
    doc: "node",
    schema_ver: 1,
    concurrency: { mode: "partitioned", partition_by: "id" },
    retired: false,
    indexes: [],
    state_schema: null,
    required_rights: [],
    limits: {},
    messages: {},
    subscribes: {},
  };

  test("cell manifest decode accepts stamped fields, rejects unpaired or isolated", () => {
    const decoded = decodeCellManifestCore(cellManifest);
    expect(decoded.module).toBe("kb");
    expect(decoded.visibility).toBe("private");
    const { module: _module, visibility: _visibility, ...rootCell } = { ...cellManifest, id: "node" };
    expect(decodeCellManifestCore(rootCell).module).toBeUndefined();
    expect(() => decodeCellManifestCore({ ...cellManifest, visibility: "isolated" })).toThrow("visibility");
    const { module: _droppedModule, ...noModuleCell } = cellManifest;
    expect(() => decodeCellManifestCore(noModuleCell)).toThrow("visibility requires module");
    const { visibility: _droppedVisibility, ...noVisibilityCell } = cellManifest;
    expect(() => decodeCellManifestCore(noVisibilityCell)).toThrow("module requires visibility");
    expect(() => decodeCellManifestCore({ ...cellManifest, id: "wf__node" })).toThrow("must be qualified");
  });

  test("external view decode accepts stamped fields, rejects unpaired or unqualified provider", () => {
    const spec = {
      provider: "kb__graph",
      view: "impact",
      module: "kb",
      visibility: "public",
      doc: "impact",
      taint_policy: "aggregate",
      params: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      row: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      sim_mock: [],
    };
    const decoded = decodeExternalViewSpecCore(spec);
    expect(decoded.module).toBe("kb");
    expect(decoded.visibility).toBe("public");
    expect(() => decodeExternalViewSpecCore({ ...spec, visibility: "isolated" })).toThrow("visibility");
    expect(() => decodeExternalViewSpecCore({ ...spec, provider: "graph" })).toThrow("must be qualified");
    const { module: _module, ...noModule } = spec;
    expect(() => decodeExternalViewSpecCore(noModule)).toThrow("visibility requires module");
  });

  test("resolved view decode accepts stamped fields, rejects unpaired or unqualified id", () => {
    const def = {
      id: "kb__item_list",
      module: "kb",
      visibility: "private",
      sql: "SELECT id FROM kb__node",
      key_col: "id",
      optional_params: [],
      fence_cols: ["id"],
      volatile_cols: [],
      secret_cols: [],
      root_only: false,
      columns: [{ name: "id", type: "string", field_class: "key" }],
    };
    const decoded = resolvedViewSpecOfJcsCore(def);
    expect(decoded?.module).toBe("kb");
    expect(decoded?.visibility).toBe("private");
    expect(() => resolvedViewSpecOfJcsCore({ ...def, visibility: "isolated" })).toThrow("visibility");
    expect(() => resolvedViewSpecOfJcsCore({ ...def, id: "item_list" })).toThrow("must be qualified");
    const { visibility: _visibility, ...noVisibility } = def;
    expect(() => resolvedViewSpecOfJcsCore(noVisibility)).toThrow("module requires visibility");
  });

  test("composed types carry module fields without re-declaration", () => {
    const registryEntry: RegistryCellEntry = {
      doc: "node",
      module: "kb",
      visibility: "private",
      schema_ver: 1,
      concurrency: { mode: "singleton" },
      indexes: [],
      state_schema: null,
      required_rights: [],
      messages: {},
      subscribes: {},
      refs: [],
      outbound_edges: [],
      transitions: {},
      fixtures: [],
    };
    const bundleCell: BundleCellSchema = {
      schema_ver: 1,
      concurrency: { mode: "singleton" },
      state_schema: null,
      retired: false,
      module: "kb",
      visibility: "private",
      field_classes: {},
      messages: {},
    };
    const bundleView: BundleViewSchema = {
      key_col: "id",
      optional_params: [],
      columns: [],
      module: "kb",
      visibility: "public",
    };
    const risk: RiskCard = {
      authority_delta: [],
      egress_delta: [],
      golden_changed: [],
      affected_cells: 1,
      unchanged_modules: ["wf"],
      changed_modules: ["kb"],
    };
    const capsModule: CapsModuleEntry = { id: "kb", cells_total: 3, exported_cells: 1, quarantined: 0, dlq: 0, ambiguous: 0 };
    const caps: CapsResult = {
      attention_only: false,
      cells: [],
      cells_total: 0,
      has_more: false,
      views: [],
      resources: [],
      pending_applies: [],
      servers: [],
      modules: [capsModule],
      module_filter: "kb",
    };
    expect(registryEntry.visibility).toBe("private");
    expect(bundleCell.module).toBe("kb");
    expect(bundleView.visibility).toBe("public");
    expect(risk.changed_modules).toEqual(["kb"]);
    expect(caps.modules).toEqual([capsModule]);
    expect(caps.module_filter).toBe("kb");
  });
});

describe("status --module flag", () => {
  test("flag spec is status-only with module_id value rule and help text", () => {
    const spec = findCliFlagSpec("status", "--module");
    expect(spec?.wire_key).toBe("module");
    expect(spec?.kind).toBe("string");
    expect(spec?.value_rule).toBe("module_id");
    expect(findCliFlagSpec("query", "--module")).toBeUndefined();
    expect(acceptedFlagsForVerb("status")).toContain("--module");
    expect(acceptedFlagsForVerb("query")).not.toContain("--module");
    expect(renderHelpTextCore({ verb: "status" })).toContain("--module <id>");
    expect(renderHelpTextCore({ verb: "status" })).toContain("--module <id> requires --caps");
  });

  test("value rule accepts module ids and rejects qualified or reserved values", () => {
    const spec = findCliFlagSpec("status", "--module");
    if (spec === undefined) throw new Error("status --module spec missing");
    expect(validateCliFlagValueCore(spec, "kb", "status")).toBe("kb");
    expect(validateCliFlagValueCore(spec, "knowledge_base", "status")).toBe("knowledge_base");
    for (const bad of ["kb__node", "KB", "kb_", "constructor", "private", "kb/node"])
      expect(() => validateCliFlagValueCore(spec, bad, "status")).toThrow("module id");
    expect(() => validateCliFlagValueCore(spec, "", "status")).toThrow("non-empty");
    expect(() => validateCliFlagValueCore(spec, 7, "status")).toThrow("requires string");
  });

  test("transport args require --caps with --module and thread options.module", () => {
    expect(() => validateTransportArgs("status", { args: { caps: true, module: "kb" } })).not.toThrow();
    expect(() => validateTransportArgs("status", { args: { module: "kb" } })).toThrow("--module requires --caps");
    expect(() => validateTransportArgs("status", { args: { caps: true, module: "kb__node" } })).toThrow("module id");
    expect(() => validateTransportArgs("query", { args: { view: "item_list", module: "kb" } })).toThrow("invalid for query");
    const sliceSpec = findCliFlagSpec("status", "--slice");
    if (sliceSpec === undefined) throw new Error("status --slice spec missing");
    expect(validateCliFlagValueCore(sliceSpec, "kb__node", "status")).toBe("kb__node");
    expect(validateCliFlagValueCore(sliceSpec, "escrow_order", "status")).toBe("escrow_order");
    for (const bad of ["a___b", "bad__", "__bad", "kb___node", "a__b__c"])
      expect(() => validateCliFlagValueCore(sliceSpec, bad, "status")).toThrow("cell id");
    const parsed = parsedCommandOfWireCore("status", [], { caps: true, module: "kb" });
    expect(parsed.verb).toBe("status");
    if (parsed.verb !== "status") throw new Error("expected status command");
    expect(parsed.options.module).toBe("kb");
    expect(parsed.options.caps).toBe(true);
    const statusCommand = buildTransportCommands().find((command) => command.name === "status");
    expect(statusCommand?.arg_keys).toContain("module");
    expect(statusCommand?.input_schema.properties["module"]?.type).toBe("string");
    expect(validateMcpArgsCore("status", ["caps", "module"], "query", { caps: true, module: "kb" }).args).toEqual({
      caps: true,
      module: "kb",
    });
    expect(() => validateMcpArgsCore("status", ["caps", "module"], "query", { caps: true, module: "kb__node" })).toThrow("module id");
  });
});
