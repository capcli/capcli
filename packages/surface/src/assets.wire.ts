import { DiagCode, SKILL_MD_FILE, STARTER_CONTRACTS_DTS, cmpLex, objectEntries, utf8Bytes } from "@capcli/protocol";
import {
  fileExists,
  joinPath,
  privateAwareFileMode,
  readDirEntries,
  readFileBytes,
  readOptionalTextFile,
  resolveAnchoredAssetsDir,
  wrapFsErr,
  writeAtomicBytes,
  writeConfinedFile,
  writeTextFile,
} from "@capcli/runtime";
import { fail } from "./policy.core.js";

export const SURFACE_ASSETS_MANIFEST_SHA256 = "339720e784e9102d8ddc75db13414264d4ec0185097f6a60f082ec56e1cdcc3f" as const;

export function writeBundleFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = objectEntries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      writeConfinedFile(outDir, key, bytes, { mode: privateAwareFileMode(`${outDir.replaceAll("\\", "/")}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

function copyTreeSafe(srcDir: string, dstDir: string): void {
  for (const entry of readDirEntries(srcDir)) {
    if (entry.isSymbolicLink) fail(DiagCode.E_CONTRACT_VIOLATION, `symlink in embedded sdk: ${entry.name}`, { culprit: "engine" });
    const src = joinPath(srcDir, entry.name);
    const dst = joinPath(dstDir, entry.name);
    if (entry.isDirectory) {
      copyTreeSafe(src, dst);
      continue;
    }
    if (!entry.isFile || entry.name === "contracts.d.ts") continue;
    writeAtomicBytes(dst, readFileBytes(src), { mode: 0o644 });
  }
}

const flattenedPkgJson = (name: string, hasJs: boolean): string =>
  `${JSON.stringify(
    {
      name: `@capcli/${name}`,
      version: "1.0.0",
      type: "module",
      exports: {
        ".": { types: hasJs ? "./index.d.ts" : "./index.ts", default: hasJs ? "./index.js" : "./index.ts" },
        ...(name === "ext-sdk"
          ? { "./test": { types: hasJs ? "./test.d.ts" : "./test.ts", default: hasJs ? "./test.js" : "./test.ts" } }
          : {}),
      },
    },
    null,
    2,
  )}\n`;

const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol" | "wire" | "ext-sdk"): void => {
  const srcDir = embeddedAssetsDir(name);
  const dstDir = joinPath(worktreeDir, name);
  copyTreeSafe(srcDir, dstDir);
  writeAtomicBytes(joinPath(dstDir, "package.json"), utf8Bytes(flattenedPkgJson(name, fileExists(joinPath(srcDir, "index.js")))), {
    mode: 0o644,
  });
};

const SDK_GUIDE_REL_PATH = "sdk/GUIDE.md";
const SDK_MINIMAL_CELL_REL_PATH = "sdk/examples/minimal.cell.ts";

export function materializeEmbeddedSdk(worktreeDir: string): void {
  try {
    assertSurfaceAssetsIntegrity();
    const sdkAssets = embeddedAssetsDir("sdk");
    for (const rel of [SDK_GUIDE_REL_PATH, SDK_MINIMAL_CELL_REL_PATH]) {
      if (!fileExists(joinPath(sdkAssets, rel.slice("sdk/".length))))
        fail(DiagCode.E_IO_UPSTREAM, `surface assets missing ${rel}; run \`bun run build\` in the capcli checkout`, { culprit: "engine" });
    }
    materializeOneEmbedded(worktreeDir, "sdk");
    materializeOneEmbedded(worktreeDir, "protocol");
    materializeOneEmbedded(worktreeDir, "wire");
    materializeOneEmbedded(worktreeDir, "ext-sdk");
    writeAtomicBytes(joinPath(worktreeDir, "contracts.d.ts"), utf8Bytes(STARTER_CONTRACTS_DTS), { mode: 0o644 });
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdk(worktreeDir);
  if (contractsDts.length > 0) writeTextFile(joinPath(worktreeDir, "contracts.d.ts"), contractsDts);
}

export const SKILL_MD_CARD = `# capcli — SKILL.md (auto-generated; do not edit)

## Laws - Never touch \`.capcli/\` or SQLite directly; read via \`query\`/\`inspect\`, write via \`emit\`.
- Cells are pure sync state machines \`(state, msg, views) -> effects[]\`; runtime owns IO, secrets, retries, leases.
- \`Permit\` bounds \`scope_key\`, \`rights\`, \`taint\`, and \`turn_budget\`. Webhook/external input is \`untrusted\`.
- Default servers and polyglot \`ViewServer\` peers share one capability IPC; \`ExternalViews\` are read-only overlays (never \`prefetch[]\`).

## Turn 1 \`capcli status --caps\` -> \`capcli inspect <cell|resource:id|view:id>\` -> \`capcli help <verb>\`

## Loop 1. Read: \`capcli query <view|provider.view> '<json>' --fields <cols> --budget 60\`
2. Poll: \`capcli query <view> '<json>' --since <tok> --fields <cols> --budget 60\` 3. Check: \`capcli emit <target> '<json>' --dry-run\`
4. Write: \`capcli emit <target> '<json>' --dedup-key <k> --if-state <tok> --intent "<why>" --wait\` (blobs: \`@blob:./path\`)

## Wire Legend
\`@Scope/View:CAS~ViewSig\` header | \`=:<CAS>\` unchanged | \`+\` add \`~\` diff \`-\` del | \`!big\` truncated | \`> next:\` hint | \`! err=\` fault

## Exit Codes - \`0\` OK
- \`1\` policy/contract — fix input or grant; do not blind-retry - \`4\` conflict/fence — refetch, retry with fresh \`--if-state <tok>\`
- \`5\` engine/upstream/leak — check \`status\`, halt on \`E_SECRET_LEAK\` - \`6\` needs input/approval/parked — stop & escalate \`op_id\`

## Hard Bans - No retry loops on \`E_PERMISSION_DENIED\` (triggers \`E_THRASH_COOLDOWN\`).
- No re-emit on \`E_IO_AMBIGUOUS\`; run \`data reconcile-io\` first.
- No external \`topic.*\` or \`io_reply\` emits; module \`private\` targets are not external emit/query targets; no banned flags (\`--force\`).
- Never hand-edit \`SKILL.md\` or \`contracts.d.ts\`.

## Pointers
\`status --caps [--module <id>]|--drift|--attention\` | \`inspect <cell|trace|corr|session>\` | \`data repair <cell:pk|provider>\` | code authors: \`.capcli/worktree/sdk/GUIDE.md\`
`;

export const renderSkillMd = (): string => SKILL_MD_CARD;

export function checkSkillDriftCore(actualSkillMd: string, expectedSkillMd: string): readonly string[] {
  const actual = actualSkillMd.split("\n").map((l) => l.trimEnd());
  const expected = expectedSkillMd.split("\n").map((l) => l.trimEnd());
  const drift: string[] = [];
  const shared = Math.min(actual.length, expected.length);
  if (actual.length !== expected.length) drift.push(`skill line count drift: expected ${expected.length}, found ${actual.length}`);
  for (let i = 0; i < shared; i += 1) {
    if (actual[i] !== expected[i]) drift.push(`skill line ${i + 1} drift: expected '${expected[i]}'`);
  }
  return drift;
}

const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/${SKILL_MD_FILE}`;

export function readSkillMdFile(workspaceDir: string): string | undefined {
  return readOptionalTextFile(skillMdPath(workspaceDir)) ?? undefined;
}

export function syncSkillMd(workspaceDir: string): void {
  writeTextFile(skillMdPath(workspaceDir), SKILL_MD_CARD);
}

const ASSETS_MANIFEST_VERSION = "1";

const assetsRootDir = (): string =>
  resolveAnchoredAssetsDir({
    moduleUrl: import.meta.url,
    packageAssetsRelPath: "../assets",
    exeAssetsRelPath: "assets/surface",
    expectedManifestSha256: SURFACE_ASSETS_MANIFEST_SHA256,
    expected_version: ASSETS_MANIFEST_VERSION,
    label: "surface",
  });

export function assertSurfaceAssetsIntegrity(): void {
  assetsRootDir();
}

export const embeddedAssetsDir = (name: string): string => {
  const dir = joinPath(assetsRootDir(), name);
  if (!fileExists(dir))
    fail(
      DiagCode.E_IO_UPSTREAM,
      `surface assets missing ${name}; run \`bun run build\` in the capcli checkout, or reinstall @capcli/surface / restore the assets directory beside the executable`,
      { culprit: "engine" },
    );
  return dir;
};
