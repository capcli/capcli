import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  FROZEN_LIMITS,
  type JcsValue,
  type RuntimeEnv,
  SYSTEM_MANIFEST_VERSION,
  type ScaffoldTargetKind,
  type ServerConfig,
} from "@capcli/protocol";

const SDK_SPEC = "@capcli/sdk";
const toJson = (value: Readonly<Record<string, unknown>>): string => `${JSON.stringify(value, null, 2)}\n`;
const idLit = (name: string): string => JSON.stringify(name);

const effectLits = (kinds: readonly string[]): string => kinds.map((k) => `{ kind: ${idLit(k)} }`).join(", ");

const FROM_CORR_RENDERERS: Readonly<Record<ScaffoldTargetKind, (name: string, payload: string, effectKinds: readonly string[]) => string>> =
  {
    fixture: (name, payload, effectKinds) =>
      `export const fixture = { name: ${idLit(name)}, golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [${effectLits(effectKinds)}] };\n`,
    mock: (name, payload) => `export const mock = { name: ${idLit(name)}, sim_mock: ${payload} };\n`,
    cell: (name, payload, effectKinds) =>
      `import { cell, s } from ${JSON.stringify(SDK_SPEC)};\nconst captured = ${payload};\nexport default cell(${idLit(name)}).doc("Scaffolded from corr").partitioned("id").state(s.object({ id: s.string(), captured: s.string() })).messages({ replay: { schema: s.object({ id: s.string(), captured: s.string() }) } }).handlers({ replay: ({ ctx, payload }) => [ctx.mutate(payload)] }).fixtures((f) => [f.turn({ name: "replay", golden: true, state: null, message: "replay", payload: { id: ${idLit(name)}, captured: JSON.stringify(captured) }, expectEffects: [${effectLits(effectKinds)}] })]).build();\n`,
    scenario: (name, payload) =>
      `import { scenario } from ${JSON.stringify(SDK_SPEC)};\nexport default scenario(${idLit(name)}).scope("tenant_a").run(async (t) => { await t.emit("cell.msg", ${payload}); await t.drain(); });\n`,
  };

const TARGET_RENDERERS: Readonly<Record<"cell" | "view" | "scenario", (name: string) => string>> = {
  cell: (name) =>
    `import { cell, s } from ${JSON.stringify(SDK_SPEC)};\nexport default cell(${idLit(name)}).doc("Starter cell").partitioned("id").state(s.object({ id: s.string() })).messages({ ping: { schema: s.object({ id: s.string() }) } }).handlers({ ping: ({ ctx, payload }) => [ctx.mutate({ id: payload.id })] }).fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { id: "1" }, expectEffects: [{ kind: "Mutate" }] })]).build();\n`,
  view: (name) =>
    `SELECT partition_key, scope_key, status FROM cells WHERE cell_type = '${name.replaceAll("'", "''")}' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n`,
  scenario: (name) =>
    `import { scenario } from ${JSON.stringify(SDK_SPEC)};\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.assert(true, "ready"); });\n`,
};

export const renderRootConfig = (instanceId: string, mirrorUri?: string, endpoint?: string): string =>
  toJson({ instance_id: instanceId, ...(mirrorUri ? { mirror: mirrorUri } : {}), ...(endpoint ? { endpoint } : {}) });

export const renderWorkspaceManifest = (): string =>
  toJson({ capcli_version: SYSTEM_MANIFEST_VERSION, limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS });

const tsconfigCore = (prefix: string, include: readonly string[], exclude: readonly string[]): string =>
  toJson({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      skipLibCheck: true,
      paths: Object.fromEntries(
        ["sdk", "protocol", "wire", "ext-sdk"].map((name) => [
          `@capcli/${name}`,
          [`${prefix}.capcli/worktree/${name}/index.d.ts`, `${prefix}.capcli/worktree/${name}/index.ts`],
        ]),
      ),
    },
    include,
    exclude,
  });

export const renderWorktreeTsconfig = (): string =>
  tsconfigCore(
    "./",
    [
      "cells/**/*.ts",
      "resources/**/*.ts",
      "scenarios/**/*.ts",
      "contracts/**/*.ts",
      "extensions/**/*.ts",
      ".capcli/worktree/contracts.d.ts",
    ],
    ["modules/**"],
  );

export const renderModuleTsconfig = (): string =>
  tsconfigCore(
    "../../",
    ["cells/**/*.ts", "resources/**/*.ts", "scenarios/**/*.ts", "contracts/**/*.ts", "lib/**/*.ts", "./contracts.d.ts"],
    ["extensions/**", "modules/**"],
  );

export const renderScaffoldFromCorr = (
  scrubbedPayload: JcsValue,
  targetKind: ScaffoldTargetKind,
  name: string,
  effectKinds: readonly string[],
): string => FROM_CORR_RENDERERS[targetKind](name, JSON.stringify(scrubbedPayload, null, 2), effectKinds);

export const renderScaffoldTarget = (kind: "cell" | "view" | "scenario", name: string): string => TARGET_RENDERERS[kind](name);

export const renderInstanceConfig = (env: RuntimeEnv, servers: readonly ServerConfig[] = []): string =>
  toJson({
    env,
    profile: env === "prod" ? "isolated" : "embedded",
    servers,
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: env === "prod" ? "prod-only" : "mock" },
    endpoints: {},
    vault: { backend: "aes256gcm" },
    max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
  });
