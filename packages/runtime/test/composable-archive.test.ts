import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectArchiveEntries } from "../src/archive.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-archive-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const put = (dir: string, rel: string, text = rel): void => {
  const target = join(dir, ...rel.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
};

const seedTree = (): string => {
  const dir = makeDir();
  put(dir, "system.manifest", "{}");
  put(dir, "cells/orders.ts");
  put(dir, "modules/kb/cells/node.ts");
  put(dir, "modules/kb/tsconfig.json", "{}");
  put(dir, "instance.json", "{}");
  put(dir, ".capcli-root", "root");
  put(dir, ".capcli/secret.txt", "shh");
  return dir;
};

const pathsOf = (dir: string): readonly string[] => collectArchiveEntries(dir).map((entry) => entry.path);

describe("generic archive collection", () => {
  test("collects every non-skipped file sorted, normalize drops root markers", () => {
    expect(pathsOf(seedTree())).toEqual(["cells/orders.ts", "modules/kb/cells/node.ts", "modules/kb/tsconfig.json", "system.manifest"]);
  });

  test("include callback filters entries", () => {
    const dir = seedTree();
    const entries = collectArchiveEntries(dir, { include: (path) => path === "system.manifest" || path.startsWith("modules/kb/cells/") });
    expect(entries.map((entry) => entry.path)).toEqual(["modules/kb/cells/node.ts", "system.manifest"]);
  });

  test("rejects symlink file and symlink dir, skipped dirs stay skipped even as symlinks", () => {
    const outside = makeDir();
    put(outside, "evil.ts", "evil");
    const fileLink = seedTree();
    symlinkSync(join(outside, "evil.ts"), join(fileLink, "cells", "evil.ts"));
    expect(() => collectArchiveEntries(fileLink)).toThrow("symlink forbidden: cells/evil.ts");
    const dirLink = seedTree();
    rmSync(join(dirLink, "modules", "kb", "cells"), { recursive: true, force: true });
    symlinkSync(outside, join(dirLink, "modules", "kb", "cells"), "junction");
    expect(() => collectArchiveEntries(dirLink)).toThrow("symlink forbidden: modules/kb/cells");
    const skipped = seedTree();
    symlinkSync(outside, join(skipped, "node_modules"), "junction");
    expect(pathsOf(skipped)).toEqual(pathsOf(seedTree()));
  });

  test("hardlink owner callback decides boundary, default rejects any duplicate inode", () => {
    const dir = seedTree();
    linkSync(join(dir, "cells", "orders.ts"), join(dir, "cells", "orders_alias.ts"));
    expect(() => collectArchiveEntries(dir)).toThrow("hardlink crosses archive boundary");
    const owned = collectArchiveEntries(dir, { hardlinkOwner: (path) => path.split("/")[0] ?? "" });
    expect(owned.map((entry) => entry.path)).toContain("cells/orders_alias.ts");
    expect(() => collectArchiveEntries(dir, { hardlinkOwner: (path) => path })).toThrow("hardlink crosses archive boundary");
  });

  test("archive file cap rejects instead of truncating", () => {
    const dir = makeDir();
    for (let i = 0; i < 1025; i += 1) put(dir, `cells/cell_${i}.ts`, "x");
    expect(() => collectArchiveEntries(dir)).toThrow("archive exceeds 1024 files");
  });
});
