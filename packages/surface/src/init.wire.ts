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
  createCapcliError,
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
import {
  type InitTemplatePlan,
  applyInitTemplatePlan,
  resolveInitTemplatePlan,
  templateDryRunResult,
  templatePlanData,
} from "./init-template.wire.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { materializeEmbeddedSdk, materializeWorktreeSdk } from "./materialize.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import {
  renderInstanceConfig,
  renderModuleTsconfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";
import { syncSkillMd } from "./skill.wire.js";
import { openReadonlyStore } from "./store-open.wire.js";
import { assertKnownSliceOrModuleCore, moduleIdsOfRegistryCore } from "./surface-policy.core.js";
import type { RemoteControlRpc, SurfaceContext } from "./surface.types.js";

export function activeContracts(ctx: SurfaceContext): {
  readonly dts: string;
  readonly registry: RegistryJson | null;
} {
  if (!pathExists(ctx.storePath)) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const store = openReadonlyStore(ctx, true);
  try {
    assertWorkspaceSystemManifest(ctx.workspaceDir);
    return readActiveContracts(store);
  } finally {
    store.close();
  }
}

function readActiveContracts(store: EngineStore): ReturnType<typeof activeContracts> {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const dts = bundle.contracts_dts.length > 0 ? bundle.contracts_dts : STARTER_CONTRACTS_DTS;
  return { dts, registry: readActiveRegistry(store) };
}

export function knownCellIds(ctx: SurfaceContext): ReadonlySet<string> {
  const known = new Set<string>();
  for (const entry of listDir(`${ctx.workspaceDir}/cells`)) known.add(entry.replace(/\.ts$/, ""));
  const { registry } = activeContracts(ctx);
  for (const cellId of Object.keys(registry?.cells ?? {})) known.add(cellId);
  return known;
}

function knownModuleIds(ctx: SurfaceContext, registry?: RegistryJson | null): ReadonlySet<string> {
  const known = new Set<string>(moduleIdsOfRegistryCore(registry ?? activeContracts(ctx).registry));
  const manifestText = readOptionalTextFile(`${ctx.workspaceDir}/system.manifest`);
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
  const mirror = mode === "workspace" ? resolveWorkspaceMirror(ctx.workspaceDir, options.mirror) : undefined;
  const wouldWrite: Record<string, readonly string[]> = {
    workspace: [
      ".capcli-root",
      "system.manifest",
      "tsconfig.json",
      SKILL_MD_FILE,
      ".capcli/worktree/contracts.d.ts",
      `${ctx.stateDir}/private/capcli.db`,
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
      `${ctx.stateDir}/private/capcli.db instance_config_json reload from instance.json`,
    ],
  };
  return {
    ok: true,
    verb: "init",
    stateModified: false,
    data: {
      dry_run: true,
      mode,
      env: options.env ?? "dev",
      ...(mirror !== undefined ? { mirror } : {}),
      ...(options.slice !== undefined ? { slice: options.slice } : {}),
      would_write: wouldWrite[mode] ?? [],
    },
    nextCommand: "capcli init",
  };
}

export function ensureBundleSigningKey(stateDir: string): string {
  const keyPath = joinPath(stateDir, "private", "keys", "bundle-signing.key");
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
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly instanceId: string;
  readonly instanceConfigJson: string;
  readonly rootToken: string;
  readonly agentToken: string | null;
  readonly mirrorUri: string | undefined;
  readonly rpcAddr: string | undefined;
  readonly seed: boolean;
  readonly track: (p: string) => string;
  readonly ctx: SurfaceContext;
  readonly templatePlan?: InitTemplatePlan | undefined;
}

const writeInitFiles = (input: InitFilesInput): string => {
  const {
    workspaceDir,
    stateDir,
    instanceId,
    instanceConfigJson,
    rootToken,
    agentToken,
    mirrorUri,
    rpcAddr,
    seed,
    track,
    ctx,
    templatePlan,
  } = input;
  writeAtomicBytes(`${stateDir}/private/instance.json`, utf8Bytes(instanceConfigJson), { mode: 0o600, dirMode: 0o700 });
  writeAtomicBytes(`${stateDir}/private/keys/root.key`, utf8Bytes(rootToken), { mode: 0o600, dirMode: 0o700 });
  ensureBundleSigningKey(stateDir);
  const vaultKeyPath = ensureVaultKeyFile(stateDir);
  if (agentToken !== null) writeAtomicBytes(`${stateDir}/private/keys/agent.key`, utf8Bytes(agentToken), { mode: 0o600, dirMode: 0o700 });
  materializeEmbeddedSdk(`${stateDir}/public`);
  writeTextFile(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  track(`${workspaceDir}/.capcli/worktree`);
  materializeWorktreeSdk(`${workspaceDir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
  writeTextFile(track(`${workspaceDir}/system.manifest`), templatePlan?.systemManifestText ?? renderWorkspaceManifest());
  writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfig());
  track(`${workspaceDir}/${SKILL_MD_FILE}`);
  syncSkillMd(workspaceDir);
  if (seed) {
    writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTarget("cell", "starter"));
    writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTarget("view", "starter"));
    writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTarget("scenario", "starter"));
  }
  if (templatePlan !== undefined) applyInitTemplatePlan(ctx, templatePlan, track);
  writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfig(instanceId, mirrorUri, rpcAddr));
  return vaultKeyPath;
};

function assertWorkspaceUninitialized(ctx: SurfaceContext): void {
  if (fileExists(ctx.storePath) || fileExists(`${ctx.workspaceDir}/.capcli-root`)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "workspace already initialized; run capcli init --refresh-surface",
      culprit: "caller",
    });
  }
}

async function runInitWorkspaceVerb(
  ctx: SurfaceContext,
  options: InitCommandOptions,
  templatePlan?: InitTemplatePlan,
): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
  assertWorkspaceUninitialized(ctx);
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const instanceConfigJson = renderInstanceConfig(env, templatePlan?.servers ?? []);
  const tracker = createTracker();
  for (const p of [
    stateDir,
    `${stateDir}/private`,
    `${stateDir}/private/keys`,
    `${stateDir}/public`,
    ctx.storePath,
    `${ctx.storePath}-wal`,
    `${ctx.storePath}-shm`,
    `${stateDir}/private/instance.json`,
    `${stateDir}/private/keys/root.key`,
    `${stateDir}/private/keys/agent.key`,
    `${stateDir}/private/keys/bundle-signing.key`,
    `${stateDir}/private/keys/vault.key`,
    `${stateDir}/public/contracts.d.ts`,
  ])
    tracker.track(p);
  let store: EngineStore | undefined;
  try {
    store = openEngineStore(ctx.storePath, { kind: "bootstrap" });
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId, nowMs(), createS3Deps());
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
        workspaceDir,
        stateDir,
        instanceId,
        instanceConfigJson,
        rootToken: granted.token,
        agentToken: agentGranted?.token ?? null,
        mirrorUri,
        rpcAddr: options.rpc_addr,
        seed: Boolean(options.seed),
        track: tracker.track,
        ctx,
        templatePlan,
      });
      return {
        ok: true,
        verb: "init",
        stateModified: true,
        data: {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: joinPath(stateDir, "private", "keys", "root.key"),
          bundle_signing_key_path: joinPath(stateDir, "private", "keys", "bundle-signing.key"),
          vault_key_path: vaultKeyPath,
          vault_backend: "aes256gcm",
        },
        nextCommand: "capcli status",
      };
    } finally {
      store.close();
    }
  } catch (err) {
    tracker.rollback();
    throw err;
  }
}

function readFetchProfile(ctx: SurfaceContext): string | undefined {
  if (!fileExists(ctx.storePath)) return readInstanceFileConfig(ctx.stateDir)?.profile;
  const store = openEngineStore(ctx.storePath, { kind: "existing", workspaceDir: ctx.workspaceDir, stateDir: ctx.stateDir });
  try {
    return readInstanceConfig(store).profile;
  } finally {
    store.close();
  }
}

function readLocalOpenApiSpec(ctx: SurfaceContext, openapi: string): string {
  const localPath = isAbsolutePath(openapi) ? openapi : joinPath(ctx.workspaceDir, openapi);
  if (!fileExists(localPath)) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `openapi spec file not found: ${openapi}` });
  if (!isPathInsideDir(localPath, ctx.workspaceDir))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `openapi spec path escapes workspace: ${openapi}`,
      culprit: "caller",
    });
  const confinedRel = relativePath(resolveCanonicalPath(ctx.workspaceDir), resolveCanonicalPath(localPath)).replaceAll("\\", "/");
  return decodeUtf8(readConfinedBytes(ctx.workspaceDir, confinedRel, FROZEN_LIMITS.MAX_RPC_BYTES));
}

async function runInitResourceVerb(
  ctx: SurfaceContext,
  resourceId: string,
  openapi: string,
  options: InitCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  if (options.fetch && readFetchProfile(ctx) === "isolated")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy:
        "remote OpenAPI fetch is in-process egress and never runs under profile isolated; download the spec to a workspace file and run capcli init resource with the local file, or fetch during embedded/bootstrap init before switching the instance to isolated",
      culprit: "caller",
    });
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetch) };
  const synced = options.fetch ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, readLocalOpenApiSpec(ctx, openapi));
  writeTextFile(joinPath(ctx.workspaceDir, "resources", `${synced.resource_id}.ts`), synced.generated_ts);
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    nextCommand: `capcli inspect resource:${synced.resource_id}`,
  };
}

function resolveCellMessageSchema(registry: NonNullable<ReturnType<typeof readActiveRegistry>>, target: string): SchemaNode {
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell" || parsed.msgName.length === 0)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `target ${target} does not resolvePath to a cell message; refusing to scaffold unsanitized`,
    });
  const cell = Object.hasOwn(registry.cells, parsed.cellId) ? registry.cells[parsed.cellId] : undefined;
  if (cell === undefined)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `cell ${parsed.cellId} not present in active registry` });
  const msg = Object.hasOwn(cell.messages, parsed.msgName) ? cell.messages[parsed.msgName] : undefined;
  if (msg === undefined)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `message ${parsed.msgName} not present in registry for cell ${parsed.cellId}`,
    });
  return msg.schema;
}

const effectKindsOf = (effects: JcsValue): readonly string[] =>
  isArrayOf(effects)
    ? effects.map((e) => (isJcsObject(e) && typeof e["kind"] === "string" && e["kind"].length > 0 ? e["kind"] : "Unknown"))
    : [];

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: InitCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "missing --from-corr value" });
  const store = openEngineStore(ctx.storePath, { kind: "readonly", workspaceDir: ctx.workspaceDir, stateDir: ctx.stateDir });
  try {
    const auth = authenticatePermit(store, { bearerToken: options.permit ?? ctx.permitToken, hostUid: ctx.hostUid }, nowMs());
    const registry = readActiveRegistry(store);
    if (registry === null)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: "no active bundle registry; cannot scrub --from-corr replay safely",
      });
    const first = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scope_key))[0];
    if (first === undefined)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `no journal rows for corr_id ${fromCorr}` });
    const schema = resolveCellMessageSchema(registry, first.target);
    const effects = parseJcs(first.effects_json);
    const scrubbed = {
      target: first.target,
      input: synthesizePii(redactSecrets(parseJcs(first.input_json), schema), schema, fromCorr, hmacSha256Hex),
      effects,
    };
    const kind = options.to_kind ?? "fixture";
    return {
      ok: true,
      verb: "init",
      stateModified: false,
      data: { corr_id: fromCorr, kind, code: renderScaffoldFromCorr(scrubbed, kind, fromCorr, effectKindsOf(effects)) },
      nextCommand: "capcli verify --fast",
    };
  } finally {
    store.close();
  }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string, rpc: RemoteControlRpc): Promise<VerbResult> {
  const local = activeContracts(ctx);
  assertKnownInitSlice(ctx, sliceCell, local.registry);
  const sliceModule = sliceCell.length > 0 && knownModuleIds(ctx, local.registry).has(sliceCell) ? sliceCell : undefined;
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const localDts =
    sliceModule !== undefined && local.registry !== null
      ? emitContractsDtsCore(local.registry, { kind: "module", module_id: sliceModule }, local.registry.modules)
      : local.dts;
  materializeWorktreeSdk(worktreeDir, localDts);
  let contractsDts = localDts;
  if (ctx.endpoint !== undefined) {
    const res = await rpc.invokeControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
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
          const moduleDir = `${ctx.workspaceDir}/modules/${sliceModule}`;
          writeTextFile(`${moduleDir}/contracts.d.ts`, contractsDts);
          writeTextFile(`${moduleDir}/tsconfig.json`, renderModuleTsconfig());
          return {
            module: sliceModule,
            module_contracts_dts: `${moduleDir}/contracts.d.ts`,
            module_tsconfig: `${moduleDir}/tsconfig.json`,
          };
        })();
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: {
      worktree: worktreeDir,
      slice: sliceCell.length > 0 ? sliceCell : null,
      contracts_dts: `${worktreeDir}/contracts.d.ts`,
      ...moduleFiles,
    },
    nextCommand: "capcli verify --fast",
  };
}

function initScaffoldKind(positional: readonly string[], opts: InitCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.to_kind === "fixture" || opts.to_kind === "mock")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `--to-${opts.to_kind} requires --from-corr` });
  return opts.to_kind === "scenario" ? "scenario" : "cell";
}

function reloadInstanceConfig(ctx: SurfaceContext): JcsObject {
  if (!fileExists(ctx.storePath)) return { instance_config_reloaded: false };
  if (fileExists(joinPath(ctx.stateDir, "public", "daemon.json")))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "stop the daemon with capcli down before capcli init --refresh-surface reloads instance.json into instance_config_json",
      culprit: "caller",
      nextCommand: "capcli down",
    });
  const fileConfig = readInstanceFileConfig(ctx.stateDir);
  const probe = openReadonlyStore(ctx, true);
  try {
    const pinned = readInstanceConfig(probe);
    if (fileConfig === null || canonicalizeJcs(fileConfig) === canonicalizeJcs(pinned))
      return { instance_config_reloaded: true, env: pinned.env, sim_mode: pinned.sim.mode, servers: pinned.servers.length };
  } finally {
    probe.close();
  }
  const store = openEngineStore(ctx.storePath, { kind: "bootstrap", mustExist: true });
  try {
    const config = syncInstanceConfigFromFile(store, ctx.stateDir);
    return { instance_config_reloaded: true, env: config.env, sim_mode: config.sim.mode, servers: config.servers.length };
  } finally {
    store.close();
  }
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const reloaded = reloadInstanceConfig(ctx);
  ensureBundleSigningKey(ctx.stateDir);
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const active = activeContracts(ctx);
  materializeWorktreeSdk(worktreeDir, active.dts);
  materializeEmbeddedSdk(`${ctx.stateDir}/public`);
  writeTextFile(`${ctx.stateDir}/public/contracts.d.ts`, active.dts);
  const tsconfig = renderWorktreeTsconfig();
  writeTextFile(`${ctx.workspaceDir}/tsconfig.json`, tsconfig);
  syncSkillMd(ctx.workspaceDir, active.registry);
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: { tsconfig, worktree: worktreeDir, slice: null, ...reloaded },
    nextCommand: "capcli status",
  };
}

const runInitScaffoldVerb = (workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult => {
  const safeName = assertSafeId(name, "scaffold_name");
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFile(`${workspaceDir}/${relPath}`, renderScaffoldTarget(kind, safeName));
  return { ok: true, verb: "init", stateModified: true, data: { file: relPath }, nextCommand: "capcli verify --fast" };
};

const isScaffoldKindPos = (value: string | undefined): boolean => value === "cell" || value === "view" || value === "scenario";

const routeScaffoldSubVerb = (workspaceDir: string, options: InitCommandOptions, positional: readonly string[]): VerbResult | undefined => {
  if (positional[0] !== "scaffold" || options.from_corr !== undefined) return undefined;
  const name = isScaffoldKindPos(positional[1]) ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
  return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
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
  const scaffold = routeScaffoldSubVerb(ctx.workspaceDir, options, positional);
  if (scaffold !== undefined) return scaffold;
  if (options.openapi !== undefined) return runInitResourceVerb(ctx, resourceIdOf(positional), options.openapi, options);
  if (options.from_corr !== undefined) return runInitFromCorrVerb(ctx, options.from_corr, options);
  if (positional[0] === "worktree" || options.slice !== undefined) return runInitWorktreeVerb(ctx, options.slice ?? "", rpc);
  return options.refresh_surface ? runInitSurfaceRefreshVerb(ctx) : runInitWorkspaceVerb(ctx, options);
}
