import {
  type EngineStore,
  assertWorkspaceSystemManifest,
  authenticatePermit,
  grantPermit,
  initMirrorSeed,
  initRuntimeMeta,
  narrowScopeKey,
  openEngineStore,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
  readInstanceFileConfig,
  readJournalByCorrScoped,
  redactSecrets,
  syncInstanceConfigFromFile,
  synthesizePii,
} from "@capcli/engine";
import { emitContractsDtsCore, fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { ensureVaultKeyFile } from "@capcli/io-server";
import {
  DiagCode,
  FROZEN_LIMITS,
  type InitCommandOptions,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  SKILL_MD_FILE,
  STARTER_CONTRACTS_DTS,
  type SchemaNode,
  type VerbResult,
  assertSafeId,
  canonicalizeJcs,
  decodeUtf8,
  isArrayOf,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  parseSystemManifest,
  utf8Bytes,
} from "@capcli/protocol";
import {
  fileExists,
  generateEd25519KeyPairSync,
  hmacSha256Hex,
  isAbsolutePath,
  isPathInsideDir,
  joinPath,
  listDir,
  newTraceId,
  nowMs,
  pathExists,
  readConfinedBytes,
  readOptionalTextFile,
  relativePath,
  removeTree,
  resolveCanonicalPath,
  writeAtomicBytes,
  writePrivateKeyFileAtomic,
  writeTextFile,
} from "@capcli/runtime";
import { materializeEmbeddedSdk, materializeWorktreeSdk, syncSkillMd } from "./assets.wire.js";
import { openReadonlyStore } from "./bus.wire.js";
import { createS3Deps, resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
import {
  type InitTemplatePlan,
  applyInitTemplatePlan,
  renderInstanceConfig,
  renderModuleTsconfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
  resolveInitTemplatePlan,
  templateDryRunResult,
  templatePlanData,
} from "./init-template.wire.js";
import { assertKnownSliceOrModuleCore, fail, moduleIdsOfRegistryCore, toJcsObjectCore, verbOk } from "./policy.core.js";
import type { RemoteControlRpc, SurfaceContext } from "./surface.types.js";

interface ActiveContracts {
  readonly dts: string;
  readonly registry: RegistryJson | null;
}

export function activeContracts(ctx: SurfaceContext): ActiveContracts {
  if (!pathExists(ctx.store_path)) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const store = openReadonlyStore(ctx, true);
  try {
    assertWorkspaceSystemManifest(ctx.workspace_dir);
    return readActiveContracts(store);
  } finally {
    store.close();
  }
}

function readActiveContracts(store: EngineStore): ActiveContracts {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const dts = bundle.contracts_dts.length > 0 ? bundle.contracts_dts : STARTER_CONTRACTS_DTS;
  return { dts, registry: readActiveRegistry(store) };
}

export function knownCellIds(ctx: SurfaceContext): ReadonlySet<string> {
  const known = new Set<string>();
  for (const entry of listDir(`${ctx.workspace_dir}/cells`)) known.add(entry.replace(/\.ts$/, ""));
  const { registry } = activeContracts(ctx);
  for (const cellId of Object.keys(registry?.cells ?? {})) known.add(cellId);
  return known;
}

function knownModuleIds(ctx: SurfaceContext, registry?: RegistryJson | null): ReadonlySet<string> {
  const known = new Set<string>(moduleIdsOfRegistryCore(registry ?? activeContracts(ctx).registry));
  const manifestText = readOptionalTextFile(`${ctx.workspace_dir}/system.manifest`);
  if (manifestText !== null) {
    for (const entry of parseSystemManifest(manifestText).modules ?? []) known.add(entry.id);
  }
  return known;
}

function assertKnownInitSlice(ctx: SurfaceContext, slice: string, registry?: RegistryJson | null): void {
  assertKnownSliceOrModuleCore(knownCellIds(ctx), knownModuleIds(ctx, registry), slice);
}

function initModeOf(head: string | undefined, options: InitCommandOptions): string {
  if (head === "scaffold" || options.from_corr !== undefined) return "scaffold";
  if (head === "resource" || options.openapi !== undefined) return "resource";
  if (head === "worktree" || options.slice !== undefined) return "worktree";
  return options.refresh_surface ? "refresh-surface" : "workspace";
}

export function dryRunPlan(ctx: SurfaceContext, options: InitCommandOptions, positional: readonly string[]): VerbResult {
  if (options.profile !== undefined || options.template !== undefined) return templateDryRunResult(ctx, options);
  const head = positional[0];
  const mode = initModeOf(head, options);
  if (options.slice !== undefined && options.slice.length > 0) assertKnownInitSlice(ctx, options.slice);
  const mirror = mode === "workspace" ? resolveWorkspaceMirror(ctx.workspace_dir, options.mirror) : undefined;
  const wouldWrite: Record<string, readonly string[]> = {
    workspace: [
      ".capcli-root",
      "system.manifest",
      "tsconfig.json",
      SKILL_MD_FILE,
      ".capcli/worktree/contracts.d.ts",
      `${ctx.state_dir}/private/capcli.db`,
    ],
    scaffold: ["<scaffold file>"],
    resource: [`resources/${positional[1] ?? "api"}.ts`],
    worktree:
      options.slice !== undefined && knownModuleIds(ctx).has(options.slice)
        ? [
            ".capcli/worktree/sdk",
            ".capcli/worktree/contracts.d.ts",
            `modules/${options.slice}/contracts.d.ts`,
            `modules/${options.slice}/tsconfig.json`,
          ]
        : [".capcli/worktree/sdk", ".capcli/worktree/contracts.d.ts"],
    "refresh-surface": [
      ".capcli/worktree/contracts.d.ts",
      "tsconfig.json",
      SKILL_MD_FILE,
      `${ctx.state_dir}/private/capcli.db instance_config_json reload from instance.json`,
    ],
  };
  return verbOk(
    "init",
    {
      dry_run: true,
      mode,
      env: options.env ?? "dev",
      ...(mirror !== undefined ? { mirror } : {}),
      ...(options.slice !== undefined ? { slice: options.slice } : {}),
      would_write: wouldWrite[mode] ?? [],
    },
    "capcli init",
  );
}

export function ensureBundleSigningKey(state_dir: string): string {
  const keyPath = joinPath(state_dir, "private", "keys", "bundle-signing.key");
  if (!fileExists(keyPath)) writePrivateKeyFileAtomic(keyPath, generateEd25519KeyPairSync().privateKeyPem);
  return keyPath;
}

const createTracker = () => {
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExists(path)) createdPaths.push(path);
    return path;
  };
  return {
    track,
    rollback: () => {
      for (const p of createdPaths.reverse()) removeTree(p);
    },
  };
};

interface InitFilesInput {
  readonly workspace_dir: string;
  readonly state_dir: string;
  readonly instanceId: string;
  readonly instanceConfigJson: string;
  readonly rootToken: string;
  readonly agentToken: string | null;
  readonly mirror_uri: string | undefined;
  readonly rpc_addr: string | undefined;
  readonly seed: boolean;
  readonly track: (p: string) => string;
  readonly ctx: SurfaceContext;
  readonly templatePlan?: InitTemplatePlan | undefined;
}

const writeInitFiles = (input: InitFilesInput): string => {
  const {
    workspace_dir,
    state_dir,
    instanceId,
    instanceConfigJson,
    rootToken,
    agentToken,
    mirror_uri: mirrorUri,
    rpc_addr: rpcAddr,
    seed,
    track,
    ctx,
    templatePlan,
  } = input;
  writeAtomicBytes(`${state_dir}/private/instance.json`, utf8Bytes(instanceConfigJson), { mode: 0o600, dirMode: 0o700 });
  writeAtomicBytes(`${state_dir}/private/keys/root.key`, utf8Bytes(rootToken), { mode: 0o600, dirMode: 0o700 });
  ensureBundleSigningKey(state_dir);
  const vaultKeyPath = ensureVaultKeyFile(state_dir);
  if (agentToken !== null) writeAtomicBytes(`${state_dir}/private/keys/agent.key`, utf8Bytes(agentToken), { mode: 0o600, dirMode: 0o700 });
  materializeEmbeddedSdk(`${state_dir}/public`);
  writeTextFile(`${state_dir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  track(`${workspace_dir}/.capcli/worktree`);
  materializeWorktreeSdk(`${workspace_dir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
  writeTextFile(track(`${workspace_dir}/system.manifest`), templatePlan?.systemManifestText ?? renderWorkspaceManifest());
  writeTextFile(track(`${workspace_dir}/tsconfig.json`), renderWorktreeTsconfig());
  track(`${workspace_dir}/${SKILL_MD_FILE}`);
  syncSkillMd(workspace_dir);
  if (seed) {
    writeTextFile(track(`${workspace_dir}/cells/starter.ts`), renderScaffoldTarget("cell", "starter"));
    writeTextFile(track(`${workspace_dir}/views/starter.sql`), renderScaffoldTarget("view", "starter"));
    writeTextFile(track(`${workspace_dir}/scenarios/starter.ts`), renderScaffoldTarget("scenario", "starter"));
  }
  if (templatePlan !== undefined) applyInitTemplatePlan(ctx, templatePlan, track);
  writeTextFile(track(`${workspace_dir}/.capcli-root`), renderRootConfig(instanceId, mirrorUri, rpcAddr));
  return vaultKeyPath;
};

function assertWorkspaceUninitialized(ctx: SurfaceContext): void {
  if (fileExists(ctx.store_path) || fileExists(`${ctx.workspace_dir}/.capcli-root`)) {
    fail(DiagCode.E_CONTRACT_VIOLATION, "workspace already initialized; run capcli init --refresh-surface", { culprit: "caller" });
  }
}

async function runInitWorkspaceVerb(
  ctx: SurfaceContext,
  options: InitCommandOptions,
  templatePlan?: InitTemplatePlan,
): Promise<VerbResult> {
  const { workspace_dir, state_dir } = ctx;
  const mirrorUri = resolveWorkspaceMirror(workspace_dir, options.mirror);
  assertWorkspaceUninitialized(ctx);
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const instanceConfigJson = renderInstanceConfig(env, templatePlan?.servers ?? []);
  const tracker = createTracker();
  for (const p of [
    state_dir,
    `${state_dir}/private`,
    `${state_dir}/private/keys`,
    `${state_dir}/public`,
    ctx.store_path,
    `${ctx.store_path}-wal`,
    `${ctx.store_path}-shm`,
    `${state_dir}/private/instance.json`,
    `${state_dir}/private/keys/root.key`,
    `${state_dir}/private/keys/agent.key`,
    `${state_dir}/private/keys/bundle-signing.key`,
    `${state_dir}/private/keys/vault.key`,
    `${state_dir}/public/contracts.d.ts`,
  ])
    tracker.track(p);
  let store: EngineStore | undefined;
  try {
    store = openEngineStore(ctx.store_path, { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.db_path, instanceId, nowMs(), createS3Deps());
      const granted = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "*",
        rights: ["*"],
        turn_budget: 1_000_000,
      });
      const agentGranted =
        env !== "prod" || options.scope_key !== undefined
          ? grantPermit(store, {
              root_id: granted.permit_id,
              principal: "agent",
              taint: env === "prod" ? "untrusted" : "clean",
              scope_key: options.scope_key ?? "*",
              rights: ["view:*"],
              turn_budget: 1_000,
            })
          : null;
      const vaultKeyPath = writeInitFiles({
        workspace_dir: workspace_dir,
        state_dir: state_dir,
        instanceId,
        instanceConfigJson,
        rootToken: granted.token,
        agentToken: agentGranted?.token ?? null,
        mirror_uri: mirrorUri,
        rpc_addr: options.rpc_addr,
        seed: Boolean(options.seed),
        track: tracker.track,
        ctx,
        templatePlan,
      });
      return verbOk(
        "init",
        {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: joinPath(state_dir, "private", "keys", "root.key"),
          bundle_signing_key_path: joinPath(state_dir, "private", "keys", "bundle-signing.key"),
          vault_key_path: vaultKeyPath,
          vault_backend: "aes256gcm",
        },
        "capcli status",
        { state_modified: true },
      );
    } finally {
      store.close();
    }
  } catch (err) {
    tracker.rollback();
    throw err;
  }
}

function readFetchProfile(ctx: SurfaceContext): string | undefined {
  if (!fileExists(ctx.store_path)) return readInstanceFileConfig(ctx.state_dir)?.profile;
  const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir });
  try {
    return readInstanceConfig(store).profile;
  } finally {
    store.close();
  }
}

function readLocalOpenApiSpec(ctx: SurfaceContext, openapi: string): string {
  const localPath = isAbsolutePath(openapi) ? openapi : joinPath(ctx.workspace_dir, openapi);
  if (!fileExists(localPath)) fail(DiagCode.E_NEEDS_INPUT, `openapi spec file not found: ${openapi}`);
  if (!isPathInsideDir(localPath, ctx.workspace_dir))
    fail(DiagCode.E_CONTRACT_VIOLATION, `openapi spec path escapes workspace: ${openapi}`, { culprit: "caller" });
  const confinedRel = relativePath(resolveCanonicalPath(ctx.workspace_dir), resolveCanonicalPath(localPath)).replaceAll("\\", "/");
  return decodeUtf8(readConfinedBytes(ctx.workspace_dir, confinedRel, FROZEN_LIMITS.MAX_RPC_BYTES));
}

async function runInitResourceVerb(
  ctx: SurfaceContext,
  resourceId: string,
  openapi: string,
  options: InitCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  if (options.fetch && readFetchProfile(ctx) === "isolated")
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      "remote OpenAPI fetch is in-process egress and never runs under profile isolated; download the spec to a workspace file and run capcli init resource with the local file, or fetch during embedded/bootstrap init before switching the instance to isolated",
      { culprit: "caller" },
    );
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetch) };
  const synced = options.fetch ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, readLocalOpenApiSpec(ctx, openapi));
  writeTextFile(joinPath(ctx.workspace_dir, "resources", `${synced.resource_id}.ts`), synced.generated_ts);
  return verbOk(
    "init",
    { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    `capcli inspect resource:${synced.resource_id}`,
    { state_modified: true },
  );
}

function resolveCellMessageSchema(registry: RegistryJson, target: string): SchemaNode {
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell" || parsed.msg_name.length === 0)
    fail(DiagCode.E_SCHEMA_DRIFT, `target ${target} does not resolvePath to a cell message; refusing to scaffold unsanitized`);
  const cell = Object.hasOwn(registry.cells, parsed.cell_id) ? registry.cells[parsed.cell_id] : undefined;
  if (cell === undefined) fail(DiagCode.E_SCHEMA_DRIFT, `cell ${parsed.cell_id} not present in active registry`);
  const msg = Object.hasOwn(cell.messages, parsed.msg_name) ? cell.messages[parsed.msg_name] : undefined;
  if (msg === undefined) fail(DiagCode.E_SCHEMA_DRIFT, `message ${parsed.msg_name} not present in registry for cell ${parsed.cell_id}`);
  return msg.schema;
}

const effectKindsOf = (effects: JcsValue): readonly string[] =>
  isArrayOf(effects)
    ? effects.map((e) => (isJcsObject(e) && typeof e["kind"] === "string" && e["kind"].length > 0 ? e["kind"] : "Unknown"))
    : [];

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: InitCommandOptions): VerbResult {
  if (fromCorr.length === 0) fail(DiagCode.E_NEEDS_INPUT, "missing --from-corr value");
  const store = openEngineStore(ctx.store_path, { kind: "readonly", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir });
  try {
    const auth = authenticatePermit(store, { bearer_token: options.permit ?? ctx.permit_token, host_uid: ctx.host_uid }, nowMs());
    const registry = readActiveRegistry(store);
    if (registry === null) fail(DiagCode.E_SCHEMA_DRIFT, "no active bundle registry; cannot scrub --from-corr replay safely");
    const first = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scope_key))[0];
    if (first === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `no journal rows for corr_id ${fromCorr}`);
    const schema = resolveCellMessageSchema(registry, first.target);
    const effects = parseJcs(first.effects_json);
    const scrubbed = {
      target: first.target,
      input: synthesizePii(redactSecrets(parseJcs(first.input_json), schema), schema, fromCorr, hmacSha256Hex),
      effects,
    };
    const kind = options.to_kind ?? "fixture";
    return verbOk(
      "init",
      { corr_id: fromCorr, kind, code: renderScaffoldFromCorr(scrubbed, kind, fromCorr, effectKindsOf(effects)) },
      "capcli verify --fast",
    );
  } finally {
    store.close();
  }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string, rpc: RemoteControlRpc): Promise<VerbResult> {
  const local = activeContracts(ctx);
  assertKnownInitSlice(ctx, sliceCell, local.registry);
  const sliceModule = sliceCell.length > 0 && knownModuleIds(ctx, local.registry).has(sliceCell) ? sliceCell : undefined;
  const worktreeDir = `${ctx.workspace_dir}/.capcli/worktree`;
  const localDts =
    sliceModule !== undefined && local.registry !== null
      ? emitContractsDtsCore(local.registry, { kind: "module", module_id: sliceModule }, local.registry.modules)
      : local.dts;
  materializeWorktreeSdk(worktreeDir, localDts);
  let contractsDts = localDts;
  if (ctx.endpoint !== undefined) {
    const res = await rpc.invoke_control_verb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permit_token);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) {
      contractsDts = dts;
      writeTextFile(`${worktreeDir}/contracts.d.ts`, dts);
    }
  }
  const moduleFiles =
    sliceModule === undefined
      ? {}
      : (() => {
          const moduleDir = `${ctx.workspace_dir}/modules/${sliceModule}`;
          writeTextFile(`${moduleDir}/contracts.d.ts`, contractsDts);
          writeTextFile(`${moduleDir}/tsconfig.json`, renderModuleTsconfig());
          return {
            module: sliceModule,
            module_contracts_dts: `${moduleDir}/contracts.d.ts`,
            module_tsconfig: `${moduleDir}/tsconfig.json`,
          };
        })();
  return verbOk(
    "init",
    {
      worktree: worktreeDir,
      slice: sliceCell.length > 0 ? sliceCell : null,
      contracts_dts: `${worktreeDir}/contracts.d.ts`,
      ...moduleFiles,
    },
    "capcli verify --fast",
    { state_modified: true },
  );
}

function initScaffoldKind(positional: readonly string[], opts: InitCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.to_kind === "fixture" || opts.to_kind === "mock") fail(DiagCode.E_NEEDS_INPUT, `--to-${opts.to_kind} requires --from-corr`);
  return opts.to_kind === "scenario" ? "scenario" : "cell";
}

function reloadInstanceConfig(ctx: SurfaceContext): JcsObject {
  if (!fileExists(ctx.store_path)) return { instance_config_reloaded: false };
  if (fileExists(joinPath(ctx.state_dir, "public", "daemon.json")))
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      "stop the daemon with capcli down before capcli init --refresh-surface reloads instance.json into instance_config_json",
      { culprit: "caller", next_command: "capcli down" },
    );
  const fileConfig = readInstanceFileConfig(ctx.state_dir);
  const probe = openReadonlyStore(ctx, true);
  try {
    const pinned = readInstanceConfig(probe);
    if (fileConfig === null || canonicalizeJcs(fileConfig) === canonicalizeJcs(pinned))
      return { instance_config_reloaded: true, env: pinned.env, sim_mode: pinned.sim.mode, servers: pinned.servers.length };
  } finally {
    probe.close();
  }
  const store = openEngineStore(ctx.store_path, { kind: "bootstrap", must_exist: true });
  try {
    const config = syncInstanceConfigFromFile(store, ctx.state_dir);
    return { instance_config_reloaded: true, env: config.env, sim_mode: config.sim.mode, servers: config.servers.length };
  } finally {
    store.close();
  }
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const reloaded = reloadInstanceConfig(ctx);
  ensureBundleSigningKey(ctx.state_dir);
  const worktreeDir = `${ctx.workspace_dir}/.capcli/worktree`;
  const active = activeContracts(ctx);
  materializeWorktreeSdk(worktreeDir, active.dts);
  materializeEmbeddedSdk(`${ctx.state_dir}/public`);
  writeTextFile(`${ctx.state_dir}/public/contracts.d.ts`, active.dts);
  const tsconfig = renderWorktreeTsconfig();
  writeTextFile(`${ctx.workspace_dir}/tsconfig.json`, tsconfig);
  syncSkillMd(ctx.workspace_dir);
  return verbOk("init", { tsconfig, worktree: worktreeDir, slice: null, ...reloaded }, "capcli status", { state_modified: true });
}

const runInitScaffoldVerb = (workspace_dir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult => {
  const safeName = assertSafeId(name, "scaffold_name");
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFile(`${workspace_dir}/${relPath}`, renderScaffoldTarget(kind, safeName));
  return verbOk("init", { file: relPath }, "capcli verify --fast", { state_modified: true });
};

const isScaffoldKindPos = (value: string | undefined): boolean => value === "cell" || value === "view" || value === "scenario";

const routeScaffoldSubVerb = (
  workspace_dir: string,
  options: InitCommandOptions,
  positional: readonly string[],
): VerbResult | undefined => {
  if (positional[0] !== "scaffold" || options.from_corr !== undefined) return undefined;
  const name = isScaffoldKindPos(positional[1]) ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
  return runInitScaffoldVerb(workspace_dir, initScaffoldKind(positional, options), name);
};

async function runInitTemplateVerb(ctx: SurfaceContext, options: InitCommandOptions): Promise<VerbResult> {
  const plan = resolveInitTemplatePlan(ctx, options);
  const result = await runInitWorkspaceVerb(ctx, options, plan);
  return { ...result, data: toJcsObjectCore({ ...result.data, ...templatePlanData(plan) }) };
}

const resourceIdOf = (positional: readonly string[]): string =>
  positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");

export async function runInitVerb(
  ctx: SurfaceContext,
  options: InitCommandOptions,
  positional: readonly string[],
  rpc: RemoteControlRpc,
): Promise<VerbResult> {
  if (options.dry_run) return dryRunPlan(ctx, options, positional);
  if (options.profile !== undefined || options.template !== undefined) return runInitTemplateVerb(ctx, options);
  const scaffold = routeScaffoldSubVerb(ctx.workspace_dir, options, positional);
  if (scaffold !== undefined) return scaffold;
  if (options.openapi !== undefined) return runInitResourceVerb(ctx, resourceIdOf(positional), options.openapi, options);
  if (options.from_corr !== undefined) return runInitFromCorrVerb(ctx, options.from_corr, options);
  if (positional[0] === "worktree" || options.slice !== undefined) return runInitWorktreeVerb(ctx, options.slice ?? "", rpc);
  return options.refresh_surface ? runInitSurfaceRefreshVerb(ctx) : runInitWorkspaceVerb(ctx, options);
}
