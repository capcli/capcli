import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type ts from "typescript";

export interface GateIssue {
  file: string;
  line: number;
  col: number;
  rule: string;
  message: string;
  severity?: "warn" | "error";
}

export interface GateLockCtx {
  readonly sf: ts.SourceFile;
  readonly rel: string;
  readonly checker: ts.TypeChecker;
  readonly issues: GateIssue[];
}

export interface PackageContext {
  key: string;
  dirPrefix: string;
  root: string;
  isPure: boolean;
}

export function listFilesByExtension(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesByExtension(full, extension));
    else if (entry.isFile() && entry.name.endsWith(extension)) out.push(full);
  }
  return out;
}

export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["protocol", "sdk", "ext-sdk"]);
export const ZERO_EXT_DEP_PKGS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/sdk", "@capcli/runtime", "@capcli/ext-sdk"]);

export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export const TRANSPORT_CONSOLE_ALLOW: ReadonlySet<string> = new Set(["packages/runtime/src/stream.adapter.ts"]);

export function isRuntimeAdapterPath(relPath: string): boolean {
  return /^packages\/runtime\/src\/[^/]+\.adapter\.ts$/.test(relPath);
}

export const FORBIDDEN_PURE_GLOBALS: ReadonlySet<string> = new Set([
  "Bun",
  "Buffer",
  "Date",
  "Function",
  "WebSocket",
  "XMLHttpRequest",
  "clearImmediate",
  "clearInterval",
  "clearTimeout",
  "console",
  "crypto",
  "eval",
  "fetch",
  "globalThis",
  "performance",
  "process",
  "queueMicrotask",
  "require",
  "setImmediate",
  "setInterval",
  "setTimeout",
]);

export const FORBIDDEN_NODE_BARE: ReadonlySet<string> = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

export const NATIVE_REPLACED_NODE_IMPORTS: ReadonlySet<string> = new Set([
  "buffer",
  "child_process",
  "crypto",
  "http",
  "https",
  "node:buffer",
  "node:child_process",
  "node:crypto",
  "node:http",
  "node:https",
]);

export const BANNED_NPM_DEPS: ReadonlySet<string> = new Set([
  "@aws-sdk/client-s3",
  "axios",
  "better-sqlite3",
  "chalk",
  "chokidar",
  "commander",
  "date-fns",
  "dayjs",
  "dotenv",
  "express",
  "fast-glob",
  "fastify",
  "fs-extra",
  "glob",
  "got",
  "hono",
  "ioredis",
  "kleur",
  "koa",
  "lodash",
  "lodash-es",
  "minimist",
  "mkdirp",
  "moment",
  "nanoid",
  "node-fetch",
  "ora",
  "redis",
  "rimraf",
  "sqlite3",
  "underscore",
  "undici",
  "uuid",
  "ws",
  "yargs",
]);

export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
export const WEAK_MATCHERS: ReadonlySet<string> = new Set(["toBeDefined", "toBeTruthy", "toBeFalsy", "toBeTypeOf"]);
export const MOCK_TEST_IMPORTS: ReadonlySet<string> = new Set(["mock", "spyOn"]);
export const SKIP_TEST_PROPS: ReadonlySet<string> = new Set(["skip", "todo", "only"]);

export const PACKAGE_TIER_RANK: Readonly<Record<string, number>> = {
  "@capcli/protocol": 0,
  "@capcli/runtime": 1,
  "@capcli/sdk": 2,
  "@capcli/wire": 3,
  "@capcli/ext-sdk": 4,
  "@capcli/engine": 4,
  "@capcli/io-server": 5,
  "@capcli/sql-view-server": 5,
  "@capcli/governance": 6,
  "@capcli/surface": 7,
  "@capcli/client": 8,
  "@capcli/cli": 9,
  "capcli-ext-fs": 10,
};

export const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
  "@capcli/protocol": [],
  "@capcli/runtime": ["@capcli/protocol"],
  "@capcli/sdk": ["@capcli/protocol"],
  "@capcli/wire": ["@capcli/protocol"],
  "@capcli/ext-sdk": ["@capcli/protocol", "@capcli/sdk", "@capcli/wire"],
  "@capcli/engine": ["@capcli/protocol", "@capcli/runtime", "@capcli/wire"],
  "@capcli/io-server": ["@capcli/protocol", "@capcli/runtime", "@capcli/wire"],
  "@capcli/sql-view-server": ["@capcli/protocol", "@capcli/runtime", "@capcli/wire"],
  "@capcli/governance": [
    "@capcli/protocol",
    "@capcli/runtime",
    "@capcli/engine",
    "@capcli/io-server",
    "@capcli/sql-view-server",
    "typescript",
  ],
  "@capcli/surface": [
    "@capcli/protocol",
    "@capcli/runtime",
    "@capcli/engine",
    "@capcli/governance",
    "@capcli/wire",
    "@capcli/io-server",
    "@capcli/sql-view-server",
    "@dyffr/codec",
    "@dyffr/contracts",
    "@dyffr/merkle",
    "@dyffr/viewsig",
  ],
  "@capcli/client": ["@capcli/protocol", "@capcli/runtime", "@dyffr/contracts"],
  "@capcli/cli": [
    "@capcli/protocol",
    "@capcli/runtime",
    "@capcli/wire",
    "@capcli/engine",
    "@capcli/governance",
    "@capcli/client",
    "@capcli/surface",
    "@capcli/io-server",
    "@capcli/sql-view-server",
  ],
  "capcli-ext-fs": ["@capcli/protocol", "@capcli/runtime", "@capcli/wire", "@capcli/client"],
};

export const SINGLE_OWNER_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  "bun:sqlite": ["packages/runtime/src/sqlite.adapter.ts"],
  "bun:ffi": [
    "packages/runtime/src/ffi.adapter.ts",
    "packages/runtime/src/lock.adapter.ts",
    "packages/runtime/src/pipe-security.adapter.ts",
  ],
  crypto: ["packages/runtime/src/crypto.adapter.ts"],
  "node:crypto": ["packages/runtime/src/crypto.adapter.ts"],
  "node:dns": ["packages/runtime/src/http-client.adapter.ts"],
  "node:dns/promises": ["packages/runtime/src/http-client.adapter.ts"],
  "node:module": ["packages/runtime/src/module-loader.adapter.ts"],
  "node:tls": ["packages/runtime/src/tls.wire.ts"],
  "node:url": ["packages/runtime/src/module-loader.adapter.ts"],
  "node:zlib": ["packages/runtime/src/crypto.adapter.ts"],
  zlib: ["packages/runtime/src/crypto.adapter.ts"],
};

export const SINGLE_OWNER_CALLS: Readonly<Record<string, readonly string[]>> = {
  "JSON.parse": ["packages/protocol/src/decode.core.ts"],
  "new TextEncoder": ["packages/protocol/src/primitives.core.ts"],
  "new TextDecoder": ["packages/protocol/src/primitives.core.ts"],
  "Bun.serve": ["packages/runtime/src/http-server.adapter.ts"],
  "Date.now": ["packages/runtime/src/process.adapter.ts"],
  setTimeout: ["packages/runtime/src/process.adapter.ts"],
  timingSafeEqual: ["packages/runtime/src/crypto.adapter.ts"],
  randomUUID: ["packages/runtime/src/crypto.adapter.ts"],
};

export const SINGLE_OWNER_MEMBER_READS: Readonly<Record<string, readonly string[]>> = {
  "process.argv": ["packages/runtime/src/process.adapter.ts"],
  "Bun.argv": ["packages/runtime/src/process.adapter.ts"],
};

export const SINGLE_OWNER_LITERALS: Readonly<Record<string, readonly string[]>> = {
  "SKILL.md": ["packages/protocol/src/constants.core.ts"],
};

const CORE_CAPCLI_KEYS: ReadonlySet<string> = new Set([
  "@capcli/protocol",
  "@capcli/runtime",
  "@capcli/sdk",
  "@capcli/wire",
  "@capcli/ext-sdk",
  "@capcli/engine",
  "@capcli/io-server",
  "@capcli/sql-view-server",
  "@capcli/governance",
]);

const FORBIDDEN_CORE_DEP_RE: RegExp = /^(?:@dyffr\/|cbor|blake3)/;
const FORBIDDEN_CLI_DEP_RE: RegExp = /^@dyffr\//;

export function isPackageAsset(relPath: string): boolean {
  return /^packages\/[^/]+\/assets\//.test(relPath);
}

export function isForbiddenPkgDep(pkgKey: string, specifier: string): string | null {
  if (pkgKey === "@capcli/cli") return FORBIDDEN_CLI_DEP_RE.test(specifier) ? specifier : null;
  if (CORE_CAPCLI_KEYS.has(pkgKey)) return FORBIDDEN_CORE_DEP_RE.test(specifier) ? specifier : null;
  return null;
}

export function isNoIoProductTarget(pkg: PackageContext | null, relPath: string): boolean {
  return isPureCoreTarget(pkg, relPath) || (isProductSrc(relPath) && relPath.endsWith(".wire.ts"));
}

export function isPureCoreTarget(pkg: PackageContext | null, relPath: string): boolean {
  if (!isProductSrc(relPath)) return false;
  if (relPath.endsWith(".core.ts")) return true;
  return pkg !== null && pkg.isPure === true && !relPath.endsWith(".wire.ts") && !relPath.endsWith(".adapter.ts");
}

export function isProductSrc(relPath: string): boolean {
  const [group, , dir] = relPath.split("/");
  return !isTestPath(relPath) && (group === "packages" || group === "extensions") && dir === "src";
}

export function isTestPath(relPath: string): boolean {
  return relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts");
}

export function lineColAt(content: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  const limit = Math.min(offset, content.length);
  for (let i = 0; i < limit; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: limit - lastNl };
}

export function addNodeIssue(sf: ts.SourceFile, relPath: string, node: ts.Node, rule: string, message: string, issues: GateIssue[]): void {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  issues.push({ file: relPath, line: pos.line + 1, col: pos.character + 1, rule, message });
}

export function relPosix(rootDir: string, filePath: string): string {
  return relative(rootDir, filePath).replaceAll("\\", "/");
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split("\n").length;
  return text.endsWith("\n") ? parts - 1 : parts;
}
