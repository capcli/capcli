import { fileExists, readFileBytes, writeFileAtomic } from "@capcli/engine";
import { createCapcliError } from "@capcli/protocol";
import { assertSurfaceAssetsIntegrityAdapter, embeddedAssetsDir } from "./assets-integrity.adapter.js";
import {
  copyTreeSafe,
  flattenedPkgJson,
  packageSrcDir,
  resolveEntryPath,
  resolvePkgRoot,
  wrapFsErr,
  writeTextFileAdapter,
} from "./fs.adapter.js";

const enc = new TextEncoder();

const materializeOneEmbedded = (worktreeDir: string, name: "sdk" | "protocol"): void => {
  const assets = embeddedAssetsDir(name);
  const root = assets === null ? resolvePkgRoot(resolveEntryPath(`@capcli/${name}`), `@capcli/${name}`) : null;
  const srcDir = assets ?? (root === null ? null : packageSrcDir(root, `@capcli/${name}`));
  if (srcDir === null)
    throw createCapcliError("E_IO_UPSTREAM", `missing embedded assets and installed package for @capcli/${name}`, "engine");
  copyTreeSafe(srcDir, `${worktreeDir}/${name}`);
  writeFileAtomic(`${worktreeDir}/${name}/package.json`, enc.encode(flattenedPkgJson(name, fileExists(`${srcDir}/index.js`))), {
    mode: 0o644,
  });
};

const materializeContracts = (worktreeDir: string): void => {
  const assets = embeddedAssetsDir("contracts");
  const root = assets === null ? resolvePkgRoot(resolveEntryPath("@capcli/contracts"), "@capcli/contracts") : null;
  const dir = assets ?? (root === null ? null : packageSrcDir(root, "@capcli/contracts"));
  if (dir === null)
    throw createCapcliError("E_IO_UPSTREAM", "missing embedded assets and installed package for @capcli/contracts", "engine");
  const index = fileExists(`${dir}/index.d.ts`) ? `${dir}/index.d.ts` : `${dir}/index.ts`;
  writeFileAtomic(`${worktreeDir}/contracts.d.ts`, readFileBytes(index), { mode: 0o644 });
  for (const sibling of ["contracts.types.d.ts", "contracts.types.ts"]) {
    const siblingPath = `${dir}/${sibling}`;
    if (fileExists(siblingPath)) writeFileAtomic(`${worktreeDir}/${sibling}`, readFileBytes(siblingPath), { mode: 0o644 });
  }
};

export function materializeEmbeddedSdkAdapter(worktreeDir: string): void {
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
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (contractsDts.length > 0) writeTextFileAdapter(`${worktreeDir}/contracts.d.ts`, contractsDts);
}
