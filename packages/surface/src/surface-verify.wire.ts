import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  matchPermitRightCore,
  readActiveBundle,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import {
  type SignedStagedBundle,
  createVerifyGate,
  materializeStagedBundle,
  parseRegistryJsonCore,
  runWithVerifySlot,
  verifySystemArchive,
} from "@capcli/governance";
import {
  BUNDLE_FILE_RE,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type RegistryJson,
  SKILL_MD_FILE,
  type SourceArchive,
  TOKEN_CAGE,
  type VerifyReport,
  assertSafeRelativePath,
  bannedFlagsInText,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
  fromEntries,
  objectEntries,
} from "@capcli/protocol";
import { decodeUtf8, utf8Bytes } from "@capcli/protocol";
import { collectWorktreeArchive, encodeBase64, join, readOptionalTextFile } from "@capcli/runtime";
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets-integrity.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { projectCaps } from "./caps-projection.core.js";
import { writeBundleFiles } from "./materialize.wire.js";
import { checkSkillDriftCore, renderSkillMd } from "./skill.core.js";
import { readSkillMdFile } from "./skill.wire.js";
import { type SurfaceStore, readActiveRegistryJson } from "./store.wire.js";
import { assertKnownSlice } from "./surface-policy.core.js";
import type { SurfaceContext, VerbResult, VerifyCommandOptions } from "./surface.types.js";

const verifyGate = createVerifyGate();

export function verifySurfaceConformance(
  workspaceDir: string,
  report: VerifyReport,
  actualSkillMd?: string,
  prevRegistry?: RegistryJson | null,
): readonly string[] {
  const expected = renderSkillMd(report.registry);
  const activeExpected = prevRegistry !== undefined ? renderSkillMd(prevRegistry) : null;
  assertSkillTokenCage(expected);
  const onDisk = actualSkillMd ?? readSkillMdFile(workspaceDir) ?? "";
  assertSkillTokenCage(onDisk);
  const drift = resolveSkillDrift(onDisk, expected, activeExpected);
  appendBannedFlagDrift(onDisk, expected, drift);
  appendCageDrift(report, drift);
  appendMinimalCellDrift(drift);
  return drift;
}

/** SKILL.md cage: <= TOKEN_CAGE.SKILL_MD_TOKENS tokens (ceil(bytes/4)), <= 2000 bytes. */
function skillTokenCount(skillMd: string): number {
  return Math.ceil(utf8Bytes(skillMd).byteLength / 4);
}

function assertSkillTokenCage(skillMd: string): void {
  const bytes = utf8Bytes(skillMd).byteLength;
  const tokens = skillTokenCount(skillMd);
  if (tokens > TOKEN_CAGE.SKILL_MD_TOKENS || bytes > TOKEN_CAGE.L3_LEAF_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `SKILL.md exceeds ${TOKEN_CAGE.SKILL_MD_TOKENS} tokens / ${TOKEN_CAGE.L3_LEAF_BYTES} bytes (measured ${tokens} tokens, ${bytes} bytes)`,
      culprit: "engine",
      measured: tokens,
      ceiling: TOKEN_CAGE.SKILL_MD_TOKENS,
    });
  }
}

const MINIMAL_CELL_MARKERS: readonly string[] = [".partitioned(", "prefetch:", "transitions:", "upcast(", "golden: true"];

/**
 * Shipped sdk/examples/minimal.cell.ts must exist in verified assets and keep
 * its partitioned+prefetch+transitions+upcast+golden shape. Full compile +
 * `capcli verify` of the example runs in CI (scripts/ci-minimal-verify.ts).
 */
function appendMinimalCellDrift(drift: string[]): void {
  let minimal: string | null;
  try {
    minimal = readOptionalTextFile(join(embeddedAssetsDir("sdk"), "examples", "minimal.cell.ts"));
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
  const guide = readOptionalTextFile(join(embeddedAssetsDir("sdk"), "GUIDE.md"));
  if (guide === null || guide.length === 0) drift.push("sdk/GUIDE.md missing from shipped surface assets; run bun run build");
}

function resolveSkillDrift(onDisk: string, expected: string, activeExpected: string | null): string[] {
  const driftCand = checkSkillDriftCore(onDisk, expected);
  const driftActive = activeExpected !== null ? checkSkillDriftCore(onDisk, activeExpected) : driftCand;
  return driftCand.length <= driftActive.length ? [...driftCand] : [...driftActive];
}

function appendBannedFlagDrift(onDisk: string, expected: string, drift: string[]): void {
  // The constant card names banned flags in its Hard Bans section; only
  // flags beyond the expected card are drift.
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
  store: SurfaceStore,
  ctx: SurfaceContext,
  report: VerifyReport,
  remoteArchive: SourceArchive | undefined,
): void {
  const { bundle: activeBundle } = readActiveBundle(store);
  const prevReg = activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null;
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
    readOptionalTextFile(join(bundle.bundle_dir, "bundle.sig.json")) ??
    readOptionalTextFile(join(bundle.bundle_dir, bundle.bundle_sha256, "bundle.sig.json"));
  if (typeof sigText !== "string" || sigText.length === 0)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "bundle signature missing; refusing unsigned bundle export",
      culprit: "engine",
    });
  const exportFiles = {
    ...bundle.cell_js_files,
    "registry.json": utf8Bytes(canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": utf8Bytes(bundle.contracts_dts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
    "bundle.sig.json": utf8Bytes(sigText),
  };
  for (const key of Object.keys(exportFiles)) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `disallowed bundle file ${key}`, culprit: "caller" });
  }
  if (remote) {
    const safeOut = assertSafeRelativePath(bundleOut);
    return fromEntries(objectEntries(exportFiles).map(([k, v]) => [`${safeOut}/${k}`, encodeBase64(v)]));
  }
  writeBundleFiles(bundleOut, exportFiles);
  return undefined;
}

export async function runVerifyVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  remoteArchive?: SourceArchive,
): Promise<VerbResult> {
  assertRuntimeEnvConfig();
  syncInstanceConfigForStore(store);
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
  if (!opts.noSurface) assertNoSurfaceDrift(store, ctx, report, remoteArchive);
  const stagedBundle =
    report.staged_bundle !== undefined && (opts.sliceCell === undefined || opts.sliceCell.length === 0)
      ? materializeStagedBundle(`${ctx.stateDir}/public/bundles`, report.staged_bundle)
      : report.staged_bundle;
  const clientFiles =
    opts.bundleOut !== undefined && stagedBundle !== undefined
      ? exportVerifyClientFiles(stagedBundle, opts.bundleOut, remoteArchive !== undefined)
      : undefined;
  return buildVerifyVerbResult(report, clientFiles);
}

async function executeVerifyArchive(
  store: SurfaceStore,
  ctx: SurfaceContext,
  opts: VerifyCommandOptions,
  remoteArchive: SourceArchive | undefined,
): Promise<VerifyReport> {
  return runWithVerifySlot(verifyGate, async () => {
    assertSurfaceAssetsIntegrity();
    const archive = remoteArchive ?? collectWorktreeArchive(ctx.workspaceDir, opts.sliceCell);
    if (opts.sliceCell !== undefined && opts.sliceCell.length > 0) {
      const known = new Set<string>(Object.keys(readActiveRegistryJson(store)?.cells ?? {}));
      for (const entry of archive.entries) {
        const match = /^cells\/([^/]+?)(?:\.ts|\/index\.ts)$/.exec(entry.path);
        if (match?.[1] !== undefined) known.add(match[1]);
      }
      assertKnownSlice(known, opts.sliceCell);
    }
    return verifySystemArchive(store, archive, {
      fast: opts.fast,
      contractsOnly: opts.contractsOnly,
      inferRights: opts.inferRights,
      sliceCell: opts.sliceCell,
      worktreeDir: remoteArchive === undefined ? `${ctx.workspaceDir}/.capcli/worktree` : undefined,
      bundlesDir: undefined,
    });
  });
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
