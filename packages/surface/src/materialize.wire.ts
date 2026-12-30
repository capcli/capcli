import { DiagCode, STARTER_CONTRACTS_DTS, cmpLex, createCapcliError, objectEntries, utf8Bytes } from "@capcli/protocol";
import {
  fileExists,
  joinPath,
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
        ".": {
          types: hasJs ? "./index.d.ts" : "./index.ts",
          default: hasJs ? "./index.js" : "./index.ts",
        },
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
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `surface assets missing ${rel}; run \`bun run build\` in the capcli checkout`,
          culprit: "engine",
        });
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
