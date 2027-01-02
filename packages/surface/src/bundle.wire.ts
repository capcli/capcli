import {
  type EngineStore,
  type MirrorBinding,
  assertMirrorFreshForWrite,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  matchPermitRightCore,
  readActiveRegistry,
  readInstanceConfig,
  readRuntimeMeta,
  recordVerifiedBundleSha,
  shipMirrorForWrite,
} from "@capcli/engine";
import { type SignedStagedBundle, loadStagedBundle } from "@capcli/engine";
import {
  applyBundleCutover,
  bundleArtifactsWithSig,
  materializeStagedBundle,
  resolveQueuedApply,
  verifySystemArchive,
} from "@capcli/governance";
import {
  type ApplyCommandOptions,
  type ApplyResult,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type Principal,
  type RegistryJson,
  type RuntimeEnv,
  SHA256_HEX_RE,
  SKILL_MD_FILE,
  type SourceArchive,
  type StagedBundleArtifact,
  TOKEN_CAGE,
  type VaultRef,
  type VerbResult,
  type VerifyCommandOptions,
  type VerifyReport,
  archivePathModule,
  assertSafeRelativePath,
  assertTokenCage,
  bannedFlagsInText,
  createDiagnostic,
  decodeUtf8,
  filterArchiveEntries,
  fromEntries,
  normalizeArchiveEntries,
  objectEntries,
  parseSystemManifest,
  utf8Bytes,
} from "@capcli/protocol";
import { collectArchiveEntries, createSemaphore, encodeBase64, fileExists, joinPath, nowMs, readOptionalTextFile } from "@capcli/runtime";
import {
  SKILL_MD_CARD,
  checkSkillDriftCore,
  embeddedAssetsDir,
  readSkillMdFile,
  surfaceAssetsRootDir,
  syncSkillMd,
  writeBundleFiles,
} from "./assets.wire.js";
import { BUNDLE_ENTRY_RE, readExportedBundleDir, readLatestBundleSha, validateBundleExportFilesCore } from "./bundle-export.wire.js";
import { createBusVaultCheck, resolveRequestPermit } from "./bus.wire.js";
import { assertKnownSliceOrModuleCore, fail, moduleIdsOfRegistryCore, verbOk } from "./policy.core.js";
import { projectCaps } from "./projection.core.js";
import type { SurfaceContext } from "./surface.types.js";

async function resolvePendingApplyVerb(input: {
  readonly store: EngineStore;
  readonly opts: ApplyCommandOptions;
  readonly principal: Principal;
  readonly state_dir: string;
  readonly bundlesDir: string;
  readonly snapshotDir: string;
  readonly workspace_dir: string;
  readonly vault_check: (refs: readonly VaultRef[]) => Promise<void>;
  readonly mirror?: MirrorBinding | undefined;
}): Promise<VerbResult | undefined> {
  const { store, opts, principal, state_dir, bundlesDir, snapshotDir, workspace_dir, vault_check, mirror } = input;
  if (opts.approve !== undefined) {
    const resolved = await resolveQueuedApply({
      store,
      pending_id: opts.approve,
      action: "approve",
      principal,
      state_dir: state_dir,
      bundles_dir: bundlesDir,
      snapshot_dir: snapshotDir,
      vault_check,
      mirror,
    });
    if (resolved.outcome === "applied") {
      syncSkillMd(workspace_dir);
    }
    return verbOk("apply", { outcome: resolved.outcome }, "capcli status", { state_modified: true });
  }
  if (opts.reject !== undefined) {
    return verbOk(
      "apply",
      {
        outcome: (
          await resolveQueuedApply({
            store,
            pending_id: opts.reject,
            action: "reject",
            principal,
            state_dir: state_dir,
            bundles_dir: bundlesDir,
            snapshot_dir: snapshotDir,
            vault_check,
            mirror,
          })
        ).outcome,
      },
      "capcli status",
    );
  }
  return undefined;
}

function resolveApplyTargetBundle(
  target: string,
  bundlesDir: string,
  remote: boolean,
  state_dir: string,
  runtimeEnv: RuntimeEnv,
  verifiedBundleSha: string | null,
): StagedBundleArtifact {
  if (target.length > 0 && !SHA256_HEX_RE.test(target)) {
    if (!remote && fileExists(`${target}/registry.json`))
      return readExportedBundleDir(target, (name) => BUNDLE_ENTRY_RE.test(name), { state_dir: state_dir, runtimeEnv });
    fail(DiagCode.E_CONTRACT_VIOLATION, `invalid bundle sha or missing bundle_dir ${target}`);
  }
  const bundleSha = target.length > 0 ? target : (verifiedBundleSha ?? readLatestBundleSha(bundlesDir));
  if (bundleSha === null)
    fail(DiagCode.E_NEEDS_INPUT, "no unambiguous staged bundle; run capcli verify, then capcli apply <bundle_sha256>", {
      culprit: "caller",
    });
  return loadStagedBundle(bundlesDir, bundleSha, runtimeEnv);
}

export async function runApplyVerb(store: EngineStore, ctx: SurfaceContext, opts: ApplyCommandOptions, target = ""): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!matchPermitRightCore(auth.rights, "apply")) {
    fail(DiagCode.E_PERMISSION_DENIED, "missing right apply");
  }
  if ((opts.approve !== undefined || opts.reject !== undefined) && auth.scope_key !== "*")
    fail(DiagCode.E_SCOPE_DENIED, "pending apply approval/rejection requires root scope");
  const bundlesDir = `${ctx.state_dir}/public/bundles`;
  const snapshotDir = `${ctx.state_dir}/private/snapshots`;
  const supervisor = ctx.supervisor;
  const vault_check =
    supervisor !== undefined
      ? async (refs: readonly VaultRef[]): Promise<void> => void (await supervisor.vault_check(refs))
      : createBusVaultCheck(ctx.state_dir);
  const pending = await resolvePendingApplyVerb({
    store,
    opts,
    principal: auth.principal,
    state_dir: ctx.state_dir,
    bundlesDir,
    snapshotDir,
    workspace_dir: ctx.workspace_dir,
    vault_check,
    mirror: ctx.mirror,
  });
  if (pending !== undefined) return pending;
  const stagedBundle = resolveApplyTargetBundle(
    target,
    bundlesDir,
    ctx.mode === "remote",
    ctx.state_dir,
    readInstanceConfig(store).env,
    readRuntimeMeta(store).verified_bundle_sha,
  );
  const prevRegistry = readActiveRegistry(store);
  const worktreeDir = `${ctx.workspace_dir}/.capcli/worktree`;
  const res = await applyBundleCutover(
    store,
    stagedBundle,
    prevRegistry,
    {
      env: opts.env,
      principal: auth.principal,
      root_id: auth.root_id,
      proposed_by: auth.id,
      intent: opts.intent,
      base_bundle_sha: prevRegistry?.bundle_sha256 ?? null,
      stage: opts.stage === true || opts.dry_run === true,
      state_dir: ctx.state_dir,
      bundles_dir: bundlesDir,
      snapshot_dir: snapshotDir,
      worktree_dir: fileExists(worktreeDir) ? worktreeDir : undefined,
    },
    undefined,
    { vault_check, mirror: ctx.mirror },
  );
  if (res.outcome === "pending_approval")
    fail(DiagCode.E_APPROVAL_REQUIRED, `Human steward must run: capcli apply --approve ${res.pending_id ?? ""}`, {
      culprit: "caller",
      measured: 1,
      ceiling: 0,
      next_command: `capcli apply --approve ${res.pending_id ?? ""}`,
      op_id: res.pending_id,
    });
  if (res.outcome === "applied") {
    syncSkillMd(ctx.workspace_dir);
  }
  return buildApplyVerbResult(res);
}

export function buildApplyVerbResult(res: ApplyResult): VerbResult {
  return verbOk(
    "apply",
    {
      outcome: res.outcome,
      bundle_sha256: res.bundle_sha256,
      change_class: res.change_class,
      risk_card: {
        authority_delta: [...res.risk_card.authority_delta],
        egress_delta: [...res.risk_card.egress_delta],
        golden_changed: [...res.risk_card.golden_changed],
        affected_cells: res.risk_card.affected_cells,
        ...(res.risk_card.unchanged_modules !== undefined ? { unchanged_modules: [...res.risk_card.unchanged_modules] } : {}),
        ...(res.risk_card.changed_modules !== undefined ? { changed_modules: [...res.risk_card.changed_modules] } : {}),
      },
      ...(res.pending_id !== undefined ? { pending_id: res.pending_id } : {}),
      ...(res.snapshot_id !== undefined ? { snapshot_id: res.snapshot_id } : {}),
    },
    "capcli status",
    { state_modified: res.outcome === "applied" },
  );
}

const verifyGate = createSemaphore(2);

function verifySurfaceConformance(
  workspace_dir: string,
  report: VerifyReport,
  actualSkillMd?: string,
  prevRegistry?: RegistryJson | null,
): readonly string[] {
  const expected = SKILL_MD_CARD;
  const activeExpected = prevRegistry !== undefined ? SKILL_MD_CARD : null;
  assertTokenCage("skill", utf8Bytes(expected).byteLength);
  const onDisk = actualSkillMd ?? readSkillMdFile(workspace_dir) ?? "";
  assertTokenCage("skill", utf8Bytes(onDisk).byteLength);
  const drift = resolveSkillDrift(onDisk, expected, activeExpected);
  appendBannedFlagDrift(onDisk, expected, drift);
  appendCageDrift(report, drift);
  appendMinimalCellDrift(drift);
  return drift;
}

const MINIMAL_CELL_MARKERS: readonly string[] = [".partitioned(", "prefetch:", "transitions:", "upcast(", "golden: true"];

function appendMinimalCellDrift(drift: string[]): void {
  let minimal: string | null;
  try {
    minimal = readOptionalTextFile(joinPath(embeddedAssetsDir("sdk"), "examples", "minimal.cell.ts"));
  } catch {
    drift.push("sdk/examples/minimal.cell.ts missing from shipped surface assets; run bun run build");
    return;
  }
  if (minimal === null) {
    drift.push("sdk/examples/minimal.cell.ts missing from shipped surface assets; run bun run build");
    return;
  }
  for (const marker of MINIMAL_CELL_MARKERS) {
    if (!minimal.includes(marker)) drift.push(`sdk/examples/minimal.cell.ts missing ${marker}`);
  }
  const guide = readOptionalTextFile(joinPath(embeddedAssetsDir("sdk"), "GUIDE.md"));
  if (guide === null || guide.length === 0) drift.push("sdk/GUIDE.md missing from shipped surface assets; run bun run build");
}

function resolveSkillDrift(onDisk: string, expected: string, activeExpected: string | null): string[] {
  const driftCand = checkSkillDriftCore(onDisk, expected);
  const driftActive = activeExpected !== null ? checkSkillDriftCore(onDisk, activeExpected) : driftCand;
  return driftCand.length <= driftActive.length ? [...driftCand] : [...driftActive];
}

function appendBannedFlagDrift(onDisk: string, expected: string, drift: string[]): void {
  const expectedFlags = new Set(bannedFlagsInText(expected));
  for (const flag of bannedFlagsInText(onDisk)) {
    if (!expectedFlags.has(flag)) drift.push(`SKILL.md contains banned flag ${flag}`);
  }
}

function appendCageDrift(report: VerifyReport, drift: string[]): void {
  const summaryBytes = utf8Bytes(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 })).byteLength;
  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
  const caps = projectCaps({
    registry: report.registry,
    permit: rootPermit,
    live_cells: [],
    ambiguous_by_resource: {},
    pending_applies: [],
    servers: [],
    opts: { attention_only: false },
    match_right: matchPermitRightCore,
  });
  if (utf8Bytes(JSON.stringify(caps)).byteLength > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
    drift.push("status --caps exceeds JSON envelope byte cage");
}

function resolveRemoteSkillText(remoteArchive: SourceArchive | undefined): string | undefined {
  if (remoteArchive === undefined) return undefined;
  const remoteSkill = remoteArchive.entries.find((e) => e.path === SKILL_MD_FILE);
  return remoteSkill !== undefined ? decodeUtf8(remoteSkill.bytes) : "";
}

function assertNoSurfaceDrift(
  store: EngineStore,
  ctx: SurfaceContext,
  report: VerifyReport,
  remoteArchive: SourceArchive | undefined,
): void {
  const prevReg = readActiveRegistry(store);
  const drift = verifySurfaceConformance(ctx.workspace_dir, report, resolveRemoteSkillText(remoteArchive), prevReg);
  if (drift.length === 0) return;
  const first = drift[0] ?? "SKILL.md drift";
  if (first.startsWith("cell ")) fail(DiagCode.E_VERIFY_COMPILE, first, { culprit: "cell" });
  fail(DiagCode.E_VERIFY_SCOPE, first, {
    culprit: "caller",
    measured: drift.length,
    ceiling: 0,
    next_command: "capcli init --refresh-surface",
  });
}

export function exportVerifyClientFiles(
  bundle: SignedStagedBundle,
  bundleOut: string,
  remote: boolean,
): Record<string, string> | undefined {
  const sigText =
    bundle.bundle_sig_json ??
    readOptionalTextFile(joinPath(bundle.bundle_dir, "bundle.sig.json")) ??
    readOptionalTextFile(joinPath(bundle.bundle_dir, bundle.bundle_sha256, "bundle.sig.json"));
  if (typeof sigText !== "string" || sigText.length === 0)
    fail(DiagCode.E_SCHEMA_DRIFT, "bundle signature missing; refusing unsigned bundle export", { culprit: "engine" });
  const exportFiles = bundleArtifactsWithSig({ ...bundle, bundle_sig_json: sigText });
  validateBundleExportFilesCore(exportFiles);
  if (remote) {
    const safeOut = assertSafeRelativePath(bundleOut);
    return fromEntries(objectEntries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64(v)]));
  }
  writeBundleFiles(bundleOut, exportFiles);
  return undefined;
}

export async function runVerifyVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> {
  assertRuntimeEnvConfig();
  if (remoteArchive === undefined) assertWorkspaceSystemManifest(ctx.workspace_dir);
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!matchPermitRightCore(auth.rights, "verify")) {
    fail(DiagCode.E_PERMISSION_DENIED, "missing right verify");
  }
  const report = await executeVerifyArchive(store, ctx, opts, remoteArchive);
  if (!report.ok) {
    const diag = report.stages.flatMap((s) => s.diagnostics)[0];
    throw new CapcliDomainError(
      "VerifyError",
      EXIT_CODES.ERROR,
      diag ?? createDiagnostic({ code: DiagCode.E_VERIFY_COMPILE, remedy: "verify failed", culprit: "cell" }),
    );
  }
  if (!opts.no_surface) assertNoSurfaceDrift(store, ctx, report, remoteArchive);
  const stagedBundle = await materializeVerifiedBundle(store, ctx, opts, report);
  const client_files =
    opts.bundle_out !== undefined && stagedBundle !== undefined
      ? exportVerifyClientFiles(stagedBundle, opts.bundle_out, remoteArchive !== undefined)
      : undefined;
  return buildVerifyVerbResult(report, client_files);
}

async function materializeVerifiedBundle(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  report: VerifyReport,
): Promise<SignedStagedBundle | undefined> {
  if (report.staged_bundle === undefined || (opts.slice !== undefined && opts.slice.length > 0)) return report.staged_bundle;
  const stagedBundle = materializeStagedBundle(`${ctx.state_dir}/public/bundles`, report.staged_bundle, readInstanceConfig(store).env);
  const lease = await assertMirrorFreshForWrite(store, ctx.mirror, nowMs());
  recordVerifiedBundleSha(store, stagedBundle.bundle_sha256);
  await shipMirrorForWrite(store, ctx.mirror, nowMs(), lease);
  return stagedBundle;
}

async function executeVerifyArchive(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  remoteArchive: SourceArchive | undefined,
): Promise<VerifyReport> {
  const release = verifyGate.tryAcquire();
  if (release === null) fail(DiagCode.E_IO_RATE_LIMIT, "verify concurrency limit reached; retry shortly", { culprit: "engine" });
  try {
    surfaceAssetsRootDir();
    const archive =
      remoteArchive ??
      normalizeArchiveEntries(
        filterArchiveEntries(
          collectArchiveEntries(ctx.workspace_dir, { hardlinkOwner: (path) => archivePathModule(path) ?? "" }),
          opts.slice,
        ),
        opts.slice,
      );
    if (opts.slice !== undefined && opts.slice.length > 0) {
      const registry = readActiveRegistry(store);
      const knownCells = new Set<string>(Object.keys(registry?.cells ?? {}));
      const knownModules = new Set<string>(moduleIdsOfRegistryCore(registry));
      for (const entry of archive.entries) {
        const match = /^cells\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(entry.path);
        if (match?.[1] !== undefined) knownCells.add(match[1]);
        const moduleMatch = /^modules\/([^/]+)\/cells\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(entry.path);
        if (moduleMatch?.[2] !== undefined) knownCells.add(moduleMatch[2]);
        if (entry.path === "system.manifest") {
          for (const moduleEntry of parseSystemManifest(decodeUtf8(entry.bytes)).modules ?? []) knownModules.add(moduleEntry.id);
        }
      }
      assertKnownSliceOrModuleCore(knownCells, knownModules, opts.slice);
    }
    return await verifySystemArchive(store, archive, {
      fast: opts.fast,
      contracts_only: opts.contracts_only,
      infer_rights: opts.infer_rights,
      slice: opts.slice,
      worktree_dir: remoteArchive === undefined ? `${ctx.workspace_dir}/.capcli/worktree` : undefined,
      bundles_dir: undefined,
    });
  } finally {
    release();
  }
}

function buildVerifyVerbResult(report: VerifyReport, client_files: Record<string, string> | undefined): VerbResult {
  const inferred = report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {};
  return verbOk(
    "verify",
    {
      ok: report.ok,
      bundle_sha256: report.bundle_sha256,
      stages: report.stages.map((st) => ({ stage: st.stage, ok: st.ok, duration_ms: st.duration_ms })),
      ...inferred,
    },
    report.ok ? "capcli apply" : "capcli verify --fast",
    {
      presentation: { kind: "verify", value: { bundle_sha256: report.bundle_sha256, ok: report.ok, stages: report.stages, ...inferred } },
      client_files: client_files,
    },
  );
}
