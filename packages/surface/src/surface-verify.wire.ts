import {
  type EngineStore,
  assertMirrorFreshForWrite,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  matchPermitRightCore,
  readActiveRegistry,
  readInstanceConfig,
  recordVerifiedBundleSha,
  shipMirrorForWrite,
} from "@capcli/engine";
import { type SignedStagedBundle, bundleArtifactsWithSig, materializeStagedBundle, verifySystemArchive } from "@capcli/governance";
import {
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type RegistryJson,
  SKILL_MD_FILE,
  type SourceArchive,
  TOKEN_CAGE,
  type VerbResult,
  type VerifyCommandOptions,
  type VerifyReport,
  assertSafeRelativePath,
  assertTokenCage,
  bannedFlagsInText,
  createCapcliError,
  createDiagnostic,
  decodeUtf8,
  fromEntries,
  objectEntries,
  parseSystemManifest,
  utf8Bytes,
} from "@capcli/protocol";
import { collectWorktreeArchive, createSemaphore, encodeBase64, joinPath, nowMs, readOptionalTextFile } from "@capcli/runtime";
import { validateBundleExportFilesCore } from "./archive.wire.js";
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets-integrity.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { projectCaps } from "./caps-projection.core.js";
import { writeBundleFiles } from "./materialize.wire.js";
import { checkSkillDriftCore, readSkillMdFile, renderSkillMd } from "./skill.wire.js";

import { assertKnownSliceOrModuleCore, moduleIdsOfRegistryCore } from "./surface-policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

const verifyGate = createSemaphore(2);

function verifySurfaceConformance(
  workspaceDir: string,
  report: VerifyReport,
  actualSkillMd?: string,
  prevRegistry?: RegistryJson | null,
): readonly string[] {
  const expected = renderSkillMd(report.registry);
  const activeExpected = prevRegistry !== undefined ? renderSkillMd(prevRegistry) : null;
  assertTokenCage("skill", utf8Bytes(expected).byteLength);
  const onDisk = actualSkillMd ?? readSkillMdFile(workspaceDir) ?? "";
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
    liveCells: [],
    ambiguousByResource: {},
    pendingApplies: [],
    servers: [],
    opts: { attentionOnly: false },
    matchRight: matchPermitRightCore,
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
  const drift = verifySurfaceConformance(ctx.workspaceDir, report, resolveRemoteSkillText(remoteArchive), prevReg);
  if (drift.length === 0) return;
  const first = drift[0] ?? "SKILL.md drift";
  if (first.startsWith("cell ")) throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: first, culprit: "cell" });
  throw createCapcliError({
    code: DiagCode.E_VERIFY_SCOPE,
    remedy: first,
    culprit: "caller",
    measured: drift.length,
    ceiling: 0,
    nextCommand: "capcli init --refresh-surface",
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
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "bundle signature missing; refusing unsigned bundle export",
      culprit: "engine",
    });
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
  if (remoteArchive === undefined) assertWorkspaceSystemManifest(ctx.workspaceDir);
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!matchPermitRightCore(auth.rights, "verify")) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right verify" });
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
  const clientFiles =
    opts.bundle_out !== undefined && stagedBundle !== undefined
      ? exportVerifyClientFiles(stagedBundle, opts.bundle_out, remoteArchive !== undefined)
      : undefined;
  return buildVerifyVerbResult(report, clientFiles);
}

async function materializeVerifiedBundle(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  report: VerifyReport,
): Promise<SignedStagedBundle | undefined> {
  if (report.staged_bundle === undefined || (opts.slice !== undefined && opts.slice.length > 0)) return report.staged_bundle;
  const stagedBundle = materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle, readInstanceConfig(store).env);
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
  if (release === null)
    throw createCapcliError({
      code: DiagCode.E_IO_RATE_LIMIT,
      remedy: "verify concurrency limit reached; retry shortly",
      culprit: "engine",
    });
  try {
    assertSurfaceAssetsIntegrity();
    const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.slice);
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
      worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
      bundlesDir: undefined,
    });
  } finally {
    release();
  }
}

function buildVerifyVerbResult(report: VerifyReport, clientFiles: Record<string, string> | undefined): VerbResult {
  const inferred = report.inferred_rights !== undefined ? { inferred_rights: report.inferred_rights } : {};
  return {
    ok: true,
    verb: "verify",
    stateModified: false,
    data: {
      ok: report.ok,
      bundle_sha256: report.bundle_sha256,
      stages: report.stages.map((st) => ({ stage: st.stage, ok: st.ok, duration_ms: st.duration_ms })),
      ...inferred,
    },
    presentation: {
      kind: "verify",
      value: { bundle_sha256: report.bundle_sha256, ok: report.ok, stages: report.stages, ...inferred },
    },
    clientFiles,
    nextCommand: report.ok ? "capcli apply" : "capcli verify --fast",
  };
}
