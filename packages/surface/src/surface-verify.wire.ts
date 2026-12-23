import { collectWorktreeArchive } from "@capcli/client";
import type { VerbResult } from "@capcli/client";
import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authorizeRight,
  parseRegistryJson,
  readActiveBundle,
  readActiveRegistryJson,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { materializeStagedBundle, verifySystemArchive } from "@capcli/governance";
import { DiagCode, encodeBase64Bytes, fromEntries, objectEntries, ownPropValue } from "@capcli/protocol";
import {
  BUNDLE_FILE_RE,
  CapcliDomainError,
  EXIT_CODES,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  type SourceArchive,
  type StagedBundleArtifact,
  TOKEN_CAGE,
  type VerifyReport,
  assertSafeRelativePath,
  bannedFlagsInText,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
} from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { decodeUtf8, encodeUtf8 } from "@dyffr/contracts";
import { assertSurfaceAssetsIntegrityAdapter } from "./assets-integrity.adapter.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { projectCaps } from "./caps-projection.core.js";
import { writeBundleFilesAdapter } from "./fs.adapter.js";
import { SKILL_MD_FILE } from "./skill.core.js";
import { checkSkillDriftCore, renderSkillMd } from "./skill.core.js";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";

const MAX_CONCURRENT_VERIFY = 2;
const verifyCounters = new WeakMap<object, number>();

function acquireVerifySlot(store: object): () => void {
  const cur = verifyCounters.get(store) ?? 0;
  if (cur >= MAX_CONCURRENT_VERIFY) {
    throw createCapcliError({
      code: DiagCode.E_IO_RATE_LIMIT,
      remedy: "verify concurrency limit reached; retry shortly",
      culprit: "engine",
    });
  }
  verifyCounters.set(store, cur + 1);
  return () => {
    const now = verifyCounters.get(store) ?? 0;
    if (now > 0) verifyCounters.set(store, now - 1);
  };
}

export function verifySurfaceConformance(
  workspaceDir: string,
  report: VerifyReport,
  actualSkillMd?: string,
  prevRegistry?: RegistryJson | null,
): readonly string[] {
  const baseLineCount = renderSkillMd().trimEnd().split("\n").length;
  const expected = renderSkillMd(report.registry);
  const activeExpected = prevRegistry !== undefined ? renderSkillMd(prevRegistry) : null;
  if (baseLineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `SKILL.md exceeds ${FROZEN_LIMITS.MAX_SKILL_LINES} lines`,
      culprit: "engine",
      measured: baseLineCount,
      ceiling: FROZEN_LIMITS.MAX_SKILL_LINES,
    });
  }
  const onDisk = actualSkillMd ?? readOptionalTextFile(`${workspaceDir}/SKILL.md`) ?? "";
  const drift = resolveSkillDrift(onDisk, expected, activeExpected);
  appendBannedFlagDrift(onDisk, drift);
  appendCageDrift(report, drift);
  return drift;
}

function resolveSkillDrift(onDisk: string, expected: string, activeExpected: string | null): string[] {
  const driftCand = checkSkillDriftCore(onDisk, expected);
  const driftActive = activeExpected !== null ? checkSkillDriftCore(onDisk, activeExpected) : driftCand;
  return driftCand.length <= driftActive.length ? [...driftCand] : [...driftActive];
}

function appendBannedFlagDrift(onDisk: string, drift: string[]): void {
  for (const flag of bannedFlagsInText(onDisk)) drift.push(`SKILL.md contains banned flag ${flag}`);
}

function appendCageDrift(report: VerifyReport, drift: string[]): void {
  const summaryBytes = encodeUtf8(JSON.stringify({ ok: report.ok, bundle_sha256: report.bundle_sha256 })).byteLength;
  if (summaryBytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) drift.push("verify summary exceeds token cage");
  const rootPermit = { id: "verify", principal: "human" as const, taint: "clean" as const, scope_key: "*", rights: ["*"] };
  const caps = projectCaps({
    registry: report.registry,
    permit: rootPermit,
    liveCells: [],
    ambiguousByResource: {},
    pendingApplies: [],
    opts: { attentionOnly: false },
    matchRight: authorizeRight,
  });
  if (encodeUtf8(JSON.stringify(caps)).byteLength > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
    drift.push("status --caps exceeds JSON envelope byte cage");
}

function resolveRemoteSkillText(remoteArchive: SourceArchive | undefined): string | undefined {
  if (remoteArchive === undefined) return undefined;
  const remoteSkill = remoteArchive.entries.find((e) => e.path === SKILL_MD_FILE);
  return remoteSkill !== undefined ? decodeUtf8(remoteSkill.bytes) : "";
}

function assertNoSurfaceDrift(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  report: VerifyReport,
  remoteArchive: SourceArchive | undefined,
): void {
  const { bundle: activeBundle } = readActiveBundle(store);
  const prevReg = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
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
  bundle: StagedBundleArtifact,
  bundleOut: string,
  remoteMode: boolean,
): Record<string, string> | undefined {
  const sigText = ownPropValue(bundle, "bundle_sig_json");
  if (typeof sigText !== "string" || sigText.length === 0)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "bundle signature missing; refusing unsigned bundle export",
      culprit: "engine",
    });
  const exportFiles = {
    ...bundle.cell_js_files,
    "registry.json": encodeUtf8(canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": encodeUtf8(bundle.contracts_dts),
    "vault_refs.json": encodeUtf8(canonicalizeJcs(bundle.vault_refs)),
    "bundle.sig.json": encodeUtf8(sigText),
  };
  for (const key of Object.keys(exportFiles)) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `disallowed bundle file ${key}`, culprit: "caller" });
  }
  if (remoteMode) {
    const safeOut = assertSafeRelativePath(bundleOut);
    return fromEntries(objectEntries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64Bytes(v)]));
  }
  writeBundleFilesAdapter(bundleOut, exportFiles);
  return undefined;
}

export async function runVerifyVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> {
  assertRuntimeEnvConfig();
  syncInstanceConfigForStore(store);
  if (remoteArchive === undefined) assertWorkspaceSystemManifest(ctx.workspaceDir);
  const auth = resolveRequestPermit(store, ctx, opts);
  if (!authorizeRight(auth.rights, "verify")) {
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
  if (!opts.noSurface) assertNoSurfaceDrift(store, ctx, report, remoteArchive);
  if (report.staged_bundle !== undefined && (opts.sliceCell === undefined || opts.sliceCell.length === 0)) {
    materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle);
  }
  const clientFiles =
    opts.bundleOut !== undefined && report.staged_bundle !== undefined
      ? exportVerifyClientFiles(report.staged_bundle, opts.bundleOut, remoteArchive !== undefined)
      : undefined;
  return buildVerifyVerbResult(report, clientFiles);
}

function assertKnownVerifySlice(store: EngineStoreHandle, archive: SourceArchive, sliceCell: string | undefined): void {
  if (sliceCell === undefined || sliceCell.length === 0) return;
  const known = new Set<string>(Object.keys(readActiveRegistryJson(store)?.cells ?? {}));
  for (const entry of archive.entries) {
    const match = /^cells\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(entry.path);
    if (match?.[1] !== undefined) known.add(match[1]);
  }
  if (!known.has(sliceCell))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
      culprit: "caller",
    });
}

async function executeVerifyArchive(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  remoteArchive: SourceArchive | undefined,
): Promise<VerifyReport> {
  const release = acquireVerifySlot(store);
  try {
    assertSurfaceAssetsIntegrityAdapter();
    const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
    assertKnownVerifySlice(store, archive, opts.sliceCell);
    return await verifySystemArchive(store, archive, {
      fast: opts.fast,
      contractsOnly: opts.contractsOnly,
      inferRights: opts.inferRights,
      sliceCell: opts.sliceCell,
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
