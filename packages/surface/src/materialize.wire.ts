import { DiagCode, STARTER_CONTRACTS_DTS, cmpLex, createCapcliError, objectEntries, utf8Bytes } from "@capcli/protocol";
import {
  dirname,
  fileExists,
  fileUrlToPath,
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
      writeConfinedFile(outDir, key, bytes, { mode: privateAwareFileMode(`${outDir}/${key}`) });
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

function packageSrcDir(pkgRoot: string, label: string): string {
  const src = ["src", "dist"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
  if (src === undefined)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `missing package contents for ${label}`, culprit: "engine" });
  return src;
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

const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol"): void => {
  const assets = embeddedAssetsDir(name);
  // Sibling package relative to this module: packages/<name> in the
  // workspace, node_modules/@capcli/<name> installed. Name resolution from
  // @capcli/runtime cannot see @capcli/sdk (not its dependency).
  const siblingRoot = join(dirname(fileUrlToPath(import.meta.url)), "..", "..", name);
  const srcDir = assets ?? (fileExists(siblingRoot) ? packageSrcDir(siblingRoot, `@capcli/${name}`) : null);
  if (srcDir === null)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `missing embedded assets and installed package for @capcli/${name}`,
      culprit: "engine",
    });
  copyTreeSafe(srcDir, `${worktreeDir}/${name}`);
  writeAtomicBytes(`${worktreeDir}/${name}/package.json`, utf8Bytes(flattenedPkgJson(name, fileExists(`${srcDir}/index.js`))), {
    mode: 0o644,
  });
};

/**
 * Materialize sdk + protocol into the worktree. `contracts.d.ts` is the
 * `@capcli/sdk` module augmentation (starter shape; a generated bundle
 * contracts.d.ts overrides it via materializeWorktreeSdk).
 */
export function materializeEmbeddedSdk(worktreeDir: string): void {
  try {
    assertSurfaceAssetsIntegrity();
    materializeOneEmbedded(worktreeDir, "sdk");
    materializeOneEmbedded(worktreeDir, "protocol");
    writeAtomicBytes(`${worktreeDir}/contracts.d.ts`, utf8Bytes(STARTER_CONTRACTS_DTS), { mode: 0o644 });
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdk(worktreeDir);
  if (contractsDts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, contractsDts);
}
