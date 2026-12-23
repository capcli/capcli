import { DiagCode, createCapcliError, utf8Bytes } from "@capcli/protocol";
import { fileExists, readFileBytes, wrapFsErr, writeAtomicBytes, writeTextFile } from "@capcli/runtime";
import { assertSurfaceAssetsIntegrityAdapter, embeddedAssetsDir } from "./assets-integrity.adapter.js";
import { copyTreeSafe, flattenedPkgJson, packageSrcDir, resolveEntryPath, resolvePkgRoot } from "./fs.adapter.js";

const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol"): void => {
  const assets = embeddedAssetsDir(name);
  const root = assets === null ? resolvePkgRoot(resolveEntryPath(`@capcli/${name}`), `@capcli/${name}`) : null;
  const srcDir = assets ?? (root === null ? null : packageSrcDir(root, `@capcli/${name}`));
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

const materializeContracts = (worktreeDir: string): void => {
  const assets = embeddedAssetsDir("contracts");
  const root = assets === null ? resolvePkgRoot(resolveEntryPath("@capcli/contracts"), "@capcli/contracts") : null;
  const dir = assets ?? (root === null ? null : packageSrcDir(root, "@capcli/contracts"));
  if (dir === null)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "missing embedded assets and installed package for @capcli/contracts",
      culprit: "engine",
    });
  const index = fileExists(`${dir}/index.d.ts`) ? `${dir}/index.d.ts` : `${dir}/index.ts`;
  writeAtomicBytes(`${worktreeDir}/contracts.d.ts`, readFileBytes(index), { mode: 0o644 });
  for (const sibling of ["contracts.types.d.ts", "contracts.types.ts"]) {
    const siblingPath = `${dir}/${sibling}`;
    if (fileExists(siblingPath)) writeAtomicBytes(`${worktreeDir}/${sibling}`, readFileBytes(siblingPath), { mode: 0o644 });
  }
};

export function materializeEmbeddedSdk(worktreeDir: string): void {
  try {
    assertSurfaceAssetsIntegrityAdapter();
    materializeOneEmbedded(worktreeDir, "sdk");
    materializeOneEmbedded(worktreeDir, "protocol");
    materializeContracts(worktreeDir);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdk(worktreeDir);
  if (contractsDts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, contractsDts);
}
