import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectWorktreeArchive, decodeTransportArchive, encodeTransportArchive } from "../src/archive.wire.js";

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

const MODULE_FILES: readonly string[] = [
  "cells/node.ts",
  "cells/nested/helper.ts",
  "views/node_list.sql",
  "resources/graph.ts",
  "contracts/views/graph.ts",
  "lib/util.ts",
  "scenarios/smoke.ts",
];
const MODULE_EXCLUDED: readonly string[] = [
  "tsconfig.json",
  "extensions/graph/entry.ts",
  "README.md",
  "contracts/other.ts",
  "modules/nested/cells/x.ts",
];

const seedModule = (dir: string, id: string): void => {
  for (const rel of MODULE_FILES) put(dir, `modules/${id}/${rel}`);
  for (const rel of MODULE_EXCLUDED) put(dir, `modules/${id}/${rel}`);
};

const seedWorktree = (): string => {
  const dir = makeDir();
  put(dir, "system.manifest", "{}");
  put(dir, "cells/orders.ts");
  put(dir, "views/orders.sql");
  put(dir, "tsconfig.json", "{}");
  put(dir, "instance.json", "{}");
  put(dir, ".capcli-root", "root");
  put(dir, ".capcli/secret.txt", "shh");
  seedModule(dir, "kb");
  seedModule(dir, "wf");
  return dir;
};

const pathsOf = (dir: string, slice?: string): readonly string[] => collectWorktreeArchive(dir, slice).entries.map((entry) => entry.path);

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const transport = (paths: readonly string[], slice?: string): { slice_cell?: string; entries: { path: string; b64: string }[] } => ({
  ...(slice !== undefined ? { slice_cell: slice } : {}),
  entries: paths.map((path) => ({ path, b64: b64(path) })),
});

describe("composable module archive collection", () => {
  test("unsliced includes root plus every module source subtree, excludes module tsconfig and extensions", () => {
    const dir = seedWorktree();
    const paths = pathsOf(dir);
    const expected = [
      "cells/orders.ts",
      "system.manifest",
      "tsconfig.json",
      "views/orders.sql",
      ...["kb", "wf"].flatMap((id) => MODULE_FILES.map((rel) => `modules/${id}/${rel}`)),
    ].sort();
    expect(paths).toEqual(expected);
  });

  test("slice matching a module includes only that module plus root system.manifest", () => {
    const dir = seedWorktree();
    const archive = collectWorktreeArchive(dir, "kb");
    expect(archive.slice).toBe("kb");
    expect(archive.entries.map((entry) => entry.path)).toEqual(
      ["system.manifest", ...MODULE_FILES.map((rel) => `modules/kb/${rel}`)].sort(),
    );
    const decoded = decodeTransportArchive(encodeTransportArchive(archive));
    expect(decoded?.slice).toBe("kb");
    expect(decoded?.entries.map((entry) => entry.path)).toEqual(archive.entries.map((entry) => entry.path));
  });

  test("slice naming no present module keeps the full archive", () => {
    const dir = seedWorktree();
    const archive = collectWorktreeArchive(dir, "orders");
    expect(archive.slice).toBe("orders");
    expect(archive.entries.map((entry) => entry.path)).toEqual([...pathsOf(dir)]);
  });

  test("slice of a module with only excluded files yields the root manifest only", () => {
    const dir = makeDir();
    put(dir, "system.manifest", "{}");
    put(dir, "cells/orders.ts");
    put(dir, "modules/kb/tsconfig.json", "{}");
    put(dir, "modules/kb/extensions/graph/entry.ts");
    expect(pathsOf(dir, "kb")).toEqual(["system.manifest"]);
  });

  test("rejects symlink file and symlink dir inside a module, and sibling symlink while slicing", () => {
    const outside = makeDir();
    put(outside, "evil.ts", "evil");
    const fileLink = seedWorktree();
    symlinkSync(join(outside, "evil.ts"), join(fileLink, "modules", "kb", "cells", "evil.ts"));
    expect(() => collectWorktreeArchive(fileLink)).toThrow("symlink forbidden: modules/kb/cells/evil.ts");
    const dirLink = seedWorktree();
    rmSync(join(dirLink, "modules", "kb", "lib"), { recursive: true, force: true });
    symlinkSync(outside, join(dirLink, "modules", "kb", "lib"), "junction");
    expect(() => collectWorktreeArchive(dirLink)).toThrow("symlink forbidden: modules/kb/lib");
    const siblingLink = seedWorktree();
    symlinkSync(join(outside, "evil.ts"), join(siblingLink, "modules", "wf", "cells", "evil.ts"));
    expect(() => collectWorktreeArchive(siblingLink, "kb")).toThrow("symlink forbidden: modules/wf/cells/evil.ts");
    const rootLink = seedWorktree();
    symlinkSync(join(outside, "evil.ts"), join(rootLink, "cells", "evil.ts"));
    expect(() => collectWorktreeArchive(rootLink)).toThrow("symlink forbidden: cells/evil.ts");
  });

  test("skipped dirs stay skipped even as symlinks", () => {
    const dir = seedWorktree();
    const outside = makeDir();
    put(outside, "pkg/index.js");
    symlinkSync(outside, join(dir, "node_modules"), "junction");
    expect(pathsOf(dir)).toEqual(pathsOf(seedWorktree()));
  });

  test("rejects hardlinks crossing module or root boundaries, allows same-owner hardlinks", () => {
    const crossModule = seedWorktree();
    linkSync(join(crossModule, "modules", "wf", "cells", "node.ts"), join(crossModule, "modules", "kb", "cells", "leak.ts"));
    expect(() => collectWorktreeArchive(crossModule, "kb")).toThrow("hardlink crosses archive boundary");
    const moduleRoot = seedWorktree();
    linkSync(join(moduleRoot, "cells", "orders.ts"), join(moduleRoot, "modules", "kb", "cells", "leak.ts"));
    expect(() => collectWorktreeArchive(moduleRoot)).toThrow("hardlink crosses archive boundary");
    const sameOwner = seedWorktree();
    linkSync(join(sameOwner, "modules", "kb", "cells", "node.ts"), join(sameOwner, "modules", "kb", "lib", "node_alias.ts"));
    linkSync(join(sameOwner, "cells", "orders.ts"), join(sameOwner, "cells", "orders_alias.ts"));
    const paths = pathsOf(sameOwner);
    expect(paths).toContain("modules/kb/lib/node_alias.ts");
    expect(paths).toContain("cells/orders_alias.ts");
  });

  test("rejects private paths and malformed module paths", () => {
    const rootPrivate = seedWorktree();
    put(rootPrivate, "private/secret.txt", "shh");
    expect(() => collectWorktreeArchive(rootPrivate)).toThrow("forbidden private archive path private/secret.txt");
    const modulePrivate = seedWorktree();
    put(modulePrivate, "modules/kb/cells/private/secret.ts", "shh");
    expect(() => collectWorktreeArchive(modulePrivate)).toThrow("forbidden private archive path modules/kb/cells/private/secret.ts");
    const badId = seedWorktree();
    put(badId, "modules/KB/cells/x.ts");
    expect(() => collectWorktreeArchive(badId)).toThrow("malformed module archive path modules/KB/cells/x.ts");
    const qualifiedId = seedWorktree();
    put(qualifiedId, "modules/a__b/cells/x.ts");
    expect(() => collectWorktreeArchive(qualifiedId)).toThrow("malformed module archive path modules/a__b/cells/x.ts");
    const loose = seedWorktree();
    put(loose, "modules/loose.txt");
    expect(() => collectWorktreeArchive(loose)).toThrow("malformed module archive path modules/loose.txt");
    const reserved = seedWorktree();
    put(reserved, "modules/private/cells/x.ts");
    expect(() => collectWorktreeArchive(reserved)).toThrow("forbidden private archive path modules/private/cells/x.ts");
  });

  test("archive file cap rejects instead of truncating", () => {
    const dir = makeDir();
    put(dir, "system.manifest", "{}");
    for (let i = 0; i < 1024; i += 1) put(dir, `cells/cell_${i}.ts`, "x");
    expect(() => collectWorktreeArchive(dir)).toThrow("archive exceeds 1024 files");
  });
});

describe("composable module transport archive decode", () => {
  test("unsliced decode excludes module tsconfig and extensions", () => {
    const decoded = decodeTransportArchive(
      transport([
        "system.manifest",
        "modules/kb/cells/node.ts",
        "modules/kb/tsconfig.json",
        "modules/kb/extensions/graph/entry.ts",
        "modules/wf/lib/util.ts",
      ]),
    );
    expect(decoded?.entries.map((entry) => entry.path)).toEqual(["modules/kb/cells/node.ts", "modules/wf/lib/util.ts", "system.manifest"]);
  });

  test("sliced decode drops sibling modules and root sources from a crafted archive", () => {
    const decoded = decodeTransportArchive(
      transport(
        [
          "system.manifest",
          "cells/orders.ts",
          "modules/kb/cells/node.ts",
          "modules/kb/tsconfig.json",
          "modules/wf/cells/node.ts",
          "modules/wf/lib/util.ts",
        ],
        "kb",
      ),
    );
    expect(decoded?.slice).toBe("kb");
    expect(decoded?.entries.map((entry) => entry.path)).toEqual(["modules/kb/cells/node.ts", "system.manifest"]);
  });

  test("decode rejects escapes, private paths, and malformed module paths", () => {
    expect(() => decodeTransportArchive(transport(["../outside.ts"]))).toThrow("forbidden archive path ../outside.ts");
    expect(() => decodeTransportArchive(transport(["modules/kb/cells/../../wf/cells/node.ts"]))).toThrow("forbidden archive path");
    expect(() => decodeTransportArchive(transport(["/etc/passwd"]))).toThrow("forbidden archive path");
    expect(() => decodeTransportArchive(transport(["modules\\kb\\cells\\node.ts"]))).toThrow("unsafe relative path");
    expect(() => decodeTransportArchive(transport(["modules/kb/cells/private/secret.ts"]))).toThrow("forbidden private archive path");
    expect(() => decodeTransportArchive(transport(["private/secret.txt"]))).toThrow("forbidden private archive path");
    expect(() => decodeTransportArchive(transport(["modules/KB/cells/x.ts"]))).toThrow("malformed module archive path");
    expect(() => decodeTransportArchive(transport(["modules//kb/cells/x.ts"]))).toThrow("forbidden archive path");
    expect(() => decodeTransportArchive(transport(["Modules/kb/cells/node.ts"]))).toThrow("malformed module archive path");
    expect(() => decodeTransportArchive(transport(["Private/secret.txt"]))).toThrow("forbidden private archive path");
    expect(() => decodeTransportArchive(transport(["modules/kb/cells/private./secret.ts"]))).toThrow("forbidden archive path");
    expect(() => decodeTransportArchive(transport(["cells/con.ts"]))).toThrow("forbidden archive path");
    expect(() => decodeTransportArchive(transport(["cells/Orders.ts", "cells/orders.ts"]))).toThrow("duplicate archive path");
    expect(() => decodeTransportArchive(transport(["modules/kb/cells/Node.ts", "modules/kb/cells/node.ts"]))).toThrow(
      "duplicate archive path",
    );
  });

  test("decode file cap rejects oversized crafted archives", () => {
    const paths = Array.from({ length: 1025 }, (_, i) => `cells/cell_${i}.ts`);
    expect(() => decodeTransportArchive(transport(paths))).toThrow("archive exceeds 1024 files");
  });
});
