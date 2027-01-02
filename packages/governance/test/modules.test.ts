import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { computeModuleDigestCore, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import { emitContractsDtsCore } from "@capcli/engine";
import type {
  ModuleManifestEntry,
  RegistryCellEntry,
  RegistryJson,
  ResourceSpec,
  SchemaNode,
  SourceArchive,
  ViewSpec,
} from "@capcli/protocol";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  resolveModuleFieldsCore,
  utf8Bytes,
} from "@capcli/protocol";
import { checkCellAstPurityCore } from "../src/ast-purity.core.js";
import { enforceLibCeilingsCore, enforceModuleLibCeilingsCore } from "../src/ast.core.js";
import { parseTsSource } from "../src/ast.core.js";
import { buildManifestSeedJsonCore, emitRegistryJsonCore, isRuntimeArchiveEntry } from "../src/bundle.core.js";
import { assertBundleViewsCanonicalCore } from "../src/bundle.core.js";
import { buildSemanticRiskCardCore, classifyBundleDiffCore } from "../src/diff.core.js";
import { checkSafeRetireCore } from "../src/graph.core.js";
import {
  buildModuleIndexCore,
  checkEntityPrefixCore,
  checkModuleExportsResolveCore,
  checkModuleScopeCore,
  classifyModulePathCore,
  isPrivateModuleEntityCore,
  moduleOwnerOfPathCore,
} from "../src/modules.core.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";
import { readStagedSourceTexts } from "../src/staging.wire.js";
import { verifySystemArchive } from "../src/verify.wire.js";

const KB: ModuleManifestEntry = {
  id: "kb",
  source: "modules/kb",
  sha256: "a".repeat(64),
  exports: {
    cells: ["kb__node"],
    views: ["kb__nodes"],
    external_views: ["kb__graph.impact"],
    resources: ["kb__api"],
  },
};
const WF: ModuleManifestEntry = {
  id: "wf",
  source: "modules/wf",
  sha256: "b".repeat(64),
  exports: { cells: ["wf__job"], views: [], external_views: [], resources: [] },
};
const INDEX = buildModuleIndexCore([KB, WF]);
const STR: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const OBJ: SchemaNode = { kind: "object", properties: { id: STR }, required: ["id"], additional_properties: false, meta: {} };

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "cell doc",
  schema_ver: 1,
  concurrency: { mode: "stateless" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {},
  subscribes: {},
  fixtures: [],
  ...overrides,
});

const viewEntry = (overrides: Partial<ViewSpec> = {}): ViewSpec => ({
  key_col: "id",
  optional_params: [],
  fence_cols: ["id"],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
  columns: [{ name: "id", type: "string", field_class: "key" }],
  ...overrides,
});

const resourceEntry = (id: string, overrides: Partial<ResourceSpec> = {}): ResourceSpec => ({
  id,
  http: {
    base_url_ref: `endpoint://${id}_base`,
    auth: { type: "bearer", vault_ref: `vault://${id}_key` },
    rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
  },
  operations: {
    echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: OBJ, res: OBJ },
  },
  vault_refs: [`vault://${id}_key`],
  ...overrides,
});

const registry = (overrides: Partial<RegistryJson> = {}): RegistryJson => ({
  bundle_sha256: "c".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells: {},
  views: {},
  resources: {},
  ...overrides,
});

describe("module digest canonical form", () => {
  test("sorted rel_path + byte length + LF-normalized bytes, order independent", () => {
    const expected = createHash("sha256").update("cells/a.ts\n3\nabc\nlib/b.ts\n2\nxy\n").digest("hex");
    expect(
      computeModuleDigestCore([
        { rel_path: "lib/b.ts", bytes: utf8Bytes("xy") },
        { rel_path: "cells/a.ts", bytes: utf8Bytes("abc") },
      ]),
    ).toBe(expected);
  });

  test("CRLF and lone CR normalize to LF; tamper changes digest", () => {
    const lf = computeModuleDigestCore([{ rel_path: "cells/a.ts", bytes: utf8Bytes("a\nb\nc\n") }]);
    expect(computeModuleDigestCore([{ rel_path: "cells/a.ts", bytes: utf8Bytes("a\r\nb\rc\r\n") }])).toBe(lf);
    expect(computeModuleDigestCore([{ rel_path: "cells/a.ts", bytes: utf8Bytes("a\nb\nx\n") }])).not.toBe(lf);
    expect(computeModuleDigestCore([{ rel_path: "cells/b.ts", bytes: utf8Bytes("a\nb\nc\n") }])).not.toBe(lf);
    expect(computeModuleDigestCore([])).toBe(createHash("sha256").update("").digest("hex"));
  });
});

describe("module path and visibility derivation", () => {
  test("classifies source, excluded, and non-module paths", () => {
    expect(classifyModulePathCore("modules/kb/cells/kb__node.ts")?.source).toBe(true);
    expect(classifyModulePathCore("modules/kb/contracts/views/kb__graph.ts")?.source).toBe(true);
    expect(classifyModulePathCore("modules/kb/extensions/x.ts")?.excluded).toBe(true);
    expect(classifyModulePathCore("modules/kb/tsconfig.json")?.excluded).toBe(true);
    expect(classifyModulePathCore("modules/kb/README.md")?.source).toBe(false);
    expect(classifyModulePathCore("modules/KB/cells/x.ts")).toBeNull();
    expect(classifyModulePathCore("cells/order.ts")).toBeNull();
    expect(moduleOwnerOfPathCore("modules/kb/lib/helper.ts")).toBe("kb");
    expect(moduleOwnerOfPathCore("lib/helper.ts")).toBeUndefined();
  });

  test("exports are the sole visibility SSOT", () => {
    const reg = registry({ modules: [KB, WF] });
    expect(resolveModuleFieldsCore(reg, "cells", "kb__node")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(reg, "cells", "kb__secret")).toEqual({ module: "kb", visibility: "private" });
    expect(resolveModuleFieldsCore(reg, "cells", "app")).toEqual({});
    expect(resolveModuleFieldsCore(reg, "views", "kb__nodes")).toEqual({ module: "kb", visibility: "public" });
    expect(isPrivateModuleEntityCore(INDEX, "cells", "kb__secret", undefined)).toBe(true);
    expect(isPrivateModuleEntityCore(INDEX, "cells", "kb__secret", "wf")).toBe(true);
    expect(isPrivateModuleEntityCore(INDEX, "cells", "kb__secret", "kb")).toBe(false);
    expect(isPrivateModuleEntityCore(INDEX, "cells", "kb__node", undefined)).toBe(false);
    expect(isPrivateModuleEntityCore(INDEX, "cells", "zz__thing", undefined)).toBe(false);
    expect(isPrivateModuleEntityCore(INDEX, "external_views", "kb__graph.internal", undefined)).toBe(true);
    expect(isPrivateModuleEntityCore(INDEX, "external_views", "kb__graph.impact", undefined)).toBe(false);
  });

  test("prefix enforcement and resolver derivation from declared modules", () => {
    expect(checkEntityPrefixCore(INDEX, "cell", "kb__node", "kb")).toEqual([]);
    expect(checkEntityPrefixCore(INDEX, "cell", "node", "kb")[0]?.code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(checkEntityPrefixCore(INDEX, "cell", "wf__job", "kb")[0]?.code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(checkEntityPrefixCore(INDEX, "cell", "kb__node", undefined)[0]?.code).toBe(DiagCode.E_VERIFY_SCOPE);
    expect(checkEntityPrefixCore(INDEX, "cell", "zz__thing", undefined)).toEqual([]);
    const reg = registry({ modules: [KB, WF] });
    expect(resolveModuleFieldsCore(reg, "cells", "kb__secret")).toEqual({ module: "kb", visibility: "private" });
    expect(resolveModuleFieldsCore(reg, "cells", "app")).toEqual({});
    expect(resolveModuleFieldsCore(reg, "cells", "kb__node")).toEqual({ module: "kb", visibility: "public" });
    expect(resolveModuleFieldsCore(registry({}), "cells", "kb__node")).toEqual({});
    expect(
      checkModuleExportsResolveCore(
        INDEX,
        { cells: new Set(["kb__node"]), views: new Set(), external_views: new Set(), resources: new Set() },
        "kb",
      ).map((d) => d.remedy),
    ).toEqual([
      "module kb exports.views entry kb__nodes does not resolve to a staged artifact",
      "module kb exports.external_views entry kb__graph.impact does not resolve to a staged artifact",
      "module kb exports.resources entry kb__api does not resolve to a staged artifact",
    ]);
  });
});

describe("registry module scope proof", () => {
  test("root and cross-module private refs fail E_VERIFY_SCOPE across every surface", () => {
    const reg = registry({
      cells: {
        app: cellEntry({
          required_rights: ["emit:kb__secret.record", "view:kb__secrets", "io:kb__vault.echo", "emit:kb__*"],
          refs: [{ path: "$.owner", target_cell: "kb__secret" }],
          subscribes: { "topic.kb__events": { schema: OBJ, require_clean: false } },
          prefetch: { secret: { view_id: "kb__secrets" } },
          outbound_edges: ["kb__secret"],
          supersedes: "kb__secret",
          messages: {
            go: {
              schema: { kind: "io_reply", resource: "kb__vault", op: "echo", meta: {} },
              require_clean: true,
              require_right: "emit:wf__*",
            },
          },
        }),
        wf__job: cellEntry({
          required_rights: ["emit:kb__secret.record", "*"],
          subscribes: { "topic.orders": { schema: OBJ, require_clean: false } },
        }),
        kb__node: cellEntry({
          required_rights: ["emit:kb__secret.record", "view:kb__secrets", "io:kb__vault.echo"],
          subscribes: { "topic.kb__events": { schema: OBJ, require_clean: false } },
          prefetch: { secret: { view_id: "kb__secrets" } },
        }),
      },
      views: { kb__secrets: viewEntry({ key_cell: "kb__secret" }) },
      resources: {
        kb__vault: resourceEntry("kb__vault", {
          webhook: {
            signature_header: "x-sig",
            scheme: "hmac_sha256",
            vault_ref: "vault://kb__vault_whsec",
            tolerance_seconds: 300,
            target: "kb__secret.record",
            scope_key_from: "$.scope_key",
            payload_map: { id: "$.id" },
          },
          vault_refs: ["vault://kb__vault_key", "vault://kb__vault_whsec"],
        }),
        api: resourceEntry("api", {
          http: {
            base_url_ref: "endpoint://kb__api_base",
            auth: { type: "bearer", vault_ref: "vault://kb__api_key" },
            rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
          },
          vault_refs: ["vault://kb__api_key"],
        }),
      },
    });
    const diags = checkModuleScopeCore(INDEX, reg, { kb__vault: "kb", api: undefined });
    expect(diags.every((d) => d.code === DiagCode.E_VERIFY_SCOPE)).toBe(true);
    const remedies = diags.map((d) => d.remedy).join("\n");
    expect(remedies).toContain("cell app required_rights references private module cell kb__secret");
    expect(remedies).toContain("cell app required_rights references private module view kb__secrets");
    expect(remedies).toContain("cell app required_rights references private module resource kb__vault");
    expect(remedies).toContain("namespace wildcard right emit:kb__*");
    expect(remedies).toContain("cell app s.ref references private module cell kb__secret");
    expect(remedies).toContain("private module topic topic.kb__events");
    expect(remedies).toContain("prefetch.secret references private module view kb__secrets");
    expect(remedies).toContain("supersedes private module cell kb__secret");
    expect(remedies).toContain("io_reply schema references private module resource kb__vault");
    expect(remedies).toContain("require_right declares namespace wildcard emit:wf__*");
    expect(remedies).toContain("cell wf__job required_rights references private module cell kb__secret");
    expect(remedies).toContain("wildcard right *");
    expect(remedies).toContain("subscribes un-namespaced root topic topic.orders");
    expect(remedies).toContain("root resource api endpoint://kb__api_base uses module kb prefix");
    expect(remedies).toContain("root resource api vault://kb__api_key uses module kb prefix");
    expect(remedies).not.toContain("cell kb__node");
    expect(remedies).not.toContain("resource kb__vault webhook");
  });

  test("module resource endpoint/vault must carry own prefix; webhook to private cross-module blocked", () => {
    const reg = registry({
      resources: {
        kb__api: resourceEntry("kb__api", {
          http: {
            base_url_ref: "endpoint://api_base",
            auth: { type: "bearer", vault_ref: "vault://wf__key" },
            rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
          },
          webhook: {
            signature_header: "x-sig",
            scheme: "hmac_sha256",
            vault_ref: "vault://kb__api_whsec",
            tolerance_seconds: 300,
            target: "wf__hidden.go",
            scope_key_from: "$.scope_key",
            payload_map: { id: "$.id" },
          },
          vault_refs: ["vault://wf__key", "vault://kb__api_whsec"],
        }),
      },
    });
    const remedies = checkModuleScopeCore(INDEX, reg, { kb__api: "kb" })
      .map((d) => d.remedy)
      .join("\n");
    expect(remedies).toContain("endpoint://api_base in module kb must be qualified as endpoint://kb__<local>");
    expect(remedies).toContain("vault://wf__key in module kb must be qualified as vault://kb__<local>");
    expect(remedies).toContain("webhook references private module cell wf__hidden");
  });
});

describe("per-module lib ceilings", () => {
  test("module lib budget is independent of root lib budget", () => {
    expect(enforceLibCeilingsCore([300, 300, 300, 300, 300])).toEqual([]);
    expect(enforceModuleLibCeilingsCore({ kb: [300, 300, 300, 300, 300], wf: [10] })).toEqual([]);
    const diags = enforceModuleLibCeilingsCore({ kb: [301], wf: [300, 300, 300, 300, 300, 1] });
    expect(diags.map((d) => d.remedy)).toEqual(["module kb lib file[0] 301 LOC exceeds 300", "module wf lib total 1501 LOC exceeds 1500"]);
  });
});

describe("module AST proof adversarial", () => {
  const purity = (path: string, source: string, owner?: string) =>
    checkCellAstPurityCore(parseTsSource(path, source), undefined, { modules: [KB, WF], owner });
  const codes = (path: string, source: string, owner?: string) => purity(path, source, owner).map((d) => d.code);

  test("dynamic ctx targets in modules fail E_VERIFY_AST in every spelling", () => {
    const sources = [
      "export const h = ({ ctx, payload }) => [ctx.send(payload.target, {})];\n",
      "export const h = ({ ctx, payload }) => [ctx.send(`kb__${payload.name}.go`, {})];\n",
      "export const h = ({ ctx, payload }) => [ctx.awaitSend('kb__' + payload.name + '.go', {}, { reply_to: 'kb__node.done' })];\n",
      "export const h = ({ ctx: c, payload }) => [c.send(payload.target, {})];\n",
      "export const h = ({ ctx, payload }) => { const c = ctx; return [c.send(payload.target, {})]; };\n",
      "export const h = ({ ctx, payload }) => { const { send } = ctx; return [send(payload.target, {})]; };\n",
      "export const h = ({ ctx, payload }) => { const s = ctx.send; return [s(payload.target, {})]; };\n",
      "export const h = ({ ctx, payload }) => [ctx['send'](payload.target, {})];\n",
      "export const h = ({ ctx, payload }) => [ctx[`send`](payload.target, {})];\n",
      "export const h = (arg) => [arg.ctx.send(arg.payload.target, {})];\n",
      "export const h = ({ ctx, payload }) => [ctx.io(payload.resource, 'echo', {}, 'kb__node.done')];\n",
      "export const h = ({ ctx, payload }) => [ctx.awaitIo('kb__api', payload.op, {}, { reply_to: 'kb__node.done' })];\n",
      "export const h = ({ ctx, payload }) => [ctx.send('kb__node.go', {}, { reply_to: payload.reply })];\n",
    ];
    for (const source of sources) {
      expect(codes("modules/kb/cells/kb__node.ts", source, "kb")).toContain(DiagCode.E_VERIFY_AST);
    }
  });

  test("literal private refs cross-module and root fail E_VERIFY_SCOPE; intra-module passes", () => {
    expect(codes("cells/app.ts", "export const h = ({ ctx }) => [ctx.send('kb__secret.record', {})];\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(codes("modules/wf/cells/wf__job.ts", "export const h = ({ ctx }) => [ctx.send('kb__secret.record', {})];\n", "wf")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(purity("modules/kb/cells/kb__node.ts", "export const h = ({ ctx }) => [ctx.send('kb__secret.record', {})];\n", "kb")).toEqual(
      [],
    );
    expect(codes("modules/kb/cells/kb__node.ts", "export const h = ({ ctx }) => [ctx.send(`kb__secret.record`, {})];\n", "kb")).toEqual([]);
    expect(codes("cells/app.ts", "export const h = ({ ctx }) => [ctx.send('kb__' + 'secret.record', {})];\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(codes("cells/app.ts", "export const h = ({ ctx }) => [ctx.io('kb__vault', 'echo', {}, 'app.done')];\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(codes("modules/kb/cells/kb__node.ts", "export const h = ({ ctx }) => [ctx.send('topic.orders', {})];\n", "kb")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(codes("cells/app.ts", "export const h = ({ ctx }) => [ctx.send('topic.kb__events', {})];\n")).toContain(DiagCode.E_VERIFY_SCOPE);
    expect(codes("cells/app.ts", "import { s } from '@capcli/sdk';\nexport const schema = s.ref('kb__secret');\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(
      codes("modules/kb/lib/helper.ts", "import { s } from '@capcli/sdk';\nexport const schema = (name) => s.ref(name);\n", "kb"),
    ).toContain(DiagCode.E_VERIFY_AST);
  });

  test("relative imports cannot escape module boundaries in any form", () => {
    expect(codes("modules/kb/cells/kb__node.ts", "import { x } from '../../lib/helper.js';\nexport const y = x;\n", "kb")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(
      codes("modules/kb/cells/kb__node.ts", "import { x as y } from '../../wf/lib/helper.js';\nexport const z = y;\n", "kb"),
    ).toContain(DiagCode.E_VERIFY_SCOPE);
    expect(codes("cells/app.ts", "import { x } from '../modules/kb/lib/helper.js';\nexport const y = x;\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(codes("modules/kb/lib/helper.ts", "export { x } from '../../lib/helper.js';\n", "kb")).toContain(DiagCode.E_VERIFY_SCOPE);
    expect(codes("modules/kb/lib/helper.ts", "export * from './other.js';\n", "kb")).toContain(DiagCode.E_VERIFY_AST);
    expect(codes("modules/kb/lib/helper.ts", "import { x } from `./other.js`;\nexport const y = x;\n", "kb")).toContain(
      DiagCode.E_VERIFY_AST,
    );
    expect(purity("modules/kb/lib/helper.ts", "import { x } from './other.js';\nexport const y = x;\n", "kb")).toEqual([]);
    expect(purity("cells/app.ts", "import { x } from '../lib/helper.js';\nexport const y = x;\n")).toEqual([]);
  });

  test("endpoint and vault literals obey module prefix; dynamic refs banned in modules", () => {
    expect(codes("cells/app.ts", "export const ref = 'endpoint://kb__api_base';\n")).toContain(DiagCode.E_VERIFY_SCOPE);
    expect(codes("modules/kb/lib/helper.ts", "export const ref = 'vault://api_key';\n", "kb")).toContain(DiagCode.E_VERIFY_SCOPE);
    expect(purity("modules/kb/lib/helper.ts", "export const ref = 'vault://kb__api_key';\n", "kb")).toEqual([]);
    expect(codes("modules/kb/lib/helper.ts", "export const ref = (name) => `vault://kb__${name}`;\n", "kb")).toContain(
      DiagCode.E_VERIFY_AST,
    );
  });

  test("rights builder rejects namespace wildcards and dynamic module entries", () => {
    expect(codes("cells/app.ts", "import { cell } from '@capcli/sdk';\nexport const c = cell('app').rights(['emit:kb__*']);\n")).toContain(
      DiagCode.E_VERIFY_SCOPE,
    );
    expect(
      codes(
        "modules/kb/cells/kb__node.ts",
        "import { cell } from '@capcli/sdk';\nconst R = 'emit:kb__secret.record';\nexport const c = cell('kb__node').rights([R]);\n",
        "kb",
      ),
    ).toContain(DiagCode.E_VERIFY_AST);
  });
});

describe("two-tier contracts", () => {
  const reg = registry({
    cells: {
      app: cellEntry({ messages: { go: { schema: OBJ, require_clean: true } } }),
      kb__node: cellEntry({
        messages: { create: { schema: OBJ, require_clean: true } },
        subscribes: { "topic.kb__events": { schema: OBJ, require_clean: false } },
      }),
      kb__secret: cellEntry({
        messages: { record: { schema: OBJ, require_clean: true } },
      }),
      wf__hidden: cellEntry({
        messages: { go: { schema: OBJ, require_clean: true } },
        subscribes: { "topic.wf__events": { schema: OBJ, require_clean: false } },
      }),
    },
    views: {
      kb__nodes: viewEntry({}),
      kb__secrets: viewEntry({}),
      wf__jobs: viewEntry({}),
    },
    resources: { kb__api: resourceEntry("kb__api"), kb__vault: resourceEntry("kb__vault"), api: resourceEntry("api") },
    external_views: {
      "kb__graph.impact": {
        provider: "kb__graph",
        view: "impact",
        doc: "impact",
        taint_policy: "aggregate",
        params: OBJ,
        row: OBJ,
        sim_mock: [],
      },
      "kb__graph.internal": {
        provider: "kb__graph",
        view: "internal",
        doc: "internal",
        taint_policy: "aggregate",
        params: OBJ,
        row: OBJ,
        sim_mock: [],
      },
    },
  });

  test("public tier omits every private entity, topic, and resource", () => {
    const dts = emitContractsDtsCore(reg, { kind: "public" }, [KB, WF]);
    expect(dts).toContain('"app.go"');
    expect(dts).toContain('"kb__node.create"');
    expect(dts).toContain('"kb__nodes"');
    expect(dts).toContain('"kb__api"');
    expect(dts).toContain('"kb__graph.impact"');
    expect(dts).not.toContain("kb__secret");
    expect(dts).not.toContain("kb__secrets");
    expect(dts).not.toContain("kb__vault");
    expect(dts).not.toContain("kb__graph.internal");
    expect(dts).not.toContain("topic.kb__events");
    expect(dts).not.toContain("wf__hidden");
    expect(dts).not.toContain("wf__jobs");
  });

  test("module tier carries own full surface with zero sibling leak", () => {
    const dts = emitContractsDtsCore(reg, { kind: "module", module_id: "kb" }, [KB, WF]);
    expect(dts).toContain('"kb__secret.record"');
    expect(dts).toContain('"kb__secrets"');
    expect(dts).toContain('"kb__vault"');
    expect(dts).toContain('"kb__graph.internal"');
    expect(dts).toContain('"topic.kb__events"');
    expect(dts).toContain('"app.go"');
    expect(dts).not.toContain("wf__hidden");
    expect(dts).not.toContain("wf__jobs");
    expect(dts).not.toContain("topic.wf__events");
  });
});

describe("risk card and safe retire modules", () => {
  const golden = { name: "gold", golden: true, state: null, message: "go", payload: { v: 1 }, expect_effects: [] };
  const prev = registry({
    modules: [KB, WF],
    cells: {
      kb__node: cellEntry({ required_rights: ["io:kb__api.echo"] }),
      wf__job: cellEntry({ fixtures: [golden] }),
    },
    resources: { kb__api: resourceEntry("kb__api") },
  });
  const next = registry({
    bundle_sha256: "d".repeat(64),
    modules: [KB, WF],
    cells: {
      kb__node: cellEntry({ required_rights: ["io:kb__api.echo"] }),
      wf__job: cellEntry({
        required_rights: ["io:wf__api.echo"],
        fixtures: [{ ...golden, payload: { v: 2 } }],
      }),
    },
    resources: { kb__api: resourceEntry("kb__api"), wf__api: resourceEntry("wf__api") },
  });

  test("unchanged modules collapse, changed module deltas never suppressed", () => {
    const card = buildSemanticRiskCardCore(prev, next, 3);
    expect(card.unchanged_modules).toEqual(["kb"]);
    expect(card.changed_modules).toEqual(["wf"]);
    expect(card.authority_delta).toContain("+right:wf__job:io:wf__api.echo");
    expect(card.egress_delta).toContain("+resource:wf__api");
    expect(card.golden_changed).toEqual(["wf__job.gold"]);
    expect(buildSemanticRiskCardCore(null, registry({ cells: { app: cellEntry() } }), 0).unchanged_modules).toBeUndefined();
  });

  test("resource-only module groups by registry modules: unchanged, digest bump, egress bump, removal", () => {
    const res = (sha256: string): ModuleManifestEntry => ({
      id: "res",
      source: "modules/res",
      sha256,
      exports: { cells: [], views: [], external_views: [], resources: ["res__api"] },
    });
    const before = registry({ modules: [res("a".repeat(64))], resources: { res__api: resourceEntry("res__api") } });
    const same = registry({ modules: [res("a".repeat(64))], resources: { res__api: resourceEntry("res__api") } });
    expect(buildSemanticRiskCardCore(before, same, 0).unchanged_modules).toEqual(["res"]);
    expect(buildSemanticRiskCardCore(before, same, 0).changed_modules).toEqual([]);
    const digestBump = registry({ modules: [res("d".repeat(64))], resources: { res__api: resourceEntry("res__api") } });
    const digestCard = buildSemanticRiskCardCore(before, digestBump, 0);
    expect(digestCard.unchanged_modules).toEqual([]);
    expect(digestCard.changed_modules).toEqual(["res"]);
    expect(digestCard.egress_delta).toEqual([]);
    const egressBump = registry({
      modules: [res("a".repeat(64))],
      resources: { res__api: resourceEntry("res__api"), res__extra: resourceEntry("res__extra") },
    });
    const egressCard = buildSemanticRiskCardCore(before, egressBump, 0);
    expect(egressCard.changed_modules).toEqual(["res"]);
    expect(egressCard.egress_delta).toContain("+resource:res__extra");
    const removed = registry({ modules: [], resources: {} });
    const removedCard = buildSemanticRiskCardCore(before, removed, 0);
    expect(removedCard.unchanged_modules).toEqual([]);
    expect(removedCard.changed_modules).toEqual(["res"]);
    expect(removedCard.egress_delta).toContain("-resource:res__api");
    const addedCard = buildSemanticRiskCardCore(removed, before, 0);
    expect(addedCard.changed_modules).toEqual(["res"]);
    expect(addedCard.egress_delta).toContain("+resource:res__api");
  });

  test("digest-only cell module bump counts changed; one-sided declaration never unchanged", () => {
    const declared = registry({
      modules: [KB],
      cells: { kb__node: cellEntry() },
      resources: { kb__api: resourceEntry("kb__api") },
    });
    const bumped = registry({
      modules: [{ ...KB, sha256: "d".repeat(64) }],
      cells: { kb__node: cellEntry() },
      resources: { kb__api: resourceEntry("kb__api") },
    });
    expect(buildSemanticRiskCardCore(declared, bumped, 0).changed_modules).toEqual(["kb"]);
    expect(buildSemanticRiskCardCore(declared, declared, 0).unchanged_modules).toEqual(["kb"]);
    const undeclared = registry({
      cells: { kb__node: cellEntry() },
      resources: { kb__api: resourceEntry("kb__api") },
    });
    expect(buildSemanticRiskCardCore(undeclared, declared, 0).changed_modules).toEqual(["kb"]);
    expect(buildSemanticRiskCardCore(declared, undeclared, 0).changed_modules).toEqual(["kb"]);
    expect(buildSemanticRiskCardCore(undeclared, undeclared, 0).unchanged_modules).toBeUndefined();
    expect(buildSemanticRiskCardCore(undeclared, undeclared, 0).changed_modules).toBeUndefined();
  });

  test("undeclared prefix is no module group; exports alone decide visibility", () => {
    const orphan = registry({
      modules: [KB],
      cells: {
        kb__node: cellEntry(),
        wf__job: cellEntry(),
      },
      resources: { kb__api: resourceEntry("kb__api") },
    });
    const orphanCard = buildSemanticRiskCardCore(orphan, orphan, 0);
    expect(orphanCard.unchanged_modules).toEqual(["kb"]);
    expect(orphanCard.changed_modules).toEqual([]);
    const flipped = registry({
      modules: [{ ...KB, exports: { ...KB.exports, cells: [] } }],
      cells: { kb__node: cellEntry() },
      resources: { kb__api: resourceEntry("kb__api") },
    });
    const flippedCard = buildSemanticRiskCardCore(flipped, flipped, 0);
    expect(flippedCard.unchanged_modules).toEqual(["kb"]);
    expect(flippedCard.changed_modules).toEqual([]);
  });

  test("visibility flips classify loosening and tightening", () => {
    const priv = registry({
      modules: [{ ...KB, exports: { ...KB.exports, cells: [] } }],
      cells: { kb__node: cellEntry() },
    });
    const pub = registry({ modules: [KB], cells: { kb__node: cellEntry() } });
    expect(classifyBundleDiffCore(priv, pub)).toBe("loosening");
    expect(classifyBundleDiffCore(pub, priv)).toBe("tightening");
    expect(buildSemanticRiskCardCore(priv, pub, 0).authority_delta).toContain("visibility:kb__node:private->public");
  });

  test("dropping a live module blocks with module and per-cell diagnostics", () => {
    const diags = checkSafeRetireCore(
      prev,
      registry({ cells: { wf__job: cellEntry() } }),
      { queued_signals_by_cell: { kb__node: 2 }, pending_io_by_cell: { kb__node: 1 } },
      { kb__node: 3 },
    );
    expect(diags[0]?.remedy).toContain("cannot drop module kb");
    expect(diags[0]?.measured).toBe(6);
    expect(diags.map((d) => d.remedy)).toContain("cannot retire kb__node: 3 live cells");
    expect(checkSafeRetireCore(prev, registry({}), { queued_signals_by_cell: {}, pending_io_by_cell: {} }, {})).toEqual([]);
  });
});

describe("sql view cell_type refs", () => {
  const sql = (where: string) =>
    `SELECT partition_key, scope_key FROM cells WHERE ${where} AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit`;

  test("extracts refs from predicates, IN lists, reversed equality, and CTEs", () => {
    expect(proveViewEntryWithRefsCore("v1", sql("cell_type = 'kb__secret'"), {}).cell_type_refs).toEqual(["kb__secret"]);
    expect(proveViewEntryWithRefsCore("v2", sql("cell_type IN ('app', 'kb__secret')"), {}).cell_type_refs).toEqual(["app", "kb__secret"]);
    expect(proveViewEntryWithRefsCore("v3", sql("'kb__secret' = cell_type"), {}).cell_type_refs).toEqual(["kb__secret"]);
    const cte = `WITH picked AS (SELECT partition_key, scope_key FROM cells WHERE cell_type = 'kb__secret' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key)) SELECT partition_key, scope_key FROM picked WHERE (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit`;
    expect(proveViewEntryWithRefsCore("v4", cte, {}).cell_type_refs).toContain("kb__secret");
  });

  test("reprove blocks root view over private cell_type and module view without scope_key bind", () => {
    const proven = proveViewEntryWithRefsCore("app_view", sql("cell_type = 'kb__secret'"), {}).entry;
    const bundle = {
      bundle_sha256: "e".repeat(64),
      bundle_dir: "/tmp/bundle",
      registry: registry({
        modules: [KB],
        cells: { kb__secret: cellEntry() },
        views: { app_view: proven },
      }),
      contracts_dts: "",
      cell_js_files: { "views/app_view.sql": utf8Bytes(sql("cell_type = 'kb__secret'")) },
      vault_refs: [],
    };
    let caught: CapcliDomainError | undefined;
    try {
      assertBundleViewsCanonicalCore(bundle);
    } catch (err) {
      if (err instanceof CapcliDomainError) caught = err;
    }
    expect(caught?.diagnostic.code).toBe(DiagCode.E_VERIFY_SCOPE);
  });
});

describe("bundle seed module exclusion", () => {
  test("extensions, tsconfig, and non-source module files never enter bundle_sha seed", () => {
    expect(isRuntimeArchiveEntry("modules/kb/cells/kb__node.ts")).toBe(true);
    expect(isRuntimeArchiveEntry("modules/kb/contracts/views/kb__graph.ts")).toBe(true);
    expect(isRuntimeArchiveEntry("modules/kb/extensions/graph.ts")).toBe(false);
    expect(isRuntimeArchiveEntry("modules/kb/tsconfig.json")).toBe(false);
    expect(isRuntimeArchiveEntry("modules/kb/contracts.d.ts")).toBe(false);
    expect(isRuntimeArchiveEntry("modules/kb/scenarios/kb__basic.ts")).toBe(false);
    const manifest = {
      capcli_version: "1.0.0",
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      modules: [KB],
    };
    const seedOf = (entries: SourceArchive["entries"]) =>
      buildManifestSeedJsonCore({
        archive: { entries },
        system_manifest: manifest,
        cells: {},
        views: {},
        resources: {},
        external_views: {},
        sha256_bytes: (bytes) => createHash("sha256").update(bytes).digest("hex"),
      });
    const base = seedOf([{ path: "modules/kb/cells/kb__node.ts", bytes: utf8Bytes("x") }]);
    expect(
      seedOf([
        { path: "modules/kb/cells/kb__node.ts", bytes: utf8Bytes("x") },
        { path: "modules/kb/extensions/graph.ts", bytes: utf8Bytes("changed") },
        { path: "modules/kb/tsconfig.json", bytes: utf8Bytes("{}") },
      ]),
    ).toBe(base);
    expect(base).toContain('"modules"');
    expect(base).toContain(KB.sha256);
  });
});

describe("registry modules emission", () => {
  test("merged RegistryJson carries sorted exact module entries; seed modules identical; empty omitted", () => {
    const manifest = {
      capcli_version: "1.0.0",
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      modules: [WF, { ...KB, exports: { ...KB.exports, cells: ["kb__node", "kb__aaa"], resources: ["kb__vault", "kb__api"] } }],
    };
    const emitted = emitRegistryJsonCore("e".repeat(64), manifest, {}, {}, {}, {});
    expect(emitted.modules?.map((entry) => entry.id)).toEqual(["kb", "wf"]);
    expect(emitted.modules?.[0]).toEqual({
      id: "kb",
      source: "modules/kb",
      sha256: KB.sha256,
      exports: {
        cells: ["kb__aaa", "kb__node"],
        views: ["kb__nodes"],
        external_views: ["kb__graph.impact"],
        resources: ["kb__api", "kb__vault"],
      },
    });
    expect(emitted.modules?.[1]).toEqual(WF);
    const seed: Record<string, unknown> = JSON.parse(
      buildManifestSeedJsonCore({
        archive: { entries: [] },
        system_manifest: manifest,
        cells: {},
        views: {},
        resources: {},
        external_views: {},
        sha256_bytes: (bytes) => createHash("sha256").update(bytes).digest("hex"),
      }),
    );
    expect(seed["modules"]).toEqual(emitted.modules);
    const bare = { capcli_version: "1.0.0", limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS };
    expect(emitRegistryJsonCore("e".repeat(64), bare, {}, {}, {}, {}).modules).toBeUndefined();
    expect(emitRegistryJsonCore("e".repeat(64), { ...bare, modules: [] }, {}, {}, {}, {}).modules).toBeUndefined();
  });
});

describe("module staging", () => {
  const roots: string[] = [];
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-modules-"));
    roots.push(dir);
    return dir;
  };
  const writeFile = (dir: string, rel: string, text: string): void => {
    const path = join(dir, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const manifest_text = (files: Readonly<Record<string, string>>, ids: readonly string[] = ["kb"]): string => {
    const modules = ids.map((id) => {
      const entries = Object.entries(files)
        .filter(([path]) => path.startsWith(`modules/${id}/`))
        .map(([path, text]) => ({ rel_path: path.slice(`modules/${id}/`.length), bytes: utf8Bytes(text) }))
        .filter((entry) => !entry.rel_path.startsWith("extensions/") && entry.rel_path !== "tsconfig.json");
      return {
        id,
        source: `modules/${id}`,
        sha256: computeModuleDigestCore(entries),
        exports: { cells: [`${id}__node`], views: [], external_views: [], resources: [] },
      };
    });
    return JSON.stringify({
      capcli_version: "1.0.0",
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      modules,
    });
  };
  const stage = (files: Readonly<Record<string, string>>, ids: readonly string[] = ["kb"], manifestOverride?: string): string => {
    const dir = makeDir();
    for (const [rel, text] of Object.entries(files)) writeFile(dir, rel, text);
    writeFile(dir, "system.manifest", manifestOverride ?? manifest_text(files, ids));
    return dir;
  };
  const errorOf = (fn: () => unknown): CapcliDomainError => {
    try {
      fn();
    } catch (err) {
      if (err instanceof CapcliDomainError) return err;
      throw err;
    }
    throw new Error("expected throw");
  };
  const baseFiles: Readonly<Record<string, string>> = {
    "cells/app.ts": "export const app = 1;\n",
    "lib/root_helper.ts": "export const rootHelper = 1;\n",
    "modules/kb/cells/kb__node.ts": "export const node = 1;\n",
    "modules/kb/cells/kb__node/helper.ts": "export const helper = 1;\n",
    "modules/kb/lib/helper.ts": "export const kbHelper = 1;\n",
    "modules/kb/views/kb__nodes.sql": "SELECT 1;\n",
    "modules/kb/resources/kb__api.ts": "export const api = 1;\n",
    "modules/kb/contracts/views/kb__graph.ts": "export const graph = 1;\n",
    "modules/kb/scenarios/kb__basic.ts": "export const basic = 1;\n",
    "modules/kb/extensions/graph.ts": "export const ext = 1;\n",
    "modules/kb/tsconfig.json": "{}\n",
  };

  test("ownership tracked on every staged kind; extensions and tsconfig excluded", () => {
    const sources = readStagedSourceTexts(stage(baseFiles));
    expect(sources.cell_sources["kb__node"]?.module_id).toBe("kb");
    expect(sources.cell_sources["app"]?.module_id).toBeUndefined();
    expect(sources.cell_support_sources[0]?.module_id).toBe("kb");
    expect(sources.cell_support_sources[0]?.cell_id).toBe("kb__node");
    expect(sources.resource_sources["kb__api"]?.module_id).toBe("kb");
    expect(sources.external_view_sources["kb__graph"]?.module_id).toBe("kb");
    expect(Object.values(sources.scenario_sources)[0]?.module_id).toBe("kb");
    expect(sources.views[0]?.module_id).toBe("kb");
    expect(sources.lib_file_locs).toEqual([1]);
    expect(sources.module_lib_file_locs).toEqual({ kb: [1] });
    expect(Object.keys(sources.lib_sources)).toEqual(["lib/root_helper.ts", "modules/kb/lib/helper.ts"]);
    expect(JSON.stringify(sources)).not.toContain("extensions/graph");
  });

  test("digest tamper fails E_VERIFY_COMPILE; CRLF sources match LF digest", () => {
    const tampered = { ...baseFiles, "modules/kb/cells/kb__node.ts": "export const node = 2;\n" };
    const dir = stage(tampered, ["kb"], manifest_text(baseFiles));
    const err = errorOf(() => readStagedSourceTexts(dir));
    expect(err.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(err.diagnostic.remedy).toContain("module kb sha256 mismatch");
    const crlf = { ...baseFiles, "modules/kb/cells/kb__node.ts": "export const node = 1;\r\n" };
    expect(readStagedSourceTexts(stage(crlf, ["kb"], manifest_text(baseFiles))).cell_sources["kb__node"]?.module_id).toBe("kb");
  });

  test("flat depth-1 only: nested, private, unknown, unexpected, malformed all fail closed", () => {
    const cases: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
      [{ ...baseFiles, "modules/kb/modules/wf/cells/wf__job.ts": "export const j = 1;\n" }, "nested module"],
      [{ ...baseFiles, "modules/kb/cells/private/kb__secret.ts": "export const s = 1;\n" }, "private path"],
      [{ ...baseFiles, "modules/zz/cells/zz__node.ts": "export const z = 1;\n" }, "not declared"],
      [{ ...baseFiles, "modules/kb/README.md": "hi\n" }, "unexpected module file"],
      [{ ...baseFiles, "Modules/kb/cells/kb__node.ts": "export const n = 1;\n" }, "malformed module path"],
      [{ ...baseFiles, "cells/private/app.ts": "export const a = 1;\n" }, "private path"],
    ];
    for (const [files, needle] of cases) {
      const err = errorOf(() => readStagedSourceTexts(stage(files)));
      expect(err.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
      expect(err.diagnostic.remedy).toContain(needle);
    }
  });

  test("symlink inside a module fails closed", () => {
    if (process.platform === "win32") return;
    const dir = stage(baseFiles);
    symlinkSync(join(dir, "cells", "app.ts"), join(dir, "modules", "kb", "lib", "linked.ts"));
    const err = errorOf(() => readStagedSourceTexts(dir));
    expect(err.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(err.diagnostic.remedy).toContain("symlink forbidden");
  });

  test("symlink to outside target and symlinked modules dir fail closed", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "capcli-outside-"));
    try {
      writeFileSync(join(outside, "evil.ts"), "export const evil = 1;\n");
      const dir = stage(baseFiles);
      symlinkSync(join(outside, "evil.ts"), join(dir, "modules", "kb", "lib", "evil.ts"));
      expect(errorOf(() => readStagedSourceTexts(dir)).diagnostic.remedy).toContain("symlink forbidden");
      const dir2 = stage(baseFiles);
      rmSync(join(dir2, "modules"), { recursive: true, force: true });
      symlinkSync(outside, join(dir2, "modules"));
      expect(errorOf(() => readStagedSourceTexts(dir2)).diagnostic.remedy).toContain("symlink forbidden");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("prefix and duplicate entrypoints fail at staging", () => {
    const rootQualified = { ...baseFiles, "cells/kb__rogue.ts": "export const r = 1;\n" };
    expect(errorOf(() => readStagedSourceTexts(stage(rootQualified))).diagnostic.code).toBe(DiagCode.E_VERIFY_SCOPE);
    const unprefixed = { ...baseFiles, "modules/kb/cells/node.ts": "export const n = 1;\n" };
    expect(errorOf(() => readStagedSourceTexts(stage(unprefixed))).diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
    const dupCell = { ...baseFiles, "cells/app/index.ts": "export const a = 2;\n" };
    expect(errorOf(() => readStagedSourceTexts(stage(dupCell))).diagnostic.remedy).toContain("duplicate entrypoint for cell app");
    const dupResource = { ...baseFiles, "resources/kb__api.ts": "export const a = 1;\n" };
    expect(errorOf(() => readStagedSourceTexts(stage(dupResource))).diagnostic.code).toBe(DiagCode.E_VERIFY_SCOPE);
  });

  test("module slice collects only that module; absent siblings allowed; zero-entry declared module fails", () => {
    const files = {
      ...baseFiles,
      "modules/wf/cells/wf__node.ts": "export const job = 1;\n",
    };
    const dir = stage(files, ["kb", "wf"]);
    const sliced = readStagedSourceTexts(dir, "kb");
    expect(Object.keys(sliced.cell_sources)).toEqual(["kb__node"]);
    expect(Object.keys(sliced.resource_sources)).toEqual(["kb__api"]);
    const slicedArchiveFiles = Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith("modules/kb/")));
    const slicedDir = stage(slicedArchiveFiles, ["kb", "wf"], manifest_text(files, ["kb", "wf"]));
    expect(Object.keys(readStagedSourceTexts(slicedDir, "kb").cell_sources)).toEqual(["kb__node"]);
    const emptyDir = stage({ "cells/app.ts": "export const app = 1;\n" }, ["kb"], manifest_text(baseFiles));
    const err = errorOf(() => readStagedSourceTexts(emptyDir, "kb"));
    expect(err.diagnostic.code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(err.diagnostic.remedy).toContain("module kb declared in system.manifest has no sources");
    const unknownDir = stage({ ...baseFiles, "modules/zz/cells/zz__node.ts": "export const z = 1;\n" });
    expect(errorOf(() => readStagedSourceTexts(unknownDir, "zz")).diagnostic.remedy).toContain("not declared");
  });

  test("cleanup staging roots", () => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    expect(roots.length).toBeGreaterThan(0);
  });
});

describe("module verify integration", () => {
  const instanceConfigJson = JSON.stringify({
    env: "sim",
    profile: "embedded",
    servers: [],
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: "mock" },
    endpoints: {},
    vault: { backend: "plaintext" },
    max_workers: 2,
  });
  const cellSource = (id: string, extra = ""): string =>
    `import { cell, s } from "@capcli/sdk";\n${extra}export default cell("${id}").doc("${id} cell").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]) })).messages({ create: { schema: s.object({ id: s.string() }), require_clean: true, transitions: [["null", "open"], ["open", "open"]] } }).handlers({ create: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] }).fixtures((f) => [f.turn({ name: "create", golden: true, state: null, message: "create", payload: { id: "x1" }, expect_effects: [{ kind: "Mutate" }] })]).build();\n`;
  const viewSql = (cellType: string): string =>
    `SELECT partition_key, scope_key, status FROM cells WHERE cell_type = '${cellType}' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n`;
  const resourceSource = (id: string, webhook = ""): string =>
    `import { resource, s } from "@capcli/sdk";\nexport default resource("${id}").http({ base_url_ref: "endpoint://${id}_base", auth: { type: "bearer", vault_ref: "vault://${id}_key" }, rate_limit: { calls_per_min: 60, calls_per_month: 1000 } }).operations({ echo: { method: "POST", path: "/echo", delivery: "idempotent", idempotency_header: "Idempotency-Key", req: s.object({ id: s.string() }), res: s.object({ id: s.string() }), sim_mock: { id: "sim" } } })${webhook}.build();\n`;
  const externalSource = (view: string): string =>
    `import { externalView, int, s } from "@capcli/sdk";\nexport default externalView("kb__graph", "${view}").doc("kb graph ${view}").taint_policy("aggregate").params(s.object({ root: s.string() })).row(s.object({ id: s.string(), depth: s.int() })).sim_mock([{ id: "n2", depth: int(1) }]).build();\n`;

  const workspaceFiles = (overrides: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> => ({
    "cells/app.ts": cellSource("app"),
    "scenarios/app_basic.ts":
      'import { scenario } from "@capcli/sdk";\nexport default scenario("app_basic").scope("tenant_a").run(async (t) => { await t.emit("kb__node.create", { id: "n1" }); await t.drain(); });\n',
    "modules/kb/lib/helper.core.ts": 'export const kbNote = "kb";\n',
    "modules/kb/cells/kb__node.ts":
      'import { cell, s } from "@capcli/sdk";\nimport { kbNote } from "../lib/helper.core.js";\nexport default cell("kb__node").doc("kb node").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]), note: s.string() })).rights(["emit:kb__secret.record"]).messages({ create: { schema: s.object({ id: s.string() }), require_clean: true, transitions: [["null", "open"], ["open", "open"]] } }).handlers({ create: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open", note: kbNote }), ctx.send("kb__secret.record", { id: payload.id })] }).fixtures((f) => [f.turn({ name: "create", golden: true, state: null, message: "create", payload: { id: "n1" }, expect_effects: [{ kind: "Mutate" }, { kind: "Send" }] })]).build();\n',
    "modules/kb/cells/kb__secret.ts":
      'import { cell, s } from "@capcli/sdk";\nexport default cell("kb__secret").doc("kb secret").partitioned("id").state(s.object({ id: s.string(), status: s.enum(["open"]) })).messages({ record: { schema: s.object({ id: s.string() }), require_clean: true, transitions: [["null", "open"], ["open", "open"]] } }).subscribes({ "topic.kb__events": { schema: s.object({ id: s.string() }), require_clean: false, transitions: [["null", "open"], ["open", "open"]], handle: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] } }).handlers({ record: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] }).fixtures((f) => [f.turn({ name: "record", golden: true, state: null, message: "record", payload: { id: "s1" }, expect_effects: [{ kind: "Mutate" }] })]).build();\n',
    "modules/kb/views/kb__nodes.sql": viewSql("kb__node"),
    "modules/kb/views/kb__secrets.sql": viewSql("kb__secret"),
    "modules/kb/resources/kb__api.ts": resourceSource("kb__api"),
    "modules/kb/resources/kb__vault.ts": resourceSource(
      "kb__vault",
      '.webhook({ signature_header: "x-sig", scheme: "hmac_sha256", vault_ref: "vault://kb__vault_whsec", tolerance_seconds: 300, target: "kb__secret.record", scope_key_from: "$.scope_key", partition_key_from: "$.id", payload_map: { id: "$.id" } })',
    ),
    "modules/kb/contracts/views/kb__graph.ts": externalSource("impact"),
    "modules/kb/contracts/views/kb__graph_internal.ts": externalSource("internal"),
    "modules/kb/scenarios/kb__basic.ts":
      'import { scenario } from "@capcli/sdk";\nexport default scenario("kb__basic").scope("tenant_a").run(async (t) => { await t.emit("kb__secret.record", { id: "s1" }); await t.drain(); });\n',
    "modules/kb/extensions/graph.ts": "export const ext = 1;\n",
    "modules/kb/tsconfig.json": "{}\n",
    "modules/wf/cells/wf__hidden.ts": cellSource("wf__hidden")
      .replace("status: s.enum", "note: s.string(), status: s.enum")
      .replace('status: "open" })]', 'note: "wf", status: "open" })]')
      .replaceAll("create", "start"),
    ...overrides,
  });

  const archiveOf = (files: Readonly<Record<string, string>>): SourceArchive => {
    const digestOf = (id: string): string =>
      computeModuleDigestCore(
        Object.entries(files)
          .filter(([path]) => path.startsWith(`modules/${id}/`))
          .map(([path, text]) => ({ rel_path: path.slice(`modules/${id}/`.length), bytes: utf8Bytes(text) }))
          .filter((entry) => !entry.rel_path.startsWith("extensions/") && entry.rel_path !== "tsconfig.json"),
      );
    const manifest = JSON.stringify({
      capcli_version: "1.0.0",
      view_providers: ["kb__graph"],
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      modules: [
        {
          id: "kb",
          source: "modules/kb",
          sha256: digestOf("kb"),
          exports: {
            cells: ["kb__node"],
            views: ["kb__nodes"],
            external_views: ["kb__graph.impact"],
            resources: ["kb__api"],
          },
        },
        {
          id: "wf",
          source: "modules/wf",
          sha256: digestOf("wf"),
          exports: { cells: [], views: [], external_views: [], resources: [] },
        },
      ],
    });
    return {
      entries: [
        { path: "system.manifest", bytes: utf8Bytes(manifest) },
        ...Object.entries(files).map(([path, text]) => ({ path, bytes: utf8Bytes(text) })),
      ],
    };
  };

  const withStore = async <T>(fn: (store: ReturnType<typeof openEngineStore>, dir: string) => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-modules-verify-"));
    const store = openEngineStore(join(dir, "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, "inst_modules", instanceConfigJson);
      return await fn(store, dir);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };

  test("fast verify emits registry modules, public contracts omit private surface", async () => {
    await withStore(async (store) => {
      const report = await verifySystemArchive(store, archiveOf(workspaceFiles()), { fast: true });
      const failed = report.stages.filter((stage) => !stage.ok);
      expect(failed.map((stage) => `${stage.stage}:${stage.diagnostics.map((d) => d.remedy).join(";")}`)).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.cells).toContain("kb__node");
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.cells).not.toContain("kb__secret");
      expect(report.registry.modules?.find((m) => m.id === "wf")?.exports.cells).not.toContain("wf__hidden");
      expect(report.registry.modules?.every((m) => !m.exports.cells.includes("app"))).toBe(true);
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.views).toContain("kb__nodes");
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.views).not.toContain("kb__secrets");
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.external_views).toContain("kb__graph.impact");
      expect(report.registry.modules?.find((m) => m.id === "kb")?.exports.external_views).not.toContain("kb__graph.internal");
      expect(report.contracts_dts).toContain('"kb__node.create"');
      expect(report.contracts_dts).not.toContain("kb__secret");
      expect(report.contracts_dts).not.toContain("kb__secrets");
      expect(report.contracts_dts).not.toContain("kb__vault");
      expect(report.contracts_dts).not.toContain("kb__graph.internal");
      expect(report.contracts_dts).not.toContain("wf__hidden");
    });
  }, 120_000);

  test("bundle sha ignores module extensions and tracks module source", async () => {
    await withStore(async (store) => {
      const base = await verifySystemArchive(store, archiveOf(workspaceFiles()), { fast: true });
      const extChanged = await verifySystemArchive(
        store,
        archiveOf(workspaceFiles({ "modules/kb/extensions/graph.ts": "export const ext = 2;\n" })),
        { fast: true },
      );
      expect(extChanged.bundle_sha256).toBe(base.bundle_sha256);
      const sourceChanged = await verifySystemArchive(
        store,
        archiveOf(workspaceFiles({ "modules/kb/lib/helper.core.ts": 'export const kbNote = "kb2";\n' })),
        { fast: true },
      );
      expect(sourceChanged.bundle_sha256).not.toBe(base.bundle_sha256);
    });
  }, 120_000);

  test("full verify scenario isolation: module private emit passes, root private emit fails closed", async () => {
    await withStore(async (store) => {
      const report = await verifySystemArchive(store, archiveOf(workspaceFiles()), {});
      const failed = report.stages.filter((stage) => !stage.ok);
      expect(failed.map((stage) => `${stage.stage}:${stage.diagnostics.map((d) => d.remedy).join(";")}`)).toEqual([]);
      expect(report.ok).toBe(true);
    });
    await withStore(async (store) => {
      const bad = workspaceFiles({
        "scenarios/app_basic.ts":
          'import { scenario } from "@capcli/sdk";\nexport default scenario("app_basic").scope("tenant_a").run(async (t) => { await t.emit("kb__secret.record", { id: "s9" }); await t.drain(); });\n',
      });
      const report = await verifySystemArchive(store, archiveOf(bad), {});
      expect(report.ok).toBe(false);
      const scenarioStage = report.stages.find((stage) => stage.stage === "scenarios");
      expect(scenarioStage?.ok).toBe(false);
      expect(scenarioStage?.diagnostics.map((d) => d.code)).toContain(DiagCode.E_CONTRACT_VIOLATION);
    });
  }, 180_000);

  test("module slice verify writes module-local contracts without sibling leak", async () => {
    await withStore(async (store, dir) => {
      const files = Object.fromEntries(Object.entries(workspaceFiles()).filter(([path]) => path.startsWith("modules/kb/")));
      const worktreeDir = join(dir, "worktree");
      mkdirSync(worktreeDir, { recursive: true });
      const report = await verifySystemArchive(store, archiveOf({ ...workspaceFiles(), ...files }), {
        fast: true,
        slice: "kb",
        worktree_dir: worktreeDir,
      });
      expect(report.ok).toBe(true);
      const contracts = await Bun.file(join(worktreeDir, "contracts.d.ts")).text();
      expect(contracts).toContain('"kb__secret.record"');
      expect(contracts).toContain('"kb__secrets"');
      expect(contracts).not.toContain("wf__hidden");
    });
  }, 120_000);
});
