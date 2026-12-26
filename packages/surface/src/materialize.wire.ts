import { DiagCode, STARTER_CONTRACTS_DTS, cmpLex, createCapcliError, objectEntries, utf8Bytes } from "@capcli/protocol";
import {
  fileExists,
  join,
  privateAwareFileMode,
  readDirEntries,
  readFileBytes,
  wrapFsErr,
  writeAtomicBytes,
  writeConfinedFile,
  writeTextFile,
} from "@capcli/runtime";
import { assertSurfaceAssetsIntegrity, embeddedAssetsDir } from "./assets-integrity.wire.js";

export function writeBundleFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = objectEntries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      // Bundle keys are POSIX relative paths; the mode probe keeps "/"
      // separators so private-path detection sees the same shape on win32.
      writeConfinedFile(outDir, key, bytes, { mode: privateAwareFileMode(`${outDir.replaceAll("\\", "/")}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

function copyTreeSafe(srcDir: string, dstDir: string): void {
  for (const entry of readDirEntries(srcDir)) {
    if (entry.isSymbolicLink)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `symlink in embedded sdk: ${entry.name}`,
        culprit: "engine",
      });
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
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
        ".": {
          types: hasJs ? "./index.d.ts" : "./index.ts",
          default: hasJs ? "./index.js" : "./index.ts",
        },
      },
    },
    null,
    2,
  )}\n`;

// Verified shipped assets are the only materialization source. There is no
// sibling-package fallback: unverified sources never materialize, and a
// checkout without assets fails typed naming the build remedy.
const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol"): void => {
  const srcDir = embeddedAssetsDir(name);
  const dstDir = join(worktreeDir, name);
  copyTreeSafe(srcDir, dstDir);
  writeAtomicBytes(join(dstDir, "package.json"), utf8Bytes(flattenedPkgJson(name, fileExists(join(srcDir, "index.js")))), {
    mode: 0o644,
  });
};

/** Shipped authoring docs copied with the sdk tree (public/sdk + worktree/sdk). */
const SDK_GUIDE_REL_PATH = "sdk/GUIDE.md";
const SDK_MINIMAL_CELL_REL_PATH = "sdk/examples/minimal.cell.ts";

/**
 * Materialize sdk + protocol into the target dir (`<state>/public` or
 * `.capcli/worktree`): sdk sources plus `sdk/GUIDE.md` and
 * `sdk/examples/minimal.cell.ts` from verified shipped assets.
 * `contracts.d.ts` is the `@capcli/sdk` module augmentation (starter shape;
 * a generated bundle contracts.d.ts overrides it via materializeWorktreeSdk).
 */
export function materializeEmbeddedSdk(worktreeDir: string): void {
  try {
    assertSurfaceAssetsIntegrity();
    const sdkAssets = embeddedAssetsDir("sdk");
    for (const rel of [SDK_GUIDE_REL_PATH, SDK_MINIMAL_CELL_REL_PATH]) {
      if (!fileExists(join(sdkAssets, rel.slice("sdk/".length))))
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `surface assets missing ${rel}; run \`bun run build\` in the capcli checkout`,
          culprit: "engine",
        });
    }
    materializeOneEmbedded(worktreeDir, "sdk");
    materializeOneEmbedded(worktreeDir, "protocol");
    writeAtomicBytes(join(worktreeDir, "contracts.d.ts"), utf8Bytes(STARTER_CONTRACTS_DTS), { mode: 0o644 });
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdk(worktreeDir);
  if (contractsDts.length > 0) writeTextFile(join(worktreeDir, "contracts.d.ts"), contractsDts);
}
