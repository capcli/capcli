import {
  authenticatePermit,
  grantPermit,
  initMirrorSeed,
  initRuntimeMeta,
  narrowScopeKey,
  openEngineStore,
  readActiveRegistry,
  readJournalByCorrScopedAdapter,
  redactSecrets,
  synthesizePii,
} from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { type JcsValue, type SchemaNode, STARTER_CONTRACTS_DTS, createCapcliError, parseTargetPrefix } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import {
  type SurfaceContext,
  type VerbCommandOptions,
  type VerbResult,
  fileExistsAdapter,
  generateSkillMd,
  materializeEmbeddedSdkAdapter,
  materializeWorktreeSdk,
  newTraceIdAdapter,
  readOptionalTextFileAdapter,
  resolveWorkspaceMirrorCore,
  writeTextFileAdapter,
} from "@capcli/surface";
import { assertSafeId } from "@dyffr/contracts";
import { invokeRpcControlVerb } from "./rpc-client.wire";
import {
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { isPathInsideDirAdapter, removePathAdapter, writeSecretFileAdapter } from "./stdio.adapter";

async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  openapi: string,
  options: VerbCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
  if (!options.fetchRemote && !fileExistsAdapter(openapi)) {
    throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
  }
  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
  }
  // NOTE(agent4): this local read must go through engine readConfinedBytesAdapter
  // (O_NOFOLLOW + workspace confinement) once agent2 exports it from @capcli/engine.
  // It is intentionally NOT vendored here; readOptionalTextFileAdapter is the
  // current temporary path and still enforces the workspace containment check above.
  const rawLocal = options.fetchRemote ? null : readOptionalTextFileAdapter(openapi);
  const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
  writeTextFileAdapter(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
  return {
    verb: "init",
    stateModified: true,
    data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    nextCommand: `capcli inspect resource:${synced.resource_id}`,
  };
}

function resolveCellMessageSchema(registry: NonNullable<ReturnType<typeof readActiveRegistry>>, target: string): SchemaNode {
  const parsed = parseTargetPrefix(target);
  if (parsed.kind !== "cell" || parsed.msgName.length === 0) {
    throw createCapcliError("E_SCHEMA_DRIFT", `target ${target} does not resolve to a cell message; refusing to scaffold unsanitized`);
  }
  const cell = Object.hasOwn(registry.cells, parsed.cellId) ? registry.cells[parsed.cellId] : undefined;
  if (cell === undefined) {
    throw createCapcliError("E_SCHEMA_DRIFT", `cell ${parsed.cellId} not present in active registry`);
  }
  const msg = Object.hasOwn(cell.messages, parsed.msgName) ? cell.messages[parsed.msgName] : undefined;
  if (msg === undefined) {
    throw createCapcliError("E_SCHEMA_DRIFT", `message ${parsed.msgName} not present in registry for cell ${parsed.cellId}`);
  }
  return msg.schema;
}

const effectKindsOf = (effects: JcsValue): readonly string[] =>
  Array.isArray(effects)
    ? effects.map((e) => (isJcsObject(e) && typeof e["kind"] === "string" && e["kind"].length > 0 ? e["kind"] : "Unknown"))
    : [];

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: VerbCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
  const store = openEngineStore(ctx.storePath);
  try {
    const auth = authenticatePermit(store, {
      bearerToken: options.permit ?? ctx.permitToken,
      hostUid: ctx.hostUid,
    });
    const registry = readActiveRegistry(store);
    if (registry === null) {
      throw createCapcliError("E_SCHEMA_DRIFT", "no active bundle registry; cannot scrub --from-corr replay safely");
    }
    const rows = readJournalByCorrScopedAdapter(store, fromCorr, narrowScopeKey(auth.scope_key, options.scopeKey));
    const first = rows[0];
    if (first === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
    const schema = resolveCellMessageSchema(registry, first.target);
    const input = parseJcs(first.input_json);
    const effects = parseJcs(first.effects_json);
    // Fail closed: scrub with a non-null schema so secrets are redacted and PII
    // synthesized before the payload is embedded in generated scaffold code.
    const scrubbedInput = synthesizePii(redactSecrets(input, schema), schema, fromCorr);
    const scrubbed = { target: first.target, input: scrubbedInput, effects };
    const kind = options.toKind ?? "fixture";
    const code = renderScaffoldFromCorrCore(scrubbed, kind, fromCorr, effectKindsOf(effects));
    return { verb: "init", stateModified: false, data: { corr_id: fromCorr, kind, code }, nextCommand: "capcli verify --fast" };
  } finally {
    store.close();
  }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Promise<VerbResult> {
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (ctx.endpoint !== undefined) {
    const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) writeTextFileAdapter(`${worktreeDir}/contracts.d.ts`, dts);
  }
  return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
}

async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  if (fileExistsAdapter(ctx.storePath) || fileExistsAdapter(`${workspaceDir}/.capcli-root`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
  }
  const env = options.env ?? "dev";
  const instanceId = newTraceIdAdapter();
  const mirrorUri = resolveWorkspaceMirrorCore(workspaceDir, options.mirror);
  const instanceConfigJson = renderInstanceConfigCore(env);
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExistsAdapter(path)) createdPaths.push(path);
    return path;
  };
  let store: ReturnType<typeof openEngineStore> | undefined;
  try {
    // Track every path this verb may create so a mid-flight failure rolls the
    // workspace back completely — including inside a pre-existing stateDir.
    track(stateDir);
    track(`${stateDir}/private`);
    track(`${stateDir}/private/keys`);
    track(`${stateDir}/public`);
    track(ctx.storePath);
    track(`${ctx.storePath}-wal`);
    track(`${ctx.storePath}-shm`);
    track(`${stateDir}/private/instance.json`);
    track(`${stateDir}/private/keys/root.key`);
    track(`${stateDir}/private/keys/agent.key`);
    store = openEngineStore(ctx.storePath);
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
      const granted = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "*",
        rights: ["*"],
        turn_budget: 1_000_000,
      });
      // Prod agents never get a clean default permit: taint them untrusted and
      // keep read-only rights so a compromised agent cannot spoof clean data.
      const agentGranted =
        env !== "prod" || options.scopeKey !== undefined
          ? grantPermit(store, {
              root_id: granted.permit_id,
              principal: "agent",
              taint: env === "prod" ? "untrusted" : "clean",
              scope_key: options.scopeKey ?? "*",
              rights: ["view:*"],
              turn_budget: 1_000,
            })
          : null;
      writeSecretFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
      writeSecretFileAdapter(`${stateDir}/private/keys/root.key`, granted.token);
      if (agentGranted !== null) writeSecretFileAdapter(`${stateDir}/private/keys/agent.key`, agentGranted.token);
      materializeEmbeddedSdkAdapter(`${stateDir}/public`);
      writeTextFileAdapter(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
      if (stateDir !== `${workspaceDir}/.capcli`) {
        track(`${workspaceDir}/.capcli/worktree`);
        materializeWorktreeSdk(`${workspaceDir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
      }
      writeTextFileAdapter(track(`${workspaceDir}/system.manifest`), renderWorkspaceManifestCore());
      writeTextFileAdapter(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfigCore());
      writeTextFileAdapter(track(`${workspaceDir}/SKILL.md`), generateSkillMd());
      if (options.seed) {
        writeTextFileAdapter(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTargetCore("cell", "starter"));
        writeTextFileAdapter(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTargetCore("view", "starter"));
        writeTextFileAdapter(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTargetCore("scenario", "starter"));
      }
      writeTextFileAdapter(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
      return {
        verb: "init",
        stateModified: true,
        data: {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: `${stateDir}/private/keys/root.key`,
        },
        nextCommand: "capcli status",
      };
    } finally {
      store?.close();
    }
  } catch (err) {
    for (const p of createdPaths.reverse()) removePathAdapter(p);
    throw err;
  }
}

function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.toKind === "fixture" || opts.toKind === "mock") {
    throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
  }
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const { workspaceDir, stateDir } = ctx;
  const worktreeDir = `${workspaceDir}/.capcli/worktree`;
  // Refresh the embedded SDK + starter contracts in both the workspace worktree
  // and the state dir public surface so stale copies never shadow the CLI.
  materializeWorktreeSdk(worktreeDir, STARTER_CONTRACTS_DTS);
  materializeEmbeddedSdkAdapter(`${stateDir}/public`);
  writeTextFileAdapter(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  const tsconfig = renderWorktreeTsconfigCore();
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd());
  return {
    verb: "init",
    stateModified: true,
    data: { tsconfig, worktree: worktreeDir, slice: null },
    nextCommand: "capcli status",
  };
}

async function routeInitSubVerb(
  ctx: SurfaceContext,
  options: VerbCommandOptions,
  positional: readonly string[],
): Promise<VerbResult | undefined> {
  const workspaceDir = ctx.workspaceDir;
  if (positional[0] === "scaffold" && options.fromCorr === undefined) {
    const hasKindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
    const name = hasKindPos ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
  }
  if (options.openapi !== undefined) {
    const resourceName = positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");
    return runInitResourceVerb(workspaceDir, resourceName, options.openapi, options);
  }
  if (options.inferFromProbe !== undefined) throw createCapcliError("E_BANNED_FLAG", "--infer-from-probe is not supported", "caller");
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
  if (options.refreshSurface) return runInitSurfaceRefreshVerb(ctx);
  return undefined;
}

export async function runInitVerb(
  ctx: SurfaceContext,
  options: VerbCommandOptions,
  positional: readonly string[] = [],
): Promise<VerbResult> {
  const routed = await routeInitSubVerb(ctx, options, positional);
  if (routed !== undefined) return routed;
  return runInitWorkspaceVerb(ctx, options);
}

function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
  const safeName = assertSafeId(name, "scaffold_name");
  const content = renderScaffoldTargetCore(kind, safeName);
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFileAdapter(`${workspaceDir}/${relPath}`, content);
  return {
    verb: "init",
    stateModified: true,
    data: { file: relPath },
    nextCommand: "capcli verify --fast",
  };
}
